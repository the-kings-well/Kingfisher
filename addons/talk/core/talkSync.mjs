/*
 * The sync of one account with Talk: the room list, the new messages, the history, the read markers, the
 * participants and the reactions. It lives as long as the account; connected() gives it each new connection.
 *
 * Polling: the room list every pollSeconds (modifiedSince, a full list every 5 min, the partners' status at most
 * every 30 s). A room with a new last message or a new activity, a room that a push names, and every open room
 * once in the sweep interval get a zero-wait check: edits, deletes and reactions do not change the room list. The
 * conversation in use gets a long poll, which also brings its edits and reactions at once when you open it. No room
 * session is joined, so phone push notifications and presence are not affected.
 *
 * Events (on(type, fn)). The sync waits for a handler that returns a promise, so messages keep their order:
 * - room-list (rooms, {full, initial}): each answer of the room list, before its rooms.
 * - room-changed (room, {initial, changed}): each room of an answer of the room list. changed: its data is new.
 * - message (room, m, extra): a new message that is not a hidden signal, each id one time.
 * - message-changed (token, parent): the new state of a message (edit, delete, reaction).
 * - participants (token, list): the people of a group room.
 * - more-messages (token): more new messages than one check loads.
 * - lobby-closed (token): the lobby of the room is closed to you (the first time).
 * - tick (): the start of each tick.
 * - error (e): an error that stops the connection.
 */
import { ROOM_TYPE as T, TOKEN_RE, TalkError } from "./talkApi.mjs";
import { HIDDEN_SYSTEM } from "./talkFormat.mjs";

const FULL_REFRESH_MS = 5 * 60 * 1000;
// The partners' status in the room list (includeStatus) at most this often, as the Talk web client. With it, Talk
// returns every one-to-one room, also the unchanged ones.
const STATUS_REFRESH_MS = 30 * 1000;
const STATUS_FIELDS = ["status", "statusIcon", "statusMessage", "statusClearAt"];
const SEEN_MAX = 3000;
const REACTORS_MAX = 300; // cached lists of the people who reacted (one for each message and emoji)
const PAGE = 100;
const HISTORY_PAGE = 200; // Talk maximum per request
const MAX_PAGES = 5;
const CATCHUP_PARALLEL = 3; // + 1 long poll: 4 of Gecko's 6 connections per host (CalDAV shares them)
const PARTICIPANTS_TTL = 5 * 60 * 1000;
const LOBBY_RETRY_MS = 5 * 60 * 1000;
const LONG_POLL_S = 30;
const LONG_POLL_PAUSE_MS = 10000;
const SAVE_MS = 20000;
// New messages come with the room list. The catch-up only finds edits, reactions and deletions: it checks the
// rooms with news at each tick, and every open room once in this interval. With push, the server names the rooms
// of a reaction or an edit, so the sweep is only a safety net.
const SWEEP_MS = 60 * 1000;
const SWEEP_PUSH_MS = 5 * 60 * 1000;
// A tick with a network error (no connection, timeout, HTTP 429 or 5xx) does not stop the connection: at each
// disconnect, Thunderbird writes "Your account is disconnected." into every open one-to-one conversation. The tick
// tries again after RETRY_MS. The connection stops only after OUTAGE_MS of network errors in sequence.
const RETRY_MS = [10000, 30000, 60000];
const OUTAGE_MS = 3 * 60 * 1000;
// System messages after which the participant list is loaded again.
const PARTICIPANT_EVENTS = new Set([
  "user_added",
  "user_removed",
  "moderator_promoted",
  "moderator_demoted",
  "guest_moderator_promoted",
  "guest_moderator_demoted",
  "guest_added",
  "federated_user_added",
  "federated_user_removed",
  "group_added",
  "group_removed",
  "circle_added",
  "circle_removed",
]);

export const isHidden = m => !!m.systemMessage && HIDDEN_SYSTEM.has(m.systemMessage);
export const threadOf = m => (m?.isThread && m.threadId ? m.threadId : 0);
export const isThreadReply = m => !!threadOf(m) && m.threadId !== m.id;
export const lastIdOf = room => (room?.lastMessage && room.lastMessage.id) || 0;
export const isOneToOne = type => type === T.ONE_TO_ONE || type === T.FORMER_ONE_TO_ONE;
export const sameId = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

/** Run fn for each item, at most n at a time. The first error that is not handled by fn stops the queue. */
export async function runPool(items, n, fn, stopped = () => false) {
  const queue = [...items];
  let firstError = null;
  const worker = async () => {
    while (queue.length && !stopped() && !firstError) {
      const item = queue.shift();
      try {
        await fn(item);
      } catch (e) {
        firstError ||= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, worker));
  if (firstError) {
    throw firstError;
  }
}

export class TalkSync {
  /** token -> room data of the last room list. The account also puts a room that it made or changed. */
  rooms = new Map();

  #store;
  #platform;
  #log;
  #pollSeconds;
  #participantStatus;
  #active;
  #inUse;
  #openTokens;
  #handlers = new Map(); // event type -> [fn]

  #client = null;
  #signal = null;
  #myId = "";
  #stopped = true;
  #started = false;
  #state = { lastSeen: {} };
  #loaded = false; // the state of the store is loaded: from now on it is saved
  #saveTimer = null;

  #modifiedSince = null;
  #lastFull = 0;
  #lastStatus = 0;
  #lastSweep = 0;
  #tickTimer = null;
  #ticking = false;
  #tickAgain = false;
  #pushTokens = new Set();
  #pushAll = false;
  #changed = null; // rooms with news in this tick: a new last message or activity, or a push
  #fetched = null; // rooms whose new messages were fetched in this tick
  #failingSince = 0; // time of the first network error in sequence (0: no error)
  #failures = 0; // number of ticks with a network error in sequence
  #lobby = new Map(); // token -> time of the next try (HTTP 412: lobby closed for you)
  #checks = new Map(); // token -> the zero-wait check of the room that is on its way
  #pushConnected;
  #fetchPushed;

  #lpRunning = false;
  #lpToken = null;
  #lpAbort = null;

  #seen = new Map(); // token -> Set of the delivered message ids
  #readSent = new Map(); // token -> last read marker sent
  #partList = new Map(); // token -> last participant list
  #partAt = new Map(); // token -> time of the last participant request
  #partBusy = new Set();
  #reactors = new Map(); // "token/id/emoji" -> the people who reacted

  /**
   * store: {load(), save(text)}, the saved state of the account. platform: {setTimeout, clearTimeout}.
   * log: the Logger of the account (core/talkLog.mjs). pollSeconds(): the account option. participantStatus(): true to ask for the
   * status of the participants. active(): the token of the conversation in use, or null (it gets the long poll).
   * inUse(token): true for the conversation that you opened last (its requests do not wait behind background work).
   * openTokens(): the tokens of the open conversations with history (the catch-up checks them).
   * pushConnected(): true while the server sends pushes. fetchPushed(token): false when a push of the room needs only
   * the room list (no conversation shows the room).
   */
  constructor({
    store,
    platform,
    log,
    pollSeconds,
    participantStatus,
    active,
    inUse,
    openTokens,
    pushConnected,
    fetchPushed = () => true,
  }) {
    this.#pushConnected = pushConnected;
    this.#fetchPushed = fetchPushed;
    this.#store = store;
    this.#platform = platform;
    this.#log = log;
    this.#pollSeconds = pollSeconds;
    this.#participantStatus = participantStatus;
    this.#active = active;
    this.#inUse = inUse;
    this.#openTokens = openTokens;
  }

  /** @returns {Function} the function that removes the handler */
  on(type, fn) {
    const list = this.#handlers.get(type) || [];
    list.push(fn);
    this.#handlers.set(type, list);
    return () => list.splice(list.indexOf(fn) >>> 0, 1);
  }

  async #emit(type, ...args) {
    for (const fn of this.#handlers.get(type) || []) {
      await fn(...args);
    }
  }

  // --- connection ---

  /** At each new connection, before start(). account: the login. The saved state of another login is not used. */
  connected({ client, signal, myId, account = "" }) {
    this.#client = client;
    this.#signal = signal;
    this.#myId = myId;
    this.#state = this.#loadState(account);
    this.#loaded = true;
    this.#modifiedSince = null;
    this.#lastFull = 0;
    this.#lastStatus = 0;
    this.#failingSince = 0;
    this.#failures = 0;
    this.#stopped = false;
    this.#started = false;
  }

  /** The first room list (the rooms and their history), then the ticks. */
  async start() {
    await this.refreshRooms(true);
    this.#state.initialized = true;
    this.#save(true);
    this.schedule();
    this.#started = !this.#stopped;
  }

  /** True after start(): the first room list and its histories are done, the ticks run. */
  get started() {
    return this.#started;
  }

  stop() {
    this.#stopped = true;
    this.#started = false;
    this.#platform.clearTimeout(this.#tickTimer);
    this.#tickTimer = null;
    this.#lpAbort?.abort();
    this.#lpAbort = null;
    this.#save(true);
  }

  get #live() {
    return !this.#stopped && !!this.#client;
  }

  room(token) {
    return this.rooms.get(token) || null;
  }

  // --- saved state: the last message id of each conversation, so that a restart does not log messages again ---

  #loadState(account) {
    try {
      const s = JSON.parse(this.#store.load() || "{}");
      if (!s.account || s.account === account) {
        return { ...s, account, lastSeen: s.lastSeen || {} };
      }
    } catch (e) {
      // not readable: a new state
    }
    return { account, lastSeen: {} };
  }

  /** Forget the rooms and messages of the login (after stop()). The saved state is no longer written. */
  forget() {
    this.#platform.clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    this.#loaded = false;
    this.#state = { lastSeen: {} };
    this.#client = null;
    this.#lastSweep = 0;
    this.#pushTokens.clear();
    for (const map of [
      this.rooms,
      this.#seen,
      this.#readSent,
      this.#partList,
      this.#partAt,
      this.#reactors,
      this.#lobby,
      this.#checks,
    ]) {
      map.clear();
    }
  }

  /** Forget the saved state of rooms that you left. present: the tokens of all your rooms. */
  #prune(present) {
    for (const map of [this.#state.lastSeen, this.#state.msgTime || {}]) {
      for (const key of Object.keys(map)) {
        if (!present.has(key.split("/")[0])) {
          delete map[key];
          this.#save();
        }
      }
    }
  }

  #save(now = false) {
    if (!this.#loaded) {
      return;
    }
    const write = () => {
      this.#saveTimer = null;
      this.#store.save(JSON.stringify(this.#state));
    };
    if (now) {
      this.#platform.clearTimeout(this.#saveTimer);
      write();
    } else if (!this.#saveTimer) {
      this.#saveTimer = this.#platform.setTimeout(write, SAVE_MS);
    }
  }

  /** The id of the last message that this account logged in the conversation (key), or undefined for a new one. */
  seen(key) {
    return this.#state.lastSeen[key];
  }

  setSeen(key, id) {
    this.#state.lastSeen[key] = id;
    this.#save();
  }

  /** The time (s) of the newest real message of the room that an earlier session saw. */
  msgTime(token) {
    return this.#state.msgTime?.[token] || 0;
  }

  setMsgTime(token, time) {
    (this.#state.msgTime ||= {})[token] = time; // the right order at the next start, before any history loads
    this.#save();
  }

  // --- ticks ---

  get ticking() {
    return this.#ticking;
  }

  /** The next tick pollSeconds (or ms) after the start of the last one (not after its end). Ticks never overlap. */
  schedule(startedAt = Date.now(), ms = Math.max(5, this.#pollSeconds() || 10) * 1000) {
    this.#platform.clearTimeout(this.#tickTimer);
    if (this.#stopped) {
      return;
    }
    this.#tickTimer = this.#platform.setTimeout(() => this.#tick(), Math.max(0, startedAt + ms - Date.now()));
  }

  /** No tick until tickNow() or schedule(). */
  postpone() {
    this.#platform.clearTimeout(this.#tickTimer);
    this.#tickTimer = null;
  }

  /**
   * A check now (a push): the room list, and the conversations of tokens also when the room list does not show
   * them as changed (Talk leaves it unchanged for reactions). all: every open conversation. During a tick, one more
   * tick follows it.
   */
  tickNow(tokens = [], { all = false } = {}) {
    if (!this.#live) {
      return;
    }
    tokens.forEach(t => this.#pushTokens.add(t));
    this.#pushAll ||= all;
    if (this.#ticking) {
      this.#tickAgain = true;
      return;
    }
    this.#platform.clearTimeout(this.#tickTimer);
    this.#tick();
  }

  async #tick() {
    const started = Date.now();
    this.#ticking = true;
    this.#changed = new Set();
    this.#fetched = new Set();
    let rooms = 0;
    this.#emit("tick");
    try {
      const pushed = this.#pushTokens;
      this.#pushTokens = new Set();
      // The chat of a pushed room at the same time as the room list. An error: the catch-up tries again.
      for (const token of pushed) {
        if (this.#checkable(token, started) && this.#fetchPushed(token)) {
          this.fetchNew(this.rooms.get(token)).catch(() => {});
        }
      }
      await this.refreshRooms(false);
      pushed.forEach(t => this.#changed.add(t)); // pushed: checked although the room list is the same
      const sweep = this.#pushConnected() ? SWEEP_PUSH_MS : SWEEP_MS;
      const all = this.#pushAll || !this.#lastSweep || started - this.#lastSweep >= sweep;
      this.#pushAll = false;
      if (all) {
        this.#lastSweep = started;
      }
      rooms = await this.#catchUp({ all, first: pushed });
    } catch (e) {
      if (e instanceof TalkError && e.kind === "client") {
        this.#log.warn(`room list: HTTP ${e.status}`);
      } else {
        this.#ticking = false;
        if (!this.#retryLater(e)) {
          this.#emit("error", e);
        }
        return;
      }
    }
    this.#ticking = false;
    if (this.#failures) {
      this.#log.info(`tick: connection is back after ${this.#failures} network errors`);
      this.#failures = 0;
      this.#failingSince = 0;
    }
    this.#log.debug(`tick ${Date.now() - started} ms, ${rooms} rooms checked`);
    if (this.#tickAgain && !this.#stopped) {
      this.#tickAgain = false;
      this.#tick();
      return;
    }
    this.schedule(started);
  }

  /**
   * A network error in a tick: the connection stays and the tick tries again after RETRY_MS. Returns false when
   * the connection must stop: another kind of error, or network errors for OUTAGE_MS.
   */
  #retryLater(e) {
    if (!(e instanceof TalkError) || e.kind !== "network" || this.#stopped) {
      return false;
    }
    const now = Date.now();
    this.#failingSince ||= now;
    if (now - this.#failingSince >= OUTAGE_MS) {
      return false;
    }
    const wait = RETRY_MS[Math.min(this.#failures, RETRY_MS.length - 1)];
    this.#failures++;
    this.#lastSweep = 0; // the next tick checks every open conversation: an error can stop a catch-up
    this.#tickAgain = false;
    this.#log.warn(`tick: network error ${e.status || ""}, next try in ${wait / 1000} s`);
    this.schedule(now, wait);
    return true;
  }

  // --- the room list ---

  /** An answer without status: the partner keeps the last known status. */
  #keepStatus(rooms) {
    for (const room of rooms) {
      const known = this.rooms.get(room.token);
      if (room.type === T.ONE_TO_ONE && known && !("status" in room)) {
        STATUS_FIELDS.forEach(f => f in known && (room[f] = known[f]));
      }
    }
  }

  async refreshRooms(initial) {
    const now = Date.now();
    const full = initial || !this.#modifiedSince || now - this.#lastFull > FULL_REFRESH_MS;
    const withStatus = full || !(now - this.#lastStatus < STATUS_REFRESH_MS);
    const { rooms: all, modifiedBefore } = await this.#client.rooms({
      modifiedSince: full ? null : this.#modifiedSince,
      includeStatus: withStatus,
      signal: this.#signal,
      background: true,
    });
    if (modifiedBefore) {
      this.#modifiedSince = modifiedBefore;
    }
    if (full) {
      this.#lastFull = now;
    }
    if (withStatus) {
      this.#lastStatus = now;
    }
    const rooms = all.filter(r => TOKEN_RE.test(String(r?.token)));
    if (!withStatus) {
      this.#keepStatus(rooms);
    }
    if (rooms.length < all.length) {
      this.#log.error(`${all.length - rooms.length} of ${all.length} rooms ignored: unexpected token format`);
    }
    if (full) {
      const present = new Set(rooms.map(r => r.token));
      for (const token of [...this.rooms.keys()]) {
        if (!present.has(token)) {
          this.rooms.delete(token); // the account refuses every write to it from now on
        }
      }
      this.#prune(present);
    }
    const old = new Map(initial ? [] : rooms.map(r => [r.token, this.rooms.get(r.token)]));
    if (initial) {
      rooms.forEach(room => this.rooms.set(room.token, room));
    }
    await this.#emit("room-list", rooms, { full, initial });
    const one = async room => {
      this.rooms.set(room.token, room);
      const changed = initial || JSON.stringify(old.get(room.token)) !== JSON.stringify(room);
      try {
        await this.#emit("room-changed", room, { initial, changed });
      } catch (e) {
        if (e instanceof TalkError && e.kind === "client") {
          this.#log.warn(`room ${room.token}: HTTP ${e.status}`);
        } else {
          throw e;
        }
      }
    };
    if (initial) {
      // Start: the histories load in parallel, so that no room waits for the history of another room.
      await runPool(rooms, CATCHUP_PARALLEL, one, () => this.#stopped);
      return;
    }
    for (const room of rooms) {
      if (this.#stopped) {
        return;
      }
      // With includeStatus, Talk sends every one-to-one room: only a room with news gets a check.
      const known = this.rooms.get(room.token);
      if (!known || lastIdOf(known) !== lastIdOf(room) || known.lastActivity !== room.lastActivity) {
        this.#changed?.add(room.token);
      }
      await one(room);
    }
  }

  // --- messages ---

  longPolled(token) {
    return this.#lpRunning && this.#lpToken === token;
  }

  /**
   * Give one message of a room to the account (event message), each id one time. A hidden signal updates the
   * message that it points to (event message-changed).
   */
  async deliver(room, m, extra = {}) {
    const token = room.token;
    let seen = this.#seen.get(token);
    if (!seen) {
      seen = new Set();
      this.#seen.set(token, seen);
    }
    if (!m?.id || seen.has(m.id)) {
      return;
    }
    seen.add(m.id);
    if (seen.size > SEEN_MAX) {
      seen.delete(seen.values().next().value);
    }
    // Structure only, never message text.
    this.#log.debug(
      `msg room=${token} id=${m.id} type=${m.messageType} sys=${m.systemMessage || "-"} ` +
        `threadId=${m.threadId} isThread=${!!m.isThread} title=${m.threadTitle ? "yes" : "no"} ` +
        `replies=${m.threadReplies ?? "-"} parent=${m.parent?.id ?? "-"} parentThread=${m.parent?.threadId ?? "-"} ` +
        `-> ${isHidden(m) ? "update" : isThreadReply(m) ? "thread " + m.threadId : "room"}`,
    );
    if (isHidden(m)) {
      if (m.parent?.id) {
        await this.#emit("message-changed", token, m.parent);
      }
      return;
    }
    if (m.systemMessage && PARTICIPANT_EVENTS.has(m.systemMessage)) {
      this.refreshParticipants(token, true);
    }
    await this.#emit("message", room, m, extra);
  }

  #checkable(token, now) {
    return this.rooms.has(token) && !this.longPolled(token) && !(this.#lobby.get(token) > now);
  }

  /**
   * Fetch all messages of a room after the last seen one (oldest first) and deliver them. A zero-wait check
   * (timeout 0) waits for the check of the same room that is on its way, then fetches only if the room has a newer
   * last message than the one seen.
   */
  async fetchNew(room, { timeout = 0, signal } = {}) {
    if (timeout || signal) {
      return this.#fetchNew(room, { timeout, signal });
    }
    const token = room.token;
    const running = this.#checks.get(token);
    if (running) {
      await running.catch(() => {});
      if (lastIdOf(room) <= (this.#state.lastSeen[token] ?? 0)) {
        return;
      }
    }
    const check = this.#fetchNew(room, {}).finally(() => {
      if (this.#checks.get(token) === check) {
        this.#checks.delete(token);
      }
    });
    this.#checks.set(token, check);
    return check;
  }

  async #fetchNew(room, { timeout = 0, signal } = {}) {
    // A room that was never open: its history brings the messages up to the last one of the room list.
    let since = this.#state.lastSeen[room.token] ?? lastIdOf(room);
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await this.#client.newMessages(room.token, {
        since,
        limit: PAGE,
        timeout: page === 0 ? timeout : 0,
        signal: signal || this.#signal,
        background: !this.#inUse(room.token),
      });
      if (!batch.length) {
        break;
      }
      const msgs = batch.slice().sort((a, b) => a.id - b.id);
      const now = Date.now();
      for (const m of msgs) {
        await this.deliver(room, m, { delayed: now - m.timestamp * 1000 > 120000 });
      }
      since = Math.max(since, msgs[msgs.length - 1].id);
      this.setSeen(room.token, Math.max(since, this.#state.lastSeen[room.token] ?? 0)); // a check at the same time
      if (msgs.length < PAGE) {
        break;
      }
      if (page === MAX_PAGES - 1) {
        await this.#emit("more-messages", room.token);
      }
    }
    this.#fetched?.add(room.token);
  }

  /**
   * Up to `pages` requests (newest first) until `want` visible messages are there. A thread shows only its own
   * messages, also when the server ignored the threadId filter. before: only messages before this id (0: the newest).
   * @returns {Promise<{all: object[], isVisible: Function, complete: boolean}>} all: oldest first
   */
  async history(token, { threadId = 0, want, before = 0, pages = 10 }) {
    const isVisible = m => !isHidden(m) && (threadId ? threadOf(m) === threadId : !isThreadReply(m));
    const out = [];
    let complete = false;
    for (let page = 0; page < pages; page++) {
      const batch = await this.#client.history(token, {
        before,
        limit: HISTORY_PAGE,
        threadId,
        signal: this.#signal,
        background: !this.#inUse(token),
      });
      out.push(...batch);
      if (batch.length < HISTORY_PAGE) {
        complete = true;
        break;
      }
      before = Math.min(...batch.map(m => m.id));
      if (out.filter(isVisible).length >= want) {
        break;
      }
    }
    out.sort((a, b) => a.id - b.id);
    return { all: out, isVisible, complete };
  }

  /**
   * Check the open rooms for new messages, edits, deletes and reactions. Talk does not update the room list for
   * edits, deletes and reactions, so each room is asked directly. timeout 0: one quick check, answered from Talk's
   * cache when nothing changed. The long-polled room is not in it.
   * all: every open room, else only the rooms with news. A room that was fetched in this tick is not checked again.
   * first: rooms to check before the others (a push named them).
   */
  async #catchUp({ all = true, first = new Set() } = {}) {
    const tokens = new Set();
    for (const token of this.#openTokens()) {
      if ((all || this.#changed?.has(token)) && !this.#fetched?.has(token)) {
        tokens.add(token);
      }
    }
    const now = Date.now();
    const queue = [...tokens].filter(t => this.#checkable(t, now));
    queue.sort((a, b) => first.has(b) - first.has(a));
    let firstError = null;
    const worker = async () => {
      while (queue.length && !this.#stopped && !firstError) {
        const token = queue.shift();
        try {
          await this.fetchNew(this.rooms.get(token), { timeout: 0 });
        } catch (e) {
          if (e instanceof TalkError && e.status === 412) {
            // Talk answers 412 while the lobby of the room is closed to you. Try again in 5 minutes.
            if (!this.#lobby.has(token)) {
              this.#log.info(`catch-up ${token}: lobby closed (HTTP 412), next try in 5 min`);
              this.#emit("lobby-closed", token);
            }
            this.#lobby.set(token, Date.now() + LOBBY_RETRY_MS);
          } else if (e instanceof TalkError && e.kind === "client") {
            this.#log.warn(`catch-up ${token}: HTTP ${e.status}`);
          } else {
            firstError = e;
          }
        }
      }
    };
    const count = queue.length;
    await Promise.all(Array.from({ length: Math.min(CATCHUP_PARALLEL, count) }, worker));
    if (firstError) {
      throw firstError;
    }
    return count;
  }

  /** The conversation in use changed or was used again (active()): it gets the long poll. */
  longPoll() {
    if (!this.#live) {
      return;
    }
    if (this.#lpToken !== this.#active()) {
      this.#lpAbort?.abort(); // the loop goes on with the new room
    }
    if (!this.#lpRunning) {
      this.#lpRunning = true;
      this.#longPollLoop()
        .catch(e => this.#log.error("long poll", e))
        .finally(() => {
          this.#lpRunning = false;
          this.#lpToken = null;
        });
    }
  }

  async #longPollLoop() {
    while (!this.#stopped) {
      const token = this.#active();
      const room = token && this.rooms.get(token);
      const outer = this.#signal;
      if (!room || !outer || outer.aborted) {
        return;
      }
      const ctl = new AbortController();
      this.#lpAbort = ctl;
      this.#lpToken = token;
      const onAbort = () => ctl.abort();
      outer.addEventListener("abort", onAbort, { once: true });
      try {
        await this.fetchNew(room, { timeout: LONG_POLL_S, signal: ctl.signal });
      } catch (e) {
        if (e?.name === "AbortError") {
          continue; // room changed, or the connection stopped (loop condition)
        }
        if (e instanceof TalkError && e.kind === "auth") {
          this.#emit("error", e);
          return;
        }
        this.#log.warn(`long poll ${token}`, e);
        await new Promise(r => this.#platform.setTimeout(r, LONG_POLL_PAUSE_MS));
      } finally {
        outer.removeEventListener("abort", onAbort);
      }
    }
  }

  // --- read markers ---

  /** The id of the last message read in this room (Talk's read marker, or the last one that this sync sent). */
  readUpTo(token) {
    return Math.max(Number(this.rooms.get(token)?.lastReadMessage) || 0, this.#readSent.get(token) || 0);
  }

  async sendReadMarker(token, id) {
    const sent = this.#readSent.get(token) ?? this.rooms.get(token)?.lastReadMessage ?? 0;
    if (!this.#live || !id || id <= sent) {
      return;
    }
    try {
      await this.#client.setReadMarker(token, id);
      this.#readSent.set(token, id);
    } catch (e) {
      this.#log.warn(`read marker ${token}`, e);
    }
  }

  // --- participants ---

  /** The last participant list of a group room, or undefined. */
  participantsOf(token) {
    return this.#partList.get(token);
  }

  /** Load the participant list of a group room (at most every 5 min unless forced): event participants. */
  refreshParticipants(token, force = false) {
    const room = this.rooms.get(token);
    if (!room || isOneToOne(room.type) || room.type === T.NOTE_TO_SELF || room.type === T.CHANGELOG) {
      return;
    }
    if (!this.#live) {
      return;
    }
    if (this.#partBusy.has(token) || (!force && Date.now() - (this.#partAt.get(token) || 0) < PARTICIPANTS_TTL)) {
      return;
    }
    this.#partBusy.add(token);
    this.#partAt.set(token, Date.now());
    this.#client
      .participants(token, {
        includeStatus: this.#participantStatus(),
        signal: this.#signal,
        background: !this.#inUse(token),
      })
      .then(all => {
        // Invited groups and teams are listed as entries of their own: show people only.
        const list = all.filter(p => p && p.actorId && !["groups", "circles"].includes(p.actorType));
        this.#partList.set(token, list);
        return this.#emit("participants", token, list);
      })
      .catch(e => {
        if (e?.name !== "AbortError") {
          this.#log.warn(`participants ${token}`, e);
        }
      })
      .finally(() => this.#partBusy.delete(token));
  }

  // --- writes (the account checks each one first) ---

  post(token, { message, referenceId, threadId = 0, replyTo = 0 }) {
    return this.#client.post(token, { message, referenceId, threadId, replyTo });
  }

  /** The message with this referenceId in the newest 30 messages, or null (a send that timed out can be there). */
  async findSent(token, referenceId) {
    const recent = await this.#client.history(token, { limit: 30 });
    return recent.find(m => m.referenceId === referenceId) || null;
  }

  /**
   * Add (on) or remove a reaction.
   * @returns {Promise<{counts: object, self: string[]}>} the reactions of the message now; self: yours
   */
  async react(token, id, emoji, on) {
    const all = await this.#client.react(token, id, emoji, on);
    const counts = {};
    const self = [];
    for (const [e, actors] of Object.entries(all)) {
      counts[e] = Array.isArray(actors) ? actors.length : 0;
      if (Array.isArray(actors) && actors.some(a => a.actorType === "users" && sameId(a.actorId, this.#myId))) {
        self.push(e);
      }
      this.#keepReactors(token, id, e, actors);
    }
    return { counts, self };
  }

  /** Keep the people who reacted with one emoji: the cache entry is valid while their count stays the same. */
  #keepReactors(token, id, emoji, actors) {
    if (!Array.isArray(actors)) {
      return;
    }
    const key = `${token}/${id}/${emoji}`;
    this.#reactors.delete(key);
    this.#reactors.set(
      key,
      actors.filter(a => a && typeof a === "object"),
    );
    if (this.#reactors.size > REACTORS_MAX) {
      this.#reactors.delete(this.#reactors.keys().next().value);
    }
  }

  /** The cached people who reacted to message id with emoji, if the cache has n of them. */
  knownReactors(token, id, emoji, n) {
    const known = this.#reactors.get(`${token}/${id}/${emoji}`);
    return known && known.length === n ? known : null;
  }

  /** The people who reacted to message id with emoji: [{actorType, actorId, actorDisplayName}], from the server. */
  async reactors(token, id, emoji) {
    const byEmoji = await this.#client.reactors(token, id, emoji, { signal: this.#signal, background: true });
    this.#keepReactors(token, id, emoji, byEmoji[emoji]);
    return this.#reactors.get(`${token}/${id}/${emoji}`) || [];
  }

  /** Edit message id: event message-changed with its new state. */
  async edit(token, id, text) {
    const edited = await this.#client.edit(token, id, text);
    if (edited?.parent) {
      await this.#emit("message-changed", token, edited.parent);
    }
  }

  /** Delete message id for everyone: event message-changed with its new state. */
  async deleteMessage(token, id) {
    const deleted = await this.#client.deleteMessage(token, id);
    if (deleted?.parent) {
      await this.#emit("message-changed", token, deleted.parent);
    }
  }
}
