/*
 * Custom emoji (as in Teams): images in a shared folder of the user's Nextcloud files (account option
 * "emojiFolder", or the organisation's build setting). All users who can write the folder can add emoji.
 * Talk has no custom emoji: messages and reactions carry the text ":name:". Kingfisher shows the image,
 * other Talk apps show the text.
 *   <folder>/<name>.<png|gif|webp|jpg>   the image
 *   <folder>/<name>.json                 {name, addedBy, addedAt}: who added it (only they get "Delete")
 * EmojiService: one for each connection of an account (TalkAccount.emoji).
 */
import { EMOJI_FILE_RE, TalkError, davPath } from "./talkApi.mjs";

/**
 * Custom emoji are "coming soon": off unless this preference is true (the tests and previews set it). Off: no
 * request to the emoji folder, no custom emoji in the pickers or in messages (":name:" stays text), and the emoji
 * picker shows "Coming soon".
 */
export const CUSTOM_EMOJI_PREF = "extensions.nctalk.customEmoji";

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

export class EmojiService {
  #client;
  #myId;
  #folder;
  #prefs;
  #media;
  #shortcodes;
  #log;
  #list = null; // {root, at, items, missing}

  /**
   * folder(): the setting emojiFolder. prefs: {bool} of the platform (CUSTOM_EMOJI_PREF). media: the image cache of
   * the platform. shortcodes(): the gemoji short codes (a custom emoji never takes one of their names). log: the
   * Logger of the account.
   */
  constructor({ client, myId, folder, prefs, media, shortcodes, log }) {
    this.#client = client;
    this.#myId = myId;
    this.#folder = folder;
    this.#prefs = prefs;
    this.#media = media;
    this.#shortcodes = shortcodes;
    this.#log = log;
  }

  /** The custom emoji folder (absolute WebDAV path), or "" when none is set. */
  #root() {
    const folder = String(this.#folder()).replace(/^\/+|\/+$/g, "");
    if (!folder || !this.#myId || folder.split("/").some(s => !s || s === "." || s === "..")) {
      return "";
    }
    return davPath(this.#myId, folder);
  }

  available() {
    return this.#prefs.bool(CUSTOM_EMOJI_PREF, false) && Boolean(this.#root());
  }

  /** True when the last load found no custom emoji folder in the user's files. */
  missing() {
    return Boolean(this.#list?.missing && this.#list.root === this.#root());
  }

  /** The last loaded list (may be empty), for code that cannot wait. */
  now() {
    return this.#list?.items || new Map();
  }

  /**
   * name -> {name, file, etag}. Cached for 2 minutes, also a missing folder (no request for each message or each
   * open of the picker). No folder set: an empty list and no request.
   */
  async list(force = false) {
    const root = this.#root();
    if (!root || !this.#client) {
      return new Map();
    }
    const cached = this.#list;
    if (!force && cached?.root === root && Date.now() - cached.at < LIST_TTL) {
      if (cached.missing) {
        throw new TalkError("client", 404, MISSING);
      }
      return cached.items;
    }
    const res = await this.#client.emojiDav("PROPFIND", root, root, { body: PROPFIND_LIST });
    if (res.status === 404) {
      this.#list = { root, at: Date.now(), items: new Map(), missing: true };
      throw new TalkError("client", 404, MISSING);
    }
    if (res.status !== 207) {
      throw new TalkError("client", res.status, `The custom emoji could not be loaded (HTTP ${res.status}).`);
    }
    const items = parseEmojiList(res.text);
    this.#list = { root, at: Date.now(), items };
    return items;
  }

  /** chrome:// URL of the emoji image (media cache; a new etag loads it again). */
  imageURL(item) {
    const root = this.#root();
    return this.#media.url(`emoji:${this.#client.server}:${root}/${item.file}:${item.etag}`, () =>
      this.#client.download(`${root}/${encodeURIComponent(item.file)}`, { maxBytes: EMOJI_MAX_BYTES }),
    );
  }

  /**
   * Add a custom emoji for everyone who uses the folder. bytes: the prepared image (see talkUiCustomEmoji).
   * Never overwrites: a name in use is refused.
   */
  async add(name, ext, bytes) {
    const root = this.#root();
    if (!root) {
      throw new TalkError("config", 0, "Set the custom emoji folder in the account settings.");
    }
    const problem = emojiNameProblem(name, this.#shortcodes(), await this.list(true));
    if (problem) {
      throw new TalkError("client", 0, problem);
    }
    if (!TYPES[ext] || !(bytes?.length > 0) || bytes.length > EMOJI_MAX_BYTES) {
      throw new TalkError("client", 0, "Use a PNG, GIF, WebP or JPEG image of up to 256 KB.");
    }
    const record = JSON.stringify({ name, addedBy: this.#myId, addedAt: new Date().toISOString() });
    const meta = await this.#client.emojiDav("PUT", `${root}/${name}.json`, root, {
      body: new TextEncoder().encode(record),
      contentType: "application/json",
    });
    if (meta.status === 412) {
      throw new TalkError("client", 412, `:${name}: already exists.`);
    }
    if (meta.status !== 201) {
      throw new TalkError("client", meta.status, `The emoji could not be saved (HTTP ${meta.status}).`);
    }
    const img = await this.#client.emojiDav("PUT", `${root}/${name}.${ext}`, root, {
      body: bytes,
      contentType: TYPES[ext],
    });
    if (img.status !== 201) {
      await this.#client.emojiDav("DELETE", `${root}/${name}.json`, root).catch(() => {});
      throw new TalkError("client", img.status, `The emoji could not be saved (HTTP ${img.status}).`);
    }
    this.#log.info("custom emoji added");
    return this.list(true);
  }

  /** True when you added this emoji (its .json record names you). Only then the UI offers "Delete". */
  async isMine(name) {
    const root = this.#root();
    if (!root || !EMOJI_NAME_RE.test(name)) {
      return false;
    }
    try {
      const { bytes } = await this.#client.download(`${root}/${name}.json`, { maxBytes: 4096 });
      return JSON.parse(new TextDecoder().decode(bytes)).addedBy === this.#myId;
    } catch (e) {
      return false;
    }
  }

  /** Delete one of your own custom emoji, for everyone. */
  async remove(name) {
    const root = this.#root();
    const item = (await this.list(true)).get(name);
    if (!root || !item || !(await this.isMine(name))) {
      throw new TalkError("client", 0, "You can delete only custom emoji that you added.");
    }
    const res = await this.#client.emojiDav("DELETE", `${root}/${item.file}`, root);
    if (res.status !== 204 && res.status !== 404) {
      throw new TalkError("client", res.status, `The emoji could not be deleted (HTTP ${res.status}).`);
    }
    await this.#client.emojiDav("DELETE", `${root}/${name}.json`, root).catch(() => {});
    this.#log.info("custom emoji deleted");
    return this.list(true);
  }
}
