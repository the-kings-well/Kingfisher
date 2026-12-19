/*
 * The platform of the core (core/*.mjs) in Thunderbird's chrome code: timers, observer notifications, the idle
 * state of the computer, websockets, the wake-up after a sleep, the image cache, the preferences, and the session
 * transport of the call API, and the log of the window code. The core gets these functions as parameters.
 */
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { avatarURL, fetchPublicImage, mediaBytes, mediaURL } from "./talkMedia.sys.mjs";
import { Logger } from "../core/talkLog.mjs";

/** The sink of a log in the Error Console. */
export const consoleSink = {
  debug: text => console.log(text),
  info: text => console.info(text),
  warn: text => console.warn(text),
  error: text => console.error(text),
};

/** The log of the window code and of the modules without an account. */
export const log = new Logger({ sink: consoleSink });

export const platform = {
  setTimeout,
  clearTimeout,

  /** Tell the windows of a change (observer topic). */
  notify(topic, data = "") {
    try {
      Services.obs.notifyObservers(null, topic, data);
    } catch (e) {
      log.error(`notification ${topic}`, e);
    }
  },

  /**
   * Watch the idle state of the computer, with Thunderbird's idle time (Settings > Chat). onChange(idle) is called
   * at each change.
   *
   * @returns {{idle: boolean, stop: function}|null} null: no idle service.
   */
  watchIdle(onChange) {
    try {
      const service = Cc["@mozilla.org/widget/useridleservice;1"].getService(Ci.nsIUserIdleService);
      let secs = 300;
      try {
        secs = Math.max(60, Number(Services.prefs.getIntPref("messenger.status.timeBeforeIdle", 300)) || 300);
      } catch (e) {
        // default
      }
      const observer = { observe: (subject, topic) => onChange(topic === "idle") };
      service.addIdleObserver(observer, secs);
      return {
        idle: Number(service.idleTime) >= secs * 1000,
        stop() {
          try {
            service.removeIdleObserver(observer, secs);
          } catch (e) {
            // already removed
          }
        },
      };
    } catch (e) {
      log.error("idle service", e);
      return null;
    }
  },

  /** A WebSocket constructor for code without a window: a windowless browser gives one. close() frees it. */
  webSockets() {
    const browser = Services.appShell.createWindowlessBrowser(true);
    return { WebSocket: browser.document.defaultView?.WebSocket, close: () => browser.close() };
  },

  /** callback() after the computer wakes up from sleep. Returns the function that stops it. */
  onWake(callback) {
    const observer = {
      QueryInterface: ChromeUtils.generateQI(["nsIObserver", "nsISupportsWeakReference"]),
      observe: () => callback(),
    };
    Services.obs.addObserver(observer, "wake_notification");
    return () => Services.obs.removeObserver(observer, "wake_notification");
  },

  /**
   * The image cache (talkMedia): url(key, load) and avatarURL(key, load, maxAge) give a URL that the chat view can
   * show; bytes(key, load) the bytes; fetchPublic(url, maxBytes) loads an image of a public service.
   */
  media: { url: mediaURL, bytes: mediaBytes, avatarURL, fetchPublic: fetchPublicImage },

  /** Thunderbird's preferences (consents, test settings). */
  prefs: {
    bool: (name, fallback = false) => Services.prefs.getBoolPref(name, fallback),
    string: (name, fallback = "") => Services.prefs.getStringPref(name, fallback),
    setBool: (name, value) => Services.prefs.setBoolPref(name, Boolean(value)),
  },

  sessionFetch: channelFetch,
};

/**
 * fetch() cannot send a Cookie header or read Set-Cookie. A channel can. LOAD_ANONYMOUS: Thunderbird adds no
 * cookies of its own store and stores none. No redirects (the login must not go to another URL).
 *
 * @returns {Promise<{status, ok, statusText, headers: {get}, setCookies: string[], json, text}>}
 */
function channelFetch(url, { method, headers, body, signal }) {
  const { NetUtil } = ChromeUtils.importESModule("resource://gre/modules/NetUtil.sys.mjs");
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const ch = NetUtil.newChannel({ uri: url, loadUsingSystemPrincipal: true }).QueryInterface(Ci.nsIHttpChannel);
    ch.loadFlags |= Ci.nsIRequest.LOAD_ANONYMOUS | Ci.nsIRequest.LOAD_BYPASS_CACHE | Ci.nsIRequest.INHIBIT_CACHING;
    ch.redirectionLimit = 0;
    const { "Content-Type": type, ...rest } = headers;
    if (body !== undefined) {
      const stream = Cc["@mozilla.org/io/string-input-stream;1"].createInstance(Ci.nsIStringInputStream);
      stream.setUTF8Data(body);
      ch.QueryInterface(Ci.nsIUploadChannel2).explicitSetUploadStream(stream, type || "", -1, method, false);
    } else {
      ch.requestMethod = method;
    }
    for (const [k, v] of Object.entries(rest)) {
      ch.setRequestHeader(k, v, false);
    }
    const onAbort = () => ch.cancel(Cr.NS_BINDING_ABORTED);
    signal?.addEventListener("abort", onAbort, { once: true });
    NetUtil.asyncFetch(ch, (stream, status) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      let code;
      try {
        code = ch.responseStatus;
      } catch (e) {
        reject(new TypeError(`channel status 0x${(status >>> 0).toString(16)}`));
        return;
      }
      let text = "";
      try {
        text = NetUtil.readInputStreamToString(stream, stream.available(), { charset: "UTF-8" });
      } catch (e) {
        // empty body
      }
      const setCookies = [];
      const values = new Map();
      ch.visitResponseHeaders({
        visitHeader(name, value) {
          const key = name.toLowerCase();
          if (key === "set-cookie") {
            setCookies.push(...value.split("\n"));
          } else {
            values.set(key, value);
          }
        },
      });
      resolve({
        status: code,
        ok: code >= 200 && code < 300,
        statusText: ch.responseStatusText,
        headers: { get: name => values.get(String(name).toLowerCase()) ?? null },
        setCookies,
        text: async () => text,
        json: async () => JSON.parse(text),
      });
    });
  });
}
