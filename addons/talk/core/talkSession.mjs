/*
 * The Talk login of the add-on: the connection to the server with its services, the reconnect after an error, and
 * the alerts and the unread count from the room list. The background page has one session; the pages use it.
 *
 * - settings.get(name): the value of an option (the organisation value where there is one). The login is
 *   "server", "user" and "password".
 * - store: {load(), save(text)}, the saved state of the sync.
 * - platform: the platform object (see modules/platformChrome.sys.mjs and background/platformWeb.mjs).
 * - emojiData(): the emoji data (core/talkEmojiData.mjs), for the :shortcodes:.
 *
 * Events (on(type, fn), the function that it returns removes the handler):
 * - state (state): "offline", "connecting", "connected" or "error". session.error is {kind, message} then.
 * - rooms (): the room list changed.
 * - alert (alert): a new message for you (core/talkAlerts.mjs newMessageAlert).
 * - notifications (list): the Nextcloud notifications of a push.
 * - own-status (): your Nextcloud status changed.
 */
import { ROOM_TYPE as T, TalkError, normalizeServer } from "./talkApi.mjs";
import { TalkClient } from "./talkClient.mjs";
import { TalkSync } from "./talkSync.mjs";
import { EventService } from "./talkEvents.mjs";
import { MentionService } from "./talkMentions.mjs";
import { FileService, libraryFolderOf } from "./talkFiles.mjs";
import { EmojiService } from "./talkCustomEmoji.mjs";
import { GifService } from "./talkGifs.mjs";
import { ImageService } from "./talkImages.mjs";
import { StatusService } from "./talkStatus.mjs";
import { PushService } from "./talkPush.mjs";
import { newMessageAlert, roomMark, unreadCount } from "./talkAlerts.mjs";

// The waits before each new try after a network or server error (s), as Thunderbird's chat accounts.
export const RECONNECT_S = [1, 5, 30, 60, 90, 300, 600, 1200, 3600];
// Errors after which the session tries again. The others need a change of the settings.
const RETRY_KINDS = new Set(["network", "server"]);
const ROOMS_EVENT_MS = 50; // one rooms event for the room-changed events of one answer

export class TalkSession {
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
  images;
  userStatus;
  push;
  /** The sync lives as long as the session. */
  sync;

  #settings;
  #platform;
  #log;
  #emojiData;
  #handlers = new Map();
  #abort = null;
  #wanted = false;
  #retries = 0;
  #retryTimer = null;
  #roomsTimer = null;
  #marks = new Map(); // token -> roomMark of the last answer
  #open = new Set(); // tokens of the conversations that a page shows (they get the catch-up)
  #active = null; // the conversation in use (it gets the long poll)

  constructor({ settings, store, platform, log, emojiData = null }) {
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
    });
    this.sync.on("room-list", (rooms, { full }) => this.#onRoomList(rooms, full));
    this.sync.on("room-changed", (room, { initial }) => this.#onRoom(room, initial));
    this.sync.on("tick", () => this.userStatus?.tick());
    this.sync.on("error", e => this.#fail(e));
  }

  /** @returns {Function} the function that removes the handler */
  on(type, fn) {
    const list = this.#handlers.get(type) || [];
    list.push(fn);
    this.#handlers.set(type, list);
    return () => {
      const i = list.indexOf(fn);
      if (i >= 0) {
        list.splice(i, 1);
      }
    };
  }

  /** A handler of a closed page throws: the error stays with that handler. */
  emit(type, ...args) {
    for (const fn of [...(this.#handlers.get(type) || [])]) {
      try {
        fn(...args);
      } catch (e) {
        this.#log.error(`${type} handler`, e);
      }
    }
  }

  /** token -> room data of the last room list. */
  get rooms() {
    return this.sync.rooms;
  }

  /** The login is complete: server, user and password. */
  get configured() {
    return !!normalizeServer(this.#settings.get("server")) && !!this.#settings.get("user") && !!this.#password();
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

  unwatch(token) {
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

  // --- connection ---

  /** Connect now, with the settings of now. An open connection stops first. */
  connect() {
    this.#wanted = true;
    this.#platform.clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#stop();
    this.error = null;
    this.#setState("connecting");
    this.#connect().catch(e => this.#fail(e));
  }

  /** Stop the connection. No new try until connect(). */
  disconnect() {
    this.#wanted = false;
    this.#platform.clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    this.#stop();
    this.error = null;
    this.#setState("offline");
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
    const client = new TalkClient({ server, user, password, sessionFetch: this.#platform.sessionFetch });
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
      folder: () => this.#settings.get("emojiFolder"),
      prefs,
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
    this.images = new ImageService({
      client,
      myId,
      media,
      room: token => this.rooms.get(token),
      localImage: file => this.files.localImage(file),
      onRoomAvatar: () => {},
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
    this.sync.connected({ client, signal, myId });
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
    this.push = new PushService({
      client,
      signal,
      caps: caps?.capabilities,
      user,
      password,
      platform: this.#platform,
      log,
      onNews: (tokens, opts) => this.sync.tickNow(tokens, opts),
      onNotifications: list => this.emit("notifications", list),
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
    this.userStatus?.stop();
    this.sync.stop();
    this.#abort?.abort();
    this.#abort = null;
  }

  // --- the room list ---

  #onRoomList(rooms, full) {
    if (full) {
      const present = new Set(rooms.map(r => r.token));
      for (const token of this.#marks.keys()) {
        if (!present.has(token)) {
          this.#marks.delete(token);
        }
      }
    }
    this.#roomsSoon();
  }

  /**
   * An alert for each new message for you. The first answer of the session gives no alerts (the badge shows
   * them). After a reconnect, the messages of the time offline give alerts.
   */
  #onRoom(room, initial) {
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
