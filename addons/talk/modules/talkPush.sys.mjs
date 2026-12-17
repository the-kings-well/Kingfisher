/*
 * Instant news from the server: Nextcloud's notify_push (the "Client Push" app, the push that the Nextcloud desktop
 * client uses). Talk makes a notification for a message in a one-to-one chat, a mention, a reply or a reaction to
 * you; notify_push then sends "notify_notification" over a websocket. The add-on reads the newest notifications to
 * find the conversations, and checks them at once (TalkAccount._tickNow) instead of at the next poll tick.
 *
 * The websocket goes only to the server of the account (same host, wss). Its first two messages are the login name
 * and the app password, as notify_push wants them. Without notify_push on the server the add-on polls as before.
 * System code has no WebSocket without a window: a windowless browser gives one (as Firefox Accounts does), one for
 * each connected account, closed with it.
 */
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const NUDGE_MS = 100; // pushes in a burst (a message and its notification update): one check
const WAKE = "wake_notification"; // after a sleep the old socket is often dead without a close: a new one
const NOTIFICATIONS = "/ocs/v2.php/apps/notifications/api/v2/notifications";
const TOKEN_RE = /^[a-z0-9]{4,30}$/i;

/** The notify_push websocket of the capabilities: only wss on the host of server (the app password goes there). */
export function pushEndpoint(caps, server) {
  try {
    const u = new URL(caps?.notify_push?.endpoints?.websocket);
    const s = new URL(server);
    return u.protocol === "wss:" && u.hostname === s.hostname && !u.username && !u.password ? u.href : null;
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

export const PushMethods = {
  /** After the connection: the websocket, if the server has notify_push. caps: the capabilities answer. */
  _startPush(caps) {
    this._pushUrl = pushEndpoint(caps, this._server);
    this._pushRetry = RETRY_MIN_MS;
    if (!this._pushUrl) {
      this.LOG(caps?.notify_push ? "push: refused (not wss on the server's host)" : "push: not on the server");
      return;
    }
    this._pushWindowless = Services.appShell.createWindowlessBrowser(true);
    this._pushWake = {
      QueryInterface: ChromeUtils.generateQI(["nsIObserver", "nsISupportsWeakReference"]),
      observe: () => {
        this._pushRetry = RETRY_MIN_MS;
        this._pushClose();
        this._pushOpen();
      },
    };
    Services.obs.addObserver(this._pushWake, WAKE);
    this._pushOpen();
  },

  _stopPush() {
    clearTimeout(this._nudgeTimer);
    this._nudgeTimer = null;
    this._pushClose();
    if (this._pushWake) {
      Services.obs.removeObserver(this._pushWake, WAKE);
      this._pushWake = null;
    }
    this._pushWindowless?.close();
    this._pushWindowless = null;
  },

  _pushClose() {
    clearTimeout(this._pushTimer);
    this._pushTimer = null;
    const ws = this._pushWs;
    this._pushWs = null;
    try {
      ws?.close();
    } catch (e) {
      // closed already
    }
  },

  _pushOpen() {
    const WebSocket = this._pushWindowless?.document.defaultView?.WebSocket;
    if (this._stopped || !this._pushUrl || !WebSocket || this._pushWs) {
      return;
    }
    let ws;
    try {
      ws = new WebSocket(this._pushUrl);
    } catch (e) {
      this._pushLater(`not opened: ${e.message}`);
      return;
    }
    this._pushWs = ws;
    const mine = () => this._pushWs === ws && !this._stopped;
    ws.onopen = () => {
      if (mine()) {
        ws.send(this.name);
        ws.send(this.imAccount.password);
      }
    };
    ws.onmessage = event => mine() && this._pushMessage(String(event.data));
    ws.onclose = event => {
      if (mine()) {
        this._pushWs = null;
        this._pushLater(`closed (${event.code})`);
      }
    };
  },

  /** Try again later: 5 s, then twice as long each time, at most 5 min. */
  _pushLater(why) {
    if (this._stopped) {
      return;
    }
    this.LOG(`push: ${why}, again in ${Math.round(this._pushRetry / 1000)} s`);
    clearTimeout(this._pushTimer);
    this._pushTimer = setTimeout(() => this._pushOpen(), this._pushRetry);
    this._pushRetry = Math.min(RETRY_MAX_MS, this._pushRetry * 2);
  },

  _pushMessage(msg) {
    if (msg === "authenticated") {
      this.LOG("push: connected");
      const again = this._pushSeen !== undefined; // a reconnect: pushes may have been lost meanwhile
      this._pushRetry = RETRY_MIN_MS;
      this._pushBaseline(again);
      return;
    }
    if (msg.startsWith("err")) {
      // Login refused (or another error): the server closes the socket. Not every 5 s.
      this._pushRetry = RETRY_MAX_MS;
      this.WARN(`push: ${msg.slice(0, 80)}`);
      return;
    }
    if (msg.startsWith("notify_notification")) {
      clearTimeout(this._nudgeTimer);
      this._nudgeTimer = setTimeout(() => this._pushCheck(), NUDGE_MS);
    }
  },

  /** The newest notification id now: later pushes take only newer ones. again: check everything once. */
  async _pushBaseline(again) {
    try {
      const { data } = await this._api.ocs("GET", NOTIFICATIONS, { signal: this._abort?.signal });
      this._pushSeen = Math.max(this._pushSeen || 0, maxId(data));
    } catch (e) {
      this._pushSeen ||= 0;
    }
    if (again) {
      this._tickNow([], { all: true });
    }
  },

  /** A notification came: which conversations, then a check of them now. */
  async _pushCheck() {
    let tokens = new Set();
    let all = false;
    try {
      const { data } = await this._api.ocs("GET", NOTIFICATIONS, { signal: this._abort?.signal });
      tokens = newTalkTokens(data, this._pushSeen || 0);
      this._pushSeen = Math.max(this._pushSeen || 0, maxId(data));
      this._ringFromNotifications?.(data); // a call notification of a room that has a call already: ring (talkCall)
    } catch (e) {
      all = !this._stopped; // which conversation is unknown: all open ones
    }
    if (this.getBool("debugLog")) {
      console.log(`nctalk: push, ${tokens.size} conversations`);
    }
    this._tickNow([...tokens], { all });
  },
};
