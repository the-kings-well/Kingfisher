/*
 * The hover bar of the messages (as in Teams): quick reactions, More reactions, Reply, Open thread and More
 * options, above the message under the mouse. Its popovers (More reactions, More options) and the card of the
 * people who reacted (above a reaction pill) are HTML in the view of the messages, next to the bar. Esc, a click
 * outside or a scroll closes a popover. Each action uses the message of the bar and the conversation of the view.
 */
import { reactorNames } from "../core/talkFormat.mjs";
import { cell, hIn } from "./dom.mjs";
import { setEmojiFace } from "./customEmoji.mjs";
import { countLabel, hintOf } from "./decorate.mjs";
import { emojiList, preloadEmojiFont } from "./emojiList.mjs";
import { initials } from "./avatar.mjs";
import { addRecentEmoji } from "./recent.mjs";

// The bar overlaps the top edge of its message by this much: the mouse goes from the message straight onto the bar
// and never crosses the message above (bubbles in a group are only 3 px apart).
const BAR_OVERLAP = 6;
// A move onto another message while the mouse goes toward the bar waits this long: on the way to the bar the mouse
// can touch a neighbour. Other moves switch at once.
const SWITCH_MS = 150;
// The bar hides this long after the mouse leaves its message. The time starts when the mouse leaves: more movement
// does not make it longer.
const HIDE_MS = 200;
// The bar fades in only after it was hidden for this long. A fast mouse gets the bar at once.
const REST_MS = 400;
// The direction of the mouse comes from a point at least this far back (px): single events move by 1 or 2 px.
const TRAIL_PX = 12;
// The aim check grows the bar by this much (px) on each side.
const AIM_PAD = 8;
// The card of the people who reacted shows when the mouse stays this long on a pill.
const REACTORS_MS = 250;
const QUICK = 4; // quick reactions on the bar

/**
 * True when a mouse that moves from prev to cur goes toward the rectangle: the ray from cur in the direction of the
 * movement meets it (grown by pad). A mouse that does not move goes nowhere.
 */
export function headsFor(prev, cur, rect, pad = AIM_PAD) {
  const dx = cur.x - prev.x;
  const dy = cur.y - prev.y;
  if (!dx && !dy) {
    return false;
  }
  let near = 0;
  let far = Infinity;
  for (const [d, p, lo, hi] of [
    [dx, cur.x, rect.left - pad, rect.right + pad],
    [dy, cur.y, rect.top - pad, rect.bottom + pad],
  ]) {
    if (!d) {
      if (p < lo || p > hi) {
        return false;
      }
      continue;
    }
    const a = (lo - p) / d;
    const b = (hi - p) / d;
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (near > far) {
      return false;
    }
  }
  return true;
}

const SVG = "http://www.w3.org/2000/svg";

// Outline icons of the hover bar, in the style of app/icons/*.svg (20 x 20, line 1.4, round ends). Paths with fill
// are dots.
const ICONS = {
  // Smiley with a small plus (Teams' "More reactions")
  react: [
    "M15.6 9.2A7 7 0 1 1 10.8 4.1",
    ["c", 6.6, 9, 1],
    ["c", 11.4, 9, 1],
    "M5.8 12.6Q9 15.6 12.2 12.6",
    "M15.5 1.8v5M13 4.3h5",
  ],
  // Arrow that turns back to the left
  reply: ["M7.5 5.5 3.5 9.5l4 4", "M3.8 9.5h7.7a5 5 0 0 1 5 5v1"],
  // Two speech bubbles
  thread: [
    "M4.8 3h6.4A1.8 1.8 0 0 1 13 4.8v3.9a1.8 1.8 0 0 1-1.8 1.8H7l-3 2.5v-2.5A1.8 1.8 0 0 1 3 8.7V4.8A1.8 1.8 0 0 1 4.8 3z",
    "M13 7.6h2.4a1.6 1.6 0 0 1 1.6 1.6v3.5a1.6 1.6 0 0 1-1.6 1.6H15v2.2l-2.6-2.2H9.6A1.6 1.6 0 0 1 8 12.7v-2.2",
  ],
  // Three dots
  more: [
    ["c", 4.5, 10, 1.2],
    ["c", 10, 10, 1.2],
    ["c", 15.5, 10, 1.2],
  ],
};

/** An outline icon of ICONS, 18 px, in the text colour. */
function outlineIcon(doc, name) {
  const svg = doc.createElementNS(SVG, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 20 20", width: "18", height: "18", "aria-hidden": "true" })) {
    svg.setAttribute(k, v);
  }
  for (const part of ICONS[name]) {
    const el = doc.createElementNS(SVG, typeof part === "string" ? "path" : "circle");
    const attrs =
      typeof part === "string"
        ? {
            d: part,
            fill: "none",
            stroke: "currentColor",
            "stroke-width": "1.4",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
          }
        : { cx: part[1], cy: part[2], r: part[3], fill: "currentColor" };
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
    svg.append(el);
  }
  return svg;
}

/** The Talk id of the message of a bubble, or 0 (a line, or your message on its way). */
function bubbleId(b) {
  const id = b.dataset.remoteId || b.closest(".msg")?.dataset.remoteId || "";
  return /^\d+$/.test(id) ? Number(id) : 0;
}

/**
 * The hover bar of the view document doc. conversation(): the conversation of the view. actionsOf(entry): the
 * actions of a message (Conversation.actionsFor with the page's confirm and show). run(action): do an action of
 * More options. Returns {mute(id), hide()}: mute hides the bar until the mouse leaves message id.
 */
export function hoverBar({ doc, session, conversation, actionsOf, run }) {
  const win = doc.defaultView;
  const h = (tag, props, children) => hIn(doc, tag, props, children);
  const bar = h("div", { id: "nctalk-hoverbar", hidden: true });
  doc.body.append(bar);
  preloadEmojiFont(doc); // More reactions: no font files load while you scroll the list
  const state = barState();

  const stay = () => {
    win.clearTimeout(state.timer);
    win.clearTimeout(state.switchTimer);
    state.timer = null;
  };
  const hide = () => {
    stay();
    if (!bar.hidden) {
      state.hiddenAt = Date.now();
    }
    bar.hidden = true;
    state.bubble = null;
    state.id = 0;
  };
  const hideSoon = () => {
    state.timer ??= win.setTimeout(hide, HIDE_MS);
  };
  /** After a reaction: hide the bar until the mouse leaves the message (or the view). */
  const mute = id => {
    hide();
    state.muteId = id;
  };
  /** A click on a button of the bar: kind (react, more-reactions, reply, thread, more), for the message of the bar. */
  const press = (kind, e, emoji) => {
    const cv = conversation(); // always the conversation of this view
    const id = state.id;
    if (!cv || !id) {
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    if (kind === "react") {
      const mine = state.mine.has(emoji);
      mute(id);
      cv.react(id, emoji, mine);
    } else if (kind === "reply" || kind === "thread") {
      hide();
      if (kind === "reply") {
        cv.setReply(id);
      } else {
        actionsOf(cv.message(id))
          .find(a => a.kind === "thread")
          ?.run();
      }
    } else if (pops.kind() === (kind === "more" ? "menu" : "react")) {
      pops.close(); // a second click closes it
    } else if (kind === "more") {
      menuPopover(pops, actionsOf(cv.message(id)), rect, run);
    } else {
      reactPopover(pops, session, cv, id, rect, mute); // the bar stays: only an emoji closes it
    }
  };

  const show = bubble => {
    const conv = conversation();
    const id = bubbleId(bubble);
    const entry = conv && id ? conv.message(id) : null;
    if (!entry || entry.deleted || bubble.closest(".status")) {
      hide();
      return;
    }
    stay();
    state.bubble = bubble;
    state.id = id;
    state.mine = new Set(entry.reactionsSelf || []);
    const quick = session.quickReactions().slice(0, QUICK);
    const thread = !!entry.threadTitle && !conv.threadId;
    const key = [quick.join(" "), thread, session.emoji?.now().size || 0].join("|");
    if (state.setConv !== conv || state.setKey !== key) {
      state.setConv = conv;
      state.setKey = key;
      state.set = barButtons(doc, session, quick, thread, press);
      bar.replaceChildren(...state.set.all);
    }
    for (const [emoji, b] of state.set.emoji) {
      const mine = state.mine.has(emoji);
      b.toggleAttribute("mine", mine);
      b.title = mine ? `Remove your ${emoji}` : `React ${emoji}`;
    }
    // From rest the bar fades in. A move to another message, or a show soon after a hide, does not animate.
    bar.toggleAttribute("instant", !bar.hidden || Date.now() - state.hiddenAt < REST_MS);
    bar.hidden = false;
    placeBar(bar, bubble);
  };

  const pops = popovers(doc, bar, () => {
    // Closed without a chosen emoji: the bar stays while the mouse is on it or on the message.
    if (!bar.hidden && !bar.matches(":hover") && !state.bubble?.matches(":hover")) {
      hideSoon();
    }
  });

  // --- the mouse ---

  trackTrail(doc, state);
  // True when the mouse at the point of this event goes toward the bar.
  const aimsAtBar = e =>
    !!state.ref && headsFor(state.ref, { x: e.clientX, y: e.clientY }, bar.getBoundingClientRect());
  doc.addEventListener("mouseover", e => {
    const t = e.target;
    state.over = bar.contains(t) ? bar : t?.closest?.(".bubble") || null; // for the switch delay
    if (pops.kind() || bar.contains(t)) {
      stay(); // the bar stays with its message while a popover is open
      return;
    }
    const b = t?.closest?.(".bubble");
    if (state.muteId) {
      if (b && bubbleId(b) === state.muteId) {
        return; // still on the message you reacted to
      }
      state.muteId = 0;
    }
    if (b && b === state.bubble) {
      stay();
    } else if (b && state.bubble && !bar.hidden && aimsAtBar(e)) {
      // Another message on the way to the bar: move only when the mouse stays there. When the mouse moves on, the
      // bar hides.
      win.clearTimeout(state.switchTimer);
      hideSoon();
      state.switchTimer = win.setTimeout(() => {
        if (state.over === b && b.isConnected) {
          show(b);
        }
      }, SWITCH_MS);
    } else if (b) {
      show(b);
    } else if (!bar.hidden) {
      win.clearTimeout(state.switchTimer);
      hideSoon();
    }
  });
  doc.documentElement.addEventListener("mouseleave", () => {
    state.muteId = 0;
    if (!pops.kind()) {
      hideSoon();
    }
  });
  win.addEventListener(
    "scroll",
    () => {
      if (!pops.kind()) {
        hide(); // with a popover open, the popover decides (see popovers)
      }
    },
    { passive: true },
  );
  watchReactors(doc, session, conversation);

  return {
    mute,
    /** A new conversation in the view: no bar and no popover. */
    reset() {
      pops.close();
      hide();
      state.muteId = 0;
    },
  };
}

/**
 * The state of a hover bar. muteId: a message you just reacted to; the bar stays hidden there until the mouse leaves
 * that message. ref, last: two points of the mouse path (see TRAIL_PX). hiddenAt: when the bar hid (see REST_MS).
 * set, setKey, setConv: the buttons, made again only when the conversation, the quick reactions or the thread button
 * change. mine: your reactions to the message of the bar.
 */
function barState() {
  return {
    bubble: null,
    id: 0,
    timer: null,
    switchTimer: null,
    muteId: 0,
    ref: null,
    last: null,
    over: null,
    hiddenAt: 0,
    set: null,
    setKey: "",
    setConv: null,
    mine: new Set(),
  };
}

/** The buttons of the bar: quick reactions, More reactions, Reply, Open thread (thread: yes or no), More options. */
function barButtons(doc, session, quick, thread, press) {
  const button = (label, title, kind, emoji) => {
    const b = hIn(doc, "span", { class: `nctalk-hb ${kind === "react" ? "emoji" : kind}`, role: "button", title });
    b.append(label);
    b.addEventListener("mousedown", e => e.preventDefault()); // keeps the text selection
    b.addEventListener("click", e => {
      e.preventDefault();
      e.stopPropagation();
      press(kind, e, emoji);
    });
    return b;
  };
  const emoji = new Map();
  const all = quick.map(e => {
    const b = button("", `React ${e}`, "react", e);
    setEmojiFace(b, session, e);
    emoji.set(e, b);
    return b;
  });
  all.push(
    button(outlineIcon(doc, "react"), "More reactions", "more-reactions"),
    button(outlineIcon(doc, "reply"), "Reply", "reply"),
  );
  if (thread) {
    all.push(button(outlineIcon(doc, "thread"), "Open thread", "thread"));
  }
  all.push(button(outlineIcon(doc, "more"), "More options", "more"));
  return { all, emoji };
}

/** Put the bar above the bubble (below it at the top of the view), at its end. */
function placeBar(bar, bubble) {
  const win = bar.ownerDocument.defaultView;
  const r = bubble.getBoundingClientRect();
  const w = bar.offsetWidth;
  const above = r.top - bar.offsetHeight + BAR_OVERLAP;
  const top = above >= 0 ? above : r.bottom - BAR_OVERLAP;
  bar.style.top = `${Math.round(top)}px`;
  bar.style.left = `${Math.round(Math.max(4, Math.min(r.right - w, win.innerWidth - w - 4)))}px`;
}

/** The two points of the mouse path in state.ref and state.last (see TRAIL_PX). */
function trackTrail(doc, state) {
  doc.addEventListener(
    "mousemove",
    e => {
      const p = { x: e.clientX, y: e.clientY };
      if (!state.ref || Math.abs(p.x - state.ref.x) + Math.abs(p.y - state.ref.y) > TRAIL_PX) {
        state.ref = state.last || p;
      }
      state.last = p;
    },
    { passive: true },
  );
}

/**
 * The popovers of the hover bar: one at a time, below its button (above it when there is no space). Esc (also in
 * the page), a click outside (not on the bar) or a real scroll closes it. onClosed(): after a close.
 * Returns {open(anchorRect, cls, build), close(), kind()}: kind() is the class of the open popover, or "".
 */
function popovers(doc, bar, onClosed) {
  const win = doc.defaultView;
  let current = null; // {pop, ac}
  const close = () => {
    const p = current;
    current = null;
    if (p) {
      p.ac.abort();
      p.pop.remove();
      onClosed();
    }
  };
  /** build(pop, close) fills the popover. */
  const open = (anchorRect, cls, build) => {
    close();
    const pop = hIn(doc, "div", { id: "nctalk-popover", class: cls });
    const ac = new AbortController();
    current = { pop, ac };
    build(pop, close);
    // Keys typed here stay here: Escape closes the popover, not the conversation.
    for (const type of ["keypress", "keydown", "keyup"]) {
      pop.addEventListener(type, e => {
        if (e.key === "Escape" && type === "keydown") {
          e.preventDefault();
          close();
        }
        e.stopPropagation();
      });
    }
    doc.body.append(pop);
    const w = pop.offsetWidth;
    const hgt = pop.offsetHeight;
    let top = anchorRect.bottom + 4;
    if (top + hgt > win.innerHeight - 4) {
      top = Math.max(4, anchorRect.top - hgt - 4);
    }
    const left = Math.max(4, Math.min(anchorRect.right - w, win.innerWidth - w - 4));
    pop.style.top = `${Math.round(top)}px`;
    pop.style.left = `${Math.round(left)}px`;
    const signal = ac.signal;
    doc.addEventListener(
      "mousedown",
      e => {
        if (!pop.contains(e.target) && !bar.contains(e.target)) {
          close();
        }
      },
      { capture: true, signal },
    );
    doc.addEventListener("keydown", e => e.key === "Escape" && close(), { signal });
    // The page around the view: the focus stays in the input box while you use the bar. Its Escape and its clicks
    // close the popover first.
    const outer = win.frameElement?.ownerDocument;
    outer?.addEventListener(
      "keydown",
      e => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      },
      { capture: true, signal },
    );
    outer?.addEventListener("mousedown", close, { capture: true, signal });
    // Only a real scroll closes it: the view moves by a few pixels by itself (to stay at the bottom).
    const y0 = win.scrollY;
    win.addEventListener("scroll", () => Math.abs(win.scrollY - y0) > 30 && close(), { passive: true, signal });
  };
  return { open, close, kind: () => current?.pop.className || "" };
}

/**
 * More reactions: the emoji list of the emoji picker. A click reacts, or removes your reaction. mute(id): the bar
 * hides until the mouse leaves the message.
 */
function reactPopover(pops, session, conv, id, anchorRect, mute) {
  const mine = new Set(conv.message(id)?.reactionsSelf || []);
  pops.open(anchorRect, "react", (pop, close) => {
    const doc = pop.ownerDocument;
    const win = doc.defaultView;
    const h = (tag, props, children) => hIn(doc, tag, props, children);
    const search = h("input", { class: "nctalk-pop-search", type: "search", placeholder: "Search emoji" });
    const tabs = h("div", { class: "nctalk-emoji-tabs" });
    const grid = h("div", { class: "nctalk-emoji-grid nctalk-pop-grid" });
    const list = emojiList({
      doc,
      grid,
      tabs,
      session,
      mine,
      pick: emoji => {
        close();
        mute(id);
        addRecentEmoji(emoji);
        conv.react(id, emoji, mine.has(emoji));
      },
      clearSearch: () => (search.value = ""),
    });
    let timer = 0;
    search.addEventListener("input", () => {
      win.clearTimeout(timer);
      timer = win.setTimeout(() => {
        list.search(search.value.trim()).catch(e => session.log.error("emoji search", e));
      }, 120);
    });
    search.addEventListener("keydown", e => {
      if (e.key === "Enter") {
        e.preventDefault();
        grid.querySelector("[data-emoji], .nctalk-custom")?.click();
      }
    });
    pop.append(h("div", { class: "nctalk-pop-search-box" }, [search]), tabs, grid);
    list
      .buildTabs()
      .then(() => list.showList())
      .catch(e => session.log.error("emoji list", e));
    win.setTimeout(() => search.focus({ preventScroll: true }), 0);
  });
}

/** More options: Edit, Delete, Open thread, Copy text, Load older messages (what the message allows). */
function menuPopover(pops, allActions, anchorRect, run) {
  const actions = allActions.filter(a => a.kind !== "react" && a.kind !== "reply");
  if (!actions.length) {
    return;
  }
  pops.open(anchorRect, "menu", (pop, close) => {
    const doc = pop.ownerDocument;
    pop.setAttribute("role", "menu");
    for (const a of actions) {
      const item = cell(
        doc,
        "nctalk-pop-item",
        "",
        () => {
          close();
          run(a);
        },
        [a.label],
      );
      item.setAttribute("role", "menuitem");
      pop.append(item);
    }
    doc.defaultView.setTimeout(() => pop.firstElementChild?.focus({ preventScroll: true }), 0);
  });
}

/** The card of the people who reacted, above a pill. It follows the mouse; the names load at the first hover. */
function watchReactors(doc, session, conversation) {
  const win = doc.defaultView;
  const h = (tag, props, children) => hIn(doc, tag, props, children);
  let card = null;
  let pill = null;
  let timer = null;
  let ask = 0; // only the answer for the newest hover shows
  const hide = () => {
    win.clearTimeout(timer);
    timer = null;
    pill = null;
    ask++;
    if (card) {
      card.hidden = true;
    }
  };
  const place = p => {
    const r = p.getBoundingClientRect();
    const w = card.offsetWidth;
    const above = r.top - card.offsetHeight - 6;
    card.style.top = `${Math.round(above >= 4 ? above : r.bottom + 6)}px`;
    card.style.left = `${Math.round(Math.max(4, Math.min(r.left + r.width / 2 - w / 2, win.innerWidth - w - 4)))}px`;
  };
  const fill = (info, actors) => {
    const face = h("div", { class: "nctalk-reactors-emoji" });
    setEmojiFace(face, session, info.emoji);
    const parts = [face];
    const { people, more } = reactorNames(actors, session.myId);
    if (!people.length) {
      parts.push(h("div", { class: "nctalk-reactors-note" }, [countLabel(info.n)]));
    }
    for (const p of people) {
      const av = h("span", { class: "av" }, [initials(p.name)]);
      avatar(av, session, p);
      parts.push(h("div", { class: "nctalk-reactor", dir: "auto" }, [av, h("span", {}, [p.name])]));
    }
    if (more) {
      parts.push(h("div", { class: "nctalk-reactors-note" }, [`+ ${more} more`]));
    }
    parts.push(h("div", { class: "nctalk-reactors-hint" }, [hintOf(info.mine, info.emoji)]));
    card.replaceChildren(...parts);
  };
  // A message update makes its pills again: the new pill of the same message and emoji.
  const current = p => {
    if (p.isConnected) {
      return p;
    }
    const { id, emoji } = p.nctalkPill || {};
    return [...doc.querySelectorAll(".nctalk-pill")].find(x => x.nctalkPill?.id === id && x.nctalkPill.emoji === emoji);
  };
  const showFor = async old => {
    const p = current(old);
    const info = p?.nctalkPill;
    const conv = conversation();
    if (!info || !conv) {
      return;
    }
    pill = p;
    if (!card?.isConnected) {
      card = h("div", { id: "nctalk-reactors", role: "tooltip" });
      doc.body.append(card);
    }
    const n = ++ask;
    fill(info, null); // the count, until the names are there
    card.hidden = false;
    place(p);
    const actors = await conv.reactorsOf(info.id, info.emoji, info.n);
    const now = current(p);
    if (n === ask && now && actors.length) {
      fill(info, actors);
      place(now);
    }
  };
  doc.addEventListener("mouseover", e => {
    const p = e.target?.closest?.(".nctalk-pill") || null;
    const a = p?.nctalkPill;
    const b = pill?.nctalkPill;
    if (p === pill || (a && b && a.id === b.id && a.emoji === b.emoji)) {
      pill = p; // the same pill, made again by a message update: the card stays
      return;
    }
    hide();
    if (p) {
      pill = p;
      timer = win.setTimeout(() => showFor(p), REACTORS_MS);
    }
  });
  doc.addEventListener("mousedown", hide, { capture: true });
  doc.addEventListener("keydown", e => e.key === "Escape" && hide());
  doc.documentElement.addEventListener("mouseleave", hide);
  win.addEventListener("scroll", hide, { passive: true });
}

/** The picture of a person in an avatar element (the initials stay when there is none). */
function avatar(av, session, p) {
  session.images
    ?.userAvatar(p.actorType, p.actorId)
    .then(url => av.append(hIn(av.ownerDocument, "img", { alt: "", src: url })))
    .catch(() => {});
}
