/*
 * Your files on the server: attachments (private folder, privacy check, no overwrite), the shares into a room, the
 * pictures that you sent (kept in memory), and the sticker/GIF library. The names and checks of the files that you
 * paste or drop into the input card.
 * FileService: one for each connection of an account (TalkSession.files).
 */
import { TalkError, davPath } from "./talkApi.mjs";
import { MEDIA_MAX } from "./talkImages.mjs";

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

/** The extension of a picture type that the input card shows as a picture. */
export const PICTURE_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** A name for a pasted picture: the clipboard calls each one "image.png". */
export function pastedName(type, now = new Date()) {
  const p = n => String(n).padStart(2, "0");
  const day = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
  return `Pasted image ${day} ${p(now.getHours())}.${p(now.getMinutes())}.${p(now.getSeconds())}.${PICTURE_EXT[type] || "png"}`;
}

/** The name of a pasted or dropped file: a picture with the clipboard's name gets a name with the time. */
export function attachName(file, now = new Date()) {
  const generic = !file.name || /^image\.(png|jpe?g|gif|webp)$/i.test(file.name);
  return generic && PICTURE_EXT[file.type] ? pastedName(file.type, now) : file.name || "file";
}

/** "12 kB", "3.4 MB". */
export function sizeLabel(n) {
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} kB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** True when text is only the paths or file:// addresses of the files (a file manager copies them with the files). */
export function onlyPathsOf(text, files) {
  const name = line => {
    const last = line.replace(/\/+$/, "").split("/").pop();
    try {
      return decodeURIComponent(last);
    } catch {
      return last;
    }
  };
  const lines = String(text)
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  return lines.every(
    l => /^(file:\/\/|\/|[A-Za-z]:\\)/.test(l) && files.some(f => f.name === name(l.replace(/\\/g, "/"))),
  );
}

/**
 * True when the text of a paste only names the pasted files: nothing, their paths, or the addresses and <img> tags
 * that a browser or an image viewer copies with a picture. Then the paste gives the files, else the text.
 */
export function onlyNamesFiles(text, files) {
  const words = String(text)
    .replace(/<(img|meta)\b[^>]*>/gi, " ")
    .split(/\s+/)
    .filter(Boolean);
  const address = w => /^(https?:|file:|data:|\/[^/\s])/i.test(w);
  return words.every(address) || onlyPathsOf(text, files);
}

export const LIBRARY_TTL = 2 * 60 * 1000;
const LOCAL_MAX_BYTES = 32 * 1024 * 1024; // pictures that you sent, kept: the chat shows them without a download
const PICTURE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** The type of a picture that the chat shows, from its file name, or "". */
export const pictureTypeOf = name => PICTURE_TYPES[name.split(".").pop().toLowerCase()] || "";

/** The library folder of the setting, without slashes at the ends. "" when none is set. */
export function libraryFolderOf(setting) {
  const f = String(setting || "").replace(/^\/+|\/+$/g, "");
  if (f.split("/").some(s => s === "." || s === "..")) {
    throw new TalkError("config", 0, "Invalid GIF library folder.");
  }
  return f;
}

export class FileService {
  #client;
  #myId;
  #attachmentFolder;
  #libraryFolder;
  #live;
  #media;
  #log;
  #library = null; // {at, items, folder, found}
  #localImages = new Map(); // path in your files -> {blob, type}
  #localBytes = 0;

  /**
   * attachmentFolder(), libraryFolder(): the settings. live(): true while the account is connected.
   * media: the image cache of the platform. log: the Logger of the account.
   */
  constructor({ client, myId, attachmentFolder, libraryFolder, live, media, log }) {
    this.#client = client;
    this.#myId = myId;
    this.#attachmentFolder = attachmentFolder;
    this.#libraryFolder = libraryFolder;
    this.#live = live;
    this.#media = media;
    this.#log = log;
  }

  /** WebDAV path of the attachment folder. Refuses Talk (or below it) and path tricks. */
  attachRoot() {
    const folder = String(this.#attachmentFolder() || "Chat attachments").replace(/^\/+|\/+$/g, "");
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
    return { folder, root: davPath(this.#myId, folder) };
  }

  /**
   * Every level from your files root to the folder must be private, at each send. Missing levels are created.
   * All levels are checked at the same time: one round trip, not one for each level.
   * scope: the root of the WebDAV calls (TalkApi.dav makes folders only inside it): the attachment folder.
   */
  async ensurePrivateFolder(root, scope = root) {
    const userRoot = davPath(this.#myId, "x").replace(/\/x$/, "");
    const levels = [userRoot];
    for (const seg of root.slice(userRoot.length + 1).split("/")) {
      levels.push(`${levels[levels.length - 1]}/${seg}`);
    }
    const answers = await Promise.all(levels.map(l => this.#client.dav("PROPFIND", l, scope, { body: PROPFIND_BODY })));
    for (let i = 0; i < levels.length; i++) {
      let res = answers[i];
      if (res.status === 404 && i > 0) {
        const made = await this.#client.dav("MKCOL", levels[i], scope);
        if (made.status !== 201) {
          throw new TalkError("client", made.status, `Cannot create the attachment folder (HTTP ${made.status}).`);
        }
        res = await this.#client.dav("PROPFIND", levels[i], scope, { body: PROPFIND_BODY });
      }
      const p = folderPrivacy(res.status, res.text);
      if (!p.ok) {
        const name = i === 0 ? "your files root" : decodeURIComponent(levels[i].slice(userRoot.length + 1));
        throw new TalkError("client", 0, `Not sent: the folder «${name}» is not private (${p.why}).`);
      }
    }
  }

  /**
   * Upload one file of yours: {name, blob}. The request reads the file while it sends it. A picture is kept: the chat
   * shows it without a download.
   *
   * @returns {Promise<string>} its path in your files
   */
  async uploadFile(target, file) {
    const name = await this.#uploadUnique(target.root, file);
    const path = `/${target.folder}/${name}`;
    const type = pictureTypeOf(name);
    if (type) {
      this.#rememberLocal(path, { blob: file.blob, type });
    }
    return path;
  }

  /** Upload without ever overwriting: name, name (2), name (3), … */
  async #uploadUnique(root, file) {
    const base = safeFileName(file.name);
    if (file.blob.size > ATTACH_MAX) {
      throw new TalkError("client", 0, "The file is larger than 100 MB.");
    }
    for (let n = 1; n <= 50; n++) {
      const name = numbered(base, n);
      const res = await this.#client.dav("PUT", `${root}/${encodeURIComponent(name)}`, root, { body: file.blob });
      if (res.status === 201) {
        return name;
      }
      if (res.status !== 412) {
        throw new TalkError("client", res.status, `Upload failed (HTTP ${res.status}).`);
      }
    }
    throw new TalkError("client", 0, "Upload failed: too many files with this name.");
  }

  /**
   * Share a file of yours (path in your files, "/folder/name") into a room: Talk shows it as a message.
   * meta: Talk's talkMetaData (thread, caption, reply). referenceId: Talk puts it on the file message (as its web
   * client does): it replaces the local copy.
   */
  async shareIntoRoom(token, path, meta = {}, referenceId = "") {
    try {
      await this.#client.shareIntoRoom(token, path, { talkMetaData: JSON.stringify(meta), referenceId });
    } catch (e) {
      // A file that is already shared with this conversation (the same GIF again): Talk posts it again, then
      // answers 403 ("Path is already shared with this room", RoomShareProvider). Check that this is the case.
      if (e.status !== 403 || !(await this.#isSharedWith(path, token))) {
        throw e;
      }
    }
    this.#log.info(`file shared into ${token}`);
  }

  async #isSharedWith(path, token) {
    try {
      const shares = await this.#client.sharesOf(path);
      return shares.some(sh => Number(sh.share_type) === 10 && sh.share_with === token);
    } catch (e) {
      return false;
    }
  }

  /**
   * Upload a picture from outside your files (a sticker or a GIF) to <attachment folder>/<sub> (private, checked),
   * for a share later. A file with the same name is the same picture: it is used again. Starts when the picture
   * goes into the input card, so that Send only shares it. The receivers load the picture from Nextcloud, never
   * from its source.
   *
   * @returns {Promise<{path: string, size: number}>} path: in your files
   */
  async prepareOwnImage({ sub, name, load }) {
    if (!/^[A-Za-z]+$/.test(sub) || !/^[a-z0-9_-]{1,80}\.(gif|webp|png)$/.test(name)) {
      throw new TalkError("client", 0, "invalid image.");
    }
    const target = this.attachRoot();
    const root = `${target.root}/${sub}`;
    await this.ensurePrivateFolder(root, target.root);
    const { bytes, type } = await load();
    const res = await this.#client.dav("PUT", `${root}/${name}`, root, { body: bytes });
    if (res.status !== 201 && res.status !== 412) {
      throw new TalkError("client", res.status, `Upload failed (HTTP ${res.status}).`);
    }
    const path = `/${target.folder}/${sub}/${name}`;
    this.#rememberLocal(path, { blob: new Blob([bytes], { type }), type });
    return { path, size: bytes.length };
  }

  /** A picture that you send from this computer, by its path: the chat shows it without a download. */
  #rememberLocal(path, image) {
    if (image.blob.size > MEDIA_MAX) {
      return; // the chat shows the preview of the server
    }
    const key = String(path).replace(/^\/+/, "");
    this.#forgetLocal(key);
    this.#localImages.set(key, image);
    this.#localBytes += image.blob.size;
    while (this.#localBytes > LOCAL_MAX_BYTES) {
      this.#forgetLocal(this.#localImages.keys().next().value);
    }
  }

  #forgetLocal(key) {
    this.#localBytes -= this.#localImages.get(key)?.blob.size || 0;
    this.#localImages.delete(key);
  }

  /** The local copy of a file in a message, when it has the same size. Else null. */
  localImage(file) {
    const hit = this.#localImages.get(String(file.path || "").replace(/^\/+/, ""));
    return hit && hit.blob.size === Number(file.size) ? hit : null;
  }

  // --- the sticker and GIF library: a folder in your files with index.json (written by gifkit)

  /** The library index, cached for 2 minutes. */
  async libraryIndex(force = false) {
    if (!this.#live()) {
      throw new TalkError("network", 0, "not connected");
    }
    const folder = this.#libraryFolder();
    const cached = this.#library;
    if (!force && cached?.folder === folder && Date.now() - cached.at < LIBRARY_TTL) {
      return cached.items;
    }
    if (!folder) {
      this.#library = { at: Date.now(), items: [], folder, found: false };
      return [];
    }
    let items;
    let found = true;
    try {
      const { bytes } = await this.#client.download(davPath(this.#myId, `${folder}/index.json`), {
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
    this.#library = { at: Date.now(), items, folder, found };
    return items;
  }

  /** The URL of a library item (image cache). */
  libraryImage(item) {
    const folder = this.#library?.folder || this.#libraryFolder();
    return this.#media.url(`lib:${this.#client.server}:${folder}/${item.file}:${item.bytes || 0}`, () =>
      this.#client.download(davPath(this.#myId, `${folder}/${item.file}`), { maxBytes: MEDIA_MAX }),
    );
  }

  /** The path of a library item, for a share: its file is in your files. */
  libraryPath(item) {
    const folder = this.#library?.folder || this.#libraryFolder();
    if (!folder || typeof item.file !== "string" || item.file.split("/").some(s => !s || s === "." || s === "..")) {
      throw new TalkError("client", 0, "invalid library item.");
    }
    return `/${folder}/${item.file}`;
  }
}
