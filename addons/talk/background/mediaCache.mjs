/*
 * The image cache of the add-on pages: images as blob: URLs in memory, at most MAX_BYTES (the least recently used
 * go first). The pages of the add-on show these URLs while the background page runs.
 * Avatars: also "no picture" is kept (Talk's generated SVG avatars are refused), so that the add-on does not ask
 * for them again. disk (background/avatarStore.mjs, optional) keeps the avatars after a restart.
 */
import { IMAGE_TYPES, fetchPublicImage } from "../core/talkImages.mjs";

const MAX_BYTES = 64 * 1024 * 1024;
export const AVATAR_MAX_AGE = 30 * 86400 * 1000;

export function mediaCache({ maxBytes = MAX_BYTES, disk = null } = {}) {
  const entries = new Map(); // key -> {url, blob}; the most recently used last
  const pending = new Map(); // key -> Promise<url>
  const avatars = new Map(); // key -> {at, url: Promise<url>}
  let used = 0;

  const store = (key, bytes, type) => {
    if (!IMAGE_TYPES.has(type)) {
      throw new Error("not an image");
    }
    return storeBlob(key, new Blob([bytes], { type }));
  };

  const storeBlob = (key, blob) => {
    const entry = { url: URL.createObjectURL(blob), blob };
    entries.set(key, entry);
    used += blob.size;
    while (used > maxBytes && entries.size > 1) {
      const [oldKey, old] = entries.entries().next().value;
      entries.delete(oldKey);
      used -= old.blob.size;
      URL.revokeObjectURL(old.url);
    }
    return entry.url;
  };

  /** The blob: URL of an image. load(): Promise<{bytes, type}>. key: unique for the content. */
  function url(key, load) {
    const hit = entries.get(key);
    if (hit) {
      entries.delete(key);
      entries.set(key, hit);
      return Promise.resolve(hit.url);
    }
    if (!pending.has(key)) {
      const p = (async () => {
        const { bytes, type } = await load();
        return store(key, bytes, type);
      })().finally(() => pending.delete(key));
      pending.set(key, p);
    }
    return pending.get(key);
  }

  /** The URL of an avatar, loaded again after maxAgeMs. Rejected when the server has no raster picture. */
  function avatarURL(key, load, maxAgeMs = AVATAR_MAX_AGE) {
    const hit = avatars.get(key);
    if (hit && Date.now() - hit.at <= maxAgeMs && (!hit.done || entries.has(key) || hit.none)) {
      return hit.url;
    }
    const entry = { at: Date.now(), done: false, none: false };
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
        const { bytes, type } = await load();
        if (!IMAGE_TYPES.has(type)) {
          entry.none = true;
          disk?.put(key, entry.at, null);
          throw new Error("not an image");
        }
        const url = store(key, bytes, type);
        disk?.put(key, entry.at, entries.get(key).blob);
        return url;
      } finally {
        entry.done = true;
      }
    })();
    entry.url.catch(() => {
      if (!entry.none) {
        avatars.delete(key); // a network error: try again later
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

  return { url, avatarURL, bytes, fetchPublic: fetchPublicImage };
}
