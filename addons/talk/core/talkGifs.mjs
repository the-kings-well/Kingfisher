/*
 * GIF search. Two sources, in this order:
 * 1. "server": the GIPHY search of the user's Nextcloud (app integration_giphy, unified search provider
 *    "giphy-search-gifs"). The admin set the key. Nextcloud loads the images from GIPHY: the user's IP address and
 *    searches stay on the Nextcloud server.
 * 2. "giphy": GIPHY directly, with the user's own API key (account option giphyKey), only after the user accepts
 *    that searches and the IP address go to GIPHY.
 * Without a search text the picker shows the popular GIFs (GIPHY "trending"): for "server" through the app's own
 * trending endpoint, so again only the Nextcloud server contacts GIPHY.
 * A sent GIF is uploaded to the private attachment folder and shared from there: receivers never contact GIPHY.
 * GifService: one for each connection of an account (TalkAccount.gifs).
 */
import { TalkError } from "./talkApi.mjs";

/** The file name of a sent GIF in your attachment folder: the same GIF is the same file. */
export const gifFileName = item => `giphy-${item.id.toLowerCase()}.gif`;

const PROVIDER = "giphy-search-gifs";
/** The user accepted that searches and the IP address go to GIPHY. */
export const GIPHY_CONSENT_PREF = "extensions.nctalk.giphy.consent";
// Test runs only (e2e profile): the fake server instead of GIPHY.
const BASE_PREF = "extensions.nctalk.test.giphyBase";
const GIPHY = "https://api.giphy.com";
const PAGE = 24;
const MAX_BYTES = 2 * 1024 * 1024;
const PROVIDERS_TTL = 10 * 60 * 1000;
// Pages in memory: fewer calls to GIPHY (a beta API key allows about 100 calls an hour, for all users of the key).
const TRENDING_TTL = 10 * 60 * 1000;
const SEARCH_TTL = 5 * 60 * 1000;
const CACHE_MAX = 60;
// The image routes of integration_giphy: the server proxies the GIF from GIPHY. Search gives the route for a
// logged-in user (private/), trending the public one: the add-on always loads the private one, with its login.
const PROXY_RE = /^(\/index\.php)?\/apps\/integration_giphy\/(private\/)?gif\/direct(\/[A-Za-z0-9._%-]+){6}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The GIF source to use: "server", "giphy" (key set; consent is asked in the picker) or "" (none). */
export function pickGifSource(serverHasGiphy, giphyKey) {
  if (serverHasGiphy) {
    return "server";
  }
  return giphyKey ? "giphy" : "";
}

/**
 * Search or trending results of the Nextcloud server: only entries whose image is the server's own GIPHY proxy.
 * next: the cursor of the next page, or null.
 */
export function serverGifs(data, server, paginated = Boolean(data?.isPaginated)) {
  const origin = new URL(server).origin;
  const items = [];
  for (const e of data?.entries || []) {
    let u;
    try {
      u = new URL(e.thumbnailUrl);
    } catch (err) {
      continue;
    }
    const segs = u.pathname.split("/");
    const id = segs[segs.indexOf("direct") + 1] || "";
    if (u.origin === origin && PROXY_RE.test(u.pathname) && !u.search && ID_RE.test(id)) {
      const path = u.pathname.replace("/integration_giphy/gif/direct/", "/integration_giphy/private/gif/direct/");
      items.push({ source: "server", id, title: String(e.title || ""), path });
    }
  }
  return { items, next: paginated && items.length && data?.cursor !== undefined ? data.cursor : null };
}

/**
 * The private proxy path of the server for a GIPHY gif object (as integration_giphy makes it from the media URL), or
 * "". For trending answers of app versions that give the GIPHY objects, not search entries.
 */
export function giphyProxyPath(gif) {
  let u;
  try {
    u = new URL(gif?.images?.fixed_width?.url || gif?.images?.original?.url || "");
  } catch (e) {
    return "";
  }
  const prefix = /^(?:www\.)?([A-Za-z0-9]+)\.giphy\.com$/i.exec(u.hostname)?.[1];
  const fileName = u.pathname.split("/").pop();
  const params = new Map(
    u.search
      .slice(1)
      .split("&")
      .filter(Boolean)
      .map(pair => pair.split("=").map(x => decodeURIComponent(x || ""))),
  );
  const q = k => params.get(k) || "";
  const tail = u.search ? [q("cid"), q("rid"), q("ct")] : ["cid", fileName, "g"];
  if (u.protocol !== "https:" || !prefix || !ID_RE.test(gif?.id || "") || !fileName || tail.some(t => !t)) {
    return "";
  }
  const path = `/index.php/apps/integration_giphy/private/gif/direct/${[gif.id, prefix, fileName, ...tail]
    .map(encodeURIComponent)
    .join("/")}`;
  return PROXY_RE.test(path) ? path : "";
}

/** The trending answer of the server: search entries ({entries, cursor}), or the GIPHY objects (older versions). */
export function serverTrending(data, server, cursor) {
  if (!Array.isArray(data)) {
    return serverGifs(data, server, true);
  }
  const items = [];
  for (const g of data) {
    const path = giphyProxyPath(g);
    if (path) {
      items.push({ source: "server", id: g.id, title: String(g.title || ""), path });
    }
  }
  return { items, next: items.length ? (Number(cursor) || 0) + data.length : null };
}

/**
 * Search results of the GIPHY API: the fixed_width GIF of each result, only from GIPHY's media hosts.
 * testHost: in test runs (fake GIPHY), images from the fake server.
 */
export function giphyGifs(json, offset, testHost = false) {
  const items = [];
  for (const g of json?.data || []) {
    const url = g?.images?.fixed_width?.url || "";
    let u;
    try {
      u = new URL(url);
    } catch (err) {
      continue;
    }
    const mediaHost = /^media[0-9]?\.giphy\.com$/.test(u.hostname) || testHost;
    if (u.protocol === "https:" && mediaHost && ID_RE.test(g.id || "")) {
      items.push({ source: "giphy", id: g.id, title: String(g.title || ""), url: u.href });
    }
  }
  const total = json?.pagination?.total_count || 0;
  return { items, next: offset + items.length < total && items.length ? offset + items.length : null };
}

export class GifService {
  #client;
  #prefs;
  #settings;
  #files;
  #media;
  #live;
  #providers = null; // {at, on}
  #cache = new Map(); // page key -> {at, page}

  /**
   * prefs: {bool, string} of the platform. settings: {giphyKey(), giphyRating()}. files: the FileService (the
   * upload of a sent GIF). media: the image cache of the platform. live(): true while the account is connected.
   */
  constructor({ client, prefs, settings, files, media, live }) {
    this.#client = client;
    this.#prefs = prefs;
    this.#settings = settings;
    this.#files = files;
    this.#media = media;
    this.#live = live;
  }

  #consent() {
    return this.#prefs.bool(GIPHY_CONSENT_PREF, false);
  }

  #giphyKey() {
    return String(this.#settings.giphyKey() || "").trim();
  }

  /** The user accepted the direct GIPHY search. */
  get consent() {
    return this.#consent();
  }

  set consent(value) {
    this.#prefs.setBool(GIPHY_CONSENT_PREF, value);
  }

  /**
   * The host patterns of the direct GIPHY search and its images, for the permission of the add-on (a match pattern
   * has no port).
   */
  get giphyOrigins() {
    const testBase = this.#prefs.string(BASE_PREF, "");
    if (testBase) {
      const url = new URL(testBase);
      return [`${url.protocol}//${url.hostname}/*`];
    }
    return ["https://api.giphy.com/*", "https://*.giphy.com/*"];
  }

  /** True when the Nextcloud server offers the GIPHY search (cached 10 minutes). */
  async #serverHasGiphy() {
    if (this.#providers && Date.now() - this.#providers.at < PROVIDERS_TTL) {
      return this.#providers.on;
    }
    let on;
    try {
      const providers = await this.#client.searchProviders();
      on = providers.some(p => p?.id === PROVIDER);
    } catch (e) {
      on = false; // no unified search: no server GIFs
    }
    this.#providers = { at: Date.now(), on };
    return on;
  }

  /** The GIF source to use: "server", "giphy" or "" (none, or not connected). */
  async source() {
    if (!this.#live()) {
      return "";
    }
    return pickGifSource(await this.#serverHasGiphy(), this.#giphyKey());
  }

  /** A page from memory, or load(): the same page again within ttl sends no request. */
  async #page(key, ttl, load) {
    if (key.includes(":giphy:") && !this.#consent()) {
      throw new TalkError("client", 0, "GIPHY search is not enabled."); // also not from memory
    }
    const hit = this.#cache.get(key);
    if (hit && Date.now() - hit.at < ttl) {
      return hit.page;
    }
    const page = await load();
    this.#cache.delete(key);
    this.#cache.set(key, { at: Date.now(), page });
    while (this.#cache.size > CACHE_MAX) {
      this.#cache.delete(this.#cache.keys().next().value); // the oldest
    }
    return page;
  }

  /**
   * One page of GIFs for the search text. cursor: null for the first page.
   *
   * @returns {Promise<{items: object[], next: any}>}
   */
  async search(source, term, cursor = null) {
    term = String(term || "")
      .trim()
      .slice(0, 100);
    if (!term) {
      return { items: [], next: null };
    }
    return this.#page(`search:${source}:${cursor}:${term}`, SEARCH_TTL, () => this.#search(source, term, cursor));
  }

  async #search(source, term, cursor) {
    if (source === "giphy") {
      return this.#giphyPage("search", { q: term }, cursor);
    }
    if (source === "server") {
      const query = { term, limit: PAGE };
      if (cursor !== null) {
        query.cursor = cursor;
      }
      const data = await this.#client.search(PROVIDER, query);
      return serverGifs(data, this.#client.server);
    }
    return { items: [], next: null };
  }

  /**
   * One page of the popular GIFs (GIPHY "trending"). cursor: null for the first page.
   *
   * @returns {Promise<{items: object[], next: any}>}
   */
  async trending(source, cursor = null) {
    if (source === "server") {
      return this.#page(`trending:server:${cursor}`, TRENDING_TTL, async () => {
        const query = { cursor: Number(cursor) || 0, limit: PAGE };
        const data = await this.#client.giphyTrending(query);
        return serverTrending(data, this.#client.server, cursor);
      });
    }
    if (source === "giphy") {
      return this.#page(`trending:giphy:${cursor}`, TRENDING_TTL, () => this.#giphyPage("trending", {}, cursor));
    }
    return { items: [], next: null };
  }

  /** One page of the GIPHY API (endpoint "search" or "trending"), only after the user's consent. */
  async #giphyPage(endpoint, params, cursor) {
    if (!this.#consent()) {
      throw new TalkError("client", 0, "GIPHY search is not enabled.");
    }
    const offset = Number(cursor) || 0;
    const testBase = this.#prefs.string(BASE_PREF, "");
    const url = new URL(`${testBase || GIPHY}/v1/gifs/${endpoint}`);
    for (const [k, v] of Object.entries({
      api_key: this.#giphyKey(),
      ...params,
      limit: PAGE,
      offset,
      rating: this.#settings.giphyRating() || "g",
    })) {
      url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
    if (!res.ok) {
      throw new TalkError("client", res.status, `GIPHY answered HTTP ${res.status}. Check your API key.`);
    }
    return giphyGifs(await res.json(), offset, Boolean(testBase));
  }

  #load(item) {
    if (item.source === "server") {
      return this.#client.download(item.path, { maxBytes: MAX_BYTES });
    }
    if (item.source === "giphy" && this.#consent()) {
      return this.#media.fetchPublic(item.url, MAX_BYTES);
    }
    return Promise.reject(new Error("GIF source not available"));
  }

  #key(item) {
    return `gif:${item.source}:${this.#client.server}:${item.id}`;
  }

  /** The URL of the GIF (image cache). */
  imageURL(item) {
    return this.#media.url(this.#key(item), () => this.#load(item));
  }

  /** A GIF for the input card: upload to <attachment folder>/GIFs. The picker's copy is used (no new download). */
  prepare(item) {
    return this.#files.prepareOwnImage({
      sub: "GIFs",
      name: gifFileName(item),
      load: () => this.#media.bytes(this.#key(item), () => this.#load(item)),
    });
  }
}
