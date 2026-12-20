// A TalkSession (the account of the Space version) on the fake Talk server, with the fake clock.
import { clock } from "./clock.mjs";
import { WebSocket } from "./globals.mjs";
import { SERVER } from "./talk.mjs";
import { Logger } from "../../core/talkLog.mjs";
import { TalkSession } from "../../core/talkSession.mjs";

export function testPlatform() {
  const values = new Map();
  return {
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    notify() {},
    watchIdle: () => null,
    webSockets: () => ({ WebSocket, close() {} }),
    onWake: () => () => {},
    media: { url: async () => "blob:x", avatarURL: async () => "blob:a", bytes: async () => null, fetchPublic() {} },
    prefs: { bool: (k, d = false) => values.get(k) ?? d, string: (k, d = "") => values.get(k) ?? d, setBool() {} },
    sessionFetch: null,
  };
}

/** A session with the login of the fake server. options: other settings. */
export function newSession(options = {}) {
  const values = { server: SERVER, user: "me", password: "app-password", pollSeconds: 10, sendMode: "all", ...options };
  const sink = { debug() {}, info() {}, warn() {}, error() {} };
  let saved = "{}";
  const session = new TalkSession({
    settings: { get: name => values[name] },
    store: { load: () => saved, save: text => (saved = text) },
    platform: testPlatform(),
    log: new Logger({ sink }),
  });
  const seen = { states: [], alerts: [] };
  session.on("state", s => seen.states.push(s));
  session.on("alert", a => seen.alerts.push(a));
  return { session, seen, values };
}
