// The room sync: the start, the room list at each tick, the catch-up of the open conversations, the participants,
// the titles, the contacts, and the behaviour on network errors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAROL, FAKE_NOTE, FIN, NOTE, TEAM, office, officeFeed, officeRooms } from "./lib/office.mjs";
import { conversation, conversations, newAccount, send, written } from "./lib/account.mjs";
import { IMServices } from "./lib/chrome.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { fakeTalk, message, ocs, room } from "./lib/talk.mjs";

const ALL = [FIN, NOTE, FAKE_NOTE, CAROL, TEAM];
const ROOM_LIST = "/ocs/v2.php/apps/spreed/api/v4/room";
const isCatchUp = r => r.method === "GET" && r.path.includes("/chat/") && r.query.lookIntoFuture === "1";
const tokenOf = r => r.path.split("/chat/")[1];
const since = (talk, from, filter) => talk.requests.slice(from).filter(filter);

test("the first tick checks every open room once, at most 3 at a time", async () => {
  const { talk } = await office();
  const from = talk.requests.length;
  await clock.advance(10000);
  const tokens = since(talk, from, isCatchUp).map(tokenOf);
  assert.deepEqual(tokens.sort(), [...ALL].sort());
  const peak = talk.peak(r => talk.requests.indexOf(r) >= from && isCatchUp(r));
  assert.ok(peak > 1 && peak <= 3, `at most 3 at a time: ${peak}`);
});

test("a tick asks only for the changed rooms; every open room again after a minute", async () => {
  const { talk } = await office();
  await clock.advance(10000); // the first tick: every room
  talk.say(TEAM, "news");
  let from = talk.requests.length;
  await clock.advance(10000);
  assert.deepEqual(since(talk, from, isCatchUp).map(tokenOf), [TEAM], "one changed room, one request");
  from = talk.requests.length;
  await clock.advance(50000);
  const swept = new Set(since(talk, from, isCatchUp).map(tokenOf));
  assert.deepEqual([...swept].sort(), [...ALL].sort(), "after a minute: every room");
});

test("with the partners' status, Talk sends every one-to-one room: only a room with news gets a check", async () => {
  const { talk } = await office();
  await clock.advance(10000); // the first tick: every room
  const from = talk.requests.length;
  await clock.advance(50000); // two room lists with the status (30 s, 60 s), no sweep yet
  assert.ok(since(talk, from, r => r.path === ROOM_LIST && r.query.includeStatus === "1").length >= 1);
  assert.deepEqual(since(talk, from, isCatchUp).map(tokenOf), [], "no check of an unchanged room");
  talk.say(CAROL, "news");
  await clock.advance(10000);
  assert.ok(since(talk, from, isCatchUp).map(tokenOf).includes(CAROL), "a new message: a check");
});

test("the long-polled conversation gets its news from the long poll; the tick catches up the others", async () => {
  const { talk, conv } = await office();
  await clock.advance(10000); // the first tick: every room
  await send(conv(NOTE), "hello"); // the conversation is active: the long poll runs
  const isLongPoll = r => isCatchUp(r) && Number(r.query.timeout) > 0;
  const from = talk.requests.length;
  talk.say(NOTE, "for the long poll");
  talk.say(TEAM, "for the tick");
  await clock.advance(10000);
  const catchUps = since(talk, from, r => isCatchUp(r) && !isLongPoll(r)).map(tokenOf);
  assert.deepEqual(catchUps, [TEAM]);
  assert.ok(written(conv(NOTE)).some(e => e.text.includes("for the long poll")));
});

test("a group shows its participants and its audience in the title", async () => {
  const { conv } = await office();
  const people = Object.fromEntries(
    conv(FIN)
      .getParticipants()
      .map(p => [p.name, p.moderator]),
  );
  assert.deepEqual(people, { me: true, bob: false });
  assert.equal(conv(FIN).title, "Finance · 2 people");
  assert.equal(conv(CAROL).getParticipants().length, 0, "a one-to-one chat has no participant list");
});

test("only the real note to self has the plain name; a look-alike loses the 📝", async () => {
  const { conv } = await office();
  assert.equal(conv(NOTE).title, "Notiz an mich");
  assert.match(conv(FAKE_NOTE).title, /^Notiz an mich · /);
});

test("start: every conversation is listed before the first history; histories load at most 3 at a time", async () => {
  clock.reset();
  const before = IMServices.conversations.getConversations().length;
  let listed = -1;
  const talk = fakeTalk({ rooms: officeRooms(), feed: officeFeed() });
  const isHistory = r => r.method === "GET" && r.path.includes("/chat/") && r.query.lookIntoFuture === "0";
  talk.route("GET", /\/chat\/[^/]+$/, req => {
    if (req.query.lookIntoFuture === "0" && listed < 0) {
      listed = IMServices.conversations.getConversations().length - before;
    }
  });
  const acc = newAccount();
  acc.connect();
  await settle(100);
  assert.equal(listed, ALL.length);
  const peak = talk.peak(isHistory);
  assert.ok(peak > 1 && peak <= 3, `at most 3 at a time: ${peak}`);
  assert.deepEqual(talk.requests.filter(isHistory).map(tokenOf).sort(), [...ALL].sort(), "each history once");
  assert.ok(
    ALL.every(t => written(conversation(acc, t)).some(e => e.props._talkId)),
    "each shows its messages",
  );
});

test("a restart: a room with news loads its context and its news in one request; only the news are logged", async () => {
  const seenAll = { [FIN]: 8, [NOTE]: 20, [FAKE_NOTE]: 30, [CAROL]: 40, [TEAM]: 50 };
  const feed = { ...officeFeed(), [FIN]: [message(7, "old"), message(8, "older news"), message(10, "while away")] };
  const { talk, conv } = await office({ feed, state: { lastSeen: seenAll } });
  const chats = talk.got(`/chat/${FIN}`);
  assert.deepEqual(
    chats.map(r => r.query.lookIntoFuture),
    ["0"],
    "one history request, no extra request for the news",
  );
  const shown = written(conv(FIN))
    .filter(e => e.props._talkId)
    .map(e => [e.props._talkId, !!e.props.noLog]);
  assert.deepEqual(shown, [
    [7, true],
    [8, true],
    [10, false],
  ]);
});

test("a restart after many messages: the news that the history answer does not reach come with their own request", async () => {
  const many = Array.from({ length: 250 }, (_, i) => message(i + 1, `m${i + 1}`));
  const rooms = officeRooms().map(r => (r.token === FIN ? { ...r, lastMessage: { id: 250 } } : r));
  const seenAll = { [FIN]: 10, [NOTE]: 20, [FAKE_NOTE]: 30, [CAROL]: 40, [TEAM]: 50 };
  const { talk, conv } = await office({ rooms, feed: { ...officeFeed(), [FIN]: many }, state: { lastSeen: seenAll } });
  assert.ok(
    talk.got(`/chat/${FIN}`).some(r => r.query.lookIntoFuture === "1"),
    "the news after the history page",
  );
  const logged = written(conv(FIN)).filter(e => !e.props.noLog);
  assert.equal(logged.length, 240, "each new message once");
});

test("a full room list keeps every room, also with tokens in both cases", async () => {
  const { conv } = await office();
  await clock.advance(5 * 60 * 1000 + 10000);
  for (const token of ALL) {
    assert.ok(!conv(token).log.some(e => /no longer a member/.test(e.text || "")), token);
  }
});

test("an old one-to-one chat is listed; its history loads only when you open it", async () => {
  const old = room("OldDm9xY", 1, "Erin", { name: "erin", lastMessage: { id: 70 }, lastActivity: 1 });
  const talk = await office({
    rooms: [old],
    feed: { OldDm9xY: [message(70, "hi erin")] },
    state: { lastSeen: { OldDm9xY: 70 } },
  });
  const chats = () => talk.talk.got("/chat/OldDm9xY").filter(r => r.query.lookIntoFuture === "0").length;
  const dm = talk.conv("OldDm9xY");
  assert.ok(dm, "listed");
  assert.equal(chats(), 0, "no history request at start");
  await clock.advance(70000);
  assert.equal(chats(), 0, "the catch-up skips it");
  talk.acc.onSelected(dm);
  await settle();
  assert.equal(chats(), 1);
  assert.ok(
    written(dm).some(e => e.text.includes("hi erin")),
    "the history shows",
  );
  const off = await office({
    rooms: [old],
    feed: { OldDm9xY: [message(70, "hi erin")] },
    state: { lastSeen: { OldDm9xY: 70 } },
    options: { allDirect: false },
  });
  assert.equal(off.conv("OldDm9xY"), null, "option off: not listed");
});

test("the partners' status comes with the room list at most every 30 s and stays in between", async () => {
  const { talk, conv } = await office({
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
  assert.equal(conv(CAROL).room.status, "dnd", "an answer without the status keeps it");
  assert.equal(conv(CAROL).room.statusMessage, "Focus time");
});

test("one-to-one partners are contacts only with the option off; conversations never link a contact", async () => {
  const off = await office({ options: { allDirect: false } });
  const carol = IMServices.contacts.added.find(b => b.talkAccount === off.acc && b.userName === "carol");
  assert.ok(carol, "option off: the partner is a contact");
  off.acc.imAccount.options.allDirect = true;
  await clock.advance(5 * 60 * 1000 + 10000); // the full room list
  assert.ok(carol.removed, "option on: the contact goes, Direct messages lists the chat");
  assert.ok(conversations(off.acc).every(c => !c.buddy));
});

test("network errors: the account stays connected, tries again after 10, 30, 60, 60 s, and stops after 3 min", async () => {
  const { talk, acc } = await office();
  let down = true;
  talk.route("GET", ROOM_LIST, () => {
    if (down) {
      return ocs(502);
    }
  });
  const from = talk.requests.length;
  await clock.advance(170000); // ticks at 10 s, then 20, 50, 110 and 170 s
  const times = since(talk, from, r => r.path === ROOM_LIST).map(r => r.at);
  assert.deepEqual(
    times.slice(1).map((t, i) => t - times[i]),
    [10000, 30000, 60000, 60000],
  );
  assert.ok(acc.connected, "no disconnect");
  down = false;
  const back = talk.requests.length;
  await clock.advance(70000); // the retry at 230 s works, the next tick follows at 240 s
  const after = since(talk, back, r => r.path === ROOM_LIST || isCatchUp(r));
  assert.deepEqual(after.filter(isCatchUp).map(tokenOf).sort(), [...ALL].sort(), "then every open room");
  const lists = since(talk, back, r => r.path === ROOM_LIST).map(r => r.at);
  assert.equal(lists[1] - lists[0], 10000, "the normal interval again");
  down = true;
  const again = talk.requests.length;
  await clock.advance(20000); // the tick at 250 s fails, the retry follows at 260 s
  const retry = since(talk, again, r => r.path === ROOM_LIST).map(r => r.at);
  assert.equal(retry[1] - retry[0], 10000, "after a recovery: the first wait again");
  assert.ok(acc.connected);
  await clock.advance(4 * 60 * 1000); // retries at 290, 350, 410 and 470 s: 220 s after the first error
  assert.ok(!acc.connected, "network errors for 3 minutes: disconnected");
});

test("a login error disconnects at once; a client error does not", async () => {
  const one = await office();
  one.talk.route("GET", ROOM_LIST, () => ocs(404));
  await clock.advance(30000);
  assert.ok(one.acc.connected, "HTTP 404: still connected");
  const lists = one.talk.requests.filter(r => r.path === ROOM_LIST).map(r => r.at);
  assert.equal(lists.at(-1) - lists.at(-2), 10000, "HTTP 404: the normal interval");
  const two = await office();
  two.talk.route("GET", ROOM_LIST, () => ocs(401));
  await clock.advance(10000);
  assert.ok(!two.acc.connected, "HTTP 401: disconnected");
  assert.ok(two.acc.imAccount.events.some(e => e.startsWith("disconnecting: Login failed")));
});

test("an unexpected error in a tick disconnects at once", async () => {
  const { acc } = await office();
  acc.sync.refreshRooms = async () => {
    throw new Error("bug");
  };
  await clock.advance(10000);
  assert.ok(!acc.connected);
});
