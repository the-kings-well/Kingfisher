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
 */
import { TalkError } from "./talkApi.sys.mjs";
import { fetchPublicImage, mediaBytes, mediaURL } from "./talkMedia.sys.mjs";

/** The file name of a sent GIF in your attachment folder: the same GIF is the same file. */
export const gifFileName = item => `giphy-${item.id.toLowerCase()}.gif`;

const PROVIDER = "giphy-search-gifs";
const TRENDING = "/ocs/v2.php/apps/integration_giphy/api/v1/gifs/trending";
const CONSENT_PREF = "extensions.nctalk.giphy.consent";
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

export function giphyConsent() {
  return Services.prefs.getBoolPref(CONSENT_PREF, false);
}

export function setGiphyConsent(on) {
  Services.prefs.setBoolPref(CONSENT_PREF, Boolean(on));
}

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

export const GifMethods = {
  /** True when the Nextcloud server offers the GIPHY search (cached 10 minutes). */
  async _serverHasGiphy() {
    if (this._gifProviders && Date.now() - this._gifProviders.at < PROVIDERS_TTL) {
      return this._gifProviders.on;
    }
    let on;
    try {
      const { data } = await this._api.ocs("GET", "/ocs/v2.php/search/providers");
      on = Array.isArray(data) && data.some(p => p?.id === PROVIDER);
    } catch (e) {
      on = false; // no unified search: no server GIFs
    }
    this._gifProviders = { at: Date.now(), on };
    return on;
  },

  async gifSource() {
    if (!this.connected || !this._api) {
      return "";
    }
    return pickGifSource(await this._serverHasGiphy(), String(this.getString("giphyKey") || "").trim());
  },

  /**
   * One page of GIFs for the search text. cursor: null for the first page.
   *
   * @returns {Promise<{items: object[], next: any}>}
   */
  /** A page from memory, or load(): the same page again within ttl sends no request. */
  async _gifPage(key, ttl, load) {
    if (key.includes(":giphy:") && !giphyConsent()) {
      throw new TalkError("client", 0, "GIPHY search is not enabled."); // also not from memory
    }
    const cache = (this._gifCache ||= new Map());
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttl) {
      return hit.page;
    }
    const page = await load();
    cache.delete(key);
    cache.set(key, { at: Date.now(), page });
    while (cache.size > CACHE_MAX) {
      cache.delete(cache.keys().next().value); // the oldest
    }
    return page;
  },

  async searchGifs(source, term, cursor = null) {
    term = String(term || "")
      .trim()
      .slice(0, 100);
    if (!term) {
      return { items: [], next: null };
    }
    return this._gifPage(`search:${source}:${cursor}:${term}`, SEARCH_TTL, () =>
      this._searchGifs(source, term, cursor),
    );
  },

  async _searchGifs(source, term, cursor) {
    if (source === "giphy") {
      return this._giphyPage("search", { q: term }, cursor);
    }
    if (source === "server") {
      const query = { term, limit: PAGE };
      if (cursor !== null) {
        query.cursor = cursor;
      }
      const { data } = await this._api.ocs("GET", `/ocs/v2.php/search/providers/${PROVIDER}/search`, { query });
      return serverGifs(data, this._server);
    }
    return { items: [], next: null };
  },

  /**
   * One page of the popular GIFs (GIPHY "trending"). cursor: null for the first page.
   *
   * @returns {Promise<{items: object[], next: any}>}
   */
  async trendingGifs(source, cursor = null) {
    if (source === "server") {
      return this._gifPage(`trending:server:${cursor}`, TRENDING_TTL, async () => {
        const query = { cursor: Number(cursor) || 0, limit: PAGE };
        const { data } = await this._api.ocs("GET", TRENDING, { query });
        return serverTrending(data, this._server, cursor);
      });
    }
    if (source === "giphy") {
      return this._gifPage(`trending:giphy:${cursor}`, TRENDING_TTL, () => this._giphyPage("trending", {}, cursor));
    }
    return { items: [], next: null };
  },

  /** One page of the GIPHY API (endpoint "search" or "trending"), only after the user's consent. */
  async _giphyPage(endpoint, params, cursor) {
    if (!giphyConsent()) {
      throw new TalkError("client", 0, "GIPHY search is not enabled.");
    }
    const key = String(this.getString("giphyKey") || "").trim();
    const offset = Number(cursor) || 0;
    const url = new URL(`${Services.prefs.getStringPref(BASE_PREF, "") || GIPHY}/v1/gifs/${endpoint}`);
    for (const [k, v] of Object.entries({
      api_key: key,
      ...params,
      limit: PAGE,
      offset,
      rating: this.getString("giphyRating") || "g",
    })) {
      url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
    if (!res.ok) {
      throw new TalkError("client", res.status, `GIPHY answered HTTP ${res.status}. Check your API key.`);
    }
    return giphyGifs(await res.json(), offset, Boolean(Services.prefs.getStringPref(BASE_PREF, "")));
  },

  _loadGif(item) {
    if (item.source === "server") {
      return this._api.fetchFile(item.path, { maxBytes: MAX_BYTES });
    }
    if (item.source === "giphy" && giphyConsent()) {
      return fetchPublicImage(item.url, MAX_BYTES);
    }
    return Promise.reject(new Error("GIF source not available"));
  },

  gifImageURL(item) {
    return mediaURL(this._gifKey(item), () => this._loadGif(item));
  },

  _gifKey(item) {
    return `gif:${item.source}:${this._server}:${item.id}`;
  },

  /** A GIF for the input card: upload to <attachment folder>/GIFs. The picker's copy is used (no new download). */
  _prepareGif(item) {
    return this._prepareOwnImage({
      sub: "GIFs",
      name: gifFileName(item),
      load: () => mediaBytes(this._gifKey(item), () => this._loadGif(item)),
    });
  },
};
