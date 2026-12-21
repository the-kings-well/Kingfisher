/*
 * Images: the avatars of rooms and people, and the images in messages. The platform keeps them in its image
 * cache (platform.media) and gives the URL that the view can show.
 * ImageService: one for each connection of an account (TalkAccount.images).
 */
import { TalkError, TOKEN_RE, davPath } from "./talkApi.mjs";

export const IMAGE_TYPES = new Set(["image/gif", "image/png", "image/jpeg", "image/webp"]);
export const MEDIA_MAX = 8 * 1024 * 1024;
const AVATAR_MAX = 1024 * 1024;
const USER_AVATAR_AGE = 86400 * 1000; // a user can change the picture at any time (no version in Talk)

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
  #onRoomAvatar;
  #roomAvatars = new Map(); // cache key -> Promise<url>
  #userAvatars = new Map();

  /**
   * media: the image cache of the platform {url(key, load), avatarURL(key, load, maxAge)}. room(token): the room
   * data. localImage(file): the local copy of a picture that you sent, or null. onRoomAvatar(token, url): the
   * avatar of a room is there.
   */
  constructor({ client, myId, media, room, localImage, onRoomAvatar }) {
    this.#client = client;
    this.#myId = myId;
    this.#media = media;
    this.#room = room;
    this.#localImage = localImage;
    this.#onRoomAvatar = onRoomAvatar;
  }

  /** The URL of an image in a message (downloaded from your own Nextcloud, cached locally). */
  messageImage(file, size = 600) {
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
   * a group). Raster images only: Talk's generated SVG avatars are refused, the list then shows initials. Each room
   * once per session.
   */
  roomAvatar(token) {
    const room = this.#room(token);
    if (!room || !TOKEN_RE.test(token)) {
      return Promise.reject(new Error("no room"));
    }
    const key = `avatar:${this.#client.server}:${token}:${room.avatarVersion || ""}`;
    if (!this.#roomAvatars.has(key)) {
      const p = this.#media.avatarURL(key, () =>
        this.#client.roomAvatar(token, { maxBytes: AVATAR_MAX, background: true }),
      );
      p.then(url => this.#onRoomAvatar(token, url)).catch(() => {});
      this.#roomAvatars.set(key, p);
    }
    return this.#roomAvatars.get(key);
  }

  /** The URL of a Nextcloud user's avatar (own server only, raster only). Others: rejected (initials). */
  userAvatar(actorType, actorId) {
    if (actorType !== "users" || !actorId) {
      return Promise.reject(new Error("no avatar"));
    }
    const key = `uavatar:${this.#client.server}:${actorId}`;
    if (!this.#userAvatars.has(key)) {
      const load = () => this.#client.userAvatar(actorId, { maxBytes: AVATAR_MAX, background: true });
      this.#userAvatars.set(key, this.#media.avatarURL(key, load, USER_AVATAR_AGE));
    }
    return this.#userAvatars.get(key);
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
  if (!res.ok || !IMAGE_TYPES.has(type) || Number(res.headers.get("Content-Length") || 0) > maxBytes) {
    throw new Error(`image not available (HTTP ${res.status})`);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > maxBytes) {
    throw new Error("image too large");
  }
  return { bytes, type };
}
