/*
 * The WebRTC part of a call: one RTCPeerConnection for each media path, set up through the signaling
 * (talkCallSignaling). Runs in the call window: it uses the window's RTCPeerConnection and MediaStream.
 * - Mesh (no media server): one connection with each other person who is in the call. The person with media and
 *   the larger session id sends the offer. The other one sends its own offer after 10 s without one.
 * - Media server (HPB feature "mcu"): one connection up ("publisher", the offer goes to the own session) and one
 *   connection down for each person with media (requestoffer, the offer comes from the media server).
 * - Only people in the call get a connection: the call window shows everyone who gets your audio and video.
 * - Every connection has an audio and a video transceiver, also without a camera: the camera goes on and off with
 *   replaceTrack, without a new offer. A stopped camera is really off (its light too).
 * - Screen shares (roomType "screen") have their own connections, which carry only the picture of the screen. The
 *   sharer offers its screen to each person in the call; with a media server: once up, then the server offers it to
 *   each person.
 * Events: streams() changed ("streams"), a person's state ("peer"), speaking ("speaking"), mute from a moderator
 * ("forceMute"), the call ended ("ended"). Logs never contain SDP, candidates or session ids.
 */
import { stripBidi } from "./talkFormat.mjs";

export const CALL_FLAGS = Object.freeze({ DISCONNECTED: 0, IN_CALL: 1, WITH_AUDIO: 2, WITH_VIDEO: 4, WITH_PHONE: 8 });

const RETRY_MS = 10000;
const STATE_REPEAT_MS = [1000, 2000, 4000, 8000, 16000]; // with a media server: the state again for new people
const EARLY_MS = 10000; // an offer waits this long for its sender to join the call
const EARLY_PEOPLE = 50;
const EARLY_MESSAGES = 60; // an offer and its candidates
const SPEAK_POLL_MS = 100;
const SPEAK_ON_DB = -45;
const SPEAK_OFF_MS = 700;

export function hasStreams(flags) {
  return (Number(flags) & (CALL_FLAGS.WITH_AUDIO | CALL_FLAGS.WITH_VIDEO)) !== 0;
}

/**
 * What to do for another person in the call (mesh and media server), as the Talk web client does.
 * @returns {"request"|"offer"|"wait"|"none"}
 */
export function connectAction({ mcu, mySession, myFlags, other }) {
  if (mcu) {
    return hasStreams(other.inCall) ? "request" : "none";
  }
  if (!hasStreams(myFlags)) {
    return "none"; // the other side offers, if it has media
  }
  if (!hasStreams(other.inCall) || other.sessionId < mySession) {
    return "offer";
  }
  return "wait";
}

/** Two offers at the same time (mesh): the larger session id keeps its offer. true: answer the received offer. */
export function acceptOffer({ mySession, from, haveLocalOffer }) {
  return !haveLocalOffer || from > mySession;
}

/**
 * The offer of a screen with room for its full size. Gecko limits a sent picture to the "max-fs" of the answer, which a
 * media server copies from the offer.
 */
export function screenSdp(sdp, { width = 0, height = 0 } = {}) {
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  return sdp.replace(/max-fs=(\d+)/g, (all, n) => `max-fs=${Math.max(Number(n), blocks)}`);
}

/** The data channel and signaling payload "nickChanged": a string (guests) or {name, userid}. */
export function nickOf(payload) {
  const name = typeof payload === "string" ? payload : payload?.name;
  return typeof name === "string" ? stripBidi(name).slice(0, 200) : "";
}

class Peer {
  constructor(engine, { id, roomType, kind, sid }) {
    this.engine = engine;
    this.id = id; // the other session (publisher: the own session)
    this.roomType = roomType;
    this.kind = kind; // "mesh" | "publisher" | "subscriber" | "share" (mesh: the own screen to one person)
    this.sid = sid || String(Date.now()) + String(Math.floor(Math.random() * 1000));
    this.stream = null;
    this.state = "new";
    this.pending = []; // candidates before the remote description
    this.offered = false;
    this.answered = false;
    const win = engine.win;
    this.pc = new win.RTCPeerConnection({ iceServers: engine.iceServers });
    this.pc.onicecandidate = e => this._onCandidate(e.candidate);
    this.pc.ontrack = e => this._onTrack(e);
    this.pc.oniceconnectionstatechange = () => this._onIceState();
    this.pc.ondatachannel = e => this._useChannel(e.channel);
  }

  get key() {
    return this.engine.keyOf(this.id, this.roomType, this.kind);
  }

  /** A connection with the own screen. */
  get ownScreen() {
    return this.roomType === "screen" && (this.kind === "publisher" || this.kind === "share");
  }

  _send(type, payload) {
    const data = { type, roomType: this.roomType, sid: this.sid };
    if (this.ownScreen) {
      data.broadcaster = this.engine.mySession; // without it, the Talk web client takes the offer for its own screen
    }
    if (payload !== undefined) {
      data.payload = payload;
    }
    this.engine.signaling.send(this.id, data);
  }

  _onCandidate(c) {
    if (c && c.candidate) {
      this._send("candidate", {
        candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex },
      });
    } else if (!c) {
      this._send("endOfCandidates", {});
    }
  }

  _onTrack(e) {
    const win = this.engine.win;
    this.stream ||= new win.MediaStream();
    if (!this.stream.getTracks().includes(e.track)) {
      this.stream.addTrack(e.track);
    }
    this.engine._streamsChanged();
  }

  _onIceState() {
    const s = this.pc.iceConnectionState;
    this.state = s;
    this.engine.log(`peer ${this.kind} ${this.roomType}: ${s}`);
    if (s === "connected" || s === "completed") {
      this.engine._peerConnected(this);
    } else if (s === "failed") {
      this.engine._peerFailed(this);
    }
    this.engine._emit("peer", this.key, s);
  }

  /** The "status" data channel: state messages of the other side. */
  _useChannel(dc) {
    if (dc.label !== "status") {
      return;
    }
    this.channel = dc;
    dc.onmessage = e => {
      let msg;
      try {
        msg = JSON.parse(String(e.data));
      } catch (x) {
        return;
      }
      this.engine._channelMessage(this, msg);
    };
    dc.onopen = () => this.engine._sendStateOn(this);
  }

  /** Transceivers for audio and video, with the local tracks (or none). */
  _addTransceivers(direction) {
    const local = this.engine.localStream;
    for (const kind of ["audio", "video"]) {
      this.pc.addTransceiver(this.engine.trackOf(kind) || kind, { direction, streams: [local] });
    }
  }

  async offer() {
    const screen = this.ownScreen ? this.engine.screenStream : null;
    if (screen) {
      this.pc.addTransceiver(screen.getVideoTracks()[0], { direction: "sendonly", streams: [screen] });
    } else {
      this._addTransceivers(this.kind === "publisher" ? "sendonly" : "sendrecv");
      this._useChannel(this.pc.createDataChannel("status"));
    }
    const offer = await this.pc.createOffer();
    const sdp = screen ? screenSdp(offer.sdp, screen.getVideoTracks()[0].getSettings()) : offer.sdp;
    await this.pc.setLocalDescription({ type: "offer", sdp });
    if (this.closed) {
      return;
    }
    this.offered = true;
    this._send("offer", { type: "offer", sdp: this.pc.localDescription.sdp, nick: this.engine.nick });
  }

  async answer(sdp) {
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    // Own media go only on the video connection. A received screen share gets an answer without media.
    if (this.kind === "mesh" && this.roomType === "video") {
      for (const t of this.pc.getTransceivers()) {
        const kind = t.receiver.track?.kind;
        if (kind === "audio" || kind === "video") {
          t.direction = "sendrecv";
          await t.sender.replaceTrack(this.engine.trackOf(kind));
          t.sender.setStreams?.(this.engine.localStream);
        }
      }
    }
    await this._flushCandidates();
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    this.answered = true;
    this._send("answer", { type: "answer", sdp: this.pc.localDescription.sdp, nick: this.engine.nick });
  }

  async remoteAnswer(sdp) {
    if (this.pc.signalingState !== "have-local-offer") {
      return;
    }
    await this.pc.setRemoteDescription({ type: "answer", sdp });
    this.answered = true;
    await this._flushCandidates();
  }

  async addCandidate(c) {
    if (!c || typeof c.candidate !== "string") {
      return;
    }
    if (!this.pc.remoteDescription) {
      this.pending.push(c);
      return;
    }
    try {
      await this.pc.addIceCandidate(c);
    } catch (e) {
      this.engine.log(`candidate refused (${e.name})`);
    }
  }

  async _flushCandidates() {
    const list = this.pending.splice(0);
    for (const c of list) {
      await this.addCandidate(c);
    }
  }

  close() {
    this.closed = true;
    try {
      this.channel?.close();
      this.pc.close();
    } catch (e) {
      // closed already
    }
  }
}

export class CallEngine {
  /**
   * win: the call window. signaling: from talkCallSignaling, after joinRoom. localStream: a MediaStream (may have
   * no tracks). flags: the own call flags. nick: the own display name. isModerator(participant): for "mute" messages
   * that the signaling does not check.
   */
  constructor({ win, signaling, iceServers, localStream, flags, nick, isModerator = () => false, log = () => {} }) {
    this.win = win;
    this.signaling = signaling;
    this.iceServers = iceServers;
    this.localStream = localStream;
    this.flags = flags;
    this.nick = nick;
    this.log = log;
    this._isModerator = isModerator;
    this._early = new Map(); // sessionId -> {at, messages}: connection messages of people not in the call (yet)
    this.peers = new Map(); // key -> Peer
    this.people = new Map(); // sessionId -> participant (from the signaling)
    this.remote = new Map(); // sessionId -> {audio, video, speaking, nick}
    this.audioOn = !!this.trackOf("audio");
    this.videoOn = !!this.trackOf("video");
    this.screenStream = null; // the own screen while it is shared
    this._screenTo = new Set(); // the sessions that got an offer of the own screen
    this._timers = new Map(); // sessionId (own screen: the key of the connection) -> retry timer (offer or requestoffer)
    this._repeats = new Set(); // timers of _sendStateRepeated
    this._handlers = new Map();
    this._selfSeenInCall = false;
    this._stopped = false;
  }

  on(event, fn) {
    if (!this._handlers.has(event)) {
      this._handlers.set(event, []);
    }
    this._handlers.get(event).push(fn);
  }

  _emit(event, ...args) {
    for (const fn of this._handlers.get(event) || []) {
      try {
        fn(...args);
      } catch (e) {
        this.log(`${event} handler`, e);
      }
    }
  }

  keyOf(id, roomType, kind) {
    if (kind === "publisher") {
      return roomType === "screen" ? "self|screen" : "self";
    }
    return kind === "share" ? `${id}|share` : `${id}|${roomType}`;
  }

  trackOf(kind) {
    return this.localStream.getTracks().find(t => t.kind === kind && t.readyState === "live") || null;
  }

  get mySession() {
    return this.signaling.sessionId;
  }

  start() {
    this.signaling.on("participants", list => this._participants(list));
    this.signaling.on("message", msg => this._message(msg).catch(e => this.log(`message failed (${e.name})`)));
    this.signaling.on("state", s => {
      if (s === "session-changed") {
        this._resetPeers();
      }
    });
    this._participants(this.signaling.participants());
  }

  _resetPeers() {
    for (const p of this.peers.values()) {
      p.close();
    }
    this.peers.clear();
    for (const t of this._timers.values()) {
      clearInterval(t);
    }
    this._timers.clear();
    this._early.clear();
    this._publishing = false;
    this._screenTo.clear();
    this._streamsChanged();
  }

  /** Who is in the call: new connections, closed connections. */
  _participants(list) {
    if (this._stopped) {
      return;
    }
    const inCall = new Map();
    for (const p of list) {
      if (p.sessionId === this.mySession) {
        if (p.inCall & CALL_FLAGS.IN_CALL) {
          this._selfSeenInCall = true;
        } else if (this._selfSeenInCall) {
          this._emit("ended", "left"); // ended for everyone, or removed on the server
          return;
        }
        continue;
      }
      if (p.inCall & CALL_FLAGS.IN_CALL && !p.internal) {
        inCall.set(p.sessionId, p);
      }
    }
    for (const id of this.people.keys()) {
      if (!inCall.has(id)) {
        this._dropPerson(id);
      }
    }
    const mcu = this.signaling.mcu;
    if (mcu) {
      this._publish();
    }
    for (const [id, p] of inCall) {
      const known = this.people.get(id);
      this.people.set(id, p);
      if (known && hasStreams(known.inCall) === hasStreams(p.inCall)) {
        continue;
      }
      if (!known) {
        this.remote.set(id, {
          audio: !!(p.inCall & CALL_FLAGS.WITH_AUDIO),
          video: !!(p.inCall & CALL_FLAGS.WITH_VIDEO),
        });
        if (mcu) {
          this._sendStateRepeated(id);
        }
        this._takeEarly(id);
      }
      this._connect(p);
    }
    this._offerScreen();
    this._streamsChanged();
  }

  _dropPerson(id) {
    this.people.delete(id);
    this.remote.delete(id);
    this._screenTo.delete(id);
    this._stopTimer(id);
    this._stopTimer(this.keyOf(id, "screen", "share"));
    for (const [key, peer] of this.peers) {
      if (peer.id === id && peer.kind !== "publisher") {
        peer.close();
        this.peers.delete(key);
      }
    }
  }

  _connect(other) {
    const key = this.keyOf(other.sessionId, "video", "mesh");
    if (this.peers.has(key)) {
      return;
    }
    const action = connectAction({ mcu: this.signaling.mcu, mySession: this.mySession, myFlags: this.flags, other });
    const id = other.sessionId;
    clearInterval(this._timers.get(id));
    this._timers.delete(id);
    if (action === "request") {
      this.signaling.requestOffer(id, "video");
      this._timers.set(
        id,
        setInterval(() => this.signaling.requestOffer(id, "video"), RETRY_MS),
      );
    } else if (action === "offer") {
      this._offerTo(id);
      // No answer (the offer was lost, or the other side restarted): a new offer.
      this._timers.set(
        id,
        setInterval(() => {
          if (!this.peers.get(key)?.answered) {
            this.log("no answer: offer again");
            this._offerTo(id);
          }
        }, RETRY_MS),
      );
    } else if (action === "wait") {
      this._timers.set(
        id,
        setInterval(() => {
          const peer = this.peers.get(key);
          if (!peer || !peer.answered) {
            this.log("no offer from the other side: offer");
            this._offerTo(id);
          }
        }, RETRY_MS),
      );
    }
  }

  async _offerTo(id) {
    const key = this.keyOf(id, "video", "mesh");
    this.peers.get(key)?.close();
    const peer = new Peer(this, { id, roomType: "video", kind: "mesh" });
    this.peers.set(key, peer);
    await peer.offer();
  }

  /** Media server: the own connection up. Again every 10 s until the media server answers. */
  _publish() {
    if (this._publishing || this._stopped || !hasStreams(this.flags)) {
      return;
    }
    this._publishing = true;
    const start = () => {
      this.peers.get("self")?.close();
      const peer = new Peer(this, { id: this.mySession, roomType: "video", kind: "publisher" });
      this.peers.set("self", peer);
      peer.offer().catch(e => this.log(`publish failed (${e.name})`));
    };
    start();
    this._timers.set(
      this.mySession,
      setInterval(() => {
        if (!this.peers.get("self")?.answered) {
          this.log("no answer from the media server: publish again");
          start();
        }
      }, RETRY_MS),
    );
  }

  async _message(msg) {
    if (this._stopped) {
      return;
    }
    if (["offer", "answer", "candidate", "connectivityError", "unshareScreen"].includes(msg.type)) {
      await this._connectionMessage(msg);
    } else {
      this._stateMessage(msg);
    }
  }

  /** Keep a connection message of a person who is not in the call: the participant list can come after the offer. */
  _keepEarly(msg) {
    const now = Date.now();
    for (const [id, e] of this._early) {
      if (now - e.at > EARLY_MS) {
        this._early.delete(id);
      }
    }
    let early = this._early.get(msg.from);
    if (!early) {
      if (this._early.size >= EARLY_PEOPLE) {
        return;
      }
      early = { at: now, messages: [] };
      this._early.set(msg.from, early);
    }
    if (early.messages.length < EARLY_MESSAGES) {
      early.messages.push(msg);
    }
  }

  /** The person is in the call now: handle the messages that waited. */
  _takeEarly(id) {
    const early = this._early.get(id);
    this._early.delete(id);
    if (early && Date.now() - early.at <= EARLY_MS) {
      for (const msg of early.messages) {
        this._message(msg).catch(e => this.log(`message failed (${e.name})`));
      }
    }
  }

  /** Messages of a connection: offer, answer, candidate, connectivityError, unshareScreen. */
  async _connectionMessage(msg) {
    const fromSelf = msg.from === this.mySession;
    if (!fromSelf && !this.people.has(msg.from)) {
      this._keepEarly(msg);
      return;
    }
    const kind = this._kindOf(msg, fromSelf);
    const key = this.keyOf(msg.from, msg.roomType, kind);
    const peer = this.peers.get(key);
    const sdp = typeof msg.payload?.sdp === "string" ? msg.payload.sdp : "";
    const sameSid = peer && (!msg.sid || msg.sid === peer.sid);
    if (msg.type === "offer" && !fromSelf && sdp) {
      await this._remoteOffer(msg, key, kind, peer, sdp);
    } else if (msg.type === "answer" && sameSid && sdp) {
      await peer.remoteAnswer(sdp);
      this._nickFrom(msg.from, msg.payload?.nick);
      if (peer.ownScreen) {
        this._stopTimer(peer.key);
      } else if (!fromSelf) {
        this._stopTimer(msg.from);
      }
    } else if (msg.type === "candidate" && sameSid) {
      await peer.addCandidate(msg.payload?.candidate);
    } else if (msg.type === "connectivityError" && peer && kind === "mesh" && msg.roomType === "video") {
      this._offerTo(msg.from);
    } else if (msg.type === "unshareScreen") {
      const screen = this.peers.get(this.keyOf(msg.from, "screen", kind));
      if (screen) {
        screen.close();
        this.peers.delete(screen.key);
        this._streamsChanged();
      }
    }
  }

  /** The kind of the connection of a message. Mesh: two people can share their screens with each other; the sid tells. */
  _kindOf(msg, fromSelf) {
    if (fromSelf) {
      return "publisher";
    }
    if (this.signaling.mcu) {
      return "subscriber";
    }
    const share = msg.roomType === "screen" && this.peers.get(this.keyOf(msg.from, "screen", "share"));
    const mine = share && (msg.sid ? msg.sid === share.sid : msg.type === "answer");
    return mine && ["answer", "candidate"].includes(msg.type) ? "share" : "mesh";
  }

  /** Messages about a person: mute, unmute, nickChanged, control (forceMute). */
  _stateMessage(msg) {
    if (msg.type === "mute" || msg.type === "unmute") {
      this._remoteState(msg.from, msg.payload?.name, msg.type === "unmute");
    } else if (msg.type === "nickChanged") {
      this._nickFrom(msg.from, msg.payload?.name ?? msg.payload);
    } else if (msg.type === "control" && msg.payload?.action === "forceMute") {
      const sender = this.people.get(msg.from);
      if (!this.signaling.checksControl && !(sender && this._isModerator(sender))) {
        return;
      }
      if (msg.payload.peerId === this.mySession) {
        this._emit("forceMute");
      } else {
        this._remoteState(msg.payload.peerId, "audio", false);
      }
    }
  }

  /** Do not repeat the offer (or the request for one) to a person any more. */
  _stopTimer(id) {
    clearInterval(this._timers.get(id));
    this._timers.delete(id);
  }

  async _remoteOffer(msg, key, kind, peer, sdp) {
    if (peer && kind === "mesh") {
      const haveLocalOffer = peer.pc.signalingState === "have-local-offer";
      if (!acceptOffer({ mySession: this.mySession, from: msg.from, haveLocalOffer })) {
        return; // our own offer wins
      }
    }
    peer?.close();
    const fresh = new Peer(this, { id: msg.from, roomType: msg.roomType, kind, sid: msg.sid });
    this.peers.set(key, fresh);
    if (msg.roomType === "video") {
      this._stopTimer(msg.from);
    }
    this._nickFrom(msg.from, msg.payload?.nick);
    await fresh.answer(sdp);
  }

  _remoteState(id, name, on) {
    const r = this.remote.get(id);
    if (r && (name === "audio" || name === "video")) {
      r[name] = on;
      this._emit("remote", id);
    }
  }

  _nickFrom(id, payload) {
    const nick = nickOf(payload);
    const r = this.remote.get(id);
    if (r && nick) {
      r.nick = nick;
      this._emit("remote", id);
    }
  }

  _channelMessage(peer, msg) {
    // Media server: the messages of the publisher come on its connection down. Mesh: the other person.
    const id = peer.id;
    switch (msg?.type) {
      case "audioOn":
      case "audioOff":
        this._remoteState(id, "audio", msg.type === "audioOn");
        break;
      case "videoOn":
      case "videoOff":
        this._remoteState(id, "video", msg.type === "videoOn");
        break;
      case "nickChanged":
        this._nickFrom(id, msg.payload);
        break;
    }
  }

  _peerConnected(peer) {
    if (peer.kind === "mesh") {
      this._sendStateTo(peer.id);
    }
  }

  _peerFailed(peer) {
    if (this._stopped || peer.closed) {
      return;
    }
    if (peer.ownScreen) {
      if (peer.kind === "share") {
        this._screenTo.delete(peer.id);
      } else {
        this._screenTo.clear();
      }
      this._stopTimer(peer.key);
      this.peers.delete(peer.key);
      peer.close();
      this._offerScreen();
    } else if (peer.kind === "publisher") {
      this._publishing = false;
      clearInterval(this._timers.get(this.mySession));
      this._publish();
    } else if (peer.kind === "subscriber") {
      this.signaling.requestOffer(peer.id, peer.roomType);
    } else if (peer.offered) {
      peer._send("connectivityError");
      this._offerTo(peer.id);
    }
  }

  /** The own mute state and name to one person (signaling). */
  _sendStateTo(id) {
    for (const [name, on] of [
      ["audio", this.audioOn],
      ["video", this.videoOn],
    ]) {
      this.signaling.send(id, { type: on ? "unmute" : "mute", roomType: "video", payload: { name } });
    }
    this.signaling.send(id, { type: "nickChanged", roomType: "video", payload: { name: this.nick } });
  }

  /**
   * The own state for a new person in a call with a media server, again while their connection starts. On both ways:
   * the web client reads the signaling, the Android app only the data channel (the media server sends it to everyone).
   */
  _sendStateRepeated(id) {
    const send = () => {
      this._sendStateTo(id);
      const self = this.peers.get("self");
      if (self) {
        this._sendStateOn(self);
      }
    };
    send();
    for (const ms of STATE_REPEAT_MS) {
      const timer = setTimeout(() => {
        this._repeats.delete(timer);
        if (this.people.has(id)) {
          send();
        }
      }, ms);
      this._repeats.add(timer);
    }
  }

  /** The own state on a data channel (when it opens). */
  _sendStateOn(peer) {
    if (peer.kind === "subscriber") {
      return; // a connection down: the media server does not take messages on it
    }
    const send = obj => {
      try {
        if (peer.channel?.readyState === "open") {
          peer.channel.send(JSON.stringify(obj));
        }
      } catch (e) {
        // closed meanwhile
      }
    };
    send({ type: this.audioOn ? "audioOn" : "audioOff" });
    send({ type: this.videoOn ? "videoOn" : "videoOff" });
    send({ type: "nickChanged", payload: { name: this.nick } });
  }

  _broadcastChannel(obj) {
    for (const peer of this.peers.values()) {
      if (peer.kind !== "subscriber" && peer.channel?.readyState === "open") {
        try {
          peer.channel.send(JSON.stringify(obj));
        } catch (e) {
          // closed meanwhile
        }
      }
    }
  }

  _broadcastSignal(type, name) {
    for (const id of this.people.keys()) {
      this.signaling.send(id, { type, roomType: "video", payload: { name } });
    }
  }

  /** The own call flags changed (camera on or off): with a media server, publish now if there is media. */
  updateFlags(flags) {
    this.flags = flags;
    if (this.signaling.mcu) {
      this._publish();
    }
  }

  /** Microphone on or off. The track stays (no new offer); off: it sends silence. */
  setAudio(on) {
    const track = this.trackOf("audio");
    if (track) {
      track.enabled = on;
    }
    this.audioOn = on && !!track;
    this._broadcastSignal(this.audioOn ? "unmute" : "mute", "audio");
    this._broadcastChannel({ type: this.audioOn ? "audioOn" : "audioOff" });
  }

  /**
   * Camera on (track: a new live video track) or off (null: the camera stops). The senders change their track,
   * so no new offer is necessary.
   */
  async setVideo(track) {
    for (const t of this.localStream.getVideoTracks()) {
      this.localStream.removeTrack(t);
      if (t !== track) {
        t.stop();
      }
    }
    if (track) {
      this.localStream.addTrack(track);
    }
    await this._replace("video", track);
    this.videoOn = !!track;
    this._broadcastSignal(this.videoOn ? "unmute" : "mute", "video");
    this._broadcastChannel({ type: this.videoOn ? "videoOn" : "videoOff" });
  }

  /** Share a screen (a stream with one video track) with everyone in the call, or stop (null). */
  setScreen(stream) {
    const old = this.screenStream;
    if (old) {
      for (const id of this._screenTo) {
        this.signaling.send(id, { type: "unshareScreen", roomType: "screen" });
      }
      this._screenTo.clear();
      for (const [key, peer] of this.peers) {
        if (peer.ownScreen) {
          this._stopTimer(key);
          peer.close();
          this.peers.delete(key);
        }
      }
      old.getTracks().forEach(t => t.stop());
    }
    this.screenStream = stream;
    this._offerScreen();
    this._streamsChanged();
  }

  /** The own screen to the people in the call who do not have it yet. */
  _offerScreen() {
    if (!this.screenStream || this._stopped) {
      return;
    }
    const { mcu } = this.signaling;
    for (const id of this.people.keys()) {
      if (this._screenTo.has(id)) {
        continue;
      }
      this._screenTo.add(id);
      if (mcu) {
        if (!this.peers.has("self|screen")) {
          this._offerScreenOn(this.mySession, "publisher");
        }
        this.signaling.sendOffer(id, "screen");
      } else {
        this._offerScreenOn(id, "share");
      }
    }
  }

  /** One connection with the own screen. Again every 10 s until the other side answers. */
  _offerScreenOn(id, kind) {
    const key = this.keyOf(id, "screen", kind);
    const start = () => {
      this.peers.get(key)?.close();
      const peer = new Peer(this, { id, roomType: "screen", kind });
      this.peers.set(key, peer);
      peer.offer().catch(e => this.log(`screen offer failed (${e.name})`));
    };
    start();
    this._stopTimer(key);
    this._timers.set(
      key,
      setInterval(() => {
        this.log("no answer: offer the screen again");
        start();
      }, RETRY_MS),
    );
  }

  /** Another microphone: the new track goes to all connections. */
  async setAudioTrack(track) {
    for (const t of this.localStream.getAudioTracks()) {
      this.localStream.removeTrack(t);
      if (t !== track) {
        t.stop();
      }
    }
    if (track) {
      track.enabled = this.audioOn;
      this.localStream.addTrack(track);
    }
    await this._replace("audio", track);
  }

  async _replace(kind, track) {
    for (const peer of this.peers.values()) {
      if (peer.kind === "subscriber" || peer.roomType === "screen" || peer.closed) {
        continue;
      }
      for (const t of peer.pc.getTransceivers()) {
        if ((t.sender.track?.kind || t.receiver.track?.kind) === kind) {
          await t.sender.replaceTrack(track).catch(e => this.log(`replaceTrack failed (${e.name})`));
        }
      }
    }
  }

  /** The streams to show: {key, sessionId, roomType, stream, local}. */
  streams() {
    const own = { sessionId: this.mySession, local: true };
    const out = [{ ...own, key: "self", roomType: "video", stream: this.localStream }];
    if (this.screenStream) {
      out.push({ ...own, key: "self|screen", roomType: "screen", stream: this.screenStream });
    }
    for (const id of this.people.keys()) {
      const peer = this.peers.get(this.keyOf(id, "video", this.signaling.mcu ? "subscriber" : "mesh"));
      out.push({ key: `${id}|video`, sessionId: id, roomType: "video", stream: peer?.stream || null, local: false });
    }
    for (const peer of this.peers.values()) {
      if (peer.roomType === "screen" && peer.stream && this.people.has(peer.id)) {
        out.push({
          key: `${peer.id}|screen`,
          sessionId: peer.id,
          roomType: "screen",
          stream: peer.stream,
          local: false,
        });
      }
    }
    return out;
  }

  _streamsChanged() {
    if (!this._stopped) {
      this._emit("streams");
    }
  }

  stop() {
    this._stopped = true;
    for (const t of this._timers.values()) {
      clearInterval(t);
    }
    this._timers.clear();
    this._repeats.forEach(t => clearTimeout(t));
    this._repeats.clear();
    this._early.clear();
    for (const p of this.peers.values()) {
      p.close();
    }
    this.peers.clear();
    for (const t of [...this.localStream.getTracks(), ...(this.screenStream?.getTracks() || [])]) {
      t.stop();
    }
  }
}

/**
 * Speaking detection for the tiles: the level of each audio stream, with a short hold time. Local analysis also
 * works for clients that send no "speaking" messages.
 */
export class SpeakingMeter {
  constructor(win, onChange) {
    this._win = win;
    this._onChange = onChange;
    this._items = new Map(); // key -> {analyser, source, data, speaking, lastLoud}
    this._timer = null;
  }

  watch(key, stream) {
    const old = this._items.get(key);
    const track = stream?.getAudioTracks()[0];
    if (old?.track === track) {
      return;
    }
    this.unwatch(key);
    if (!track) {
      return;
    }
    this._ctx ||= new this._win.AudioContext();
    const source = this._ctx.createMediaStreamSource(new this._win.MediaStream([track]));
    const analyser = this._ctx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    this._items.set(key, {
      track,
      analyser,
      source,
      data: new Float32Array(analyser.fftSize),
      speaking: false,
      lastLoud: 0,
    });
    this._timer ||= setInterval(() => this._poll(), SPEAK_POLL_MS);
  }

  unwatch(key) {
    const it = this._items.get(key);
    if (it) {
      it.source.disconnect();
      this._items.delete(key);
    }
  }

  _poll() {
    const now = Date.now();
    for (const [key, it] of this._items) {
      if (!it.track.enabled || it.track.readyState !== "live") {
        this._set(key, it, false);
        continue;
      }
      it.analyser.getFloatTimeDomainData(it.data);
      let sum = 0;
      for (const v of it.data) {
        sum += v * v;
      }
      const db = 10 * Math.log10(sum / it.data.length + 1e-12);
      if (db > SPEAK_ON_DB) {
        it.lastLoud = now;
        this._set(key, it, true);
      } else if (now - it.lastLoud > SPEAK_OFF_MS) {
        this._set(key, it, false);
      }
    }
  }

  _set(key, it, speaking) {
    if (it.speaking !== speaking) {
      it.speaking = speaking;
      this._onChange(key, speaking);
    }
  }

  stop() {
    clearInterval(this._timer);
    for (const key of [...this._items.keys()]) {
      this.unwatch(key);
    }
    this._ctx?.close();
  }
}
