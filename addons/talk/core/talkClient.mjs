/*
 * The Nextcloud and Talk endpoints that the add-on uses, as one typed client over the transport (TalkApi). Each
 * request of the add-on goes through a method here.
 * - Each token and message id in a path is checked first (checkToken, checkId): a value can never change a path.
 * - Reading a chat never sets the read marker, never marks notifications as read and never changes the user
 *   status: only setReadMarker() moves the read marker.
 * - The text of each message has ":name:" for a custom emoji (messageReader in talkCustomEmoji.mjs).
 * - The methods give the data of the answer. Errors are TalkError (talkApi.mjs).
 * - opts of the methods: {signal, background}. background: the request waits for a free background slot
 *   (TalkApi._request).
 */
import { fromReactions, messageReader, toReaction } from "./talkCustomEmoji.mjs";
import { CookieJar, ROOM_TYPE, TalkApi, TalkError, TOKEN_RE, checkId, checkToken, userAvatarPath } from "./talkApi.mjs";

const SPREED1 = "/ocs/v2.php/apps/spreed/api/v1";
const SPREED3 = "/ocs/v2.php/apps/spreed/api/v3";
const SPREED4 = "/ocs/v2.php/apps/spreed/api/v4";
const USER_STATUS = "/ocs/v2.php/apps/user_status/api/v1";
const NOTIFICATIONS = "/ocs/v2.php/apps/notifications/api/v2/notifications";
const SHARES = "/ocs/v2.php/apps/files_sharing/api/v1/shares";
const SEARCH_PROVIDERS = "/ocs/v2.php/search/providers";
const GIPHY_TRENDING = "/ocs/v2.php/apps/integration_giphy/api/v1/gifs/trending";
const UPCOMING_EVENTS = "/ocs/v2.php/apps/dav/api/v1/events/upcoming";
const PROVIDER_RE = /^[A-Za-z0-9_-]{1,64}$/;
// A chat read never moves the read marker or the user status (see the module header).
const QUIET_READ = { setReadMarker: 0, markNotificationsAsRead: 0, noStatusUpdate: 1 };

const list = data => (Array.isArray(data) ? data : []);
const pick = ({ signal, background = false, limit } = {}) => ({ signal, background, limit });
const LONG_POLL_LIMIT_MS = 90 * 1000; // the server answers a long poll after 30 s at the latest

export class TalkClient {
  /** sessionFetch: the transport of the call requests, timers: for the time limits (see TalkApi). */
  constructor({ server, user, password, sessionFetch = null, timers }) {
    this.api = new TalkApi(server, user, password, { sessionFetch, timers });
    this.server = this.api.server;
    this._text = messageReader(this.server);
  }

  /** A message from the server, also its parent, with the text of _text(). */
  _message(m) {
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      return m;
    }
    const parent = m.parent ? { parent: this._message(m.parent) } : {};
    return { ...m, message: this._text(m.message), ...parent };
  }

  _room(room) {
    return room?.lastMessage ? { ...room, lastMessage: this._message(room.lastMessage) } : room;
  }

  /** The number of requests that wait for an answer now. */
  get open() {
    return this.api.open;
  }

  async _get(path, query, opts) {
    return (await this.api.ocs("GET", path, { query, ...pick(opts) })).data;
  }

  // --- the user and the server

  user(opts) {
    return this._get("/ocs/v2.php/cloud/user", undefined, opts);
  }

  capabilities(opts) {
    return this._get("/ocs/v2.php/cloud/capabilities", undefined, opts);
  }

  /** Talk makes the "Note to self" room when it does not exist. */
  noteToSelf(opts) {
    return this._get(`${SPREED4}/room/note-to-self`, { noStatusUpdate: 1 }, opts);
  }

  /** Nextcloud's user search for a new conversation: [{id, label, source}]. */
  async searchUsers(search, opts) {
    const query = { search, itemType: "call", itemId: "new", "shareTypes[]": 0, limit: 10 };
    return list(await this._get("/ocs/v2.php/core/autocomplete/get", query, opts));
  }

  async notifications(opts) {
    return this._get(NOTIFICATIONS, undefined, opts);
  }

  // --- rooms

  /**
   * The room list. modifiedSince: only the rooms changed since then. includeStatus: with the partners' user status.
   *
   * @returns {Promise<{rooms: object[], modifiedBefore: string|null}>} modifiedBefore: the next modifiedSince.
   */
  async rooms({ modifiedSince = null, includeStatus = false, ...opts } = {}) {
    const query = { noStatusUpdate: 1 };
    if (includeStatus) {
      query.includeStatus = 1;
    }
    if (modifiedSince) {
      query.modifiedSince = modifiedSince;
    }
    const res = await this.api.ocs("GET", `${SPREED4}/room`, { query, ...pick(opts) });
    return {
      rooms: list(res.data).map(r => this._room(r)),
      modifiedBefore: res.headers.get("X-Nextcloud-Talk-Modified-Before"),
    };
  }

  async participants(token, { includeStatus = false, ...opts } = {}) {
    const query = includeStatus ? { includeStatus: "true" } : undefined;
    return list(await this._get(`${SPREED4}/room/${checkToken(token)}/participants`, query, opts));
  }

  /** The one-to-one room with a user: Talk makes it when it does not exist. Sends no message. */
  async createDirectRoom(userId) {
    const body = { roomType: ROOM_TYPE.ONE_TO_ONE, invite: String(userId) };
    const room = (await this.api.ocs("POST", `${SPREED4}/room`, { body })).data;
    if (!room || !TOKEN_RE.test(String(room.token))) {
      throw new TalkError("client", 0, "unexpected answer from the server");
    }
    return this._room(room);
  }

  async setFavorite(token, on) {
    await this.api.ocs(on ? "POST" : "DELETE", `${SPREED4}/room/${checkToken(token)}/favorite`);
  }

  /** The next calendar events whose location has the link of the room: {events: [...]}. */
  upcomingEvents(token, opts) {
    return this._get(UPCOMING_EVENTS, { location: `/call/${checkToken(token)}` }, opts);
  }

  // --- chat

  /**
   * Messages before a message id (0: the newest), newest first.
   *
   * @returns {Promise<object[]>}
   */
  async history(token, { before = 0, limit, threadId = 0, ...opts } = {}) {
    const query = { lookIntoFuture: 0, limit, ...QUIET_READ };
    if (before) {
      query.lastKnownMessageId = checkId(before);
    }
    if (threadId) {
      query.threadId = checkId(threadId);
    }
    return this._chat(token, query, opts);
  }

  /**
   * Messages after a message id, oldest first. timeout (s): wait up to this long for a new message (long poll).
   *
   * @returns {Promise<object[]>}
   */
  newMessages(token, { since, limit, timeout = 0, ...opts } = {}) {
    const query = { lookIntoFuture: 1, lastKnownMessageId: since, limit, timeout, ...QUIET_READ };
    return this._chat(token, query, { ...opts, limit: timeout ? LONG_POLL_LIMIT_MS : undefined });
  }

  async _chat(token, query, opts) {
    const res = await this.api.ocs("GET", `${SPREED1}/chat/${checkToken(token)}`, { query, ...pick(opts) });
    return res.status === 304 ? [] : list(res.data).map(m => this._message(m));
  }

  /** Post a message. Gives the posted message. */
  async post(token, { message, referenceId, threadId = 0, replyTo = 0 }) {
    const body = { message, referenceId };
    if (threadId) {
      body.threadId = checkId(threadId);
    }
    if (replyTo) {
      body.replyTo = checkId(replyTo);
    }
    return this._message((await this.api.ocs("POST", `${SPREED1}/chat/${checkToken(token)}`, { body })).data);
  }

  /** Gives the system message of the edit ({parent}: the message with the new text). */
  async edit(token, id, message) {
    const path = `${SPREED1}/chat/${checkToken(token)}/${checkId(id)}`;
    return this._message((await this.api.ocs("PUT", path, { body: { message } })).data);
  }

  /** Gives the system message of the deletion ({parent}: the deleted message). */
  async deleteMessage(token, id) {
    const path = `${SPREED1}/chat/${checkToken(token)}/${checkId(id)}`;
    return this._message((await this.api.ocs("DELETE", path)).data);
  }

  async setReadMarker(token, id) {
    await this.api.ocs("POST", `${SPREED1}/chat/${checkToken(token)}/read`, { body: { lastReadMessage: checkId(id) } });
  }

  /** Who you can mention: [{id, label, source, mentionId}]. */
  async mentions(token, { search, limit, threadId = 0, ...opts }) {
    const query = { search, limit, includeStatus: 0 };
    if (threadId) {
      query.threadId = checkId(threadId);
    }
    return list(await this._get(`${SPREED1}/chat/${checkToken(token)}/mentions`, query, opts));
  }

  // --- reactions

  /** Add (on) or remove a reaction (an emoji or ":name:"). Gives all reactions of the message: {emoji: [actor, ...]}. */
  async react(token, id, emoji, on) {
    const path = `${SPREED1}/reaction/${checkToken(token)}/${checkId(id)}`;
    const reaction = toReaction(emoji);
    const res = on
      ? await this.api.ocs("POST", path, { body: { reaction } })
      : await this.api.ocs("DELETE", path, { query: { reaction } });
    return fromReactions(res.data);
  }

  /** The people who reacted with one emoji: {emoji: [actor, ...]}. */
  async reactors(token, id, emoji, opts) {
    const path = `${SPREED1}/reaction/${checkToken(token)}/${checkId(id)}`;
    return fromReactions(await this._get(path, { reaction: toReaction(emoji) }, opts));
  }

  // --- your user status

  ownStatus(opts) {
    return this._get(`${USER_STATUS}/user_status`, undefined, opts);
  }

  /** The status from before an automatic status (call, meeting, out of office). 404: none. */
  savedStatus(userId, opts) {
    return this._get(`${USER_STATUS}/statuses/_${encodeURIComponent(userId)}`, undefined, opts);
  }

  async predefinedStatuses(opts) {
    return list(await this._get(`${USER_STATUS}/predefined_statuses`, undefined, opts));
  }

  async _status(method, path, body, opts) {
    return (await this.api.ocs(method, USER_STATUS + path, { body, ...pick(opts) })).data;
  }

  setStatusType(statusType, opts) {
    return this._status("PUT", "/user_status/status", { statusType }, opts);
  }

  setPredefinedMessage(messageId, clearAt, opts) {
    return this._status("PUT", "/user_status/message/predefined", { messageId, clearAt }, opts);
  }

  setCustomMessage({ statusIcon, message, clearAt }, opts) {
    return this._status("PUT", "/user_status/message/custom", { statusIcon, message, clearAt }, opts);
  }

  clearMessage(opts) {
    return this._status("DELETE", "/user_status/message", undefined, opts);
  }

  /** Back to the saved status of the automatic status messageId. */
  revertStatus(messageId, opts) {
    return this._status("DELETE", `/user_status/revert/${encodeURIComponent(messageId)}`, undefined, opts);
  }

  /** online or away. Gives your status, or null when the server sends none. */
  async heartbeat(status, opts) {
    const res = await this.api.ocs("PUT", `${USER_STATUS}/heartbeat`, { body: { status }, ...pick(opts) });
    return res.status === 200 ? res.data : null;
  }

  // --- unified search (the GIFs of the Nextcloud app integration_giphy)

  async searchProviders(opts) {
    return list(await this._get(SEARCH_PROVIDERS, undefined, opts));
  }

  search(provider, query, opts) {
    if (!PROVIDER_RE.test(String(provider))) {
      throw new TalkError("client", 0, "Refused: invalid search provider.");
    }
    return this._get(`${SEARCH_PROVIDERS}/${provider}/search`, query, opts);
  }

  giphyTrending(query, opts) {
    return this._get(GIPHY_TRENDING, query, opts);
  }

  // --- files: shares, WebDAV (talkApi.dav and emojiDav limit the paths), downloads

  /** Share a file of yours into a room: Talk shows it as a message. */
  async shareIntoRoom(token, path, { talkMetaData, referenceId = "" }) {
    const body = { shareType: 10, shareWith: checkToken(token), path, talkMetaData };
    if (referenceId) {
      body.referenceId = referenceId;
    }
    await this.api.ocs("POST", SHARES, { body });
  }

  async sharesOf(path, opts) {
    return list(await this._get(SHARES, { path }, opts));
  }

  /** WebDAV PROPFIND (Depth 0), MKCOL or PUT below root, the attachment folder. Gives {status, text}. */
  dav(method, path, root, opts) {
    return this.api.dav(method, path, root, opts);
  }

  /** WebDAV in the custom emoji folder root. Gives {status, text}. */
  emojiDav(method, path, root, opts) {
    return this.api.emojiDav(method, path, root, opts);
  }

  /** A file of yours (WebDAV path) or a GIF of the server. Gives {bytes, type}. */
  download(path, opts) {
    return this.api.fetchFile(path, opts);
  }

  /** A preview image of a file, at most size × size pixels. */
  preview(fileId, size, opts) {
    const query = { fileId, x: size, y: size, a: 1, mimeFallback: 0 };
    return this.api.fetchFile("/index.php/core/preview", { ...opts, query });
  }

  roomAvatar(token, opts) {
    return this.api.fetchFile(`${SPREED1}/room/${checkToken(token)}/avatar`, opts);
  }

  userAvatar(userId, opts) {
    return this.api.fetchFile(userAvatarPath(userId), opts);
  }

  // --- calls

  /** The requests of one call: a Nextcloud session of its own (a new CookieJar). */
  callRequests(token) {
    return new CallRequests(this.api, checkToken(token));
  }
}

/**
 * The requests of one call in one room. Talk keeps the call session in a Nextcloud session: every request here
 * sends the cookies of this jar, and no other request does.
 */
export class CallRequests {
  constructor(api, token) {
    this._api = api;
    this.token = token;
    this.jar = new CookieJar();
  }

  async _ocs(method, path, opts = {}) {
    return (await this._api.ocs(method, path, { ...opts, jar: this.jar })).data;
  }

  /** Join the room with a new session. Gives {sessionId, ...}. */
  joinRoom() {
    return this._ocs("POST", `${SPREED4}/room/${this.token}/participants/active`, { body: { force: true } });
  }

  leaveRoom() {
    return this._ocs("DELETE", `${SPREED4}/room/${this.token}/participants/active`);
  }

  async signalingSettings() {
    return (await this._ocs("GET", `${SPREED3}/signaling/settings`, { query: { token: this.token } })) || {};
  }

  /** body: {flags, silent, recordingConsent}. */
  joinCall(body) {
    return this._ocs("POST", `${SPREED4}/call/${this.token}`, { body });
  }

  setCallFlags(flags) {
    return this._ocs("PUT", `${SPREED4}/call/${this.token}`, { body: { flags } });
  }

  leaveCall() {
    return this._ocs("DELETE", `${SPREED4}/call/${this.token}`);
  }

  async participants() {
    return list(await this._ocs("GET", `${SPREED4}/room/${this.token}/participants`));
  }

  /** Talk's own signaling: wait for the next messages. */
  async pollSignaling({ signal } = {}) {
    return list(await this._ocs("GET", `${SPREED3}/signaling/${this.token}`, { signal, limit: LONG_POLL_LIMIT_MS }));
  }

  /** messages: the JSON text of the message batch. */
  async sendSignaling(messages) {
    await this._ocs("POST", `${SPREED3}/signaling/${this.token}`, { body: { messages } });
  }

  /** Forget the session cookies. */
  clear() {
    this.jar.clear();
  }
}
