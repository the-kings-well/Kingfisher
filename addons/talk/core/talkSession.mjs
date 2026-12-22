/*
 * The Talk login of the add-on: the connection to the server with its services, the reconnect after an error, and
 * the alerts and the unread count from the room list. The background page has one session; the pages use it.
 *
 * - settings.get(name): the value of an option (the organisation value where there is one). The login is
 *   "server", "user" and "password".
 * - store: {load(), save(text)}, the saved state of the sync.
 * - platform: the platform object (background/platformWeb.mjs).
 * - emojiData(): the emoji data (core/talkEmojiData.mjs), for the :shortcodes:.
 *
 * The conversations that the Talk page opens (core/talkConversation.mjs) get the messages of their room. Their
 * history loads when you open them; the room list gives the list, the unread counts and the alerts. A thread has
 * its own conversation (key "token/threadId"): it opens with "Open thread", or when a new reply comes in a room
 * that the page opened. The list shows it under its room.
 *
 * Events (on(type, fn), the function that it returns removes the handler):
 * - state (state): "offline", "connecting", "connected" or "error". session.error is {kind, message} then.
 * - rooms (): the room list changed (also a title, a favourite, a read marker, the order or a thread).
 * - alert (alert): a new message for you (core/talkAlerts.mjs newMessageAlert).
 * - own-status (): your Nextcloud status changed.
 * - calls (token): the call state of a room changed (a call, the ringing, your microphone in the call).
 * - participants (token): the participant list of a group room changed (participantsOf).
 */
import { ROOM_TYPE as T, TOKEN_RE, TalkError, normalizeServer } from "./talkApi.mjs";
import { TalkClient } from "./talkClient.mjs";
import { TalkSync, isOneToOne, isThreadReply, lastIdOf, sameId } from "./talkSync.mjs";
import { Conversation } from "./talkConversation.mjs";
import { Emitter } from "./talkEmitter.mjs";
import { CallService } from "./talkCall.mjs";
import { MIN_CHARS, directRoomOf, suggestions } from "./talkJoin.mjs";
import * as fmt from "./talkFormat.mjs";
import { EventService } from "./talkEvents.mjs";
import { MentionService } from "./talkMentions.mjs";
import { FileService, libraryFolderOf } from "./talkFiles.mjs";
import { EmojiService } from "./talkCustomEmoji.mjs";
import { GifService } from "./talkGifs.mjs";
import { StickerService } from "./talkStickers.mjs";
import { ImageService } from "./talkImages.mjs";
import { StatusService } from "./talkStatus.mjs";
import { PushService } from "./talkPush.mjs";
import { newMessageAlert, roomMark, unreadCount } from "./talkAlerts.mjs";

// The waits before each new try after a network or server error (s), as Thunderbird's chat accounts.
export const RECONNECT_S = [1, 5, 30, 60, 90, 300, 600, 1200, 3600];
// Errors after which the session tries again. The others need a change of the settings.
const RETRY_KINDS = new Set(["network", "server"]);
const ROOMS_EVENT_MS = 50; // one rooms event for the room-changed events of one answer
const HISTORY_MAX = 1000;

/** The room token of a conversation key ("token" or "token/threadId"). */
const tokenOf = key => String(key || "").split("/")[0];

export class TalkSession extends Emitter {
  state = "offline";
  /** {kind, message} of the last error, or null. */
  error = null;
  myId = "";
  myName = "";
  features = new Set();
  client = null;
  shortcodes = null;
  /** The services of the connection. Undefined before the first connect. */
  events;
  mentions;
  files;
  emoji;
  gifs;
  stickers;
  images;
  userStatus;
  push;
  /** The sync lives as long as the session. */
  sync;
  /** The calls live as long as the session: a call goes on through a reconnect. */
  calls;

  #settings;
  #platform;
  #log;
  #emojiData;
  #account = ""; // the server and login name of the data in memory
  #abort = null;
  #wanted = false;
  #retries = 0;
  #retryTimer = null;
  #roomsTimer = null;
  #marks = new Map(); // token -> roomMark of the last answer
  #open = new Set(); // tokens of the conversations that a page shows (they get the catch-up)
  #active = null; // the conversation in use (it gets the long poll)
  #convs = new Map(); // key -> Conversation
  #audience = new Map(); // token -> {count, guests, federated}, from the participants of a group
  #msgTimes = new Map(); // token -> time (s) of the newest message seen in this session
  #confirmedRooms = new Set(); // public rooms that you confirmed a send to
  #kept = new Set(); // one-to-one rooms that the participants pane added to your favourites: listed

  constructor({ settings, store, platform, log, emojiData = null }) {
    super((type, e) => log.error(`${type} handler`, e));
    this.#settings = settings;
    this.#platform = platform;
    this.#log = log;
    this.#emojiData = emojiData;
    this.sync = new TalkSync({
      store,
      platform,
      log,
      pollSeconds: () => this.#int("pollSeconds"),
      participantStatus: () => !!this.userStatus?.on,
      active: () => this.#active,
      inUse: token => !!token && token === this.#active,
      openTokens: () => [...this.#open],
      pushConnected: () => !!this.push?.connected,
      fetchPushed: token => this.#open.has(token),
    });
    this.sync.on("room-list", (rooms, { full, initial }) => this.#onRoomList(rooms, full, initial));
    this.sync.on("room-changed", (room, { initial, changed }) => this.#onRoom(room, initial, changed));
    this.sync.on("message", (room, m, extra) => this.#route(room, m, extra));
    this.sync.on("message-changed", (token, parent) => this.#convsOf(token).forEach(c => c.updateFromParent(parent)));
    this.sync.on("participants", (token, list) => this.#setAudience(token, list));
    this.sync.on("tick", () => this.userStatus?.tick());
    this.sync.on("error", e => this.#fail(e));
    this.calls = new CallService({
      rooms: token => this.rooms.get(token),
      sendMode: () => this.#settings.get("sendMode"),
      platform,
      log: log.child("call"),
      onChange: token => this.emit("calls", token),
    });
  }

  /** token -> room data of the last room list. */
  get rooms() {
    return this.sync.rooms;
  }

  /** The login is complete: server, user and password. */
  get configured() {
    return !!normalizeServer(this.#settings.get("server")) && !!this.#settings.get("user") && !!this.#password();
  }

  /** The address of the server, or "". */
  get server() {
    return this.client?.server || "";
  }

  /** The number for the badge (core/talkAlerts.mjs). */
  get unread() {
    return unreadCount(this.rooms.values(), room => this.shows(room));
  }

  /** False for a room that the add-on hides (the Talk updates conversation, by the option). */
  shows(room) {
    return room?.type !== T.CHANGELOG || !!this.#settings.get("showChangelog");
  }

  #int(name) {
    return Number(this.#settings.get(name)) || 0;
  }

  get log() {
    return this.#log;
  }

  get platform() {
    return this.#platform;
  }

  get connected() {
    return this.state === "connected";
  }

  /** The value of an option. */
  setting(name) {
    return this.#settings.get(name);
  }

  /**
   * Settings changed. The session reads most of them when it needs them. The running connection must act on these: your
   * online status, and the custom emoji ("emoji" event: the messages on screen show them again).
   */
  async settingsChanged(names) {
    if (!this.connected) {
      return;
    }
    if (names.includes("reportPresence")) {
      this.userStatus.presenceChanged();
    }
    if (names.includes("customEmoji") || names.includes("emojiFolder")) {
      if (this.emoji.available()) {
        await this.emoji.list(true).catch(e => this.#log.warn("custom emoji", e));
      }
      this.emit("emoji");
    }
  }

  /** The number of messages that a conversation shows when it opens. */
  historyCount() {
    return Math.min(Math.max(this.#int("historyCount") || 100, 1), HISTORY_MAX);
  }

  #password() {
    return this.#settings.get("password");
  }

  #setState(state) {
    if (this.state !== state) {
      this.state = state;
      this.emit("state", state);
    }
  }

  // --- the conversations that the pages show ---

  /** A page shows the conversation (token): it gets the catch-up of edits and reactions. */
  watch(token) {
    this.#open.add(token);
  }

  /** The page no longer shows the conversation (its key: a room, or a thread of it). */
  unwatch(key) {
    const token = tokenOf(key);
    this.#open.delete(token);
    if (this.#active === token) {
      this.setActive(null);
    }
  }

  /** The conversation in use (it gets the long poll), or null. */
  setActive(token) {
    this.#active = token || null;
    this.sync.longPoll();
  }

  /** The conversation of a room (or of a thread: key "token/threadId"), or undefined. */
  conversation(key) {
    return this.#convs.get(key);
  }

  #convsOf(token) {
    return [...this.#convs.values()].filter(c => c.token === token);
  }

  /**
   * Open a conversation in the page (key: a room token, or the key of a thread conversation): it gets the catch-up
   * and the long poll, and its history loads the first time. Returns the conversation, or null for a room that the
   * list does not have.
   */
  open(key) {
    const token = tokenOf(key);
    const room = this.rooms.get(token);
    if (!room || !TOKEN_RE.test(String(token))) {
      return null;
    }
    let conv = this.#convs.get(key);
    if (!conv && key !== token) {
      return null; // a thread opens with thread()
    }
    if (!conv) {
      conv = new Conversation(this, room);
      this.#convs.set(token, conv);
    }
    this.watch(token);
    this.setActive(token);
    if (this.connected) {
      conv.load().catch(e => this.#log.error("history", e));
      this.sync.refreshParticipants(token);
    }
    return conv;
  }

  /**
   * The conversation of a thread (its start message threadId), made the first time: its history loads, and the list
   * shows it under its room. unseen: new replies that the page did not show yet.
   */
  thread(token, threadId, title, { unseen = 0 } = {}) {
    const key = `${token}/${threadId}`;
    let conv = this.#convs.get(key);
    const room = this.rooms.get(token);
    if (conv || !room || !Number.isSafeInteger(threadId) || threadId <= 0) {
      return conv || null;
    }
    conv = new Conversation(this, room, threadId, title);
    conv.unseen = unseen;
    conv.on("unseen", () => this.#roomsSoon());
    this.#convs.set(key, conv);
    if (this.connected) {
      conv.load().catch(e => this.#log.error("thread history", e));
    }
    this.#roomsSoon();
    return conv;
  }

  /** The thread conversations of a room, by title. */
  threadsOf(token) {
    return [...this.#convs.values()]
      .filter(c => c.threadId && c.token === token)
      .sort((a, b) => a.threadTitle.localeCompare(b.threadTitle) || a.threadId - b.threadId);
  }

  /**
   * One message of a room feed (TalkSync event message): to the conversation of the room. A thread reply goes to
   * its thread conversation, and counts in its start message. A new reply in a room that the page opened opens its
   * thread.
   */
  #route(room, m, extra) {
    const main = this.#convs.get(room.token);
    if (isThreadReply(m)) {
      const thread = this.#convs.get(`${room.token}/${m.threadId}`);
      if (thread) {
        if (thread.loaded || thread.pending.size) {
          thread.handle(m, extra);
        }
      } else if (main?.loaded && m.id > main.loadedUpTo) {
        this.thread(room.token, m.threadId, m.threadTitle || main.message(m.threadId)?.threadTitle, { unseen: 1 });
      }
      main?.bumpReplies(m);
      return;
    }
    if (main && (main.loaded || main.pending.size)) {
      main.handle(m, extra);
    }
  }

  // --- the list ---

  /** The rooms of the list: one-to-one rooms (option), the note to self, active rooms and the open ones. */
  listRooms() {
    return [...this.rooms.values()].filter(room => this.#listed(room));
  }

  #listed(room) {
    const days = Math.max(1, this.#int("activeDays") || 30);
    return (
      this.shows(room) &&
      (room.type === T.NOTE_TO_SELF ||
        (room.type === T.ONE_TO_ONE && this.#settings.get("allDirect") !== false) ||
        Number(room.unreadMessages) > 0 ||
        (room.lastActivity || 0) > Date.now() / 1000 - days * 86400 ||
        this.#convs.has(room.token) ||
        this.#kept.has(room.token))
    );
  }

  /**
   * The time (s) for the "recent" sort: the newest real message. Not Talk's lastActivity: calls also change it.
   * Only a room without a known real message uses the time of its last system message, else lastActivity.
   */
  activityOf(room) {
    return this.#messageTime(room) || Number(room?.lastMessage?.timestamp) || room?.lastActivity || 0;
  }

  /** The time (s) of the newest known real message of a room, or 0. */
  #messageTime(room) {
    const last = room.lastMessage;
    const listed = last && !last.systemMessage ? Number(last.timestamp) || 0 : 0;
    return Math.max(listed, this.#msgTimes.get(room.token) || 0, this.sync.msgTime(room.token));
  }

  /** A message in a room: if it is newer than the known messages, the room moves in the "recent" order. */
  noteActivity(token, time) {
    if (!time || time <= this.#messageTime(this.rooms.get(token) || { token })) {
      return;
    }
    this.#msgTimes.set(token, time);
    this.sync.setMsgTime(token, time);
    this.#roomsSoon();
  }

  /** The title of a room with who reads along: "Team · 5 people · public · guests". */
  titleOf(room, short = fmt.cleanRoomName(room?.displayName || room?.name || room?.token)) {
    if (!room || room.type === T.NOTE_TO_SELF || isOneToOne(room.type)) {
      return short;
    }
    const a = this.#audience.get(room.token);
    let t = short;
    if (a) {
      t += ` · ${a.count} ${a.count === 1 ? "person" : "people"}`;
    }
    if (room.type === T.PUBLIC) {
      t += " · public";
    }
    if (a?.guests) {
      t += " · guests";
    }
    if (a?.federated) {
      t += " · federated";
    }
    return t;
  }

  #setAudience(token, list) {
    this.#audience.set(token, {
      count: list.length,
      guests: list.some(p => p.actorType === "guests" || p.actorType === "emails"),
      federated: list.some(p => p.actorType === "federated_users"),
    });
    this.emit("participants", token);
    this.#roomsSoon();
  }

  /** The people of a group room (Talk's participant data), or undefined (not loaded yet). */
  participantsOf(token) {
    return this.sync.participantsOf(token);
  }

  /** Load the people of a group room one time: event participants, and "· 5 people" in its title. */
  loadPeople(token) {
    if (!this.participantsOf(token)) {
      this.sync.refreshParticipants(token);
    }
  }

  /** Talk has your read marker of a room at id: the list shows no unread messages up to it. */
  async markRead(token, id) {
    await this.sync.sendReadMarker(token, id);
    const room = this.rooms.get(token);
    if (!room || this.sync.readUpTo(token) < id || Number(room.lastReadMessage) >= id) {
      return;
    }
    const read = id >= lastIdOf(room);
    this.rooms.set(token, {
      ...room,
      lastReadMessage: id,
      ...(read ? { unreadMessages: 0, unreadMention: false } : {}),
    });
    this.#roomsSoon();
  }

  canFavorite() {
    return this.connected && this.features.has("favorites");
  }

  /** Add a room to your favourites or remove it. The list moves it at once; if the server refuses, it goes back. */
  async setFavorite(token, on) {
    const room = this.rooms.get(token);
    if (!room || !this.canFavorite() || !!room.isFavorite === !!on) {
      return false;
    }
    const apply = value => {
      const next = { ...this.rooms.get(token), isFavorite: value };
      this.rooms.set(token, next);
      this.#convsOf(token).forEach(c => c.applyRoom(next));
      this.#roomsSoon();
    };
    apply(!!on);
    try {
      await this.client.setFavorite(token, on);
      return true;
    } catch (e) {
      this.#log.warn(`favorite ${token}`, e);
      apply(!on);
      const what = on ? "Not added to favourites" : "Not removed from favourites";
      this.#convs.get(token)?.systemLine(`${what}: ${e?.message || "error"}.`, { error: true });
      return false;
    }
  }

  /** Your one-to-one room with a person, or undefined. */
  directRoomOf(userId) {
    return directRoomOf(this.rooms.values(), userId);
  }

  /**
   * The participants pane: add your one-to-one room with a person to your favourites, or remove it. A missing room is
   * made first (not when sendMode is "note-to-self") and listed. conv: the conversation of the pane, which tells why
   * nothing was done.
   */
  async favoritePerson(userId, label, on, conv) {
    if (!userId || sameId(userId, this.myId) || !this.canFavorite()) {
      return false;
    }
    let token = this.directRoomOf(userId)?.token;
    if (!token && on) {
      try {
        token = await this.roomOfPick({ userId, label });
      } catch (e) {
        conv?.systemLine(`Not added to favourites: ${e.message}`, { error: true });
        return false;
      }
    }
    if (!token) {
      return false;
    }
    this.#kept.add(token);
    return this.setFavorite(token, on);
  }

  // --- new conversations ---

  /** The suggestions of "New conversation" for the text (core/talkJoin.mjs). */
  async suggest(query, signal) {
    const text = String(query || "").trim();
    if (text.length < MIN_CHARS || !this.connected) {
      return [];
    }
    let users = [];
    try {
      users = await this.client.searchUsers(text, { signal });
    } catch (e) {
      if (e?.name === "AbortError") {
        throw e;
      }
      this.#log.warn("user search", e);
    }
    return suggestions(
      [...this.rooms.values()].filter(r => this.shows(r)),
      text,
      users,
      this.myId,
    );
  }

  /**
   * The token of a suggestion. A person without a one-to-one room gets one: Talk makes it and sends no message, but
   * the person sees the new conversation. Throws an Error with the reason when that is not possible.
   */
  async roomOfPick(pick) {
    if (pick?.token) {
      if (!this.rooms.has(pick.token)) {
        throw new Error(`the conversation «${pick.label}» is not available.`);
      }
      return pick.token;
    }
    const known = directRoomOf(this.rooms.values(), pick?.userId);
    if (known) {
      return known.token;
    }
    if (!this.connected || !this.client) {
      throw new Error("not connected.");
    }
    if (this.#settings.get("sendMode") !== "all") {
      throw new Error(
        `the setting "Where you can send messages" is "Only Note to self". A new conversation with ${pick.label} is not possible in this mode.`,
      );
    }
    const room = await this.client.createDirectRoom(pick.userId);
    this.rooms.set(room.token, room);
    this.#log.info(`one-to-one room ${room.token} made`);
    this.#roomsSoon();
    return room.token;
  }

  // --- reactions ---

  /** The emoji of the hover bar and the menu of a message. */
  quickReactions() {
    return String(this.#settings.get("quickReactions") || "")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 10);
  }

  /** Add your reaction to message id of conv, or remove it. The conversations of the room show the new state. */
  async react(conv, id, emoji, remove) {
    const blocked = this.guard(conv) || (Number.isSafeInteger(id) && id > 0 ? null : "invalid message id.");
    if (blocked) {
      conv.systemLine(`Reaction not sent: ${blocked}`, { error: true });
      return;
    }
    try {
      const { counts, self } = await this.sync.react(conv.token, id, emoji, !remove);
      this.#convsOf(conv.token).forEach(c => c.setReactions(id, counts, self));
    } catch (e) {
      this.#log.warn(`reaction ${conv.token}/${id}`, e);
      conv.systemLine(`Reaction failed (${e.message}).`, { error: true });
    }
  }

  /**
   * The people who reacted to message id with emoji: [{actorType, actorId, actorDisplayName}]. n: the count that the
   * pill shows. A cached list with this count is used; else the server is asked.
   */
  async reactorsOf(conv, id, emoji, n) {
    const known = this.sync.knownReactors(conv.token, id, emoji, n);
    if (known) {
      return known;
    }
    if (!this.connected || !(Number.isSafeInteger(id) && id > 0)) {
      return [];
    }
    try {
      return await this.sync.reactors(conv.token, id, emoji);
    } catch (e) {
      if (e?.name !== "AbortError") {
        this.#log.warn(`reactors ${conv.token}/${id}`, e);
      }
      return [];
    }
  }

  // --- sending ---

  /** The reason why nothing can be sent to the conversation now, or null. */
  guard(conv) {
    if (!this.connected || !this.client) {
      return "not connected.";
    }
    if (this.#convs.get(conv.key) !== conv) {
      return "this conversation was closed. Open it again from the list.";
    }
    return conv.writeCheck(this.rooms.get(conv.token));
  }

  /**
   * The checks of each outgoing text: long text, secrets, a public room, text from another conversation. extra:
   * more reasons (the files of a send). If one applies, confirm(title, body) asks you (Cancel is the default). Call
   * guard() first.
   *
   * @returns {Promise<boolean>} true: go ahead
   */
  async checkOutgoing(conv, text, title, confirm, extra = []) {
    const room = this.rooms.get(conv.token) || conv.room;
    const reasons = [...extra];
    if (fmt.isLong(text)) {
      reasons.push(`The message is long (${text.split("\n").length} lines, ${text.length} characters).`);
    }
    if (fmt.looksSecret(text)) {
      reasons.push("The message looks like it contains a password, key or token.");
    }
    if (room.type === T.PUBLIC && !this.#confirmedRooms.has(conv.token)) {
      reasons.push("This conversation is public: anyone with the link can read it.");
    }
    const source = text && this.#foreignSource(conv, text);
    if (source) {
      reasons.push(`The text contains a message from «${source.title}». Check that it belongs in this conversation.`);
    }
    if (reasons.length && !(await confirm(title, conv.confirmBody(room, reasons, text)))) {
      return false;
    }
    if (room.type === T.PUBLIC) {
      this.#confirmedRooms.add(conv.token);
    }
    return true;
  }

  /** The checks of the new text of an edit: secrets, text from another conversation. As checkOutgoing. */
  async checkEdit(conv, text, confirm) {
    const room = this.rooms.get(conv.token) || conv.room;
    const reasons = [];
    if (fmt.looksSecret(text)) {
      reasons.push("The new text looks like it contains a password, key or token.");
    }
    const source = this.#foreignSource(conv, text);
    if (source) {
      reasons.push(
        `The new text contains a message from «${source.title}». Check that it belongs in this conversation.`,
      );
    }
    return !reasons.length || !!(await confirm("Save this edit?", conv.confirmBody(room, reasons, text)));
  }

  /** The other conversation whose message is part of `text`, or null. A room and its threads count as one. */
  #foreignSource(conv, text) {
    const key = fmt.matchKey(text);
    if (!key) {
      return null;
    }
    return [...this.#convs.values()].find(c => c.token !== conv.token && c.contains(key)) || null;
  }

  // --- connection ---

  /** Connect now, with the settings of now. An open connection stops first. */
  connect() {
    this.#wanted = true;
    this.#platform.clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#stop();
    const account = this.#accountNow();
    if (this.#account && this.#account !== account) {
      this.forget();
    }
    this.#account = account;
    this.error = null;
    this.#setState("connecting");
    this.#connect().catch(e => this.#fail(e));
  }

  /** Stop the connection. No new try until connect(). */
  disconnect() {
    this.#wanted = false;
    this.#platform.clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.calls.stop(true);
    this.#stop();
    this.error = null;
    this.#setState("offline");
  }

  /** The server and the login name of the settings: the data in memory belongs to them. */
  #accountNow() {
    return `${normalizeServer(this.#settings.get("server"))} ${this.#settings.get("user")}`;
  }

  /**
   * Forget all data of the login: conversations, rooms, pictures and calls. For another login, and for "Disconnect and
   * delete data" (after disconnect()). The pages close their conversation ("rooms") and drop their texts ("forget").
   */
  forget() {
    this.calls.stop(true);
    this.calls.forget();
    this.sync.forget();
    for (const map of [
      this.#convs,
      this.#marks,
      this.#open,
      this.#audience,
      this.#msgTimes,
      this.#confirmedRooms,
      this.#kept,
    ]) {
      map.clear();
    }
    this.#active = null;
    this.#account = "";
    this.myId = this.myName = "";
    this.client = null;
    for (const service of [
      "events",
      "mentions",
      "files",
      "emoji",
      "gifs",
      "stickers",
      "images",
      "userStatus",
      "push",
    ]) {
      this[service] = undefined;
    }
    this.#platform.media.clear();
    this.emit("rooms");
    this.emit("forget");
  }

  /** The network is back, or the computer woke up: a waiting try starts now. */
  retryNow() {
    if (this.#wanted && this.#retryTimer) {
      this.connect();
    }
  }

  async #connect() {
    const server = normalizeServer(this.#settings.get("server"));
    if (!server) {
      throw new TalkError("config", 0, "Set the server address (https://…).");
    }
    const user = this.#settings.get("user");
    const password = this.#password();
    if (!user || !password) {
      throw new TalkError("config", 0, "Set your login name and app password.");
    }
    const client = new TalkClient({
      server,
      user,
      password,
      sessionFetch: this.#platform.sessionFetch,
      timers: this.#platform,
    });
    this.client = client;
    this.#abort = new AbortController();
    const signal = this.#abort.signal;
    const live = () => this.state === "connected" && this.#abort?.signal === signal;
    const log = this.#log;
    const media = this.#platform.media;
    const prefs = this.#platform.prefs;
    // A newer connect() aborts this one: after each wait, a stopped connection must not change the session.
    const check = () => {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
    };
    this.events = new EventService({ client, signal, live, log });

    const [me, caps] = await Promise.all([client.user({ signal }), client.capabilities({ signal })]);
    check();
    const spreed = caps?.capabilities?.spreed;
    if (!spreed) {
      throw new TalkError("config", 0, "Nextcloud Talk is not enabled on this server.");
    }
    const myId = me?.id;
    this.myId = myId;
    this.myName = me?.displayname || me?.["display-name"] || myId;
    this.features = new Set(spreed.features || []);
    this.mentions = new MentionService({ client, signal, myId });
    this.files = new FileService({
      client,
      myId,
      attachmentFolder: () => this.#settings.get("attachmentFolder"),
      libraryFolder: () => libraryFolderOf(this.#settings.get("libraryFolder")),
      live,
      media,
      log,
    });
    this.emoji = new EmojiService({
      client,
      myId,
      enabled: () => Boolean(this.#settings.get("customEmoji")),
      folder: () => this.#settings.get("emojiFolder"),
      media,
      shortcodes: () => this.shortcodes,
      log,
    });
    this.gifs = new GifService({
      client,
      prefs,
      settings: {
        giphyKey: () => this.#settings.get("giphyKey"),
        giphyRating: () => this.#settings.get("giphyRating"),
      },
      files: this.files,
      media,
      live,
    });
    this.stickers = new StickerService({ prefs, media, files: this.files });
    this.images = new ImageService({
      client,
      myId,
      media,
      room: token => this.rooms.get(token),
      localImage: file => this.files.localImage(file),
    });
    this.calls.connected({
      client,
      config: spreed.config?.call,
      myId,
      myName: this.myName,
      images: this.images,
      signal,
    });
    this.userStatus = new StatusService({
      client,
      signal,
      caps: caps?.capabilities?.user_status,
      myId,
      accountId: "talk",
      platform: { ...this.#platform, notify: () => this.emit("own-status") },
      presence: () => !!this.#settings.get("reportPresence"),
      log,
    });
    if (this.features.has("note-to-self")) {
      // The private "Note to self" room: the only room that the safe mode sends to.
      try {
        await client.noteToSelf({ signal });
      } catch (e) {
        if (!(e instanceof TalkError) || e.kind !== "client") {
          throw e;
        }
        log.warn("note-to-self", e);
      }
      check();
    }
    this.sync.connected({ client, signal, myId, account: this.#account });
    await this.#loadShortcodes();
    check();
    if (this.emoji.available()) {
      await this.emoji.list().catch(e => log.warn("custom emoji", e));
      check();
    }
    this.userStatus.start();
    await this.sync.start();
    check();
    this.#retries = 0;
    log.info(`connected, talk features: ${this.features.size}`);
    this.#setState("connected");
    for (const conv of this.#convs.values()) {
      if (conv.loaded) {
        continue;
      }
      if (conv.threadId) {
        conv.load().catch(e => log.error("thread history", e));
      } else {
        this.open(conv.token); // opened while the session connected
      }
    }
    this.push = new PushService({
      client,
      signal,
      caps: caps?.capabilities,
      user,
      password,
      platform: this.#platform,
      log,
      onNews: (tokens, opts) => this.sync.tickNow(tokens, opts),
      onNotifications: list => this.calls.ringFromNotifications(list),
    });
    this.push.start();
  }

  async #loadShortcodes() {
    if (this.shortcodes || !this.#emojiData) {
      return;
    }
    try {
      this.shortcodes = (await this.#emojiData()).shortcodes;
    } catch (e) {
      this.#log.warn("emoji data", e);
    }
  }

  #fail(e) {
    if (e?.name === "AbortError" || !this.#wanted) {
      return;
    }
    const kind = e instanceof TalkError ? e.kind : "other";
    if (!(e instanceof TalkError)) {
      this.#log.error("connection", e);
    }
    this.#stop();
    // The message is for the user (the settings page). The log never gets it: it can come from the server.
    this.error = { kind, message: e instanceof TalkError ? e.message : "Unexpected error." };
    this.#setState("error");
    if (RETRY_KINDS.has(kind)) {
      const wait = RECONNECT_S[Math.min(this.#retries, RECONNECT_S.length - 1)];
      this.#retries++;
      this.#log.warn(`connection error: ${kind} ${e?.status || ""}, next try in ${wait} s`);
      this.#retryTimer = this.#platform.setTimeout(() => {
        this.#retryTimer = null;
        this.connect();
      }, wait * 1000);
    } else {
      this.#log.warn(`connection error: ${kind} ${e?.status || ""}`);
    }
  }

  #stop() {
    this.push?.stop();
    this.calls.stop(false);
    this.userStatus?.stop();
    this.sync.stop();
    this.#abort?.abort();
    this.#abort = null;
  }

  // --- the room list ---

  #onRoomList(rooms, full, initial) {
    if (full) {
      const present = new Set(rooms.map(r => r.token));
      for (const token of this.#marks.keys()) {
        if (!present.has(token)) {
          this.#marks.delete(token);
          this.#roomsSoon();
        }
      }
      for (const conv of this.#convs.values()) {
        if (!present.has(conv.token) && !conv.gone) {
          conv.gone = true;
          conv.systemLine("You are no longer a member of this conversation. Nothing can be sent here.");
        }
      }
    }
    if (initial) {
      this.#roomsSoon();
    }
  }

  /**
   * An alert for each new message for you. The first answer of the session gives no alerts (the badge shows
   * them). After a reconnect, the messages of the time offline give alerts.
   */
  #onRoom(room, initial, changed) {
    if (changed) {
      this.#roomsSoon();
    }
    this.#convsOf(room.token).forEach(c => c.applyRoom(room));
    this.calls.roomUpdate(room);
    if (initial && this.participantsOf(room.token)) {
      this.sync.refreshParticipants(room.token); // it can have changed while the session was not connected
    }
    const prev = this.#marks.get(room.token);
    this.#marks.set(room.token, roomMark(room));
    if ((initial && !prev) || !this.shows(room)) {
      return;
    }
    const alert = newMessageAlert(prev, room, this.myId);
    if (alert) {
      this.emit("alert", alert);
    }
  }

  #roomsSoon() {
    if (this.#roomsTimer) {
      return;
    }
    this.#roomsTimer = this.#platform.setTimeout(() => {
      this.#roomsTimer = null;
      this.emit("rooms");
    }, ROOMS_EVENT_MS);
  }
}
