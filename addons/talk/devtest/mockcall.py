"""Calls in the fake Talk server (mockserver.py): conversation sessions, call flags, both signaling modes.

- The login comes from the Basic auth header, so a second test login ("alex") can be in a call with "me".
- POST participants/active makes a Talk session and a session cookie. The call and signaling endpoints need the
  cookie, as in Talk (it keeps the call session in the PHP session).
- Signaling modes (POST /_test/signaling-mode {"mode"}): "internal" (long poll and POST), "hpb" (a fake High
  Performance Backend websocket, mesh), "hpb-mcu" (the same with a fake media server: the publisher offer of one
  person goes to the other person as their subscriber offer, so real media flow; two people only).
- POST /_test/ring {token, actor}: the actor starts a call (a call notification for "me" and a push).
- POST /_test/endcall {token}: the call ends for everyone. GET /_test/call?token=: who is in the call.
- POST /_test/displayname {uid, name}: another display name (hostile names).
"""

import base64
import hashlib
import json
import secrets
import threading
import time
from http.cookies import SimpleCookie

SP3 = "/ocs/v2.php/apps/spreed/api/v3"
SP4 = "/ocs/v2.php/apps/spreed/api/v4"
HPB_PATH = "/_test/hpb/spreed"
POLL_S = 20
FLAG_IN_CALL = 1

COND = threading.Condition()
MODE = {"mode": "internal"}
COOKIES = {}  # cookie value -> {"user", "rooms": {token: talk session}}
SESSIONS = {}  # talk session -> {"user", "token", "inCall", "queue": [], "seen": version, "hpb": hpb session}
VERSION = {}  # token -> participant change counter
HPB = {}  # hpb session -> {"client", "user", "talk", "token"}
PUBS = {}  # fake media server: (publisher hpb session, room type) -> {"offer": data, "subs": set()}
WAITING = {}  # (publisher hpb session, room type) -> subscribers that asked for its offer
CTX = {}  # state, notifs, notify_call, ws_send, people (set by setup)


def setup(state, notifs, notify_call, ws_send, people):
    CTX.update(state=state, notifs=notifs, notify_call=notify_call, ws_send=ws_send, people=people)


def now():
    return int(time.time())


def login(h):
    auth = h.headers.get("Authorization", "")
    if not auth.startswith("Basic "):
        return ""
    try:
        return base64.b64decode(auth[6:]).decode().split(":", 1)[0]
    except ValueError:
        return ""


def cookie_of(h):
    jar = SimpleCookie(h.headers.get("Cookie", ""))
    value = jar.get("nc_session_id")
    return COOKIES.get(value.value) if value else None


def session_of(h, token):
    c = cookie_of(h)
    sid = c and c["rooms"].get(token)
    s = SESSIONS.get(sid)
    return (sid, s) if s and s["user"] == login(h) else (None, None)


def changed(token):
    """Participants changed: update the room fields, wake the long polls, tell the HPB clients."""
    room = CTX["state"].rooms.get(token)
    flags = [s["inCall"] for s in SESSIONS.values() if s["token"] == token]
    mine = [s["inCall"] for s in SESSIONS.values() if s["token"] == token and s["user"] == "me"]
    if room:
        was = room.get("hasCall")
        room["hasCall"] = any(f & FLAG_IN_CALL for f in flags) or room.get("_rung", False)
        room["callFlag"] = 0
        for f in flags:
            room["callFlag"] |= f
        room["participantFlags"] = max(mine or [0])
        if room["hasCall"] and not was:
            # Each call starts in a second of its own: the add-on knows a declined call by its start time.
            room["callStartTime"] = room["_lastStart"] = max(now(), room.get("_lastStart", 0) + 1)
        if not room["hasCall"]:
            room["callStartTime"] = 0
        room["lastActivity"] = now()
    with COND:
        VERSION[token] = VERSION.get(token, 0) + 1
        COND.notify_all()
    hpb_participants(token)


def remove_call_notifications(token):
    notifs = CTX["notifs"]
    notifs[:] = [n for n in notifs if not (n.get("object_type") == "call" and n.get("object_id") == token)]


def body(h):
    """The JSON body, read once: an unread body would stay on the connection and spoil the next request."""
    if not hasattr(h, "_call_body"):
        h._call_body = h.body()
    return h._call_body


def route(h, p, q):
    """True: the request was a call request and is answered."""
    m = h.command
    parts = p.split("/")
    if p == HPB_PATH and h.headers.get("Upgrade", "").lower() == "websocket":
        hpb_ws(h)
        return True
    if p == "/_test/signaling-mode" and m == "POST":
        MODE["mode"] = body(h).get("mode", "internal")
        h.send(200, {"mode": MODE["mode"]})
        return True
    if p == "/_test/ring" and m == "POST":
        b = body(h)
        room = CTX["state"].rooms[b["token"]]
        room["_rung"] = True
        changed(b["token"])
        CTX["notify_call"](b["token"], b.get("actor", "alex"))
        h.send(200, {"ok": True})
        return True
    if p == "/_test/endcall" and m == "POST":
        token = body(h)["token"]
        CTX["state"].rooms[token]["_rung"] = False
        for s in SESSIONS.values():
            if s["token"] == token:
                s["inCall"] = 0
        remove_call_notifications(token)
        changed(token)
        hpb_end_all(token)
        h.send(200, {"ok": True})
        return True
    if p == "/_test/displayname" and m == "POST":
        b = body(h)
        CTX["people"][b["uid"]] = b["name"]
        h.send(200, {"ok": True})
        return True
    if p == "/_test/call":
        token = q.get("token", "")
        who = [{"user": s["user"], "inCall": s["inCall"]} for s in SESSIONS.values() if s["token"] == token]
        h.send(200, raw=json.dumps(who).encode())
        return True
    if p.startswith(SP4 + "/room/") and p.endswith("/participants/active"):
        room_session(h, parts[-3])
        return True
    if p == SP3 + "/signaling/settings":
        settings(h, q.get("token", ""))
        return True
    if p.startswith(SP3 + "/signaling/") and len(parts) == 9:
        internal(h, parts[-1])
        return True
    if p.startswith(SP4 + "/call/") and len(parts) == 9:
        call(h, parts[-1])
        return True
    return False


def room_session(h, token):
    body(h)
    user = login(h)
    room = CTX["state"].rooms.get(token)
    if not room or not (user in room["members"] or (room["type"] == 1 and user == room["name"])):
        h.send(404, None)
        return
    c = cookie_of(h)
    headers = {}
    if h.command == "DELETE":
        sid, s = session_of(h, token)
        if s:
            del SESSIONS[sid]
            c["rooms"].pop(token, None)
            changed(token)
        h.send(200, None)
        return
    if not c or c["user"] != user:
        value = secrets.token_hex(16)
        c = COOKIES[value] = {"user": user, "rooms": {}}
        headers["Set-Cookie"] = f"nc_session_id={value}; path=/; secure; HttpOnly; SameSite=Lax"
    old = c["rooms"].get(token)
    SESSIONS.pop(old, None)
    sid = secrets.token_hex(32)
    c["rooms"][token] = sid
    SESSIONS[sid] = {"user": user, "token": token, "inCall": 0, "queue": [], "seen": -1, "hpb": None}
    changed(token)
    h.send(200, {**CTX["state"].room_out(room), "sessionId": sid}, headers=headers)


def settings(h, token):
    user = login(h)
    hpb = MODE["mode"] != "internal"
    host = h.headers.get("Host", "127.0.0.1:8443")
    h.send(
        200,
        {
            "signalingMode": "external" if hpb else "internal",
            "userId": user,
            "hideWarning": True,
            "server": f"https://{host}/_test/hpb" if hpb else "",
            "ticket": f"ticket-{user}",
            "helloAuthParams": {"1.0": {"userid": user, "ticket": f"ticket-{user}"}, "2.0": {"token": f"jwt-{user}"}},
            "stunservers": [],
            "turnservers": [],
        },
    )


def call(h, token):
    body(h)
    sid, s = session_of(h, token)
    m = h.command
    if m == "GET":
        h.send(
            200,
            [
                {"actorType": "users", "actorId": x["user"], "sessionId": k}
                for k, x in SESSIONS.items()
                if x["token"] == token and x["inCall"]
            ],
        )
        return
    if not s:
        h.send(404, None)  # "the user did not join the conversation before": no session cookie
        return
    room = CTX["state"].rooms[token]
    if m == "POST":
        if not room.get("hasCall") and s["user"] != "me":
            CTX["notify_call"](token, s["user"])  # Talk rings the others
        s["inCall"] = int(body(h).get("flags", 7)) | FLAG_IN_CALL
        if s["user"] == "me":
            remove_call_notifications(token)
    elif m == "PUT":
        s["inCall"] = int(body(h).get("flags", 7)) | FLAG_IN_CALL
    elif m == "DELETE":
        s["inCall"] = 0
        room["_rung"] = False
        if not any(x["inCall"] for x in SESSIONS.values() if x["token"] == token):
            remove_call_notifications(token)
    changed(token)
    h.send(200, None)


def users_in_room(token):
    room = CTX["state"].rooms.get(token, {})
    return [
        {
            "userId": s["user"],
            "roomId": room.get("id", 0),
            "lastPing": now(),
            "sessionId": sid,
            "inCall": s["inCall"],
            "participantPermissions": 254,
            "actorType": "users",
            "actorId": s["user"],
        }
        for sid, s in SESSIONS.items()
        if s["token"] == token
    ]


def internal(h, token):
    """Internal signaling: GET long poll (messages, then usersInRoom), POST messages to other sessions."""
    body(h)
    if MODE["mode"] != "internal":
        h.send(400, None)
        return
    sid, s = session_of(h, token)
    if not s:
        h.send(404, [{"type": "usersInRoom", "data": []}])
        return
    if h.command == "POST":
        messages = json.loads(body(h).get("messages", "[]"))
        with COND:
            for msg in messages:
                if msg.get("ev") != "message":
                    continue
                data = json.loads(msg.get("fn", "{}"))
                target = SESSIONS.get(data.get("to"))
                if target and target["token"] == token:
                    target["queue"].append(json.dumps({**data, "from": sid}))
            COND.notify_all()
        h.send(200, [])
        return
    end = time.time() + POLL_S
    with COND:
        while not s["queue"] and s["seen"] == VERSION.get(token, 0) and time.time() < end and sid in SESSIONS:
            COND.wait(end - time.time())
        out = [{"type": "message", "data": d} for d in s["queue"]]
        s["queue"] = []
        s["seen"] = VERSION.get(token, 0)
    h.send(200, out + [{"type": "usersInRoom", "data": users_in_room(token)}])


# --- fake High Performance Backend ---


def hpb_send(hpb_sid, msg):
    c = HPB.get(hpb_sid)
    if c:
        CTX["ws_send"](c["client"], json.dumps(msg))


def hpb_in_room(token):
    return [k for k, c in HPB.items() if c["token"] == token]


def hpb_users(token):
    out = []
    for k, c in HPB.items():
        s = SESSIONS.get(c["talk"])
        if c["token"] == token and s and s["inCall"]:
            out.append(
                {
                    "inCall": s["inCall"],
                    "lastPing": now(),
                    "sessionId": k,
                    "nextcloudSessionId": c["talk"],
                    "participantType": 3,
                    "participantPermissions": 254,
                    "actorType": "users",
                    "actorId": c["user"],
                    "userId": c["user"],
                }
            )
    return out


def hpb_participants(token, only=None):
    update = {
        "type": "event",
        "event": {"target": "participants", "type": "update", "update": {"roomid": token, "users": hpb_users(token)}},
    }
    for k in [only] if only else hpb_in_room(token):
        hpb_send(k, update)


def hpb_end_all(token):
    msg = {
        "type": "event",
        "event": {"target": "participants", "type": "update", "update": {"roomid": token, "incall": 0, "all": True}},
    }
    for k in hpb_in_room(token):
        hpb_send(k, msg)


def hpb_ws(h):
    key = h.headers.get("Sec-WebSocket-Key", "")
    accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
    h.send_response(101)
    h.send_header("Upgrade", "websocket")
    h.send_header("Connection", "Upgrade")
    h.send_header("Sec-WebSocket-Accept", accept)
    h.end_headers()
    h.wfile.flush()
    h.close_connection = True
    client = {"w": h.wfile, "lock": threading.Lock()}
    features = ["hello-v2"] + (["mcu"] if MODE["mode"] == "hpb-mcu" else [])
    CTX["ws_send"](client, json.dumps({"type": "welcome", "welcome": {"features": features}}))
    me = None
    try:
        while True:
            raw = h.ws_read(client)
            if raw is None:
                break
            msg = json.loads(raw)
            if msg.get("type") == "hello":
                me = hpb_hello(client, msg, features)
            elif me and msg.get("type") == "room":
                hpb_room(me, msg)
            elif me and msg.get("type") == "message":
                hpb_message(me, msg["message"])
            elif msg.get("type") == "bye":
                break
    finally:
        if me in HPB:
            token = HPB[me]["token"]
            del HPB[me]
            for room_type in ("video", "screen"):
                PUBS.pop((me, room_type), None)
            for k in hpb_in_room(token):
                hpb_send(k, {"type": "event", "event": {"target": "room", "type": "leave", "leave": [me]}})


def hpb_hello(client, msg, features):
    auth = msg["hello"].get("auth", {}).get("params", {})
    user = auth.get("userid") or str(auth.get("token", "")).removeprefix("jwt-")
    if not user:
        CTX["ws_send"](client, json.dumps({"id": msg.get("id"), "type": "error", "error": {"code": "auth_failed"}}))
        return None
    sid = "hpb" + secrets.token_hex(12)
    HPB[sid] = {"client": client, "user": user, "talk": "", "token": ""}
    hello = {
        "sessionid": sid,
        "resumeid": "r" + sid,
        "userid": user,
        "version": msg["hello"]["version"],
        "server": {"features": features},
    }
    CTX["ws_send"](client, json.dumps({"id": msg.get("id"), "type": "hello", "hello": hello}))
    return sid


def hpb_room(me, msg):
    token, talk = msg["room"].get("roomid", ""), msg["room"].get("sessionid", "")
    s = SESSIONS.get(talk)
    c = HPB[me]
    if not s or s["token"] != token or s["user"] != c["user"]:
        hpb_send(me, {"id": msg.get("id"), "type": "error", "error": {"code": "no_such_room"}})
        return
    c.update(talk=talk, token=token)
    hpb_send(me, {"id": msg.get("id"), "type": "room", "room": {"roomid": token, "properties": {}}})
    people = CTX["people"]
    joined = [
        {
            "sessionid": k,
            "userid": x["user"],
            "user": {"displayname": people.get(x["user"], x["user"])},
            "roomsessionid": x["talk"],
        }
        for k, x in HPB.items()
        if x["token"] == token
    ]
    for k in hpb_in_room(token):
        hpb_send(k, {"type": "event", "event": {"target": "room", "type": "join", "join": joined}})
    hpb_participants(token, only=me)


def hpb_message(me, message):
    to = message.get("recipient", {}).get("sessionid", "")
    data = message.get("data", {})
    mcu = MODE["mode"] == "hpb-mcu"
    kind = data.get("type")
    room_type = data.get("roomType", "video")
    if mcu and kind in ("requestoffer", "sendoffer"):
        publisher, sub = (to, me) if kind == "requestoffer" else (me, to)
        pub = PUBS.get((publisher, room_type))
        if pub:
            pub["subs"] = {sub}
            deliver(sub, publisher, pub["offer"])
        else:
            WAITING.setdefault((publisher, room_type), set()).add(sub)
        return
    if mcu and to == me:
        # The own publisher connection: an offer is kept for the subscriber, candidates go to it.
        if kind == "offer":
            pub = PUBS[me, room_type] = {"offer": data, "subs": set()}
            for sub in WAITING.pop((me, room_type), set()):
                pub["subs"] = {sub}
                deliver(sub, me, data)
        elif kind in ("candidate", "endOfCandidates"):
            for sub in PUBS.get((me, room_type), {}).get("subs", ()):
                deliver(sub, me, data)
        return
    if mcu and kind in ("answer", "candidate", "endOfCandidates") and (to, room_type) in PUBS:
        # A subscriber answers the "media server": the publisher gets it from its own session.
        deliver(to, to, data)
        return
    deliver(to, me, data)


def deliver(to, sender, data):
    c = HPB.get(sender)
    hpb_send(
        to,
        {
            "type": "message",
            "message": {
                "sender": {"type": "session", "sessionid": sender, "userid": c["user"] if c else ""},
                "data": data,
            },
        },
    )


def session_ids(token, user):
    """The Talk sessions of a user in the room (the participants list shows them)."""
    return [k for k, x in SESSIONS.items() if x["token"] == token and x["user"] == user]
