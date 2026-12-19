/*
 * Local cache for images shown in Talk conversations and in the GIF/sticker picker.
 *
 * Why files: the chat view (chrome://chat/content/conv.html) has the policy "default-src chrome:", so it can
 * only show images from chrome: URLs. The add-on maps chrome://nctalkmedia/content/ to the folder
 * <profile>/nctalk-media (api/implementation.js) and writes downloaded images there.
 * The folder is emptied when the add-on starts and stops, and it never holds more than MAX_BYTES.
 * Exception: the sub-folder "avatars" (pictures of people and rooms, never chat images) stays between starts,
 * so the chat list shows them at once. It holds at most AVATAR_MAX_BYTES, entries older than 30 days go. It also
 * keeps "no picture" (Talk's generated SVG avatars are refused), so that each start does not ask for them again.
 * Files are named by a hash of their source, never by the original name.
 */
import { setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { IMAGE_TYPES, MEDIA_MAX } from "../core/talkImages.mjs";

export { IMAGE_TYPES, MEDIA_MAX };

export const MEDIA_DIR_NAME = "nctalk-media";
const MAX_BYTES = 150 * 1024 * 1024;
const EXT = { "image/gif": "gif", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

const entries = new Map(); // key -> {name, size, url}
const pending = new Map(); // key -> Promise<url>
let used = 0;

export function mediaDir() {
  return PathUtils.join(PathUtils.profileDir, MEDIA_DIR_NAME);
}

const AVATAR_DIR = "avatars";
const AVATAR_INDEX = "index.json";
const AVATAR_MAX_BYTES = 20 * 1024 * 1024;
const AVATAR_MAX_AGE = 30 * 86400 * 1000;

/** Empty the cache folder, except the avatars. */
export async function clearMedia() {
  entries.clear();
  pending.clear();
  used = 0;
  await IOUtils.makeDirectory(mediaDir(), { ignoreExisting: true });
  for (const path of await IOUtils.getChildren(mediaDir())) {
    if (PathUtils.filename(path) !== AVATAR_DIR) {
      await IOUtils.remove(path, { recursive: true, ignoreAbsent: true });
    }
  }
}

// --- avatars (persistent) ---
let avIndex = null; // Promise<{hash: {ext, at, size}}>
const avMem = new Map(); // key -> Promise<url>
let avSaveTimer = null;

function avatarDir() {
  return PathUtils.join(mediaDir(), AVATAR_DIR);
}

function loadAvIndex() {
  avIndex ||= IOUtils.readJSON(PathUtils.join(avatarDir(), AVATAR_INDEX))
    .then(j => (j && typeof j === "object" && !Array.isArray(j) ? j : {}))
    .catch(() => ({}));
  return avIndex;
}

function saveAvIndexSoon(index) {
  if (avSaveTimer) {
    return;
  }
  avSaveTimer = setTimeout(() => {
    avSaveTimer = null;
    IOUtils.writeJSON(PathUtils.join(avatarDir(), AVATAR_INDEX), index, {
      tmpPath: PathUtils.join(avatarDir(), "index.tmp"),
    }).catch(() => {});
  }, 2000);
}

/** Remove entries older than 30 days, then the oldest until the folder holds at most AVATAR_MAX_BYTES. */
function pruneAvatars(index, now = Date.now()) {
  const list = Object.entries(index).sort((a, b) => a[1].at - b[1].at);
  let total = list.reduce((n, [, e]) => n + (e.size || 0), 0);
  for (const [h, e] of list) {
    if (now - e.at <= AVATAR_MAX_AGE && total <= AVATAR_MAX_BYTES) {
      break;
    }
    delete index[h];
    total -= e.size || 0;
    if (e.ext) {
      IOUtils.remove(PathUtils.join(avatarDir(), `${h}.${e.ext}`), { ignoreAbsent: true }).catch(() => {});
    }
  }
}

/**
 * chrome:// URL of an avatar, from the persistent cache if it is younger than maxAgeMs. Rejected when the server
 * has no raster picture, also from the cache. Room avatars: the key holds the avatar version, so a new picture has a
 * new key.
 */
export function avatarURL(key, load, maxAgeMs = AVATAR_MAX_AGE) {
  if (avMem.has(key)) {
    return avMem.get(key);
  }
  const p = (async () => {
    const index = await loadAvIndex();
    const h = await hashName(key);
    const hit = index[h];
    const path = hit?.ext && PathUtils.join(avatarDir(), `${h}.${hit.ext}`);
    if (hit && Date.now() - hit.at <= maxAgeMs) {
      if (!hit.ext) {
        throw new Error("not an image");
      }
      if (await IOUtils.exists(path)) {
        return `chrome://nctalkmedia/content/${AVATAR_DIR}/${h}.${hit.ext}`;
      }
    }
    const { bytes, type } = await load();
    const ext = EXT[type];
    if (!ext) {
      index[h] = { at: Date.now(), size: 0 }; // no picture: no request for it at the next start
      saveAvIndexSoon(index);
      throw new Error("not an image");
    }
    await IOUtils.makeDirectory(avatarDir(), { ignoreExisting: true, createAncestors: true });
    await IOUtils.write(PathUtils.join(avatarDir(), `${h}.${ext}`), bytes);
    if (path && hit.ext !== ext) {
      IOUtils.remove(path, { ignoreAbsent: true }).catch(() => {});
    }
    index[h] = { ext, at: Date.now(), size: bytes.length };
    pruneAvatars(index);
    saveAvIndexSoon(index);
    return `chrome://nctalkmedia/content/${AVATAR_DIR}/${h}.${ext}`;
  })();
  avMem.set(key, p);
  p.catch(() => avMem.delete(key)); // a failed load may be tried again later (the caller keeps its own result)
  return p;
}

async function hashName(key) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(d).slice(0, 16), b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * chrome:// URL of a cached image. `load` downloads it: () => Promise<{bytes, type}>.
 *
 * @param {string} key - unique for the content (server + file id + etag, or library path + size)
 */
export function mediaURL(key, load) {
  const hit = entries.get(key);
  if (hit) {
    entries.delete(key);
    entries.set(key, hit); // most recently used last
    return Promise.resolve(hit.url);
  }
  if (pending.has(key)) {
    return pending.get(key);
  }
  const p = (async () => {
    const { bytes, type } = await load();
    const ext = EXT[type];
    if (!ext) {
      throw new Error("not an image");
    }
    const name = `${await hashName(key)}.${ext}`;
    await IOUtils.makeDirectory(mediaDir(), { ignoreExisting: true });
    await IOUtils.write(PathUtils.join(mediaDir(), name), bytes);
    const entry = { name, size: bytes.length, url: `chrome://nctalkmedia/content/${name}` };
    entries.set(key, entry);
    used += entry.size;
    while (used > MAX_BYTES && entries.size > 1) {
      const [oldKey, old] = entries.entries().next().value;
      entries.delete(oldKey);
      used -= old.size;
      IOUtils.remove(PathUtils.join(mediaDir(), old.name), { ignoreAbsent: true }).catch(() => {});
    }
    return entry.url;
  })().finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

/**
 * The bytes of a cached image (mediaURL), loaded again only when they are not in the cache. A GIF or sticker that
 * the picker shows is in the cache: sending it then needs no second download.
 *
 * @returns {Promise<{bytes: Uint8Array, type: string}>}
 */
export async function mediaBytes(key, load) {
  await pending.get(key)?.catch(() => null);
  const hit = entries.get(key);
  if (hit) {
    try {
      const bytes = await IOUtils.read(PathUtils.join(mediaDir(), hit.name));
      const ext = hit.name.split(".").pop();
      return { bytes, type: Object.keys(EXT).find(t => EXT[t] === ext) };
    } catch (e) {
      // removed meanwhile (cache full): load again
    }
  }
  return load();
}

/**
 * Download an image from a public service (Google stickers, GIPHY). No cookies, no credentials, no referrer,
 * no redirect to another host, at most maxBytes, and only image types.
 *
 * @returns {Promise<{bytes: Uint8Array, type: string}>}
 */
export async function fetchPublicImage(url, maxBytes = 2 * 1024 * 1024) {
  const u = new URL(url);
  if (u.protocol !== "https:") {
    throw new Error("not https");
  }
  const res = await fetch(u, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    redirect: "error",
  });
  const type = (res.headers.get("Content-Type") || "").split(";")[0].trim();
  if (!res.ok || !IMAGE_TYPES.has(type) || Number(res.headers.get("Content-Length") || 0) > maxBytes) {
    throw new Error(`image not available (HTTP ${res.status})`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > maxBytes) {
    throw new Error("image too large");
  }
  return { bytes, type };
}
