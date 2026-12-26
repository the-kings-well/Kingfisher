// The room sync: the room list at each tick, the catch-up of the open conversations, the titles with the
// participants, the times of the "recent" order, and the behaviour on network errors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAROL, FAKE_NOTE, FIN, NOTE, TEAM, office, yes } from "./lib/office.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { connectedSession } from "./lib/session.mjs";
import { fakeTalk, message, ocs, room } from "./lib/talk.mjs";

const ALL = [FIN, NOTE, FAKE_NOTE, CAROL, TEAM];
const ROOM_LIST = "/ocs/v2.php/apps/spreed/api/v4/room";
const isLongPoll = r => Number(r.query.timeout) > 0;
const isCatchUp = r =>
  r.method === "GET" && r.path.includes("/chat/") && r.query.lookIntoFuture === "1" && !isLongPoll(r);
const tokenOf = r => r.path.split("/chat/")[1];
const since = (talk, from, filter) => talk.requests.slice(from).filter(filter);

/** The office with every conversation open and none active (no long poll). */
async function allOpen(options) {
  const o = await office(options);
  for (const token of ALL) {
    await o.open(token);
  }
  o.session.setActive(null);
  return o;
}

test("the first tick checks every open room once, at most 3 at a time", async () => {
  const { talk } = await allOpen();
  const from = talk.requests.length;
  await clock.advance(10000);
  assert.deepEqual(since(talk, from, isCatchUp).map(tokenOf).sort(), [...ALL].sort());
  const peak = talk.peak(r => talk.requests.indexOf(r) >= from && isCatchUp(r));
  assert.ok(peak > 1 && peak <= 3, `at most 3 at a time: ${peak}`);
});

test("a tick asks only for the changed open rooms; every open room again after a minute", async () => {
  const { talk } = await allOpen();
  await clock.advance(10000); // the first tick: every open room
  talk.say(TEAM, "news");
  let from = talk.requests.length;
  await clock.advance(10000);
  assert.deepEqual(since(talk, from, isCatchUp).map(tokenOf), [TEAM], "one changed room, one request");
  from = talk.requests.length;
  await clock.advance(50000);
  const swept = new Set(since(talk, from, isCatchUp).map(tokenOf));
  assert.deepEqual([...swept].sort(), [...ALL].sort(), "after a minute: every open room");
});

test("a room that no page opened gets no chat request, also with news", async () => {
  const { talk } = await office();
  talk.say(TEAM, "news");
  await clock.advance(70000);
  assert.equal(talk.requests.filter(r => r.path.includes("/chat/")).length, 0);
});

test("with the partners' status, Talk sends every one-to-one room: only a room with news gets a check", async () => {
  const { talk } = await allOpen();
  await clock.advance(10000);
  const from = talk.requests.length;
  await clock.advance(50000); // two room lists with the status (30 s, 60 s), no sweep yet
  assert.ok(since(talk, from, r => r.path === ROOM_LIST && r.query.includeStatus === "1").length >= 1);
  assert.deepEqual(since(talk, from, isCatchUp).map(tokenOf), [], "no check of an unchanged room");
  talk.say(CAROL, "news");
  await clock.advance(10000);
  assert.ok(since(talk, from, isCatchUp).map(tokenOf).includes(CAROL), "a new message: a check");
});

test("the active conversation gets its news from the long poll; the tick catches up the others", async () => {
  const { talk, open } = await allOpen();
  const note = await open(NOTE);
  await clock.advance(10000);
  const from = talk.requests.length;
  talk.say(NOTE, "for the long poll");
  talk.say(TEAM, "for the tick");
  await clock.advance(10000);
  assert.deepEqual(since(talk, from, isCatchUp).map(tokenOf), [TEAM]);
  assert.equal(note.entries.at(-1).text, "for the long poll");
});

test("the titles: the audience of a group; only the real note to self has the plain name", async () => {
  const { session } = await office();
  const title = token => session.titleOf(session.rooms.get(token));
  assert.equal(title(FIN), "Finance", "the number of people comes when the list shows the room");
  session.loadPeople(FIN);
  session.loadPeople(FAKE_NOTE);
  await settle(5);
  assert.equal(title(FIN), "Finance · 2 people");
  assert.equal(title(CAROL), "Carol");
  assert.equal(title(NOTE), "Notiz an mich");
  assert.match(title(FAKE_NOTE), /^Notiz an mich · /, "a look-alike loses the 📝");
  assert.equal(session.participantsOf(CAROL), undefined, "a one-to-one chat has no participant list");
});

test("a full room list keeps every room, also with tokens in both cases", async () => {
  const { session } = await allOpen();
  await clock.advance(5 * 60 * 1000 + 10000);
  for (const token of ALL) {
    assert.ok(!session.conversation(token).gone, token);
  }
});

test("the partners' status comes with the room list at most every 30 s and stays in between", async () => {
  const { talk, session } = await office({
    rooms: [room(CAROL, 1, "Carol", { name: "carol", status: "dnd", statusMessage: "Focus time" })],
    feed: {},
  });
  const from = talk.requests.length;
  for (let i = 0; i < 3; i++) {
    talk.update(CAROL, { lastActivity: Math.floor(Date.now() / 1000) }); // in each answer
    await clock.advance(10000);
  }
  const lists = since(talk, from, r => r.path === ROOM_LIST).map(r => r.query.includeStatus === "1");
  assert.deepEqual(lists, [false, false, true]);
  assert.equal(session.rooms.get(CAROL).status, "dnd", "an answer without the status keeps it");
  assert.equal(session.rooms.get(CAROL).statusMessage, "Focus time");
});

test("recent: the time of the last real message; calls and older messages do not move a room; saved", async () => {
  clock.reset();
  const base = Math.floor(Date.now() / 1000) - 5000;
  const call = message(5, "call", { timestamp: base + 1000 });
  const ended = message(12, "", { systemMessage: "call_ended", messageType: "system", timestamp: base + 3000 });
  const talk = fakeTalk({
    rooms: [
      room("GrpCall01", 2, "Call after the message", { lastActivity: base + 2000, lastMessage: call }),
      room("DmNone001", 1, "No message", { name: "nobody", lastActivity: base + 700 }),
      room("GrpEnd001", 2, "Ended call", { lastActivity: base + 3000, lastMessage: ended }),
    ],
    feed: { GrpCall01: [call], GrpEnd001: [message(11, "real", { timestamp: base + 1200 }), ended] },
  });
  const { session, store } = await connectedSession();
  const recent = (s, token) => s.activityOf(s.rooms.get(token));
  assert.equal(recent(session, "GrpCall01"), base + 1000, "the last message, not lastActivity");
  assert.equal(recent(session, "DmNone001"), base + 700, "no last message: lastActivity");
  session.open("GrpEnd001");
  await settle(10);
  assert.equal(recent(session, "GrpEnd001"), base + 1200, "a call: the last real message of the history");
  talk.say("GrpCall01", "newer", { timestamp: base + 1800 });
  await clock.advance(10000);
  assert.equal(recent(session, "GrpCall01"), base + 1800, "a newer message counts");
  talk.say("GrpEnd001", "older", { timestamp: base + 1100 });
  await clock.advance(10000);
  assert.equal(recent(session, "GrpEnd001"), base + 1200, "an older message does not move it");
  session.disconnect();
  const saved = JSON.parse(store.text);
  assert.equal(saved.msgTime.GrpEnd001, base + 1200, "saved for the next start");
  talk.update("GrpEnd001", { lastMessage: ended });
  const next = await connectedSession({}, { saved });
  assert.equal(recent(next.session, "GrpEnd001"), base + 1200, "the next start: the saved time, without the history");
});

test("a send counts for the recent order", async () => {
  const { session, open } = await office();
  const note = await open(NOTE);
  const before = session.activityOf(session.rooms.get(NOTE));
  await clock.advance(5000);
  await note.send("a new note", { confirm: yes });
  assert.ok(session.activityOf(session.rooms.get(NOTE)) > before);
});

test("network errors: the session stays connected, tries again after 2, 10, 30, 60, 60 s, and stops after 3 min", async () => {
  const { talk, session } = await allOpen();
  let down = true;
  talk.route("GET", ROOM_LIST, () => {
    if (down) {
      return ocs(502);
    }
  });
  const from = talk.requests.length;
  await clock.advance(172000); // ticks at 10 s, then 12, 22, 52, 112 and 172 s
  const times = since(talk, from, r => r.path === ROOM_LIST).map(r => r.at);
  assert.deepEqual(
    times.slice(1).map((t, i) => t - times[i]),
    [2000, 10000, 30000, 60000, 60000],
  );
  assert.ok(session.connected, "no disconnect");
  down = false;
  const back = talk.requests.length;
  await clock.advance(70000); // the retry at 232 s works, the next tick follows at 242 s
  const after = since(talk, back, r => r.path === ROOM_LIST || isCatchUp(r));
  assert.deepEqual(after.filter(isCatchUp).map(tokenOf).sort(), [...ALL].sort(), "then every open room");
  const lists = since(talk, back, r => r.path === ROOM_LIST).map(r => r.at);
  assert.equal(lists[1] - lists[0], 10000, "the normal interval again");
  down = true;
  const again = talk.requests.length;
  await clock.advance(20000); // the tick at 252 s fails, the retry follows at 254 s
  const retry = since(talk, again, r => r.path === ROOM_LIST).map(r => r.at);
  assert.equal(retry[1] - retry[0], 2000, "after a recovery: the first wait again");
  assert.ok(session.connected);
  await clock.advance(4 * 60 * 1000); // retries at 264, 294, 354, 414 and 474 s: 222 s after the first error
  assert.ok(!session.connected, "network errors for 3 minutes: disconnected");
});

test("a login error in a tick disconnects at once; a client error does not", async () => {
  const one = await office();
  one.talk.route("GET", ROOM_LIST, () => ocs(404));
  await clock.advance(30000);
  assert.ok(one.session.connected, "HTTP 404: still connected");
  const lists = one.talk.requests.filter(r => r.path === ROOM_LIST).map(r => r.at);
  assert.equal(lists.at(-1) - lists.at(-2), 10000, "HTTP 404: the normal interval");
  const two = await office();
  two.talk.route("GET", ROOM_LIST, () => ocs(401));
  await clock.advance(10000);
  assert.equal(two.session.state, "error", "HTTP 401: disconnected");
  assert.equal(two.session.error.kind, "auth");
});

test("an unexpected error in a tick disconnects at once", async () => {
  const { session } = await office();
  session.sync.refreshRooms = async () => {
    throw new Error("bug");
  };
  await clock.advance(10000);
  assert.equal(session.state, "error");
  assert.equal(session.error.message, "Unexpected error.", "the page never shows the text of the error");
});

test("the page draws the list only when a room changed, and rooms that you left are forgotten", async () => {
  const { talk, session, store } = await allOpen();
  await clock.advance(30000);
  let events = 0;
  session.on("rooms", () => events++);
  await clock.advance(120000);
  assert.equal(events, 0, "nothing new: no event");
  talk.addMessage(CAROL, message(900, "news", { actorId: "carol", actorDisplayName: "Carol" }));
  await clock.advance(11000);
  assert.ok(events > 0);
  talk.rooms.delete(FIN);
  await clock.advance(6 * 60 * 1000);
  const { lastSeen } = JSON.parse(store.text);
  assert.ok(!(FIN in lastSeen) && CAROL in lastSeen);
});
