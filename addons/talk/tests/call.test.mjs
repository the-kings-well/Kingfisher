// Calls: the call rules, ringing, a call from its start to its end, the call bar, the session requests, the signaling
// transports (internal and the high-performance backend), the call engine with fake WebRTC, and the call window layout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAROL, FIN, NOTE, office } from "./lib/office.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { fakeTalk, ocs } from "./lib/talk.mjs";
import { CookieJar, TalkApi, TalkError } from "../core/talkApi.mjs";
import {
  PERMISSIONS,
  RING_MS,
  callAbility,
  callBarState,
  callFlagsFor,
  callNotifications,
  needsConsent,
  ringKey,
  shouldRing,
} from "../core/talkCall.mjs";
import { CallEngine, acceptOffer, connectAction, hasStreams, nickOf, screenSdp } from "../core/talkCallEngine.mjs";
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
} from "../core/talkCallSignaling.mjs";
import { gridLayout, railWidth, stageKey } from "../core/talkCallLayout.mjs";

// Values that must never go into a log line.
const TEST_TICKET = "tkt-aaaa";
const SDP = "v=0\r\no=- 4611 2 IN IP4 127.0.0.1\r\n";
const ME = "session-me-AAAA";
const BOB = "session-bob-BBBB";
const logs = [];
const log = (m, e) => logs.push(`${m} ${e?.message ?? ""}`);

// --- the signaling settings

test("the signaling server address: https only, without login, query or plain websocket", () => {
  assert.equal(hpbUrl("https://hpb.example/standalone-signaling/"), "wss://hpb.example/standalone-signaling/spreed");
  assert.equal(hpbUrl(["https://a.example", "https://b.example"]), "wss://a.example/spreed", "a list: the first");
  assert.equal(hpbUrl("http://hpb.example"), null);
  assert.equal(hpbUrl("ws://hpb.example"), null);
  assert.equal(hpbUrl("https://u:p@hpb.example"), null);
  assert.equal(hpbUrl("https://hpb.example/?x=1"), null);
});

test("the signaling mode: internal, or external over https only", () => {
  assert.equal(signalingModeOf({ signalingMode: "internal", server: "" }), "internal");
  assert.equal(signalingModeOf({ signalingMode: "external", server: "https://hpb.example" }), "external");
  assert.equal(signalingModeOf({ signalingMode: "external", server: "http://h" }), "", "over http: not usable");
  assert.equal(signalingModeOf(null), "");
  assert.throws(
    () => signalingFor({ signalingMode: "external", server: "http://h" }, {}),
    e => e instanceof TalkError && e.kind === "config",
  );
  assert.ok(signalingFor({ signalingMode: "internal" }, { log }) instanceof InternalSignaling);
});

test("the ICE servers: only stun, turn and turns; turn only with credentials", () => {
  const ice = iceServersOf({
    stunservers: [{ urls: ["stun:stun.example:443", "https://evil.example"] }, { urls: "javascript:x" }],
    turnservers: [
      { urls: ["turn:turn.example:3478?transport=udp", "turns:turn.example:443"], username: "u", credential: "c" },
      { urls: ["turn:noauth.example"] },
    ],
  });
  assert.deepEqual(ice, [
    { urls: ["stun:stun.example:443"] },
    { urls: ["turn:turn.example:3478?transport=udp", "turns:turn.example:443"], username: "u", credential: "c" },
  ]);
  assert.equal(iceServersOf({}).length, 0);
});

test("session ids, participants and signaling messages from the server are checked", () => {
  assert.ok(isSessionId(ME) && isSessionId("abc+/=_#.-"));
  for (const bad of ["", "a b", "<x>", 7]) {
    assert.ok(!isSessionId(bad), String(bad));
  }
  const internal = participantOf({ sessionId: BOB, inCall: 7, userId: "bob", actorType: "users", actorId: "bob" });
  assert.equal(internal.sessionId, BOB);
  assert.equal(internal.inCall, 7);
  assert.equal(internal.userId, "bob");
  const hpb = participantOf({ sessionid: BOB, incall: "3", userid: "bob", roomsessionid: "nc-1", internal: true });
  assert.equal(hpb.inCall, 3);
  assert.equal(hpb.nextcloudSessionId, "nc-1");
  assert.equal(hpb.internal, true);
  assert.equal(participantOf({ sessionId: "<img>" }), null, "no valid session id");
  assert.equal(messageOf({ type: "offer" }, BOB)?.roomType, "video", "the default room type");
  assert.equal(messageOf({ type: "offer", roomType: "x" }, BOB), null, "a bad room type");
  assert.equal(messageOf({ type: "offer" }, "a b"), null, "a bad sender");
});

// --- the call engine rules

test("who sends the offer: mesh by session id, media server by request", () => {
  assert.ok(hasStreams(3) && hasStreams(5) && !hasStreams(1) && !hasStreams(0));
  const other = (sessionId, inCall) => ({ sessionId, inCall });
  const action = (mcu, mySession, myFlags, o) => connectAction({ mcu, mySession, myFlags, other: o });
  assert.equal(action(false, "b", 1, other("a", 7)), "none", "mesh: no own media");
  assert.equal(action(false, "a", 7, other("b", 1)), "offer", "mesh: the other has no media");
  assert.equal(action(false, "b", 3, other("a", 3)), "offer", "mesh: the other has the smaller id");
  assert.equal(action(false, "a", 3, other("b", 3)), "wait", "mesh: the other has the larger id");
  assert.equal(action(true, "a", 1, other("b", 3)), "request", "media server: the other publishes");
  assert.equal(action(true, "a", 7, other("b", 1)), "none", "media server: the other has no media");
});

test("two offers at the same time: the offer of the larger session id wins", () => {
  assert.ok(acceptOffer({ mySession: "a", from: "b", haveLocalOffer: true }));
  assert.ok(!acceptOffer({ mySession: "b", from: "a", haveLocalOffer: true }));
  assert.ok(acceptOffer({ mySession: "b", from: "a", haveLocalOffer: false }), "no own offer: answer");
});

test("the nick of a peer has no bidi characters; the call flags", () => {
  assert.equal(nickOf("Bob"), "Bob");
  assert.equal(nickOf({ name: "Bo\u202eb" }), "Bob");
  assert.equal(nickOf(42), "");
  assert.equal(nickOf(null), "");
  assert.equal(callFlagsFor({ audio: true, video: false }), 3);
  assert.equal(callFlagsFor({ audio: false, video: true }), 5);
});

// --- abilities, consent, ringing rules
const room = (extra = {}) => ({ token: "abcd1234", type: 1, name: "bob", hasCall: false, permissions: 254, ...extra });
const can = a => [a.start, a.join, a.audio, a.video, a.screen].map(Number).join("");

test("what the user may do in a call: the room, the permissions and the server settings", () => {
  assert.equal(can(callAbility({ room: room() })), "11111");
  const note = callAbility({ room: room({ type: 6 }) });
  assert.equal(can(note), "00000", "note to self");
  assert.equal(note.reason, "", "note to self: no reason");
  assert.match(callAbility({ room: room(), sendMode: "note-to-self" }).reason, /Only Note to self/);
  assert.ok(!callAbility({ room: room(), callConfig: { enabled: false } }).join, "calls off on the server");
  assert.ok(!callAbility({ room: room(), callConfig: { "end-to-end-encryption": true } }).join, "e2e calls");
  assert.ok(!callAbility({ room: room({ readOnly: 1 }) }).join, "read-only");
  assert.ok(!callAbility({ room: room({ lobbyState: 1, participantType: 3 }) }).join, "lobby, not a moderator");
  assert.ok(callAbility({ room: room({ lobbyState: 1, participantType: 2 }) }).join, "lobby, moderator");
  const perms = PERMISSIONS.CUSTOM | PERMISSIONS.JOIN_CALL | PERMISSIONS.PUBLISH_AUDIO;
  assert.equal(can(callAbility({ room: room({ permissions: perms }) })), "01100", "join, audio only");
  assert.notEqual(callAbility({ room: room({ permissions: 1 }) }).reason, "", "may not join: a reason");
  assert.equal(can(callAbility({ room: room({ permissions: undefined }) })), "11111", "old Talk: all");
});

test("the recording consent: off, required, or optional by room", () => {
  assert.ok(!needsConsent({ "recording-consent": 0 }, { recordingConsent: 1 }));
  assert.ok(needsConsent({ "recording-consent": 1 }, {}));
  assert.ok(needsConsent({ "recording-consent": 2 }, { recordingConsent: 1 }));
  assert.ok(!needsConsent({ "recording-consent": 2 }, { recordingConsent: 0 }));
});

test("the call notifications: only Talk calls with valid tokens", () => {
  const notes = callNotifications([
    { app: "spreed", object_type: "call", object_id: "abcd1234", notification_id: 9 },
    { app: "spreed", object_type: "chat", object_id: "zzzz9999", notification_id: 10 },
    { app: "other", object_type: "call", object_id: "yyyy8888", notification_id: 11 },
    { app: "spreed", object_type: "call", object_id: "../x", notification_id: 12 },
  ]);
  assert.equal([...notes].join(), "abcd1234,9");
  assert.equal(callNotifications(null).size, 0);
});

test("ring only for a new call with a notification, not joined, not declined, not active", () => {
  const now = 1_000_000_000_000;
  const calling = room({ hasCall: true, callStartTime: now / 1000 - 5 });
  const ring = (extra = {}) =>
    shouldRing({ room: calling, notified: true, nowMs: now, dismissed: new Set(), activeToken: "", ...extra });
  assert.ok(ring());
  assert.ok(!ring({ notified: false }), "no notification");
  assert.ok(!ring({ room: { ...calling, participantFlags: 1 } }), "in the call already");
  assert.ok(!ring({ nowMs: now + 60000 }), "too old");
  assert.ok(!ring({ dismissed: new Set([ringKey(calling)]) }), "declined");
  assert.ok(!ring({ activeToken: calling.token }), "the active call");
  assert.ok(!ring({ room: { ...calling, hasCall: false } }), "no call");
});

// --- ringing: the room list and the notifications of the fake server

const NOTIFICATIONS = "/ocs/v2.php/apps/notifications/api/v2/notifications";
const callNote = (talk, token) =>
  talk.notifications.push({
    notification_id: talk.notifications.length + 1,
    app: "spreed",
    object_type: "call",
    object_id: token,
  });
const startCall = (talk, token, extra = {}) =>
  talk.update(token, { hasCall: true, callStartTime: Math.floor(Date.now() / 1000), ...extra });
const ringWindows = platform => platform.windows.filter(w => w.page.startsWith("call/ring.html"));
const checks = (talk, from = 0) => talk.requests.slice(from).filter(r => r.path === NOTIFICATIONS).length;
const ringOffice = options => office({ call: { enabled: true }, options });
const tick = () => clock.advance(10000 + 300); // the room list, then the ring check

test("a new call rings when Talk made a call notification for it", async () => {
  const { talk, session, platform } = await ringOffice();
  callNote(talk, CAROL);
  startCall(talk, CAROL);
  await tick();
  assert.ok(session.calls.isRinging(CAROL));
  assert.equal(ringWindows(platform).length, 1, "one ring window");
  assert.equal(ringWindows(platform)[0].closed, false);
});

test("a new call without a call notification does not ring", async () => {
  const { talk, session, platform } = await ringOffice();
  const from = talk.requests.length;
  startCall(talk, CAROL);
  await tick();
  assert.equal(checks(talk, from), 1, "the notifications are read");
  assert.ok(!session.calls.isRinging(CAROL));
  assert.equal(ringWindows(platform).length, 0);
});

test("the notifications are read once per call; again for the next call between two room lists", async () => {
  const { talk } = await ringOffice();
  startCall(talk, CAROL);
  await tick();
  let from = talk.requests.length;
  talk.update(CAROL, { lastActivity: 7 }); // the same call
  await tick();
  assert.equal(checks(talk, from), 0, "the same call: no new check");
  from = talk.requests.length;
  startCall(talk, CAROL, { callStartTime: Math.floor(Date.now() / 1000) + 1 });
  await tick();
  assert.equal(checks(talk, from), 1, "the next call: a check");
});

test("an error of the notifications: the next check rings", async () => {
  const { talk, session } = await ringOffice();
  let errors = 1;
  talk.route("GET", NOTIFICATIONS, () => (errors-- > 0 ? ocs(503) : undefined));
  callNote(talk, CAROL);
  startCall(talk, CAROL);
  await tick();
  assert.ok(!session.calls.isRinging(CAROL), "the check failed");
  await clock.advance(3000);
  assert.ok(session.calls.isRinging(CAROL));
});

test("errors of the notifications: the checks stop when the call cannot ring any more", async () => {
  const { talk } = await ringOffice();
  talk.route("GET", NOTIFICATIONS, () => ocs(503));
  callNote(talk, CAROL);
  startCall(talk, CAROL);
  await tick();
  await clock.advance(45000);
  const from = talk.requests.length;
  await clock.advance(20000);
  assert.equal(checks(talk, from), 0);
});

test("the ring stops when I join the call on another device", async () => {
  const { talk, session, platform } = await ringOffice();
  callNote(talk, CAROL);
  startCall(talk, CAROL);
  await tick();
  talk.update(CAROL, { participantFlags: 1 });
  await tick();
  assert.ok(!session.calls.isRinging(CAROL));
  assert.ok(ringWindows(platform)[0].closed, "the ring window closes");
});

test("the ring stops when the call ends", async () => {
  const { talk, session, platform } = await ringOffice();
  callNote(talk, CAROL);
  startCall(talk, CAROL);
  await tick();
  talk.update(CAROL, { hasCall: false });
  await tick();
  assert.ok(!session.calls.isRinging(CAROL));
  assert.ok(ringWindows(platform)[0].closed);
});

test("the ring stops at the latest 45 s after the call started; decline stops it at once", async () => {
  const { talk, session, platform } = await ringOffice();
  callNote(talk, CAROL);
  callNote(talk, FIN);
  startCall(talk, CAROL);
  startCall(talk, FIN);
  await tick();
  assert.ok(session.calls.isRinging(CAROL) && session.calls.isRinging(FIN));
  const ring = [...session.calls.rings.values()].find(x => x.token === FIN);
  const finWindow = ringWindows(platform).find(w => w.page.endsWith(`ring=${ring.id}`));
  ring.decline();
  assert.ok(!session.calls.isRinging(FIN), "declined");
  assert.ok(finWindow.closed);
  await clock.advance(RING_MS);
  assert.ok(!session.calls.isRinging(CAROL), "after 45 s");
});

test("a check for a new call rings only for that room", async () => {
  const { talk, session } = await ringOffice();
  startCall(talk, FIN); // no notification yet
  await tick();
  callNote(talk, FIN);
  callNote(talk, CAROL);
  startCall(talk, CAROL);
  await tick();
  assert.ok(session.calls.isRinging(CAROL));
  assert.ok(!session.calls.isRinging(FIN), "the call of the other room is not new");
});

test("no ring when the user may not join the call, or in safe mode", async () => {
  {
    const { talk, session, platform } = await ringOffice();
    callNote(talk, CAROL);
    startCall(talk, CAROL, { permissions: 1 });
    await tick();
    assert.ok(!session.calls.isRinging(CAROL), "may not join");
    assert.equal(ringWindows(platform).length, 0);
  }
  {
    const { talk, session, platform } = await ringOffice({ sendMode: "note-to-self" });
    callNote(talk, CAROL);
    startCall(talk, CAROL);
    await tick();
    assert.ok(!session.calls.isRinging(CAROL), "safe mode");
    assert.equal(ringWindows(platform).length, 0);
  }
});

test("closing the ring window declines the call; accepting opens the call window", async () => {
  const { talk, session, platform } = await ringOffice();
  callNote(talk, CAROL);
  startCall(talk, CAROL);
  await tick();
  ringWindows(platform)[0].close();
  assert.ok(!session.calls.isRinging(CAROL));
  talk.update(CAROL, { lastActivity: 7 });
  await tick();
  assert.ok(!session.calls.isRinging(CAROL), "declined: the same call does not ring again");
  startCall(talk, CAROL, { callStartTime: Math.floor(Date.now() / 1000) + 1 });
  await tick();
  [...session.calls.rings.values()][0].accept({ video: true });
  await settle();
  const call = [...session.calls.sessions.values()][0];
  assert.equal(call.token, CAROL);
  assert.ok(call.video, "with the camera");
  assert.equal(platform.windows.at(-1).page, `call/call.html?session=${call.id}`);
  assert.ok(ringWindows(platform)[1].closed);
});

test("one call at a time: the same room shows its window; another room asks first", async () => {
  const { session, platform } = await ringOffice();
  const { calls } = session;
  const first = await calls.start(CAROL);
  assert.equal(await calls.start(CAROL), first, "the call of this room");
  assert.equal(platform.windows.length, 1);
  assert.equal(platform.windows[0].focused, 1, "its window comes to the front");
  assert.equal(await calls.start(FIN, { confirm: async () => false }), null, "Cancel: you stay in the call");
  assert.ok(!platform.windows[0].closed);
  const second = await calls.start(FIN, { confirm: async () => true });
  assert.equal(second.token, FIN);
  assert.ok(platform.windows[0].closed, "the other call ends");
  assert.deepEqual([...calls.sessions.values()], [second]);
  await assert.rejects(calls.start(NOTE), /You may not start/, "no calls in the note to self");
});

test("a new connection keeps the call; Disconnect leaves it", async () => {
  const { session, platform } = await ringOffice();
  await session.calls.start(CAROL);
  session.connect();
  await settle(30);
  assert.ok(session.connected);
  assert.equal(session.calls.sessions.size, 1);
  session.disconnect();
  assert.equal(session.calls.sessions.size, 0);
  assert.ok(platform.windows[0].closed);
});

// --- the call bar

test("the call bar: idle, call in progress, ringing, in the call, hidden, disabled", () => {
  const ab = { start: true, join: true, audio: true, video: true, reason: "" };
  assert.deepEqual(callBarState({ room: room(), ability: ab }).show, ["audio", "video"]);
  assert.equal(callBarState({ room: room({ hasCall: true }), ability: ab }).status, "Call in progress");
  assert.equal(callBarState({ room: room({ hasCall: true }), ability: ab, ringing: true }).status, "Incoming call");
  const inCall = callBarState({ room: room({ hasCall: true }), ability: ab, inThisCall: true, audioOn: false });
  assert.equal(inCall.status, "In call");
  assert.ok(inCall.muted, "muted");
  assert.ok(inCall.show.includes("leave"));
  const note = room({ type: 6 });
  assert.ok(!callBarState({ room: note, ability: callAbility({ room: note }) }).visible, "note to self: hidden");
  const noJoin = callAbility({ room: room({ hasCall: true, permissions: 1 }) });
  const state = callBarState({ room: room({ hasCall: true }), ability: noJoin });
  assert.ok(state.disabled && state.reason, "may not join: disabled, with a reason");
});

// --- the cookie jar and the session requests

test("the cookie jar: stores, deletes, refuses bad values", () => {
  const jar = new CookieJar();
  jar.store(["nc_session_id=abc123; path=/; secure; HttpOnly", "oc_sessionPassphrase=xyz%2F; path=/", "bad name=1"]);
  assert.equal(jar.header(), "nc_session_id=abc123; oc_sessionPassphrase=xyz%2F");
  jar.store(["nc_session_id=deleted; expires=Thu, 01 Jan 1970 00:00:00 GMT"]);
  assert.equal(jar.header(), "oc_sessionPassphrase=xyz%2F", "expired: deleted");
  jar.store(["oc_sessionPassphrase=1; Max-Age=0"]);
  assert.equal(jar.size, 0, "max-age 0: deleted");
  jar.store(["x=a\u0001b", "y=" + "a".repeat(5000)]);
  assert.equal(jar.size, 0, "bad values refused");
});

test("session requests: the cookie of the call session, with the login; other requests without it", async () => {
  const talk = fakeTalk();
  const seen = [];
  // The session requests use the session transport of the platform, which keeps the cookies.
  const sessionFetch = async (url, init) => {
    seen.push({ cookie: init.headers.Cookie || "", auth: !!init.headers.Authorization });
    return {
      status: 200,
      ok: true,
      statusText: "OK",
      headers: { get: () => null },
      setCookies: ["nc_session_id=s1; path=/"],
      text: async () => JSON.stringify({ ocs: { data: { sessionId: ME } } }),
    };
  };
  const api = new TalkApi("https://cloud.example", "me", "app-password", { sessionFetch });
  const jar = new CookieJar();
  await api.ocs("POST", "/ocs/v2.php/apps/spreed/api/v4/room/abcd1234/participants/active", { jar });
  await api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v3/signaling/settings", { jar });
  assert.deepEqual(
    seen.map(s => s.cookie),
    ["", "nc_session_id=s1"],
    "the cookie of the first answer in the second request",
  );
  assert.ok(
    seen.every(s => s.auth),
    "with the login",
  );
  await api.ocs("GET", "/ocs/v2.php/apps/spreed/api/v4/room");
  assert.equal(seen.length, 2, "without a jar: not a session request");
  assert.equal(talk.requests.length, 1, "without a jar: a normal request");
  assert.equal(talk.requests[0].credentials, "omit", "without cookies");
});

// --- the internal signaling: long poll and POST through the call requests

test("internal signaling: poll and send through the call requests; early messages wait for a listener", async () => {
  let polls = 0;
  let pollOpen = false;
  const sent = [];
  const requests = {
    async pollSignaling({ signal }) {
      polls++;
      if (polls === 1) {
        return [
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
        ];
      }
      pollOpen = true;
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => {
          pollOpen = false;
          reject(Object.assign(new Error("abort"), { name: "AbortError" }));
        });
      });
    },
    async sendSignaling(messages) {
      sent.push(messages);
    },
  };
  const sig = new InternalSignaling({ requests, log, timers: clock });
  const people = [];
  sig.on("participants", list => people.push(list));
  await sig.connect();
  await sig.joinRoom(ME);
  await settle();
  const msgs = [];
  sig.on("message", m => msgs.push(m));
  await settle();
  assert.equal(people.length, 1);
  assert.equal(people[0].length, 2, "usersInRoom without the bad session id");
  assert.equal(msgs.length, 1, "the early offer comes to the late listener");
  assert.equal(msgs[0].type, "offer");
  assert.equal(msgs[0].from, BOB);

  sig.send(BOB, { type: "answer", roomType: "video", sid: "1", payload: { sdp: SDP } });
  sig.send("bad id", { type: "answer" });
  await settle();
  assert.equal(sent.length, 1);
  const batch = JSON.parse(sent[0]);
  assert.equal(batch.length, 1, "not to a bad session id");
  assert.equal(batch[0].ev, "message");
  assert.equal(batch[0].sessionId, ME);
  assert.equal(JSON.parse(batch[0].fn).to, BOB);

  assert.ok(pollOpen, "the next poll waits");
  sig.close();
  await settle();
  assert.ok(!pollOpen, "close stops the poll");
  assert.equal(polls, 2);
});

test("internal signaling: a server that does not hold the poll gets one request a second", async () => {
  let polls = 0;
  const requests = {
    async pollSignaling() {
      polls++;
      return [{ type: "usersInRoom", data: [] }];
    },
  };
  const sig = new InternalSignaling({ requests, log, timers: clock });
  await sig.joinRoom(ME);
  await clock.advance(5000);
  sig.close();
  assert.ok(polls >= 5 && polls <= 6, `${polls} polls in 5 s`);
});

test("internal signaling: 409 ends the call as a duplicate session, 404 and 400 as gone", async () => {
  for (const [status, reason] of [
    [409, "duplicate"],
    [404, "gone"],
    [400, "gone"],
  ]) {
    const requests = {
      async pollSignaling() {
        throw new TalkError("client", status, "x");
      },
    };
    const sig = new InternalSignaling({ requests, log, timers: clock });
    const ended = [];
    sig.on("ended", r => ended.push(r));
    await sig.joinRoom(ME);
    await settle();
    assert.deepEqual(ended, [reason], String(status));
  }
});

// --- the external signaling (high-performance backend) with a fake websocket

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
    return this.sent.at(-1);
  }
  recv(msg) {
    this.onmessage({ data: JSON.stringify(msg) });
  }
}
const hpbSettings = {
  signalingMode: "external",
  server: "https://hpb.example/",
  userId: "me",
  ticket: TEST_TICKET,
  helloAuthParams: { "1.0": { userid: "me", ticket: TEST_TICKET }, "2.0": { token: "jwt-aaaa" } },
};

/** A connected and joined external signaling. */
async function hpb() {
  clock.reset();
  FakeWS.all.length = 0;
  const sig = new ExternalSignaling({
    settings: hpbSettings,
    server: "https://cloud.example",
    token: "abcd1234",
    WebSocket: FakeWS,
    timers: clock,
    refreshSettings: async () => ({ ...hpbSettings, helloAuthParams: { "2.0": { token: "jwt-bbbb" } } }),
    log,
  });
  const connected = sig.connect();
  const ws = FakeWS.all[0];
  ws.onopen();
  ws.recv({ type: "welcome", welcome: { features: ["hello-v2", "mcu"] } });
  const hello = ws.last;
  ws.recv({ id: hello.id, type: "error", error: { code: "token_expired" } });
  await settle();
  const hello2 = ws.last;
  ws.recv({ id: hello2.id, type: "hello", hello: { sessionid: ME, resumeid: "resume-1", server: { features: [] } } });
  await connected;
  const joined = sig.joinRoom("nc-room-session");
  const join = ws.last;
  ws.recv({ id: join.id, type: "room", room: { roomid: "abcd1234" } });
  await joined;
  return { sig, ws, hello, hello2, join };
}

test("hpb: the socket closes before the room answer: the next connection joins the room", async () => {
  const { sig, ws } = await hpb();
  const joined = sig.joinRoom("nc-room-session");
  ws.onclose({ code: 1006 });
  await clock.advance(2000);
  const next = FakeWS.all.at(-1);
  assert.notEqual(next, ws);
  next.recv({ type: "welcome", welcome: { features: ["hello-v2", "mcu"] } });
  next.recv({ id: next.last.id, type: "hello", hello: { sessionid: ME } });
  assert.equal(next.last.type, "room");
  next.recv({ id: next.last.id, type: "room", room: { roomid: "abcd1234" } });
  await joined;

  const again = sig.joinRoom("nc-room-session");
  sig.close();
  await assert.rejects(again, e => e.kind === "network", "a closed call does not wait for the answer");
});

test("hpb: connect with hello v2, a new token when it expired, then join the room", async () => {
  const { sig, ws, hello, hello2, join } = await hpb();
  assert.equal(ws.url, "wss://hpb.example/spreed");
  assert.equal(hello.type, "hello");
  assert.equal(hello.hello.version, "2.0");
  assert.equal(hello.hello.auth.params.token, "jwt-aaaa");
  assert.equal(hello.hello.auth.url, "https://cloud.example/ocs/v2.php/apps/spreed/api/v3/signaling/backend");
  assert.equal(hello2.hello.auth.params.token, "jwt-bbbb", "the expired token: hello again with new settings");
  assert.equal(sig.sessionId, ME);
  assert.ok(sig.mcu, "the media server");
  assert.equal(join.type, "room");
  assert.equal(join.room.roomid, "abcd1234");
  assert.equal(join.room.sessionid, "nc-room-session", "the room join with the Nextcloud session");
  sig.close();
});

test("hpb: join events and participant updates, messages and control, send and requestoffer", async () => {
  const { sig, ws } = await hpb();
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
  assert.equal(sig.nameOf(BOB), "Bob\u202e", "the name from the server");
  assert.equal(people.at(-1).length, 1);
  ws.recv({
    type: "event",
    event: {
      target: "participants",
      type: "update",
      update: { roomid: "abcd1234", users: [{ sessionId: BOB, inCall: 7 }] },
    },
  });
  assert.equal(people.at(-1).find(p => p.sessionId === BOB).inCall, 7);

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
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].type, "offer");
  assert.equal(msgs[1].payload.action, "forceMute");

  sig.send(BOB, { type: "answer", roomType: "video", sid: "7", payload: { sdp: SDP } });
  assert.equal(ws.last.type, "message");
  assert.equal(ws.last.message.recipient.sessionid, BOB);
  assert.equal(ws.last.message.data.to, BOB);
  sig.requestOffer(BOB);
  assert.equal(ws.last.message.data.type, "requestoffer");
  assert.equal(ws.last.message.recipient.sessionid, BOB);
  sig.close();
});

test("hpb: a lost connection reconnects within 1.5 s and resumes; a new session joins the room again", async () => {
  const { sig, ws } = await hpb();
  const states = [];
  sig.on("state", s => states.push(s));
  ws.onclose({ code: 1006 });
  assert.ok(states.includes("reconnecting"));
  await clock.advance(1500);
  const ws2 = FakeWS.all[1];
  assert.ok(ws2, "a new connection");
  ws2.onopen();
  ws2.recv({ type: "welcome", welcome: { features: ["hello-v2", "mcu"] } });
  assert.equal(ws2.last.hello.resumeid, "resume-1", "resume");
  ws2.recv({ id: ws2.last.id, type: "hello", hello: { sessionid: "session-new-CCCC", server: { features: [] } } });
  await settle();
  assert.ok(states.includes("session-changed"));
  assert.equal(ws2.last.type, "room", "the room join again");

  const ended = [];
  sig.on("ended", r => ended.push(r));
  ws2.recv({
    type: "event",
    event: { target: "participants", type: "update", update: { roomid: "abcd1234", all: true, incall: 0 } },
  });
  assert.deepEqual(ended, ["ended"], "the call ended for all");
  assert.ok(
    ws2.sent.some(m => m.type === "bye"),
    "bye on close",
  );
});

test("hpb: hello v1 with the ticket when the server has no hello v2", async () => {
  FakeWS.all.length = 0;
  const sig = new ExternalSignaling({
    settings: hpbSettings,
    server: "https://cloud.example",
    token: "abcd1234",
    WebSocket: FakeWS,
    timers: clock,
    log,
  });
  sig.connect().catch(() => {});
  const ws = FakeWS.all[0];
  ws.recv({ type: "welcome", welcome: { features: [] } });
  assert.equal(ws.last.hello.version, "1.0");
  assert.equal(ws.last.hello.auth.params.ticket, TEST_TICKET);
  sig.close();
});

// --- the call engine with fake WebRTC: mesh and media server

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
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter(t => t.kind === "video"),
    removeTrack: t => tracks.splice(tracks.indexOf(t), 1),
  };
};
class FakeSignaling {
  constructor(mcu) {
    this.mcu = mcu;
    this.sessionId = ME;
    this.sent = [];
    this.requests = [];
    this.offers = [];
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
  sendOffer(to, roomType) {
    this.offers.push(`${roomType} ${to}`);
  }
}
const engineWith = (sig, flags, extra = {}) =>
  new CallEngine({
    win: fakeWin,
    signaling: sig,
    iceServers: [],
    localStream: stream(),
    flags,
    nick: "Me",
    log,
    ...extra,
  });
const sends = pc => pc.transceivers.filter(t => t.direction === "sendrecv" && t.sender.track).length;

test("mesh: offer to the smaller session id; own offer wins a collision; leaving closes the connection", async () => {
  const A = "session-a-0000";
  const sig = new FakeSignaling(false);
  const engine = engineWith(sig, 7);
  engine.start();
  sig.handlers.participants([
    { sessionId: ME, inCall: 7 },
    { sessionId: A, inCall: 7 },
  ]);
  await settle();
  const offer = sig.sent.find(m => m.type === "offer");
  assert.equal(offer?.to, A);
  assert.equal(offer.payload.nick, "Me");
  await sig.handlers.message({ from: A, type: "offer", roomType: "video", sid: "9", payload: { sdp: SDP } });
  await settle();
  assert.ok(!sig.sent.some(m => m.type === "answer"), "collision: the own offer stays");
  await sig.handlers.message({
    from: A,
    type: "answer",
    roomType: "video",
    sid: offer.sid,
    payload: { sdp: SDP, nick: "A\u202e" },
  });
  assert.ok(engine.peers.get(`${A}|video`).answered, "the answer is accepted");
  assert.equal(engine.remote.get(A).nick, "A", "the nick without bidi");
  const pc = engine.peers.get(`${A}|video`).pc;
  sig.handlers.participants([
    { sessionId: ME, inCall: 7 },
    { sessionId: A, inCall: 0 },
  ]);
  assert.ok(pc.closed, "the other left: the connection closes");
  assert.equal(engine.peers.size, 0);
  let ended = 0;
  engine.on("ended", () => ended++);
  sig.handlers.participants([{ sessionId: ME, inCall: 0 }]);
  assert.equal(ended, 1, "removed from the call: ended");
  engine.stop();
});

test("mesh: the other has the larger id: wait for its offer, then answer with own media", async () => {
  const Z = "session-zz-9999";
  const sig = new FakeSignaling(false);
  const engine = engineWith(sig, 3);
  engine.start();
  sig.handlers.participants([{ sessionId: Z, inCall: 3 }]);
  await settle();
  assert.equal(sig.sent.length, 0, "no offer");
  await sig.handlers.message({ from: Z, type: "offer", roomType: "video", sid: "5", payload: { sdp: SDP } });
  await settle();
  const answer = sig.sent.find(m => m.type === "answer");
  assert.equal(answer?.to, Z);
  assert.equal(answer.sid, "5", "the sid of the offer");
  assert.equal(sends(engine.peers.get(`${Z}|video`).pc), 2, "own audio and video on the video connection");
  await sig.handlers.message({ from: Z, type: "offer", roomType: "screen", sid: "6", payload: { sdp: SDP } });
  await settle();
  const screen = engine.peers.get(`${Z}|screen`);
  assert.ok(screen?.answered, "a received screen share is answered");
  assert.equal(sends(screen.pc), 0, "without own media");
  assert.ok(sig.sent.some(m => m.type === "answer" && m.sid === "6"));
  engine.stop();
});

test("an offer from outside the call gets no answer and no media; it is answered when the sender joins", async () => {
  const Z = "session-zz-9999";
  const sig = new FakeSignaling(false);
  const engine = engineWith(sig, 7);
  engine.start();
  const inCall = flags => [
    { sessionId: ME, inCall: 7 },
    { sessionId: Z, inCall: flags },
  ];
  sig.handlers.participants(inCall(0));
  const offer = { from: Z, type: "offer", roomType: "video", sid: "5", payload: { sdp: SDP } };
  await sig.handlers.message(offer);
  await sig.handlers.message({ ...offer, type: "candidate", payload: { candidate: { candidate: "c" } } });
  await settle();
  assert.equal(engine.peers.size, 0, "no connection with a person who is not in the call");
  assert.equal(sig.sent.length, 0);
  sig.handlers.participants(inCall(7));
  await settle();
  assert.equal(sig.sent.find(m => m.type === "answer")?.sid, "5", "the early offer is answered");
  assert.equal(sends(engine.peers.get(`${Z}|video`).pc), 2);
  sig.handlers.participants(inCall(0));
  await sig.handlers.message(offer);
  await settle();
  assert.equal(engine.peers.size, 0, "a person who left gets no media");
  engine.stop();
});

test("early offers: limited in number, and an old one is not answered", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1e12 });
  const sig = new FakeSignaling(false);
  const engine = engineWith(sig, 3);
  engine.start();
  const offer = from => ({ from, type: "offer", roomType: "video", sid: "5", payload: { sdp: SDP } });
  for (let i = 0; i < 500; i++) {
    await sig.handlers.message(offer(`session-z${i}`));
  }
  await sig.handlers.message(offer("session-z499"));
  assert.ok(engine._early.size <= 50);
  t.mock.timers.tick(60000);
  sig.handlers.participants([{ sessionId: "session-z499", inCall: 3 }]);
  await Promise.resolve();
  assert.equal(engine.peers.size, 0);
  engine.stop();
});

test("mute by a moderator: the media server signaling checks it, else the sender must be a moderator", async () => {
  for (const [checksControl, moderator, muted] of [
    [false, false, 0],
    [false, true, 1],
    [true, false, 1],
  ]) {
    const sig = new FakeSignaling(false);
    sig.checksControl = checksControl;
    const engine = engineWith(sig, 1, { isModerator: () => moderator });
    let n = 0;
    engine.on("forceMute", () => n++);
    engine.start();
    sig.handlers.participants([{ sessionId: BOB, inCall: 1 }]);
    await sig.handlers.message({
      from: BOB,
      type: "control",
      roomType: "video",
      payload: { action: "forceMute", peerId: ME },
    });
    assert.equal(n, muted, JSON.stringify({ checksControl, moderator }));
    engine.stop();
  }
});

test("media server: publish to the own session, request the offers of people with media, answer them", async () => {
  const sig = new FakeSignaling(true);
  const engine = engineWith(sig, 7);
  engine.start();
  sig.handlers.participants([
    { sessionId: ME, inCall: 7 },
    { sessionId: BOB, inCall: 3 },
    { sessionId: "session-listener-1", inCall: 1 },
  ]);
  await settle();
  const pub = sig.sent.find(m => m.type === "offer");
  assert.equal(pub?.to, ME, "the publisher offer to the own session");
  assert.ok(engine.peers.has("self"));
  assert.deepEqual(sig.requests, [BOB], "requestoffer only for people with media");
  await sig.handlers.message({ from: ME, type: "answer", roomType: "video", sid: pub.sid, payload: { sdp: SDP } });
  assert.ok(engine.peers.get("self").answered, "the media server answer");
  await sig.handlers.message({ from: BOB, type: "offer", roomType: "video", sid: "s1", payload: { sdp: SDP } });
  await settle();
  assert.equal(engine.peers.get(`${BOB}|video`)?.kind, "subscriber");
  assert.ok(
    sig.sent.some(m => m.type === "answer" && m.to === BOB),
    "the subscriber answers the offer",
  );
  engine.stop();
});

test("media server: a person who joins later gets the state of the camera on the data channel, more than once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sig = new FakeSignaling(true);
  const engine = engineWith(sig, 7);
  engine.start();
  const people = (...ids) => sig.handlers.participants([ME, ...ids].map(sessionId => ({ sessionId, inCall: 7 })));
  people();
  const got = [];
  engine.peers.get("self").channel = { readyState: "open", send: s => got.push(JSON.parse(s).type), close() {} };
  const count = () => got.filter(x => x === "videoOn").length;
  people(BOB);
  t.mock.timers.tick(1000);
  assert.equal(count(), 2, "at once, and again while the connection starts");
  people();
  t.mock.timers.tick(30000);
  assert.equal(count(), 2, "not after the person left");
  engine.stop();
});

const screenShare = () => {
  const t = { ...track("video"), stopped: false, getSettings: () => ({ width: 3840, height: 2160 }) };
  t.stop = () => (t.stopped = true);
  return { t, getTracks: () => [t], getVideoTracks: () => [t] };
};

test("mesh: the own screen goes to everyone in the call, also to a person who joins later, until it stops", async () => {
  const [A, Z] = ["session-a-0000", "session-zz-9999"];
  const sig = new FakeSignaling(false);
  const engine = engineWith(sig, 1);
  engine.start();
  const people = (...ids) => sig.handlers.participants([ME, ...ids].map(sessionId => ({ sessionId, inCall: 1 })));
  const offers = to => sig.sent.filter(m => m.type === "offer" && m.to === to);
  people(A);
  const screen = screenShare();
  engine.setScreen(screen);
  await settle();
  const [offer] = offers(A);
  assert.equal(offer?.roomType, "screen");
  assert.equal(offer.broadcaster, ME, "the Talk web client needs the broadcaster");
  const { pc } = engine.peers.get(`${A}|share`);
  assert.deepEqual(
    pc.transceivers.map(x => [x.t, x.o.direction]),
    [[screen.t, "sendonly"]],
    "only the picture of the screen",
  );
  people(A, Z);
  await settle();
  assert.equal(offers(Z).length, 1, "a new person gets the screen");
  assert.equal(offers(A).length, 1, "the others get no second offer");
  // A shares a screen too: each answer goes to its own connection.
  await sig.handlers.message({ from: A, type: "offer", roomType: "screen", sid: "7", payload: { sdp: SDP } });
  await sig.handlers.message({ from: A, type: "answer", roomType: "screen", sid: offer.sid, payload: { sdp: SDP } });
  await settle();
  assert.ok(engine.peers.get(`${A}|share`).answered && engine.peers.get(`${A}|screen`).answered);
  const { sender } = pc.transceivers[0];
  sender.track = screen.t;
  sender.replaceTrack = () => assert.fail("the camera must not replace the screen");
  await engine.setVideo(null);
  engine.setScreen(null);
  const stops = sig.sent.filter(m => m.type === "unshareScreen").map(m => m.to);
  assert.deepEqual(stops, [A, Z], "everyone knows that it stopped");
  assert.ok(screen.t.stopped && pc.closed);
  assert.deepEqual([...engine.peers.keys()], [`${A}|screen`], "the screen of the other stays");
  engine.stop();
});

test("media server: the own screen goes up once, and the server offers it to each person", async () => {
  const sig = new FakeSignaling(true);
  const engine = engineWith(sig, 1);
  engine.start();
  const people = (...ids) => sig.handlers.participants([ME, ...ids].map(sessionId => ({ sessionId, inCall: 1 })));
  people(BOB);
  engine.setScreen(screenShare());
  people(BOB, "session-carol-1");
  await settle();
  const offers = sig.sent.filter(m => m.type === "offer");
  assert.deepEqual(
    offers.map(m => [m.to, m.roomType]),
    [[ME, "screen"]],
  );
  assert.deepEqual(sig.offers, [`screen ${BOB}`, "screen session-carol-1"]);
  const answer = { from: ME, type: "answer", roomType: "screen", sid: offers[0].sid, payload: { sdp: SDP } };
  await sig.handlers.message(answer);
  assert.ok(engine.peers.get("self|screen").answered);
  assert.deepEqual(
    engine.streams().map(s => s.key),
    ["self", "self|screen", `${BOB}|video`, "session-carol-1|video"],
  );
  engine.stop();
});

test("the offer of a large screen allows its full size; a small one keeps the limit", () => {
  const sdp = "a=fmtp:120 max-fs=12288;max-fr=60\r\n";
  assert.equal(screenSdp(sdp, { width: 3840, height: 2160 }), "a=fmtp:120 max-fs=32400;max-fr=60\r\n");
  assert.equal(screenSdp(sdp, { width: 1920, height: 1080 }), sdp);
  assert.equal(screenSdp(sdp), sdp);
});

// --- the call window layout: grid, stage and rail

test("grid: the tiles fill the area at 16:9", () => {
  const fits = (n, width, height) => {
    const g = gridLayout({ count: n, width, height });
    const rows = Math.ceil(n / g.cols);
    return (
      g.cols * g.tileW + 8 * (g.cols - 1) <= width &&
      rows * g.tileH + 8 * (rows - 1) <= height &&
      Math.abs(g.tileW / g.tileH - 16 / 9) < 0.02
    );
  };
  assert.equal(gridLayout({ count: 1, width: 960, height: 540 }).tileW, 960, "one tile fills the width");
  assert.equal(gridLayout({ count: 2, width: 1200, height: 400 }).cols, 2, "side by side in a wide area");
  assert.equal(gridLayout({ count: 2, width: 400, height: 900 }).cols, 1, "one above the other in a tall area");
  for (const [n, w, h] of [
    [1, 960, 540],
    [3, 900, 500],
    [7, 1280, 640],
    [2, 700, 200],
  ]) {
    assert.ok(fits(n, w, h), `${n} tiles in ${w}x${h}`);
  }
});

test("rail: 20 % of the width, 160 to 280 px; the stage keeps one half of a narrow window", () => {
  assert.equal(railWidth({ width: 1200 }), 240);
  assert.equal(railWidth({ width: 600 }), 160);
  assert.equal(railWidth({ width: 2400 }), 280);
  assert.equal(railWidth({ width: 300 }), 146);
});

test("stage: the newest screen share; no screen share, no stage", () => {
  const tile = (key, screen = false, local = false) => ({ key, screen, local });
  assert.equal(stageKey([tile("self"), tile("b|video")]), null);
  assert.equal(stageKey([tile("self"), tile("b|video"), tile("b|screen", true)]), "b|screen");
  assert.equal(stageKey([tile("self"), tile("b|screen", true), tile("c|video"), tile("c|screen", true)]), "c|screen");
  const mine = tile("self|screen", true, true);
  assert.equal(stageKey([tile("self"), tile("b|video"), mine]), "self|screen", "the own screen");
  assert.equal(stageKey([tile("self"), tile("b|screen", true), mine]), "b|screen", "the others go first");
});

// --- the logs (this test runs last: it reads the log lines of all tests above)

test("the log lines have no SDP, tickets, tokens or session ids", () => {
  assert.ok(logs.length > 0);
  const leaked = logs.filter(l => /v=0|tkt-|jwt-|session-|nc-room|resume-1/.test(l));
  assert.deepEqual(leaked, []);
});
