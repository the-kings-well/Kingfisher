// Emoji: the emoji data and its search, and custom emoji in a shared folder of the user's Nextcloud.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FIN, office } from "./lib/office.mjs";
import { settle } from "./lib/clock.mjs";
import { fakeTalk, isReaction } from "./lib/talk.mjs";
import { loadEmoji, searchEmoji } from "../core/talkEmojiData.mjs";
import {
  emojiNameProblem,
  fromReaction,
  parseEmojiList,
  splitCustomEmoji,
  toReaction,
} from "../core/talkCustomEmoji.mjs";

const FOLDER = "/remote.php/dav/files/me/Team/Emoji";
const bytes = text => new TextEncoder().encode(text);

test("the emoji data: shortcodes and a search", async () => {
  fakeTalk(); // it serves the files of the add-on
  const data = await loadEmoji();
  assert.ok(data.list.length > 1500);
  assert.equal(data.shortcodes.get("tada"), "🎉");
  assert.ok(searchEmoji(data, "party").some(e => e.emoji === "🎉"));
  assert.equal(searchEmoji(data, "thumbs")[0]?.emoji, "👍");
});

test("custom emoji names: the rules, no standard shortcode, no name that exists", () => {
  const short = new Map([["smile", "😄"]]);
  assert.notEqual(emojiNameProblem("Party!", short, new Map()), "");
  assert.notEqual(emojiNameProblem("a", short), "");
  assert.match(emojiNameProblem("smile", short), /standard/);
  assert.match(emojiNameProblem("parrot", short, new Map([["parrot", {}]])), /exists/);
  assert.equal(emojiNameProblem("party_parrot", short, new Map()), "");
});

test("the custom emoji list: images only, sorted, with the etag; known names in a text", () => {
  const xml =
    '<d:multistatus xmlns:d="DAV:">' +
    `<d:response><d:href>${FOLDER}/</d:href></d:response>` +
    `<d:response><d:href>${FOLDER}/parrot.gif</d:href><d:propstat><d:prop><d:getetag>&quot;e1&quot;</d:getetag></d:prop></d:propstat></d:response>` +
    `<d:response><d:href>${FOLDER}/parrot.json</d:href></d:response>` +
    `<d:response><d:href>${FOLDER}/Read%20me.txt</d:href></d:response>` +
    `<d:response><d:href>${FOLDER}/blob.png</d:href></d:response>` +
    "</d:multistatus>";
  const list = parseEmojiList(xml);
  assert.deepEqual([...list.keys()], ["blob", "parrot"]);
  assert.equal(list.get("parrot").etag, "e1");
  assert.deepEqual(splitCustomEmoji("hi :parrot: and :unknown: :blob:", list), [
    { text: "hi " },
    { emoji: "parrot" },
    { text: " and :unknown: " },
    { emoji: "blob" },
  ]);
});

async function emojiOffice(folder = "/Team/Emoji/") {
  return office({ options: { customEmoji: true, emojiFolder: folder } });
}

function emojiFiles(talk) {
  talk.folders.set(FOLDER, {});
  talk.files.set(`${FOLDER}/kfparrot.gif`, { bytes: bytes("g"), type: "image/gif", etag: "e1" });
  talk.files.set(`${FOLDER}/kfblob.png`, { bytes: bytes("p"), type: "image/png" });
  talk.files.set(`${FOLDER}/kfblob.json`, {
    bytes: bytes(JSON.stringify({ addedBy: "bob" })),
    type: "application/json",
  });
  talk.files.set(`${FOLDER}/Read%20me.txt`, { bytes: bytes("x"), type: "text/plain" });
}

test("custom emoji: no folder, or the setting off: none, and no request", async () => {
  const { session, talk } = await office({ options: { customEmoji: true, emojiFolder: "" } });
  assert.ok(!session.emoji.available());
  assert.equal((await session.emoji.list()).size, 0);
  assert.equal(talk.requests.filter(r => r.path.startsWith("/remote.php/dav/")).length, 0);
  const off = await office({ options: { emojiFolder: "/Team/Emoji/" } });
  assert.ok(!off.session.emoji.available(), "the setting is off by default");
});

test("custom emoji: add the record first, then the image; never an existing name; delete only your own", async () => {
  const { session, talk } = await emojiOffice();
  emojiFiles(talk);
  assert.equal((await session.emoji.list(true)).size, 2);
  const from = talk.requests.length;
  await session.emoji.add("dance", "png", new Uint8Array([1, 2, 3]));
  const puts = talk.requests
    .slice(from)
    .filter(r => r.method === "PUT")
    .map(r => r.path.slice(FOLDER.length));
  assert.deepEqual(puts, ["/dance.json", "/dance.png"]);
  const record = JSON.parse(new TextDecoder().decode(talk.files.get(`${FOLDER}/dance.json`).bytes));
  assert.equal(record.addedBy, "me", "the record names you");
  await assert.rejects(session.emoji.add("kfparrot", "gif", new Uint8Array([1])), /exists/);
  await assert.rejects(session.emoji.add("big", "png", new Uint8Array(300 * 1024)), /256/);
  assert.ok(await session.emoji.isMine("dance"));
  assert.ok(!(await session.emoji.isMine("kfblob")));
  await assert.rejects(session.emoji.remove("kfblob"), "another person's emoji");
  assert.ok(talk.files.has(`${FOLDER}/kfblob.png`));
});

test("a missing custom emoji folder is remembered: one request, not one for each message", async () => {
  const { session, talk } = await emojiOffice("/Team/Missing/");
  const finds = () => talk.requests.filter(r => r.method === "PROPFIND").length;
  const answers = [];
  for (let i = 0; i < 3; i++) {
    answers.push(
      await session.emoji.list().then(
        () => "list",
        e => e.status,
      ),
    );
  }
  assert.equal(finds(), 1, "the start asked one time");
  assert.deepEqual(answers, [404, 404, 404]);
  assert.ok(session.emoji.missing());
});

test("custom emoji: the settings apply at once, without a new connection", async () => {
  const { session, talk, values } = await office({ options: { emojiFolder: "/Team/Emoji/" } });
  emojiFiles(talk);
  let events = 0;
  session.on("emoji", () => events++);
  values.customEmoji = true;
  await session.settingsChanged(["customEmoji"]);
  assert.deepEqual([...session.emoji.now().keys()], ["kfblob", "kfparrot"]);
  values.emojiFolder = "/Team/Missing/";
  assert.equal(session.emoji.now().size, 0, "no emoji of the other folder");
  values.customEmoji = false;
  await session.settingsChanged(["customEmoji"]);
  assert.equal(session.emoji.now().size, 0);
  assert.equal(events, 2);
});

test("a custom emoji as a reaction: one emoji for Nextcloud, with the name in it", () => {
  for (const name of ["ok", "party_parrot-2", "x".repeat(30)]) {
    const reaction = toReaction(`:${name}:`);
    assert.ok(isReaction(reaction), name);
    assert.ok(reaction.startsWith("🦩"), "other Talk apps show the flamingo");
    assert.equal(fromReaction(reaction), `:${name}:`);
  }
  assert.ok(!isReaction(":parrot:"), "the text is refused");
  for (const emoji of ["👍", "🦩", "❤️", "🏴󠁧󠁢󠁳󠁣󠁴󠁿"]) {
    assert.equal(toReaction(emoji), emoji);
    assert.equal(fromReaction(emoji), emoji);
  }
  assert.throws(() => toReaction(`:${"x".repeat(31)}:`), /30/);
  assert.match(emojiNameProblem("x".repeat(31), new Map()), /30/);
});

test("a custom emoji as a reaction: add it, see who reacted, remove it", async () => {
  const { session, talk, open } = await emojiOffice();
  const conv = await open(FIN);
  const { id } = conv.entries.findLast(e => e.kind === "msg" && e.id);
  await conv.react(id, ":kfparrot:", false);
  await settle();
  assert.equal(talk.sent("/reaction/").at(-1).body.reaction, toReaction(":kfparrot:"));
  assert.equal(conv.message(id).reactions[":kfparrot:"], 1);
  assert.deepEqual(conv.message(id).reactionsSelf, [":kfparrot:"]);
  assert.equal((await session.sync.reactors(conv.token, id, ":kfparrot:")).length, 1);
  await conv.react(id, ":kfparrot:", true);
  await settle();
  assert.equal(conv.message(id).reactions[":kfparrot:"], undefined);
});
