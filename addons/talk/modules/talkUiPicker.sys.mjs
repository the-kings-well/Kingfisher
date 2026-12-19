/*
 * The picker panel of the input card, laid out as in Teams: the tabs All, Emoji, GIFs and Stickers, one search box,
 * the grid, and a bottom bar (target conversation, credits). This file is the frame and the All tab (one row of
 * each kind, with "See all"). The other tabs are in talkUiPickerEmoji and talkUiPickerMedia.
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { emojiMode } from "./talkUiPickerEmoji.sys.mjs";
import { gifMode, stickerMode } from "./talkUiPickerMedia.sys.mjs";
import { h } from "./talkUiCommon.sys.mjs";
import { preloadEmojiFont } from "./talkUiEmojiList.sys.mjs";
import { log } from "./platformChrome.sys.mjs";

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

/** The credits in the bottom bar. credits: mode -> [text, action]. The All tab: one short line, no "Turn off". */
function renderCredits(doc, footer, credits, mode) {
  footer.replaceChildren();
  const keys = CREDITS.filter(k => credits.has(k));
  if (mode === "all" && keys.length) {
    const text = `Powered by ${keys.map(k => SHORT[k]).join(" · ")}`;
    footer.append(h(doc, "div", { class: "nctalk-credit" }, [h(doc, "span", { title: text }, [text])]));
    footer.hidden = false;
    return;
  }
  for (const key of keys) {
    const [text, action] = credits.get(key);
    footer.append(
      h(doc, "div", { class: "nctalk-credit" }, [
        h(doc, "span", { title: text }, [text]),
        ...(action ? [h(doc, "button", { class: "nctalk-link", onclick: action[1] }, [action[0]])] : []),
      ]),
    );
  }
  footer.hidden = !credits.size;
}

export function buildPanel(win, st) {
  const doc = win.document;
  preloadEmojiFont(doc); // in idle time: no font files load while you scroll the emoji list
  const panel = doc.createXULElement("panel");
  panel.id = "nctalk-emoji-panel";
  panel.setAttribute("type", "arrow");
  panel.setAttribute("tooltip", "aHTMLTooltip"); // the titles of the HTML items in the panel
  const modes = h(doc, "div", { class: "nctalk-modes", role: "tablist" });
  const search = h(doc, "input", { class: "nctalk-emoji-search", type: "search" });
  const tabs = h(doc, "div", { class: "nctalk-emoji-tabs" });
  const grid = h(doc, "div", { class: "nctalk-emoji-grid" });
  const target = h(doc, "div", { class: "nctalk-target" });
  const footer = h(doc, "div", { class: "nctalk-picker-footer", hidden: "true" });
  panel.append(
    h(doc, "div", { class: "nctalk-emoji-box" }, [
      modes,
      h(doc, "div", { class: "nctalk-search-box" }, [search]),
      tabs,
      grid,
      h(doc, "div", { class: "nctalk-picker-bar" }, [target, footer]),
    ]),
  );
  (doc.getElementById("mainPopupSet") || doc.documentElement).append(panel);

  // The credits of the sources on screen (GIPHY, Google), by mode.
  const credits = new Map();
  const showCredits = () => renderCredits(doc, footer, credits, mode);

  // What the modes share. acc(): the account of the conversation that the panel was opened for.
  const ui = {
    win,
    doc,
    panel,
    st,
    search,
    tabs,
    grid,
    footer,
    acc: () => st.targetConv?.talkAccount || null,
    close: () => panel.hidePopup(),
    /** The credit of a source (key: its mode). A late answer of a tab that is no longer on screen adds none. */
    setFooter(key, text, action) {
      if (mode === "all" || mode === key) {
        credits.set(key, [text, action]);
        showCredits();
      }
    },
    /** Show a tab, with a search (a "See all" link or a quick search). */
    openMode: (m, q = "") => setMode(m, q),
    /** Show the current tab again (after a change of a setting). */
    refresh: () => setMode(mode, search.value.trim()),
  };
  const all = { emoji: emojiMode(ui), stickers: stickerMode(ui), gifs: gifMode(ui) };
  let mode = "all";
  let allRun = 0; // the newest All view: older answers are dropped

  const showAll = async (q = "") => {
    const mine = ++allRun;
    grid.className = "nctalk-all-grid";
    grid.replaceChildren();
    grid.scrollTop = 0;
    await Promise.all(
      ROWS.map(async ([m, label, count]) => {
        const row = h(doc, "div", { class: `nctalk-all-row nctalk-all-${m}` });
        const see = h(doc, "button", { class: "nctalk-see-all", onclick: () => setMode(m, search.value.trim()) }, [
          "See all",
        ]);
        const head = h(doc, "div", { class: "nctalk-all-head" }, [h(doc, "span", {}, [label]), see]);
        grid.append(head, row);
        let cells;
        try {
          cells = await all[m].preview(q, count);
        } catch (e) {
          log.error(`picker all ${m}`, e);
          cells = [];
        }
        if (mine === allRun) {
          row.append(...(cells.length ? cells : [h(doc, "div", { class: "nctalk-emoji-hint" }, ["Nothing found."])]));
        }
      }),
    );
  };
  const show = (m, q) => (m === "all" ? showAll(q) : all[m].show(q));

  const setMode = (m, q = "") => {
    mode = m;
    for (const b of modes.children) {
      const on = b.dataset.mode === m;
      b.toggleAttribute("selected", on);
      b.setAttribute("aria-selected", String(on));
    }
    search.value = q;
    search.placeholder = m === "all" ? "Find something fun" : all[m].placeholder;
    tabs.replaceChildren();
    tabs.hidden = m !== "emoji";
    credits.clear();
    showCredits();
    // Emoji only go into the input field. GIFs and stickers are sent at once: the bar names the conversation.
    target.hidden = m === "emoji";
    target.textContent = `To: ${st.targetConv?.title || ""}`;
    show(m, q).catch(e => log.error(`picker ${m}`, e));
    search.focus();
  };
  modes.append(
    ...MODES.map(([m, label]) => {
      const b = h(doc, "button", { class: "nctalk-mode", role: "tab", onclick: () => setMode(m) }, [label]);
      b.dataset.mode = m;
      return b;
    }),
  );

  let searchTimer = null;
  search.addEventListener("input", () => {
    win.clearTimeout(searchTimer);
    searchTimer = win.setTimeout(() => {
      const q = search.value.trim();
      (mode === "all" ? showAll(q) : all[mode].search(q)).catch(e => log.error(`picker search ${mode}`, e));
    }, 200);
  });
  search.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault(); // Enter in the search box never sends
      if (mode === "emoji" || mode === "all") {
        grid.querySelector(".nctalk-emoji")?.click(); // the first emoji
      }
    }
  });
  panel.addEventListener("popupshown", () => search.focus());
  panel.addEventListener("popuphidden", () => {
    st.targetConv = null; // a closed panel never sends: the next open names its conversation again
    st.targetAnchor = null;
    if (st.target?.isConnected) {
      st.target.focus();
    }
  });
  st.panel = panel;
  st.openPanel = (anchor, input, conv, startMode) => {
    st.target = input;
    st.targetConv = conv;
    st.targetAnchor = anchor;
    setMode(startMode || mode);
    panel.openPopup(anchor, "before_end", 0, 0, false, false);
  };
}
