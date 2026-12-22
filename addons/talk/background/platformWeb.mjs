/*
 * The platform of the core (core/*.mjs) in the background page of the add-on: timers, the idle state of the
 * computer, websockets, the wake-up after a sleep, the image cache, the preferences (consents, call devices) in
 * storage.local, the call windows and the requests of a call.
 */
import { openAvatarStore } from "./avatarStore.mjs";
import { AVATAR_MAX_AGE, mediaCache } from "./mediaCache.mjs";
import { popups } from "./popups.mjs";
import { sessionTransport } from "./sessionFetch.mjs";

const PREFS_KEY = "prefs";
const IDLE_S = 300; // as Thunderbird's default "away after 5 minutes"
const WAKE_CHECK_MS = 30 * 1000;
const WAKE_GAP_MS = 90 * 1000; // a timer that is this late: the computer slept

/** The preferences (consents, call devices): a copy in memory, so that the core can read them at once. */
export async function loadPrefs(storage) {
  const values = { ...((await storage.local.get(PREFS_KEY))[PREFS_KEY] || {}) };
  return {
    bool: (name, fallback = false) => (typeof values[name] === "boolean" ? values[name] : fallback),
    string: (name, fallback = "") => (typeof values[name] === "string" ? values[name] : fallback),
    setBool(name, value) {
      values[name] = Boolean(value);
      storage.local.set({ [PREFS_KEY]: { ...values } }).catch(() => {});
    },
    setString(name, value) {
      values[name] = String(value);
      storage.local.set({ [PREFS_KEY]: { ...values } }).catch(() => {});
    },
    clear() {
      Object.keys(values).forEach(name => delete values[name]);
      return storage.local.remove(PREFS_KEY);
    },
  };
}

/**
 * browser: the WebExtension API. prefs: from loadPrefs(). log: the Logger.
 *
 * @returns the platform object of the core
 */
export async function webPlatform({ browser, prefs, log }) {
  const media = mediaCache({ disk: await openAvatarStore(AVATAR_MAX_AGE) });
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: id => clearTimeout(id),

    /** The session gives its own events to the pages: nothing to send here. */
    notify() {},

    /** The idle state of the computer: onChange(idle) at each change. */
    watchIdle(onChange) {
      const listener = state => onChange(state !== "active");
      try {
        browser.idle.setDetectionInterval(IDLE_S);
        browser.idle.onStateChanged.addListener(listener);
      } catch (e) {
        log.error("idle state", e);
        return null;
      }
      browser.idle.queryState(IDLE_S).then(
        state => state !== "active" && onChange(true),
        () => {},
      );
      return {
        idle: false,
        stop: () => browser.idle.onStateChanged.removeListener(listener),
      };
    },

    webSockets: () => ({ WebSocket: globalThis.WebSocket, close() {} }),

    /** callback() after the computer wakes up: a timer that comes much too late shows the sleep. */
    onWake(callback) {
      let last = Date.now();
      const timer = setInterval(() => {
        const now = Date.now();
        if (now - last > WAKE_GAP_MS) {
          callback();
        }
        last = now;
      }, WAKE_CHECK_MS);
      return () => clearInterval(timer);
    },

    media,
    prefs,
    sessionFetch: sessionTransport(browser),
    openWindow: popups(browser),
  };
}
