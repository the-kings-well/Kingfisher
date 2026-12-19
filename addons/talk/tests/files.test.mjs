// Files: attachments into your private folder, the sticker and GIF library, pictures that you send, avatars and
// the pictures of messages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FIN, NOTE, TEAM, office } from "./lib/office.mjs";
import { send } from "./lib/account.mjs";
import { message, ocs } from "./lib/talk.mjs";
import { folderPrivacy, safeFileName } from "../modules/talkAccount.sys.mjs";
import { avatarURL, clearMedia, mediaDir } from "../modules/talkMedia.sys.mjs";

const ME = "/remote.php/dav/files/me";
const ATTACH = `${ME}/Chat%20attachments`;
const SHARES = "/ocs/v2.php/apps/files_sharing/api/v1/shares";
const isDav = r => r.path.startsWith("/remote.php/dav/");
const file = (name, size = 3) => ({ name, size, read: async () => new Uint8Array(size) });
const lastText = conv => conv.log.filter(e => e.op === "new").at(-1)?.text || "";

const LIBRARY = {
  version: 1,
  items: [
    { id: "noto-1f600", kind: "sticker", file: "stickers/noto/1f600.gif", title: "grinning face", tags: ["smile"] },
    { id: "bad1", kind: "sticker", file: "../../Documents/secret.gif", title: "x" },
    { id: "bad2", kind: "gif", file: "notes.txt", title: "x" },
  ],
};

async function withLibrary(options = {}) {
  const o = await office({ options: { gifFolder: "Talk/GIFs", ...options } });
  o.talk.files.set(`${ME}/Talk/GIFs/index.json`, {
    bytes: new TextEncoder().encode(JSON.stringify(LIBRARY)),
    type: "application/json",
  });
  return o;
}

/** Send a library item from the input card: its file is in your files already, Send shares it. */
const sendItem = (acc, conv, item) =>
  acc.sendFiles(conv, [{ name: "x.gif", ready: async () => ({ path: acc.files.libraryPath(item) }) }]);

test("library: the index of the folder, without items outside it or of other types", async () => {
  const { acc, talk } = await withLibrary();
  const items = await acc.files.libraryIndex(true);
  assert.equal(talk.got(`${ME}/Talk/GIFs/index.json`).length, 1);
  assert.deepEqual(
    items.map(i => i.id),
    ["noto-1f600"],
  );
  assert.ok(acc.hasLibrary());
  acc.imAccount.options.gifFolder = "../Documents";
  await assert.rejects(acc.files.libraryIndex(true), "a folder with .. is refused");
  acc.imAccount.options.gifFolder = "";
  const count = talk.requests.length;
  assert.deepEqual(await acc.files.libraryIndex(true), []);
  assert.ok(!acc.hasLibrary(), "no folder: no library");
  assert.equal(talk.requests.length, count, "no folder: no request");
});

test("library: a sticker is shared only into the selected conversation", async () => {
  const { acc, talk, conv } = await withLibrary({ sendMode: "note-to-self" });
  const [sticker] = await acc.files.libraryIndex(true);
  assert.equal(await sendItem(acc, conv(FIN), sticker), false, "test mode: a group refuses it");
  assert.equal(talk.sent(SHARES).length, 0);
  assert.match(lastText(conv(FIN)), /Not sent/);
  assert.equal(await sendItem(acc, conv(NOTE), sticker), true);
  const shares = talk.sent(SHARES);
  assert.equal(shares.length, 1);
  assert.equal(shares[0].body.shareType, 10);
  assert.equal(shares[0].body.shareWith, NOTE);
  assert.equal(shares[0].body.path, "/Talk/GIFs/stickers/noto/1f600.gif", "a path in the library");
  assert.equal(JSON.parse(shares[0].body.talkMetaData).threadId, undefined, "the main conversation: no thread");
  assert.equal(await sendItem(acc, conv(NOTE), sticker), true, "again: Talk answers 403 (already shared here)");
  assert.equal(await sendItem(acc, conv(NOTE), { ...sticker, file: "../../Documents/x.gif" }), false, "a .. path");
  assert.equal(talk.sent(SHARES).length, 2, "the .. path shares nothing");
});

test("library: 403 for a file that is shared only with another conversation is a failure", async () => {
  const { acc, talk, conv } = await withLibrary();
  const [sticker] = await acc.files.libraryIndex(true);
  talk.shares.push({ path: "/Talk/GIFs/stickers/noto/1f600.gif", shareType: 10, shareWith: FIN });
  talk.route("POST", SHARES, () => ocs(403));
  assert.equal(await sendItem(acc, conv(NOTE), sticker), false);
  assert.match(lastText(conv(NOTE)), /Not sent/);
  const closed = conv(TEAM);
  closed.close();
  assert.equal(await sendItem(acc, closed, sticker), false, "a closed conversation");
  assert.match(lastText(closed), /Not sent/);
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

test("a file goes into your private folder with a new name, then a share into this conversation", async () => {
  const { acc, talk, conv } = await office({ options: { sendMode: "note-to-self" } });
  talk.files.set(`${ATTACH}/report.pdf`, { bytes: new Uint8Array(1), type: "application/pdf" });
  assert.equal(await acc.sendFiles(conv(NOTE), [file("report.pdf")], "here it is"), true);
  assert.ok(
    talk.sent(`${ATTACH}/report%20(2).pdf`).some(r => r.method === "PUT"),
    "the old file stays",
  );
  const share = talk.sent(SHARES)[0]?.body;
  assert.equal(share.path, "/Chat attachments/report (2).pdf");
  assert.equal(share.shareType, 10);
  assert.equal(share.shareWith, NOTE);
  assert.equal(JSON.parse(share.talkMetaData).caption, "here it is");
  assert.ok(
    talk.requests.filter(isDav).every(r => r.path === ME || r.path === ATTACH || r.path.startsWith(ATTACH + "/")),
    "only your files root, the folder and its files",
  );
});

test("a file is refused: a shared folder, the Talk folder, test mode, too large", async () => {
  const { acc, talk, conv } = await office({ options: { sendMode: "note-to-self" } });
  talk.folders.set(ATTACH, { shareTypes: [0] });
  assert.equal(await acc.sendFiles(conv(NOTE), [file("b.txt")], ""), false);
  assert.match(lastText(conv(NOTE)), /not private/);
  assert.ok(!talk.requests.some(r => r.method === "PUT"), "a shared folder: nothing uploaded");
  talk.folders.set(ATTACH, {});
  acc.imAccount.options.attachmentFolder = "Talk/private";
  const dav = talk.requests.filter(isDav).length;
  assert.equal(await acc.sendFiles(conv(NOTE), [file("c.txt")], ""), false, "the Talk folder");
  acc.imAccount.options.attachmentFolder = "Chat attachments";
  assert.equal(await acc.sendFiles(conv(FIN), [file("d.txt")], ""), false, "test mode: a group");
  assert.equal(await acc.sendFiles(conv(NOTE), [file("e.bin", 101 * 1024 * 1024)], ""), false, "too large");
  assert.equal(talk.requests.filter(isDav).length, dav, "no WebDAV request");
  assert.equal(talk.sent(SHARES).length, 0);
});

test("a file as a reply: the reply in the share, and the reply ends", async () => {
  const { acc, talk, conv } = await office({ feed: { [NOTE]: [message(990, "answer me")] } });
  const note = conv(NOTE);
  note.setReply(990);
  await acc.sendFiles(note, [file("f.txt")], "");
  assert.equal(JSON.parse(talk.sent(SHARES)[0].body.talkMetaData).replyTo, 990);
  await send(note, "next");
  assert.equal(talk.sent(`/chat/${NOTE}`).find(r => r.body?.message === "next")?.body.replyTo, undefined);
});

test("a sticker or GIF goes out from your private folder: one upload at once, Send only shares it", async () => {
  const { acc, talk, conv } = await office();
  talk.folders.set(ATTACH, {});
  talk.folders.set(`${ATTACH}/Stickers`, {});
  talk.files.set(`${ATTACH}/Stickers/noto-1f600.webp`, { bytes: new Uint8Array(1), type: "image/webp" });
  const prepared = acc.files.prepareOwnImage({
    sub: "Stickers",
    name: "noto-1f600.webp",
    load: async () => ({ bytes: new Uint8Array([1]), type: "image/webp" }),
  });
  const ready = await prepared;
  assert.equal(ready.path, "/Chat attachments/Stickers/noto-1f600.webp");
  const dav = talk.requests.filter(isDav);
  assert.equal(dav.filter(r => r.method === "PROPFIND").length, 3, "each folder level is checked");
  assert.equal(dav.filter(r => r.method === "PUT").length, 1, "one upload (412: it exists, that is fine)");
  assert.equal(talk.sent(SHARES).length, 0, "no share before Send");
  const before = talk.requests.length;
  assert.ok(await acc.sendFiles(conv(NOTE), [{ name: "noto-1f600.webp", ready: () => prepared }], "hi"));
  const after = talk.requests.slice(before).filter(r => r.method !== "GET");
  assert.deepEqual(
    after.map(r => `${r.method} ${r.path} ${r.body?.path}`),
    [`POST ${SHARES} /Chat attachments/Stickers/noto-1f600.webp`],
  );
  assert.equal(
    acc.files.localImage({ path: "Chat attachments/Stickers/noto-1f600.webp", size: 1 })?.type,
    "image/webp",
  );
  assert.equal(
    acc.files.localImage({ path: "Chat attachments/Stickers/noto-1f600.webp", size: 2 }),
    null,
    "other size",
  );
  for (const bad of [
    { sub: "../x", name: "a.gif" },
    { sub: "GIFs", name: "../../a.gif" },
  ]) {
    await assert.rejects(acc.files.prepareOwnImage({ ...bad, load: async () => ({}) }), JSON.stringify(bad));
  }
});

test("a picture that you upload shows from the local copy; other files are not kept", async () => {
  const { acc, conv } = await office();
  const png = { name: "Shot.png", size: 3, read: async () => new Uint8Array([1, 2, 3]) };
  await acc.sendFiles(conv(NOTE), [png, file("notes.txt")], "");
  assert.equal(acc.files.localImage({ path: "Chat attachments/Shot.png", size: 3 })?.type, "image/png");
  assert.equal(acc.files.localImage({ path: "Chat attachments/notes.txt", size: 3 }), null);
});

test("user avatars: from your server, one request for each person, never for guests, federated users, bots", async () => {
  const { acc, talk } = await office();
  for (const [type, id] of [
    ["guests", "x"],
    ["federated_users", "a@other.example"],
    ["bots", "b"],
  ]) {
    await assert.rejects(acc.images.userAvatar(type, id), type);
  }
  const avatars = () => talk.got("/index.php/avatar/").length;
  assert.equal(avatars(), 0);
  const url = await acc.images.userAvatar("users", "bob");
  assert.match(url, /^chrome:\/\/nctalkmedia\/content\/avatars\/[0-9a-f]+\.png$/);
  await acc.images.userAvatar("users", "bob");
  assert.equal(avatars(), 1, "one request for each person");
});

test("the header shows the room picture; the note to self has none", async () => {
  const { conv } = await office();
  assert.match(conv(FIN).convIconFilename, /^chrome:\/\/nctalkmedia\//);
  assert.equal(conv(NOTE).convIconFilename, "");
});

test("at start, chat pictures go and avatars stay", async () => {
  const u1 = await avatarURL("uavatar:test:zed", async () => ({ bytes: new Uint8Array(10), type: "image/png" }));
  IOUtils.files.set(mediaDir() + "/chatimage.png", new Uint8Array(1));
  await clearMedia();
  assert.ok(!IOUtils.files.has(mediaDir() + "/chatimage.png"));
  assert.ok([...IOUtils.files.keys()].some(k => k.includes("/avatars/")));
  assert.match(u1, /\/avatars\/[0-9a-f]+\.png$/);
  let asked = 0;
  const svg = async () => (asked++, { bytes: new Uint8Array(1), type: "image/svg+xml" });
  await assert.rejects(avatarURL("uavatar:test:svg", svg), "no SVG");
  await assert.rejects(avatarURL("uavatar:test:svg", svg), "no SVG, also from the cache");
  assert.equal(asked, 1, "no picture: the server is not asked again");
});

test("pictures: the preview first, a GIF as the file, and the other one when the first fails", async () => {
  const { acc, talk } = await office();
  const PREVIEW = "/index.php/core/preview";
  const asked = async (f, { noPreview = false, noFile = false } = {}) => {
    talk.route("GET", PREVIEW, () => (noPreview ? ocs(404) : undefined));
    talk.route("GET", `${ME}/Talk/Screenshot.png`, () => (noFile ? ocs(404) : undefined));
    talk.files.set(`${ME}/Talk/Screenshot.png`, { bytes: new Uint8Array(1), type: f.mimetype });
    const from = talk.requests.length;
    await acc.images.messageImage(f).catch(() => {});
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
