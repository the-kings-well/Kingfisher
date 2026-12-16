/*
 * Avatars of rooms and people, and images in messages (cached, see talkMedia).
 * Methods of TalkAccount (talkAccount.sys.mjs), mixed in with Object.assign.
 */
import { ROOM_TYPE as T, TalkError, TOKEN_RE, davPath, userAvatarPath } from "./talkApi.sys.mjs";
import { MEDIA_MAX, avatarURL, mediaURL } from "./talkMedia.sys.mjs";

export const AvatarMethods = {
  /** chrome:// URL of an image in a message (downloaded from your own Nextcloud, cached locally). */
  _imageFor(file, size = 600) {
    const key = `msg:${this._server}:${file.id}:${file.etag}:${size}`;
    const original = () => this._api.fetchFile(davPath(this._myId, file.path), { maxBytes: MEDIA_MAX });
    // A preview: 600 px in the bubble (small and fast, also for big screenshots), larger in the picture viewer.
    const preview = () =>
      this._api.fetchFile("/index.php/core/preview", {
        maxBytes: MEDIA_MAX,
        query: { fileId: file.id, x: size, y: size, a: 1, mimeFallback: 0 },
      });
    const retryable = e => e instanceof TalkError && e.kind === "client";
    const small = Number(file.size || 0) <= MEDIA_MAX; // larger files are never downloaded, only previewed
    return mediaURL(key, async () => {
      const local = this._localImage?.(file);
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
  },

  /**
   * chrome:// URL of the room's avatar (Talk's own picture: the person's photo in one-to-one rooms, the custom
   * picture of a group). Raster images only: Talk's generated SVG avatars are refused, the list then shows
   * initials. At most 2 downloads at a time, each room once per session.
   */
  _avatarFor(token) {
    const room = this._rooms.get(token);
    if (!room || !TOKEN_RE.test(token) || !this._api) {
      return Promise.reject(new Error("no room"));
    }
    const key = `avatar:${this._server}:${token}:${room.avatarVersion || ""}`;
    this._avatars ||= new Map();
    if (!this._avatars.has(key)) {
      const p = avatarURL(key, () =>
        this._api.fetchFile(`/ocs/v2.php/apps/spreed/api/v1/room/${token}/avatar`, {
          maxBytes: 1024 * 1024,
          background: true,
        }),
      );
      // The header of the conversation (Thunderbird's #conv-top-info) shows convIconFilename.
      p.then(url => {
        for (const c of this._convsOf(token)) {
          if (c._room?.type !== T.NOTE_TO_SELF && c.convIconFilename !== url) {
            c.convIconFilename = url;
          }
        }
      }).catch(() => {});
      this._avatars.set(key, p);
    }
    return this._avatars.get(key);
  },

  /** chrome:// URL of a Nextcloud user's avatar (own server only, raster only). Others: rejected (initials). */
  _userAvatar(actorType, actorId) {
    if (actorType !== "users" || !actorId || !this._api) {
      return Promise.reject(new Error("no avatar"));
    }
    const key = `uavatar:${this._server}:${actorId}`;
    this._uavatars ||= new Map();
    if (!this._uavatars.has(key)) {
      this._uavatars.set(
        key,
        // A user can change the picture at any time (no version in Talk): kept for 24 hours.
        avatarURL(
          key,
          () => this._api.fetchFile(userAvatarPath(actorId), { maxBytes: 1024 * 1024, background: true }),
          86400 * 1000,
        ),
      );
    }
    return this._uavatars.get(key);
  },
};
