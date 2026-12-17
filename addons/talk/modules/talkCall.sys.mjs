/*
 * Calls of a Talk account: what a conversation allows, the call session (REST and signaling), and ringing.
 * - CallSession: joins the conversation with a new Nextcloud session (Talk keeps the call session in it, so the
 *   requests use a CookieJar), reads the signaling settings, joins the call and leaves it again. The call window
 *   (call/call.mjs) uses one session and the WebRTC engine (talkCallEngine).
 * - One call at a time in Thunderbird (activeCall). Closing the call window leaves the call.
 * - Ringing: Talk makes a "call" notification for the people that it rings (one-to-one, and groups by their
 *   notification setting). A room with a new call and such a notification opens the ring window
 *   (call/ring.html), for at most RING_MS after the call started. The ring stops when the call ends or when you
 *   join it (also on another device).
 * - The window code updates its call bars on the observer topic CALL_TOPIC.
 * Logs never contain session ids, tickets or names.
 */
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { CookieJar, ROOM_TYPE, TalkError, checkToken } from "./talkApi.sys.mjs";
import { stripBidi } from "./talkFormat.sys.mjs";
import { CALL_FLAGS } from "./talkCallEngine.sys.mjs";
import { iceServersOf, isSessionId, signalingFor, signalingModeOf } from "./talkCallSignaling.sys.mjs";

const SPREED3 = "/ocs/v2.php/apps/spreed/api/v3";
const SPREED4 = "/ocs/v2.php/apps/spreed/api/v4";
const NOTIFICATIONS = "/ocs/v2.php/apps/notifications/api/v2/notifications";
const CALL_URL = "chrome://nctalkcall/content/call.html";
const RING_URL = "chrome://nctalkcall/content/ring.html";
export const CALL_TOPIC = "nctalk-call-changed";
export const RING_MS = 45 * 1000;
const RING_CHECK_MS = 300;

/** Talk attendee permissions (docs/constants.md). */
export const PERMISSIONS = Object.freeze({
  CUSTOM: 1,
  START_CALL: 2,
  JOIN_CALL: 4,
  PUBLISH_AUDIO: 16,
  PUBLISH_VIDEO: 32,
});

const MODERATOR_TYPES = new Set([1, 2, 6]); // owner, moderator, guest moderator

/**
 * What the user can do with calls in the room.
 * @returns {{start: boolean, join: boolean, audio: boolean, video: boolean, reason: string}}
 *   reason: why calls are not possible ("" when they are, or when the room never has calls).
 */
export function callAbility({ room, callConfig = {}, sendMode = "all" }) {
  const none = reason => ({ start: false, join: false, audio: false, video: false, reason });
  if (!room || room.type === ROOM_TYPE.NOTE_TO_SELF || room.type === ROOM_TYPE.CHANGELOG) {
    return none("");
  }
  if (sendMode === "note-to-self") {
    return none("Calls are off in safe mode (account setting Sending).");
  }
  if (callConfig.enabled === false) {
    return none("Calls are turned off on this Nextcloud server.");
  }
  if (callConfig["end-to-end-encryption"] === true) {
    return none("This server encrypts calls end to end. KingsWell Kingfisher Talk cannot join such calls yet.");
  }
  if (room.readOnly === 1) {
    return none("This conversation is read-only.");
  }
  if (room.lobbyState === 1 && !MODERATOR_TYPES.has(room.participantType)) {
    return none("The lobby of this conversation is active.");
  }
  // No permissions field (older Talk): everything is allowed.
  const perms = Number.isInteger(room.permissions) ? room.permissions : -1;
  const has = bit => perms === -1 || (perms & bit) !== 0;
  const join = has(PERMISSIONS.JOIN_CALL);
  const start = join && has(PERMISSIONS.START_CALL);
  const reason = !join ? "You may not join calls in this conversation." : "";
  return { start, join, audio: has(PERMISSIONS.PUBLISH_AUDIO), video: has(PERMISSIONS.PUBLISH_VIDEO), reason };
}

/** Recording consent: needed when the server requires it, or when it is optional and the room requires it. */
export function needsConsent(callConfig = {}, room = {}) {
  const level = Number(callConfig["recording-consent"]) || 0;
  return level === 1 || (level === 2 && room.recordingConsent === 1);
}

/** The call flags: in the call, with the media that the user has and may send. */
export function callFlagsFor({ audio, video }) {
  return CALL_FLAGS.IN_CALL | (audio ? CALL_FLAGS.WITH_AUDIO : 0) | (video ? CALL_FLAGS.WITH_VIDEO : 0);
}

/** The call notifications of Talk: token -> notification id. */
export function callNotifications(list) {
  const out = new Map();
  for (const n of Array.isArray(list) ? list : []) {
    const token = String(n?.object_id ?? "");
    if (n?.app === "spreed" && n.object_type === "call" && /^[A-Za-z0-9]{4,64}$/.test(token)) {
      out.set(token, Number(n.notification_id) || 0);
    }
  }
  return out;
}

/** true: ring for the room now. */
export function shouldRing({ room, notified, nowMs, dismissed, activeToken }) {
  if (!room?.hasCall || !notified || room.token === activeToken) {
    return false;
  }
  if ((Number(room.participantFlags) || 0) & CALL_FLAGS.IN_CALL) {
    return false; // in the call already (this device or another one)
  }
  const started = (Number(room.callStartTime) || 0) * 1000;
  if (!started || nowMs - started > RING_MS || dismissed.has(ringKey(room))) {
    return false;
  }
  return true;
}

export function ringKey(room) {
  return `${room.token}:${room.callStartTime || 0}`;
}

let nextId = 1;
const sessions = new Map(); // id -> CallSession (the call window finds its session with ?session=id)
const rings = new Map(); // id -> ring record (the ring window finds it with ?ring=id)
let active = null; // the CallSession of the call in progress

export function activeCall() {
  return active;
}
export function sessionById(id) {
  return sessions.get(Number(id)) || null;
}
export function ringById(id) {
  return rings.get(Number(id)) || null;
}

function notifyChanged(token) {
  try {
    Services.obs.notifyObservers(null, CALL_TOPIC, token || "");
  } catch (e) {
    // no observer service (unit tests)
  }
}

/** One call: REST with its own Nextcloud session, signaling settings, signaling. Used by the call window. */
export class CallSession {
  /** video: the user started or accepted the call with the camera on. prejoin: show the device check first. */
  constructor(account, token, { video = false, prejoin = false } = {}) {
    this.id = nextId++;
    this.account = account;
    this.token = checkToken(token);
    this.video = video;
    this.prejoin = prejoin;
    this.jar = new CookieJar();
    this.state = "new"; // new, joining, joined, left
    this.mode = "";
    this.flags = 0;
    this.names = new Map(); // Talk session id or "type/id" -> {name, actorType, actorId}
    sessions.set(this.id, this);
  }

  get room() {
    return this.account._rooms.get(this.token) || null;
  }

  get title() {
    return stripBidi(this.room?.displayName) || "Call";
  }

  get ability() {
    return this.account.callAbilityFor(this.token);
  }

  get consentNeeded() {
    return needsConsent(this.account._callConfig, this.room || {});
  }

  log(msg) {
    this.account.LOG(`call: ${msg}`);
  }

  _ocs(method, path, opts = {}) {
    return this.account._api.ocs(method, path, { ...opts, jar: this.jar });
  }

  /** Joins the conversation (a new Talk session) and reads the signaling settings. */
  async prepare() {
    this.state = "joining";
    const res = await this._ocs("POST", `${SPREED4}/room/${this.token}/participants/active`, { body: { force: true } });
    const sid = res.data?.sessionId;
    if (!isSessionId(sid)) {
      throw new TalkError("client", 0, "The server gave no session for the call.");
    }
    this.roomSessionId = sid;
    this.settings = await this._readSettings();
    this.mode = signalingModeOf(this.settings);
    this.iceServers = iceServersOf(this.settings);
    this.log(`signaling ${this.mode || "unusable"}, ice servers ${this.iceServers.length}`);
    this.loadNames().catch(e => this.log(`names: ${e.status || e.message}`));
  }

  async _readSettings() {
    const res = await this._ocs("GET", `${SPREED3}/signaling/settings`, { query: { token: this.token } });
    return res.data || {};
  }

  /** Connects the signaling and joins the call. Resolves with the signaling. */
  async start({ audio, video, consent = false }) {
    const opts = {
      api: this.account._api,
      token: this.token,
      jar: this.jar,
      server: this.account._server,
      WebSocket: this.mode === "external" ? this._webSocket() : null,
      refreshSettings: () => this._readSettings(),
      log: msg => this.log(msg),
    };
    this.signaling = signalingFor(this.settings, opts);
    await this.signaling.connect();
    await this.signaling.joinRoom(this.roomSessionId);
    this.flags = callFlagsFor({ audio, video });
    const body = { flags: this.flags, silent: false };
    if (consent) {
      body.recordingConsent = true;
    }
    await this._ocs("POST", `${SPREED4}/call/${this.token}`, { body });
    this.state = "joined";
    active = this;
    this.account._stopRing(this.token);
    notifyChanged(this.token);
    return this.signaling;
  }

  /** System code has no WebSocket without a window: a windowless browser gives one (as in talkPush). */
  _webSocket() {
    this._windowless ||= Services.appShell.createWindowlessBrowser(true);
    return this._windowless.document.defaultView.WebSocket;
  }

  async setFlags(flags) {
    if (this.state !== "joined" || flags === this.flags) {
      return;
    }
    this.flags = flags;
    await this._ocs("PUT", `${SPREED4}/call/${this.token}`, { body: { flags } }).catch(e =>
      this.log(`flags: ${e.status || e.message}`),
    );
  }

  /** Display names of the people in the conversation, for the tiles. */
  async loadNames() {
    const res = await this._ocs("GET", `${SPREED4}/room/${this.token}/participants`);
    for (const p of Array.isArray(res.data) ? res.data : []) {
      const who = {
        name: typeof p.displayName === "string" ? stripBidi(p.displayName).slice(0, 200) : "",
        actorType: String(p.actorType || ""),
        actorId: String(p.actorId || ""),
      };
      this.names.set(`${who.actorType}/${who.actorId}`, who);
      for (const s of Array.isArray(p.sessionIds) ? p.sessionIds : []) {
        if (isSessionId(s)) {
          this.names.set(s, who);
        }
      }
    }
    this.onNames?.();
  }

  /** {name, actorType, actorId} of a participant of the signaling. */
  who(p) {
    const byActor = p.actorType && this.names.get(`${p.actorType}/${p.actorId}`);
    const byUser = p.userId && this.names.get(`users/${p.userId}`);
    const known = byActor || byUser || this.names.get(p.nextcloudSessionId) || this.names.get(p.sessionId);
    const hpbName = stripBidi(this.signaling?.nameOf?.(p.sessionId)).slice(0, 200);
    return {
      name: known?.name || hpbName || (p.userId ? p.userId : "Guest"),
      actorType: known?.actorType || (p.userId ? "users" : "guests"),
      actorId: known?.actorId || p.userId || "",
    };
  }

  /** Leaves the call and the conversation session. Runs once, also when the window is already closed. */
  async leave() {
    if (this.state === "left") {
      return;
    }
    const wasJoined = this.state === "joined";
    this.state = "left";
    if (active === this) {
      active = null;
    }
    sessions.delete(this.id);
    notifyChanged(this.token);
    this.signaling?.close();
    try {
      if (wasJoined) {
        await this._ocs("DELETE", `${SPREED4}/call/${this.token}`);
      }
      if (this.roomSessionId) {
        await this._ocs("DELETE", `${SPREED4}/room/${this.token}/participants/active`);
      }
    } catch (e) {
      this.log(`leave: ${e.status || e.message}`);
    } finally {
      this._windowless?.close();
      this._windowless = null;
      this.jar.clear();
    }
  }
}

/** Opens a chrome window of the add-on (call or ring). */
function openWindow(url, name, features) {
  return Services.ww.openWindow(null, url, name, `chrome,dialog=no,${features}`, null);
}

/** Calls and ringing: methods of TalkAccount. */
export const CallMethods = {
  /** After the connection: the call settings of the server (capabilities config.call). */
  _initCalls(spreedConfig) {
    this._callConfig = spreedConfig?.call || {};
    this._ringing ||= new Map(); // token -> ring record
    this._ringDismissed ||= new Set();
    this._ringPending ||= new Set();
    this._callPrev ||= new Map(); // token -> {hasCall, callStartTime, participantFlags} of the last room list
  },

  callAbilityFor(token) {
    return callAbility({
      room: this._rooms.get(token),
      callConfig: this._callConfig || {},
      sendMode: this._setting("sendMode"),
    });
  },

  /** The call of this account in the room, if this Thunderbird is in it. */
  callIn(token) {
    return active && active.account === this && active.token === token ? active : null;
  },

  /**
   * Starts or joins the call of the room in a call window. When another call is active, it asks first.
   * @returns {CallSession|null}
   */
  startCall(token, { video = false, prejoin = false } = {}) {
    const mine = this.callIn(token);
    if (mine) {
      mine.window?.focus();
      return mine;
    }
    const ability = this.callAbilityFor(token);
    const room = this._rooms.get(token);
    if (!(room?.hasCall ? ability.join : ability.start)) {
      this._alert("Call", ability.reason || "You may not start a call in this conversation.");
      return null;
    }
    if (active) {
      if (!this._ask("Call", "You are in another call. Leave it and join this one?", "Leave and join")) {
        return null;
      }
      active.window?.close();
      active.leave();
    }
    this._stopRing(token);
    const session = new CallSession(this, token, { video, prejoin });
    session.window = openWindow(
      `${CALL_URL}?session=${session.id}`,
      `nctalk-call-${session.id}`,
      "resizable,centerscreen,width=960,height=640",
    );
    return session;
  },

  /** Called for each room of the room list. */
  _callRoomUpdate(room) {
    if (!this._ringing) {
      return;
    }
    const before = this._callPrev.get(room.token);
    this._callPrev.set(room.token, {
      hasCall: !!room.hasCall,
      callStartTime: room.callStartTime,
      participantFlags: room.participantFlags,
    });
    const ring = this._ringing.get(room.token);
    const inCall = (Number(room.participantFlags) || 0) & CALL_FLAGS.IN_CALL;
    if (ring && (!room.hasCall || inCall || ring.key !== ringKey(room))) {
      this._stopRing(room.token);
    }
    // A new call: also when the last one ended and this one started between two room lists.
    if (room.hasCall && (!before?.hasCall || before.callStartTime !== room.callStartTime)) {
      this._ringPending.add(room.token);
      clearTimeout(this._ringTimer);
      this._ringTimer = setTimeout(() => this._ringCheck(), RING_CHECK_MS);
    }
    if (!!before?.hasCall !== !!room.hasCall || before?.participantFlags !== room.participantFlags) {
      notifyChanged(room.token);
    }
  },

  /** Rooms with a new call: ring if Talk made a call notification for you. */
  async _ringCheck() {
    const tokens = [...this._ringPending];
    this._ringPending.clear();
    if (!tokens.length || this._stopped) {
      return;
    }
    let list;
    try {
      list = (await this._api.ocs("GET", NOTIFICATIONS, { signal: this._abort?.signal })).data;
    } catch (e) {
      this.LOG(`call: notifications ${e.status || "network"}`);
      return;
    }
    this._ringFromNotifications(list, new Set(tokens));
  },

  /** Also from the push check (talkPush), which reads the notifications anyway. only: limit to these rooms. */
  _ringFromNotifications(list, only = null) {
    if (!this._ringing || this._stopped) {
      return;
    }
    const notified = callNotifications(list);
    for (const [token] of notified) {
      const room = this._rooms.get(token);
      if ((only && !only.has(token)) || !room || this._ringing.has(token)) {
        continue;
      }
      const ok = shouldRing({
        room,
        notified: true,
        nowMs: Date.now(),
        dismissed: this._ringDismissed,
        activeToken: active?.account === this ? active.token : "",
      });
      if (ok && this.callAbilityFor(token).join) {
        this._startRing(room);
      }
    }
  },

  _startRing(room) {
    const record = {
      id: nextId++,
      account: this,
      token: room.token,
      key: ringKey(room),
      title: stripBidi(room.displayName),
      oneToOne: room.type === ROOM_TYPE.ONE_TO_ONE,
      actorId: room.type === ROOM_TYPE.ONE_TO_ONE ? String(room.name || "") : "",
      busy: !!active,
      accept: ({ video }) => {
        this._stopRing(room.token);
        this.startCall(room.token, { video });
      },
      decline: () => {
        this._ringDismissed.add(record.key);
        this._stopRing(room.token);
      },
    };
    rings.set(record.id, record);
    this._ringing.set(room.token, record);
    this.LOG("call: ringing");
    const left = RING_MS - (Date.now() - (Number(room.callStartTime) || 0) * 1000);
    record.timer = setTimeout(() => this._stopRing(room.token), Math.max(1000, left));
    record.window = openWindow(
      `${RING_URL}?ring=${record.id}`,
      `nctalk-ring-${record.id}`,
      "alwaysRaised,centerscreen,width=360,height=240",
    );
    notifyChanged(room.token);
  },

  _stopRing(token) {
    const record = this._ringing?.get(token);
    if (!record) {
      return;
    }
    this._ringing.delete(token);
    rings.delete(record.id);
    clearTimeout(record.timer);
    try {
      record.window?.close();
    } catch (e) {
      // closed already
    }
    notifyChanged(token);
  },

  isRinging(token) {
    return !!this._ringing?.has(token);
  },

  /** On disconnect: no ringing. leaveCall: also leave the call of this account (user action, removal). */
  _stopCalls(leaveCall) {
    clearTimeout(this._ringTimer);
    for (const token of [...(this._ringing?.keys() || [])]) {
      this._stopRing(token);
    }
    if (leaveCall && active?.account === this) {
      const s = active;
      try {
        s.window?.close();
      } catch (e) {
        // closed already
      }
      s.leave();
    }
  },
};

/** The add-on stops (update, disable): leave the call, stop ringing. */
export function shutdownCalls() {
  for (const record of [...rings.values()]) {
    record.account._stopRing(record.token);
  }
  if (active) {
    const s = active;
    try {
      s.window?.close();
    } catch (e) {
      // closed already
    }
    s.leave();
  }
}
