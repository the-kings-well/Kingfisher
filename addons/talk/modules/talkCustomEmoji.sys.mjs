/*
 * Custom emoji (as in Teams): images in a shared folder of the user's Nextcloud files (account option
 * "emojiFolder", or the organisation's build setting). All users who can write the folder can add emoji.
 * Talk has no custom emoji: messages and reactions carry the text ":name:". Kingfisher shows the image,
 * other Talk apps show the text.
 *   <folder>/<name>.<png|gif|webp|jpg>   the image
 *   <folder>/<name>.json                 {name, addedBy, addedAt}: who added it (only they get "Delete")
 * Methods of TalkAccount (talkAccount.sys.mjs), mixed in with Object.assign.
 */
import { EMOJI_FILE_RE, TalkError, davPath } from "./talkApi.sys.mjs";
import { mediaURL } from "./talkMedia.sys.mjs";

/**
 * Custom emoji are "coming soon": off unless this preference is true (the tests and previews set it). Off: no
 * request to the emoji folder, no custom emoji in the pickers or in messages (":name:" stays text), and the emoji
 * picker shows "Coming soon".
 */
export const CUSTOM_EMOJI_PREF = "extensions.nctalk.customEmoji";

export function customEmojiOn() {
  try {
    return Services.prefs.getBoolPref(CUSTOM_EMOJI_PREF, false);
  } catch (e) {
    return false;
  }
}

export const EMOJI_NAME_RE = /^[a-z0-9_-]{2,32}$/;
export const EMOJI_MAX_BYTES = 256 * 1024;
const LIST_TTL = 2 * 60 * 1000;
const MISSING = "The custom emoji folder does not exist in your Nextcloud files.";
const TYPES = { png: "image/png", gif: "image/gif", webp: "image/webp", jpg: "image/jpeg" };

const PROPFIND_LIST =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getcontentlength/></d:prop></d:propfind>';

/** Why this name cannot be used, or "" when it can. Standard :shortcodes: stay standard emoji. */
export function emojiNameProblem(name, shortcodes, existing) {
  if (!EMOJI_NAME_RE.test(name)) {
    return "Use 2 to 32 characters: a to z, 0 to 9, _ and -.";
  }
  if (shortcodes?.has(name)) {
    return `:${name}: is a standard emoji.`;
  }
  if (existing?.has(name)) {
    return `:${name}: already exists.`;
  }
  return "";
}

/** The emoji in a PROPFIND (Depth 1) answer of the folder: name -> {name, file, etag}. Other files are ignored. */
export function parseEmojiList(xml) {
  const list = new Map();
  for (const [, block] of String(xml).matchAll(/<d:response>([\s\S]*?)<\/d:response>/g)) {
    const href = /<d:href>([^<]*)<\/d:href>/.exec(block)?.[1] || "";
    let file;
    try {
      file = decodeURIComponent(href.split("/").pop());
    } catch (e) {
      continue;
    }
    const m = EMOJI_FILE_RE.exec(file);
    if (!m || m[1] === "json") {
      continue;
    }
    const name = file.slice(0, -m[1].length - 1);
    const etag = (/<d:getetag>([^<]*)<\/d:getetag>/.exec(block)?.[1] || "").replace(/&quot;|"/g, "");
    list.set(name, { name, file, etag });
  }
  return new Map([...list].sort(([a], [b]) => a.localeCompare(b)));
}

/** The text split into plain parts and known custom emoji: [{text} | {emoji: name}]. */
export function splitCustomEmoji(text, known) {
  const parts = [];
  let last = 0;
  for (const m of String(text).matchAll(/:([a-z0-9_-]{2,32}):/g)) {
    if (!known.has(m[1])) {
      continue;
    }
    if (m.index > last) {
      parts.push({ text: text.slice(last, m.index) });
    }
    parts.push({ emoji: m[1] });
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    parts.push({ text: text.slice(last) });
  }
  return parts;
}

export const EmojiMethods = {
  /** The custom emoji folder (absolute WebDAV path), or "" when none is set. */
  _emojiRoot() {
    const folder = String(this._setting("emojiFolder")).replace(/^\/+|\/+$/g, "");
    if (!folder || !this._myId || folder.split("/").some(s => !s || s === "." || s === "..")) {
      return "";
    }
    return davPath(this._myId, folder);
  },

  hasCustomEmoji() {
    return customEmojiOn() && Boolean(this._emojiRoot());
  },

  /** True when the last load found no custom emoji folder in the user's files. */
  customEmojiMissing() {
    return Boolean(this._emojiList?.missing && this._emojiList.root === this._emojiRoot());
  },

  /** The last loaded list (may be empty), for code that cannot wait. */
  customEmojiNow() {
    return this._emojiList?.items || new Map();
  },

  /**
   * name -> {name, file, etag}. Cached for 2 minutes, also a missing folder (no request for each message or each
   * open of the picker). No folder set: an empty list and no request.
   */
  async customEmoji(force = false) {
    const root = this._emojiRoot();
    if (!root || !this._api) {
      return new Map();
    }
    const cached = this._emojiList;
    if (!force && cached?.root === root && Date.now() - cached.at < LIST_TTL) {
      if (cached.missing) {
        throw new TalkError("client", 404, MISSING);
      }
      return cached.items;
    }
    const res = await this._api.emojiDav("PROPFIND", root, root, { body: PROPFIND_LIST });
    if (res.status === 404) {
      this._emojiList = { root, at: Date.now(), items: new Map(), missing: true };
      throw new TalkError("client", 404, MISSING);
    }
    if (res.status !== 207) {
      throw new TalkError("client", res.status, `The custom emoji could not be loaded (HTTP ${res.status}).`);
    }
    const items = parseEmojiList(res.text);
    this._emojiList = { root, at: Date.now(), items };
    return items;
  },

  /** chrome:// URL of the emoji image (media cache; a new etag loads it again). */
  customEmojiURL(item) {
    const root = this._emojiRoot();
    return mediaURL(`emoji:${this._server}:${root}/${item.file}:${item.etag}`, () =>
      this._api.fetchFile(`${root}/${encodeURIComponent(item.file)}`, { maxBytes: EMOJI_MAX_BYTES }),
    );
  },

  /**
   * Add a custom emoji for everyone who uses the folder. bytes: the prepared image (see talkUiCustomEmoji).
   * Never overwrites: a name in use is refused.
   */
  async addCustomEmoji(name, ext, bytes) {
    const root = this._emojiRoot();
    if (!root) {
      throw new TalkError("config", 0, "Set the custom emoji folder in the account settings.");
    }
    const problem = emojiNameProblem(name, this._shortcodes, await this.customEmoji(true));
    if (problem) {
      throw new TalkError("client", 0, problem);
    }
    if (!TYPES[ext] || !(bytes?.length > 0) || bytes.length > EMOJI_MAX_BYTES) {
      throw new TalkError("client", 0, "Use a PNG, GIF, WebP or JPEG image of up to 256 KB.");
    }
    const record = JSON.stringify({ name, addedBy: this._myId, addedAt: new Date().toISOString() });
    const meta = await this._api.emojiDav("PUT", `${root}/${name}.json`, root, {
      body: new TextEncoder().encode(record),
      contentType: "application/json",
    });
    if (meta.status === 412) {
      throw new TalkError("client", 412, `:${name}: already exists.`);
    }
    if (meta.status !== 201) {
      throw new TalkError("client", meta.status, `The emoji could not be saved (HTTP ${meta.status}).`);
    }
    const img = await this._api.emojiDav("PUT", `${root}/${name}.${ext}`, root, {
      body: bytes,
      contentType: TYPES[ext],
    });
    if (img.status !== 201) {
      await this._api.emojiDav("DELETE", `${root}/${name}.json`, root).catch(() => {});
      throw new TalkError("client", img.status, `The emoji could not be saved (HTTP ${img.status}).`);
    }
    this.LOG("custom emoji added");
    return this.customEmoji(true);
  },

  /** True when you added this emoji (its .json record names you). Only then the UI offers "Delete". */
  async isMyCustomEmoji(name) {
    const root = this._emojiRoot();
    if (!root || !EMOJI_NAME_RE.test(name)) {
      return false;
    }
    try {
      const { bytes } = await this._api.fetchFile(`${root}/${name}.json`, { maxBytes: 4096 });
      return JSON.parse(new TextDecoder().decode(bytes)).addedBy === this._myId;
    } catch (e) {
      return false;
    }
  },

  /** Delete one of your own custom emoji, for everyone. */
  async deleteCustomEmoji(name) {
    const root = this._emojiRoot();
    const item = (await this.customEmoji(true)).get(name);
    if (!root || !item || !(await this.isMyCustomEmoji(name))) {
      throw new TalkError("client", 0, "You can delete only custom emoji that you added.");
    }
    const res = await this._api.emojiDav("DELETE", `${root}/${item.file}`, root);
    if (res.status !== 204 && res.status !== 404) {
      throw new TalkError("client", res.status, `The emoji could not be deleted (HTTP ${res.status}).`);
    }
    await this._api.emojiDav("DELETE", `${root}/${name}.json`, root).catch(() => {});
    this.LOG("custom emoji deleted");
    return this.customEmoji(true);
  },
};
