/*
 * The picker of the input card, laid out as in Teams: the tabs All, Emoji, GIFs and Stickers, one search box, the
 * grid, and a bottom bar (the conversation of a GIF or sticker, the credits). A panel above its button, at the end
 * of the button. This file is the frame, the All tab (one row of each kind, with "See all") and the Emoji tab (the
 * emoji list with "Add" and "Delete" for custom emoji). The GIFs and Stickers tabs are in app/pickerMedia.mjs.
 * Without the setting gifsStickers, it is only the Emoji tab. A click outside, Escape or a second click on its button closes the panel.
 */
import { loadEmoji } from "../core/talkEmojiData.mjs";
import { h } from "./dom.mjs";
import { addEmojiForm } from "./customEmoji.mjs";
import { emojiList, preloadEmojiFont } from "./emojiList.mjs";
import { gifMode, stickerMode } from "./pickerMedia.mjs";
import { addRecentEmoji } from "./recent.mjs";

const MODES = [
  ["all", "All"],
  ["emoji", "Emoji"],
  ["gifs", "GIFs"],
  ["stickers", "Stickers"],
];
/** The rows of the All tab: mode, heading, cells in the row. */
const ROWS = [
  ["emoji", "Emoji", 8],
  ["gifs", "GIFs", 3],
  ["stickers", "Stickers", 4],
];
/** The order of the credits in the bottom bar, and their short form for the All tab (one line). */
const CREDITS = ["gifs", "stickers"];
const SHORT = { gifs: "GIPHY", stickers: "Noto (Google, CC BY 4.0)" };
const SEARCH_MS = 200;
const GAP = 4; // the least distance (px) to the edges of the page
// The place of the panel (px): above the button and left of its right side, as the popups of Thunderbird with their
// shadow.
const ABOVE = 12;
const INSET = 16;

/** The credits in the bottom bar. credits: mode -> [text, action]. The All tab: one short line, no "Turn off". */
function renderCredits(footer, credits, mode) {
  footer.replaceChildren();
  const keys = CREDITS.filter(k => credits.has(k));
  if (mode === "all" && keys.length) {
    const text = `Powered by ${keys.map(k => SHORT[k]).join(" · ")}`;
    footer.append(h("div", { class: "nctalk-credit" }, [h("span", { title: text }, [text])]));
    footer.hidden = false;
    return;
  }
  for (const key of keys) {
    const [text, action] = credits.get(key);
    footer.append(
      h("div", { class: "nctalk-credit" }, [
        h("span", { title: text }, [text]),
        ...(action ? [h("button", { type: "button", class: "nctalk-link", onclick: action[1] }, [action[0]])] : []),
      ]),
    );
  }
  footer.hidden = !credits.size;
}

/** The Emoji tab. A click on an emoji puts it into the input box at the cursor. */
function emojiMode(ui) {
  const { grid, tabs, session } = ui;
  const insert = value => {
    ui.close();
    ui.insert(value);
    addRecentEmoji(value);
  };
  const deleteEmoji = async item => {
    const ok = await ui.ask(
      "Delete custom emoji",
      `Delete :${item.name}: for everyone? Messages keep the text :${item.name}:.`,
    );
    if (ok) {
      await session.emoji.remove(item.name);
      await list.showList("custom");
    }
  };
  const showAdd = () => {
    grid.className = "nctalk-emoji-grid";
    grid.replaceChildren(
      addEmojiForm(session, () => list.showList("custom").catch(e => session.log.error("emoji list", e))),
    );
  };
  const list = emojiList({
    doc: document,
    grid,
    tabs,
    session,
    pick: insert,
    clearSearch: () => (ui.search.value = ""),
    onAdd: showAdd,
    onDelete: deleteEmoji,
  });
  const search = q => {
    grid.className = "nctalk-emoji-grid";
    return list.search(q);
  };
  return {
    placeholder: "Search emoji",
    async show(q = "") {
      await list.buildTabs();
      await search(q);
    },
    search,
    /** One row for the All tab: the recent emoji (else the first smileys), or the emoji that match the query. */
    async preview(q, count) {
      if (q) {
        return (await list.found(q)).slice(0, count);
      }
      const data = await loadEmoji();
      const byEmoji = new Map(data.list.map(e => [e.emoji, e]));
      const recent = list.recent().map(e => byEmoji.get(e) || { emoji: e, name: e });
      const more = data.list.filter(e => e.cat === 0 && !recent.some(r => r.emoji === e.emoji));
      return list.cells([...recent, ...more].slice(0, count));
    },
  };
}

export class Picker {
  #session;
  #ask;
  #insert;
  #attach;
  #panel = null;
  #els = null;
  #modes = null;
  #mode = "all";
  #allRun = 0; // the newest All view: older answers are dropped
  #credits = new Map(); // the credits of the sources on screen (GIPHY, Google), by mode
  #shown = [];
  #conv = null; // the conversation that the panel was opened for
  #anchor = null;
  #focus = null; // gets the focus back when the panel closes
  #ac = null;
  #asking = false;
  #searchTimer = 0;

  /**
   * ask(title, body): Promise<boolean> (the page's question). insert(text): an emoji into the input box.
   * attach(conv, {name, title, thumb, prepare}): a GIF or sticker into the input card of conv.
   */
  constructor({ session, ask, insert, attach }) {
    this.#session = session;
    this.#ask = ask;
    this.#insert = insert;
    this.#attach = attach;
    preloadEmojiFont(document); // in idle time: no font files load while you scroll the emoji list
  }

  get isOpen() {
    return !!this.#panel && !this.#panel.hidden;
  }

  /**
   * Open the panel above anchor for the conversation conv, on a tab (mode: all, emoji, gifs, stickers). focus: gets
   * the focus back when the panel closes. A second open from the same button closes it.
   */
  open(anchor, conv, mode, focus) {
    if (this.isOpen && this.#anchor === anchor) {
      this.close();
      return;
    }
    this.#build();
    this.#conv = conv;
    this.#anchor = anchor;
    this.#focus = focus;
    this.#panel.hidden = false;
    const media = !!this.#session.setting("gifsStickers");
    this.#els.modes.hidden = !media;
    this.#setMode(media ? mode || this.#mode : "emoji");
    this.#place();
    this.#listen();
    this.#shown.forEach(fn => fn());
  }

  /** Close the panel. A closed panel never sends: the next open names its conversation again. */
  close() {
    if (!this.isOpen) {
      return;
    }
    this.#panel.hidden = true;
    this.#ac?.abort();
    this.#ac = null;
    this.#conv = null;
    this.#anchor = null;
    if (this.#focus?.isConnected) {
      this.#focus.focus();
    }
  }

  #place() {
    const r = this.#anchor.getBoundingClientRect();
    const p = this.#panel;
    const w = p.offsetWidth;
    const hgt = p.offsetHeight;
    let top = r.top - hgt - ABOVE;
    if (top < GAP) {
      top = Math.min(r.bottom + ABOVE, innerHeight - hgt - GAP);
    }
    p.style.top = `${Math.round(Math.max(GAP, top))}px`;
    p.style.left = `${Math.round(Math.max(GAP, Math.min(r.right - INSET - w, innerWidth - w - GAP)))}px`;
  }

  #listen() {
    this.#ac = new AbortController();
    const signal = this.#ac.signal;
    document.addEventListener(
      "mousedown",
      e => {
        const t = e.target;
        if (!this.#asking && !this.#panel.contains(t) && !this.#anchor?.contains(t)) {
          this.close();
        }
      },
      { capture: true, signal },
    );
    // The view of the messages is another document: a click there closes the panel too.
    const view = document.getElementById("view")?.contentDocument;
    view?.addEventListener("mousedown", () => this.close(), { capture: true, signal });
    addEventListener("resize", () => this.close(), { signal });
  }

  #build() {
    if (this.#panel) {
      return;
    }
    const modes = h("div", { class: "nctalk-modes", role: "tablist" });
    const search = h("input", { class: "nctalk-emoji-search", type: "search", "aria-label": "Search" });
    const tabs = h("div", { class: "nctalk-emoji-tabs" });
    const grid = h("div", { class: "nctalk-emoji-grid" });
    const target = h("div", { class: "nctalk-target" });
    const footer = h("div", { class: "nctalk-picker-footer", hidden: true });
    const panel = h(
      "div",
      { id: "nctalk-emoji-panel", role: "dialog", "aria-label": "Emoji, GIFs and stickers", hidden: true },
      [
        h("div", { class: "nctalk-emoji-box" }, [
          modes,
          h("div", { class: "nctalk-search-box" }, [search]),
          tabs,
          grid,
          h("div", { class: "nctalk-picker-bar" }, [target, footer]),
        ]),
      ],
    );
    document.body.append(panel);
    this.#panel = panel;
    this.#els = { modes, search, tabs, grid, target, footer };

    // What the tabs share.
    const ui = {
      session: this.#session,
      search,
      tabs,
      grid,
      conv: () => this.#conv,
      close: () => this.close(),
      insert: text => this.#insert(text),
      attach: (conv, att) => this.#attach(conv, att),
      ask: async (title, body) => {
        this.#asking = true; // the dialog of the page is outside the panel: the panel stays open
        try {
          return await this.#ask(title, body);
        } finally {
          this.#asking = false;
          search.focus();
        }
      },
      /** The credit of a source (key: its mode). A late answer of a tab that is no longer on screen adds none. */
      setFooter: (key, text, action) => {
        if (this.#mode === "all" || this.#mode === key) {
          this.#credits.set(key, [text, action]);
          renderCredits(footer, this.#credits, this.#mode);
        }
      },
      /** Show a tab, with a search (a "See all" link or a quick search). */
      openMode: (m, q = "") => this.#setMode(m, q),
      /** Show the current tab again (after a change of a setting). */
      refresh: () => this.#setMode(this.#mode, search.value.trim()),
      onShown: fn => this.#shown.push(fn),
    };
    this.#modes = { emoji: emojiMode(ui), stickers: stickerMode(ui), gifs: gifMode(ui) };
    modes.append(
      ...MODES.map(([m, label]) => {
        const b = h("button", { type: "button", class: "nctalk-mode", role: "tab", onclick: () => this.#setMode(m) }, [
          label,
        ]);
        b.dataset.mode = m;
        return b;
      }),
    );
    search.addEventListener("input", () => {
      clearTimeout(this.#searchTimer);
      this.#searchTimer = setTimeout(() => {
        const q = search.value.trim();
        const mode = this.#mode;
        (mode === "all" ? this.#showAll(q) : this.#modes[mode].search(q)).catch(e =>
          this.#session.log.error(`picker search ${mode}`, e),
        );
      }, SEARCH_MS);
    });
    search.addEventListener("keydown", e => {
      if (e.key === "Enter") {
        e.preventDefault(); // Enter in the search box never sends
        if (this.#mode === "emoji" || this.#mode === "all") {
          grid.querySelector(".nctalk-emoji")?.click(); // the first emoji
        }
      }
    });
    // Keys typed here stay here: Escape closes the panel, not the conversation.
    panel.addEventListener("keydown", e => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      }
      e.stopPropagation();
    });
  }

  async #showAll(q = "") {
    const mine = ++this.#allRun;
    const { grid, search } = this.#els;
    grid.className = "nctalk-all-grid";
    grid.replaceChildren();
    grid.scrollTop = 0;
    await Promise.all(
      ROWS.map(async ([m, label, count]) => {
        const row = h("div", { class: `nctalk-all-row nctalk-all-${m}` });
        const see = h(
          "button",
          { type: "button", class: "nctalk-see-all", onclick: () => this.#setMode(m, search.value.trim()) },
          ["See all"],
        );
        const head = h("div", { class: "nctalk-all-head" }, [h("span", {}, [label]), see]);
        grid.append(head, row);
        let cells;
        try {
          cells = await this.#modes[m].preview(q, count);
        } catch (e) {
          this.#session.log.error(`picker all ${m}`, e);
          cells = [];
        }
        if (mine === this.#allRun) {
          row.append(...(cells.length ? cells : [h("div", { class: "nctalk-emoji-hint" }, ["Nothing found."])]));
        }
      }),
    );
  }

  #setMode(m, q = "") {
    this.#mode = m;
    const { modes, search, tabs, target, footer } = this.#els;
    for (const b of modes.children) {
      const on = b.dataset.mode === m;
      b.toggleAttribute("selected", on);
      b.setAttribute("aria-selected", String(on));
    }
    search.value = q;
    search.placeholder = m === "all" ? "Find something fun" : this.#modes[m].placeholder;
    tabs.replaceChildren();
    tabs.hidden = m !== "emoji";
    this.#credits.clear();
    renderCredits(footer, this.#credits, m);
    // Emoji only go into the input box. GIFs and stickers go into the card: the bar names the conversation.
    target.hidden = m === "emoji";
    target.textContent = `To: ${this.#conv?.title || ""}`;
    (m === "all" ? this.#showAll(q) : this.#modes[m].show(q)).catch(e => this.#session.log.error(`picker ${m}`, e));
    search.focus();
  }
}
