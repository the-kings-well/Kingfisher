"""Fake Nextcloud Talk server for the dev test Thunderbird. Made-up rooms, people and messages only.

HTTPS on 127.0.0.1:8443 (devtest/run/cert.pem). Accepts any login. Implements the endpoints that the add-on uses,
with the answer formats of Talk 22+ (spreed lib/Chat/... Message::toArray): rooms, chat (history, long poll,
threads, replies), read marker, reactions, participants, avatars (PNG), autocomplete, new one-to-one rooms.

Control (for tests): POST /_test/say {"token", "text", "actor", "threadId", "replyTo", "threadTitle"} writes a message
as another person (threadTitle: the message starts a thread).
GET /_test/log returns the request log (method, path, query, ms, request and answer bytes). POST /_test/reset clears
the request log and the recorded mentions and edits (the e2e tests do it before each test). POST /_test/fail
{"method", "path", "status", "count"} answers the next `count` requests of that method and path with the status. POST /_test/slow {"method", "path", "ms"}
adds a wait to the requests of that method whose path starts with `path`, until the next reset.
--demo: the data of the pictures for the install page (demo.py).
--bench: the fixed data of the benchmark and the parity check (bench.py, parity.py): the history has fixed times
(before midnight of today, UTC), and "Bench Room" has 200 messages with quotes, code, reactions and a thread.
Run: python3 -I devtest/mockserver.py [--delay-ms 120] [--bench | --demo]
"""

import argparse
import base64
import hashlib
import itertools
import json
import os
import re
import ssl
import struct
import sys
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mockcall  # noqa: E402 - after the path (python3 -I does not add the script folder)

HERE = os.path.dirname(os.path.abspath(__file__))
RUN = os.path.join(HERE, "run")
LOCK = threading.Condition()


FROZEN_NOW = None  # --bench: the time of the start data (fixed message times in screenshots)


def NOW():
    return FROZEN_NOW or int(time.time())


DELAY = 0.0
REQLOG = []
PUSH = []  # notify_push websocket clients: {"w": wfile, "lock": Lock}
NOTIFS = []  # Nextcloud notifications of "me" (the newest last)
NOTIF_IDS = itertools.count(1)  # ids only grow, also when notifications are removed
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MENTIONS_SENT = []  # messages with mentions that the add-on sent (e2e: /_test/mentions)
EDITS = []  # edits that the add-on saved (e2e: /_test/edits)
DELETES = []  # messages that the add-on deleted (e2e: /_test/deletes)
EVENTS = []  # calendar events of "me", as the DAV app lists them (e2e: /_test/events)
SLOW = []  # requests that wait before their answer (e2e: /_test/slow): {method, path, ms}
FAILS = []  # requests that fail (e2e: /_test/fail): {method, path, status, count}
BIG_ROOM = 1200  # messages in "Big Room"
BENCH_ROOM = 200  # messages in "Bench Room" (--bench)
# Talk's hidden system messages (as talkFormat.HIDDEN_SYSTEM): never the last message of a room.
HIDDEN = {
    "message_edited",
    "message_deleted",
    "reaction",
    "reaction_deleted",
    "reaction_revoked",
    "poll_voted",
    "call_joined",
    "call_left",
    "thread_created",
}

PEOPLE = {
    "me": "Test User",
    "alex": "Alex Example",
    "bo": "Bo Sample",
    "chris": "Chris Demo",
    "dana": "Dana Mock",
    "eli": "Eli Fake",
    "fay": "Fay Newcomer",  # no conversation with "me" (a new one-to-one room)
}
for i in range(1, 25):
    PEOPLE[f"user{i:02d}"] = f"Person {i:02d}"


# The icon of a group with an emoji, as Talk makes it (spreed lib/Service/AvatarService.php).
EMOJI_ICON = """<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<svg width="512" height="512" version="1.1" viewBox="0 0 500 500" xmlns="http://www.w3.org/2000/svg">
<rect width="100%" height="100%" fill="#0082c9"></rect>
<text x="50%" y="330" style="font-size:240px;font-family:'Segoe UI',sans-serif;text-anchor:middle;">\U0001f680</text>
</svg>"""


def png(color, w=64, h=64):
    """A one-colour PNG (avatar 64x64, or a picture in a message)."""
    raw = b"".join(b"\x00" + bytes(color) * w for _ in range(h))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


class State:
    def __init__(self, rooms=True):
        self.next_id = 1000
        self.rooms = {}
        self.msgs = {}  # token -> [message]
        self.threads = {}  # (token, threadId) -> {"title", "replies"}
        self.reactions = {}  # (token, id) -> {emoji: [actorIds]}
        # Nextcloud user status: yours (me) and the partners' (shown in Direct messages and participant lists)
        self.ustatus = {
            "me": {
                "status": "online",
                "icon": None,
                "message": None,
                "messageId": None,
                "clearAt": None,
                "userDefined": False,
            },
            "alex": {
                "status": "busy",
                "icon": "📅",
                "message": "In a meeting",
                "messageId": "meeting",
                "clearAt": None,
                "userDefined": True,
            },
            "bo": {
                "status": "dnd",
                "icon": None,
                "message": None,
                "messageId": None,
                "clearAt": None,
                "userDefined": True,
            },
            "chris": {
                "status": "away",
                "icon": "🚌",
                "message": "Commuting",
                "messageId": "commuting",
                "clearAt": None,
                "userDefined": True,
            },
            "dana": {
                "status": "online",
                "icon": "🏡",
                "message": "Working remotely from the garden office today",
                "messageId": None,
                "clearAt": None,
                "userDefined": True,
            },
        }
        self.backup = None  # your saved status while an automatic one (calendar, call) is active
        if rooms:
            self.add_test_rooms()

    def add_test_rooms(self):
        self.add_room("NoteSelf01", 6, "me", "Notiz an mich")
        self.add_room("GroupTeam1", 2, "team", "Project Team", members=["alex", "bo", "chris"], fav=True)
        self.add_room("GroupFin02", 2, "finance", "Finance", members=["dana", "eli"])
        for uid in ["alex", "bo", "chris", "dana", "eli"] + [f"user{i:02d}" for i in range(1, 25)]:
            self.add_room(
                "Dm" + uid.capitalize().replace("0", "O")[:8] + "x",
                1,
                uid,
                PEOPLE[uid],
                status=["online", "away", "dnd", "offline"][len(uid) % 4],
            )
        # history
        for i in range(40):
            self.post(
                "GroupTeam1",
                ["alex", "bo", "chris", "me"][i % 4],
                f"Message number {i} in the team room :)",
                ts=NOW() - (40 - i) * 4 * 3600,
            )  # spread over about a week: day separators
        start = self.post("GroupTeam1", "alex", "Thread start: budget planning", thread_title="Budget")
        for i in range(5):
            self.post("GroupTeam1", ["bo", "chris"][i % 2], f"Thread reply {i}", thread_id=start["id"])
        self.post("GroupTeam1", "bo", "Last message in the main room")
        for i in range(150):  # a long history: the first open of this view shows the loading card
            m = self.post(
                "GroupFin02", ["dana", "eli", "me"][i % 3], f"Finance message {i}", ts=NOW() - (150 - i) * 1800
            )
            if i in (60, 140):  # a pasted screenshot, mid-history and near the end (the view must stay at the bottom)
                m = self.msgs["GroupFin02"][-1]  # the stored message (post returns a copy)
                m["message"] = "{file}"
                m["messageParameters"] = {
                    "file": {
                        "type": "file",
                        "id": str(9000 + i),
                        "name": f"Screenshot {i}.png",
                        "path": f"Talk/Screenshot {i}." + ("PNG" if i == 60 else "png"),
                        "link": f"https://127.0.0.1:8443/index.php/f/{9000 + i}",
                        "mimetype": "image/png",
                        "size": 2500000,
                        "width": 1920,
                        "height": 1080,
                        "etag": "e1",
                        "preview-available": "yes",
                    }
                }
        for uid in ["alex", "bo", "chris"]:
            tok = self.dm(uid)
            for i in range(8):
                self.post(tok, uid if i % 2 else "me", f"Hello {i} from the chat with {PEOPLE[uid]}")
        # old one-to-one chats: last activity long ago
        for i in range(1, 25):
            tok = self.dm(f"user{i:02d}")
            self.post(tok, f"user{i:02d}", "An old message", ts=NOW() - 200 * 86400)
        self.post("NoteSelf01", "me", "A note to myself")
        # more groups for the "recent" sort of the Groups section: names not in activity order
        for tok, disp, hours in [
            ("GroupAlp03", "Alpha Room", 30),
            ("GroupBet04", "Beta Room", 5),
            ("GroupZed05", "Zed Room", 50),
        ]:
            self.add_room(tok, 2, disp.lower(), disp, members=["dana", "eli"])
            self.post(tok, "dana", f"Hello {disp}", ts=NOW() - hours * 3600)
        # A call after an old last message. The room list then gives the call's system message as lastMessage.
        # "Sort by recent activity" must put this room by its last real message (60 h ago): below Zed Room.
        self.add_room("GroupCal07", 2, "call room", "Call Room", members=["dana", "eli"])
        self.post("GroupCal07", "eli", "Last real message in the call room", ts=NOW() - 60 * 3600)
        self.post("GroupCal07", "dana", "{actor} started a call", ts=NOW() - 600, system="call_started")
        self.post("GroupCal07", "eli", "{actor} joined the call", ts=NOW() - 590, system="call_joined")
        self.post("GroupCal07", "dana", "Call with {user1} (Duration 09:00)", ts=NOW() - 60, system="call_ended")
        # A big, busy group (load time): many people, long messages, pictures, thread replies and hidden events.
        crowd = [f"user{i:02d}" for i in range(1, 13)]
        self.add_room("GroupBig06", 2, "big room", "Big Room", members=crowd)
        roots = []
        for i in range(BIG_ROOM):
            ts = NOW() - (BIG_ROOM - i) * 300 - 7200
            who = crowd[(i * 7) % len(crowd)]
            if i % 9 == 4:
                self.post("GroupBig06", who, "{actor} reacted", ts=ts, system="reaction")
            elif roots and i % 4 == 1:
                self.post("GroupBig06", who, f"Thread reply {i}", thread_id=roots[i % len(roots)], ts=ts)
            elif i % 15 == 7:
                self.post("GroupBig06", who, "{file}", ts=ts, file=f"Picture {i}.png")
            else:
                text = f"Message {i} in the big room. " + "Some longer text to fill a few lines in the bubble. " * (
                    i % 4
                )
                m = self.post("GroupBig06", who, text, ts=ts, thread_title=f"Topic {i}" if i in (10, 50, 90) else "")
                if i in (10, 50, 90):
                    roots.append(m["id"])

    def dm(self, uid):
        return next(t for t, r in self.rooms.items() if r["type"] == 1 and r["name"] == uid)

    def add_bench_room(self):
        """Bench Room: 200 messages, and at the end the content of the parity screenshots: a thread, a code block,
        a quote and reactions."""
        tok = "GroupBench08"
        self.add_room(tok, 2, "bench room", "Bench Room", members=["alex", "bo", "chris", "dana"])
        people = ["alex", "bo", "me", "chris", "dana"]
        start = NOW() - BENCH_ROOM * 600
        for i in range(BENCH_ROOM - 8):
            text = f"Bench message {i}. " + "A longer line of text that fills the bubble. " * (i % 3)
            m = self.post(tok, people[i % 5], text, ts=start + i * 600)
            if i % 25 == 3:
                self.reactions[(tok, m["id"])] = {"👍": ["alex", "bo"], "🎉": ["me"]}
            if i % 20 == 11:
                self.post(tok, people[(i + 1) % 5], f"Answer to message {i}", reply_to=m["id"], ts=start + i * 600 + 60)
        ts = NOW() - 3000
        root = self.post(tok, "alex", "Release plan for the next version", thread_title="Release", ts=ts)
        for i in range(3):
            self.post(tok, ["bo", "chris", "me"][i], f"Release thread reply {i}", thread_id=root["id"], ts=ts + 60 * i)
        self.post(
            tok, "bo", "The build script:\n```\npython3 -I build.py --out dist\nsha256sum dist/*.xpi\n```", ts=ts + 600
        )
        q = self.post(tok, "chris", "Can we ship on Friday?", ts=ts + 900)
        self.post(tok, "me", "Yes, if the checks pass.", reply_to=q["id"], ts=ts + 1200)
        r = self.post(tok, "dana", "Great work, everyone!", ts=ts + 1500)
        self.reactions[(tok, r["id"])] = {"👍": ["alex", "bo", "me"], "❤️": ["chris"]}
        self.post(tok, "alex", "See you tomorrow.", ts=ts + 1800)

    def add_room(self, token, type_, name, display, members=(), fav=False, status="online"):
        self.rooms[token] = {
            "id": len(self.rooms) + 1,
            "token": token,
            "type": type_,
            "name": name,
            "displayName": display,
            "description": "",
            "participantType": 3,
            "readOnly": 0,
            "lobbyState": 0,
            "hasCall": False,
            "isFavorite": fav,
            "unreadMessages": 0,
            "unreadMention": False,
            "lastReadMessage": 0,
            "lastActivity": NOW(),
            "lastMessage": [],
            "avatarVersion": f"v{len(self.rooms)}",
            "status": status if type_ == 1 else None,
            "statusMessage": "",
            "members": ["me", *members],
        }
        self.msgs[token] = []

    def message(self, token, m):
        """The message as Talk sends it (with parent, thread fields, reactions)."""
        out = {k: v for k, v in m.items() if not k.startswith("_")}
        tid = m["_thread"] or m["id"]
        t = self.threads.get((token, tid))
        out["threadId"] = tid
        if t:
            out["isThread"] = True
            out["threadTitle"] = t["title"]
            out["threadReplies"] = t["replies"]
        r = self.reactions.get((token, m["id"]), {})
        out["reactions"] = {e: len(a) for e, a in r.items() if a}
        out["reactionsSelf"] = [e for e, a in r.items() if "me" in a]
        if m["_parent"]:
            p = next((x for x in self.msgs[token] if x["id"] == m["_parent"]), None)
            if p:
                out["parent"] = self.message(token, {**p, "_parent": 0})
        return out

    def post(self, token, actor, text, reply_to=0, thread_id=0, thread_title="", ts=None, ref="", system="", file=""):
        self.next_id += 1
        mid = self.next_id
        parent = reply_to or thread_id
        top = 0
        if reply_to:
            p = next((x for x in self.msgs[token] if x["id"] == reply_to), None)
            top = (p["_thread"] or p["id"]) if p else 0
        elif thread_id:
            top = thread_id
        if top and (token, top) not in self.threads:
            top = 0 if not thread_id else top
        m = {
            "id": mid,
            "token": token,
            "actorType": "users",
            "actorId": actor,
            "actorDisplayName": PEOPLE.get(actor, actor),
            "timestamp": ts or NOW(),
            "message": text,
            "messageParameters": [],
            "systemMessage": "",
            "messageType": "comment",
            "isReplyable": True,
            "referenceId": ref,
            "expirationTimestamp": 0,
            "markdown": True,
            "_thread": top if (token, top) in self.threads else 0,
            "_parent": parent,
        }
        if system:
            m.update(systemMessage=system, messageType="system", isReplyable=False)
        if file:
            fid = str(20000 + mid)
            m["messageParameters"] = {
                "file": {
                    "type": "file",
                    "id": fid,
                    "name": file,
                    "path": "Talk/" + file,
                    "link": f"https://127.0.0.1:8443/index.php/f/{fid}",
                    "mimetype": "image/png",
                    "size": 2500000,
                    "width": 1920,
                    "height": 1080,
                    "etag": "e1",
                    "preview-available": "yes",
                }
            }
        self.msgs[token].append(m)
        if thread_title:
            self.threads[(token, mid)] = {"title": thread_title, "replies": 0}
        if m["_thread"]:
            self.threads[(token, m["_thread"])]["replies"] += 1
        room = self.rooms[token]
        room["lastActivity"] = m["timestamp"]
        if system in HIDDEN:
            return self.message(token, m)  # Talk does not show these as the last message of a room
        room["lastMessage"] = self.message(token, m)
        if system:
            return self.message(token, m)
        if actor == "me":  # Talk: your message sets your read marker, nothing before it is unread
            room["lastReadMessage"] = mid
            room["unreadMessages"] = 0
            room["unreadMention"] = False
        else:
            room["unreadMessages"] += 1
        with LOCK:
            LOCK.notify_all()
        return self.message(token, m)

    def room_out(self, r):
        out = {k: v for k, v in r.items() if k != "members" and not k.startswith("_")}
        if r["type"] == 1:  # includeStatus: the partner's status
            u = self.ustatus.get(r["name"], {"status": "offline"})
            out.update(
                status=u["status"],
                statusIcon=u.get("icon"),
                statusMessage=u.get("message"),
                statusClearAt=u.get("clearAt"),
            )
        return out

    def own_status(self):
        u = self.ustatus["me"]
        return {
            "userId": "me",
            "status": u["status"],
            "statusIsUserDefined": u["userDefined"],
            "icon": u["icon"],
            "message": u["message"],
            "messageId": u["messageId"],
            "messageIsPredefined": bool(u["messageId"]),
            "clearAt": u["clearAt"],
        }


S = State()
PREVIEW = png([70, 160, 120], 600, 338)
TINY_GIF = base64.b64decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")


def color_gif(name):
    """A 1x1 GIF in a colour made from the name: the GIF tiles of the picker are visible in screenshots."""
    h = hashlib.sha256(name.encode()).digest()
    rgb = bytes([64 + h[0] % 160, 64 + h[1] % 160, 64 + h[2] % 160])
    return (
        b"GIF89a\x01\x00\x01\x00\x80\x00\x00"
        + rgb
        + b"\xff\xff\xff"
        + b",\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"
    )


TINY_WEBP = base64.b64decode("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")
CTYPES = {
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".json": "application/json",
}
ME_DAV = "/remote.php/dav/files/me"
# The user's files (WebDAV, in memory): path -> bytes, or None for a folder. The custom emoji folder is the one
# of the organisation settings in the e2e tests.
DAV = {ME_DAV: None, ME_DAV + "/Kingfisher": None, ME_DAV + "/Kingfisher/Emoji": None}
GIPHY_PROXY = "/index.php/apps/integration_giphy/private/gif/direct"
GIPHY_PUBLIC = "/index.php/apps/integration_giphy/gif/direct"


def file_id(path):
    """The file id of a WebDAV path."""
    return str(40000 + zlib.crc32(path.encode()) % 1000000)


def dav_props(path):
    data = DAV[path]
    etag = hashlib.sha1(data).hexdigest()[:12] if data is not None else "dir"
    size = f"<d:getcontentlength>{len(data)}</d:getcontentlength>" if data is not None else ""
    return (
        f"<d:response><d:href>{quote(path)}{'/' if data is None else ''}</d:href><d:propstat><d:prop>"
        f"<d:getetag>&quot;{etag}&quot;</d:getetag>{size}<oc:fileid>{file_id(path)}</oc:fileid><oc:share-types/><oc:permissions>RGDNVCK</oc:permissions>"
        "<nc:mount-type></nc:mount-type></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
    )


# A custom emoji that was copied into the folder: a large image, and a capital letter in the name.
LARGE_EMOJI = ME_DAV + "/Kingfisher/Emoji/e2eLarge.png"
DAV[LARGE_EMOJI] = png([90, 90, 200], 512, 512) + bytes(1400 * 1024)


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    avatar = None  # --demo: (id, name) -> SVG

    def log_message(self, *a):
        pass

    def send(self, status, data=None, raw=None, ctype="application/json", headers=None):
        if raw is None:
            raw = json.dumps(
                {"ocs": {"meta": {"status": "ok", "statuscode": status, "message": "OK"}, "data": data}}
            ).encode()
        self._sent = len(raw)
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(raw)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}") if n else {}

    def handle_one(self):
        self.__dict__.pop("_call_body", None)  # mockcall.body(): one body for each request of the connection
        self._sent = 0
        t0 = time.time()
        u = urlparse(self.path)
        q = {k: v[-1] for k, v in parse_qs(u.query).items()}
        p = u.path
        try:
            if DELAY and not p.startswith("/_test"):
                time.sleep(DELAY)
            for s in SLOW:
                if self.command == s["method"] and p.startswith(s["path"]):
                    time.sleep(s["ms"] / 1000)
            self.route(p, q)
        finally:
            if p != "/_test/reset":
                self.record(p, q, t0)

    def record(self, p, q, t0):
        """One entry of the request log (GET /_test/log)."""
        REQLOG.append(
            {
                "m": self.command,
                "p": p,
                "q": q,
                "ms": int((time.time() - t0) * 1000),
                "at": t0,
                "in": len(self.path) + int(self.headers.get("Content-Length") or 0),
                "out": self._sent,
            }
        )

    do_GET = do_POST = do_DELETE = do_PUT = do_PROPFIND = do_MKCOL = handle_one

    PREDEFINED = [
        {
            "id": "meeting",
            "icon": "📅",
            "message": "In a meeting",
            "clearAt": {"type": "period", "time": 3600},
            "visible": True,
        },
        {
            "id": "commuting",
            "icon": "🚌",
            "message": "Commuting",
            "clearAt": {"type": "period", "time": 1800},
            "visible": True,
        },
        {
            "id": "be-right-back",
            "icon": "⏳",
            "message": "Be right back",
            "clearAt": {"type": "period", "time": 900},
            "visible": True,
        },
        {
            "id": "remote-work",
            "icon": "🏡",
            "message": "Working remotely",
            "clearAt": {"type": "end-of", "time": "day"},
            "visible": True,
        },
        {
            "id": "sick-leave",
            "icon": "🤒",
            "message": "Out sick",
            "clearAt": {"type": "end-of", "time": "day"},
            "visible": True,
        },
        {"id": "vacationing", "icon": "🌴", "message": "Vacationing", "clearAt": None, "visible": True},
        {"id": "call", "icon": "💬", "message": "In a call", "clearAt": None, "visible": False},
    ]

    def user_status(self, sub, m, q):
        """Nextcloud's user_status API (apps/user_status), for "me"."""
        me = S.ustatus["me"]
        b = self.body() if m in ("PUT", "POST") else {}
        if sub == "/user_status" and m == "GET":
            return self.send(200, S.own_status())
        if sub == "/user_status/status" and m == "PUT":
            if b.get("statusType") not in ("online", "away", "busy", "dnd", "invisible", "offline"):
                return self.send(400, {})
            me.update(status=b["statusType"], userDefined=True)
            S.backup = None
            return self.send(200, S.own_status())
        if sub == "/user_status/message/predefined" and m == "PUT":
            pre = next((x for x in self.PREDEFINED if x["id"] == b.get("messageId")), None)
            if not pre:
                return self.send(400, {})
            me.update(icon=pre["icon"], message=pre["message"], messageId=pre["id"], clearAt=b.get("clearAt"))
            S.backup = None
            return self.send(200, S.own_status())
        if sub == "/user_status/message/custom" and m == "PUT":
            if len(b.get("message") or "") > 80:
                return self.send(400, {})
            me.update(icon=b.get("statusIcon"), message=b.get("message"), messageId=None, clearAt=b.get("clearAt"))
            S.backup = None
            return self.send(200, S.own_status())
        if sub == "/user_status/message" and m == "DELETE":
            me.update(icon=None, message=None, messageId=None, clearAt=None)
            S.backup = None
            return self.send(200, {})
        if sub.startswith("/user_status/revert/") and m == "DELETE":
            if S.backup and me["messageId"] == sub.rsplit("/", 1)[1]:
                S.ustatus["me"] = S.backup
                S.backup = None
            return self.send(200, {})
        if sub == "/predefined_statuses" and m == "GET":
            return self.send(200, self.PREDEFINED)
        if sub == "/statuses/_me" and m == "GET":
            if not S.backup:
                return self.send(404, {})
            u = S.backup
            return self.send(
                200,
                {
                    "userId": "_me",
                    "status": u["status"],
                    "icon": u["icon"],
                    "message": u["message"],
                    "clearAt": u["clearAt"],
                },
            )
        if sub == "/heartbeat" and m == "PUT":
            if b.get("status") not in ("online", "away"):
                return self.send(400, {})
            if not me["userDefined"]:
                me["status"] = b["status"]
            return self.send(200, S.own_status())
        return self.send(404, {})

    def webdav(self, m, path):
        """The user's own files. Returns False when the request is not handled here."""
        if m != "PUT":
            self.rfile.read(int(self.headers.get("Content-Length") or 0))  # keep-alive: read the whole request
        if m == "PROPFIND":
            if path not in DAV:
                return self.send(404, raw=b"")
            paths = [path]
            if DAV[path] is None and self.headers.get("Depth") == "1":
                paths += sorted(x for x in DAV if x.rsplit("/", 1)[0] == path)
            xml = '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" '
            xml += 'xmlns:nc="http://nextcloud.org/ns">' + "".join(dav_props(x) for x in paths) + "</d:multistatus>"
            return self.send(207, raw=xml.encode(), ctype="application/xml")
        if m == "MKCOL":
            DAV[path] = None
            return self.send(201, raw=b"")
        if m == "PUT":
            data = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            if self.headers.get("If-None-Match") == "*" and path in DAV:
                return self.send(412, raw=b"")
            DAV[path] = data
            return self.send(201, raw=b"")
        if m == "DELETE":
            return self.send(204 if DAV.pop(path, None) is not None else 404, raw=b"")
        if m == "GET" and DAV.get(path) is not None:
            return self.send(
                200, raw=DAV[path], ctype=CTYPES.get(os.path.splitext(path)[1], "application/octet-stream")
            )
        return False

    def share(self):
        """A file share into a conversation: Talk posts it as a file message."""
        b = self.body()
        path = ME_DAV + b.get("path", "")
        if b.get("shareType") != 10 or DAV.get(path) is None or b.get("shareWith") not in S.rooms:
            return self.send(404, {})
        try:
            caption = str(json.loads(b.get("talkMetaData") or "{}").get("caption") or "")
        except ValueError:
            caption = ""
        # Talk: the caption is the message text; the referenceId of the share request goes on the message.
        msg = S.post(b["shareWith"], "me", caption or "{file}", ref=str(b.get("referenceId") or ""))
        stored = S.msgs[b["shareWith"]][-1]
        stored["messageParameters"] = {
            "file": {
                "type": "file",
                "id": str(30000 + msg["id"]),
                "name": path.rsplit("/", 1)[1],
                "path": b["path"].lstrip("/"),
                "link": f"https://127.0.0.1:8443/index.php/f/{30000 + msg['id']}",
                "mimetype": CTYPES.get(os.path.splitext(path)[1], "image/png"),
                "size": len(DAV[path]),
                "width": 120,
                "height": 120,
                "etag": "e1",
                "preview-available": "yes",
            }
        }
        return self.send(200, {"id": msg["id"]})

    def gif_search(self, q):
        """integration_giphy's unified search provider: thumbnails are the server's own GIF proxy."""
        term = q.get("term", "")
        cursor = int(q.get("cursor") or 0)
        entries = [
            {
                "title": f"{term} {i}",
                "thumbnailUrl": f"https://127.0.0.1:8443{GIPHY_PROXY}/gif{i}/media1/200w.gif/c/r/g",
                "resourceUrl": f"https://giphy.example/gifs/gif{i}",
            }
            for i in range(cursor, cursor + 4)
        ]
        return self.send(200, {"name": "Giphy GIFs", "isPaginated": True, "entries": entries, "cursor": cursor + 4})

    def gif_trending(self, q):
        """integration_giphy's trending endpoint: 3 pages of 24, thumbnails on the public proxy route."""
        cursor = int(q.get("cursor") or 0)
        entries = [
            {
                "title": f"Trending {i}",
                "thumbnailUrl": f"https://127.0.0.1:8443{GIPHY_PUBLIC}/tr{i}/media2/200w.gif/c/r/g",
            }
            for i in range(cursor, min(cursor + int(q.get("limit") or 10), 72))
        ]
        return self.send(200, {"entries": entries, "cursor": cursor + len(entries)})

    def route(self, p, q):
        SP1, SP4 = "/ocs/v2.php/apps/spreed/api/v1", "/ocs/v2.php/apps/spreed/api/v4"
        m = self.command
        fail = next((f for f in FAILS if f["method"] == m and f["path"] == p and f["count"] > 0), None)
        if fail:
            fail["count"] -= 1
            self.rfile.read(int(self.headers.get("Content-Length") or 0))  # the next request of the connection follows
            return self.send(fail["status"], {"error": "e2e failure"})
        if mockcall.route(self, p, q):
            return None
        if p.startswith(ME_DAV) and self.webdav(m, unquote(p.rstrip("/"))) is not False:
            return None
        if p == "/ocs/v2.php/apps/files_sharing/api/v1/shares":
            return self.share() if m == "POST" else self.send(200, [])
        if p == "/ocs/v2.php/search/providers":
            return self.send(200, [{"id": "giphy-search-gifs", "name": "Giphy GIFs", "order": 10}])
        if p == "/ocs/v2.php/search/providers/giphy-search-gifs/search":
            return self.gif_search(q)
        if p == "/ocs/v2.php/apps/integration_giphy/api/v1/gifs/trending":
            return self.gif_trending(q)
        if p.startswith(GIPHY_PROXY + "/") or p.startswith("/_test/giphy-media/"):
            return self.send(200, raw=color_gif(p), ctype="image/gif")
        if p.startswith("/_test/noto/") and p.endswith("/512.webp"):
            return self.send(200, raw=TINY_WEBP, ctype="image/webp")
        if p in ("/_test/giphy/v1/gifs/search", "/_test/giphy/v1/gifs/trending"):
            data = [
                {
                    "id": f"gy{i}",
                    "title": f"{q.get('q', '')} {i}",
                    "images": {"fixed_width": {"url": f"https://media{i}.giphy.com/gy{i}.gif"}},
                }
                for i in range(3)
            ]
            return self.send(200, raw=json.dumps({"data": data, "pagination": {"total_count": 3}}).encode())
        if p == "/index.php/core/preview" and m == "GET":
            if q.get("fileId") == "9060":  # this one has no preview and no file: the message shows its file link
                return self.send(404, None)
            return self.send(200, raw=PREVIEW, ctype="image/png")
        if p.startswith("/remote.php/dav/files/") and m == "GET" and p.endswith(".png"):
            return self.send(200, raw=png([200, 90, 90], 1920, 1080), ctype="image/png")
        if p.startswith("/_test/updates/") and m == "GET":
            # The auto-update test: updates.json and XPI files that the test puts into run/updates/.
            name = os.path.basename(p)
            file = os.path.join(RUN, "updates", name)
            if not name or not os.path.isfile(file):
                return self.send(404, None)
            with open(file, "rb") as f:
                data = f.read()
            ctype = "application/json" if name.endswith(".json") else "application/x-xpinstall"
            return self.send(200, raw=data, ctype=ctype)
        if p == "/push/ws" and self.headers.get("Upgrade", "").lower() == "websocket":
            return self.push_ws()
        if p == "/ocs/v2.php/apps/notifications/api/v2/notifications" and m == "GET":
            return self.send(200, list(reversed(NOTIFS)))
        if p == "/_test/react" and m == "POST":
            # {token, id, actor, emoji}: as Talk does, a "reaction" system message (the room list stays the same)
            # and a notification for you, then a push "notify_notification".
            b = self.body()
            tok, mid, actor = b["token"], int(b["id"]), b.get("actor", "alex")
            S.reactions.setdefault((tok, mid), {}).setdefault(b.get("emoji", "👍"), []).append(actor)
            room = S.rooms[tok]
            keep = (room["lastActivity"], room.get("lastMessage"))
            S.post(tok, actor, "{actor} reacted", reply_to=mid, system="reaction")
            room["lastActivity"], room["lastMessage"] = keep
            self.notify(tok, "reaction")
            return self.send(201, {"ok": True})
        if p == "/_test/edit" and m == "POST":
            # {token, id, text}: the author of the message edits it, as Talk does (a "message_edited" system message)
            b = self.body()
            tok = b["token"]
            msg = next((x for x in S.msgs.get(tok, []) if x["id"] == int(b["id"])), None)
            if msg is None:
                return self.send(404, None)
            msg.update(message=b["text"], lastEditTimestamp=NOW(), lastEditActorId=msg["actorId"])
            S.post(tok, msg["actorId"], "{actor} edited a message", reply_to=msg["id"], system="message_edited")
            return self.send(200, {"id": msg["id"]})
        if p == "/_test/say_raw" and m == "POST":
            # Hostile content tests: {token, actor, displayName, message, messageParameters} as they come.
            b = self.body()
            msg = S.post(b["token"], b.get("actor", "alex"), b.get("message", ""))
            stored = S.msgs[b["token"]][-1]
            stored["messageParameters"] = b.get("messageParameters") or []
            if b.get("displayName"):
                stored["actorDisplayName"] = b["displayName"]
            for emoji in b.get("reactions") or []:
                S.reactions.setdefault((b["token"], stored["id"]), {}).setdefault(emoji, []).append("alex")
            room = S.rooms[b["token"]]
            room["lastMessage"] = S.message(b["token"], stored)
            params = stored["messageParameters"]
            if isinstance(params, dict) and any(
                isinstance(v, dict) and v.get("type") == "user" and v.get("id") == "me" for v in params.values()
            ):
                room["unreadMention"] = True
            return self.send(201, {"id": msg["id"]})
        if p == "/_test/push" and m == "POST":
            b = self.body()  # {token}: a notification and a push (a message to you); {raw}: send this text only
            if "raw" in b:
                push_all(b["raw"])
            else:
                self.notify(b["token"], b.get("subject", "chat"))
            return self.send(200, {"clients": len(PUSH)})
        if p == "/_test/events" and m == "POST":
            # [{start, summary, location, calendarAppUrl}]: the calendar events that the DAV app lists for "me".
            EVENTS[:] = self.body()
            return self.send(200, {"ok": True})
        if p == "/ocs/v2.php/apps/dav/api/v1/events/upcoming" and m == "GET":
            # As Nextcloud: the location filter is a part of the text, at most 3 events.
            loc = q.get("location", "")
            found = [e for e in EVENTS if loc in e.get("location", "")]
            return self.send(
                200,
                {
                    "events": [
                        {"uri": f"ev{i}.ics", "recurrenceId": None, "calendarUri": "personal", **e}
                        for i, e in enumerate(found[:3])
                    ]
                },
            )
        if p == "/_test/mentions":
            return self.send(200, raw=json.dumps(MENTIONS_SENT[-20:]).encode())
        if p == "/_test/edits":
            return self.send(200, raw=json.dumps(EDITS[-20:]).encode())
        if p == "/_test/deletes":
            return self.send(200, raw=json.dumps(DELETES[-20:]).encode())
        if p == "/_test/slow" and m == "POST":
            SLOW.append(self.body())
            return self.send(200, {})
        if p == "/_test/fail" and m == "POST":
            b = self.body()
            FAILS.append(
                {
                    "method": b.get("method", "POST"),
                    "path": b["path"],
                    "status": b.get("status", 500),
                    "count": b.get("count", 1),
                }
            )
            return self.send(200, {"ok": True})
        if p == "/_test/reset" and m == "POST":
            FAILS.clear()
            SLOW.clear()
            REQLOG.clear()
            MENTIONS_SENT.clear()
            EDITS.clear()
            DELETES.clear()
            return self.send(200, {"ok": True})
        if p == "/_test/log":
            return self.send(200, raw=json.dumps(REQLOG[-int(q.get("n", 500)) :]).encode())
        if p == "/_test/say" and m == "POST":
            b = self.body()
            reply = {
                "thread_id": int(b.get("threadId", 0)),
                "reply_to": int(b.get("replyTo", 0)),
                "thread_title": b.get("threadTitle", ""),
            }
            return self.send(201, S.post(b["token"], b.get("actor", "alex"), b["text"], **reply))
        if p == "/_test/rename" and m == "POST":
            # {token, name}: a new name of the room, as after a rename in Talk (the next room list has it).
            b = self.body()
            room = S.rooms[b["token"]]
            room["displayName"] = b["name"]
            room["lastActivity"] = NOW()
            return self.send(200, {"ok": True})
        if p == "/_test/status" and m == "POST":
            # {uid, status, icon, message} sets a status. {"uid": "me", "auto": "meeting"}: the calendar sets yours
            # (busy, "In a meeting") and keeps the old one as a backup.
            b = self.body()
            if b.get("auto"):
                S.backup = dict(S.ustatus["me"])
                S.ustatus["me"] = {
                    "status": "busy",
                    "icon": "📅",
                    "message": "In a meeting",
                    "messageId": b["auto"],
                    "clearAt": None,
                    "userDefined": True,
                }
            else:
                S.ustatus[b["uid"]] = {
                    "status": b.get("status", "online"),
                    "icon": b.get("icon"),
                    "message": b.get("message"),
                    "messageId": None,
                    "clearAt": None,
                    "userDefined": True,
                }
            return self.send(200, {"ok": True})
        US = "/ocs/v2.php/apps/user_status/api/v1"
        if p.startswith(US):
            return self.user_status(p[len(US) :], m, q)
        if p == "/ocs/v2.php/cloud/user":
            return self.send(200, {"id": "me", "displayname": PEOPLE["me"]})
        if p == "/ocs/v2.php/cloud/capabilities":
            return self.send(
                200,
                {
                    "capabilities": {
                        "notify_push": {
                            "type": ["files", "activities", "notifications"],
                            "endpoints": {"websocket": f"wss://{self.headers.get('Host')}/push/ws"},
                        },
                        "user_status": {
                            "enabled": True,
                            "restore": True,
                            "supports_emoji": True,
                            "supports_busy": True,
                        },
                        "spreed": {
                            "features": [
                                "note-to-self",
                                "threads",
                                "edit-messages",
                                "reactions",
                                "chat-read-marker",
                                "chat-reference-id",
                                "markdown-messages",
                                "rich-object-sharing",
                                "chat-get-context",
                                "favorites",
                            ],
                            "config": {
                                "chat": {"max-length": 32000},
                                "call": {"enabled": True, "recording-consent": 0},
                            },
                        },
                    }
                },
            )
        if p == "/ocs/v2.php/core/autocomplete/get":
            s = q.get("search", "").lower()
            return self.send(
                200,
                [{"id": k, "label": v, "source": "users"} for k, v in PEOPLE.items() if s in k or s in v.lower()][:10],
            )
        if p.startswith("/index.php/avatar/"):
            uid = p.split("/")[3]
            if self.avatar:
                return self.send(200, raw=self.avatar(uid, PEOPLE.get(uid, uid)), ctype="image/svg+xml")
            crc = zlib.crc32(uid.encode())  # the same colour in each run (screenshots)
            return self.send(200, raw=png([(crc >> s) & 255 for s in (0, 8, 16)]), ctype="image/png")
        if p == SP4 + "/room/note-to-self":
            return self.send(200, S.room_out(S.rooms["NoteSelf01"]))
        if p == SP4 + "/room" and m == "POST":
            b = self.body()
            uid = str(b.get("invite", ""))
            if b.get("roomType") != 1 or uid not in PEOPLE or uid == "me":
                return self.send(400, None)
            token = next((t for t, r in S.rooms.items() if r["type"] == 1 and r["name"] == uid), None)
            if not token:
                token = "Dm" + uid.capitalize().replace("0", "O")[:8] + "x"
                S.add_room(token, 1, uid, PEOPLE[uid])
            return self.send(200, S.room_out(S.rooms[token]))
        if p == SP4 + "/room" and m == "GET":
            since = int(q.get("modifiedSince", 0) or 0)
            # Like Talk: with includeStatus, every one-to-one room comes back (for the status).
            rooms = [
                S.room_out(r)
                for r in S.rooms.values()
                if r["lastActivity"] >= since or (q.get("includeStatus") and r["type"] == 1)
            ]
            return self.send(200, rooms, headers={"X-Nextcloud-Talk-Modified-Before": str(NOW())})
        parts = p.split("/")
        if p.startswith(SP4 + "/room/") and p.endswith("/favorite") and m in ("POST", "DELETE"):
            r = S.rooms.get(parts[-2])
            if not r:
                return self.send(404, None)
            r["isFavorite"] = m == "POST"
            return self.send(200, None)
        if p.startswith(SP4 + "/room/") and p.endswith("/participants"):
            r = S.rooms.get(parts[-2])
            inc = q.get("includeStatus") == "true"

            def part(i, a):
                out = {
                    "actorType": "users",
                    "actorId": a,
                    "displayName": PEOPLE.get(a, a),
                    "participantType": 3,
                    "attendeeId": i,
                    "sessionIds": mockcall.session_ids(parts[-2], a),
                }
                if inc:
                    u = S.ustatus.get(a, {"status": "offline"})
                    out.update(
                        status=u["status"],
                        statusIcon=u.get("icon"),
                        statusMessage=u.get("message"),
                        statusClearAt=u.get("clearAt"),
                    )
                return out

            return self.send(200, [part(i, a) for i, a in enumerate(r["members"])] if r else [])
        if p.startswith(SP1 + "/room/") and p.endswith("/avatar"):
            tok = parts[-2]
            r = S.rooms.get(tok)
            if r and self.avatar:
                return self.send(200, raw=self.avatar(tok, r["displayName"]), ctype="image/svg+xml")
            if tok == "GroupTeam1":
                return self.send(200, raw=EMOJI_ICON.encode(), ctype="image/svg+xml")
            if r and r["type"] == 2:
                return self.send(200, raw=png([90, 140, 200]), ctype="image/png")
            return self.send(200, raw=b"<svg xmlns='http://www.w3.org/2000/svg'/>", ctype="image/svg+xml")
        if p.startswith(SP1 + "/reaction/"):
            tok, mid = parts[-2], int(parts[-1])
            b = self.body()
            r = S.reactions.setdefault((tok, mid), {})
            e = b.get("reaction") or q.get("reaction")
            if m == "POST" and (len(e or "") > 32 or re.search("[a-z:]", e or ":", re.I)):
                return self.send(400, None)  # as Nextcloud: a reaction is one standard emoji
            if m == "POST":
                r.setdefault(e, [])
                if "me" not in r[e]:
                    r[e].append("me")
            elif m == "DELETE" and e in r and "me" in r[e]:
                r[e].remove("me")
            # GET with a reaction: only the people of this emoji. As in Talk, with their display names.
            return self.send(
                201 if m == "POST" else 200,
                {
                    k: [{"actorType": "users", "actorId": a, "actorDisplayName": PEOPLE.get(a, a)} for a in v]
                    for k, v in r.items()
                    if v and (m != "GET" or not e or k == e)
                },
            )
        if p.startswith(SP1 + "/chat/") and p.endswith("/read"):
            r = S.rooms.get(parts[-2])
            if r:
                r["lastReadMessage"] = int(self.body().get("lastReadMessage", 0))
                r["unreadMessages"] = 0
                r["unreadMention"] = False
            return self.send(200, S.room_out(r) if r else None)
        if p.startswith(SP1 + "/chat/") and p.endswith("/mentions") and m == "GET":
            return self.mentions(parts[-2], q)
        if p.startswith(SP1 + "/chat/") and len(parts) == 10 and m == "PUT":
            return self.edit(parts[-2], parts[-1])
        if p.startswith(SP1 + "/chat/") and len(parts) == 10 and m == "DELETE":
            return self.delete(parts[-2], parts[-1])
        if p.startswith(SP1 + "/chat/") and len(parts) == 9:
            tok = parts[-1]
            if tok not in S.msgs:
                return self.send(404, None)
            if m == "POST":
                b = self.body()
                text, params = self.parse_mentions(tok, b.get("message", ""))
                msg = S.post(
                    tok,
                    "me",
                    text,
                    reply_to=int(b.get("replyTo", 0) or 0),
                    thread_id=int(b.get("threadId", 0) or 0),
                    thread_title=b.get("threadTitle", ""),
                    ref=b.get("referenceId", ""),
                )
                if params:
                    S.msgs[tok][-1]["messageParameters"] = params
                    msg = {**msg, "messageParameters": params}
                    MENTIONS_SENT.append({"token": tok, "message": text, "params": params})
                return self.send(201, msg)
            return self.chat(tok, q)
        return self.send(404, None)

    def notify(self, tok, subject):
        NOTIFS.append(
            {
                "notification_id": next(NOTIF_IDS),
                "app": "spreed",
                "user": "me",
                "datetime": time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime()),
                "object_type": "chat",
                "object_id": tok,
                "subject": subject,
            }
        )
        push_all("notify_notification")

    def push_ws(self):
        """notify_push: the login name and the app password as the first two messages, then pushes."""
        key = self.headers.get("Sec-WebSocket-Key", "")
        accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        self.wfile.flush()
        self.close_connection = True
        client = {"w": self.wfile, "lock": threading.Lock()}
        user, password = self.ws_read(client), self.ws_read(client)
        if (user, password) != ("me", "test-password-not-real"):
            ws_send(client, "err: Invalid credentials")
            return
        ws_send(client, "authenticated")
        PUSH.append(client)
        try:
            while self.ws_read(client) is not None:
                pass
        finally:
            PUSH.remove(client)

    def ws_read(self, client):
        """The next text message of the client (pings answered), or None when it closes."""
        while True:
            head = self.rfile.read(2)
            if len(head) < 2:
                return None
            op, n = head[0] & 0x0F, head[1] & 0x7F
            if n == 126:
                n = struct.unpack(">H", self.rfile.read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self.rfile.read(8))[0]
            mask = self.rfile.read(4) if head[1] & 0x80 else b"\0\0\0\0"
            data = bytes(b ^ mask[i % 4] for i, b in enumerate(self.rfile.read(n)))
            if op == 8:
                return None
            if op == 9:
                ws_send(client, data, op=10)
            elif op == 1:
                return data.decode()

    def edit(self, tok, mid):
        """Talk's edit: only your own message, at most 24 hours old (Note to self: any age). The answer is the
        "message_edited" system message with the edited message as its parent."""
        msg = next((x for x in S.msgs.get(tok, []) if str(x["id"]) == mid), None)
        if msg is None:
            return self.send(404, None)
        if msg["actorId"] != "me" or msg["systemMessage"]:
            return self.send(403, {"error": "permission"})
        if NOW() - msg["timestamp"] > 24 * 3600 and S.rooms[tok]["type"] != 6:
            return self.send(400, {"error": "age"})
        text, params = self.parse_mentions(tok, self.body().get("message", ""))
        old = msg["messageParameters"] if isinstance(msg["messageParameters"], dict) else {}
        params = {**{k: v for k, v in old.items() if v.get("type") == "file"}, **params}  # a caption keeps its file
        msg.update(message=text, messageParameters=params or [], lastEditTimestamp=NOW(), lastEditActorId="me")
        EDITS.append({"token": tok, "id": msg["id"], "message": text, "params": params})
        S.post(tok, "me", "You edited a message", reply_to=msg["id"], system="message_edited")
        return self.send(200, S.message(tok, S.msgs[tok][-1]))

    def delete(self, tok, mid):
        """Talk's delete: only your own message. The answer is the "message_deleted" system message with the
        deleted message as its parent."""
        msg = next((x for x in S.msgs.get(tok, []) if str(x["id"]) == mid), None)
        if msg is None:
            return self.send(404, None)
        if msg["actorId"] != "me" or msg["systemMessage"]:
            return self.send(403, None)
        msg.update(message="Message deleted by you", messageType="comment_deleted", messageParameters=[])
        DELETES.append({"token": tok, "id": msg["id"]})
        S.post(tok, "me", "You deleted a message", reply_to=msg["id"], system="message_deleted")
        return self.send(200, S.message(tok, S.msgs[tok][-1]))

    def mentions(self, tok, q):
        """Talk's mention suggestions: the members of the room (not you), and everyone in a group room."""
        r = S.rooms.get(tok)
        if not r:
            return self.send(404, None)
        search = q.get("search", "").lower()
        out = [
            {"id": a, "label": PEOPLE.get(a, a), "source": "users", "mentionId": a}
            for a in r["members"]
            if a != "me" and (search in a.lower() or search in PEOPLE.get(a, a).lower())
        ]
        if r["type"] != 1 and (search in "all" or search in r["displayName"].lower()):
            out.insert(0, {"id": "all", "label": r["displayName"], "source": "calls", "mentionId": "all"})
        return self.send(200, out[: int(q.get("limit", 20) or 20)])

    def parse_mentions(self, tok, text):
        """As Talk does: @"id" and @id of a member, and @all, become {mention-user1} / {mention-call1}."""
        r = S.rooms.get(tok) or {}
        params = {}

        def repl(mt):
            ident = mt.group(2) or mt.group(3)
            if ident == "all":
                key = f"mention-call{len(params) + 1}"
                params[key] = {"type": "call", "id": tok, "name": r.get("displayName", tok)}
            elif ident in r.get("members", []):
                key = f"mention-user{len(params) + 1}"
                params[key] = {"type": "user", "id": ident, "name": PEOPLE.get(ident, ident)}
            else:
                return mt.group(0)
            return mt.group(1) + "{" + key + "}"

        return re.sub(r'(^|\s)@(?:"([^"]+)"|([A-Za-z0-9_.\-]+))', repl, text), params

    def chat(self, tok, q):
        future = q.get("lookIntoFuture") == "1"
        last = int(q.get("lastKnownMessageId", 0) or 0)
        limit = int(q.get("limit", 100) or 100)
        tid = int(q.get("threadId", 0) or 0)
        timeout = min(int(q.get("timeout", 0) or 0), 30)

        def pick():
            ms = S.msgs[tok]
            if tid:
                ms = [x for x in ms if x["id"] == tid or x["_thread"] == tid]
            if future:
                return [x for x in ms if x["id"] > last][:limit]
            ms = [x for x in ms if not last or x["id"] < last]
            return list(reversed(ms[-limit:]))

        out = pick()
        if future and not out and timeout:
            end = time.time() + timeout
            with LOCK:
                while not out and time.time() < end:
                    LOCK.wait(end - time.time())
                    out = pick()
        if not out:
            return self.send(304, raw=b"", ctype="text/plain")
        return self.send(200, [S.message(tok, x) for x in out], headers={"X-Chat-Last-Given": str(out[-1]["id"])})


def ws_send(client, data, op=1):
    data = data.encode() if isinstance(data, str) else data
    n = len(data)
    head = bytes([0x80 | op, n]) if n < 126 else bytes([0x80 | op, 126]) + struct.pack(">H", n)
    with client["lock"]:
        try:
            client["w"].write(head + data)
            client["w"].flush()
        except OSError:
            pass


def notify_call(tok, actor):
    """Talk rings "me": a call notification and a push."""
    NOTIFS.append(
        {
            "notification_id": next(NOTIF_IDS),
            "app": "spreed",
            "user": "me",
            "datetime": time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime()),
            "object_type": "call",
            "object_id": tok,
            "subject": f"{PEOPLE.get(actor, actor)} wants to talk with you",
        }
    )
    push_all("notify_notification")


def push_all(text):
    for c in list(PUSH):
        ws_send(c, text)


def main():
    global DELAY, FROZEN_NOW, S
    ap = argparse.ArgumentParser()
    ap.add_argument("--delay-ms", type=int, default=80, help="added to every answer, like a real server")
    ap.add_argument("--port", type=int, default=8443)
    ap.add_argument("--bench", action="store_true", help="the fixed data of bench.py and parity.py")
    ap.add_argument("--demo", action="store_true", help="the data of the pictures for the listing (demo.py)")
    a = ap.parse_args()
    DELAY = a.delay_ms / 1000
    if a.bench:
        FROZEN_NOW = int(time.time()) // 86400 * 86400 - 60
        S = State()
        S.add_bench_room()
        FROZEN_NOW = None
    if a.demo:
        import demo

        PEOPLE.clear()
        PEOPLE.update(demo.PEOPLE)
        S = State(rooms=False)
        demo.fill(S, NOW())
        H.avatar = staticmethod(demo.avatar)
    mockcall.setup(S, NOTIFS, notify_call, ws_send, PEOPLE)
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), H)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(os.path.join(RUN, "cert.pem"), os.path.join(RUN, "key.pem"))
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    print(f"mock talk server on https://127.0.0.1:{a.port} ({len(S.rooms)} rooms)", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
