/*
 * Minimal OCS/REST client for Nextcloud Talk.
 * - Basic auth with the Nextcloud login and an app password. No cookies (credentials: "omit").
 * - Exception: the call API needs a Nextcloud session (Talk keeps the call session in it). These requests use a
 *   CookieJar in memory (one for each call) and a channel with LOAD_ANONYMOUS, so the session cookies never go into
 *   Thunderbird's cookie store and never to another request.
 * - Throws TalkError with kind: "auth" (401, never retry), "network" (retry later), "client" (4xx), "server" (5xx).
 * - Never logs request bodies or headers.
 */

export class TalkError extends Error {
  constructor(kind, status, message) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

function basicAuth(user, password) {
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return "Basic " + btoa(bin);
}

/**
 * Server address → "https://host[:port][/path]", or "" if not acceptable.
 * Only https (plain http would expose the app password). No user@ part, no query, no fragment:
 * "https://cloud.example@evil.example" would otherwise send the login to evil.example.
 */
export function normalizeServer(url) {
  let s = (url || "").trim();
  if (!s) {
    return "";
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = "https://" + s;
  }
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return "";
  }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || !u.hostname) {
    return "";
  }
  return u.origin + u.pathname.replace(/\/+$/, "");
}

// Values that go into URL paths. Anything else is refused, so a path can never change its meaning.
/** Talk room types. */
export const ROOM_TYPE = Object.freeze({
  ONE_TO_ONE: 1,
  GROUP: 2,
  PUBLIC: 3,
  CHANGELOG: 4,
  FORMER_ONE_TO_ONE: 5,
  NOTE_TO_SELF: 6,
});

// Talk tokens: ISecureRandom::CHAR_HUMAN_READABLE (letters of both cases and digits), 8 to 30 characters.
export const TOKEN_RE = /^[A-Za-z0-9]{4,64}$/;
/** A file in the custom emoji folder: the emoji name, then the image or its .json record. */
/** The GIF image route of the Nextcloud app integration_giphy (see talkGifs). */
const GIPHY_PROXY_RE = /^(\/index\.php)?\/apps\/integration_giphy\/private\/gif\/direct(\/[A-Za-z0-9._%-]+){6}$/;
export const EMOJI_FILE_RE = /^[a-z0-9_-]{2,32}\.(png|gif|webp|jpg|json)$/;
export function checkToken(token) {
  if (!TOKEN_RE.test(String(token))) {
    throw new TalkError("client", 0, "Refused: invalid conversation token.");
  }
  return token;
}
export function checkId(id) {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new TalkError("client", 0, "Refused: invalid message id.");
  }
  return id;
}

export function randomReferenceId() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
}

const BACKGROUND_SLOTS = 3; // connections for background requests (see TalkApi._fetch)

export class TalkApi {
  constructor(server, user, password) {
    this.server = normalizeServer(server);
    if (!this.server) {
      throw new TalkError("config", 0, "Set the server address (https://…) in the account settings.");
    }
    this._origin = new URL(this.server).origin;
    this._auth = basicAuth(user, password);
  }

  /**
   * fetch() with a count of the requests still open (debug log). Background requests (start queue, catch-up, room
   * list, avatars, participant lists) share BACKGROUND_SLOTS connections. Gecko opens at most 6 per server, and the
   * long poll uses one: so the chat that you open, a send or a picture never waits behind background work.
   */
  async _fetch(url, init, background = false) {
    if (background) {
      this._bg ||= { running: 0, waiting: [] };
      if (this._bg.running >= BACKGROUND_SLOTS) {
        await new Promise(r => this._bg.waiting.push(r));
      }
      this._bg.running++;
    }
    this.open = (this.open || 0) + 1;
    try {
      return await fetch(url, init);
    } finally {
      this.open--;
      if (background) {
        this._bg.running--;
        this._bg.waiting.shift()?.();
      }
    }
  }

  /**
   * @param {string} method
   * @param {string} path - path below the server, starting with /ocs/...
   * @param {object} [opts] - {query, body, signal, jar}. jar: a CookieJar, for the requests that need a session.
   * @returns {Promise<{status:number, data:any, headers:Headers}>}
   */
  async ocs(method, path, { query, body, signal, background = false, jar = null } = {}) {
    if (typeof path !== "string" || !path.startsWith("/ocs/") || path.includes("..") || /[?#\\]/.test(path)) {
      throw new TalkError("client", 0, "Refused: invalid request path.");
    }
    const url = new URL(this.server + path);
    // The login (Authorization header) only ever goes to the configured server.
    if (url.origin !== this._origin) {
      throw new TalkError("client", 0, "Refused: request to another host.");
    }
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
    const headers = {
      "OCS-APIRequest": "true",
      Accept: "application/json",
      Authorization: this._auth,
    };
    const init = { method, headers, credentials: "omit", cache: "no-store", redirect: "error", signal };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    let res;
    try {
      res = jar ? await this._sessionFetch(url, init, jar) : await this._fetch(url, init, background);
    } catch (e) {
      if (e.name === "AbortError") {
        throw e;
      }
      throw new TalkError("network", 0, "Network error: " + e.message);
    }

    if (res.status === 304) {
      return { status: 304, data: null, headers: res.headers };
    }
    let json = null;
    try {
      json = await res.json();
    } catch (e) {
      // Non-JSON body (proxy error page, maintenance page).
    }
    const data = json?.ocs?.data ?? null;
    const msg = json?.ocs?.meta?.message || res.statusText || "";

    if (res.status === 401) {
      throw new TalkError("auth", 401, "Login failed. Check the login name and the app password.");
    }
    if (res.status === 429 || res.status === 503 || res.status >= 500) {
      throw new TalkError("network", res.status, `Server busy or unavailable (HTTP ${res.status}) ${msg}`.trim());
    }
    if (!res.ok) {
      const err = new TalkError("client", res.status, `HTTP ${res.status} ${msg}`.trim());
      err.data = data;
      throw err;
    }
    return { status: res.status, data, headers: res.headers };
  }

  /** A request with the cookies of jar. Its Set-Cookie answers go into jar only. */
  async _sessionFetch(url, init, jar) {
    this.open = (this.open || 0) + 1;
    try {
      const headers = { ...init.headers };
      const cookie = jar.header();
      if (cookie) {
        headers.Cookie = cookie;
      }
      const res = await (this._sessionTransport || channelFetch)(String(url), { ...init, headers });
      jar.store(res.setCookies);
      return res;
    } finally {
      this.open--;
    }
  }

  /**
   * WebDAV for attachments. Only PROPFIND, MKCOL and PUT.
   * - root: the attachment folder, "/remote.php/dav/files/<me>/<folder>". Never a folder named Talk.
   * - PUT and MKCOL: only the root or below it. PUT always sends If-None-Match: * (never overwrites).
   * - PROPFIND (Depth 0): the root, a file below it, or a parent folder of the root (for the share check).
   *
   * @returns {Promise<{status:number, text:string}>}
   */
  async dav(method, path, root, { body, headers: extra = {}, signal } = {}) {
    const bad = msg => new TalkError("client", 0, "Refused: " + msg);
    if (!["PROPFIND", "MKCOL", "PUT"].includes(method)) {
      throw bad("WebDAV method not allowed.");
    }
    const check = p => {
      let dec;
      try {
        dec = decodeURIComponent(p);
      } catch (e) {
        return false;
      }
      return (
        typeof p === "string" &&
        p.startsWith("/remote.php/dav/files/") &&
        !/(^|\/)\.\.?(\/|$)/.test(dec) &&
        !/[?#\\]/.test(p)
      );
    };
    if (!check(root) || !check(path)) {
      throw bad("invalid WebDAV path.");
    }
    const segs = root.split("/"); // ["", "remote.php", "dav", "files", "<me>", "<folder>", ...]
    if (segs.length < 6 || !segs[5] || decodeURIComponent(segs[5]).toLowerCase() === "talk") {
      throw bad("attachments never go into the Talk folder.");
    }
    const inRoot = path === root || path.startsWith(root + "/");
    const parentOfRoot = root.startsWith(path.replace(/\/$/, "") + "/") && path.split("/").length >= 5;
    if (method === "PROPFIND" ? !(inRoot || parentOfRoot) : !inRoot) {
      throw bad("WebDAV path outside the attachment folder.");
    }
    const url = new URL(this.server + path);
    if (url.origin !== this._origin) {
      throw bad("request to another host.");
    }
    return this._davSend(url, method, body, extra["Content-Type"], signal, "0");
  }

  /**
   * WebDAV in the shared custom emoji folder (talkCustomEmoji). Only these requests:
   * - PROPFIND (Depth 1) of the folder itself: the list of emoji.
   * - PUT of a new file directly in the folder (never overwrites), DELETE of a file directly in the folder.
   * File names: an emoji name and an image or .json extension. Nothing else in the user's files is reachable.
   *
   * @returns {Promise<{status:number, text:string}>}
   */
  async emojiDav(method, path, root, { body, contentType, signal } = {}) {
    const bad = msg => new TalkError("client", 0, "Refused: " + msg);
    const valid = p => {
      try {
        return (
          p.startsWith("/remote.php/dav/files/") &&
          !/(^|\/)\.\.?(\/|$)/.test(decodeURIComponent(p)) &&
          !/[?#\\]/.test(p) &&
          p.split("/").length >= 7
        );
      } catch (e) {
        return false;
      }
    };
    if (typeof root !== "string" || typeof path !== "string" || !valid(root)) {
      throw bad("invalid emoji folder.");
    }
    const file = path.startsWith(root + "/") ? path.slice(root.length + 1) : null;
    const ok =
      method === "PROPFIND"
        ? path === root
        : ["PUT", "DELETE"].includes(method) && file !== null && EMOJI_FILE_RE.test(file);
    if (!ok) {
      throw bad("WebDAV request outside the emoji folder.");
    }
    const url = new URL(this.server + path);
    if (url.origin !== this._origin) {
      throw bad("request to another host.");
    }
    return this._davSend(url, method, body, contentType, signal, "1");
  }

  async _davSend(url, method, body, contentType, signal, depth) {
    const headers = { Authorization: this._auth, "OCS-APIRequest": "true" };
    if (method === "PROPFIND") {
      headers.Depth = depth;
      headers["Content-Type"] = "application/xml";
    } else if (method === "PUT") {
      headers["If-None-Match"] = "*";
      headers["Content-Type"] = contentType || "application/octet-stream";
    }
    let res;
    try {
      res = await this._fetch(url, {
        method,
        headers,
        body,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal,
      });
    } catch (e) {
      if (e.name === "AbortError") {
        throw e;
      }
      throw new TalkError("network", 0, "Network error: " + e.message);
    }
    if (res.status === 401) {
      throw new TalkError("auth", 401, "Login failed.");
    }
    const text = method === "PROPFIND" ? await res.text() : "";
    return { status: res.status, text };
  }

  /**
   * Download a file of the user (WebDAV) or a preview image. Only these two path kinds are allowed, only from
   * the configured server, never with a redirect, and never larger than maxBytes.
   *
   * @returns {Promise<{bytes: Uint8Array, type: string}>}
   */
  async fetchFile(path, { signal, maxBytes = 8 * 1024 * 1024, query, background = false } = {}) {
    if (
      typeof path !== "string" ||
      !(
        path.startsWith("/remote.php/dav/files/") ||
        path === "/index.php/core/preview" ||
        /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/room\/[A-Za-z0-9]{4,64}\/avatar$/.test(path) ||
        isUserAvatarPath(path) ||
        GIPHY_PROXY_RE.test(path)
      ) ||
      /(^|\/)\.\.(\/|$)/.test(decodeURIComponent(path)) ||
      /[?#\\]/.test(path)
    ) {
      throw new TalkError("client", 0, "Refused: invalid file path.");
    }
    const url = new URL(this.server + path);
    for (const [k, v] of Object.entries(query || {})) {
      url.searchParams.set(k, String(v));
    }
    if (url.origin !== this._origin) {
      throw new TalkError("client", 0, "Refused: request to another host.");
    }
    let res;
    try {
      res = await this._fetch(
        url,
        {
          method: "GET",
          headers: { Authorization: this._auth, "OCS-APIRequest": "true" },
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          signal,
        },
        background,
      );
    } catch (e) {
      if (e.name === "AbortError") {
        throw e;
      }
      throw new TalkError("network", 0, "Network error: " + e.message);
    }
    if (res.status === 401) {
      throw new TalkError("auth", 401, "Login failed.");
    }
    if (!res.ok) {
      throw new TalkError(res.status >= 500 ? "network" : "client", res.status, `HTTP ${res.status}`);
    }
    const length = Number(res.headers.get("Content-Length") || 0);
    if (length > maxBytes) {
      throw new TalkError("client", 0, "File too large to show.");
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > maxBytes) {
      throw new TalkError("client", 0, "File too large to show.");
    }
    return { bytes, type: (res.headers.get("Content-Type") || "").split(";")[0].trim() };
  }
}

/** /index.php/avatar/<userId>/64 with a plain, encoded user id (no slashes, no ..). */
export function isUserAvatarPath(path) {
  const m = /^\/index\.php\/avatar\/([A-Za-z0-9._@%+-]{1,128})\/64$/.exec(path);
  if (!m) {
    return false;
  }
  let id;
  try {
    id = decodeURIComponent(m[1]);
  } catch (e) {
    return false;
  }
  return !!id && !id.includes("/") && !id.includes("\\") && id !== "." && id !== "..";
}

export function userAvatarPath(userId) {
  return `/index.php/avatar/${encodeURIComponent(String(userId))}/64`;
}

/** WebDAV path of a file in the user's own Nextcloud folder ("Talk/GIFs/x.gif"). Each segment is encoded. */
export function davPath(userId, relPath) {
  const segs = String(relPath).split("/").filter(Boolean);
  if (!segs.length || segs.some(s => s === "." || s === "..")) {
    throw new TalkError("client", 0, "Refused: invalid file path.");
  }
  return `/remote.php/dav/files/${encodeURIComponent(userId)}/${segs.map(encodeURIComponent).join("/")}`;
}

/**
 * The cookies of one Nextcloud session, in memory only. Only names and values are kept: the jar belongs to one
 * server, and the requests go only to that server (TalkApi.ocs checks the origin).
 */
export class CookieJar {
  constructor() {
    this._cookies = new Map();
  }

  /** lines: the Set-Cookie header values of an answer. */
  store(lines) {
    for (const line of lines || []) {
      const [pair, ...attrs] = String(line).split(";");
      const eq = pair.indexOf("=");
      const name = eq > 0 ? pair.slice(0, eq).trim() : "";
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
        continue;
      }
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some(a => {
        const [k, v = ""] = a.split("=").map(x => x.trim());
        return (/^max-age$/i.test(k) && Number(v) <= 0) || (/^expires$/i.test(k) && Date.parse(v) < Date.now());
      });
      if (expired || !value || value === "deleted") {
        this._cookies.delete(name);
      } else if (/^[\x21-\x7e]{1,4096}$/.test(value) && !value.includes(";")) {
        this._cookies.set(name, value);
      }
    }
  }

  header() {
    return [...this._cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  clear() {
    this._cookies.clear();
  }

  get size() {
    return this._cookies.size;
  }
}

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
