// The conversations of the Talk page (Space version): the history when you open one, the start mark, new
// messages, your messages on their way with their ticks, a failed send and its retry, the read marker and the
// send checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, settle } from "./lib/clock.mjs";
import { newSession } from "./lib/session.mjs";
import { fakeTalk, message, ocs, room } from "./lib/talk.mjs";

const DM = "DmCa7r0L";
const TEAM = "Gr0upTe4";
const NOTE = "N0teS3lf";
const CHAT = "/ocs/v2.php/apps/spreed/api/v1/chat/";
const carol = { actorId: "carol", actorDisplayName: "Carol" };
const mine = { actorId: "me", actorDisplayName: "Test User" };

function office({ history = 3 } = {}) {
  clock.reset();
  const feed = Array.from({ length: history }, (_, i) => message(10 + i, `Message ${i + 1}`, carol));
  return fakeTalk({
    rooms: [
      room(DM, 1, "Carol", { lastMessage: feed[feed.length - 1] || [], unreadMessages: 2, lastReadMessage: 10 }),
      room(TEAM, 2, "Team"),
      room(NOTE, 6, "Note to self"),
    ],
    feed: { [DM]: feed },
  });
}

async function connected(options) {
  const s = newSession(options);
  s.session.connect();
  await settle(20);
  assert.equal(s.session.state, "connected");
  return s;
}

/** Open a conversation and wait for its history. */
async function opened(session, token) {
  const conv = session.open(token);
  await conv.load();
  await settle(5);
  return conv;
}

const historyRequests = talk => talk.got(CHAT).filter(r => r.query.lookIntoFuture !== "1");
const texts = conv => conv.entries.map(e => (e.kind === "msg" ? e.text : `[${e.text || "talk line"}]`));
const always = () => Promise.resolve(true);

test("the history loads when you open a conversation, not at the start; a complete one starts with the mark", async () => {
  const talk = office();
  const { session } = await connected();
  assert.equal(talk.got(CHAT).length, 0, "no chat request at the start");
  const conv = await opened(session, DM);
  assert.deepEqual(texts(conv), ["[Start of the conversation.]", "Message 1", "Message 2", "Message 3"]);
  assert.equal(historyRequests(talk).length, 1, "one history request");
  assert.deepEqual(
    conv.entries.filter(e => e.kind === "msg").map(e => e.incoming),
    [false, true, true],
    "the messages after Talk's read marker are unread",
  );
  assert.equal(session.open(DM), conv, "the same conversation again, without a new request");
  await settle(5);
  assert.equal(historyRequests(talk).length, 1);
});

test("a long history shows the newest messages and no start mark; Load older messages shows more", async () => {
  office({ history: 150 });
  const { session } = await connected({ historyCount: 100 });
  const conv = await opened(session, DM);
  assert.equal(conv.entries.length, 100);
  assert.equal(conv.entries[0].text, "Message 51");
  const more = conv.actionsFor(conv.entries[0]).find(a => a.kind === "more");
  await more.run();
  assert.equal(conv.entries[0].text, "Start of the conversation.");
  assert.equal(conv.entries.length, 151);
  assert.equal(conv.hasOlder, false);
});

test("a message older than the history in the view is not shown (a request from before the history)", async () => {
  office({ history: 150 });
  const { session } = await connected({ historyCount: 100 });
  const conv = await opened(session, DM);
  conv.handle(message(20, "Message 11", carol));
  conv.handle(message(500, "Newer", carol));
  assert.deepEqual(texts(conv).slice(-2), ["Message 150", "Newer"]);
  assert.equal(conv.entries.length, 101);
});

test("a new message of the open conversation comes with the long poll", async () => {
  const talk = office();
  const { session } = await connected();
  const conv = await opened(session, DM);
  const added = [];
  conv.on("add", e => added.push(e.text));
  talk.say(DM, "Are you there?", carol);
  await clock.advance(100);
  assert.deepEqual(added, ["Are you there?"]);
});

test("a send shows your message at once with a sending tick, then the server's copy with a sent tick", async () => {
  const talk = office();
  const { session } = await connected();
  const conv = await opened(session, DM);
  let release;
  talk.route("POST", `${CHAT}${DM}`, () => new Promise(r => (release = r)));
  const sending = conv.send("Hello Carol", { confirm: always });
  await settle(5);
  const local = conv.entries.at(-1);
  assert.equal(local.text, "Hello Carol");
  assert.equal(conv.tickOf(local), "sending");
  release(undefined); // the route passes the request on to the fake server
  await sending;
  await settle(5);
  const copy = conv.entries.at(-1);
  assert.equal(copy.text, "Hello Carol");
  assert.ok(copy.id > 0, "the server's copy replaced the local one");
  assert.equal(conv.entries.filter(e => e.text === "Hello Carol").length, 1);
  assert.equal(conv.tickOf(copy), "sent");
  talk.update(DM, { lastCommonReadMessage: copy.id });
  const ticks = [];
  conv.on("ticks", () => ticks.push(conv.tickOf(copy)));
  await clock.advance(5 * 60 * 1000 + 10000); // the full room list
  assert.deepEqual(ticks, ["read"]);
});

test("a failed send marks the message, and Retry sends it once", async () => {
  const talk = office();
  const { session } = await connected();
  const conv = await opened(session, DM);
  talk.route("POST", `${CHAT}${DM}`, () => ocs(503));
  await conv.send("Hello Carol", { confirm: always });
  const local = conv.entries.find(e => e.pending);
  assert.equal(conv.tickOf(local), "failed");
  const line = conv.entries.at(-1);
  assert.match(line.text, /^Not sent \(.*\)\. Right-click this line to retry\.$/);
  talk._routes.shift(); // the server works again
  const retry = conv.actionsFor(line);
  assert.deepEqual(
    retry.map(a => a.kind),
    ["retry"],
  );
  await retry[0].run();
  await settle(5);
  assert.equal(talk.sent(`${CHAT}${DM}`).filter(r => r.method === "POST").length, 2, "one failed try and one retry");
  assert.equal(conv.entries.filter(e => e.text === "Hello Carol").length, 1);
  assert.equal(conv.pending.size, 0);
});

test("a retry after a timeout does not send twice when the first try arrived", async () => {
  const talk = office();
  const { session } = await connected();
  const conv = await opened(session, DM);
  talk.route("POST", `${CHAT}${DM}`, req => {
    talk.say(DM, req.body.message, { ...mine, referenceId: req.body.referenceId });
    return ocs(504);
  });
  await conv.send("Only once", { confirm: always });
  talk._routes.shift();
  const line = conv.entries.find(e => e.retry);
  await conv.retry(line);
  await settle(5);
  assert.equal(talk.feed[DM].filter(m => m.message === "Only once").length, 1);
  assert.equal(conv.entries.at(-1).text, "The message was already delivered. It was not sent again.");
});

test("send checks: a slash command, the safe mode, and a cancelled confirmation send nothing", async () => {
  const talk = office();
  const { session, values } = await connected();
  const conv = await opened(session, DM);
  await conv.send("/help", { confirm: always });
  assert.match(conv.entries.at(-1).text, /^Not sent: a text that starts with \/ is a Talk command/);
  values.sendMode = "note-to-self";
  await conv.send("Hi", { confirm: always });
  assert.match(conv.entries.at(-1).text, /^Not sent: sending is limited to "Note to self"/);
  values.sendMode = "all";
  let asked = null;
  await conv.send("password: hunter2-hunter2", {
    confirm: (title, body) => {
      asked = { title, body };
      return Promise.resolve(false);
    },
  });
  assert.equal(asked.title, "Send this message?");
  assert.match(asked.body, /^Conversation: Carol \(one-to-one\)/);
  assert.match(asked.body, /looks like it contains a password/);
  assert.equal(conv.entries.at(-1).text, "Not sent: cancelled.");
  assert.equal(talk.sent(CHAT).length, 0);
});

test("a text copied from another conversation needs a confirmation", async () => {
  const talk = office();
  talk.feed[TEAM] = [message(5, "The quarterly numbers are ready for the board meeting", carol)];
  const { session } = await connected();
  await opened(session, TEAM);
  const conv = await opened(session, DM);
  let body = "";
  await conv.send("The quarterly numbers are ready for the board meeting", {
    confirm: (t, b) => {
      body = b;
      return Promise.resolve(true);
    },
  });
  assert.match(body, /contains a message from «Team/);
  await settle(5);
  assert.equal(talk.sent(`${CHAT}${DM}`).length, 1);
});

test("the read marker goes to Talk when the page shows the messages, and the list shows no unread ones", async () => {
  const talk = office();
  const { session } = await connected();
  assert.equal(session.unread, 2);
  const conv = await opened(session, DM);
  conv.displayed();
  await clock.advance(1500);
  await settle(5);
  const marker = talk.sent("/read").at(-1);
  assert.equal(marker.body.lastReadMessage, 12);
  assert.equal(session.unread, 0, "the badge at once, without the next room list");
});

test("a reply in a thread counts in its start message, not as a message of the room", async () => {
  const talk = office();
  talk.addMessage(DM, message(20, "Release plan", { ...carol, isThread: true, threadId: 20, threadTitle: "Release" }));
  const { session } = await connected();
  const conv = await opened(session, DM);
  const start = conv.message(20);
  assert.equal(start.threadTitle, "Release");
  talk.say(DM, "A reply", { ...carol, isThread: true, threadId: 20 });
  await clock.advance(100);
  assert.equal(conv.message(20).threadReplies, 1);
  assert.equal(
    conv.entries.some(e => e.text === "A reply"),
    false,
  );
});

test("an edit and a delete change the message in place", async () => {
  const talk = office();
  const { session } = await connected();
  const conv = await opened(session, DM);
  const updates = [];
  conv.on("update", e => updates.push(e));
  const edited = { ...talk.feed[DM][0], message: "Message 1, better", lastEditTimestamp: 5 };
  talk.say(DM, "", { ...carol, systemMessage: "message_edited", messageType: "system", parent: edited });
  await clock.advance(100);
  assert.equal(updates.at(-1).text, "Message 1, better");
  assert.equal(updates.at(-1).edited, true);
  const deleted = { id: 11, deleted: true };
  talk.say(DM, "", { ...carol, systemMessage: "message_deleted", messageType: "system", parent: deleted });
  await clock.advance(100);
  assert.equal(conv.message(11).deleted, true);
  assert.equal(conv.entries.length, 4, "no new entries");
});
