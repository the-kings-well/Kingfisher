/*
 * Attachments (private folder, privacy check, no overwrite) and the sticker/GIF library.
 * Methods of TalkAccount (talkAccount.sys.mjs), mixed in with Object.assign.
 */
import * as fmt from "./talkFormat.sys.mjs";
import { ROOM_TYPE as T, TalkError, davPath, randomReferenceId } from "./talkApi.sys.mjs";
import { MEDIA_MAX, mediaURL } from "./talkMedia.sys.mjs";
import { setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { mentionText } from "./talkMentions.sys.mjs";

export const ATTACH_MAX = 100 * 1024 * 1024;

export const PROPFIND_BODY =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns" xmlns:nc="http://nextcloud.org/ns">' +
  "<d:prop><oc:share-types/><oc:permissions/><nc:mount-type/></d:prop></d:propfind>";

/**
 * Is this PROPFIND answer a private folder of yours? Fails closed: anything missing or unexpected is "not private".
 * Not private: shared with others (share-types), shared with you or mounted (permissions S or M), or a mount
 * (group folder, external storage, a share).
 */
export function folderPrivacy(status, xml) {
  if (status !== 207 || typeof xml !== "string") {
    return { ok: false, why: `unexpected answer (HTTP ${status})` };
  }
  const perms = /<([a-z0-9]+:)?permissions>([^<]*)<\/([a-z0-9]+:)?permissions>/i.exec(xml);
  if (!perms) {
    return { ok: false, why: "no permission information" };
  }
  if (/<([a-z0-9]+:)?share-type>\s*\d+\s*<\/([a-z0-9]+:)?share-type>/i.test(xml)) {
    return { ok: false, why: "it is shared with other people" };
  }
  if (/[SM]/.test(perms[2])) {
    return { ok: false, why: "it is shared with you or is a mounted folder" };
  }
  const mount = /<([a-z0-9]+:)?mount-type>([^<]*)<\/([a-z0-9]+:)?mount-type>/i.exec(xml);
  if (mount && mount[2].trim()) {
    return { ok: false, why: `it is a ${mount[2].trim()} folder` };
  }
  return { ok: true };
}

/** A safe file name: no path signs, no control characters, no leading dots, at most 200 characters. */
export function safeFileName(name) {
  let n = String(name || "")
    // eslint-disable-next-line no-control-regex -- control characters are not allowed in file names
    .replace(/[\\/\u0000-\u001f\u007f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  if (n.length > 200) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 && n.length - dot <= 10 ? n.slice(dot) : "";
    n = n.slice(0, 200 - ext.length) + ext;
  }
  return n || "file";
}

export function numbered(name, n) {
  if (n < 2) {
    return name;
  }
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

export const LIBRARY_TTL = 2 * 60 * 1000;
const PENDING_MAX = 60 * 1000; // a picture on its way: its local copy goes when the server's copy is not seen
const LOCAL_MAX = 8;
const PICTURE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }; // pictures that you sent, kept in memory: the chat shows them without a download

export const FileMethods = {
  /** WebDAV path of the attachment folder. Refuses Talk (or below it) and path tricks. */
  _attachRoot() {
    const folder = String(this.getString("attachmentFolder") || "Chat attachments").replace(/^\/+|\/+$/g, "");
    const segs = folder.split("/");
    if (!folder || segs.some(s => !s.trim() || s === "." || s === "..")) {
      throw new TalkError("config", 0, "The attachment folder setting is not valid.");
    }
    if (segs[0].toLowerCase() === "talk") {
      throw new TalkError(
        "config",
        0,
        "Attachments never go into the Talk folder (it can be shared). Choose another folder.",
      );
    }
    return { folder, root: davPath(this._myId, folder) };
  },

  /**
   * Every level from your files root to the folder must be private, at each send. Missing levels are created.
   * All levels are checked at the same time: one round trip, not one for each level.
   * scope: the root of the WebDAV calls (talkApi.dav makes folders only inside it): the attachment folder.
   */
  async _ensurePrivateFolder(root, scope = root) {
    const userRoot = davPath(this._myId, "x").replace(/\/x$/, "");
    const levels = [userRoot];
    for (const seg of root.slice(userRoot.length + 1).split("/")) {
      levels.push(`${levels[levels.length - 1]}/${seg}`);
    }
    const answers = await Promise.all(levels.map(l => this._api.dav("PROPFIND", l, scope, { body: PROPFIND_BODY })));
    for (let i = 0; i < levels.length; i++) {
      let res = answers[i];
      if (res.status === 404 && i > 0) {
        const made = await this._api.dav("MKCOL", levels[i], scope);
        if (made.status !== 201) {
          throw new TalkError("client", made.status, `Cannot create the attachment folder (HTTP ${made.status}).`);
        }
        res = await this._api.dav("PROPFIND", levels[i], scope, { body: PROPFIND_BODY });
      }
      const p = folderPrivacy(res.status, res.text);
      if (!p.ok) {
        const name = i === 0 ? "your files root" : decodeURIComponent(levels[i].slice(userRoot.length + 1));
        throw new TalkError("client", 0, `Not sent: the folder «${name}» is not private (${p.why}).`);
      }
    }
  },

  /** One file of _sendFiles: upload (or a picture from the picker: uploaded already), then the share. */
  async _sendOneFile(conv, file, target, { caption = "", replyTo = 0 }) {
    const { path, referenceId } = file.ready
      ? await this._pictureOnItsWay(conv, file, caption, replyTo)
      : await this._uploadFile(target, file);
    const meta = {};
    if (conv._threadId) {
      meta.threadId = conv._threadId;
    }
    if (caption) {
      meta.caption = mentionText(caption, conv._takeMentions?.() || []); // a mention in the caption (talkMentions)
    }
    if (replyTo) {
      meta.replyTo = replyTo;
    }
    try {
      await this._shareIntoConv(conv, path, meta, referenceId);
    } catch (e) {
      conv._dropPending(referenceId);
      throw e;
    }
    // The server's copy replaces the local one (its referenceId, or its path). Not seen in time: it goes.
    setTimeout(() => conv._dropPending(referenceId), PENDING_MAX);
  },

  /** Upload one file of yours. A picture is kept in memory: the chat shows it without a download (_imageFor). */
  async _uploadFile(target, file) {
    let bytes = null;
    const name = await this._uploadUnique(target.root, { ...file, read: async () => (bytes = await file.read()) });
    const path = `/${target.folder}/${name}`;
    const type = PICTURE_TYPES[name.split(".").pop().toLowerCase()];
    if (type && bytes) {
      this._rememberLocal(path, { bytes, type });
    }
    return { path, referenceId: "" };
  },

  /**
   * A picture from the picker (uploaded already, see _prepareOwnImage): shown in the chat at once, as a text is
   * (_showPending). The server's copy replaces it (referenceId).
   *
   * @returns {Promise<{path: string, referenceId: string}>}
   */
  async _pictureOnItsWay(conv, file, caption, replyTo) {
    const r = await file.ready();
    const referenceId = randomReferenceId();
    const local = this._localImage({ path: r.path, size: r.size });
    if (local) {
      const picture = { path: r.path, size: r.size, type: local.type, name: r.path.split("/").pop() };
      conv._showPending(caption, referenceId, replyTo, picture);
    }
    return { path: r.path, referenceId };
  },

  /** Upload without ever overwriting: name, name (2), name (3), … */
  async _uploadUnique(root, file) {
    const base = safeFileName(file.name);
    const bytes = await file.read();
    if (bytes.length > ATTACH_MAX) {
      throw new TalkError("client", 0, "The file is larger than 100 MB.");
    }
    for (let n = 1; n <= 50; n++) {
      const name = numbered(base, n);
      const res = await this._api.dav("PUT", `${root}/${encodeURIComponent(name)}`, root, { body: bytes });
      if (res.status === 201) {
        return name;
      }
      if (res.status !== 412) {
        throw new TalkError("client", res.status, `Upload failed (HTTP ${res.status}).`);
      }
    }
    throw new TalkError("client", 0, "Upload failed: too many files with this name.");
  },

  /**
   * Send files into this conversation only: checks, private folder, upload, share (Talk shows them as messages).
   * files: [{name, size, read: async () => Uint8Array}], or a picture from the picker that is already in your files:
   * [{name, ready: async () => ({path, size})}]. The caption goes with the first file.
   *
   * @returns {Promise<boolean>} true when all files were shared
   */
  async _sendFiles(conv, files, caption = "") {
    const refuse = why => {
      conv._systemLine("Not sent: " + why, { error: true });
      return false;
    };
    const blocked = this._guard(conv);
    if (blocked) {
      return refuse(blocked);
    }
    if (!files?.length) {
      return false;
    }
    if (files.some(f => !f.ready && (!(f.size >= 0) || f.size > ATTACH_MAX))) {
      return refuse("a file is larger than 100 MB.");
    }
    caption = fmt.expandShortcodes(String(caption || "").trim(), this._shortcodes);
    const list = files.map(f => `«${safeFileName(f.name)}» (${Math.ceil((f.size || 0) / 1024)} kB)`).join(", ");
    const isPublic = (this._rooms.get(conv._token) || conv._room).type === T.PUBLIC;
    const extra = isPublic ? [`Files: ${list}`] : [];
    if (!this._checkOutgoing(conv, caption, files.length > 1 ? "Send these files?" : "Send this file?", extra)) {
      return refuse("cancelled.");
    }
    let target;
    try {
      if (files.some(f => !f.ready)) {
        target = this._attachRoot();
        await this._ensurePrivateFolder(target.root);
      }
    } catch (e) {
      return refuse(e.message.replace(/^Not sent: /, ""));
    }
    this._setActive(conv);
    const replyTo = conv._replyId();
    for (let i = 0; i < files.length; i++) {
      try {
        // The caption and the reply go with the first file.
        await this._sendOneFile(conv, files[i], target, i === 0 ? { caption, replyTo } : {});
      } catch (e) {
        this.WARN(`file ${conv._token}: ${e.status || e.message}`);
        return refuse(`${i ? `${i} of ${files.length} files were sent. ` : ""}${e.message}`);
      }
    }
    if (replyTo) {
      conv._clearReply(replyTo);
    }
    return true;
  },

  /** The library folder in your Nextcloud files. "" when none is set: then there are no stickers and GIFs. */
  _libraryFolder() {
    const f = String(this._setting("gifFolder")).replace(/^\/+|\/+$/g, "");
    if (f.split("/").some(s => s === "." || s === "..")) {
      throw new TalkError("config", 0, "Invalid GIF library folder.");
    }
    return f;
  },

  /** The library index (index.json written by gifkit), cached for 2 minutes. */
  async _libraryIndex(force = false) {
    if (!this.connected || !this._api) {
      throw new TalkError("network", 0, "not connected");
    }
    if (!force && this._library && Date.now() - this._library.at < LIBRARY_TTL) {
      return this._library.items;
    }
    const folder = this._libraryFolder();
    if (!folder) {
      this._library = { at: Date.now(), items: [], folder, found: false };
      return [];
    }
    let items;
    let found = true;
    try {
      const { bytes } = await this._api.fetchFile(davPath(this._myId, `${folder}/index.json`), {
        maxBytes: 5 * 1024 * 1024,
      });
      const index = JSON.parse(new TextDecoder().decode(bytes));
      items = (Array.isArray(index.items) ? index.items : []).filter(
        it => it && typeof it.file === "string" && !it.file.split("/").includes("..") && /\.gif$/i.test(it.file),
      );
    } catch (e) {
      if (e instanceof TalkError && e.status === 404) {
        items = []; // no library on the server (yet)
        found = false;
      } else {
        throw e;
      }
    }
    this._library = { at: Date.now(), items, folder, found };
    return items;
  },

  /** True when the account has a library folder. The stickers button and the picker tabs show only then. */
  hasLibrary() {
    try {
      return Boolean(this._libraryFolder());
    } catch (e) {
      return false;
    }
  },

  _libraryImage(item) {
    const folder = this._library?.folder || this._libraryFolder();
    return mediaURL(`lib:${this._server}:${folder}/${item.file}:${item.bytes || 0}`, () =>
      this._api.fetchFile(davPath(this._myId, `${folder}/${item.file}`), { maxBytes: MEDIA_MAX }),
    );
  },

  /**
   * Share a file of yours (path in your files, "/folder/name") into the conversation: Talk shows it as a message.
   * meta: Talk's talkMetaData (thread, caption, reply).
   */
  async _shareIntoConv(conv, path, meta = {}, referenceId = "") {
    try {
      // referenceId: Talk puts it on the file message (as its web client does): it replaces the local copy.
      const body = { shareType: 10, shareWith: conv._token, path, talkMetaData: JSON.stringify(meta) };
      if (referenceId) {
        body.referenceId = referenceId;
      }
      await this._api.ocs("POST", "/ocs/v2.php/apps/files_sharing/api/v1/shares", { body });
    } catch (e) {
      // A file that is already shared with this conversation (the same GIF again): Talk posts it again, then
      // answers 403 ("Path is already shared with this room", RoomShareProvider). Check that this is the case.
      if (e.status !== 403 || !(await this._isSharedWith(path, conv._token))) {
        throw e;
      }
    }
    this.LOG(`file shared into ${conv._token}`);
  },

  /** The path of a library item (your folder of stickers and GIFs), for a share: its file is in your files. */
  _libraryPath(item) {
    const folder = this._library?.folder || this._libraryFolder();
    if (!folder || typeof item.file !== "string" || item.file.split("/").some(s => !s || s === "." || s === "..")) {
      throw new TalkError("client", 0, "invalid library item.");
    }
    return `/${folder}/${item.file}`;
  },

  /**
   * Upload a picture from outside your files (a sticker or a GIF) to <attachment folder>/<sub> (private, checked),
   * for a share later (_sendFiles). A file with the same name is the same picture: it is used again.
   * Starts when the picture goes into the input card, so that Send only shares it. The receivers load the picture
   * from Nextcloud, never from its source.
   *
   * @returns {Promise<{path: string, size: number}>} path: in your files
   */
  async _prepareOwnImage({ sub, name, load }) {
    if (!/^[A-Za-z]+$/.test(sub) || !/^[a-z0-9_-]{1,80}\.(gif|webp|png)$/.test(name)) {
      throw new TalkError("client", 0, "invalid image.");
    }
    const target = this._attachRoot();
    const root = `${target.root}/${sub}`;
    await this._ensurePrivateFolder(root, target.root);
    const { bytes, type } = await load();
    const res = await this._api.dav("PUT", `${root}/${name}`, root, { body: bytes });
    if (res.status !== 201 && res.status !== 412) {
      throw new TalkError("client", res.status, `Upload failed (HTTP ${res.status}).`);
    }
    const path = `/${target.folder}/${sub}/${name}`;
    this._rememberLocal(path, { bytes, type });
    return { path, size: bytes.length };
  },

  /** A picture that you send from this computer, by its path: the chat shows it without a download. */
  _rememberLocal(path, image) {
    const key = String(path).replace(/^\/+/, "");
    this._localImages ||= new Map();
    this._localImages.delete(key);
    this._localImages.set(key, image);
    while (this._localImages.size > LOCAL_MAX) {
      this._localImages.delete(this._localImages.keys().next().value);
    }
  },

  /** The local copy of a file in a message (_rememberLocal), when it has the same size. Else null. */
  _localImage(file) {
    const hit = this._localImages?.get(String(file.path || "").replace(/^\/+/, ""));
    return hit && hit.bytes.length === Number(file.size) ? hit : null;
  },

  async _isSharedWith(path, token) {
    try {
      const { data } = await this._api.ocs("GET", "/ocs/v2.php/apps/files_sharing/api/v1/shares", { query: { path } });
      return Array.isArray(data) && data.some(sh => Number(sh.share_type) === 10 && sh.share_with === token);
    } catch (e) {
      return false;
    }
  },
};
