/*
 * Custom emoji (as in Teams): images in a shared folder of the user's Nextcloud files (account option
 * "emojiFolder"). All users who can write the folder can add emoji.
 * Talk has no custom emoji. In Kingfisher the text is ":name:". A message goes to the server with a Markdown image, which
 * Talk's web interface shows: see toMessage(). Nextcloud accepts only one standard emoji as a reaction: see toReaction().
 *   <folder>/<name>.<png|gif|webp|jpg>   the image
 *   <folder>/<name>.json                 {name, addedBy, addedAt}: who added it (only they get "Delete")
 * EmojiService: one for each connection of an account (TalkSession.emoji).
 */
import { EMOJI_FILE_RE, TalkError, davPath } from "./talkApi.mjs";
import { MEDIA_MAX } from "./talkImages.mjs";

const EMOJI_NAME_RE = /^[A-Za-z0-9_-]{2,32}$/;
const NEW_NAME_RE = /^[a-z0-9_-]+$/;
/** The longest name of a new emoji: Nextcloud keeps 32 characters of a reaction, and toReaction() adds 2. */
export const EMOJI_NAME_MAX = 30;
/** The largest image that "Add" saves. A larger still image in the folder shows as a preview. */
export const EMOJI_MAX_BYTES = 256 * 1024;
const PREVIEW_SIZE = 128; // px
const LIST_TTL = 2 * 60 * 1000;
const MISSING = "The custom emoji folder does not exist in your Nextcloud files.";
const TYPES = { png: "image/png", gif: "image/gif", webp: "image/webp", jpg: "image/jpeg" };

const PROPFIND_LIST =
  '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop>' +
  "<d:getetag/><d:getcontentlength/><oc:fileid/></d:prop></d:propfind>";

/** Why this name cannot be used, or "" when it can. Standard :shortcodes: stay standard emoji. */
export function emojiNameProblem(name, shortcodes, existing) {
  if (!EMOJI_NAME_RE.test(name) || !NEW_NAME_RE.test(name) || name.length > EMOJI_NAME_MAX) {
    return "Use 2 to 30 characters: a to z, 0 to 9, _ and -.";
  }
  if (shortcodes?.has(name)) {
    return `:${name}: is a standard emoji.`;
  }
  if (existing?.has(name)) {
    return `:${name}: already exists.`;
  }
  return "";
}

/**
 * The emoji in a PROPFIND (Depth 1) answer of the folder: name -> {name, file, etag, id, size}. id: the file id in
 * Nextcloud. Other files are ignored.
 */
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
    const id = /<oc:fileid>(\d+)<\/oc:fileid>/.exec(block)?.[1] || "";
    const size = Number(/<d:getcontentlength>(\d+)<\/d:getcontentlength>/.exec(block)?.[1] || 0);
    list.set(name, { name, file, etag, id, size });
  }
  return new Map([...list].sort(([a], [b]) => a.localeCompare(b)));
}

const MESSAGE_SIZE = 64; // px: the image in Talk's web interface
const PREVIEW_URL = "/index.php/core/preview?fileId=";
const PREVIEW_ARGS = `&x=${MESSAGE_SIZE}&y=${MESSAGE_SIZE}&a=1`;
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;
// Images and addresses in a message stay as they are.
const IN_MESSAGE = /!\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/\S+|:([A-Za-z0-9_-]{2,32}):/g;

/**
 * The text for the server: each known ":name:" becomes a Markdown image with the preview of the emoji file. Only people
 * who can open the emoji folder can load it. Not in code.
 */
export function toMessage(text, known, server) {
  const image = (all, name) => {
    const id = known.get(name)?.id;
    return id ? `![:${name}:](${server}${PREVIEW_URL}${id}${PREVIEW_ARGS})` : all;
  };
  return String(text)
    .split(CODE)
    .map((part, i) => (i % 2 ? part : part.replace(IN_MESSAGE, image)))
    .join("");
}

/** A function that gives the text of a message from the server with ":name:" for each image of toMessage(). */
export function messageReader(server) {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const image = `!\\[(:[A-Za-z0-9_-]{2,32}:)\\]\\(${esc(server + PREVIEW_URL)}\\d+${esc(PREVIEW_ARGS)}\\)`;
  const re = new RegExp(image, "g");
  return text => (typeof text === "string" ? text.replace(re, "$1") : text);
}

const REACTION_BASE = "🦩";
const TAG = 0xe0000; // the Unicode tag characters: ASCII + TAG, not visible
const TAG_END = "\u{e007f}";
const REACTION_RE = /^🦩([\u{e0020}-\u{e007e}]+)\u{e007f}$/u;
const shift = (text, by) => String.fromCodePoint(...Array.from(text, c => c.codePointAt(0) + by));

/**
 * The reaction that Talk gets for an emoji. ":name:" becomes a flamingo with the name in tag characters, as in the
 * flag of Scotland: for Nextcloud it is one standard emoji, and other Talk apps show the flamingo.
 */
export function toReaction(emoji) {
  const name = /^:(.*):$/.exec(emoji)?.[1];
  if (name === undefined) {
    return emoji;
  }
  if (!EMOJI_NAME_RE.test(name) || name.length > EMOJI_NAME_MAX) {
    throw new TalkError("client", 0, `the name of a custom emoji in a reaction has 2 to ${EMOJI_NAME_MAX} characters`);
  }
  return REACTION_BASE + shift(name, TAG) + TAG_END;
}

/** The emoji of a reaction from Talk: ":name:" for a custom emoji (toReaction()), else the reaction itself. */
export function fromReaction(reaction) {
  const tags = REACTION_RE.exec(reaction)?.[1];
  const name = tags ? shift(tags, -TAG) : "";
  return EMOJI_NAME_RE.test(name) ? `:${name}:` : reaction;
}

/** An object with a key for each reaction from Talk, with the keys of fromReaction(). */
export const fromReactions = byReaction =>
  Object.fromEntries(Object.entries(byReaction || {}).map(([r, value]) => [fromReaction(r), value]));

/** The custom emoji name in ":name:" (a reaction or a picker value), or "". */
export function customName(value) {
  const name = /^:(.*):$/.exec(String(value))?.[1] || "";
  return EMOJI_NAME_RE.test(name) ? name : "";
}

/** The text split into plain parts and known custom emoji: [{text} | {emoji: name}]. */
export function splitCustomEmoji(text, known) {
  const parts = [];
  let last = 0;
  for (const m of String(text).matchAll(/:([A-Za-z0-9_-]{2,32}):/g)) {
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
  #enabled;
  #media;
  #shortcodes;
  #log;
  #list = null; // {root, at, items, missing}

  /**
   * enabled(): the setting customEmoji. Off: no request to the emoji folder, and no custom emoji in the pickers or in
   * messages (":name:" stays text). folder(): the setting emojiFolder. media: the image cache of the platform.
   * shortcodes(): the gemoji short codes (a custom emoji never takes one of their names). log: the Logger of the
   * account.
   */
  constructor({ client, myId, enabled, folder, media, shortcodes, log }) {
    this.#client = client;
    this.#myId = myId;
    this.#folder = folder;
    this.#enabled = enabled;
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
    return this.#enabled() && Boolean(this.#root());
  }

  /** True when the last load found no custom emoji folder in the user's files. */
  missing() {
    return Boolean(this.#list?.missing && this.#list.root === this.#root());
  }

  /** The last loaded list of the folder (may be empty), for code that cannot wait. Empty when the setting is off. */
  now() {
    const current = this.available() && this.#list?.root === this.#root();
    return current ? this.#list.items : new Map();
  }

  /**
   * name -> {name, file, etag, id, size}. Cached for 2 minutes, also a missing folder (no request for each message or each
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

  /** The text of your message for the server: see toMessage() above. */
  toMessage(text) {
    return toMessage(text, this.now(), this.#client.server);
  }

  #imageKey(item) {
    return `emoji:${this.#client.server}:${this.#root()}/${item.file}:${item.etag}`;
  }

  /** The URL of an emoji image that is in memory now, or "". */
  imageNow(item) {
    return this.#media.peek(this.#imageKey(item));
  }

  /**
   * The URL of the emoji image (media cache; a new etag loads it again). A large still image: the preview of the
   * server. A GIF: the file, because a preview has no animation.
   */
  imageURL(item) {
    const root = this.#root();
    const key = this.#imageKey(item);
    const original = () => this.#client.download(`${root}/${encodeURIComponent(item.file)}`, { maxBytes: MEDIA_MAX });
    return this.#media.url(key, async () => {
      if (item.size <= EMOJI_MAX_BYTES || item.file.endsWith(".gif") || !item.id) {
        return original();
      }
      try {
        return await this.#client.preview(item.id, PREVIEW_SIZE, { maxBytes: MEDIA_MAX });
      } catch (e) {
        if (!(e instanceof TalkError) || e.kind !== "client") {
          throw e;
        }
        return original(); // no preview on this server
      }
    });
  }

  /**
   * Add a custom emoji for everyone who uses the folder. bytes: the prepared image (see app/customEmoji.mjs).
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
