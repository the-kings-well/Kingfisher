/*
 * The HTTP transport to one Nextcloud server: OCS, WebDAV and file downloads. TalkClient (talkClient.mjs) gives the
 * Talk endpoints on top of it.
 * - Basic auth with the Nextcloud login and an app password. No cookies (credentials: "omit").
 * - Exception: the call API needs a Nextcloud session (Talk keeps the call session in it). These requests use a
 *   CookieJar in memory (one for each call) and the sessionFetch of the platform, which keeps the session cookies out
 *   of the application's cookie store and away from other requests.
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
/** The GIF image route of the Nextcloud app integration_giphy (see talkGifs). */
const GIPHY_PROXY_RE = /^(\/index\.php)?\/apps\/integration_giphy\/private\/gif\/direct(\/[A-Za-z0-9._%-]+){6}$/;
const ROOM_AVATAR_RE = /^\/ocs\/v2\.php\/apps\/spreed\/api\/v1\/room\/[A-Za-z0-9]{4,64}\/avatar$/;
/** A file in the custom emoji folder: the emoji name, then the image or its .json record. */
export const EMOJI_FILE_RE = /^[A-Za-z0-9_-]{2,32}\.(png|gif|webp|jpg|json)$/;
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

const BACKGROUND_SLOTS = 3; // connections for background requests (see TalkApi._request)
const LIMIT_MS = 60 * 1000; // a request without an answer ends after this time
const UPLOAD_BYTES_PER_MS = 10; // an upload gets the time that a very slow line needs (10 kB/s)

/** A path that cannot change its meaning: no "." or ".." (also encoded), no query, no "\\". */
function isPlainPath(path) {
  try {
    return typeof path === "string" && !/(^|\/)\.\.?(\/|$)/.test(decodeURIComponent(path)) && !/[?#\\]/.test(path);
  } catch (e) {
    return false; // not a valid encoding
  }
}

const isFilesPath = path => isPlainPath(path) && path.startsWith("/remote.php/dav/files/");

const refused = what => new TalkError("client", 0, "Refused: " + what);

export class TalkApi {
  /**
   * sessionFetch(url, init): the requests with a CookieJar. It sends init.headers.Cookie and gives the Set-Cookie
   * values of the answer ({status, ok, statusText, headers: {get}, setCookies, text}). timers: {setTimeout,
   * clearTimeout}, for the time limits.
   */
  constructor(server, user, password, { sessionFetch = null, timers = globalThis } = {}) {
    this.server = normalizeServer(server);
    if (!this.server) {
      throw new TalkError("config", 0, "Set the server address (https://…) in the account settings.");
    }
    this._origin = new URL(this.server).origin;
    this._auth = basicAuth(user, password);
    this._sessionFetch = sessionFetch;
    this._timers = timers;
    this._background = { running: 0, waiting: [] };
    /** The number of requests that wait for an answer now (debug log). */
    this.open = 0;
  }

  /** The URL of a path of the server. The login (Authorization header) only ever goes to the configured server. */
  _url(path, query) {
    const url = new URL(this.server + path);
    if (url.origin !== this._origin) {
      throw refused("request to another host.");
    }
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null) {
        url.searchParams.set(k, String(v));
      }
    }
    return url;
  }

  /**
   * Background requests (start queue, catch-up, room list, avatars, participant lists) share BACKGROUND_SLOTS
   * connections. Gecko opens at most 6 per server, and the long poll uses one: so the chat that you open, a send or a
   * picture never waits behind background work. Gives the function that frees the connection.
   */
  async _slot() {
    const slots = this._background;
    if (slots.running < BACKGROUND_SLOTS) {
      slots.running++;
    } else {
      await new Promise(r => slots.waiting.push(r)); // the request that ends gives its connection to this one
    }
    return () => {
      const next = slots.waiting.shift();
      if (next) {
        next();
      } else {
        slots.running--;
      }
    };
  }

  /**
   * Each request goes through here: the login, no cookies, no redirects, the time limit and the errors that all
   * requests have. read(res, alive): the body. It is a part of the request: it has the connection and the time
   * limit. alive() starts the time limit again (a large download on a slow line).
   *
   * @returns {Promise<{res: Response, body: any}>}
   */
  async _request(method, url, { headers, body, signal, background = false, jar = null, limit = LIMIT_MS, read }) {
    const free = background ? await this._slot() : null;
    const ctl = new AbortController();
    const stop = () => ctl.abort();
    let late = false;
    let timer = null;
    const alive = () => {
      this._timers.clearTimeout(timer);
      timer = this._timers.setTimeout(() => {
        late = true;
        stop();
      }, limit);
    };
    this.open++;
    try {
      if (signal?.aborted) {
        stop();
      }
      signal?.addEventListener("abort", stop, { once: true });
      alive();
      const init = {
        method,
        headers: { Authorization: this._auth, "OCS-APIRequest": "true", ...headers },
        body,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: ctl.signal,
      };
      const res = jar ? await this._jarFetch(url, init, jar) : await fetch(url, init);
      if (res.status === 401) {
        throw new TalkError("auth", 401, "Login failed. Check the login name and the app password.");
      }
      return { res, body: await read(res, alive) };
    } catch (e) {
      if (late) {
        throw new TalkError("network", 0, "Network error: the server did not answer in time.");
      }
      if (e instanceof TalkError || e.name === "AbortError") {
        throw e;
      }
      throw new TalkError("network", 0, "Network error: " + e.message);
    } finally {
      this._timers.clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      this.open--;
      free?.();
    }
  }

  /** fetch() with the cookies of jar. The Set-Cookie headers of the answer go into jar only. */
  async _jarFetch(url, init, jar) {
    if (!this._sessionFetch) {
      throw new TypeError("no session transport");
    }
    const cookie = jar.header();
    const headers = cookie ? { ...init.headers, Cookie: cookie } : init.headers;
    const res = await this._sessionFetch(String(url), { ...init, headers });
    jar.store(res.setCookies);
    return res;
  }

  /**
   * @param {string} method
   * @param {string} path - path below the server, starting with /ocs/...
   * @param {object} [opts] - {query, body, signal, background, jar, limit}. jar: a CookieJar, for the requests that
   *   need a session. limit: the time limit in ms.
   * @returns {Promise<{status:number, data:any, headers:Headers}>}
   */
  async ocs(method, path, { query, body, ...opts } = {}) {
    if (typeof path !== "string" || !path.startsWith("/ocs/") || path.includes("..") || /[?#\\]/.test(path)) {
      throw refused("invalid request path.");
    }
    const headers = { Accept: "application/json" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const { res, body: text } = await this._request(method, this._url(path, query), {
      ...opts,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      read: r => (r.status === 304 ? "" : r.text()),
    });
    if (res.status === 304) {
      return { status: 304, data: null, headers: res.headers };
    }
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {
      // Non-JSON body (proxy error page, maintenance page).
    }
    const data = json?.ocs?.data ?? null;
    const msg = json?.ocs?.meta?.message || res.statusText || "";
    if (res.status === 429 || res.status >= 500) {
      throw new TalkError("network", res.status, `Server busy or unavailable (HTTP ${res.status}) ${msg}`.trim());
    }
    if (!res.ok) {
      const err = new TalkError("client", res.status, `HTTP ${res.status} ${msg}`.trim());
      err.data = data;
      throw err;
    }
    return { status: res.status, data, headers: res.headers };
  }

  /**
   * WebDAV for attachments. Only PROPFIND, MKCOL and PUT.
   * - root: the attachment folder, "/remote.php/dav/files/<me>/<folder>". Never a folder named Talk.
   * - PUT and MKCOL: only the root or below it. PUT always sends If-None-Match: * (never overwrites).
   * - PROPFIND (Depth 0): the root, a file below it, or a parent folder of the root (for the share check).
   *
   * @returns {Promise<{status:number, text:string}>}
   */
  async dav(method, path, root, { body, signal } = {}) {
    if (!["PROPFIND", "MKCOL", "PUT"].includes(method)) {
      throw refused("WebDAV method not allowed.");
    }
    if (!isFilesPath(root) || !isFilesPath(path)) {
      throw refused("invalid WebDAV path.");
    }
    const segs = root.split("/"); // ["", "remote.php", "dav", "files", "<me>", "<folder>", ...]
    if (segs.length < 6 || !segs[5] || decodeURIComponent(segs[5]).toLowerCase() === "talk") {
      throw refused("attachments never go into the Talk folder.");
    }
    const inRoot = path === root || path.startsWith(root + "/");
    const parentOfRoot = root.startsWith(path.replace(/\/$/, "") + "/") && path.split("/").length >= 5;
    if (method === "PROPFIND" ? !(inRoot || parentOfRoot) : !inRoot) {
      throw refused("WebDAV path outside the attachment folder.");
    }
    return this._dav(method, path, { body, signal, depth: "0" });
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
    if (!isFilesPath(root) || root.split("/").length < 7 || typeof path !== "string") {
      throw refused("invalid emoji folder.");
    }
    const file = path.startsWith(root + "/") ? path.slice(root.length + 1) : null;
    const ok =
      method === "PROPFIND"
        ? path === root
        : ["PUT", "DELETE"].includes(method) && file !== null && EMOJI_FILE_RE.test(file);
    if (!ok) {
      throw refused("WebDAV request outside the emoji folder.");
    }
    return this._dav(method, path, { body, contentType, signal, depth: "1" });
  }

  async _dav(method, path, { body, contentType = "application/octet-stream", signal, depth }) {
    const headers = {
      PROPFIND: { Depth: depth, "Content-Type": "application/xml" },
      PUT: { "If-None-Match": "*", "Content-Type": contentType },
    }[method];
    const bytes = method === "PUT" ? (body?.size ?? body?.byteLength ?? body?.length ?? 0) : 0;
    const { res, body: text } = await this._request(method, this._url(path), {
      headers,
      body,
      signal,
      limit: LIMIT_MS + bytes / UPLOAD_BYTES_PER_MS,
      read: r => (method === "PROPFIND" ? r.text() : ""),
    });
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
      !isPlainPath(path) ||
      !(
        isFilesPath(path) ||
        path === "/index.php/core/preview" ||
        ROOM_AVATAR_RE.test(path) ||
        isUserAvatarPath(path) ||
        GIPHY_PROXY_RE.test(path)
      )
    ) {
      throw refused("invalid file path.");
    }
    const { res, body: bytes } = await this._request("GET", this._url(path, query), {
      signal,
      background,
      read: async (r, alive) => {
        if (!r.ok) {
          throw new TalkError(r.status >= 500 ? "network" : "client", r.status, `HTTP ${r.status}`);
        }
        return readAtMost(r, maxBytes, alive);
      },
    });
    if (!bytes) {
      throw new TalkError("client", 0, "File too large to show.");
    }
    return { bytes, type: (res.headers.get("Content-Type") || "").split(";")[0].trim() };
  }
}

/**
 * The body of an answer, or null when it is larger than maxBytes: the rest is not downloaded. onChunk(): some data
 * came.
 */
export async function readAtMost(res, maxBytes, onChunk = () => {}) {
  const tooLarge = Number(res.headers.get("Content-Length") || 0) > maxBytes;
  const chunks = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = tooLarge ? {} : await reader.read();
    if (done) {
      break;
    }
    size += value?.length || 0;
    if (tooLarge || size > maxBytes) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
    onChunk();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return bytes;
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
