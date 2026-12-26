// Sending: text from another conversation, a removed room, the safe mode, replies, a deleted thread, and the ticks of
// your messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAROL, FIN, NOTE, SALARY, lastText, office, yes } from "./lib/office.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { message, ocs } from "./lib/talk.mjs";
import { editRefusal } from "../core/talkConversation.mjs";

const posted = (talk, token) =>
  talk.sent(`/chat/${token}`).filter(r => r.method === "POST" && !r.path.endsWith("/read"));
const send = (conv, text, confirm = yes) => conv.send(text, { confirm });
const noQuestion = () => assert.fail("no question");

test("a part of another conversation's message asks first; Cancel sends nothing", async () => {
  const { talk, open } = await office({ options: { sendMode: "note-to-self" } });
  await open(FIN);
  const note = await open(NOTE);
  const bodies = [];
  const cancel = async (title, body) => (bodies.push(body), false);
  await send(note, `fyi: ${SALARY}`, cancel);
  await send(note, "Q3 salary figures are attached", cancel);
  assert.equal(bodies.length, 2);
  assert.ok(bodies.every(b => b.includes("contains a message from «Finance")));
  assert.ok(!talk.requests.some(r => JSON.stringify(r.body || {}).includes("salary")), "no request has the text");
  await send(note, "a normal note that is long enough", noQuestion);
  assert.equal(posted(talk, NOTE).length, 1);
});

test("a room that you left refuses the text", async () => {
  const { talk, session, open } = await office();
  const carol = await open(CAROL);
  talk.rooms.delete(CAROL);
  await clock.advance(5 * 60 * 1000 + 11000); // the full room list
  assert.match(lastText(carol), /no longer a member/);
  await send(carol, "still there?", noQuestion);
  assert.match(lastText(carol), /Not sent: you are no longer a member/);
  assert.equal(posted(talk, CAROL).length, 0);
  assert.ok(session.connected);
});

test("a thread that no longer exists: the text goes to the main conversation once, then sends stop", async () => {
  const { talk, session, open } = await office({
    feed: { [FIN]: [message(99, "start", { isThread: true, threadId: 99, threadTitle: "Old thread" })] },
  });
  await open(FIN);
  const thread = session.thread(FIN, 99, "Old thread");
  await thread.load();
  talk.route("POST", `/ocs/v2.php/apps/spreed/api/v1/chat/${FIN}`, req => {
    const m = talk.say(FIN, req.body.message, { actorId: "me", threadId: 0 });
    return ocs(201, { ...m, threadId: m.id });
  });
  await send(thread, "x");
  assert.equal(posted(talk, FIN)[0].body.threadId, 99, "the send names the thread");
  assert.ok(
    thread.entries.some(e => e.text?.includes("Posted in the main conversation")),
    "a warning",
  );
  await send(thread, "y");
  assert.match(lastText(thread), /thread no longer exists/);
  assert.equal(posted(talk, FIN).length, 1);
});

test("a reply: only to a message of this conversation, sent once", async () => {
  const { talk, open } = await office({
    feed: { [NOTE]: [message(970, "the message to answer")], [FIN]: [message(971, "a finance message")] },
  });
  await open(FIN);
  const note = await open(NOTE);
  assert.equal(note.setReply(971), false, "a message of another conversation");
  assert.equal(note.setReply("970"), false, "an id that is not an integer");
  note.setReply(970);
  const sent = send(note, "my answer");
  await settle(1);
  assert.equal(
    note.entries.find(e => e.pending).quote.snippet,
    "the message to answer",
    "the local copy has the quote",
  );
  await sent;
  await send(note, "next message");
  assert.deepEqual(
    posted(talk, NOTE).map(r => r.body.replyTo),
    [970, undefined],
    "the reply ends with its send",
  );
  note.replyTo = { id: 971, name: "x", snippet: "" };
  await send(note, "forced");
  assert.equal(posted(talk, NOTE).at(-1).body.replyTo, undefined, "the send checks the id again");
});

test("the safe mode refuses a reply in a group and keeps the reply for later", async () => {
  const { talk, values, open } = await office({ options: { sendMode: "note-to-self" } });
  const fin = await open(FIN);
  fin.setReply(10);
  await send(fin, "reply in a group", noQuestion);
  assert.match(lastText(fin), /Not sent/);
  assert.equal(posted(talk, FIN).length, 0);
  values.sendMode = "all";
  await send(fin, "now");
  assert.equal(posted(talk, FIN)[0].body.replyTo, 10);
});

test("a reply in a thread names the thread and the message", async () => {
  const thread = { isThread: true, threadId: 975, threadTitle: "T" };
  const { talk, session, open } = await office({
    feed: { [NOTE]: [message(975, "T", { ...thread, threadReplies: 1 }), message(976, "in thread", thread)] },
  });
  await open(NOTE);
  const conv = session.thread(NOTE, 975, "T");
  await conv.load();
  conv.setReply(976);
  await send(conv, "thread reply");
  const { threadId, replyTo } = posted(talk, NOTE)[0].body;
  assert.deepEqual({ threadId, replyTo }, { threadId: 975, replyTo: 976 });
  assert.equal(lastText(conv), "thread reply");
  assert.ok(!conv.entries.at(-1).pending);
});

test("the tick of your message: read when everyone has read it; none on other people's messages", async () => {
  const { talk, open } = await office();
  const note = await open(NOTE);
  await send(note, "On my way");
  const mine = note.entries.at(-1);
  assert.equal(note.tickOf(mine), "sent");
  talk.update(NOTE, { lastCommonReadMessage: mine.id });
  await clock.advance(10000);
  assert.equal(note.tickOf(mine), "read");
  assert.equal(note.tickOf(note.message(20)), null);
});

test("the long poll brings your message before the send answers: it shows once", async () => {
  const { talk, open } = await office();
  const note = await open(NOTE);
  let release;
  const gate = new Promise(r => (release = r));
  talk.route("POST", `/ocs/v2.php/apps/spreed/api/v1/chat/${NOTE}`, async req => {
    const m = talk.say(NOTE, req.body.message, { actorId: "me", referenceId: req.body.referenceId });
    await gate;
    return ocs(201, m);
  });
  const sent = send(note, "Second");
  await clock.advance(100);
  const shown = () => note.entries.filter(e => e.text === "Second").map(e => !!e.pending);
  assert.deepEqual(shown(), [false], "the copy of the long poll replaces the local one");
  release();
  await sent;
  assert.deepEqual(shown(), [false], "not twice");
});

test("the reasons for a refused edit", () => {
  assert.match(editRefusal({ status: 403 }), /only your own/);
  assert.equal(editRefusal({ status: 400, message: "HTTP 400 x" }), "HTTP 400 x");
});
