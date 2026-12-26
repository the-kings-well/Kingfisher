/*
 * Calls: what a conversation allows, the call session (REST and signaling), ringing, and the state of the call bar.
 * - CallSession: joins the conversation with a new Nextcloud session (Talk keeps the call session in it, so the
 *   requests use the CallRequests of talkClient, with a CookieJar of their own), reads the signaling settings, joins
 *   the call and leaves it again. The call window (call/call.mjs) uses one session and the WebRTC engine
 *   (talkCallEngine).
 * - One call at a time (CallService.active). Closing the call window leaves the call.
 * - Ringing: Talk makes a "call" notification for the people that it rings (one-to-one, and groups by their
 *   notification setting). A room with a new call and such a notification opens the ring window (call/ring.html), for
 *   at most RING_MS after the call started. The ring stops when the call ends or when you join it (also on another
 *   device).
 * Logs never contain session ids, tickets or names.
 */
import { ROOM_TYPE, TOKEN_RE, TalkError, checkToken } from "./talkApi.mjs";
import { CALL_FLAGS } from "./talkCallEngine.mjs";
import { iceServersOf, isSessionId, signalingFor, signalingModeOf } from "./talkCallSignaling.mjs";
import { stripBidi } from "./talkFormat.mjs";

export const RING_MS = 45 * 1000;
const RING_CHECK_MS = 300;
const RING_RETRY_MS = 3000; // the next check after an error

/** Talk attendee permissions (docs/constants.md). */
export const PERMISSIONS = Object.freeze({
  CUSTOM: 1,
  START_CALL: 2,
  JOIN_CALL: 4,
  PUBLISH_AUDIO: 16,
  PUBLISH_VIDEO: 32,
  PUBLISH_SCREEN: 64,
});

const MODERATOR_TYPES = new Set([1, 2, 6]); // owner, moderator, guest moderator

/**
 * What the user can do with calls in the room.
 * @returns {{start: boolean, join: boolean, audio: boolean, video: boolean, screen: boolean, reason: string}}
 *   reason: why calls are not possible ("" when they are, or when the room never has calls).
 */
export function callAbility({ room, callConfig = {}, sendMode = "all" }) {
  const none = reason => ({ start: false, join: false, audio: false, video: false, screen: false, reason });
  if (!room || room.type === ROOM_TYPE.NOTE_TO_SELF || room.type === ROOM_TYPE.CHANGELOG) {
    return none("");
  }
  if (sendMode === "note-to-self") {
    return none('Calls are off: the setting "Where you can send messages" is "Only Note to self".');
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
  return {
    start,
    join,
    audio: has(PERMISSIONS.PUBLISH_AUDIO),
    video: has(PERMISSIONS.PUBLISH_VIDEO),
    screen: has(PERMISSIONS.PUBLISH_SCREEN),
    reason,
  };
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
    if (n?.app === "spreed" && n.object_type === "call" && TOKEN_RE.test(token)) {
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

/** The state of the call bar of a conversation (app/callBar.mjs). */
export function callBarState({ room, ability, inThisCall, ringing, audioOn }) {
  const hasCall = !!room?.hasCall;
  const never = !ability.start && !ability.join && !ability.reason; // Note to self, changelog
  if (!room || never) {
    return { visible: false };
  }
  if (inThisCall) {
    return { visible: true, status: "In call", show: ["mute", "show", "leave"], muted: !audioOn };
  }
  const status = ringing ? "Incoming call" : hasCall ? "Call in progress" : "";
  return {
    visible: true,
    status,
    show: hasCall ? ["join", "joinVideo"] : ["audio", "video"],
    disabled: hasCall ? !ability.join : !ability.start,
    reason: ability.reason,
    active: hasCall,
  };
}

let nextId = 1;

/** One call: REST with its own Nextcloud session, signaling settings, signaling. Used by the call window. */
export class CallSession {
  /**
   * calls: the CallService. video: the user started or accepted the call with the camera on. prejoin: show the device
   * check first.
   */
  constructor(calls, token, { video = false, prejoin = false } = {}) {
    this.id = nextId++;
    this.calls = calls;
    this.token = checkToken(token);
    this.video = video;
    this.prejoin = prejoin;
    this.requests = calls.client.callRequests(this.token);
    this.state = "new"; // new, joining, joined, left
    this.mode = "";
    this.flags = 0;
    this.names = new Map(); // Talk session id or "type/id" -> {name, actorType, actorId}
    /** The window handle of the platform: {focus(), close()}. */
    this.window = null;
    /** The controls that the call page gives: {toggleMic(), hangUp(), audioOn()}. */
    this.controls = null;
  }

  get room() {
    return this.calls.room(this.token);
  }

  get title() {
    return stripBidi(this.room?.displayName) || "Call";
  }

  get ability() {
    return this.calls.ability(this.token);
  }

  get consentNeeded() {
    return needsConsent(this.calls.config, this.room || {});
  }

  /** e: an error, of which the log writes only the safe part (core/talkLog.mjs). */
  log(msg, e) {
    this.calls.log(msg, e);
  }

  /** The call page changed something that the call bar shows (the microphone). */
  changed() {
    this.calls.changed(this.token);
  }

  /** Joins the conversation (a new Talk session) and reads the signaling settings. */
  async prepare() {
    this.state = "joining";
    const joined = await this.requests.joinRoom();
    const sid = joined?.sessionId;
    if (!isSessionId(sid)) {
      throw new TalkError("client", 0, "The server gave no session for the call.");
    }
    this.roomSessionId = sid;
    if (this.state === "left") {
      // The window closed while the conversation was joined: leave() ran without this session.
      await this.requests.leaveRoom().catch(e => this.log("leave", e));
      this.requests.clear();
      return;
    }
    this.settings = await this.requests.signalingSettings();
    this.mode = signalingModeOf(this.settings);
    this.iceServers = iceServersOf(this.settings);
    this.log(`signaling ${this.mode || "unusable"}, ice servers ${this.iceServers.length}`);
    this.loadNames().catch(e => this.log("names", e));
  }

  /** Connects the signaling and joins the call. Resolves with the signaling. */
  async start({ audio, video, consent = false }) {
    this.signaling = signalingFor(this.settings, {
      requests: this.requests,
      server: this.calls.server,
      WebSocket: this.mode === "external" ? this.calls.platform.webSockets().WebSocket : null,
      refreshSettings: () => this.requests.signalingSettings(),
      log: (msg, e) => this.log(msg, e),
      timers: this.calls.platform,
    });
    await this.signaling.connect();
    await this.signaling.joinRoom(this.roomSessionId);
    this.flags = callFlagsFor({ audio, video });
    const body = { flags: this.flags, silent: false };
    if (consent) {
      body.recordingConsent = true;
    }
    await this.requests.joinCall(body);
    if (this.state === "left") {
      // The window closed while the call was joined: leave() ran before this join was complete.
      await this.requests.leaveCall().catch(e => this.log("leave", e));
      return this.signaling;
    }
    this.state = "joined";
    this.calls.joined(this);
    return this.signaling;
  }

  async setFlags(flags) {
    if (this.state !== "joined" || flags === this.flags) {
      return;
    }
    this.flags = flags;
    await this.requests.setCallFlags(flags).catch(e => this.log("flags", e));
  }

  /** Display names of the people in the conversation, for the tiles. */
  async loadNames() {
    for (const p of await this.requests.participants()) {
      const who = {
        name: typeof p.displayName === "string" ? stripBidi(p.displayName).slice(0, 200) : "",
        actorType: String(p.actorType || ""),
        actorId: String(p.actorId || ""),
        moderator: MODERATOR_TYPES.has(p.participantType),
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

  /** The person in the conversation (loadNames) of a participant of the signaling, or undefined. */
  #known(p) {
    const byActor = p.actorType && this.names.get(`${p.actorType}/${p.actorId}`);
    const byUser = p.userId && this.names.get(`users/${p.userId}`);
    return byActor || byUser || this.names.get(p.nextcloudSessionId) || this.names.get(p.sessionId);
  }

  /** Is the participant of the signaling a moderator of the conversation? */
  isModerator(p) {
    return !!this.#known(p)?.moderator;
  }

  /** {name, actorType, actorId} of a participant of the signaling. */
  who(p) {
    const known = this.#known(p);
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
    this.calls.left(this);
    this.signaling?.close();
    try {
      if (wasJoined) {
        await this.requests.leaveCall();
      }
      if (this.roomSessionId) {
        await this.requests.leaveRoom();
      }
    } catch (e) {
      this.log("leave", e);
    } finally {
      if (this.roomSessionId) {
        this.requests.clear(); // without it, prepare() still waits for its join and leaves then
      }
    }
  }
}

/**
 * The calls of the session: what each room allows, the start of a call, and the ringing. It lives as long as the
 * session (a call goes on through a reconnect); connected() gives it the data of each new connection.
 */
export class CallService {
  /** The CallSession of the call in progress, or null. */
  active = null;
  /** id -> CallSession: the call page finds its session with ?session=id. */
  sessions = new Map();
  /** id -> ring record: the ring page finds it with ?ring=id. */
  rings = new Map();
  /** The call settings of the server (capabilities config.call). */
  config = {};

  #rooms;
  #sendMode;
  #log;
  #onChange;
  #signal = null;
  #stopped = true;
  #ringing = new Map(); // token -> ring record
  #dismissed = new Set(); // ring keys that you declined
  #pending = new Set(); // tokens with a new call: ring when Talk made a call notification
  #prev = new Map(); // token -> {hasCall, callStartTime, participantFlags} of the last room list
  #ringTimer = null;

  /**
   * rooms(token): the room data. sendMode(): the setting sendMode. platform: timers, webSockets() and
   * openWindow({page, width, height, onClosed}) -> {focus(), close()}. log: the Logger of the calls. onChange(token):
   * the call state of a room changed (the call bar, the list).
   */
  constructor({ rooms, sendMode, platform, log, onChange = () => {} }) {
    this.#rooms = rooms;
    this.#sendMode = sendMode;
    this.platform = platform;
    this.#log = log;
    this.#onChange = onChange;
  }

  /** After each connection. images: the ImageService (the avatars in the call and ring windows). */
  connected({ client, config, myId, myName, images, signal }) {
    this.client = client;
    this.server = client.server;
    this.config = config || {};
    this.myId = myId;
    this.myName = myName;
    this.images = images;
    this.#signal = signal;
    this.#stopped = false;
  }

  room(token) {
    return this.#rooms(token) || null;
  }

  log(msg, e) {
    this.#log.info(msg, e);
  }

  changed(token) {
    this.#onChange(token);
  }

  ability(token) {
    return callAbility({ room: this.room(token), callConfig: this.config, sendMode: this.#sendMode() });
  }

  /** The call in the room, if this Thunderbird is in it. */
  callIn(token) {
    return this.active?.token === token ? this.active : null;
  }

  /** The session joined its call: it is the call in progress. */
  joined(session) {
    this.active = session;
    this.stopRing(session.token);
    this.changed(session.token);
  }

  left(session) {
    if (this.active === session) {
      this.active = null;
    }
    this.sessions.delete(session.id);
    this.changed(session.token);
  }

  /**
   * Start or join the call of the room in a call window. A call in another room: confirm(title, body) asks first.
   *
   * @returns {Promise<CallSession|null>} null: you stay in the other call. Throws an Error with the reason when a call
   *   is not possible.
   */
  async start(token, { video = false, prejoin = false, confirm = async () => true } = {}) {
    // A session of this room whose window is open (also before it joined): show it.
    const mine = [...this.sessions.values()].find(s => s.token === token);
    if (mine) {
      mine.window?.focus();
      return mine;
    }
    const ability = this.ability(token);
    if (!this.client || !(this.room(token)?.hasCall ? ability.join : ability.start)) {
      throw new Error(ability.reason || "You may not start a call in this conversation.");
    }
    if (this.sessions.size) {
      if (!(await confirm("Leave the other call?", "You are in another call. Leave it and join this one?"))) {
        return null;
      }
      this.#endCalls();
    }
    this.stopRing(token);
    const session = new CallSession(this, token, { video, prejoin });
    this.sessions.set(session.id, session);
    session.window = this.platform.openWindow({
      page: `call/call.html?session=${session.id}`,
      width: 960,
      height: 640,
      onClosed: () => session.leave(),
    });
    return session;
  }

  #endCalls() {
    for (const s of [...this.sessions.values()]) {
      s.window?.close();
      s.leave();
    }
  }

  /** Called for each changed room of the room list. */
  roomUpdate(room) {
    if (this.#stopped) {
      return;
    }
    const before = this.#prev.get(room.token);
    this.#prev.set(room.token, {
      hasCall: !!room.hasCall,
      callStartTime: room.callStartTime,
      participantFlags: room.participantFlags,
    });
    const ring = this.#ringing.get(room.token);
    const inCall = (Number(room.participantFlags) || 0) & CALL_FLAGS.IN_CALL;
    if (ring && (!room.hasCall || inCall || ring.key !== ringKey(room))) {
      this.stopRing(room.token);
    }
    // A new call: also when the last one ended and this one started between two room lists.
    if (room.hasCall && (!before?.hasCall || before.callStartTime !== room.callStartTime)) {
      this.#pending.add(room.token);
      this.#ringCheckIn(RING_CHECK_MS);
    }
    if (!!before?.hasCall !== !!room.hasCall || before?.participantFlags !== room.participantFlags) {
      this.changed(room.token);
    }
  }

  #ringCheckIn(ms) {
    this.platform.clearTimeout(this.#ringTimer);
    this.#ringTimer = this.platform.setTimeout(() => this.#ringCheck(), ms);
  }

  /** The call of the room can still ring. */
  #ringable(token) {
    const room = this.room(token);
    return !!room?.hasCall && Date.now() - (Number(room.callStartTime) || 0) * 1000 <= RING_MS;
  }

  /** Rooms with a new call: ring if Talk made a call notification for you. After an error, check again. */
  async #ringCheck() {
    const tokens = [...this.#pending];
    this.#pending.clear();
    if (!tokens.length || this.#stopped) {
      return;
    }
    let list;
    try {
      list = await this.client.notifications({ signal: this.#signal });
    } catch (e) {
      this.log("notifications", e);
      const again = this.#stopped ? [] : tokens.filter(t => this.#ringable(t));
      again.forEach(t => this.#pending.add(t));
      if (again.length) {
        this.#ringCheckIn(RING_RETRY_MS);
      }
      return;
    }
    this.ringFromNotifications(list, new Set(tokens));
  }

  /** Also from the push check (PushService), which reads the notifications anyway. only: limit to these rooms. */
  ringFromNotifications(list, only = null) {
    if (this.#stopped) {
      return;
    }
    for (const token of callNotifications(list).keys()) {
      const room = this.room(token);
      if ((only && !only.has(token)) || !room || this.#ringing.has(token)) {
        continue;
      }
      const ok = shouldRing({
        room,
        notified: true,
        nowMs: Date.now(),
        dismissed: this.#dismissed,
        activeToken: this.active?.token || "",
      });
      if (ok && this.ability(token).join) {
        this.#startRing(room);
      }
    }
  }

  #startRing(room) {
    const record = {
      id: nextId++,
      calls: this,
      token: room.token,
      key: ringKey(room),
      title: stripBidi(room.displayName),
      oneToOne: room.type === ROOM_TYPE.ONE_TO_ONE,
      actorId: room.type === ROOM_TYPE.ONE_TO_ONE ? String(room.name || "") : "",
      busy: this.sessions.size > 0,
      // The ring window tells that "accept" leaves the other call: no second question.
      accept: ({ video }) => {
        this.stopRing(room.token);
        this.start(room.token, { video }).catch(e => this.#log.warn("accept", e));
      },
      decline: () => {
        this.#dismissed.add(record.key);
        this.stopRing(room.token);
      },
    };
    this.rings.set(record.id, record);
    this.#ringing.set(room.token, record);
    this.log("ringing");
    const left = RING_MS - (Date.now() - (Number(room.callStartTime) || 0) * 1000);
    record.timer = this.platform.setTimeout(() => this.stopRing(room.token), Math.max(1000, left));
    record.window = this.platform.openWindow({
      page: `call/ring.html?ring=${record.id}`,
      width: 360,
      height: 240,
      // Closed by the user: declined.
      onClosed: () => this.rings.has(record.id) && record.decline(),
    });
    this.changed(room.token);
  }

  stopRing(token) {
    const record = this.#ringing.get(token);
    if (!record) {
      return;
    }
    this.#ringing.delete(token);
    this.rings.delete(record.id);
    this.platform.clearTimeout(record.timer);
    record.window?.close();
    this.changed(token);
  }

  isRinging(token) {
    return this.#ringing.has(token);
  }

  /** Forget the rooms of the login (after stop(true)). */
  forget() {
    this.#prev.clear();
    this.#dismissed.clear();
    this.#pending.clear();
    this.client = null;
    this.images = null;
    this.myId = this.myName = "";
  }

  /** The connection stops: no ringing. leaveCall: also leave the call (the user disconnects). */
  stop(leaveCall) {
    this.#stopped = true;
    this.platform.clearTimeout(this.#ringTimer);
    for (const token of [...this.#ringing.keys()]) {
      this.stopRing(token);
    }
    if (leaveCall) {
      this.#endCalls();
    }
  }
}
