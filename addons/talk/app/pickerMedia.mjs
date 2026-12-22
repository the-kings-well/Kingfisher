/*
 * The GIFs and Stickers tabs of the picker (app/picker.mjs). A click puts the picture into the input card (as in
 * Teams): it goes out when you send. All send checks still apply (safe mode, public conversations, closed
 * conversations).
 * Both tabs show only with the setting gifsStickers. Sources:
 *   Stickers: your library (setting libraryFolder), and the Noto stickers from Google after you enable them.
 *   GIFs:     your library, and GIF search (your Nextcloud server's GIPHY app, or GIPHY with your own key).
 * Nothing goes to Google or GIPHY before you enable it here. The consent also asks Thunderbird for the permission
 * of the add-on for that host.
 */
import { gifFileName } from "../core/talkGifs.mjs";
import { notoStickers } from "../core/talkStickers.mjs";
import { cell, h } from "./dom.mjs";
import { addRecentSticker, recentStickers } from "./recent.mjs";

const MARGIN = 300; // px: images and the next page load this far before they scroll into view
const MAX_PAGES = 8; // GIF pages in one list: each page is a call to GIPHY (a beta key allows about 100 an hour)

/** Words for the quick GIF searches, when the server has no popular GIFs (an older GIPHY app). */
const QUICK_GIFS = ["Hello", "Thanks", "Yes", "Wow", "LOL"];

/** Items whose text has every word of the query. text(item) gives the searchable text. */
function matchWords(items, query, text) {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  return words.length ? items.filter(it => words.every(w => text(it).toLowerCase().includes(w))) : items;
}

const libraryText = it => `${it.title || ""} ${(it.tags || []).join(" ")} ${it.emoji || ""}`;

/** Recent first (by id), then the rest. */
function recentFirst(items, idOf) {
  const order = new Map(recentStickers().map((id, i) => [id, i]));
  const recent = items.filter(it => order.has(idOf(it))).sort((a, b) => order.get(idOf(a)) - order.get(idOf(b)));
  return [...recent, ...items.filter(it => !order.has(idOf(it)))];
}

/**
 * Ask Thunderbird for the permissions of an outside service (in the click: a user action): its hosts, and
 * sensitiveDataUpload, which ATN requires for a service that the user did not set up. True when the add-on has them.
 */
function askHosts(origins) {
  return browser.permissions.request({ origins, permissions: ["sensitiveDataUpload"] }).catch(() => false);
}

/** Give the hosts of a service back to Thunderbird. */
function releaseHosts(origins) {
  browser.permissions.remove({ origins }).catch(() => {});
}

/** Shared by both tabs: grid, lazy images, the card, notices. kind: "gif" or "sticker" (the tile style). */
function mediaKit(ui, kind) {
  const { grid } = ui;

  /** Put the picture into the input card of the conversation. Its upload starts now (entry.prepare). */
  const send = async entry => {
    const conv = ui.conv();
    if (!conv) {
      return;
    }
    ui.close();
    const thumb = await entry.load().catch(() => null); // in the cache: the picker showed it
    ui.attach(conv, { name: entry.name, title: entry.title, thumb, prepare: entry.prepare });
    addRecentSticker(entry.id);
  };
  /** An image cell that loads when it scrolls into view. entry: {id, title, name, load, prepare}. */
  const imageCell = entry => {
    const img = h("img", { class: "nctalk-sticker", alt: entry.title, title: entry.title });
    img.nctalkLoad = entry.load;
    waiting.add(img);
    schedule();
    return cell(document, `nctalk-sticker-btn nctalk-tile-${kind}`, entry.title, () => send(entry), [img]);
  };
  /** A cell that shows an emoji glyph and loads the animation only on hover (no request for the whole grid). */
  const glyphCell = entry => {
    const c = cell(document, `nctalk-sticker-btn nctalk-tile-${kind} nctalk-glyph`, entry.title, () => send(entry), [
      entry.glyph,
    ]);
    c.addEventListener(
      "mouseenter",
      () =>
        entry
          .load()
          .then(url => c.replaceChildren(h("img", { class: "nctalk-sticker", src: url, alt: entry.glyph })))
          .catch(() => {}),
      { once: true },
    );
    return c;
  };
  /**
   * The lazy loader, one for each kit: it loads an image (el.nctalkLoad) or the next page (el.nctalkMore, an element
   * at the end of the grid: infinite scroll) when it is near the view. It compares positions in the grid at each
   * scroll and after each change.
   */
  const waiting = new Set();
  let frame = 0;
  const near = el => {
    const top = grid.scrollTop - MARGIN;
    const bottom = grid.scrollTop + grid.clientHeight + MARGIN;
    return grid.clientHeight > 0 && el.offsetTop < bottom && el.offsetTop + el.offsetHeight > top;
  };
  const pump = () => {
    frame = 0;
    for (const el of [...waiting]) {
      if (!el.isConnected) {
        waiting.delete(el); // a list that is no longer on screen
      } else if (near(el)) {
        waiting.delete(el);
        if (el.nctalkMore) {
          el.nctalkMore();
        } else {
          el.nctalkLoad().then(
            url => (el.src = url),
            () => el.classList.add("failed"),
          );
        }
      }
    }
  };
  const schedule = () => {
    frame ||= requestAnimationFrame(pump);
  };
  grid.addEventListener("scroll", () => waiting.size && schedule());
  ui.onShown(schedule);
  /** An element at the end of the grid that calls more() when it scrolls near the view. */
  const moreMark = more => {
    const el = h("div", { class: "nctalk-more" });
    el.nctalkMore = more;
    waiting.add(el);
    schedule();
    return el;
  };
  const start = () => {
    waiting.clear();
    grid.className = `nctalk-sticker-grid nctalk-${kind}s`;
    grid.replaceChildren();
    grid.scrollTop = 0;
  };
  const label = text => h("div", { class: "nctalk-grid-label" }, [text]);
  const hint = text => h("div", { class: "nctalk-emoji-hint" }, [text]);
  /** A notice with one button: the consent for an outside service. */
  const consent = (text, button, onAccept) =>
    h("div", { class: "nctalk-consent" }, [
      h("div", {}, [text]),
      h("button", { type: "button", class: "nctalk-consent-ok", onclick: onAccept }, [button]),
    ]);
  /** A row of small buttons (quick searches, or a link to the tab of the kind). */
  const chips = items =>
    h(
      "div",
      { class: "nctalk-chips" },
      items.map(([text, onclick]) => h("button", { type: "button", class: "nctalk-chip", onclick }, [text])),
    );
  const setFooter = (text, action) => ui.setFooter(`${kind}s`, text, action);
  const library = async which => {
    const session = ui.session;
    if (!session.files) {
      return [];
    }
    try {
      return (await session.files.libraryIndex()).filter(it =>
        which === "sticker" ? it.kind === "sticker" : it.kind !== "sticker",
      );
    } catch {
      return [];
    }
  };
  const libraryEntry = it => {
    const files = ui.session.files;
    return {
      id: it.id,
      title: it.title || "",
      name: String(it.file || "")
        .split("/")
        .pop(),
      load: () => files.libraryImage(it),
      prepare: async () => ({ path: files.libraryPath(it), size: Number(it.bytes) || 0 }), // in your files already
    };
  };
  return { imageCell, glyphCell, moreMark, start, label, hint, chips, consent, setFooter, library, libraryEntry };
}

/**
 * The Stickers tab. ui: {session, grid, conv(), close(), attach(conv, att), setFooter(key, text, action),
 * openMode(mode, q), refresh(), onShown(fn)}.
 */
export function stickerMode(ui) {
  const kit = mediaKit(ui, "sticker");
  const { grid } = ui;
  const stickers = () => ui.session.stickers;

  const notoCell = s =>
    kit.glyphCell({
      id: `noto-${s.cp}`,
      title: s.tags,
      glyph: s.emoji,
      name: `noto-${s.cp}.webp`,
      load: () => stickers().imageURL(s.cp),
      prepare: () => stickers().prepare(s),
    });
  const notoFound = async q =>
    recentFirst(
      matchWords(await notoStickers(), q, s => `${s.tags} ${s.emoji}`),
      s => `noto-${s.cp}`,
    );
  const ownFound = async q => recentFirst(matchWords(await kit.library("sticker"), q, libraryText), it => it.id);
  const on = () => !!stickers()?.on;
  const attribution = () =>
    kit.setFooter("Stickers by Google (Noto, CC BY 4.0)", [
      "Turn off",
      () => {
        stickers().on = false;
        releaseHosts([stickers().origin]);
        ui.refresh();
      },
    ]);

  let run = 0; // the newest search: older answers are dropped
  const show = async (q = "") => {
    const mine = ++run;
    kit.start();
    const own = await ownFound(q);
    if (mine !== run) {
      return;
    }
    if (own.length) {
      grid.append(kit.label("Your library"), ...own.slice(0, 300).map(it => kit.imageCell(kit.libraryEntry(it))));
    }
    if (!on()) {
      grid.append(
        kit.consent(
          "Stickers come from Google (fonts.gstatic.com). Google sees your IP address and which stickers you look at " +
            "or send. A sent sticker goes from your Nextcloud to the others.",
          "Enable stickers",
          async () => {
            const service = stickers();
            if (service && (await askHosts([service.origin]))) {
              service.on = true;
              ui.refresh();
            }
          },
        ),
      );
      return;
    }
    const list = await notoFound(q);
    if (mine !== run) {
      return;
    }
    grid.append(...(own.length ? [kit.label("Animated emoji")] : []), ...list.map(notoCell));
    if (!list.length && !own.length) {
      grid.append(kit.hint("No stickers found."));
    }
    attribution();
  };
  /** One row for the All tab. Without consent it loads nothing from Google: it links to the Stickers tab. */
  const preview = async (q, count) => {
    const own = (await ownFound(q)).slice(0, count).map(it => kit.imageCell(kit.libraryEntry(it)));
    if (!on()) {
      return own.length ? own : [kit.chips([["Enable stickers…", () => ui.openMode("stickers", q)]])];
    }
    attribution();
    const noto = (await notoFound(q)).slice(0, count - own.length).map(notoCell);
    return [...own, ...noto];
  };
  return { placeholder: "Search stickers", show, search: show, preview };
}

/** The GIFs tab. ui: as for stickerMode. */
export function gifMode(ui) {
  const kit = mediaKit(ui, "gif");
  const { grid } = ui;
  const gifs = () => ui.session.gifs;
  let run = 0; // the newest search: older answers are dropped
  const pages = new Map(); // run -> pages loaded

  const gifEntry = item => ({
    id: `gif-${item.source}-${item.id}`,
    title: item.title,
    name: gifFileName(item),
    load: () => gifs().imageURL(item),
    prepare: () => gifs().prepare(item),
  });
  /** One page: the search results for q, or the popular GIFs without q. Pages come with infinite scroll. */
  const fetchPage = (source, q, cursor) => (q ? gifs().search(source, q, cursor) : gifs().trending(source, cursor));
  const page = async (source, q, cursor, mine) => {
    let res;
    try {
      res = await fetchPage(source, q, cursor);
    } catch (e) {
      ui.session.log.warn(`GIFs (${q ? "search" : "popular"})`, e);
      if (mine === run && cursor === null && !q && e.status === 404) {
        grid.append(quick()); // no popular GIFs: an older GIPHY app on the server
      } else if (mine === run) {
        grid.append(kit.hint(`${q ? "The GIF search" : "Loading the popular GIFs"} failed (${e.message}).`));
      }
      return;
    }
    if (mine !== run) {
      return;
    }
    grid.append(...res.items.map(it => kit.imageCell(gifEntry(it))));
    if (!res.items.length && cursor === null) {
      grid.append(kit.hint("No GIFs found."));
    }
    if (res.next !== null && res.items.length && (pages.get(mine) || 1) < MAX_PAGES) {
      pages.set(mine, (pages.get(mine) || 1) + 1);
      const mark = kit.moreMark(() => {
        mark.remove();
        page(source, q, res.next, mine).catch(e => ui.session.log.error("GIF page", e));
      });
      grid.append(mark);
    }
  };
  /** The footer for a source that may search now. Returns false for no search (none, or no consent yet). */
  const searchable = source => {
    if (source === "server") {
      kit.setFooter("GIFs by GIPHY via Nextcloud");
    } else if (source === "giphy" && gifs().consent) {
      kit.setFooter("GIFs by GIPHY", [
        "Turn off",
        () => {
          gifs().consent = false;
          releaseHosts(gifs().giphyOrigins);
          ui.refresh();
        },
      ]);
    } else {
      return false;
    }
    return true;
  };
  const quick = () => kit.chips(QUICK_GIFS.map(w => [w, () => ui.openMode("gifs", w)]));
  const sourceOf = async () => (gifs() ? gifs().source() : "");

  const show = async (q = "") => {
    const mine = ++run;
    pages.clear();
    kit.start();
    const source = await sourceOf();
    if (mine !== run) {
      return;
    }
    const own = matchWords(await kit.library("gif"), q, libraryText);
    if (mine !== run) {
      return;
    }
    if (own.length) {
      grid.append(kit.label("Your library"), ...own.slice(0, 300).map(it => kit.imageCell(kit.libraryEntry(it))));
    }
    if (source === "giphy" && !gifs().consent) {
      grid.append(
        kit.consent(
          "GIF search uses GIPHY (Shutterstock) with your API key. Your search words and your IP address go to " +
            "GIPHY. A sent GIF goes from your Nextcloud to the others.",
          "Enable GIPHY search",
          async () => {
            const service = gifs();
            if (service && (await askHosts(service.giphyOrigins))) {
              service.consent = true;
              ui.refresh();
            }
          },
        ),
      );
      return;
    }
    if (!searchable(source)) {
      grid.append(
        kit.hint(
          "No GIF search. Ask your Nextcloud admin for the GIPHY app (integration_giphy), or set your own " +
            "GIPHY API key in the settings.",
        ),
      );
      return;
    }
    grid.append(kit.label(q ? "Search results" : "Trending"));
    await page(source, q, null, mine);
  };
  /** One row for the All tab: your library, then the first search results or the popular GIFs. */
  const preview = async (q, count) => {
    const own = matchWords(await kit.library("gif"), q, libraryText)
      .slice(0, count)
      .map(it => kit.imageCell(kit.libraryEntry(it)));
    const source = await sourceOf();
    if (!searchable(source)) {
      const text = source === "giphy" ? "Enable GIF search…" : "No GIF search: see the GIFs tab";
      return own.length ? own : [kit.chips([[text, () => ui.openMode("gifs", q)]])];
    }
    if (own.length >= count || q.length === 1) {
      return own; // one letter: no GIF search yet (fewer calls to GIPHY while you type)
    }
    let items = [];
    try {
      items = (await fetchPage(source, q, null)).items;
    } catch (e) {
      ui.session.log.warn(`GIFs (${q ? "search" : "popular"})`, e);
      if (!own.length) {
        return [!q && e.status === 404 ? quick() : kit.hint(`GIFs are not available (${e.message}).`)];
      }
    }
    return [...own, ...items.slice(0, count - own.length).map(it => kit.imageCell(gifEntry(it)))];
  };
  return { placeholder: "Search GIFs", show, search: show, preview };
}
