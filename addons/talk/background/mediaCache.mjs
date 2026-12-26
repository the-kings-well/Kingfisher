/*
 * The image cache of the add-on pages: images as blob: URLs in memory, at most MAX_BYTES (the least recently used
 * go first). The pages of the add-on show these URLs while the background page runs.
 * Avatars: also "no picture" is kept (Talk's generated SVG avatars are refused), so that the add-on does not ask
 * for them again. disk (background/avatarStore.mjs, optional) keeps the avatars after a restart.
 */
import { IMAGE_TYPES, fetchPublicImage } from "../core/talkImages.mjs";

const MAX_BYTES = 64 * 1024 * 1024;
export const AVATAR_MAX_AGE = 30 * 86400 * 1000;
export const AVATAR_RETRY_MS = 60 * 1000; // after a network error

/** An image that the pages can show. drawn: the add-on made it (core/talkImages.mjs, emojiIcon). */
const usable = ({ type, drawn }) => IMAGE_TYPES.has(type) || drawn === true;

export function mediaCache({ maxBytes = MAX_BYTES, disk = null } = {}) {
  const entries = new Map(); // key -> {url, blob}; the most recently used last
  const pending = new Map(); // key -> Promise<url>
  const avatars = new Map(); // key -> {at, url: Promise<url>}
  let used = 0;

  /** image: {type} with bytes or a blob (a local file). */
  const store = (key, image) => {
    if (!usable(image)) {
      throw new Error("not an image");
    }
    const { bytes, blob, type } = image;
    return storeBlob(key, new Blob([blob ?? bytes], { type }));
  };

  const drop = key => {
    const old = entries.get(key);
    if (old) {
      entries.delete(key);
      used -= old.blob.size;
      URL.revokeObjectURL(old.url);
    }
  };

  const storeBlob = (key, blob) => {
    drop(key);
    const entry = { url: URL.createObjectURL(blob), blob };
    entries.set(key, entry);
    used += blob.size;
    while (used > maxBytes && entries.size > 1) {
      drop(entries.keys().next().value);
    }
    return entry.url;
  };

  /** The entry of the key, which becomes the most recently used one. */
  const touch = key => {
    const hit = entries.get(key);
    if (hit) {
      entries.delete(key);
      entries.set(key, hit);
    }
    return hit;
  };

  /** The URL of an image that is in memory now, or "". */
  const peek = key => touch(key)?.url || "";

  /** The blob: URL of an image. load(): Promise<{bytes or blob, type}>. key: unique for the content. */
  function url(key, load) {
    const hit = touch(key);
    if (hit) {
      return Promise.resolve(hit.url);
    }
    if (!pending.has(key)) {
      const p = (async () => store(key, await load()))().finally(() => pending.delete(key));
      pending.set(key, p);
    }
    return pending.get(key);
  }

  /**
   * The URL of an avatar, loaded again after maxAgeMs. Rejected when the server has no raster picture, and after a
   * network error (loaded again after AVATAR_RETRY_MS).
   */
  function avatarURL(key, load, maxAgeMs = AVATAR_MAX_AGE) {
    const hit = avatars.get(key);
    const age = Date.now() - hit?.at;
    if (
      hit &&
      age <= (hit.failed ? AVATAR_RETRY_MS : maxAgeMs) &&
      (!hit.done || hit.none || hit.failed || touch(key))
    ) {
      return hit.url;
    }
    const entry = { at: Date.now(), done: false, none: false, failed: false };
    entry.url = (async () => {
      try {
        const saved = await disk?.get(key).catch(() => null);
        if (saved && Date.now() - saved.at <= maxAgeMs) {
          entry.at = saved.at;
          entry.none = !saved.blob;
          if (entry.none) {
            throw new Error("no picture");
          }
          return storeBlob(key, saved.blob);
        }
        const image = await load();
        if (!usable(image)) {
          entry.none = true;
          disk?.put(key, entry.at, null);
          throw new Error("not an image");
        }
        const url = store(key, image);
        disk?.put(key, entry.at, entries.get(key).blob);
        return url;
      } finally {
        entry.done = true;
      }
    })();
    entry.url.catch(() => {
      if (!entry.none) {
        Object.assign(entry, { failed: true, at: Date.now() });
      }
    });
    avatars.set(key, entry);
    return entry.url;
  }

  /** The bytes of a cached image, loaded again only when they are not in the cache. */
  async function bytes(key, load) {
    await pending.get(key)?.catch(() => null);
    const hit = entries.get(key);
    if (hit) {
      return { bytes: new Uint8Array(await hit.blob.arrayBuffer()), type: hit.blob.type };
    }
    return load();
  }

  /** Remove all images, also from the disk. */
  function clear() {
    [...entries.keys()].forEach(drop);
    avatars.clear();
    return disk?.clear();
  }

  return { url, peek, clear, avatarURL, bytes, fetchPublic: fetchPublicImage };
}
