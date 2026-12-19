// The history and the routing of messages: the first load, threads, hidden signals, duplicate deliveries, "Load
// older messages", the read state, reactions and inline pictures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAROL, FIN, NOTE, office } from "./lib/office.mjs";
import { conversation, connectedAccount, send, written } from "./lib/account.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { fakeTalk, message, ocs, room } from "./lib/talk.mjs";
import { setInlineReactions } from "../modules/talkAccount.sys.mjs";

const TEAM = "Rm7kQ2xZ";
const ids = list => list.map(e => e.props._talkId);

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
  clock.reset();
  const talk = fakeTalk({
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
  const acc = await connectedAccount({ options: { historyCount: 100 } });
  return { talk, acc, main: conversation(acc, TEAM) };
}

const lastSeen = acc => JSON.parse(acc.prefs.getStringPref("nctalkState", "{}")).lastSeen?.[TEAM];

test("the first start shows the newest 100 visible messages, logged, without thread replies and signals", async () => {
  const { acc, main } = await team();
  const shown = written(main);
  assert.equal(shown.length, 100);
  assert.ok(
    shown.every(e => !e.props.noLog),
    "logged",
  );
  assert.ok(!ids(shown).some(id => [410, 420, 430].includes(id)), "no thread reply in the main conversation");
  assert.ok(!ids(shown).some(id => id % 50 === 0 && id !== 400), "no hidden signal");
  assert.ok(shown.find(e => e.props._talkId === 400)?.text.includes("🧵 <b>Plan</b> · 3 replies"), "the thread label");
  assert.equal(lastSeen(acc), 450, "the newest id is saved");
  assert.equal(conversation(acc, `${TEAM}/400`), null, "the history opens no thread");
});

async function liveNews(talk) {
  talk.addMessage(TEAM, message(451, "reply", { isThread: true, threadId: 400, threadTitle: "Plan", timestamp: 2000 }));
  talk.addMessage(TEAM, message(452, "hello", { timestamp: 2001 }));
  talk.addMessage(
    TEAM,
    message(453, "{reaction}", {
      systemMessage: "reaction",
      messageType: "system",
      timestamp: 2002,
      parent: message(449, "m449", {
        actorId: "me",
        reactions: { "🎉": 2 },
        reactionsSelf: ["🎉"],
        timestamp: 1449,
      }),
    }),
  );
  await clock.advance(10000);
}

test("live: a thread reply opens its thread; the main conversation gets the rest", async () => {
  const { talk, acc, main } = await team();
  main.log.length = 0;
  await liveNews(talk);
  const thread = conversation(acc, `${TEAM}/400`);
  assert.ok(thread, "the thread opens");
  assert.equal(thread.title, "Team › 🧵 Plan · 3 people · guests");
  assert.deepEqual(ids(written(thread)), [400, 410, 420, 430, 451], "the start and 4 replies");
  assert.ok(ids(written(main)).includes(452), "a main message in the main conversation");
  assert.ok(!ids(written(main)).includes(451), "the thread reply not");
  const updates = main.log.filter(e => e.op === "upd");
  assert.ok(
    updates.some(e => e.props._talkId === 400 && e.text.includes("4 replies")),
    "the reply count",
  );
  assert.ok(
    updates.some(e => e.props._talkId === 449 && e.text.includes("<b>🎉 2</b>")),
    "the reaction",
  );
  await clock.advance(20000);
  assert.equal(lastSeen(acc), 453);
});

test("the same messages delivered again change nothing", async () => {
  const { talk, acc, main } = await team();
  await liveNews(talk);
  const thread = conversation(acc, `${TEAM}/400`);
  const before = main.log.length + thread.log.length;
  talk.route("GET", `/ocs/v2.php/apps/spreed/api/v1/chat/${TEAM}`, req => {
    if (req.query.lookIntoFuture === "1") {
      return ocs(
        200,
        talk.feed[TEAM].filter(m => m.id > 450),
      );
    }
  });
  await clock.advance(70000); // the sweep of every open conversation
  assert.equal(main.log.length + thread.log.length, before);
});

test("Load older messages: 100 more each time, not logged, in order, up to the start", async () => {
  const { main } = await team();
  const more = () => main._actionsFor({ _talkId: 0 }).find(a => a.kind === "more");
  main.log.length = 0;
  await more().run();
  await settle();
  const again = written(main);
  assert.ok(main.log.filter(e => e.op === "rm").length >= 100, "the old lines go");
  assert.equal(again.length, 200);
  assert.ok(
    again.every(e => e.props.noLog),
    "not logged",
  );
  assert.ok(
    again.every((e, i) => i === 0 || e.props._talkId > again[i - 1].props._talkId),
    "in order",
  );
  for (let i = 0; i < 5 && more(); i++) {
    await more().run();
    await settle();
  }
  const last = main.log.slice(main.log.findLastIndex(e => e.op === "rm") + 1).filter(e => e.op === "new");
  assert.ok(
    last.some(e => e.text.includes("Start of the conversation")),
    "the start mark",
  );
  assert.equal(more(), undefined, "no more Load older messages at the start");
});

test("a send in a thread conversation names the thread and shows in the thread", async () => {
  const { talk, acc } = await team();
  await liveNews(talk);
  const thread = conversation(acc, `${TEAM}/400`);
  await send(thread, "t");
  const post = talk.sent(`/chat/${TEAM}`).find(r => r.method === "POST");
  assert.equal(post?.body.threadId, 400);
  assert.ok(written(thread).some(e => e.text === "t" && e.props.outgoing && e.props._talkId));
});

test("messages up to Talk's read marker are not new; a read marker from here counts too", async () => {
  const { talk, conv } = await office();
  talk.update(CAROL, { lastReadMessage: 41 });
  talk.say(CAROL, "read on the phone", { id: 41, actorId: "carol" });
  talk.say(CAROL, "new one", { id: 42, actorId: "carol" });
  await clock.advance(10000);
  const byId = id => written(conv(CAROL)).find(e => e.props._talkId === id)?.props;
  assert.equal(byId(41).incoming, false, "read: no unread count, no notification");
  assert.equal(byId(41).outgoing, false);
  assert.equal(byId(42).incoming, true);
  conv(CAROL)._onDisplayed(44); // Thunderbird showed the conversation up to 44
  await clock.advance(1500);
  assert.equal(talk.sent(`/chat/${CAROL}/read`).at(-1)?.body.lastReadMessage, 44, "the read marker goes to Talk");
  talk.rooms.get(CAROL).lastReadMessage = 41; // the room list does not know it yet
  talk.say(CAROL, "arrives late", { id: 43, actorId: "carol" });
  talk.say(CAROL, "after the read here", { id: 45, actorId: "carol" });
  await clock.advance(10000);
  assert.equal(byId(43).incoming, false, "up to the read marker from here: not new");
  assert.equal(byId(45).incoming, true);
});

test("reactions: pills on the bubble, or a line in the text with another message style", async () => {
  const { talk, conv } = await office();
  setInlineReactions(true);
  talk.say(CAROL, "hi", { id: 960, reactions: { "👍": 2 }, reactionsSelf: ["👍"] });
  await clock.advance(10000);
  const pill = written(conv(CAROL)).find(e => e.props._talkId === 960);
  assert.ok(!pill.text.includes("👍"), "no reaction line in the text");
  assert.deepEqual(conv(CAROL)._reactionData.get("960"), { reactions: { "👍": 2 }, self: ["👍"] });
  assert.ok(!conv(FIN)._reactionData.has("960"), "the data stays in its conversation");
  setInlineReactions(false);
  talk.say(CAROL, "ho", { id: 961, reactions: { "🎉": 1 } });
  await clock.advance(10000);
  assert.ok(
    written(conv(CAROL))
      .find(e => e.props._talkId === 961)
      .text.includes("🎉 1"),
  );
});

test("inline pictures: only image files of the message, a preview for a huge one, kept per conversation", async () => {
  const { talk, conv } = await office();
  const file = (id, mimetype, size) => ({
    file: { type: "file", id, name: `f${id}`, size, path: `Talk/f${id}`, link: "", mimetype, etag: "e" },
  });
  talk.say(NOTE, "{file}", { id: 21, messageParameters: file(7, "image/gif", 1000) });
  talk.say(NOTE, "{file}", { id: 22, messageParameters: file(8, "application/pdf", 1000) });
  talk.say(NOTE, "{file}", { id: 23, messageParameters: file(9, "image/png", 50 * 1024 * 1024) });
  talk.say(NOTE, "{file}", { id: 24, messageParameters: file(10, "image/svg+xml", 1000) });
  await clock.advance(10000);
  const media = conv(NOTE)._media;
  assert.equal(media.get("21")?.[0]?.id, "7");
  assert.deepEqual([...media.keys()].sort(), ["21", "23"], "no PDF and no SVG");
  assert.ok(!conv(FIN)._media.has("21"));
});
