/*
 * The image cache of the add-on pages: images as blob: URLs in memory, at most MAX_BYTES (the least recently used
 * go first). The pages of the add-on show these URLs while the background page runs.
 * Avatars: also "no picture" is kept (Talk's generated SVG avatars are refused), so that the add-on does not ask
 * for them again in the same session.
 */
import { IMAGE_TYPES, fetchPublicImage } from "../core/talkImages.mjs";

const MAX_BYTES = 64 * 1024 * 1024;
const AVATAR_MAX_AGE = 30 * 86400 * 1000;

export function mediaCache({ maxBytes = MAX_BYTES } = {}) {
  const entries = new Map(); // key -> {url, blob}; the most recently used last
  const pending = new Map(); // key -> Promise<url>
  const avatars = new Map(); // key -> {at, url: Promise<url>}
  let used = 0;

  const store = (key, bytes, type) => {
    if (!IMAGE_TYPES.has(type)) {
      throw new Error("not an image");
    }
    const blob = new Blob([bytes], { type });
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
        const { bytes, type } = await load();
        if (!IMAGE_TYPES.has(type)) {
          entry.none = true;
          throw new Error("not an image");
        }
        return store(key, bytes, type);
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
