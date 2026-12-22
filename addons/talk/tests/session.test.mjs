// The session: connect, the unread count, the alerts of new messages, and the new tries after
// an error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, settle } from "./lib/clock.mjs";
import { newSession } from "./lib/session.mjs";
import { fakeTalk, message, ocs, room } from "./lib/talk.mjs";
import { alertContent, newMessageAlert } from "../core/talkAlerts.mjs";

const DM = "DmCa7r0L";
const GROUP = "Gr0upF1n";
const QUIET = "Gr0upQu1";
const UPDATES = "Ch4ng3L0g";
const USER = "/ocs/v2.php/cloud/user";
const ROOM_LIST = "/ocs/v2.php/apps/spreed/api/v4/room";
const carol = { actorId: "carol", actorDisplayName: "Carol" };
const mentionOfMe = { "mention-user1": { type: "user", id: "me", name: "Test User" } };

function office() {
  clock.reset();
  const last = {
    [DM]: message(40, "hello", carol),
    [GROUP]: message(50, "team"),
    [QUIET]: message(60, "x"),
    [UPDATES]: message(70, "new"),
  };
  return fakeTalk({
    rooms: [
      room(DM, 1, "Carol", { name: "carol", lastMessage: last[DM], unreadMessages: 2 }),
      room(GROUP, 2, "Finance", { lastMessage: last[GROUP], unreadMessages: 7, unreadMention: true }),
      room(QUIET, 2, "Quiet", { lastMessage: last[QUIET], unreadMessages: 5 }),
      room(UPDATES, 4, "Talk updates", { lastMessage: last[UPDATES], unreadMessages: 1, unreadMention: true }),
    ],
    feed: Object.fromEntries(Object.entries(last).map(([token, m]) => [token, [m]])),
  });
}

async function connected(options) {
  const s = newSession(options);
  s.session.connect();
  await settle(20);
  assert.equal(s.session.state, "connected");
  return s;
}

test("connect: connecting, then connected; the badge counts one-to-one messages and groups with a mention", async () => {
  office();
  const { session, seen } = await connected();
  assert.deepEqual(seen.states, ["connecting", "connected"]);
  assert.equal(session.myId, "me");
  assert.equal(session.unread, 2 + 1, "Carol's 2 messages, 1 for the mention in Finance; no Talk updates");
  const shown = await connected({ showChangelog: true });
  assert.equal(shown.session.unread, 2 + 1 + 1, "the Talk updates conversation counts when it shows");
});

test("alerts: a new direct message and a group mention; not the first room list, own or system messages", async () => {
  const talk = office();
  const { seen } = await connected();
  assert.deepEqual(seen.alerts, [], "the messages before the connection give no alert");
  talk.say(DM, "Are you there?", carol);
  talk.say(GROUP, "Nothing for you");
  await clock.advance(10000);
  assert.deepEqual(seen.alerts, [{ token: DM, room: "Carol", sender: "Carol", text: "Are you there?", more: 0 }]);
  talk.say(GROUP, "Ask {mention-user1} please", { messageParameters: mentionOfMe, actorDisplayName: "Bob" });
  talk.say(DM, "my own", { actorId: "me" });
  talk.say(DM, "{actor} started a call", { ...carol, systemMessage: "call_started", messageType: "system" });
  await clock.advance(10000);
  assert.deepEqual(
    seen.alerts.slice(1).map(a => [a.token, a.sender, a.text]),
    [[GROUP, "Bob", "Ask Test User please"]],
  );
});

test("after a reconnect, the messages of the time offline give alerts", async () => {
  const talk = office();
  const { session, seen } = await connected();
  session.disconnect();
  talk.say(DM, "While you were away", carol);
  session.connect();
  await settle(20);
  assert.deepEqual(
    seen.alerts.map(a => a.text),
    ["While you were away"],
  );
});

test("a login error stops without a new try; a network error tries again after 1, 5 and 30 s", async () => {
  const talk = office();
  let server = "wrong password";
  talk.route("GET", USER, () => {
    if (server === "wrong password") {
      return ocs(401);
    }
    if (server === "down") {
      throw new TypeError("offline");
    }
  });
  const { session, seen } = newSession();
  session.connect();
  await settle(20);
  assert.equal(session.state, "error");
  assert.equal(session.error.kind, "auth");
  const from = talk.requests.length;
  await clock.advance(3600 * 1000);
  assert.equal(talk.requests.length, from, "no new try with a wrong password");

  server = "down";
  const start = clock.now;
  session.connect();
  await settle(20);
  assert.equal(session.error.kind, "network");
  await clock.advance(36000);
  const tries = talk.requests.filter(r => r.path === USER && r.at >= start).map(r => r.at - start);
  assert.deepEqual(tries, [0, 1000, 6000, 36000]);
  server = "up";
  await clock.advance(60000);
  await settle(20);
  assert.equal(session.state, "connected");
  assert.deepEqual(seen.states.slice(-2), ["connecting", "connected"]);
});

test("disconnect stops all requests, also a waiting new try", async () => {
  const talk = office();
  const { session } = await connected();
  session.disconnect();
  const from = talk.requests.length;
  await clock.advance(120000);
  assert.equal(talk.requests.length, from);
  assert.equal(session.state, "offline");

  talk.route("GET", ROOM_LIST, () => ocs(503));
  session.connect();
  await settle(20);
  assert.equal(session.state, "error");
  session.disconnect();
  const after = talk.requests.length;
  await clock.advance(3600 * 1000);
  assert.equal(talk.requests.length, after, "the new try after the server error was cancelled");
});

test("without a complete login the session does not connect and sends nothing", async () => {
  const talk = office();
  const { session } = newSession({ password: "" });
  assert.equal(session.configured, false);
  session.connect();
  await settle(20);
  assert.equal(session.state, "error");
  assert.equal(session.error.kind, "config");
  assert.equal(talk.requests.length, 0);
});

test("a handler that throws (a closed page) does not stop the other handlers", async () => {
  office();
  const { session, seen } = newSession();
  session.on("state", () => {
    throw new TypeError("can't access dead object");
  });
  const after = [];
  session.on("state", s => after.push(s));
  session.connect();
  await settle(20);
  assert.deepEqual(after, ["connecting", "connected"]);
  assert.deepEqual(seen.states, ["connecting", "connected"]);
});

test("the text of a notification: at most 50 characters, the number of more messages, or the name only", () => {
  const long = "x".repeat(60);
  const alert = { sender: "Carol", text: long, more: 0 };
  assert.deepEqual(alertContent(alert), { title: "Carol", message: "x".repeat(50) + "…" });
  assert.deepEqual(alertContent({ ...alert, text: "Hi", more: 2 }), { title: "Carol", message: "Hi (and 2 more)" });
  assert.deepEqual(alertContent(alert, "name"), { title: "Carol", message: "New message" });
  assert.deepEqual(alertContent(alert, "none"), { title: "Kingfisher Talk", message: "New message" });
});

test("an alert counts the other new messages of the same room list", () => {
  const dm = room(DM, 1, "Carol", { lastMessage: message(45, "third", carol), unreadMessages: 5 });
  const alert = newMessageAlert({ lastId: 40, unread: 2, mention: false }, dm, "me");
  assert.equal(alert.more, 2);
  assert.equal(newMessageAlert({ lastId: 45, unread: 5, mention: false }, dm, "me"), null, "nothing new");
});

test("the text of an alert has no direction controls", () => {
  const last = message(45, "in\u202evoice", { ...carol, actorDisplayName: "Ca\u202erol" });
  const alert = newMessageAlert(
    { lastId: 40, unread: 0, mention: false },
    room(DM, 1, "Carol", { lastMessage: last }),
    "me",
  );
  assert.deepEqual([alert.sender, alert.text], ["Carol", "invoice"]);
});

test("another login: nothing of the old one stays in memory, and its saved state is not used", async () => {
  const talk = office();
  const { session, values, store, platform } = await connected();
  const events = [];
  session.on("forget", () => events.push("forget"));
  const old = session.open(DM);
  await old.load();
  assert.ok(old.entries.length);
  await clock.advance(20000);
  assert.ok(JSON.parse(store.text).lastSeen[DM], "the read state is saved");
  session.connect();
  await settle(30);
  assert.equal(session.open(DM), old, "the same login keeps its conversations");
  values.user = "other";
  talk.rooms.delete(GROUP);
  session.connect();
  assert.deepEqual(events, ["forget"]);
  assert.equal(session.rooms.size, 0, "no room before the new list comes");
  assert.equal(platform.media.peek("x"), "");
  await settle(30);
  assert.ok(session.connected && !session.rooms.has(GROUP));
  assert.notEqual(session.open(DM), old);
  assert.equal(session.guard(old), "this conversation was closed. Open it again from the list.");
  const saved = JSON.parse(store.text);
  assert.match(saved.account, / other$/);
  // After a restart with another login in the settings.
  const next = newSession({ user: "third" }, { saved });
  next.session.connect();
  await settle(30);
  assert.match(JSON.parse(next.store.text).account, / third$/);
  next.session.disconnect();
  session.disconnect();
});
