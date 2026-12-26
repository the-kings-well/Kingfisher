/*
 * Images: the avatars of rooms and people, and the images in messages. The platform keeps them in its image
 * cache (platform.media) and gives the URL that the view can show.
 * ImageService: one for each connection of an account (TalkSession.images).
 */
import { TalkError, TOKEN_RE, davPath, readAtMost } from "./talkApi.mjs";
import { oneEmoji } from "./talkStatus.mjs";

export const IMAGE_TYPES = new Set(["image/gif", "image/png", "image/jpeg", "image/webp"]);
export const MEDIA_MAX = 8 * 1024 * 1024;
const AVATAR_MAX = 1024 * 1024;
const EMOJI_SVG_MAX = 4096;
const USER_AVATAR_AGE = 86400 * 1000; // a user can change the picture at any time (no version in Talk)

/**
 * The icon of a room with an emoji. Talk makes it as an SVG: one emoji on one colour. The add-on shows no SVG of the
 * server: it takes only the emoji and the colour, and draws its own. null: another picture.
 * @returns {{bytes: Uint8Array, type: string, drawn: true} | null}
 */
export function emojiIcon({ bytes }) {
  const svg = bytes.length <= EMOJI_SVG_MAX ? new TextDecoder().decode(bytes) : "";
  const colour = /<rect\b[^>]*\sfill="#([0-9a-f]{6})"/i.exec(svg)?.[1];
  const text = /<text\b[^>]*>([^<&]{1,40})<\/text>/.exec(svg)?.[1].trim();
  const emoji = oneEmoji(text);
  if (!colour || !emoji) {
    return null;
  }
  const own =
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" fill="#${colour}"/>` +
    `<text x="64" y="68" font-size="80" text-anchor="middle" dominant-baseline="central">${emoji}</text></svg>`;
  return { bytes: new TextEncoder().encode(own), type: "image/svg+xml", drawn: true };
}

/** The picture files of a message (rich-object parameters of type "file"), for the view. */
export function imagesOf(m) {
  const params = m?.messageParameters && !Array.isArray(m.messageParameters) ? m.messageParameters : {};
  return Object.values(params)
    .filter(p => p && p.type === "file" && IMAGE_TYPES.has(p.mimetype)) // big ones: the preview only (ImageService)
    .map(p => ({
      id: String(p.id),
      name: String(p.name || ""),
      path: String(p.path || ""),
      link: String(p.link || ""),
      etag: String(p.etag || ""),
      mimetype: p.mimetype,
      size: Number(p.size || 0),
      width: Number(p.width || 0),
      height: Number(p.height || 0),
    }));
}

export class ImageService {
  #client;
  #myId;
  #media;
  #room;
  #localImage;

  /**
   * media: the image cache of the platform {url(key, load), avatarURL(key, load, maxAge)}. room(token): the room
   * data. localImage(file): the local copy of a picture that you sent, or null.
   */
  constructor({ client, myId, media, room, localImage }) {
    this.#client = client;
    this.#myId = myId;
    this.#media = media;
    this.#room = room;
    this.#localImage = localImage;
  }

  /**
   * The URL of an image in a message (downloaded from your own Nextcloud, cached locally). A picture on its way has
   * its own source: file.url, or file.blob (the file on your computer).
   */
  messageImage(file, size = 600) {
    if (file.etag === "local") {
      return file.blob
        ? this.#media.url(`local:${file.id}`, async () => ({ blob: file.blob, type: file.mimetype }))
        : file.url
          ? Promise.resolve(file.url)
          : Promise.reject(new Error("no picture"));
    }
    const key = `msg:${this.#client.server}:${file.id}:${file.etag}:${size}`;
    const original = () => this.#client.download(davPath(this.#myId, file.path), { maxBytes: MEDIA_MAX });
    // A preview: 600 px in the bubble (small and fast, also for big screenshots), larger in the picture viewer.
    const preview = () => this.#client.preview(file.id, size, { maxBytes: MEDIA_MAX });
    const retryable = e => e instanceof TalkError && e.kind === "client";
    const small = Number(file.size || 0) <= MEDIA_MAX; // larger files are never downloaded, only previewed
    return this.#media.url(key, async () => {
      const local = this.#localImage(file);
      if (local) {
        return local; // a picture that you just sent from here (a GIF or a sticker): no download
      }
      if (file.mimetype === "image/gif" && file.path && small) {
        // GIFs as they are (a preview is a still image). Not in your files (or moved): the preview.
        try {
          return await original();
        } catch (e) {
          if (!retryable(e)) {
            throw e;
          }
          return preview();
        }
      }
      try {
        return await preview();
      } catch (e) {
        if (!retryable(e) || !file.path || !small) {
          throw e;
        }
        return original(); // no preview on this server: the file itself (at most 8 MB)
      }
    });
  }

  /**
   * The URL of the room's avatar (Talk's own picture: the person's photo in one-to-one rooms, the custom picture of
   * a group), or its emoji. Talk's other SVG icons are refused, the list then shows initials.
   */
  roomAvatar(token) {
    const room = this.#room(token);
    if (!room || !TOKEN_RE.test(token)) {
      return Promise.reject(new Error("no room"));
    }
    const key = `room:${this.#client.server}:${token}:${room.avatarVersion || ""}`;
    return this.#media.avatarURL(key, async () => {
      const image = await this.#client.roomAvatar(token, { maxBytes: AVATAR_MAX, background: true });
      return IMAGE_TYPES.has(image.type) ? image : emojiIcon(image) || image;
    });
  }

  /** The URL of a Nextcloud user's avatar (own server only, raster only). Others: rejected (initials). */
  userAvatar(actorType, actorId) {
    if (actorType !== "users" || !actorId) {
      return Promise.reject(new Error("no avatar"));
    }
    const key = `uavatar:${this.#client.server}:${actorId}`;
    const load = () => this.#client.userAvatar(actorId, { maxBytes: AVATAR_MAX, background: true });
    return this.#media.avatarURL(key, load, USER_AVATAR_AGE);
  }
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
  if (!res.ok || !IMAGE_TYPES.has(type)) {
    throw new Error(`image not available (HTTP ${res.status})`);
  }
  const bytes = await readAtMost(res, maxBytes);
  if (!bytes) {
    throw new Error("image too large");
  }
  return { bytes, type };
}
