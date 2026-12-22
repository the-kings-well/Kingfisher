/*
 * Instant news from the server: Nextcloud's notify_push (the "Client Push" app, the push that the Nextcloud desktop
 * client uses). Talk makes a notification for a message in a one-to-one chat, a mention, a reply or a reaction to
 * you; notify_push then sends "notify_notification" over a websocket. The add-on reads the newest notifications to
 * find the conversations, and checks them at once (onNews: TalkSync.tickNow) instead of at the next poll tick.
 * PushService: one for each connection of an account (TalkSession.push).
 *
 * The websocket goes only to the server of the account (same host and port, wss). Its first two messages are the login name
 * and the app password, as notify_push wants them. Without notify_push on the server the add-on polls as before.
 * The platform gives the WebSocket (platform.webSockets) and the wake-up after a sleep (platform.onWake).
 */
import { TOKEN_RE } from "./talkApi.mjs";

const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const NUDGE_MS = 100; // pushes in a burst (a message and its notification update): one check

/** The notify_push websocket of the capabilities: only wss on the host and port of server (it gets the app password). */
export function pushEndpoint(caps, server) {
  try {
    const u = new URL(caps?.notify_push?.endpoints?.websocket);
    const s = new URL(server);
    return u.protocol === "wss:" && u.host === s.host && !u.username && !u.password ? u.href : null;
  } catch (e) {
    return null;
  }
}

/** Talk conversations of the notifications newer than after (notification ids grow). */
export function newTalkTokens(list, after) {
  const tokens = new Set();
  for (const n of Array.isArray(list) ? list : []) {
    const token = String(n?.object_id ?? "").split("/")[0];
    if (n?.app === "spreed" && Number(n.notification_id) > after && TOKEN_RE.test(token)) {
      tokens.add(token);
    }
  }
  return tokens;
}

const maxId = list => Math.max(0, ...(Array.isArray(list) ? list : []).map(n => Number(n?.notification_id) || 0));

export class PushService {
  #client;
  #signal;
  #url;
  #user;
  #password;
  #platform;
  #log;
  #onNews;
  #onNotifications;
  #retry = RETRY_MIN_MS;
  #sockets = null;
  #ws = null;
  #authenticated = null; // the socket that the server accepted
  #stopWake = null;
  #timer = null;
  #nudgeTimer = null;
  #seen = undefined;
  #stopped = false;

  /**
   * caps: the capabilities. user, password: the login that notify_push wants. platform: {setTimeout, clearTimeout,
   * webSockets, onWake}. onNews(tokens, {all}): check these conversations now (all: every open one).
   * onNotifications(list): the notifications of a push (the ring of a call). log: the Logger of the account.
   */
  constructor({ client, signal, caps, user, password, platform, log, onNews, onNotifications }) {
    this.#client = client;
    this.#signal = signal;
    this.#url = pushEndpoint(caps, client.server);
    this.#user = user;
    this.#password = password;
    this.#platform = platform;
    this.#log = log;
    this.#onNews = onNews;
    this.#onNotifications = onNotifications;
    if (!this.#url) {
      log.info(caps?.notify_push ? "push: refused (not wss on the server's host and port)" : "push: not on the server");
    }
  }

  /** The readyState of the websocket, or undefined without one. */
  get socketState() {
    return this.#ws?.readyState;
  }

  /** True while the server sends pushes: the socket is open, and the server accepted the login. */
  get connected() {
    return !!this.#ws && this.#authenticated === this.#ws && this.#ws.readyState === 1;
  }

  /** Open the websocket, if the server has notify_push. */
  start() {
    if (!this.#url || this.#stopped) {
      return;
    }
    this.#sockets = this.#platform.webSockets();
    // After a sleep the old socket is often dead without a close: a new one.
    this.#stopWake = this.#platform.onWake(() => {
      this.#retry = RETRY_MIN_MS;
      this.#close();
      this.#open();
    });
    this.#open();
  }

  stop() {
    this.#stopped = true;
    this.#platform.clearTimeout(this.#nudgeTimer);
    this.#nudgeTimer = null;
    this.#close();
    this.#stopWake?.();
    this.#stopWake = null;
    this.#sockets?.close();
    this.#sockets = null;
  }

  #close() {
    this.#platform.clearTimeout(this.#timer);
    this.#timer = null;
    const ws = this.#ws;
    this.#ws = null;
    try {
      ws?.close();
    } catch (e) {
      // closed already
    }
  }

  #open() {
    const WebSocket = this.#sockets?.WebSocket;
    if (this.#stopped || !WebSocket || this.#ws) {
      return;
    }
    let ws;
    try {
      ws = new WebSocket(this.#url);
    } catch (e) {
      this.#later("not opened", e);
      return;
    }
    this.#ws = ws;
    const mine = () => this.#ws === ws && !this.#stopped;
    ws.onopen = () => {
      if (mine()) {
        ws.send(this.#user);
        ws.send(this.#password);
      }
    };
    ws.onmessage = event => mine() && this.#message(String(event.data));
    ws.onclose = event => {
      if (mine()) {
        this.#ws = null;
        this.#later(`closed (${event.code})`);
      }
    };
  }

  /** Try again later: 5 s, then twice as long each time, at most 5 min. */
  #later(why, e) {
    if (this.#stopped) {
      return;
    }
    this.#log.info(`push: ${why}, again in ${Math.round(this.#retry / 1000)} s`, e);
    this.#platform.clearTimeout(this.#timer);
    this.#timer = this.#platform.setTimeout(() => this.#open(), this.#retry);
    this.#retry = Math.min(RETRY_MAX_MS, this.#retry * 2);
  }

  #message(msg) {
    if (msg === "authenticated") {
      this.#log.info("push: connected");
      this.#authenticated = this.#ws;
      const again = this.#seen !== undefined; // a new socket: pushes may have been lost meanwhile
      this.#retry = RETRY_MIN_MS;
      this.#baseline(again);
      return;
    }
    if (msg.startsWith("err")) {
      // Login refused (or another error): the server closes the socket. Not every 5 s.
      this.#retry = RETRY_MAX_MS;
      this.#log.warn("push: the server refused the login");
      return;
    }
    if (msg.startsWith("notify_notification")) {
      this.#platform.clearTimeout(this.#nudgeTimer);
      this.#nudgeTimer = this.#platform.setTimeout(() => this.#check(), NUDGE_MS);
    }
  }

  /** The newest notification id now: later pushes take only newer ones. again: check everything once. */
  async #baseline(again) {
    try {
      const data = await this.#client.notifications({ signal: this.#signal });
      this.#seen = Math.max(this.#seen || 0, maxId(data));
    } catch (e) {
      this.#seen ||= 0;
    }
    if (again) {
      this.#onNews([], { all: true });
    }
  }

  /** A notification came: which conversations, then a check of them now. */
  async #check() {
    let tokens = new Set();
    let all = false;
    try {
      const data = await this.#client.notifications({ signal: this.#signal });
      tokens = newTalkTokens(data, this.#seen || 0);
      this.#seen = Math.max(this.#seen || 0, maxId(data));
      this.#onNotifications(data);
    } catch (e) {
      all = !this.#stopped; // which conversation is unknown: all open ones
    }
    this.#log.debug(`push, ${tokens.size} conversations`);
    this.#onNews([...tokens], { all });
  }
}
