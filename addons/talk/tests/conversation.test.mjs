// The conversations of the Talk page: the history when you open one, the start mark, new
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
  assert.match(conv.entries.at(-1).text, /^Not sent: the setting "Where you can send messages" is "Only Note to self"/);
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
const retryOf = (conv, line) => conv.actionsFor(line).find(a => a.kind === "retry")?.run;
const file = (name, size = 5) => ({ name, size, blob: new Blob([new Uint8Array(size)]) });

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
  const { session } = await connected({ quickReactions: "" });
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
  const more = await connected({ quickReactions: "" });
  assert.ok(kinds(await opened(more.session, NOTE), 1007).includes("edit"), "a note to self of any age");
  ownOffice(["note-to-self"]);
  const none = await connected({ quickReactions: "" });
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

/** Hold the uploads of the fake server: release(name) lets the upload of a file go on. */
function holdUploads(talk) {
  const waiting = new Map();
  talk.route("PUT", new RegExp(`^${DAV_ME}/Chat%20attachments/`), async req => {
    await new Promise(resolve => waiting.set(req.path.split("/").pop(), resolve));
    return undefined; // the normal answer
  });
  return { waiting, release: name => waiting.get(name)() };
}
const fileMessage = (share, id) => ({
  ...mine,
  referenceId: share.body.referenceId,
  messageParameters: {
    file: { type: "file", id: String(id), name: "x", path: share.body.path.slice(1), mimetype: "image/png", size: 5 },
  },
});

test("files show at once, upload at the same time, and are shared in their order; a text can go out meanwhile", async () => {
  const talk = ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  const uploads = holdUploads(talk);
  let accepted = 0;
  const names = ["1.png", "2.png", "3.txt", "4.png"];
  const sent = dm.sendFiles(
    names.map(n => file(n)),
    "Look",
    { confirm: always, accepted: () => accepted++ },
  );
  await settle(5);
  assert.equal(accepted, 1, "the card is free");
  const shown = dm.entries.filter(e => e.pending);
  assert.deepEqual(
    shown.map(e => [e.text, e.images[0]?.name || e.params.file.name, dm.tickOf(e)]),
    [
      ["Look", "1.png", "sending"],
      ["", "2.png", "sending"],
      ["", "3.txt (1 kB)", "sending"],
      ["", "4.png", "sending"],
    ],
  );
  assert.match(await session.images.messageImage(shown[0].images[0]), /^blob:/, "from this computer");
  assert.deepEqual([...uploads.waiting.keys()], names.slice(0, 3), "three uploads at the same time");
  await dm.send("a text", { confirm: always });
  assert.ok(
    dm.entries.some(e => e.id && e.text === "a text"),
    "the text does not wait for the files",
  );
  uploads.release("2.png");
  await settle(5);
  assert.equal(talk.sent(SHARES).length, 0, "the second file waits for the first");
  ["1.png", "3.txt", "4.png"].forEach(uploads.release);
  assert.equal(await sent, true);
  assert.deepEqual(
    talk.sent(SHARES).map(r => r.body.path.split("/").pop()),
    names,
  );
});

test("the server's copy takes the place of a message on its way, when the order stays right", async () => {
  const talk = ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  const events = [];
  for (const type of ["add", "remove", "replace"]) {
    dm.on(type, (a, b) => events.push([type, type === "replace" ? b.rid : (a.rid ?? a)]));
  }
  await dm.sendFiles([file("a.png"), file("b.png")], "", { confirm: always });
  const [first, second] = talk.sent(SHARES);
  const [one, two] = events.splice(0).map(e => e[1]);
  const a = talk.say(DM, "{file}", fileMessage(first, 71));
  await clock.advance(100);
  assert.deepEqual(events.splice(0), [["replace", String(a.id)]], "no remove, no add");
  const hi = talk.say(DM, "Hi", carol);
  await clock.advance(100);
  events.length = 0;
  const b = talk.say(DM, "{file}", fileMessage(second, 72));
  await clock.advance(100);
  assert.deepEqual(
    events,
    [
      ["remove", two],
      ["add", String(b.id)],
    ],
    "a message came between: the order of Talk",
  );
  assert.deepEqual(
    dm.entries.slice(-3).map(e => e.id),
    [a.id, hi.id, b.id],
  );
  assert.ok(one !== two && !dm.pending.size);
});

test("a failed file: one line with Retry for the files that are not shared; nothing is uploaded or shared twice", async () => {
  const talk = ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  let refuse = true;
  talk.route("POST", SHARES, req => {
    return refuse && req.body.path.endsWith("b.png") ? { status: 500, text: "" } : undefined;
  });
  const files = [file("a.png"), file("b.png"), file("c.txt")];
  assert.equal(await dm.sendFiles(files, "", { confirm: always }), false);
  const line = dm.entries.at(-1);
  assert.match(line.text, /^Not sent: 1 of 3 files were sent\. .*Right-click this line to retry\.$/);
  assert.deepEqual(
    dm.entries.filter(e => e.pending).map(e => dm.tickOf(e)),
    ["sending", "failed", "failed"],
  );
  refuse = false;
  await retryOf(dm, line)();
  const paths = talk.sent(SHARES).map(r => r.body.path.split("/").pop());
  assert.deepEqual(paths, ["a.png", "b.png", "b.png", "c.txt"]);
  const puts = talk.requests.filter(r => r.method === "PUT" && r.path.startsWith(DAV_ME)).map(r => r.path);
  assert.equal(new Set(puts).size, 3);
  assert.equal(puts.length, 3, "one upload for each file");
  assert.equal(retryOf(dm, line), undefined, "no second Retry on the same line");
});

test("Retry of a file whose share arrived after a lost answer does not share it again", async () => {
  const talk = ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  let share = null;
  talk.route("POST", SHARES, req => {
    share = req;
    throw new TypeError("connection lost");
  });
  assert.equal(await dm.sendFiles([file("a.png")], "", { confirm: always }), false);
  const line = dm.entries.at(-1);
  talk.addMessage(DM, message(4000, "{file}", fileMessage(share, 73)));
  await retryOf(dm, line)();
  assert.equal(talk.sent(SHARES).length, 1);
  assert.equal(dm.pending.size, 0);
  assert.equal(dm.entries.filter(e => e.images?.length).length, 1);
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

// --- reactions, threads, pictures ---

const REACTION = "/ocs/v2.php/apps/spreed/api/v1/reaction/";

test("a reaction: the menu reacts, the message shows the new counts, and the names come from the answer", async () => {
  const talk = office();
  talk.feed[DM][2].reactions = { "👍": 1 };
  const { session } = await connected({ quickReactions: "👍 🎉" });
  const conv = await opened(session, DM);
  const actions = conv.actionsFor(conv.message(12));
  assert.deepEqual(
    actions.filter(a => a.kind === "react").map(a => a.label),
    ["React 👍", "React 🎉"],
  );
  await actions[0].run();
  assert.deepEqual(
    talk.sent(REACTION).map(r => [r.method, r.body?.reaction]),
    [["POST", "👍"]],
  );
  assert.deepEqual(conv.message(12).reactions, { "👍": 2 });
  assert.deepEqual(conv.message(12).reactionsSelf, ["👍"]);
  const names = await conv.reactorsOf(12, "👍", 2);
  assert.deepEqual(
    names.map(a => a.actorId),
    ["me", "bob"],
  );
  assert.equal(talk.got(REACTION).length, 0, "the names of the answer: no request");
  assert.equal(conv.actionsFor(conv.message(12))[0].label, "Remove my 👍");
  await conv.react(12, "👍", true);
  assert.deepEqual(talk.sent(REACTION).at(-1).method, "DELETE");
  assert.deepEqual(conv.message(12).reactions, { "👍": 1 });
  assert.deepEqual(conv.message(12).reactionsSelf, []);
});

test("a refused reaction writes a line and changes nothing", async () => {
  const talk = office();
  const { session } = await connected();
  const conv = await opened(session, DM);
  talk.route("POST", /\/reaction\//, () => ocs(404, null));
  await conv.react(12, "🎉", false);
  assert.match(conv.entries.at(-1).text, /^Reaction failed/);
  assert.deepEqual(conv.message(12).reactions, {});
});

test("Open thread: the thread conversation has the start and its replies; a send goes into the thread", async () => {
  const talk = office();
  const thread = { ...carol, isThread: true, threadId: 20 };
  talk.addMessage(DM, message(20, "Release plan", { ...thread, threadTitle: "Release", threadReplies: 1 }));
  talk.addMessage(DM, message(21, "First reply", thread));
  const { session } = await connected();
  const conv = await opened(session, DM);
  assert.ok(!kinds(conv, 12).includes("thread"), "only a thread start opens a thread");
  let shown = null;
  conv
    .actionsFor(conv.message(20), { show: c => (shown = c) })
    .find(a => a.kind === "thread")
    .run();
  assert.equal(shown.key, `${DM}/20`);
  await shown.load();
  assert.deepEqual(texts(shown), ["Release plan", "First reply"]);
  assert.equal(session.open(`${DM}/20`), shown, "the page opens it by its key");
  assert.deepEqual(session.threadsOf(DM), [shown]);
  assert.ok(!kinds(shown, 20).includes("thread"), "no Open thread in the thread itself");
  await shown.send("In the thread", { confirm: always });
  await settle(5);
  assert.equal(talk.sent(CHAT).at(-1).body.threadId, 20);
});

test("a new reply in a room that the page shows opens its thread with one unseen reply", async () => {
  const talk = office();
  talk.addMessage(DM, message(20, "Release plan", { ...carol, isThread: true, threadId: 20, threadTitle: "Release" }));
  const { session } = await connected();
  await opened(session, DM);
  assert.equal(session.conversation(`${DM}/20`), undefined, "the history opens no thread");
  talk.say(DM, "A reply", { ...carol, isThread: true, threadId: 20 });
  await clock.advance(100);
  await settle(5);
  const thread = session.conversation(`${DM}/20`);
  assert.ok(thread, "the thread opens");
  assert.equal(thread.threadTitle, "Release");
  assert.equal(thread.unseen, 1);
  assert.deepEqual(texts(thread), ["Release plan", "A reply"]);
  talk.say(DM, "Another reply", { ...carol, isThread: true, threadId: 20 });
  await clock.advance(100);
  assert.equal(thread.unseen, 2);
  thread.displayed();
  assert.equal(thread.unseen, 0, "the page showed it");
});

test("a GIF from the picker: shown at once from its local copy, shared without an upload, replaced by the server's copy", async () => {
  const talk = ownOffice();
  const { session } = await connected();
  const dm = await opened(session, DM);
  const path = "/Chat attachments/GIFs/giphy-a.gif";
  const gif = await session.files.prepareOwnImage({
    sub: "GIFs",
    name: "giphy-a.gif",
    load: async () => ({ bytes: new Uint8Array(4), type: "image/gif" }),
  });
  assert.equal(gif.path, path);
  const puts = talk.requests.filter(r => r.method === "PUT").length;
  const picked = { name: "giphy-a.gif", thumb: "blob:picker", ready: async () => gif };
  const sent = dm.sendFiles([picked], "Look", { confirm: always });
  await settle(1);
  const shown = dm.entries.find(e => e.pending);
  assert.deepEqual(
    shown?.images.map(f => [f.name, f.etag, f.url]),
    [["giphy-a.gif", "local", "blob:picker"]],
  );
  assert.equal(await session.images.messageImage(shown.images[0]), "blob:picker");
  assert.equal(shown.text, "Look");
  assert.equal(await sent, true);
  assert.equal(talk.requests.filter(r => r.method === "PUT").length, puts, "no upload after Send");
  const share = talk.sent(SHARES).at(-1);
  assert.equal(share.body.path, path);
  assert.ok(share.body.referenceId, "the share has the reference id of the local copy");
  const params = {
    file: {
      type: "file",
      id: "88",
      name: "giphy-a.gif",
      path: "Chat attachments/GIFs/giphy-a.gif",
      mimetype: "image/gif",
      size: 4,
    },
  };
  talk.say(DM, "Look", { ...mine, messageParameters: params, referenceId: share.body.referenceId });
  await clock.advance(100);
  assert.equal(dm.pending.size, 0);
  assert.deepEqual(
    dm.entries.filter(e => e.images?.length).map(e => e.images[0].id),
    ["88"],
    "one picture: the server's copy",
  );
});
