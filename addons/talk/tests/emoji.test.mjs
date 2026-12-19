// Emoji: the emoji data and its search, and custom emoji in a shared folder of the user's Nextcloud.
import { test } from "node:test";
import assert from "node:assert/strict";
import { office } from "./lib/office.mjs";
import { fakeTalk } from "./lib/talk.mjs";
import { loadEmoji, searchEmoji } from "../modules/talkEmoji.sys.mjs";
import { emojiNameProblem, parseEmojiList, splitCustomEmoji } from "../modules/talkCustomEmoji.sys.mjs";

const FOLDER = "/remote.php/dav/files/me/Team/Emoji";
const CUSTOM_PREF = "extensions.nctalk.customEmoji";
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
  Services.prefs.setBoolPref(CUSTOM_PREF, true);
  const o = await office({ options: { emojiFolder: folder } });
  return o;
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

test("custom emoji: no folder, or the preference off: none, and no request", async () => {
  Services.prefs.setBoolPref(CUSTOM_PREF, true);
  const { acc, talk } = await office({ options: { emojiFolder: "" } });
  assert.ok(!acc.hasCustomEmoji());
  assert.equal((await acc.customEmoji()).size, 0);
  assert.equal(talk.requests.filter(r => r.path.startsWith("/remote.php/dav/")).length, 0);
  Services.prefs.setBoolPref(CUSTOM_PREF, false);
  const soon = await office({ options: { emojiFolder: "/Team/Emoji/" } });
  assert.ok(!soon.acc.hasCustomEmoji(), "coming soon: the preference is off by default");
});

test("custom emoji: add the record first, then the image; never an existing name; delete only your own", async () => {
  const { acc, talk } = await emojiOffice();
  emojiFiles(talk);
  assert.equal((await acc.customEmoji(true)).size, 2);
  const from = talk.requests.length;
  await acc.addCustomEmoji("dance", "png", new Uint8Array([1, 2, 3]));
  const puts = talk.requests
    .slice(from)
    .filter(r => r.method === "PUT")
    .map(r => r.path.slice(FOLDER.length));
  assert.deepEqual(puts, ["/dance.json", "/dance.png"]);
  const record = JSON.parse(new TextDecoder().decode(talk.files.get(`${FOLDER}/dance.json`).bytes));
  assert.equal(record.addedBy, "me", "the record names you");
  await assert.rejects(acc.addCustomEmoji("kfparrot", "gif", new Uint8Array([1])), /exists/);
  await assert.rejects(acc.addCustomEmoji("big", "png", new Uint8Array(300 * 1024)), /256/);
  assert.ok(await acc.isMyCustomEmoji("dance"));
  assert.ok(!(await acc.isMyCustomEmoji("kfblob")));
  await assert.rejects(acc.deleteCustomEmoji("kfblob"), "another person's emoji");
  assert.ok(talk.files.has(`${FOLDER}/kfblob.png`));
});

test("a missing custom emoji folder is remembered: one request, not one for each message", async () => {
  const { acc, talk } = await emojiOffice("/Team/Missing/");
  const finds = () => talk.requests.filter(r => r.method === "PROPFIND").length;
  const answers = [];
  for (let i = 0; i < 3; i++) {
    answers.push(
      await acc.customEmoji().then(
        () => "list",
        e => e.status,
      ),
    );
  }
  assert.equal(finds(), 1, "the start asked one time");
  assert.deepEqual(answers, [404, 404, 404]);
  assert.ok(acc.customEmojiMissing());
});
