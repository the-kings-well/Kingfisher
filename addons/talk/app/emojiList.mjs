/*
 * The emoji list, as in Teams: all emoji in one list that scrolls (recent, the custom emoji, then every category),
 * a category bar that follows the scrolling, and search. Used by the emoji picker of the input card (the page,
 * app/picker.mjs) and by "More reactions" of the hover bar (the view of the messages, app/hoverbar.mjs).
 *
 * Speed (about 1900 emoji): the category sections are made one time for each document and used again. A section
 * off screen is not laid out or painted (CSS content-visibility). The cells have no listeners of their own: one
 * click and one key listener on the grid serve all of them (data-emoji).
 */
import { loadEmoji, searchEmoji } from "../core/talkEmojiData.mjs";
import { CUSTOM_EMOJI_PREF } from "../core/talkCustomEmoji.mjs";
import { cell, hIn } from "./dom.mjs";
import { customCells, customName, setEmojiFace } from "./customEmoji.mjs";
import { recentEmoji } from "./recent.mjs";

export const CAT_ICONS = ["😀", "👋", "🐶", "🍕", "✈️", "⚽", "💡", "❤️", "🏁"];
const RECENT = "recent";
const CUSTOM = "custom";
const CELL = 32; // px: an emoji cell (app/app.css, msgstyle/main.css)
const GAP = 2;
const LABEL = 30; // px: a section heading (16 px line, 14 px padding)
const WIDTH = 280; // px: the cell area while the list is not on screen yet

// document -> the category sections, made one time for each document.
const made = new WeakMap();
// The documents that load all emoji font files (see preloadEmojiFont).
const preloaded = new WeakSet();

/**
 * Load all emoji font files of a document at once, in idle time. The font comes in about 130 files (one for each
 * range of emoji). Each file that loads makes Gecko lay out the text of the whole document again: while you scroll
 * the list, that stops the drawing at each new category.
 */
export function preloadEmojiFont(doc) {
  if (!doc?.fonts || preloaded.has(doc)) {
    return;
  }
  preloaded.add(doc);
  const win = doc.defaultView;
  const idle = fn => (win?.requestIdleCallback ? win.requestIdleCallback(fn, { timeout: 5000 }) : fn());
  // The font faces come with the style sheet (an @import in the view of the messages): try again until they are there.
  let tries = 10;
  const run = () => {
    const all = [...doc.fonts].filter(f => f.family.includes("Talk Emoji"));
    if (!all.length && --tries > 0) {
      win?.setTimeout(() => idle(run), 1000);
      return;
    }
    const faces = all.filter(f => f.status === "unloaded");
    Promise.all(faces.map(f => f.load().catch(() => null))).catch(() => {});
  };
  idle(run);
}

/** A light emoji cell (no listeners: see the grid listeners in emojiList). e: {emoji, name, aliases}. */
function emojiCell(doc, session, e) {
  const el = doc.createElement("div");
  el.className = "nctalk-emoji";
  el.title = `${e.name || e.emoji}${e.aliases?.length ? `  :${e.aliases[0]}:` : ""}`;
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  el.dataset.emoji = e.emoji;
  if (customName(e.emoji)) {
    setEmojiFace(el, session, e.emoji); // a recent custom emoji: its image
  } else {
    el.textContent = e.emoji;
  }
  return el;
}

/** One click and one key listener for all emoji cells of the grid. */
function pickOnGrid(grid, pick) {
  grid.addEventListener("click", e => {
    const el = e.target.closest?.("[data-emoji]");
    if (el && grid.contains(el)) {
      pick(el.dataset.emoji);
    }
  });
  grid.addEventListener("keydown", e => {
    if ((e.key === "Enter" || e.key === " ") && e.target.dataset?.emoji) {
      e.preventDefault();
      e.stopPropagation();
      pick(e.target.dataset.emoji);
    }
  });
}

/**
 * Sections and the category bar. sections(): the sections on screen. The bar follows the scrolling (at most once a
 * frame): the selected category is the last section that starts at or above the top.
 */
function sectionKit(doc, grid, tabs, sections) {
  const win = doc.defaultView;
  const cellWidth = () => {
    if (grid.clientWidth <= 40) {
      return WIDTH;
    }
    const cs = win.getComputedStyle(grid);
    return grid.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  };
  /** The height of a section from its number of cells and the width of the grid. */
  const estimate = (el, width = cellWidth()) => {
    const cols = Math.max(1, Math.floor((width + GAP) / (CELL + GAP)));
    const rows = Math.ceil(Number(el.dataset.count) / cols);
    el.style.containIntrinsicSize = `auto ${LABEL + rows * (CELL + GAP)}px`;
  };
  /** A section: heading and cells. Its estimated height lets the list scroll right before it is painted. */
  const section = (cat, name, cells) => {
    const el = hIn(doc, "section", { class: "nctalk-emoji-section" }, [
      hIn(doc, "div", { class: "nctalk-grid-label" }, [name]),
      hIn(doc, "div", { class: "nctalk-emoji-cells" }, cells),
    ]);
    el.dataset.cat = cat;
    el.dataset.count = String(cells.length);
    estimate(el);
    return el;
  };
  const select = cat => {
    for (const b of tabs.children) {
      b.toggleAttribute("selected", b.dataset.cat === String(cat));
    }
  };
  const inList = () => sections().length > 0 && sections()[0].parentNode === grid;
  const scrollTo = cat => {
    const width = cellWidth(); // the list is on screen now: the real width
    sections().forEach(el => estimate(el, width));
    const s = sections().find(x => x.dataset.cat === String(cat));
    grid.scrollTop = s ? s.offsetTop : 0;
    select(s ? s.dataset.cat : sections()[0]?.dataset.cat);
  };
  let frame = 0;
  const follow = () => {
    frame = 0;
    if (!inList()) {
      return;
    }
    const list = sections();
    let current = list[0];
    if (grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 2) {
      current = list.at(-1); // at the end: the last category, also when it cannot reach the top
    } else {
      for (const s of list) {
        if (s.offsetTop - grid.scrollTop > 8) {
          break;
        }
        current = s;
      }
    }
    select(current.dataset.cat);
  };
  grid.addEventListener("scroll", () => {
    if (inList() && !frame) {
      frame = win.requestAnimationFrame(follow);
    }
  });
  return { section, select, inList, scrollTo };
}

/**
 * The list in grid, with its category bar in tabs.
 *   session:    the session (custom emoji)
 *   pick(e):    an emoji or ":name:" was chosen
 *   clearSearch(): a category click from the search results: empty the search box
 *   onAdd():    the "Add" cell of the custom emoji (none when null)
 *   onDelete(item): right-click on a custom emoji that you added (none when null)
 *   mine:       the emoji that you already reacted with: a short line under them (More reactions)
 */
export function emojiList(opts) {
  const { doc, grid, tabs, session, pick, clearSearch = () => {}, onAdd = null, onDelete = null, mine = null } = opts;
  let sections = [];
  const kit = sectionKit(doc, grid, tabs, () => sections);
  pickOnGrid(grid, pick);
  const hint = text => hIn(doc, "div", { class: "nctalk-emoji-hint" }, [text]);
  const cells = items => items.map(e => emojiCell(doc, session, e));
  /** The marks of "mine". The category sections are shared: a mark of an earlier message goes away. */
  const mark = () => {
    const set = new Set(mine || []);
    for (const c of grid.querySelectorAll("[data-emoji]")) {
      c.toggleAttribute("mine", set.has(c.dataset.emoji));
    }
  };

  const categories = data => {
    if (!made.has(doc)) {
      const sects = data.categories.map((name, i) =>
        kit.section(String(i), name, cells(data.list.filter(e => e.cat === i))),
      );
      made.set(doc, sects);
    }
    return made.get(doc);
  };
  /** The custom emoji: a hint when the folder is missing, else "Add" (when offered) and the emoji. */
  const customSection = () => {
    if (session.emoji.missing()) {
      const folder = String(session.setting("emojiFolder") || "");
      return kit.section(CUSTOM, "Custom emoji", [
        hint(`The folder “${folder}” is not in your Nextcloud files. Ask your admin to share it with you.`),
      ]);
    }
    const add = onAdd ? [cell(doc, "nctalk-emoji nctalk-add", "Add a custom emoji", onAdd, ["＋"])] : [];
    const items = [...session.emoji.now().values()];
    const none = !items.length && !onAdd ? [hint("No custom emoji yet. Add them in the emoji picker.")] : [];
    const s = kit.section(CUSTOM, "Custom emoji", [
      ...add,
      ...none,
      ...customCells(doc, session, items, pick, onDelete || undefined),
    ]);
    if (onDelete) {
      s.title = "Right-click a custom emoji that you added to delete it.";
    }
    return s;
  };

  // Custom emoji are not ready yet (CUSTOM_EMOJI_PREF): the emoji picker of the input card says so.
  const soon = () => Boolean(onAdd) && !session.platform.prefs.bool(CUSTOM_EMOJI_PREF, false);
  const soonSection = () =>
    kit.section(CUSTOM, "Custom emoji", [hint("Coming soon: your own emoji, shared with your team.")]);
  const customOn = () => !!session.emoji?.available();

  /** The full list; at: a category to scroll to (else the top). */
  const showList = async (at = null) => {
    const data = await loadEmoji();
    grid.classList.add("nctalk-emoji-list");
    const byEmoji = new Map(data.list.map(e => [e.emoji, e]));
    const recent = recentEmoji().map(e => byEmoji.get(e) || { emoji: e, name: e });
    sections = [
      ...(recent.length ? [kit.section(RECENT, "Recently used", cells(recent))] : []),
      ...(customOn() ? [customSection()] : soon() ? [soonSection()] : []),
      ...categories(data),
    ];
    grid.replaceChildren(...sections);
    mark();
    kit.scrollTo(at);
    // Custom emoji not loaded yet (or more than 2 minutes ago): load them, then show them.
    if (customOn()) {
      session.emoji
        .list()
        .catch(() => null)
        .then(() => {
          const old = sections.find(s => s.dataset.cat === CUSTOM);
          if (old && kit.inList()) {
            const fresh = customSection();
            old.replaceWith(fresh);
            sections[sections.indexOf(old)] = fresh;
          }
        });
    }
  };

  /** The custom and the standard emoji that match the query, as cells. */
  const found = async q => {
    const word = q.toLowerCase().replace(/:/g, "");
    const custom = customOn() ? [...session.emoji.now().values()].filter(e => e.name.includes(word)) : [];
    return [...customCells(doc, session, custom, pick), ...cells(searchEmoji(await loadEmoji(), q))];
  };
  const search = async q => {
    if (!q) {
      await showList();
      return;
    }
    const list = await found(q);
    sections = [];
    kit.select(null);
    grid.classList.remove("nctalk-emoji-list");
    grid.replaceChildren(...(list.length ? list : [hint("No emoji found.")]));
    mark();
    grid.scrollTop = 0;
  };

  const buildTabs = async () => {
    const data = await loadEmoji().catch(() => ({ categories: [] }));
    const tab = (icon, cat, title) => {
      const b = hIn(doc, "button", { class: "nctalk-emoji-tab", title, type: "button" }, [icon]);
      b.dataset.cat = String(cat);
      b.addEventListener("click", () => {
        if (kit.inList()) {
          kit.scrollTo(cat);
          return;
        }
        clearSearch(); // from search results or the Add form: back to the full list
        showList(cat).catch(e => session.log.error("emoji list", e));
      });
      return b;
    };
    tabs.replaceChildren(
      tab("🕘", RECENT, "Recently used"),
      ...(customOn() || soon() ? [tab("★", CUSTOM, soon() ? "Custom emoji: coming soon" : "Custom emoji")] : []),
      ...CAT_ICONS.map((icon, i) => tab(icon, i, data.categories[i] || "")),
    );
  };

  return { showList, search, buildTabs, found, cells };
}
