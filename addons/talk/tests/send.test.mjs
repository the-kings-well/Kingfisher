// Sending: the checks before a message goes out, test mode, replies, threads, the local copy with its ticks, and
// the edit of your own messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAROL, FIN, NOTE, SALARY, office } from "./lib/office.mjs";
import { send, written } from "./lib/account.mjs";
import { clock, settle } from "./lib/clock.mjs";
import { dialogs, focused } from "./lib/globals.mjs";
import { message, ocs } from "./lib/talk.mjs";
import { tickState } from "../modules/talkUiMessages.sys.mjs";
import { TalkProtocol } from "../modules/talkProtocol.sys.mjs";
import { editRefusal } from "../modules/talkAccount.sys.mjs";

const posted = (talk, token) =>
  talk.sent(`/chat/${token}`).filter(r => r.method === "POST" && !r.path.endsWith("/read"));
const lastLine = conv => conv.log.filter(e => e.op === "new").at(-1)?.text || "";
const action = (conv, id, kind) => conv._actionsFor({ _talkId: id }).find(a => a.kind === kind);

test("a text from another conversation asks first; Cancel sends nothing", async () => {
  const { talk, conv } = await office({ options: { sendMode: "note-to-self" } });
  await send(conv(NOTE), `fyi: ${SALARY}`);
  assert.ok(
    dialogs.list.some(d => d.kind === "confirm" && d.body.includes("contains a message from «Finance")),
    JSON.stringify(dialogs.list),
  );
  assert.equal(posted(talk, NOTE).length, 0, "cancel: nothing sent");
  dialogs.list.length = 0;
  await send(conv(NOTE), "Q3 salary figures are attached");
  assert.ok(
    dialogs.list.some(d => d.body.includes("contains a message from")),
    "a part of the message asks too",
  );
  assert.ok(!talk.requests.some(r => JSON.stringify(r.body || {}).includes("salary")), "no request has the text");
  dialogs.list.length = 0;
  await send(conv(NOTE), "a normal note that is long enough");
  assert.equal(dialogs.list.length, 0, "a normal text: no dialog");
  assert.equal(posted(talk, NOTE).length, 1, "a normal text: sent");
});

test("test mode: a group refuses the text without a dialog", async () => {
  const { talk, conv } = await office({ options: { sendMode: "note-to-self" } });
  await send(conv(FIN), "hello finance");
  assert.equal(posted(talk, FIN).length, 0);
  assert.equal(dialogs.list.length, 0);
  assert.match(lastLine(conv(FIN)), /Not sent/);
});

test("a closed conversation and a removed room refuse the text", async () => {
  const { talk, acc, conv } = await office();
  const fin = conv(FIN);
  fin.close();
  await send(fin, "into the closed one");
  assert.match(lastLine(fin), /closed/);
  const carol = conv(CAROL);
  talk.rooms.delete(CAROL);
  await clock.advance(5 * 60 * 1000 + 11000); // the full room list
  assert.match(lastLine(carol), /no longer a member/);
  await send(carol, "still there?");
  assert.match(lastLine(carol), /Not sent: you are no longer a member/);
  assert.equal(posted(talk, FIN).length + posted(talk, CAROL).length, 0);
  assert.ok(acc.connected);
});

test("shortcodes become emoji on send, never inside code", async () => {
  const { talk, conv } = await office();
  await send(conv(NOTE), "release done :tada: see `:tada:` :nothing:");
  assert.equal(posted(talk, NOTE)[0]?.body.message, "release done 🎉 see `:tada:` :nothing:");
});

test("a thread that no longer exists: the text goes to the main conversation once, then sends stop", async () => {
  const { talk, acc, conv } = await office({
    feed: { [FIN]: [message(99, "start", { isThread: true, threadId: 99, threadTitle: "Old thread" })] },
  });
  await acc._openThread(conv(FIN), 99, "Old thread");
  await settle();
  const thread = conv(`${FIN}/99`);
  talk.route("POST", `/ocs/v2.php/apps/spreed/api/v1/chat/${FIN}`, req => {
    const m = talk.say(FIN, req.body.message, { actorId: "me", threadId: 0 });
    return ocs(201, { ...m, threadId: m.id });
  });
  await send(thread, "x");
  assert.equal(posted(talk, FIN)[0]?.body.threadId, 99, "the send names the thread");
  assert.ok(
    thread.log.some(e => e.text?.includes("Posted in the main conversation")),
    "a warning",
  );
  await send(thread, "y");
  assert.match(lastLine(thread), /thread no longer exists/);
  assert.equal(posted(talk, FIN).length, 1);
});

test("Open thread shows the thread at once, also when it is open already", async () => {
  const { conv } = await office({
    feed: { [FIN]: [message(980, "thread start", { isThread: true, threadTitle: "Budget", threadReplies: 1 })] },
  });
  focused.length = 0;
  const opening = action(conv(FIN), 980, "thread").run();
  assert.deepEqual(focused, [`${FIN}/980`], "focused before the history loads");
  await opening;
  await action(conv(FIN), 980, "thread").run();
  assert.deepEqual(focused, [`${FIN}/980`, `${FIN}/980`]);
});

test("a reply: only to a message of this conversation, sent once", async () => {
  const { talk, conv } = await office({
    feed: { [NOTE]: [message(970, "the message to answer")], [FIN]: [message(971, "a finance message")] },
  });
  const note = conv(NOTE);
  assert.equal(note._setReply(971), false, "a message of another conversation");
  assert.equal(note._setReply("970"), false, "an id that is not an integer");
  action(note, 970, "reply").run();
  await send(note, "my answer");
  await send(note, "next message");
  const [first, next] = posted(talk, NOTE);
  assert.equal(first.body.replyTo, 970);
  assert.equal(next.body.replyTo, undefined, "the reply ends with its send");
  const local = written(note).find(e => e.text.includes("my answer") && String(e.props.remoteId).startsWith("p"));
  assert.match(local.text, /↳ .*the message to answer/, "the local copy shows the quote");
  note._replyTo = { id: 971, name: "x", snippet: "" }; // the send checks the id again
  await send(note, "forced");
  assert.equal(posted(talk, NOTE).at(-1).body.replyTo, undefined, "an id of another conversation is dropped");
});

test("test mode refuses a reply in a group and keeps the reply for later", async () => {
  const { acc, talk, conv } = await office({
    options: { sendMode: "note-to-self" },
    feed: { [FIN]: [message(971, "a finance message")] },
  });
  action(conv(FIN), 971, "reply").run();
  await send(conv(FIN), "reply in a group");
  assert.equal(posted(talk, FIN).length, 0);
  acc.imAccount.options.sendMode = "all";
  await send(conv(FIN), "now");
  assert.equal(posted(talk, FIN)[0]?.body.replyTo, 971);
});

test("a reply in a thread names the thread and the message", async () => {
  const { acc, talk, conv } = await office({
    feed: {
      [NOTE]: [
        message(975, "T", { isThread: true, threadId: 975, threadTitle: "T", threadReplies: 1 }),
        message(976, "in thread", { isThread: true, threadId: 975, threadTitle: "T" }),
      ],
    },
  });
  await acc._openThread(conv(NOTE), 975, "T");
  await settle();
  const thread = conv(`${NOTE}/975`);
  action(thread, 976, "reply").run();
  await send(thread, "thread reply");
  const body = posted(talk, NOTE)[0]?.body;
  assert.equal(body?.threadId, 975);
  assert.equal(body?.replyTo, 976);
  assert.ok(written(thread).some(e => e.text.includes("thread reply") && !e.props.remoteId.startsWith("p")));
});

test("your message shows at once with a tick; the server's copy replaces it", async () => {
  const { talk, conv } = await office();
  const note = conv(NOTE);
  let release;
  const gate = new Promise(r => (release = r));
  talk.route("POST", `/ocs/v2.php/apps/spreed/api/v1/chat/${NOTE}`, async req => {
    await gate;
    return ocs(201, talk.say(NOTE, req.body.message, { actorId: "me", referenceId: req.body.referenceId }));
  });
  note.dispatchMessage("On my way");
  await settle();
  const local = written(note).find(e => String(e.props.remoteId).startsWith("p"));
  assert.ok(local?.props.outgoing && local.props.noLog && local.text.includes("On my way"), "shown, not logged");
  assert.equal(tickState(note, local.props.remoteId), "sending");
  assert.equal(local.props.remoteId, "p" + posted(talk, NOTE)[0].body.referenceId, "the local id is the referenceId");
  release();
  await settle();
  const real = written(note).find(e => e.text.includes("On my way") && !String(e.props.remoteId).startsWith("p"));
  assert.ok(
    note.log.some(e => e.op === "rm" && e.rid === local.props.remoteId),
    "the local copy goes",
  );
  assert.equal(tickState(note, real.props.remoteId), "sent");
  talk.update(NOTE, { lastCommonReadMessage: real.props._talkId });
  await clock.advance(10000);
  assert.equal(tickState(note, real.props.remoteId), "read", "read by everyone");
  assert.equal(tickState(note, "20"), null, "no tick on other people's messages");
});

test("the long poll brings your message before the send answers: it shows once", async () => {
  const { talk, conv } = await office();
  const note = conv(NOTE);
  await send(note, "first"); // the conversation is active: the long poll runs
  let release;
  const gate = new Promise(r => (release = r));
  talk.route("POST", `/ocs/v2.php/apps/spreed/api/v1/chat/${NOTE}`, async req => {
    const m = talk.say(NOTE, req.body.message, { actorId: "me", referenceId: req.body.referenceId });
    await gate;
    return ocs(201, m);
  });
  note.dispatchMessage("Second");
  await settle(50);
  const local = written(note).find(e => e.text.includes("Second") && String(e.props.remoteId).startsWith("p"));
  assert.ok(
    note.log.some(e => e.op === "rm" && e.rid === local.props.remoteId),
    "the copy of the poll replaces it",
  );
  release();
  await settle(50);
  assert.equal(written(note).filter(e => e.text.includes("Second") && e.props._talkId).length, 1, "not twice");
});

test("a failed send keeps the message, marked, with a retry line", async () => {
  const { talk, conv } = await office();
  const note = conv(NOTE);
  talk.route("POST", `/ocs/v2.php/apps/spreed/api/v1/chat/${NOTE}`, () => {
    throw new TypeError("offline");
  });
  await send(note, "Lost");
  const lost = written(note).find(e => String(e.props.remoteId).startsWith("p"));
  assert.equal(tickState(note, lost.props.remoteId), "failed");
  assert.ok(
    note.log.some(e => e.props?._retry),
    "the retry line",
  );
});

test("a new account sends to all conversations; the safe mode stays available", () => {
  const { sendMode } = TalkProtocol.prototype.options;
  assert.equal(sendMode.default, "all");
  assert.ok("note-to-self" in sendMode.listValues);
});

const now = () => Math.floor(Date.now() / 1000);
const own = (id, text, extra = {}) =>
  message(id, text, { actorId: "me", actorDisplayName: "Test User", timestamp: now() - 120, ...extra });
const mention = { "mention-user1": { type: "user", id: "bob", name: "Bob" } };
const pdf = { file: { type: "file", id: "9", name: "a.pdf" } };

test("Edit message shows for your own recent messages with text", async () => {
  const feed = {
    [CAROL]: [
      own(1001, "plain, 2 minutes old"),
      own(1002, "hi {mention-user1}", { messageParameters: mention }),
      own(1003, "line one\nline two"),
      own(1004, "25 hours old", { timestamp: now() - 25 * 3600 }),
      own(1005, "{file}", { messageParameters: pdf }),
      own(1009, "see this", { messageParameters: pdf }),
      message(1006, "from Bob", { timestamp: now() - 60 }),
    ],
    [NOTE]: [own(1007, "an old note", { timestamp: now() - 30 * 24 * 3600 })],
  };
  const rooms = (await import("./lib/office.mjs")).officeRooms().map(r => ({ ...r, lastMessage: { id: 1009 } }));
  const { conv } = await office({ feed, rooms, features: ["edit-messages"] });
  const can = (c, id) => !!action(c, id, "edit");
  assert.ok(can(conv(CAROL), 1001), "2 minutes old");
  assert.ok(can(conv(CAROL), 1002), "with a mention");
  assert.ok(can(conv(CAROL), 1003), "with a line break");
  assert.ok(!can(conv(CAROL), 1004), "not after 24 hours");
  assert.ok(!can(conv(CAROL), 1005), "not a file without text");
  assert.ok(can(conv(CAROL), 1009), "the caption of a file");
  assert.ok(!can(conv(CAROL), 1006), "not a message of another person");
  assert.ok(!can(conv(NOTE), 1007), "an old note to self only with Talk's feature");
  const more = await office({ feed, rooms, features: ["edit-messages", "edit-messages-note-to-self"] });
  assert.ok(can(more.conv(NOTE), 1007), "a note to self of any age");
  const none = await office({ feed, rooms, features: [] });
  assert.ok(!can(none.conv(CAROL), 1001), "not without Talk's feature");
});

test("an edit: the text with @Name in the box, Talk's mention form on save", async () => {
  const { acc, talk, conv } = await office({
    feed: { [NOTE]: [own(1008, "hi {mention-user1}", { messageParameters: mention })] },
  });
  const note = conv(NOTE);
  action(note, 1008, "edit").run();
  assert.equal(note._editing.text, "hi @Bob", "the input box shows @Name");
  const edits = () => talk.sent(`/chat/${NOTE}/1008`).length;
  assert.ok(await acc._editMessage(note, 1008, "hi @Bob", note._editing.mentions), "no change");
  assert.equal(edits(), 0, "no change: no request");
  assert.ok(await acc._editMessage(note, 1008, "hi @Bob, see you\ntomorrow", note._editing.mentions));
  const put = talk.sent(`/chat/${NOTE}/1008`).at(-1);
  assert.equal(put?.method, "PUT");
  assert.equal(put.body.message, 'hi @"bob", see you\ntomorrow');
  talk.route("PUT", `/ocs/v2.php/apps/spreed/api/v1/chat/${NOTE}/1008`, () => ocs(400, { error: "age" }));
  assert.equal(await acc._editMessage(note, 1008, "new text"), false, "refused: the edit stays open");
  assert.match(lastLine(note), /24 hours/, "Talk's reason");
  note._endEdit();
  assert.equal(note._editing, null);
});

test("the reasons for a refused edit", () => {
  assert.match(editRefusal({ status: 403 }), /only your own/);
  assert.equal(editRefusal({ status: 400, message: "HTTP 400 x" }), "HTTP 400 x");
});
