// Logic tests for calls: signaling transports, the call engine rules, ringing, the session cookie jar.
import "./stubs.js";
import { CookieJar, TalkApi, TalkError } from "./talkApi.js";
import {
  CallMethods,
  PERMISSIONS,
  callAbility,
  callFlagsFor,
  callNotifications,
  needsConsent,
  ringKey,
  shouldRing,
} from "./talkCall.js";
import { CallEngine, acceptOffer, connectAction, hasStreams, nickOf } from "./talkCallEngine.js";
import {
  ExternalSignaling,
  InternalSignaling,
  hpbUrl,
  iceServersOf,
  isSessionId,
  messageOf,
  participantOf,
  signalingFor,
  signalingModeOf,
} from "./talkCallSignaling.js";
import { gridLayout, railWidth, stageKey } from "./talkCallLayout.js";
import { callBarState } from "./talkUiCall.js";

let fails = 0;
const ok = (name, cond, extra = "") => {
  if (!cond) {
    fails++;
  }
  print((cond ? "ok   " : "FAIL ") + name + (extra ? "  " + extra : ""));
};
const tick = () => new Promise(r => Promise.resolve().then(r));
const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) {
    await tick();
  }
};

// Values that must never go into a log line.
const TEST_TICKET = "tkt-aaaa";
const SDP = "v=0\r\no=- 4611 2 IN IP4 127.0.0.1\r\n";
const ME = "session-me-AAAA";
const BOB = "session-bob-BBBB";
const logs = [];
const log = m => logs.push(String(m));

// --- settings and pure rules
ok(
  "hpbUrl https -> wss/spreed",
  hpbUrl("https://hpb.example/standalone-signaling/") === "wss://hpb.example/standalone-signaling/spreed",
);
ok("hpbUrl list: the first", hpbUrl(["https://a.example", "https://b.example"]) === "wss://a.example/spreed");
ok("hpbUrl http refused", hpbUrl("http://hpb.example") === null);
ok("hpbUrl ws refused", hpbUrl("ws://hpb.example") === null);
ok("hpbUrl with a password refused", hpbUrl("https://u:p@hpb.example") === null);
ok("hpbUrl with a query refused", hpbUrl("https://hpb.example/?x=1") === null);
ok("mode internal", signalingModeOf({ signalingMode: "internal", server: "" }) === "internal");
ok("mode external", signalingModeOf({ signalingMode: "external", server: "https://hpb.example" }) === "external");
ok("mode external over http: not usable", signalingModeOf({ signalingMode: "external", server: "http://h" }) === "");
ok("mode of no settings", signalingModeOf(null) === "");
let threw = null;
try {
  signalingFor({ signalingMode: "external", server: "http://h" }, {});
} catch (e) {
  threw = e;
}
ok("signalingFor refuses http", threw instanceof TalkError && threw.kind === "config");
ok("signalingFor internal", signalingFor({ signalingMode: "internal" }, { log }) instanceof InternalSignaling);

const ice = iceServersOf({
  stunservers: [{ urls: ["stun:stun.example:443", "https://evil.example"] }, { urls: "javascript:x" }],
  turnservers: [
    { urls: ["turn:turn.example:3478?transport=udp", "turns:turn.example:443"], username: "u", credential: "c" },
    { urls: ["turn:noauth.example"] },
  ],
});
ok(
  "iceServersOf: only stun/turn/turns, turn with credentials",
  JSON.stringify(ice) ===
    JSON.stringify([
      { urls: ["stun:stun.example:443"] },
      { urls: ["turn:turn.example:3478?transport=udp", "turns:turn.example:443"], username: "u", credential: "c" },
    ]),
  JSON.stringify(ice),
);
ok("iceServersOf of nothing", iceServersOf({}).length === 0);

ok("session id ok", isSessionId(ME) && isSessionId("abc+/=_#.-"));
ok("session id refused", !isSessionId("") && !isSessionId("a b") && !isSessionId("<x>") && !isSessionId(7));
const pInt = participantOf({ sessionId: BOB, inCall: 7, userId: "bob", actorType: "users", actorId: "bob" });
ok("participant internal", pInt.sessionId === BOB && pInt.inCall === 7 && pInt.userId === "bob");
const pExt = participantOf({ sessionid: BOB, incall: "3", userid: "bob", roomsessionid: "nc-1", internal: true });
ok("participant HPB", pExt.inCall === 3 && pExt.nextcloudSessionId === "nc-1" && pExt.internal === true);
ok("participant without a valid session id", participantOf({ sessionId: "<img>" }) === null);
ok("message: default room type", messageOf({ type: "offer" }, BOB)?.roomType === "video");
ok("message: bad room type", messageOf({ type: "offer", roomType: "x" }, BOB) === null);
ok("message: bad sender", messageOf({ type: "offer" }, "a b") === null);

ok("hasStreams", hasStreams(3) && hasStreams(5) && !hasStreams(1) && !hasStreams(0));
const other = (sessionId, inCall) => ({ sessionId, inCall });
ok(
  "mesh: no own media: none",
  connectAction({ mcu: false, mySession: "b", myFlags: 1, other: other("a", 7) }) === "none",
);
ok(
  "mesh: other has no media: offer",
  connectAction({ mcu: false, mySession: "a", myFlags: 7, other: other("b", 1) }) === "offer",
);
ok(
  "mesh: smaller other id: offer",
  connectAction({ mcu: false, mySession: "b", myFlags: 3, other: other("a", 3) }) === "offer",
);
ok(
  "mesh: larger other id: wait",
  connectAction({ mcu: false, mySession: "a", myFlags: 3, other: other("b", 3) }) === "wait",
);
ok(
  "mcu: publisher: request",
  connectAction({ mcu: true, mySession: "a", myFlags: 1, other: other("b", 3) }) === "request",
);
ok("mcu: no media: none", connectAction({ mcu: true, mySession: "a", myFlags: 7, other: other("b", 1) }) === "none");
ok("collision: larger sender wins", acceptOffer({ mySession: "a", from: "b", haveLocalOffer: true }));
ok("collision: own larger offer wins", !acceptOffer({ mySession: "b", from: "a", haveLocalOffer: true }));
ok("no collision: answer", acceptOffer({ mySession: "b", from: "a", haveLocalOffer: false }));
ok("nick: string", nickOf("Bob") === "Bob");
ok("nick: object, bidi removed", nickOf({ name: "Bo\u202eb" }) === "Bob");
ok("nick: bad", nickOf(42) === "" && nickOf(null) === "");
ok("flags", callFlagsFor({ audio: true, video: false }) === 3 && callFlagsFor({ audio: false, video: true }) === 5);

// --- abilities, consent, ringing rules
const room = (extra = {}) => ({ token: "abcd1234", type: 1, name: "bob", hasCall: false, permissions: 254, ...extra });
const can = a => [a.start, a.join, a.audio, a.video].map(Number).join("");
ok("ability: all", can(callAbility({ room: room() })) === "1111");
ok(
  "ability: note to self: none, no reason",
  (a => can(a) === "0000" && a.reason === "")(callAbility({ room: room({ type: 6 }) })),
);
ok("ability: safe mode", callAbility({ room: room(), sendMode: "note-to-self" }).reason.includes("safe mode"));
ok("ability: calls off on the server", !callAbility({ room: room(), callConfig: { enabled: false } }).join);
ok("ability: e2e encrypted calls", !callAbility({ room: room(), callConfig: { "end-to-end-encryption": true } }).join);
ok("ability: read-only", !callAbility({ room: room({ readOnly: 1 }) }).join);
ok("ability: lobby, not a moderator", !callAbility({ room: room({ lobbyState: 1, participantType: 3 }) }).join);
ok("ability: lobby, moderator", callAbility({ room: room({ lobbyState: 1, participantType: 2 }) }).join);
const perms = PERMISSIONS.CUSTOM | PERMISSIONS.JOIN_CALL | PERMISSIONS.PUBLISH_AUDIO;
ok("ability: join, audio only", can(callAbility({ room: room({ permissions: perms }) })) === "0110");
ok("ability: no join: reason", callAbility({ room: room({ permissions: 1 }) }).reason !== "");
ok(
  "ability: no permissions field (old Talk): all",
  can(callAbility({ room: room({ permissions: undefined }) })) === "1111",
);
ok("consent: off", !needsConsent({ "recording-consent": 0 }, { recordingConsent: 1 }));
ok("consent: required", needsConsent({ "recording-consent": 1 }, {}));
ok("consent: optional, room on", needsConsent({ "recording-consent": 2 }, { recordingConsent: 1 }));
ok("consent: optional, room off", !needsConsent({ "recording-consent": 2 }, { recordingConsent: 0 }));

const notes = callNotifications([
  { app: "spreed", object_type: "call", object_id: "abcd1234", notification_id: 9 },
  { app: "spreed", object_type: "chat", object_id: "zzzz9999", notification_id: 10 },
  { app: "other", object_type: "call", object_id: "yyyy8888", notification_id: 11 },
  { app: "spreed", object_type: "call", object_id: "../x", notification_id: 12 },
]);
ok("call notifications: only Talk calls, valid tokens", [...notes].join() === "abcd1234,9");
ok("call notifications of no list", callNotifications(null).size === 0);
const now = 1_000_000_000_000;
const calling = room({ hasCall: true, callStartTime: now / 1000 - 5 });
const ringArgs = (extra = {}) => ({
  room: calling,
  notified: true,
  nowMs: now,
  dismissed: new Set(),
  activeToken: "",
  ...extra,
});
ok("ring: new call", shouldRing(ringArgs()));
ok("ring: no notification", !shouldRing(ringArgs({ notified: false })));
ok("ring: in the call already", !shouldRing(ringArgs({ room: { ...calling, participantFlags: 1 } })));
ok("ring: too old", !shouldRing(ringArgs({ nowMs: now + 60000 })));
ok("ring: declined", !shouldRing(ringArgs({ dismissed: new Set([ringKey(calling)]) })));
ok("ring: the active call", !shouldRing(ringArgs({ activeToken: calling.token })));
ok("ring: no call", !shouldRing(ringArgs({ room: { ...calling, hasCall: false } })));

// --- ringing in the account: room list changes
{
  const acc = Object.assign(Object.create(CallMethods), {
    _rooms: new Map(),
    _setting: () => "all",
    LOG: log,
    _api: { ocs: async () => ({ data: [] }) },
  });
  acc._initCalls({ call: { enabled: true } });
  let checks = 0;
  acc._ringCheck = async () => checks++;
  const r = room({ hasCall: false, callStartTime: 0 });
  acc._rooms.set(r.token, r);
  acc._callRoomUpdate(r);
  ok("room update: no call: no check", acc._ringPending.size === 0);
  r.hasCall = true;
  r.callStartTime = 100;
  acc._callRoomUpdate(r);
  ok("room update: call starts: check", acc._ringPending.has(r.token));
  acc._ringPending.clear();
  acc._callRoomUpdate(r);
  ok("room update: same call: no new check", acc._ringPending.size === 0);
  r.callStartTime = 200;
  acc._callRoomUpdate(r);
  ok("room update: next call between two room lists: check", acc._ringPending.has(r.token));

  // a ring stops when the call ends, or when I join it on another device
  acc._ringing.set(r.token, { id: 1, token: r.token, key: ringKey(r) });
  r.participantFlags = 1;
  acc._callRoomUpdate(r);
  ok("ring stops: in the call on another device", !acc.isRinging(r.token));
  acc._ringing.set(r.token, { id: 2, token: r.token, key: ringKey(r) });
  r.participantFlags = 0;
  r.hasCall = false;
  acc._callRoomUpdate(r);
  ok("ring stops: the call ended", !acc.isRinging(r.token));

  // notifications: ring only for the rooms of the check, and only when the user may join
  let started = [];
  acc._startRing = rm => started.push(rm.token);
  r.hasCall = true;
  r.callStartTime = Math.floor(Date.now() / 1000);
  const list = [{ app: "spreed", object_type: "call", object_id: r.token, notification_id: 1 }];
  acc._ringFromNotifications(list, new Set(["other123"]));
  ok("ring: not for other rooms of the check", started.length === 0);
  acc._ringFromNotifications(list);
  ok("ring: starts", started.join() === r.token);
  started = [];
  r.permissions = 1;
  acc._ringFromNotifications(list);
  ok("ring: not when the user may not join", started.length === 0);
  started = [];
  r.permissions = 254;
  acc._setting = () => "note-to-self";
  acc._ringFromNotifications(list);
  ok("ring: not in safe mode", started.length === 0);
}

// --- call bar
const ab = { start: true, join: true, audio: true, video: true, reason: "" };
ok("bar: idle", JSON.stringify(callBarState({ room: room(), ability: ab }).show) === '["audio","video"]');
ok("bar: call in progress", callBarState({ room: room({ hasCall: true }), ability: ab }).status === "Call in progress");
ok(
  "bar: ringing",
  callBarState({ room: room({ hasCall: true }), ability: ab, ringing: true }).status === "Incoming call",
);
const inCall = callBarState({ room: room({ hasCall: true }), ability: ab, inThisCall: true, audioOn: false });
ok("bar: in this call, muted", inCall.status === "In call" && inCall.muted && inCall.show.includes("leave"));
ok(
  "bar: note to self: hidden",
  !callBarState({ room: room({ type: 6 }), ability: callAbility({ room: room({ type: 6 }) }) }).visible,
);
const noJoin = callAbility({ room: room({ hasCall: true, permissions: 1 }) });
ok(
  "bar: may not join: disabled, reason",
  (s => s.disabled && s.reason)(callBarState({ room: room({ hasCall: true }), ability: noJoin })),
);

// --- cookie jar and session requests
{
  const jar = new CookieJar();
  jar.store(["nc_session_id=abc123; path=/; secure; HttpOnly", "oc_sessionPassphrase=xyz%2F; path=/", "bad name=1"]);
  ok("jar: stores", jar.header() === "nc_session_id=abc123; oc_sessionPassphrase=xyz%2F", jar.header());
  jar.store(["nc_session_id=deleted; expires=Thu, 01 Jan 1970 00:00:00 GMT"]);
  ok("jar: deleted", jar.header() === "oc_sessionPassphrase=xyz%2F");
  jar.store(["oc_sessionPassphrase=1; Max-Age=0"]);
  ok("jar: max-age 0", jar.size === 0);
  jar.store(["x=a\u0001b", "y=" + "a".repeat(5000)]);
  ok("jar: bad values refused", jar.size === 0);

  const api = new TalkApi("https://cloud.example", "u", "p");
  const seen = [];
  let fetches = 0;
  api._fetch = async () => {
    fetches++;
    return { status: 200, ok: true, json: async () => ({ ocs: { data: {} } }), headers: { get: () => null } };
  };
  api._sessionTransport = async (url, init) => {
    seen.push({ url, cookie: init.headers.Cookie || "", auth: !!init.headers.Authorization });
    return {
      status: 200,
      ok: true,
      statusText: "OK",
      headers: { get: () => null },
      setCookies: ["nc_session_id=s1; path=/"],
      json: async () => ({ ocs: { data: { sessionId: ME } } }),
    };
  };
  const callJar = new CookieJar();
  await api.ocs("POST", "/ocs/v2.php/apps/spreed/api/v4/room/abcd1234/participants/active", { jar: callJar });
  await api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v3/signaling/settings", { jar: callJar });
  ok(
    "session request: cookie of the first answer in the second request",
    seen[0].cookie === "" && seen[1].cookie === "nc_session_id=s1",
  );
  ok(
    "session request: with the login",
    seen.every(s => s.auth),
  );
  await api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v4/room");
  ok("request without a jar: normal fetch, no session cookie", fetches === 1 && seen.length === 2);
}

// --- internal signaling: long poll and POST with the jar
{
  const requests = [];
  let polls = 0;
  let releasePoll;
  const api = {
    async ocs(method, path, opts) {
      requests.push({ method, path, opts });
      if (method === "POST") {
        return { data: null };
      }
      polls++;
      if (polls === 1) {
        return {
          data: [
            {
              type: "usersInRoom",
              data: [{ sessionId: ME, inCall: 7 }, { sessionId: BOB, inCall: 3 }, { sessionId: "x y" }],
            },
            {
              type: "message",
              data: JSON.stringify({
                from: BOB,
                to: ME,
                type: "offer",
                roomType: "video",
                sid: "1",
                payload: { sdp: SDP },
              }),
            },
            { type: "message", data: "{not json" },
          ],
        };
      }
      return new Promise((resolve, reject) => {
        releasePoll = resolve;
        opts.signal.addEventListener?.("abort", () =>
          reject(Object.assign(new Error("abort"), { name: "AbortError" })),
        );
      });
    },
  };
  globalThis.AbortController ??= class {
    constructor() {
      const listeners = [];
      this.signal = { aborted: false, addEventListener: (t, fn) => listeners.push(fn) };
      this.abort = () => {
        this.signal.aborted = true;
        listeners.forEach(fn => fn());
      };
    }
  };
  const jar = new CookieJar();
  const sig = new InternalSignaling({ api, token: "abcd1234", jar, log });
  const people = [];
  sig.on("participants", list => people.push(list));
  await sig.connect();
  await sig.joinRoom(ME);
  await settle();
  const msgs = [];
  sig.on("message", m => msgs.push(m));
  await settle();
  ok("internal: poll with the jar", requests[0].method === "GET" && requests[0].opts.jar === jar);
  ok("internal: usersInRoom", people.length === 1 && people[0].length === 2);
  ok(
    "internal: early offer comes to a late listener",
    msgs.length === 1 && msgs[0].type === "offer" && msgs[0].from === BOB,
  );
  sig.send(BOB, { type: "answer", roomType: "video", sid: "1", payload: { sdp: SDP } });
  sig.send("bad id", { type: "answer" });
  await settle();
  const post = requests.find(r => r.method === "POST");
  const batch = JSON.parse(post.opts.body.messages);
  ok("internal: POST with the jar", post.opts.jar === jar);
  ok(
    "internal: message format",
    batch.length === 1 && batch[0].ev === "message" && batch[0].sessionId === ME && JSON.parse(batch[0].fn).to === BOB,
  );
  sig.close();
  await settle();
  ok("internal: close stops the poll", polls === 2 && typeof releasePoll === "function");

  // errors: 409 duplicate session, 404 gone
  for (const [status, reason] of [
    [409, "duplicate"],
    [404, "gone"],
    [400, "gone"],
  ]) {
    const s = new InternalSignaling({
      api: {
        async ocs() {
          throw new TalkError("client", status, "x");
        },
      },
      token: "abcd1234",
      jar,
      log,
    });
    const ended = [];
    s.on("ended", r => ended.push(r));
    await s.joinRoom(ME);
    await settle();
    ok(`internal: ${status} ends: ${reason}`, ended.join() === reason);
  }
}

// --- external signaling (HPB) with a fake websocket
class FakeWS {
  static all = [];
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.sent = [];
    FakeWS.all.push(this);
  }
  send(s) {
    this.sent.push(JSON.parse(s));
  }
  close() {
    this.readyState = 3;
  }
  get last() {
    return this.sent[this.sent.length - 1];
  }
  recv(msg) {
    this.onmessage({ data: JSON.stringify(msg) });
  }
}
{
  const settings = {
    signalingMode: "external",
    server: "https://hpb.example/",
    userId: "me",
    ticket: TEST_TICKET,
    helloAuthParams: { "1.0": { userid: "me", ticket: TEST_TICKET }, "2.0": { token: "jwt-aaaa" } },
  };
  const sig = new ExternalSignaling({
    settings,
    server: "https://cloud.example",
    token: "abcd1234",
    WebSocket: FakeWS,
    refreshSettings: async () => ({ ...settings, helloAuthParams: { "2.0": { token: "jwt-bbbb" } } }),
    log,
  });
  const connected = sig.connect();
  const ws = FakeWS.all[0];
  ok("hpb: wss URL", ws.url === "wss://hpb.example/spreed");
  ws.onopen();
  ws.recv({ type: "welcome", welcome: { features: ["hello-v2", "mcu"] } });
  const hello = ws.last;
  ok(
    "hpb: hello v2 with the token and the backend URL",
    hello.type === "hello" &&
      hello.hello.version === "2.0" &&
      hello.hello.auth.params.token === "jwt-aaaa" &&
      hello.hello.auth.url === "https://cloud.example/ocs/v2.php/apps/spreed/api/v3/signaling/backend",
  );
  // a stale token: new settings, hello again (once)
  ws.recv({ id: hello.id, type: "error", error: { code: "token_expired" } });
  await settle();
  const hello2 = ws.last;
  ok("hpb: expired token: hello with new settings", hello2.hello.auth.params.token === "jwt-bbbb");
  ws.recv({ id: hello2.id, type: "hello", hello: { sessionid: ME, resumeid: "resume-1", server: { features: [] } } });
  await connected;
  ok("hpb: session and media server", sig.sessionId === ME && sig.mcu);
  const joined = sig.joinRoom("nc-room-session");
  const room = ws.last;
  ok(
    "hpb: room join with the Nextcloud session",
    room.type === "room" && room.room.roomid === "abcd1234" && room.room.sessionid === "nc-room-session",
  );
  ws.recv({ id: room.id, type: "room", room: { roomid: "abcd1234" } });
  await joined;

  const people = [];
  sig.on("participants", list => people.push(list));
  ws.recv({
    type: "event",
    event: {
      target: "room",
      type: "join",
      join: [{ sessionid: BOB, userid: "bob", user: { displayname: "Bob\u202e" } }],
    },
  });
  ok("hpb: join event: name from the server", sig.nameOf(BOB) === "Bob\u202e" && people.at(-1).length === 1);
  ws.recv({
    type: "event",
    event: {
      target: "participants",
      type: "update",
      update: { roomid: "abcd1234", users: [{ sessionId: BOB, inCall: 7 }] },
    },
  });
  ok("hpb: participants update", people.at(-1).find(p => p.sessionId === BOB).inCall === 7);

  const msgs = [];
  sig.on("message", m => msgs.push(m));
  ws.recv({
    type: "message",
    message: {
      sender: { sessionid: BOB },
      data: { type: "offer", roomType: "video", sid: "7", payload: { sdp: SDP } },
    },
  });
  ws.recv({ type: "control", control: { sender: { sessionid: BOB }, data: { action: "forceMute", peerId: ME } } });
  ok(
    "hpb: message and control",
    msgs.length === 2 && msgs[0].type === "offer" && msgs[1].payload.action === "forceMute",
  );

  sig.send(BOB, { type: "answer", roomType: "video", sid: "7", payload: { sdp: SDP } });
  const answer = ws.last;
  ok(
    "hpb: send to a session",
    answer.type === "message" && answer.message.recipient.sessionid === BOB && answer.message.data.to === BOB,
  );
  sig.requestOffer(BOB);
  ok("hpb: requestoffer", ws.last.message.data.type === "requestoffer" && ws.last.message.recipient.sessionid === BOB);

  // connection lost: resume with the resume id; a new session id resets the peers
  const states = [];
  sig.on("state", s => states.push(s));
  ws.onclose({ code: 1006 });
  ok("hpb: closed: reconnecting", states.includes("reconnecting"));
  sig._open(); // the reconnect timer (fake timers do not run)
  const ws2 = FakeWS.all[1];
  ws2.onopen();
  ws2.recv({ type: "welcome", welcome: { features: ["hello-v2", "mcu"] } });
  ok("hpb: resume", ws2.last.hello.resumeid === "resume-1");
  ws2.recv({ id: ws2.last.id, type: "hello", hello: { sessionid: "session-new-CCCC", server: { features: [] } } });
  await settle();
  ok(
    "hpb: new session: session-changed and room join again",
    states.includes("session-changed") && ws2.last.type === "room",
  );

  const ended = [];
  sig.on("ended", r => ended.push(r));
  ws2.recv({
    type: "event",
    event: { target: "participants", type: "update", update: { roomid: "abcd1234", all: true, incall: 0 } },
  });
  ok("hpb: call ended for all", ended.join() === "ended");
  ok(
    "hpb: bye on close",
    ws2.sent.some(m => m.type === "bye"),
  );

  // hello v1 when the server has no hello-v2
  const sig1 = new ExternalSignaling({
    settings,
    server: "https://cloud.example",
    token: "abcd1234",
    WebSocket: FakeWS,
    log,
  });
  sig1.connect().catch(() => {});
  const ws3 = FakeWS.all[2];
  ws3.recv({ type: "welcome", welcome: { features: [] } });
  ok(
    "hpb: hello v1 with the ticket",
    ws3.last.hello.version === "1.0" && ws3.last.hello.auth.params.ticket === TEST_TICKET,
  );
  sig1.close();
}

// --- call engine with fake WebRTC: mesh and media server
class FakePC {
  constructor() {
    this.signalingState = "stable";
    this.remoteDescription = null;
    this.transceivers = [];
  }
  addTransceiver(t, o) {
    this.transceivers.push({ t, o, receiver: { track: null }, sender: { replaceTrack: async () => {} } });
  }
  getTransceivers() {
    return this.transceivers;
  }
  createDataChannel(label) {
    return { label, close() {}, send() {} };
  }
  async createOffer() {
    return { type: "offer", sdp: SDP };
  }
  async createAnswer() {
    return { type: "answer", sdp: SDP };
  }
  async setLocalDescription(d) {
    this.localDescription = d;
    this.signalingState = d.type === "offer" ? "have-local-offer" : "stable";
  }
  async setRemoteDescription(d) {
    this.remoteDescription = d;
    this.signalingState = d.type === "offer" ? "have-remote-offer" : "stable";
    // An offer with audio and video: the receiving transceivers, as a browser makes them.
    if (d.type === "offer" && !this.transceivers.length) {
      for (const kind of ["audio", "video"]) {
        const sender = { track: null, replaceTrack: async t => (sender.track = t) };
        this.transceivers.push({ direction: "recvonly", receiver: { track: { kind } }, sender });
      }
    }
  }
  async addIceCandidate() {}
  close() {
    this.closed = true;
  }
}
const fakeWin = { RTCPeerConnection: FakePC, MediaStream: class {} };
const track = kind => ({ kind, readyState: "live", enabled: true, stop() {} });
const stream = () => {
  const tracks = [track("audio"), track("video")];
  return { getTracks: () => tracks };
};
class FakeSignaling {
  constructor(mcu) {
    this.mcu = mcu;
    this.sessionId = ME;
    this.sent = [];
    this.requests = [];
    this.handlers = {};
  }
  on(ev, fn) {
    this.handlers[ev] = fn;
  }
  participants() {
    return [];
  }
  send(to, data) {
    this.sent.push({ to, ...data });
  }
  requestOffer(to) {
    this.requests.push(to);
  }
}
{
  // mesh: I have the larger session id and media: the other with the smaller id is offered to
  const sig = new FakeSignaling(false);
  const engine = new CallEngine({
    win: fakeWin,
    signaling: sig,
    iceServers: [],
    localStream: stream(),
    flags: 7,
    nick: "Me",
    log,
  });
  engine.start();
  sig.handlers.participants([
    { sessionId: ME, inCall: 7 },
    { sessionId: "session-a-0000", inCall: 7 },
  ]);
  await settle();
  const offer = sig.sent.find(m => m.type === "offer");
  ok("mesh: offer to the smaller session id", offer?.to === "session-a-0000" && offer.payload.nick === "Me");
  // collision: an offer of the smaller id while my offer waits: my offer wins
  await sig.handlers.message({
    from: "session-a-0000",
    type: "offer",
    roomType: "video",
    sid: "9",
    payload: { sdp: SDP },
  });
  await settle();
  ok("mesh: collision: own offer stays", !sig.sent.some(m => m.type === "answer"));
  // the answer of the other side
  await sig.handlers.message({
    from: "session-a-0000",
    type: "answer",
    roomType: "video",
    sid: offer.sid,
    payload: { sdp: SDP, nick: "A\u202e" },
  });
  ok(
    "mesh: answer accepted, nick without bidi",
    engine.peers.get("session-a-0000|video").answered && engine.remote.get("session-a-0000").nick === "A",
  );
  // the other leaves the call: its connection closes
  const pc = engine.peers.get("session-a-0000|video").pc;
  sig.handlers.participants([
    { sessionId: ME, inCall: 7 },
    { sessionId: "session-a-0000", inCall: 0 },
  ]);
  ok("mesh: left the call: connection closed", pc.closed && engine.peers.size === 0);
  // own entry leaves the call (ended for all): "ended"
  let ended = 0;
  engine.on("ended", () => ended++);
  sig.handlers.participants([{ sessionId: ME, inCall: 0 }]);
  ok("mesh: removed from the call: ended", ended === 1);
  engine.stop();

  // mesh: the other has the larger id: wait for its offer, then answer
  const sig2 = new FakeSignaling(false);
  const e2 = new CallEngine({
    win: fakeWin,
    signaling: sig2,
    iceServers: [],
    localStream: stream(),
    flags: 3,
    nick: "Me",
    log,
  });
  e2.start();
  sig2.handlers.participants([{ sessionId: "session-zz-9999", inCall: 3 }]);
  await settle();
  ok("mesh: larger id: no offer", sig2.sent.length === 0);
  await sig2.handlers.message({
    from: "session-zz-9999",
    type: "offer",
    roomType: "video",
    sid: "5",
    payload: { sdp: SDP },
  });
  await settle();
  const ans = sig2.sent.find(m => m.type === "answer");
  ok("mesh: answer with the sid of the offer", ans?.to === "session-zz-9999" && ans.sid === "5");
  const sends = pc => pc.transceivers.filter(t => t.direction === "sendrecv" && t.sender.track).length;
  ok("mesh: own audio and video on the video connection", sends(e2.peers.get("session-zz-9999|video").pc) === 2);
  await sig2.handlers.message({
    from: "session-zz-9999",
    type: "offer",
    roomType: "screen",
    sid: "6",
    payload: { sdp: SDP },
  });
  await settle();
  const screenPeer = e2.peers.get("session-zz-9999|screen");
  ok(
    "mesh: a received screen share: answer without own media",
    screenPeer?.answered && sends(screenPeer.pc) === 0 && sig2.sent.some(m => m.type === "answer" && m.sid === "6"),
  );
  e2.stop();

  // media server: publish to the own session, request the offers of the others, answer them
  const sig3 = new FakeSignaling(true);
  const e3 = new CallEngine({
    win: fakeWin,
    signaling: sig3,
    iceServers: [],
    localStream: stream(),
    flags: 7,
    nick: "Me",
    log,
  });
  e3.start();
  sig3.handlers.participants([
    { sessionId: ME, inCall: 7 },
    { sessionId: BOB, inCall: 3 },
    { sessionId: "session-listener-1", inCall: 1 },
  ]);
  await settle();
  const pub = sig3.sent.find(m => m.type === "offer");
  ok("mcu: publisher offer to the own session", pub?.to === ME && e3.peers.has("self"));
  ok("mcu: requestoffer only for people with media", sig3.requests.join() === BOB);
  await sig3.handlers.message({ from: ME, type: "answer", roomType: "video", sid: pub.sid, payload: { sdp: SDP } });
  ok("mcu: media server answer", e3.peers.get("self").answered);
  await sig3.handlers.message({ from: BOB, type: "offer", roomType: "video", sid: "s1", payload: { sdp: SDP } });
  await settle();
  const sub = e3.peers.get(`${BOB}|video`);
  ok(
    "mcu: subscriber answers the offer",
    sub?.kind === "subscriber" && sig3.sent.some(m => m.type === "answer" && m.to === BOB),
  );
  e3.stop();
}

// --- call window layout: grid, stage and rail
{
  const fits = (n, width, height) => {
    const g = gridLayout({ count: n, width, height });
    const rows = Math.ceil(n / g.cols);
    return (
      g.cols * g.tileW + 8 * (g.cols - 1) <= width &&
      rows * g.tileH + 8 * (rows - 1) <= height &&
      Math.abs(g.tileW / g.tileH - 16 / 9) < 0.02
    );
  };
  ok("grid: one tile fills the width of a 16:9 area", gridLayout({ count: 1, width: 960, height: 540 }).tileW === 960);
  ok("grid: two tiles side by side in a wide area", gridLayout({ count: 2, width: 1200, height: 400 }).cols === 2);
  ok(
    "grid: two tiles one above the other in a tall area",
    gridLayout({ count: 2, width: 400, height: 900 }).cols === 1,
  );
  ok(
    "grid: the tiles fit at 16:9",
    [
      [1, 960, 540],
      [3, 900, 500],
      [7, 1280, 640],
      [2, 700, 200],
    ].every(([n, w, h]) => fits(n, w, h)),
  );
  ok("rail: 20 % of the width", railWidth({ width: 1200 }) === 240);
  ok("rail: at least 160 px", railWidth({ width: 600 }) === 160);
  ok("rail: at most 280 px", railWidth({ width: 2400 }) === 280);
  ok("rail: the stage keeps one half in a narrow window", railWidth({ width: 300 }) === 146);
  const tile = (key, screen = false) => ({ key, screen });
  ok("stage: no screen share, no stage", stageKey([tile("self"), tile("b|video")]) === null);
  ok("stage: the screen share", stageKey([tile("self"), tile("b|video"), tile("b|screen", true)]) === "b|screen");
  ok(
    "stage: the newest of two screen shares",
    stageKey([tile("self"), tile("b|screen", true), tile("c|video"), tile("c|screen", true)]) === "c|screen",
  );
}

// --- logs: no SDP, tickets, tokens or session ids
const leaked = logs.filter(l => /v=0|tkt-|jwt-|session-|nc-room|resume-1/.test(l));
ok("logs: no SDP, ticket or session id", leaked.length === 0 && logs.length > 0, JSON.stringify(leaked.slice(0, 3)));

print(fails ? `${fails} FAILED` : "all passed");
