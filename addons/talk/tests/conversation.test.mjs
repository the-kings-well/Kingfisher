// The conversations of the Talk page (Space version): the history when you open one, the start mark, new
// messages, your messages on their way with their ticks, a failed send and its retry, the read marker, the send
// checks, the menu of a message, the edit and the delete of your messages, and files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { clock, settle } from "./lib/clock.mjs";
import { newSession } from "./lib/session.mjs";
import { fakeTalk, message, ocs, room } from "./lib/talk.mjs";
import { editRefusal } from "../core/talkConversation.mjs";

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

test("fast sends go to Talk one after the other, so that Talk keeps their order", async () => {
  const talk = office();
  const { session } = await connected();
  const conv = await opened(session, DM);
  let release;
  const held = new Promise(r => (release = r));
  talk.route("POST", `${CHAT}${DM}`, req => (req.body.message === "Fast 1" ? held : undefined));
  const sends = ["Fast 1", "Fast 2", "Fast 3"].map(t => conv.send(t, { confirm: always }));
  await settle(10);
  const posts = () => talk.sent(`${CHAT}${DM}`).map(r => r.body.message);
  assert.deepEqual(posts(), ["Fast 1"], "the next post waits for the answer");
  release(undefined);
  await Promise.all(sends);
  await settle(5);
  assert.deepEqual(posts(), ["Fast 1", "Fast 2", "Fast 3"]);
  assert.deepEqual(texts(conv).slice(-3), ["Fast 1", "Fast 2", "Fast 3"]);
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

// --- the menu of a message, edit, delete, files ---

const DAV_ME = "/remote.php/dav/files/me";
const SHARES = "/ocs/v2.php/apps/files_sharing/api/v1/shares";
const now = () => Math.floor(Date.now() / 1000);
const own = (id, text, extra = {}) => message(id, text, { ...mine, ...extra });
const kinds = (conv, id) => conv.actionsFor(conv.message(id)).map(a => a.kind);
const bobMention = { "mention-user1": { type: "user", id: "bob", name: "Bob" } };
const pdf = { file: { type: "file", id: "77", name: "a.pdf", path: "a.pdf", mimetype: "application/pdf", size: 9 } };
const file = (name, size = 5) => ({ name, size, read: async () => new Uint8Array(size) });

function ownOffice(features) {
  clock.reset();
  const feed = {
    [DM]: [
      own(1001, "two minutes old", { timestamp: now() - 120 }),
      own(1002, "hi {mention-user1}", { messageParameters: bobMention }),
      own(1003, "25 hours old", { timestamp: now() - 25 * 3600 }),
      own(1004, "{file}", { messageParameters: pdf }),
      own(1005, "see this", { messageParameters: pdf }),
      message(1006, "from Bob"),
    ],
    [NOTE]: [own(1007, "an old note", { timestamp: now() - 30 * 24 * 3600 })],
  };
  return fakeTalk({
    rooms: [room(DM, 1, "Carol"), room(TEAM, 2, "Team"), room(NOTE, 6, "Note to self")],
    feed,
    ...(features ? { features } : {}),
  });
}

test("the menu of a message: Reply for each message, Edit and Delete for your own, Edit only by Talk's rules", async () => {
  ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  assert.deepEqual(kinds(dm, 1001), ["reply", "edit", "delete", "copy"]);
  assert.deepEqual(kinds(dm, 1002), ["reply", "edit", "delete", "copy"], "with a mention");
  assert.deepEqual(kinds(dm, 1003), ["reply", "delete", "copy"], "no edit after 24 hours");
  assert.ok(!kinds(dm, 1004).includes("edit"), "no edit of a file without text");
  assert.ok(kinds(dm, 1005).includes("edit"), "the caption of a file");
  assert.deepEqual(kinds(dm, 1006), ["reply", "copy"], "a message of another person");
  const note = await opened(session, NOTE);
  assert.ok(!kinds(note, 1007).includes("edit"), "an old note to self only with Talk's feature");
  ownOffice(["note-to-self", "edit-messages", "edit-messages-note-to-self"]);
  const more = await connected();
  assert.ok(kinds(await opened(more.session, NOTE), 1007).includes("edit"), "a note to self of any age");
  ownOffice(["note-to-self"]);
  const none = await connected();
  assert.ok(!kinds(await opened(none.session, DM), 1001).includes("edit"), "not without Talk's feature");
});

test("an edit: the text with @Name in the box, Talk's mention form on save; a refusal keeps the edit open", async () => {
  const talk = ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  const events = [];
  dm.on("edit", () => events.push(dm.editing?.id ?? null));
  dm.setReply(1006);
  dm.actionsFor(dm.message(1002))
    .find(a => a.kind === "edit")
    .run();
  assert.deepEqual(dm.editing, { id: 1002, text: "hi @Bob", mentions: [{ label: "Bob", mentionId: "bob" }] });
  assert.equal(dm.replyTo, null, "an edit ends the reply");
  const puts = () => talk.sent(`${CHAT}${DM}/1002`);
  assert.ok(await dm.saveEdit("hi @Bob", dm.editing.mentions, { confirm: always }), "no change");
  assert.equal(puts().length, 0, "no change: no request");
  assert.equal(dm.editing, null);
  dm.startEdit(1002);
  assert.ok(await dm.saveEdit("hi @Bob, see you\ntomorrow", dm.editing.mentions, { confirm: always }));
  assert.equal(puts().at(-1).body.message, 'hi @"bob", see you\ntomorrow');
  assert.ok(dm.message(1002).edited && dm.editing === null, "the message shows the edit, the edit ends");
  dm.startEdit(1001);
  talk.route("PUT", `${CHAT}${DM}/1001`, () => ocs(400, { error: "age" }));
  assert.equal(await dm.saveEdit("new text", [], { confirm: always }), false);
  assert.match(dm.entries.at(-1).text, /^Not edited: Talk allows edits only for 24 hours/);
  assert.equal(dm.editing?.id, 1001, "the edit stays open");
  dm.endEdit();
  assert.deepEqual(events, [1002, null, 1002, null, 1001, null]);
  assert.match(editRefusal({ status: 403 }), /only your own/);
  assert.equal(editRefusal({ status: 400, message: "HTTP 400 x" }), "HTTP 400 x");
});

test("an edit with a secret asks first; Cancel saves nothing", async () => {
  const talk = ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  dm.startEdit(1001);
  let title = "";
  const no = t => ((title = t), Promise.resolve(false));
  assert.equal(await dm.saveEdit("password: hunter2-hunter2", [], { confirm: no }), false);
  assert.equal(title, "Save this edit?");
  assert.equal(talk.sent(`${CHAT}${DM}/1001`).length, 0);
});

test("delete asks first: Cancel deletes nothing, Delete deletes the message for everyone", async () => {
  const talk = ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  const remove = dm
    .actionsFor(dm.message(1001), { confirm: () => Promise.resolve(false) })
    .find(a => a.kind === "delete");
  await remove.run();
  assert.equal(talk.sent(`${CHAT}${DM}/1001`).length, 0);
  let asked = null;
  await dm.deleteMessage(1001, { confirm: (t, b) => ((asked = { t, b }), Promise.resolve(true)) });
  assert.equal(asked.t, "Delete this message for everyone?");
  assert.match(asked.b, /This cannot be undone\./);
  assert.equal(talk.sent(`${CHAT}${DM}/1001`).at(-1).method, "DELETE");
  assert.ok(dm.message(1001).deleted, "the message shows as deleted");
  assert.deepEqual(kinds(dm, 1001), [], "no actions for a deleted message");
});

test("files: upload into your private folder, then one share for each; the caption, mentions and reply go with the first", async () => {
  const talk = ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  dm.setReply(1006);
  dm.pickedMentions = [{ label: "Bob", mentionId: "bob" }];
  assert.equal(await dm.sendFiles([file("a.txt"), file("b.txt")], "for @Bob :tada:", { confirm: always }), true);
  const puts = talk.requests.filter(r => r.method === "PUT" && r.path.startsWith(DAV_ME));
  assert.deepEqual(
    puts.map(r => r.path),
    [`${DAV_ME}/Chat%20attachments/a.txt`, `${DAV_ME}/Chat%20attachments/b.txt`],
  );
  const shares = talk
    .sent(SHARES)
    .map(r => ({ path: r.body.path, to: r.body.shareWith, meta: JSON.parse(r.body.talkMetaData) }));
  assert.deepEqual(shares, [
    { path: "/Chat attachments/a.txt", to: DM, meta: { caption: 'for @"bob" :tada:', replyTo: 1006 } },
    { path: "/Chat attachments/b.txt", to: DM, meta: {} },
  ]);
  assert.equal(dm.replyTo, null, "the reply ends");
  assert.deepEqual(dm.pickedMentions, []);
});

test("files are refused: too large, a shared folder, a cancelled question in a public room", async () => {
  const talk = ownOffice();
  talk.rooms.set("Publ1cRm", { ...room("Publ1cRm", 3, "Open house"), _rev: 1 });
  const { session } = await connected();
  const dm = await opened(session, DM);
  assert.equal(await dm.sendFiles([file("big.bin", 101 * 1024 * 1024)], "", { confirm: always }), false);
  assert.equal(dm.entries.at(-1).text, "Not sent: a file is larger than 100 MB.");
  talk.folders.set(`${DAV_ME}/Chat%20attachments`, { shareTypes: [0] });
  assert.equal(await dm.sendFiles([file("c.txt")], "", { confirm: always }), false);
  assert.match(dm.entries.at(-1).text, /^Not sent: the folder «Chat attachments» is not private/);
  const open = await opened(session, "Publ1cRm");
  let body = "";
  const no = (t, b) => ((body = b), Promise.resolve(false));
  assert.equal(await open.sendFiles([file("d.txt", 2048)], "", { confirm: no }), false);
  assert.match(body, /Files: «d\.txt» \(2 kB\)/);
  assert.match(body, /This conversation is public/);
  assert.ok(!talk.requests.some(r => r.method === "PUT"), "nothing uploaded");
  assert.equal(talk.sent(SHARES).length, 0);
});
