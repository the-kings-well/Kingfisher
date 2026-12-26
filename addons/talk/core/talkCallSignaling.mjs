/*
 * Call signaling: the messages that set up the WebRTC connections, and who is in the call.
 * The server tells which transport to use (GET signaling/settings, see signalingFor):
 * - InternalSignaling: Talk itself. Long poll GET …/signaling/{token}, messages with POST. Media go peer to peer
 *   (mesh). Needs the Nextcloud session of the call (CookieJar).
 * - ExternalSignaling: the High Performance Backend (spreed-signaling), a websocket. With the feature "mcu" the
 *   media go through its media server (Janus): one connection up, one connection down for each other person.
 * Both give the same events to the call engine:
 *   participants(list)  everyone in the conversation: {sessionId, inCall, userId, actorType, actorId,
 *                       nextcloudSessionId, internal}. sessionId is the signaling session (HPB or Talk).
 *   message(msg)        a message for this client: {from, type, roomType, sid, payload}
 *   state(name)         "connecting", "connected", "reconnecting", "session-changed"
 *   ended(reason)       "ended" (for everyone), "gone" (removed, or the conversation was deleted), "duplicate"
 *                       (joined again on another device with this session), "failed" (no connection)
 * Message formats: spreed docs/signaling-messages.md. Logs never contain session ids, tickets, SDP or names.
 */
import { TalkError } from "./talkApi.mjs";

const SPREED3 = "/ocs/v2.php/apps/spreed/api/v3";
const SESSION_RE = /^[A-Za-z0-9+/=_#.-]{1,512}$/;
const ROOM_TYPES = new Set(["video", "screen"]);
const POLL_RETRY_MS = 10000;
const POLL_MIN_MS = 1000; // the time between two polls when the server does not hold them
const POLL_MAX_FAILS = 30; // 5 minutes, as the web client
const WELCOME_MS = 3000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 16000;
const RECONNECT_MAX_TRIES = 12;

/** Signaling session ids come from the server: anything else is dropped. */
export function isSessionId(s) {
  return typeof s === "string" && SESSION_RE.test(s);
}

/**
 * The HPB websocket URL of the settings, or null. Only wss (with https it becomes wss). Several servers: the first.
 * Another host than the Nextcloud server is allowed: the admin sets it, and it gets a ticket, never the password.
 */
export function hpbUrl(server) {
  const first = (Array.isArray(server) ? server[0] : String(server || "").split(/[\s,]+/)[0]) || "";
  let u;
  try {
    u = new URL(first.replace(/^https:\/\//i, "wss://"));
  } catch (e) {
    return null;
  }
  if (u.protocol !== "wss:" || u.username || u.password || u.search || u.hash || !u.hostname) {
    return null;
  }
  return u.origin + u.pathname.replace(/\/+$/, "") + "/spreed";
}

/** "internal" or "external" from GET signaling/settings, or "" when the settings are not usable. */
export function signalingModeOf(settings) {
  if (!settings || typeof settings !== "object") {
    return "";
  }
  if (settings.server && settings.signalingMode !== "internal") {
    return hpbUrl(settings.server) ? "external" : "";
  }
  return "internal";
}

/** ICE servers for RTCPeerConnection: only stun:, turn: and turns: URLs. */
export function iceServersOf(settings) {
  const out = [];
  const urlsOf = s => (Array.isArray(s?.urls) ? s.urls : [s?.urls]).filter(u => typeof u === "string");
  for (const s of Array.isArray(settings?.stunservers) ? settings.stunservers : []) {
    const urls = urlsOf(s).filter(u => /^stun:/i.test(u));
    if (urls.length) {
      out.push({ urls });
    }
  }
  for (const s of Array.isArray(settings?.turnservers) ? settings.turnservers : []) {
    const urls = urlsOf(s).filter(u => /^turns?:/i.test(u));
    if (urls.length && typeof s.username === "string" && typeof s.credential === "string") {
      out.push({ urls, username: s.username, credential: s.credential });
    }
  }
  return out;
}

/** A participant from usersInRoom (internal) or a participants event (HPB), with only the fields that are used. */
export function participantOf(raw) {
  const sessionId = raw?.sessionId ?? raw?.sessionid;
  if (!isSessionId(sessionId)) {
    return null;
  }
  const str = v => (typeof v === "string" ? v : "");
  return {
    sessionId,
    inCall: Number(raw.inCall ?? raw.incall) | 0,
    userId: str(raw.userId ?? raw.userid),
    actorType: str(raw.actorType),
    actorId: str(raw.actorId),
    nextcloudSessionId: str(raw.nextcloudSessionId ?? raw.roomsessionid) || sessionId,
    internal: raw.internal === true,
    virtual: raw.virtual === true,
  };
}

/** A received message, checked: {from, type, roomType, sid, payload}, or null. */
export function messageOf(data, from) {
  if (!data || typeof data !== "object" || !isSessionId(from) || typeof data.type !== "string") {
    return null;
  }
  const roomType = data.roomType === undefined ? "video" : data.roomType;
  if (!ROOM_TYPES.has(roomType)) {
    return null;
  }
  const sid = data.sid === undefined || data.sid === null ? "" : String(data.sid);
  return { from, type: data.type, roomType, sid: sid.slice(0, 64), payload: data.payload };
}

class SignalingBase {
  /** timers: the platform ({setTimeout, clearTimeout}). */
  constructor({ log = () => {}, timers = globalThis } = {}) {
    this._clock = timers;
    this._handlers = new Map();
    this._log = log;
    this._closed = false;
    this._people = new Map(); // sessionId -> participant
    this._early = []; // messages before the first "message" listener
    this.sessionId = "";
    this.features = new Set();
  }

  on(event, fn) {
    if (!this._handlers.has(event)) {
      this._handlers.set(event, []);
    }
    this._handlers.get(event).push(fn);
    // Messages that came before the call engine listened (an offer right after the call join): now.
    if (event === "message" && this._early.length) {
      const early = this._early.splice(0);
      Promise.resolve().then(() => early.forEach(m => fn(m)));
    }
  }

  _emit(event, ...args) {
    if (event === "message" && !this._handlers.get("message")?.length) {
      this._early.push(args[0]);
      return;
    }
    for (const fn of this._handlers.get(event) || []) {
      try {
        fn(...args);
      } catch (e) {
        this._log(`${event} handler`, e);
      }
    }
  }

  get mcu() {
    return false;
  }

  /** true: the signaling server checks that the sender of a "control" message may send it. */
  get checksControl() {
    return false;
  }

  participants() {
    return [...this._people.values()];
  }

  _setPeople(list) {
    this._people = new Map();
    for (const raw of list) {
      const p = participantOf(raw);
      if (p) {
        this._people.set(p.sessionId, p);
      }
    }
    this._emit("participants", this.participants());
  }

  _end(reason) {
    if (this._closed) {
      return;
    }
    this._log(`signaling ended: ${reason}`);
    this.close();
    this._emit("ended", reason);
  }
}

/** Talk's own signaling (no HPB): long poll and POST, with the session cookies of the call. */
export class InternalSignaling extends SignalingBase {
  /** requests: the CallRequests of the call (talkClient), with the Nextcloud session of the call. */
  constructor({ requests, log, timers }) {
    super({ log, timers });
    this._requests = requests;
    this._queue = [];
    this._sending = false;
    this._fails = 0;
  }

  async connect() {
    this._emit("state", "connected");
  }

  /** sessionId: the Talk session of joinRoom (participants/active). The same id is the signaling session. */
  async joinRoom(sessionId) {
    this.sessionId = sessionId;
    this._poll();
  }

  async _poll() {
    while (!this._closed) {
      this._pollAbort = new AbortController();
      const started = Date.now();
      let messages;
      try {
        messages = await this._requests.pollSignaling({ signal: this._pollAbort.signal });
      } catch (e) {
        if (this._closed || e?.name === "AbortError") {
          return;
        }
        if (this._pollFailed(e)) {
          return;
        }
        await this._pause(POLL_RETRY_MS);
        continue;
      }
      if (this._fails) {
        this._fails = 0;
        this._emit("state", "connected");
      }
      this._receive(messages);
      if (!messages.some(m => m?.type === "message") && Date.now() - started < POLL_MIN_MS) {
        await this._pause(POLL_MIN_MS);
      }
    }
  }

  _pause(ms) {
    return new Promise(r => (this._retryTimer = this._clock.setTimeout(r, ms)));
  }

  /** true: stop polling. */
  _pollFailed(e) {
    const status = e instanceof TalkError ? e.status : 0;
    if (status === 409) {
      this._end("duplicate");
      return true;
    }
    if (status === 400 || status === 403 || status === 404 || e?.kind === "auth") {
      this._end("gone");
      return true;
    }
    this._fails++;
    this._log(`signaling poll failed (${status || "network"}), try ${this._fails}`);
    if (this._fails === 1) {
      this._emit("state", "reconnecting");
    }
    if (this._fails >= POLL_MAX_FAILS) {
      this._end("failed");
      return true;
    }
    return false;
  }

  _receive(list) {
    for (const item of list) {
      if (item?.type === "usersInRoom") {
        this._setPeople(Array.isArray(item.data) ? item.data : []);
      } else if (item?.type === "message") {
        let data = item.data;
        if (typeof data === "string") {
          try {
            data = JSON.parse(data);
          } catch (e) {
            continue;
          }
        }
        const msg = messageOf(data, data?.from);
        if (msg) {
          this._emit("message", msg);
        }
      }
    }
  }

  /** data: {type, roomType, sid, payload}. Sent in order; messages that wait go in one request. */
  send(to, data) {
    if (this._closed || !isSessionId(to)) {
      return;
    }
    this._queue.push({ ev: "message", fn: JSON.stringify({ ...data, to }), sessionId: this.sessionId });
    this._flush();
  }

  async _flush() {
    if (this._sending || !this._queue.length || this._closed) {
      return;
    }
    this._sending = true;
    const batch = this._queue.splice(0);
    try {
      await this._requests.sendSignaling(JSON.stringify(batch));
    } catch (e) {
      this._log(`signaling send failed (${e?.status || "network"})`);
    } finally {
      this._sending = false;
    }
    this._flush();
  }

  requestOffer() {
    // Only with an HPB media server.
  }

  sendOffer() {
    // Only with an HPB media server.
  }

  close() {
    this._closed = true;
    this._pollAbort?.abort();
    this._clock.clearTimeout(this._retryTimer);
    this._queue = [];
  }
}

/** The High Performance Backend: a websocket with hello, room join, messages and events. */
export class ExternalSignaling extends SignalingBase {
  /**
   * settings: GET signaling/settings. server: the Nextcloud server (for the auth backend URL).
   * WebSocket: the constructor to use.
   * refreshSettings: async () => new settings, for a new ticket after an auth error.
   */
  constructor({ settings, server, token, WebSocket, refreshSettings, log, timers }) {
    super({ log, timers });
    this._settings = settings;
    this._token = token;
    this._url = hpbUrl(settings.server);
    this._backend = server + `${SPREED3}/signaling/backend`;
    this._WebSocket = WebSocket;
    this._refreshSettings = refreshSettings;
    this._nextId = 1;
    this._callbacks = new Map();
    this._retryMs = RECONNECT_MIN_MS;
    this._tries = 0;
    this._resumeId = "";
    this._roomSession = "";
    this._joined = false;
    this._roomWait = null; // {resolve, reject} of joinRoom, until the server answers
    this._names = new Map(); // HPB session -> display name of the join event
  }

  get mcu() {
    return this.features.has("mcu");
  }

  get checksControl() {
    return true;
  }

  /** Resolves after the hello answer. */
  connect() {
    return new Promise((resolve, reject) => {
      this._onHello = { resolve, reject };
      this._open();
    });
  }

  _open() {
    if (this._closed) {
      return;
    }
    this._emit("state", this._resumeId ? "reconnecting" : "connecting");
    let ws;
    try {
      ws = new this._WebSocket(this._url);
    } catch (e) {
      this._later("not opened");
      return;
    }
    this._ws = ws;
    this._welcomed = false;
    const mine = () => this._ws === ws && !this._closed;
    ws.onopen = () => {
      if (mine()) {
        // Wait for "welcome" (the server features): hello v2 needs the feature "hello-v2".
        this._welcomeTimer = this._clock.setTimeout(() => mine() && this._hello(), WELCOME_MS);
      }
    };
    ws.onmessage = event => {
      if (!mine()) {
        return;
      }
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch (e) {
        return;
      }
      this._receive(msg);
    };
    ws.onclose = event => {
      if (mine()) {
        this._ws = null;
        this._callbacks.clear(); // no answer comes any more
        this._later(`closed (${event.code})`);
      }
    };
  }

  _later(why) {
    if (this._closed) {
      return;
    }
    this._tries++;
    if (this._tries > RECONNECT_MAX_TRIES) {
      this._failHello(new TalkError("network", 0, "No connection to the signaling server."));
      this._end("failed");
      return;
    }
    // Jitter, so that all clients of a server do not connect at the same time after an outage.
    const wait = this._retryMs / 2 + Math.random() * this._retryMs;
    this._log(`signaling ${why}, again in ${Math.round(wait / 1000)} s`);
    this._emit("state", "reconnecting");
    this._clock.clearTimeout(this._reconnectTimer);
    this._reconnectTimer = this._clock.setTimeout(() => this._open(), wait);
    this._retryMs = Math.min(RECONNECT_MAX_MS, this._retryMs * 2);
  }

  _send(msg, callback) {
    if (!this._ws || this._ws.readyState !== 1) {
      return false;
    }
    if (callback) {
      msg.id = String(this._nextId++);
      this._callbacks.set(msg.id, callback);
    }
    this._ws.send(JSON.stringify(msg));
    return true;
  }

  _hello() {
    this._clock.clearTimeout(this._welcomeTimer);
    if (this._resumeId) {
      this._send({ type: "hello", hello: { version: "1.0", resumeid: this._resumeId } }, m =>
        this._helloAnswer(m, true),
      );
      return;
    }
    const params = this._settings.helloAuthParams || {};
    const v2 = this.features.has("hello-v2") && params["2.0"];
    const version = v2 ? "2.0" : "1.0";
    const auth = {
      url: this._backend,
      params: params[version] || { userid: this._settings.userId, ticket: this._settings.ticket },
    };
    this._send({ type: "hello", hello: { version, auth } }, m => this._helloAnswer(m, false));
  }

  async _helloAnswer(msg, resuming) {
    if (msg.type === "error") {
      const code = String(msg.error?.code || "");
      this._log(`signaling hello refused: ${code.slice(0, 40)}`);
      if (resuming && code === "no_such_session") {
        this._resumeId = "";
        this._hello();
        return;
      }
      if (
        /^(token_expired|invalid_token|invalid_ticket|auth_failed)$/.test(code) &&
        this._refreshSettings &&
        !this._refreshed
      ) {
        this._refreshed = true; // once: a second refusal is not a stale ticket
        try {
          this._settings = await this._refreshSettings();
          this._hello();
          return;
        } catch (e) {
          // fall through: failed
        }
      }
      this._failHello(new TalkError("client", 0, "The signaling server refused the login."));
      this._end("failed");
      return;
    }
    const hello = msg.hello || {};
    if (!isSessionId(hello.sessionid)) {
      this._end("failed");
      return;
    }
    const changed = !!this.sessionId && hello.sessionid !== this.sessionId;
    this.sessionId = hello.sessionid;
    if (!resuming || !hello.resumeid) {
      this._resumeId = typeof hello.resumeid === "string" ? hello.resumeid : "";
    }
    for (const f of hello.server?.features || []) {
      this.features.add(String(f));
    }
    this._tries = 0;
    this._retryMs = RECONNECT_MIN_MS;
    this._refreshed = false;
    this._emit("state", "connected");
    if (this._onHello) {
      this._onHello.resolve();
      this._onHello = null;
    }
    if (changed) {
      // A new HPB session: the old peer connections and session ids are gone.
      this._people = new Map();
      this._emit("state", "session-changed");
    }
    if (this._joined && (changed || this._roomWait)) {
      this._sendRoom(); // a new session, or the old connection closed before the answer
    }
  }

  _failHello(err) {
    if (this._onHello) {
      this._onHello.reject(err);
      this._onHello = null;
    }
  }

  /** roomSessionId: the Talk session of joinRoom (participants/active). Resolves after the HPB room answer. */
  joinRoom(roomSessionId) {
    this._roomSession = roomSessionId;
    this._joined = true;
    return new Promise((resolve, reject) => {
      this._roomWait = { resolve, reject };
      if (!this._sendRoom()) {
        this._roomAnswer(new TalkError("network", 0, "No connection to the signaling server."));
      }
    });
  }

  _sendRoom() {
    return this._send({ type: "room", room: { roomid: this._token, sessionid: this._roomSession } }, msg => {
      if (msg.type !== "error" || msg.error?.code === "already_joined") {
        this._roomAnswer();
        return;
      }
      this._log(`signaling room refused: ${String(msg.error?.code || "").slice(0, 40)}`);
      if (this._roomWait) {
        this._roomAnswer(new TalkError("client", 0, "The signaling server refused the conversation."));
      } else {
        this._end("gone");
      }
    });
  }

  _roomAnswer(err = null) {
    const wait = this._roomWait;
    this._roomWait = null;
    if (err) {
      wait?.reject(err);
    } else {
      wait?.resolve();
    }
  }

  _receive(msg) {
    if (msg.id && this._callbacks.has(msg.id)) {
      const cb = this._callbacks.get(msg.id);
      this._callbacks.delete(msg.id);
      cb(msg);
      return;
    }
    switch (msg.type) {
      case "welcome":
        for (const f of msg.welcome?.features || []) {
          this.features.add(String(f));
        }
        if (!this._welcomed) {
          this._welcomed = true;
          this._hello();
        }
        break;
      case "event":
        this._event(msg.event || {});
        break;
      case "message":
      case "control":
        this._peerMessage(msg);
        break;
      case "room":
        if (this._joined && msg.room?.roomid !== this._token) {
          this._end("gone"); // moved out of the conversation by the server
        }
        break;
      case "bye":
        this._end("gone");
        break;
      case "error":
        this._log(`signaling error: ${String(msg.error?.code || "").slice(0, 40)}`);
        break;
    }
  }

  /** A message of another client ("message"), or a moderator action ("control", only its payload). */
  _peerMessage(msg) {
    const m =
      msg.type === "control"
        ? messageOf({ type: "control", roomType: "video", payload: msg.control?.data }, msg.control?.sender?.sessionid)
        : messageOf(msg.message?.data, msg.message?.sender?.sessionid);
    if (m && (m.type !== "control" || msg.type === "control")) {
      this._emit("message", m);
    }
  }

  _event(ev) {
    if (ev.target === "room" && ev.type === "join") {
      for (const s of Array.isArray(ev.join) ? ev.join : []) {
        if (!isSessionId(s?.sessionid)) {
          continue;
        }
        const name = s.user?.displayname;
        if (typeof name === "string") {
          this._names.set(s.sessionid, name);
        }
        if (!this._people.has(s.sessionid)) {
          const p = participantOf({ sessionid: s.sessionid, userid: s.userid, roomsessionid: s.roomsessionid });
          if (p) {
            this._people.set(p.sessionId, p);
          }
        }
      }
      this._emit("participants", this.participants());
    } else if (ev.target === "room" && ev.type === "leave") {
      for (const id of Array.isArray(ev.leave) ? ev.leave : []) {
        this._people.delete(id);
        this._names.delete(id);
      }
      this._emit("participants", this.participants());
    } else if (ev.target === "participants" && ev.type === "update") {
      this._participantsUpdate(ev.update || {});
    } else if (ev.target === "roomlist" && ev.type === "disinvite") {
      const rooms = Array.isArray(ev.disinvite) ? ev.disinvite : [ev.disinvite];
      if (rooms.some(r => r?.roomid === this._token)) {
        this._end("gone");
      }
    }
  }

  _participantsUpdate(update) {
    if (update.roomid && update.roomid !== this._token) {
      return;
    }
    if (update.all && !Number(update.incall)) {
      this._end("ended");
      return;
    }
    if (Array.isArray(update.users)) {
      // A snapshot: who is in the call now. Others in the room stay, but they are not in the call.
      const inCall = new Map();
      for (const raw of update.users) {
        const p = participantOf(raw);
        if (p) {
          inCall.set(p.sessionId, p);
        }
      }
      for (const [id, p] of this._people) {
        if (!inCall.has(id)) {
          this._people.set(id, { ...p, inCall: 0 });
        }
      }
      for (const [id, p] of inCall) {
        this._people.set(id, p);
      }
    }
    for (const raw of Array.isArray(update.changed) ? update.changed : []) {
      const p = participantOf(raw);
      if (p) {
        this._people.set(p.sessionId, { ...this._people.get(p.sessionId), ...p });
      }
    }
    this._emit("participants", this.participants());
  }

  /** The display name from the join event of the session, or "". */
  nameOf(sessionId) {
    return this._names.get(sessionId) || "";
  }

  send(to, data) {
    if (this._closed || !isSessionId(to)) {
      return;
    }
    if (data.type === "control") {
      this._send({ type: "control", control: { recipient: { type: "session", sessionid: to }, data: data.payload } });
      return;
    }
    this._send({ type: "message", message: { recipient: { type: "session", sessionid: to }, data: { ...data, to } } });
  }

  /** Asks the media server for an offer with the media of the session (feature "mcu"). */
  requestOffer(to, roomType = "video") {
    this._askServer("requestoffer", to, roomType);
  }

  /** Asks the media server to offer the own media to the session: a screen share, which others cannot know of. */
  sendOffer(to, roomType) {
    this._askServer("sendoffer", to, roomType);
  }

  _askServer(type, to, roomType) {
    if (!this._closed && isSessionId(to)) {
      this._send({
        type: "message",
        message: { recipient: { type: "session", sessionid: to }, data: { type, roomType } },
      });
    }
  }

  close() {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._clock.clearTimeout(this._reconnectTimer);
    this._clock.clearTimeout(this._welcomeTimer);
    this._failHello(new TalkError("network", 0, "Closed."));
    this._roomAnswer(new TalkError("network", 0, "No connection to the signaling server."));
    const ws = this._ws;
    this._ws = null;
    try {
      if (ws?.readyState === 1) {
        ws.send(JSON.stringify({ type: "bye", bye: {} })); // the server does not keep the session for a resume
      }
      ws?.close();
    } catch (e) {
      // closed already
    }
  }
}

/** The transport for the settings. requests: the CallRequests of the call (talkClient). */
export function signalingFor(settings, { requests, server, WebSocket, refreshSettings, log, timers }) {
  const mode = signalingModeOf(settings);
  if (mode === "external") {
    return new ExternalSignaling({ settings, server, token: requests?.token, WebSocket, refreshSettings, log, timers });
  }
  if (mode === "internal") {
    return new InternalSignaling({ requests, log, timers });
  }
  throw new TalkError("config", 0, "The signaling server of this Nextcloud is not usable (it must use https).");
}
