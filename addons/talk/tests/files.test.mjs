// Files: attachments into your private folder, the sticker and GIF library, pictures that you send, avatars and
// the pictures of messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FIN, NOTE, lastText, office, yes } from "./lib/office.mjs";
import { clock } from "./lib/clock.mjs";
import { ocs } from "./lib/talk.mjs";
import { AVATAR_MAX_AGE, AVATAR_RETRY_MS, mediaCache } from "../background/mediaCache.mjs";
import { emojiIcon } from "../core/talkImages.mjs";
import { folderPrivacy, safeFileName } from "../core/talkFiles.mjs";

const ME = "/remote.php/dav/files/me";
const ATTACH = `${ME}/Chat%20attachments`;
const SHARES = "/ocs/v2.php/apps/files_sharing/api/v1/shares";
const isDav = r => r.path.startsWith("/remote.php/dav/");
const file = (name, size = 3) => ({ name, size, blob: new Blob([new Uint8Array(size)]) });
const sendFiles = (conv, files, caption = "") => conv.sendFiles(files, caption, { confirm: yes });

const LIBRARY = {
  version: 1,
  items: [
    { id: "noto-1f600", kind: "sticker", file: "stickers/noto/1f600.gif", title: "grinning face", tags: ["smile"] },
    { id: "bad1", kind: "sticker", file: "../../Documents/secret.gif", title: "x" },
    { id: "bad2", kind: "gif", file: "notes.txt", title: "x" },
  ],
};

async function withLibrary(options = {}) {
  const o = await office({ options: { libraryFolder: "Talk/GIFs", ...options } });
  o.talk.files.set(`${ME}/Talk/GIFs/index.json`, {
    bytes: new TextEncoder().encode(JSON.stringify(LIBRARY)),
    type: "application/json",
  });
  return o;
}

/** Send a library item from the input card: its file is in your files already, Send shares it. */
const sendItem = (session, conv, item) =>
  sendFiles(conv, [{ name: "x.gif", ready: async () => ({ path: session.files.libraryPath(item) }) }]);

test("library: the index of the folder, without items outside it or of other types", async () => {
  const { session, talk, values } = await withLibrary();
  const items = await session.files.libraryIndex(true);
  assert.equal(talk.got(`${ME}/Talk/GIFs/index.json`).length, 1);
  assert.deepEqual(
    items.map(i => i.id),
    ["noto-1f600"],
  );
  values.libraryFolder = "../Documents";
  await assert.rejects(session.files.libraryIndex(true), "a folder with .. is refused");
  values.libraryFolder = "";
  const count = talk.requests.length;
  assert.deepEqual(await session.files.libraryIndex(true), []);
  assert.equal(talk.requests.length, count, "no folder: no request");
});

test("library: another folder in the settings applies at once", async () => {
  const { session, talk, values } = await withLibrary();
  assert.equal((await session.files.libraryIndex()).length, 1);
  values.libraryFolder = "Other";
  assert.deepEqual(await session.files.libraryIndex(), []);
  assert.equal(talk.got(`${ME}/Other/index.json`).length, 1);
});

test("library: a sticker is shared only into the selected conversation", async () => {
  const { session, talk, open } = await withLibrary({ sendMode: "note-to-self" });
  const [sticker] = await session.files.libraryIndex(true);
  const fin = await open(FIN);
  assert.equal(await sendItem(session, fin, sticker), false, "the safe mode: a group refuses it");
  assert.equal(talk.sent(SHARES).length, 0);
  assert.match(lastText(fin), /Not sent/);
  const note = await open(NOTE);
  assert.equal(await sendItem(session, note, sticker), true);
  const { body } = talk.sent(SHARES)[0];
  assert.deepEqual([body.shareType, body.shareWith, body.path], [10, NOTE, "/Talk/GIFs/stickers/noto/1f600.gif"]);
  assert.equal(JSON.parse(body.talkMetaData).threadId, undefined, "the main conversation: no thread");
  assert.equal(await sendItem(session, note, sticker), true, "again: Talk answers 403 (already shared here)");
  assert.equal(await sendItem(session, note, { ...sticker, file: "../../Documents/x.gif" }), false, "a .. path");
  assert.equal(talk.sent(SHARES).length, 2, "the .. path shares nothing");
});

test("library: 403 for a file that is shared only with another conversation is a failure", async () => {
  const { session, talk, open } = await withLibrary();
  const [sticker] = await session.files.libraryIndex(true);
  talk.shares.push({ path: "/Talk/GIFs/stickers/noto/1f600.gif", shareType: 10, shareWith: FIN });
  talk.route("POST", SHARES, () => ocs(403));
  const note = await open(NOTE);
  assert.equal(await sendItem(session, note, sticker), false);
  assert.match(lastText(note), /Not sent/);
});

test("the privacy check of a folder fails closed", () => {
  const xml = (st, perms, mount = "") =>
    `<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns"><d:response><d:propstat><d:prop><oc:share-types>${st}</oc:share-types><oc:permissions>${perms}</oc:permissions><nc:mount-type>${mount}</nc:mount-type></d:prop></d:propstat></d:response></d:multistatus>`;
  assert.ok(folderPrivacy(207, xml("", "RGDNVCK")).ok, "private");
  assert.ok(!folderPrivacy(207, xml("<oc:share-type>0</oc:share-type>", "RGDNVCK")).ok, "shared with others");
  assert.ok(!folderPrivacy(207, xml("<oc:share-type>3</oc:share-type>", "RGDNVCK")).ok, "a shared link");
  assert.ok(!folderPrivacy(207, xml("", "SRGDNVCK")).ok, "shared with you");
  assert.ok(!folderPrivacy(207, xml("", "RGDNVCKM")).ok, "mounted");
  assert.ok(!folderPrivacy(207, xml("", "RGDNVCK", "group")).ok, "a group folder");
  assert.ok(!folderPrivacy(207, "<d:multistatus/>").ok, "no permissions");
  assert.ok(!folderPrivacy(404, xml("", "RGDNVCK")).ok, "not 207");
  assert.equal(safeFileName("../../etc/passwd"), "_.._etc_passwd");
  assert.equal(safeFileName(".hidden"), "hidden");
  assert.equal(safeFileName("a\u0000b.txt"), "a_b.txt");
  assert.equal(safeFileName(""), "file");
});

test("a file with the name of an old one gets a new name; only your files root and the folder are used", async () => {
  const { talk, open } = await office({ options: { sendMode: "note-to-self" } });
  talk.files.set(`${ATTACH}/report.pdf`, { bytes: new Uint8Array(1), type: "application/pdf" });
  assert.equal(await sendFiles(await open(NOTE), [file("report.pdf")]), true);
  assert.equal(talk.sent(SHARES)[0].body.path, "/Chat attachments/report (2).pdf");
  assert.ok(
    talk.requests.filter(isDav).every(r => r.path === ME || r.path === ATTACH || r.path.startsWith(ATTACH + "/")),
  );
});

test("a file is refused without a WebDAV request: the Talk folder, and a group in the safe mode", async () => {
  const { talk, values, open } = await office({ options: { sendMode: "note-to-self" } });
  const note = await open(NOTE);
  values.attachmentFolder = "Talk/private";
  assert.equal(await sendFiles(note, [file("c.txt")]), false);
  assert.match(lastText(note), /never go into the Talk folder/);
  values.attachmentFolder = "Chat attachments";
  assert.equal(await sendFiles(await open(FIN), [file("d.txt")]), false);
  assert.equal(talk.requests.filter(isDav).length, 0);
  assert.equal(talk.sent(SHARES).length, 0);
});

test("a sticker or GIF goes out from your private folder: one upload at once, Send only shares it", async () => {
  const { session, talk, open } = await office();
  const note = await open(NOTE);
  talk.folders.set(ATTACH, {});
  talk.folders.set(`${ATTACH}/Stickers`, {});
  talk.files.set(`${ATTACH}/Stickers/noto-1f600.webp`, { bytes: new Uint8Array(1), type: "image/webp" });
  const prepared = session.files.prepareOwnImage({
    sub: "Stickers",
    name: "noto-1f600.webp",
    load: async () => ({ bytes: new Uint8Array([1]), type: "image/webp" }),
  });
  const { path } = await prepared;
  assert.equal(path, "/Chat attachments/Stickers/noto-1f600.webp");
  const dav = talk.requests.filter(isDav);
  assert.equal(dav.filter(r => r.method === "PROPFIND").length, 3, "each folder level is checked");
  assert.equal(dav.filter(r => r.method === "PUT").length, 1, "one upload (412: it exists, that is fine)");
  assert.equal(talk.sent(SHARES).length, 0, "no share before Send");
  const before = talk.requests.length;
  assert.ok(await sendFiles(note, [{ name: "noto-1f600.webp", ready: () => prepared }], "hi"));
  assert.deepEqual(
    talk.requests
      .slice(before)
      .filter(r => r.method !== "GET")
      .map(r => `${r.method} ${r.path} ${r.body?.path}`),
    [`POST ${SHARES} ${path}`],
  );
  assert.equal(session.files.localImage({ path, size: 1 })?.type, "image/webp");
  assert.equal(session.files.localImage({ path, size: 2 }), null, "other size");
  for (const bad of [
    { sub: "../x", name: "a.gif" },
    { sub: "GIFs", name: "../../a.gif" },
  ]) {
    await assert.rejects(session.files.prepareOwnImage({ ...bad, load: async () => ({}) }), JSON.stringify(bad));
  }
});

test("a picture that you upload shows from the local copy; other files are not kept", async () => {
  const { session, open } = await office();
  await sendFiles(await open(NOTE), [file("Shot.png"), file("notes.txt")]);
  assert.equal(session.files.localImage({ path: "Chat attachments/Shot.png", size: 3 })?.type, "image/png");
  assert.equal(session.files.localImage({ path: "Chat attachments/notes.txt", size: 3 }), null);
});

test("user avatars: from your server, one request for each person, never for guests, federated users, bots", async () => {
  const { session, talk } = await office();
  for (const [type, id] of [
    ["guests", "x"],
    ["federated_users", "a@other.example"],
    ["bots", "b"],
  ]) {
    await assert.rejects(session.images.userAvatar(type, id), type);
  }
  const avatars = () => talk.got("/index.php/avatar/").length;
  assert.equal(avatars(), 0);
  assert.match(await session.images.userAvatar("users", "bob"), /^blob:/);
  await session.images.userAvatar("users", "bob");
  assert.equal(avatars(), 1);
});

test("the icon of a room with an emoji: drawn here from the emoji and the colour; other SVG files are refused", () => {
  const svg = (text, fill = "#1a2B3c", more = "") =>
    `<?xml version="1.0"?><svg width="512" xmlns="http://www.w3.org/2000/svg"><rect width="100%" fill="${fill}"></rect>` +
    `<text x="50%" style="font-size:240px;font-family:'Segoe UI'">${text}</text>${more}</svg>`;
  const icon = s => emojiIcon({ bytes: new TextEncoder().encode(s) });
  const shown = s => new TextDecoder().decode(icon(s).bytes);
  for (const emoji of ["🚀", "❤️", "👩‍💻", "🇩🇪", "👍🏽"]) {
    assert.ok(shown(svg(emoji)).includes(`>${emoji}</text>`), emoji);
  }
  assert.match(shown(svg("🚀")), /fill="#1a2B3c"/);
  const evil = shown(svg("🚀", "#112233", '<script>x</script><image href="https://evil.example/x.png"/>'));
  assert.ok(!/script|image|evil/.test(evil), "nothing else of the file");
  for (const bad of [
    svg("AB"),
    svg("🚀🚀"),
    svg("🚀&lt;"),
    svg("🚀", "url(#x)"),
    "<svg/>",
    svg("🚀") + " ".repeat(5000),
  ]) {
    assert.equal(icon(bad), null, bad.slice(0, 200));
  }
});

test("the avatar cache: from the disk after a restart, until its age; no picture is kept too; no SVG", async () => {
  clock.reset(); // the session of the last test does not poll for these 30 days
  const records = new Map();
  const disk = {
    get: async key => records.get(key),
    put: (key, at, blob) => void records.set(key, { at, blob }),
  };
  let asked = 0;
  const png = async () => (asked++, { bytes: new Uint8Array(10), type: "image/png" });
  const svg = async () => (asked++, { bytes: new Uint8Array(1), type: "image/svg+xml" });
  const first = mediaCache({ disk });
  assert.match(await first.avatarURL("zed", png), /^blob:/);
  await assert.rejects(first.avatarURL("gen", svg), "no SVG");
  await assert.rejects(first.avatarURL("gen", svg));
  assert.equal(asked, 2, "no picture: the server is not asked again");
  const restarted = mediaCache({ disk });
  await restarted.avatarURL("zed", png);
  await assert.rejects(restarted.avatarURL("gen", svg));
  assert.equal(asked, 2, "after a restart: from the disk");
  await clock.advance(AVATAR_MAX_AGE + 1000);
  await restarted.avatarURL("zed", png);
  assert.equal(asked, 3, "too old: again from the server");
});

test("an avatar comes back after it left the image cache, and after a network error", async () => {
  clock.reset();
  const cache = mediaCache({ maxBytes: 25 });
  let asked = 0;
  const load = async () => (asked++, { bytes: new Uint8Array(10), type: "image/png" });
  const first = await cache.avatarURL("zed", load);
  await cache.url("a", load);
  assert.equal(await cache.avatarURL("zed", load), first, "used again: it stays");
  await cache.url("b", load); // 30 bytes: a goes
  assert.equal(await cache.avatarURL("zed", load), first);
  await cache.url("c", load);
  await cache.url("d", load);
  asked = 0;
  assert.notEqual(await cache.avatarURL("zed", load), first, "its URL is gone: a new one");
  assert.equal(asked, 1);
  let fails = 0;
  const lost = async () => {
    fails++;
    throw new Error("offline");
  };
  await assert.rejects(cache.avatarURL("bob", lost));
  await assert.rejects(cache.avatarURL("bob", lost));
  assert.equal(fails, 1, "not again at once");
  await clock.advance(AVATAR_RETRY_MS + 1);
  assert.match(await cache.avatarURL("bob", load), /^blob:/);
});

test("the image cache keeps the images that were used last", async () => {
  const cache = mediaCache({ maxBytes: 25 });
  let asked = 0;
  const load = async () => (asked++, { bytes: new Uint8Array(10), type: "image/png" });
  await cache.url("a", load);
  await cache.url("b", load);
  await cache.url("a", load);
  assert.equal(asked, 2);
  await cache.url("c", load); // 30 bytes: b goes
  await cache.url("a", load);
  assert.equal(asked, 3);
  await cache.url("b", load);
  assert.equal(asked, 4);
});

test("pictures: the preview first, a GIF as the file, and the other one when the first fails", async () => {
  const { session, talk } = await office();
  const PREVIEW = "/index.php/core/preview";
  const asked = async (f, { noPreview = false, noFile = false } = {}) => {
    talk.route("GET", PREVIEW, () => (noPreview ? ocs(404) : undefined));
    talk.route("GET", `${ME}/Talk/Screenshot.png`, () => (noFile ? ocs(404) : undefined));
    talk.files.set(`${ME}/Talk/Screenshot.png`, { bytes: new Uint8Array(1), type: f.mimetype });
    const from = talk.requests.length;
    await session.images.messageImage(f).catch(() => {});
    return talk.requests
      .slice(from)
      .map(r => (r.path === PREVIEW ? `preview:${r.query.x}` : isDav(r) ? "dav" : r.path));
  };
  const png = { id: "1", etag: "a", path: "Talk/Screenshot.png", mimetype: "image/png", size: 9e6 };
  assert.deepEqual(await asked({ ...png, etag: "b1" }), ["preview:600"], "a big screenshot: the preview");
  assert.deepEqual(await asked({ ...png, etag: "b2", size: 2e6 }, { noPreview: true }), ["preview:600", "dav"]);
  const gif = { ...png, mimetype: "image/gif", size: 2e5 };
  assert.deepEqual(await asked({ ...gif, etag: "b3" }), ["dav"], "a GIF: the file (the animation)");
  assert.deepEqual(await asked({ ...png, etag: "b5" }, { noPreview: true }), ["preview:600"], "too big for the file");
  assert.deepEqual(await asked({ ...gif, etag: "b6", size: 9e6 }), ["preview:600"], "a big GIF: the preview");
  assert.deepEqual(await asked({ ...gif, etag: "b4" }, { noFile: true }), ["dav", "preview:600"], "not your file");
});
