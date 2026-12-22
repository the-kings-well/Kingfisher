// The history of a conversation with threads and hidden signals, repeated answers, Talk's read marker, and the
// pictures of messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAROL, NOTE, office } from "./lib/office.mjs";
import { clock } from "./lib/clock.mjs";
import { message, ocs, room } from "./lib/talk.mjs";

const TEAM = "Rm7kQ2xZ";
const ids = conv => conv.entries.filter(e => e.id).map(e => e.id);

/** Room "Team" with 450 messages: thread 400 with the replies 410, 420 and 430; a reaction signal every 50. */
function teamFeed() {
  const msgs = [];
  for (let id = 1; id <= 450; id++) {
    const m = message(id, "m" + id, { actorId: id % 2 ? "me" : "bob", actorDisplayName: "X", timestamp: 1000 + id });
    if (id === 400) {
      Object.assign(m, { isThread: true, threadId: 400, threadTitle: "Plan", threadReplies: 3 });
    }
    if ([410, 420, 430].includes(id)) {
      Object.assign(m, { isThread: true, threadId: 400, threadTitle: "Plan" });
    }
    if (id % 50 === 0 && id !== 400) {
      Object.assign(m, {
        systemMessage: "reaction",
        messageType: "system",
        parent: message(id - 1, "m" + (id - 1), { reactions: { "👍": 1 }, timestamp: 1 }),
      });
    }
    msgs.push(m);
  }
  return msgs;
}

async function team() {
  const o = await office({
    rooms: [room(TEAM, 2, "Team", { lastMessage: { id: 450 } })],
    feed: { [TEAM]: teamFeed() },
    participants: {
      [TEAM]: [
        { actorType: "users", actorId: "me", displayName: "Me", participantType: 1 },
        { actorType: "users", actorId: "bob", displayName: "Bob", participantType: 3 },
        { actorType: "guests", actorId: "abc", displayName: "Visitor", participantType: 4 },
        { actorType: "groups", actorId: "staff", displayName: "Staff", participantType: 3 },
      ],
    },
  });
  return { ...o, main: await o.open(TEAM) };
}

async function liveNews(talk) {
  talk.addMessage(TEAM, message(451, "reply", { isThread: true, threadId: 400, threadTitle: "Plan", timestamp: 2000 }));
  talk.addMessage(TEAM, message(452, "hello", { timestamp: 2001 }));
  const parent = { actorId: "me", reactions: { "🎉": 2 }, reactionsSelf: ["🎉"], timestamp: 1449 };
  const signal = { systemMessage: "reaction", messageType: "system", timestamp: 2002 };
  talk.addMessage(TEAM, message(453, "{reaction}", { ...signal, parent: message(449, "m449", parent) }));
  await clock.advance(10000);
}

test("the history: the newest 100 visible messages, without thread replies and hidden signals", async () => {
  const { main } = await team();
  assert.equal(ids(main).length, 100);
  assert.ok(!ids(main).some(id => [410, 420, 430].includes(id)), "no thread reply in the main conversation");
  assert.ok(!ids(main).some(id => id % 50 === 0 && id !== 400), "no hidden signal");
  assert.deepEqual([main.message(400).threadTitle, main.message(400).threadReplies], ["Plan", 3]);
});

test("Load older messages: 100 more each time, in order, up to the start", async () => {
  const { main } = await team();
  const more = () => main.actionsFor(main.entries[0]).find(a => a.kind === "more");
  await more().run();
  assert.equal(ids(main).length, 200);
  for (let i = 0; i < 5 && more(); i++) {
    await more().run();
  }
  const all = ids(main);
  assert.equal(all[0], 1);
  assert.ok(
    all.every((id, i) => !i || id > all[i - 1]),
    "in order",
  );
  assert.match(main.entries[0].text, /Start of the conversation/);
  assert.equal(more(), undefined);
});

test("Load older messages asks only for the older ones, and the messages in the view stay the same entries", async () => {
  const { talk, main } = await team();
  const before = main.entries.slice();
  const first = ids(main)[0];
  const from = talk.requests.length;
  await Promise.all([main.loadMore(), main.loadMore()]);
  const asked = talk.requests
    .slice(from)
    .filter(r => r.path.endsWith(`/chat/${TEAM}`) && r.query.lookIntoFuture === "0");
  assert.deepEqual(
    asked.map(r => r.query.lastKnownMessageId),
    [String(first)],
    "two clicks: one request",
  );
  assert.ok(
    before.every((e, i) => main.entries[main.entries.length - before.length + i] === e),
    "no new entries for the messages that were there",
  );
  assert.ok(main.message(449) && main.message(ids(main)[0]), "all of them can be answered");
});

test("the first open of a room loads only its history, not all old messages", async () => {
  const { talk } = await team();
  const news = talk.requests.filter(r => r.path.endsWith(`/chat/${TEAM}`) && r.query.lookIntoFuture === "1");
  assert.ok(news.length > 0);
  assert.deepEqual([...new Set(news.map(r => r.query.lastKnownMessageId))], ["450"]);
});

test("a history that did not load: the next open tries again", async () => {
  const { talk, session, main } = await team();
  let down = true;
  talk.route("GET", /\/chat\/N0t3s123$/, () => (down ? ocs(503) : undefined));
  talk.rooms.set("N0t3s123", room("N0t3s123", 2, "Notes", { lastMessage: { id: 5 }, _rev: 2 }));
  talk.feed.N0t3s123 = [message(5, "note")];
  session.rooms.set("N0t3s123", talk.rooms.get("N0t3s123"));
  const conv = session.open("N0t3s123");
  await conv.load();
  assert.match(conv.entries.at(-1).text, /Could not load/);
  down = false;
  session.open("N0t3s123");
  await conv.load();
  assert.deepEqual(ids(conv), [5]);
  assert.ok(main.loaded);
});

test("a history changes the page once: one event, no event for each message", async () => {
  const { session } = await team();
  const conv = session.open(TEAM);
  await conv.load();
  const events = [];
  conv.on("older", entries => events.push(["older", entries.length]));
  ["reset", "add", "update", "remove"].forEach(type => conv.on(type, () => events.push([type, conv.entries.length])));
  await conv.loadMore();
  assert.deepEqual(events, [["older", 100]]);
  assert.ok(conv.entries.length >= 200);
});

test("new messages: a thread reply opens its thread; the main conversation gets the rest", async () => {
  const { talk, session, main } = await team();
  await liveNews(talk);
  const thread = session.conversation(`${TEAM}/400`);
  assert.equal(thread.title, "Team › 🧵 Plan · 3 people · guests");
  assert.deepEqual(ids(thread), [400, 410, 420, 430, 451], "the start and 4 replies");
  assert.ok(ids(main).includes(452) && !ids(main).includes(451));
  assert.equal(main.message(400).threadReplies, 4);
  assert.deepEqual(main.message(449).reactions, { "🎉": 2 });
  assert.deepEqual(main.message(449).reactionsSelf, ["🎉"]);
});

test("the same messages delivered again change nothing", async () => {
  const { talk, session, main } = await team();
  await liveNews(talk);
  const thread = session.conversation(`${TEAM}/400`);
  const state = () => JSON.stringify([main.entries, thread.entries, thread.unseen]);
  const before = state();
  talk.route("GET", `/ocs/v2.php/apps/spreed/api/v1/chat/${TEAM}`, req => {
    if (req.query.lookIntoFuture === "1") {
      return ocs(
        200,
        talk.feed[TEAM].filter(m => m.id > 450),
      );
    }
  });
  session.setActive(null);
  await clock.advance(70000); // the check of every open conversation
  assert.equal(state(), before);
});

test("messages up to Talk's read marker are not new", async () => {
  const { talk, open } = await office();
  const carol = await open(CAROL);
  talk.update(CAROL, { lastReadMessage: 41 });
  await clock.advance(10000);
  talk.say(CAROL, "read on the phone", { id: 41, actorId: "carol" });
  talk.say(CAROL, "new one", { id: 42, actorId: "carol" });
  await clock.advance(10000);
  assert.equal(carol.message(41).incoming, false);
  assert.equal(carol.message(42).incoming, true);
  assert.equal(carol.unseen, 1);
});

test("the pictures of a message: GIF, PNG, JPEG and WebP files only", async () => {
  const { talk, open } = await office();
  const note = await open(NOTE);
  const file = (id, mimetype, size = 1000) => ({
    messageParameters: {
      file: { type: "file", id, name: `f${id}`, size, path: `Talk/f${id}`, link: "", mimetype, etag: "e" },
    },
  });
  talk.say(NOTE, "{file}", { id: 21, ...file(7, "image/gif") });
  talk.say(NOTE, "{file}", { id: 22, ...file(8, "application/pdf") });
  talk.say(NOTE, "{file}", { id: 23, ...file(9, "image/png", 50 * 1024 * 1024) });
  talk.say(NOTE, "{file}", { id: 24, ...file(10, "image/svg+xml") });
  await clock.advance(10000);
  const pictures = [21, 22, 23, 24].map(id =>
    note
      .message(id)
      .images.map(f => f.id)
      .join(),
  );
  assert.deepEqual(pictures, ["7", "", "9", ""], "no PDF and no SVG");
});
