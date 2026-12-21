// A TalkSession (the account of the add-on) on the fake Talk server, with the fake clock.
import { clock, settle } from "./clock.mjs";
import { WebSocket } from "./sockets.mjs";
import { SERVER } from "./talk.mjs";
import { mediaCache } from "../../background/mediaCache.mjs";
import { OPTIONS } from "../../background/settings.mjs";
import { Logger } from "../../core/talkLog.mjs";
import { TalkSession } from "../../core/talkSession.mjs";

/**
 * The platform of the core. windows: the windows that the add-on opened, {page, closed, onClosed}. setIdle(on): the
 * computer is idle. idleWatchers: the watchers of the idle state. prefs: in memory.
 */
export function testPlatform() {
  const values = new Map();
  const windows = [];
  const idleWatchers = new Set();
  return {
    windows,
    idleWatchers,
    setIdle: on => [...idleWatchers].forEach(fn => fn(on)),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    notify() {},
    watchIdle(onChange) {
      idleWatchers.add(onChange);
      return { idle: false, stop: () => idleWatchers.delete(onChange) };
    },
    webSockets: () => ({ WebSocket, close() {} }),
    onWake: () => () => {},
    media: mediaCache(),
    prefs: {
      bool: (k, d = false) => values.get(k) ?? d,
      string: (k, d = "") => values.get(k) ?? d,
      setBool: (k, v) => values.set(k, v),
      setString: (k, v) => values.set(k, v),
    },
    openWindow({ page, onClosed }) {
      const win = {
        page,
        closed: false,
        focused: 0,
        focus() {
          this.focused++;
        },
        close() {
          if (!this.closed) {
            this.closed = true;
            onClosed?.();
          }
        },
      };
      windows.push(win);
      return win;
    },
    sessionFetch: null,
  };
}

/** A session with the login of the fake server. options: settings other than the defaults. saved: the saved state of an earlier start. */
export function newSession(options = {}, { platform = testPlatform(), saved = {} } = {}) {
  const defaults = Object.fromEntries(Object.entries(OPTIONS).map(([name, o]) => [name, o.default]));
  const values = { ...defaults, server: SERVER, user: "me", password: "app-password", ...options };
  const sink = { debug() {}, info() {}, warn() {}, error() {} };
  const store = { text: JSON.stringify(saved), load: () => store.text, save: text => (store.text = text) };
  const session = new TalkSession({
    settings: { get: name => values[name] },
    store,
    platform,
    log: new Logger({ sink }),
  });
  const seen = { states: [], alerts: [] };
  session.on("state", s => seen.states.push(s));
  session.on("alert", a => seen.alerts.push(a));
  return { session, seen, values, platform, store };
}

let live = null; // the session of the test that runs now

/** newSession(), connected. The session of the last call stops: each test talks only to its own fake server. */
export async function connectedSession(options, more) {
  live?.disconnect();
  const s = newSession(options, more);
  live = s.session;
  s.session.connect();
  await settle(30);
  if (!s.session.connected) {
    throw new Error(`the test session did not connect: ${s.session.error?.message}`);
  }
  return s;
}
