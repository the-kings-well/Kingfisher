/*
 * The message view: Talk message style, inline images, reaction pills, quotes, avatars, hover bar, popovers.
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { addRecent, cell, fillAvatar, h, signalOf, talkConvOf, watchActivity, windows } from "./talkUiCommon.sys.mjs";
import { emojiList, preloadEmojiFont } from "./talkUiEmojiList.sys.mjs";
import { acceptDropsInMessages } from "./talkUiDrop.sys.mjs";
import { renderCustomEmoji, setEmojiFace } from "./talkUiCustomEmoji.sys.mjs";
import { diag, noteFill } from "./talkDiag.sys.mjs";
import { reactorNames } from "../core/talkFormat.mjs";
import { log } from "./platformChrome.sys.mjs";

const THEME_NAME = "nctalkstyle"; // CSS at chrome://nctalkstyle/content/ (registered in api/implementation.js)

let talkTheme = null;

// Templates of the "Talk" message style. The CSS is msgstyle/main.css (chrome://nctalkstyle/content/).
// Thunderbird finds message styles only under chrome://<name>/skin/, and add-ons cannot register skin
// packages. So the theme object is built here, in the same form as imThemes.getThemeByName() returns.
const TALK_TEMPLATES = {
  incomingContent: `<div class="msg %messageClasses%"><div class="av"></div><div class="body">
<div class="head"><span class="nick">%sender%</span><span class="time">%time{%H:%M}%</span></div>
<div class="bubble %messageClasses%"><div class="text">%message%</div></div>
<div id="insert"></div>
</div></div>`,
  incomingNextContent: `<div class="bubble next %messageClasses%"><div class="text">%message%</div></div>
<div id="insert"></div>`,
  incomingContext: `<div class="msg context %messageClasses%"><div class="av"></div><div class="body">
<div class="head"><span class="nick">%sender%</span><span class="time">%time{%H:%M}%</span></div>
<div class="bubble %messageClasses%"><div class="text">%message%</div></div>
<div id="insert"></div>
</div></div>`,
  incomingNextContext: `<div class="bubble next %messageClasses%"><div class="text">%message%</div></div>
<div id="insert"></div>`,
  status: `<div class="status %messageClasses%"><span class="time">%time{%H:%M}%</span> %message%</div>`,
  statusNext: `<div class="status %messageClasses%"><span class="time">%time{%H:%M}%</span> %message%</div>`,
  footer: `<p id="lastMessage"></p>`,
};

export function getTalkTheme() {
  if (!talkTheme) {
    const { getThemeByName } = ChromeUtils.importESModule("resource:///modules/imThemes.sys.mjs");
    const base = getThemeByName("bubbles"); // for the HTMLTheme prototype and the combine preferences
    const html = Object.create(Object.getPrototypeOf(base.html));
    for (const [k, v] of Object.entries(TALK_TEMPLATES)) {
      Object.defineProperty(html, k, { value: v });
    }
    talkTheme = {
      name: THEME_NAME,
      variant: "default",
      baseURI: "chrome://nctalkstyle/content/",
      metadata: {
        MessageViewVersion: 4,
        ActionMessageTemplate: "%sender% %message%",
        ShowsUserIcons: false,
        DisableCustomBackground: true,
        NoScript: true,
      },
      html,
      combineConsecutive: base.combineConsecutive,
      combineConsecutiveInterval: base.combineConsecutiveInterval,
    };
  }
  return talkTheme;
}

function injectMedia({ browser, doc, c, id, roots }) {
  const files = c.media?.get(id);
  if (!files?.length) {
    return;
  }
  for (const f of files) {
    for (const root of roots) {
      const text = root.matches(".bubble")
        ? root.querySelector(".text")
        : root.querySelector(".bubble:not(.next) > .text");
      if (!text || [...text.querySelectorAll("img.nctalk-media")].some(i => i.dataset.nctalkFile === f.id)) {
        continue;
      }
      // The file link of the message ("📎 name"). A picture with a caption has no link in the text: the picture
      // then goes below the caption.
      const a = [...text.querySelectorAll("a")].find(x => x.getAttribute("href") === f.link) || null;
      const img = doc.createElement("img");
      img.className = "nctalk-media";
      img.dataset.nctalkFile = f.id;
      img.alt = f.name;
      if (/\/stickers\//i.test(f.path) || (f.width && f.width <= 200)) {
        img.classList.add("sticker");
      }
      if (f.width > 0 && f.height > 0) {
        img.style.aspectRatio = `${f.width} / ${f.height}`; // keeps its place while it loads: the view does not jump
      }
      let prevText = null;
      if (a) {
        // Only the picture, as in Teams: the "📎 name" text goes, the link stays (hidden) for the click.
        const prev = a.previousSibling;
        if (prev?.nodeType === 3 && prev.data.endsWith("📎 ")) {
          prevText = prev;
          prev.data = prev.data.slice(0, -"📎 ".length);
        }
        a.classList.add("nctalk-media-link");
        a.after(img);
      } else {
        text.append(img);
      }
      // A click shows the picture large in the chat window (not in the browser).
      img.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        openViewer(doc, c, f, img, a);
      });
      img.addEventListener("load", () => {
        // At the bottom: stay at the bottom. Never scroll to the picture itself (an old one is mid-history).
        if (browser._convScrollEnabled && !browser._messageDisplayPending && browser._lastElement) {
          browser._scrollToElement?.(browser._lastElement);
        }
      });
      (c.talkAccount.images?.messageImage(f) ?? Promise.reject(new Error("not connected")))
        .then(url => (img.src = url))
        .catch(e => {
          // Not shown: the file link comes back, so the message is never empty.
          img.remove();
          if (a) {
            a.classList.remove("nctalk-media-link");
            if (prevText) {
              prevText.data += "📎 ";
            }
          }
          diag("image-failed", {
            kind: e?.kind || "other",
            status: e?.status || 0,
            type: f.mimetype,
            kb: Math.round(f.size / 1024),
          });
        });
    }
  }
}

// --- picture viewer: a picture of a message, large, in the chat window ---

const VIEWER_SIZE = 2048; // px: the preview size for the viewer (GIFs: the file itself, animated)

function closeViewer(doc) {
  const v = doc.getElementById("nctalk-viewer");
  if (v) {
    v._nctalkClose?.();
  }
}

function openViewer(doc, c, f, thumb, link) {
  closeViewer(doc);
  const win = doc.defaultView;
  const box = doc.createElement("div");
  box.id = "nctalk-viewer";
  box.tabIndex = -1;
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", f.name || "Picture");
  const bar = doc.createElement("div");
  bar.className = "nctalk-viewer-bar";
  const name = doc.createElement("span");
  name.className = "nctalk-viewer-name";
  name.textContent = f.name || "";
  bar.append(name);
  if (link) {
    const open = doc.createElement("button");
    open.className = "nctalk-viewer-btn";
    open.textContent = "Open in Nextcloud";
    open.title = "Open the file in your browser";
    open.addEventListener("click", event => {
      event.stopPropagation();
      close();
      link.click();
    });
    bar.append(open);
  }
  const x = doc.createElement("button");
  x.className = "nctalk-viewer-btn nctalk-viewer-close";
  x.textContent = "✕";
  x.title = "Close (Esc)";
  bar.append(x);
  const pic = doc.createElement("img");
  pic.className = "nctalk-viewer-img";
  pic.alt = f.name || "";
  pic.src = thumb.src; // at once: the picture of the bubble, then the larger one
  box.append(bar, pic);
  const onKey = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };
  function close() {
    win.removeEventListener("keydown", onKey, true);
    box.remove();
  }
  box._nctalkClose = close;
  box.addEventListener("click", event => {
    if (event.target === box) {
      close(); // a click beside the picture
    }
  });
  x.addEventListener("click", event => {
    event.stopPropagation();
    close();
  });
  win.addEventListener("keydown", onKey, true);
  doc.body.append(box);
  box.focus({ preventScroll: true });
  (c.talkAccount.images?.messageImage(f, VIEWER_SIZE) ?? Promise.reject(new Error("not connected")))
    .then(url => {
      if (box.isConnected) {
        pic.src = url;
      }
    })
    .catch(() => {}); // the smaller picture stays
}

/** Pill content: the count only when it is 2 or more (Teams style). */
export function pillParts(reactions, self) {
  const mine = new Set(self || []);
  return Object.entries(reactions || {})
    .filter(([, n]) => n > 0)
    .map(([emoji, n]) => ({ emoji, count: n > 1 ? String(n) : "", n, mine: mine.has(emoji) }));
}

/** Reactions as pills on the bottom edge of the bubble (Teams style). A click adds or removes your reaction. */
function decorateReactions({ doc, c, id, roots }) {
  const data = c.reactionData?.get(id);
  const bubbles = new Set();
  for (const root of roots) {
    const b = root.matches(".bubble") ? root : root.querySelector(".bubble:not(.next)");
    if (b) {
      bubbles.add(b);
    }
  }
  const parts = pillParts(data?.reactions, data?.self);
  for (const b of bubbles) {
    b.querySelector(":scope > .nctalk-reactions")?.remove();
    b.classList.toggle("has-reactions", parts.length > 0);
    if (!parts.length) {
      continue;
    }
    const box = doc.createElement("div");
    box.className = "nctalk-reactions";
    for (const { emoji, count, n, mine } of parts) {
      const pill = doc.createElement("span");
      pill.className = "nctalk-pill";
      pill.toggleAttribute("mine", mine);
      // The card of the people who reacted shows on hover (watchReactors). No title: it would show a second tooltip.
      pill.setAttribute("aria-label", `${countLabel(n)} ${emoji}. ${hintOf(mine, emoji)}.`);
      pill._nctalkPill = { id: Number(id), emoji, n, mine };
      const e = doc.createElement("span");
      e.className = "e";
      setEmojiFace(e, c.talkAccount, emoji);
      pill.append(e);
      if (count) {
        const num = doc.createElement("span");
        num.className = "n";
        num.textContent = count;
        pill.append(num);
      }
      pill.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();
        muteBar(bars.get(doc), Number(id));
        c.talkAccount.react(c, Number(id), emoji, mine);
      });
      box.append(pill);
    }
    b.append(box);
  }
}

const countLabel = n => `${n} ${n === 1 ? "reaction" : "reactions"}`;
const hintOf = (mine, emoji) => (mine ? "Click to remove yours" : `Click to react with ${emoji}`);

// --- card of the people who reacted, above a reaction pill ---

// The card shows when the mouse stays this long on a pill.
const REACTORS_MS = 250;

/** One card for each message view. It follows the mouse over the pills; the names load at the first hover. */
function watchReactors(doc, browser, signal) {
  const cwin = doc.defaultView;
  let card = null;
  let pill = null;
  let timer = null;
  let ask = 0; // only the answer for the newest hover shows
  const hide = () => {
    cwin.clearTimeout(timer);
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
    const hgt = card.offsetHeight;
    const above = r.top - hgt - 6;
    card.style.top = `${Math.round(above >= 4 ? above : r.bottom + 6)}px`;
    card.style.left = `${Math.round(Math.max(4, Math.min(r.left + r.width / 2 - w / 2, cwin.innerWidth - w - 4)))}px`;
  };
  const fill = (info, conv, actors) => {
    const face = h(doc, "div", { class: "nctalk-reactors-emoji" });
    setEmojiFace(face, conv.talkAccount, info.emoji);
    const parts = [face];
    const { people, more } = reactorNames(actors, conv.talkAccount.myId);
    if (!people.length) {
      parts.push(h(doc, "div", { class: "nctalk-reactors-note" }, [countLabel(info.n)]));
    }
    for (const p of people) {
      const av = h(doc, "span", { class: "av" });
      fillAvatar(av, conv.talkAccount, p.actorType, p.actorId, p.name);
      parts.push(h(doc, "div", { class: "nctalk-reactor", dir: "auto" }, [av, h(doc, "span", {}, [p.name])]));
    }
    if (more) {
      parts.push(h(doc, "div", { class: "nctalk-reactors-note" }, [`+ ${more} more`]));
    }
    parts.push(h(doc, "div", { class: "nctalk-reactors-hint" }, [hintOf(info.mine, info.emoji)]));
    card.replaceChildren(...parts);
  };
  // A message update makes its pills again: the new pill of the same message and emoji.
  const current = p => {
    if (p.isConnected) {
      return p;
    }
    const { id, emoji } = p._nctalkPill || {};
    return [...doc.querySelectorAll(".nctalk-pill")].find(
      x => x._nctalkPill?.id === id && x._nctalkPill.emoji === emoji,
    );
  };
  const showFor = async old => {
    const p = current(old);
    const info = p?._nctalkPill;
    const conv = talkConvOf(browser._conv);
    if (!info || !conv) {
      return;
    }
    pill = p;
    if (!card?.isConnected) {
      card = h(doc, "div", { id: "nctalk-reactors", role: "tooltip" });
      doc.body.append(card);
    }
    const n = ++ask;
    fill(info, conv, null); // the count, until the names are there
    card.hidden = false;
    place(p);
    const actors = await conv.talkAccount.reactorsOf(conv, info.id, info.emoji, info.n);
    const now = current(p);
    if (n === ask && now && actors.length) {
      fill(info, conv, actors);
      place(now);
    }
  };
  doc.addEventListener(
    "mouseover",
    event => {
      const p = event.target?.closest?.(".nctalk-pill") || null;
      const a = p?._nctalkPill;
      const b = pill?._nctalkPill;
      if (p === pill || (a && b && a.id === b.id && a.emoji === b.emoji)) {
        pill = p; // the same pill, made again by a message update: the card stays
        return;
      }
      hide();
      if (p) {
        pill = p;
        timer = cwin.setTimeout(() => showFor(p), REACTORS_MS);
      }
    },
    { signal },
  );
  doc.addEventListener("mousedown", hide, { capture: true, signal });
  doc.addEventListener("keydown", event => event.key === "Escape" && hide(), { signal });
  doc.documentElement.addEventListener("mouseleave", hide, { signal });
  cwin.addEventListener("scroll", hide, { passive: true, signal });
}

/** Custom emoji (":name:") in the message text show as images. */
function decorateCustomEmoji({ doc, c, roots }) {
  renderCustomEmoji(doc, roots, c.talkAccount);
}

/** The "↳ Name: snippet" line of a reply gets a quote look. Thunderbird puts the text into .ib-msg-txt. */
function decorateQuote({ roots }) {
  for (const root of roots) {
    for (const q of root.querySelectorAll(":is(.text, .text > .ib-msg-txt) > :is(i, em):first-child")) {
      if (q.textContent.startsWith("↳")) {
        q.classList.add("nctalk-quote");
      }
    }
  }
}

// --- hover bar (Teams style): quick reactions, more reactions, reply, open thread, more options ---

export const bars = new WeakMap(); // content document -> hover bar state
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

function bubbleId(b) {
  const id = b.dataset.remoteId || b.closest(".msg")?.dataset.remoteId || "";
  return /^\d+$/.test(id) ? Number(id) : 0;
}

function ensureHoverBar({ browser, doc }) {
  if (!doc.body || bars.has(doc)) {
    return;
  }
  const win = browser.ownerDocument.defaultView;
  const cwin = doc.defaultView;
  const bar = doc.createElement("div");
  bar.id = "nctalk-hoverbar";
  bar.hidden = true;
  doc.body.append(bar);
  preloadEmojiFont(doc); // More reactions: no font files load while you scroll the list
  acceptDropsInMessages(doc, browser); // files dropped on the messages go into the input card
  watchActivity(doc, browser.closest?.("chat-conversation"), signalOf(win)); // reading keeps the long poll
  // muteId: a message you just reacted to. The bar stays hidden there until the mouse leaves that message.
  // ref, last: two points of the mouse path (see TRAIL_PX). hiddenAt: when the bar hid (see REST_MS).
  // set, setKey: the buttons, made again only when the conversation, the quick reactions or the thread button change.
  const state = {
    bar,
    bubble: null,
    id: 0,
    timer: null,
    switchTimer: null,
    muteId: 0,
    ref: null,
    last: null,
    hiddenAt: 0,
    set: null,
    setKey: "",
    mine: new Set(),
  };
  bars.set(doc, state);

  const stay = () => {
    cwin.clearTimeout(state.timer);
    cwin.clearTimeout(state.switchTimer);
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
    state.timer ??= cwin.setTimeout(hide, HIDE_MS);
  };
  const button = (label, title, onClick, cls = "") => {
    const b = doc.createElement("span");
    b.className = "nctalk-hb " + cls;
    b.setAttribute("role", "button");
    b.title = title;
    if (typeof label === "string") {
      b.textContent = label;
    } else {
      b.append(label);
    }
    b.addEventListener("mousedown", event => event.preventDefault()); // keeps the text selection
    b.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      const conv = talkConvOf(browser._conv); // always the conversation of this view
      if (conv && state.id) {
        onClick(conv, state.id, event);
      }
    });
    return b;
  };
  const show = bubble => {
    const conv = talkConvOf(browser._conv);
    const id = bubbleId(bubble);
    const entry = conv && id ? conv.cache.get(id) : null;
    if (!entry || entry.props._deleted || bubble.closest(".status")) {
      hide();
      return;
    }
    stay();
    state.bubble = bubble;
    state.id = id;
    state.mine = new Set(conv.reactionData?.get(String(id))?.self || []);
    const quick = conv.talkAccount.quickReactions().slice(0, 4);
    const thread = !!entry.threadTitle && !conv.threadId;
    const key = [quick.join(" "), thread, conv.talkAccount.emoji?.now().size || 0].join("|");
    if (state.setConv !== conv || state.setKey !== key) {
      state.setConv = conv;
      state.setKey = key;
      state.set = barButtons({ doc, browser, state, button, hide }, quick, thread);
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
    const r = bubble.getBoundingClientRect();
    const w = bar.offsetWidth;
    const hgt = bar.offsetHeight;
    const above = r.top - hgt + BAR_OVERLAP;
    const top = above >= 0 ? above : r.bottom - BAR_OVERLAP;
    bar.style.top = `${Math.round(top)}px`;
    bar.style.left = `${Math.round(Math.max(4, Math.min(r.right - w, cwin.innerWidth - w - 4)))}px`;
  };
  const signal = signalOf(win);
  watchReactors(doc, browser, signal);
  // After a popover closes without a chosen emoji: the bar stays while the mouse is on it or on the message.
  state.onPopoverClosed = () => {
    if (!bar.hidden && !bar.matches(":hover") && !state.bubble?.matches(":hover")) {
      hideSoon();
    }
  };
  doc.addEventListener(
    "mousemove",
    event => {
      const p = { x: event.clientX, y: event.clientY };
      if (!state.ref || Math.abs(p.x - state.ref.x) + Math.abs(p.y - state.ref.y) > TRAIL_PX) {
        state.ref = state.last || p;
      }
      state.last = p;
    },
    { passive: true, signal },
  );
  // True when the mouse at the point of this event goes toward the bar.
  const aimsAtBar = event =>
    !!state.ref && headsFor(state.ref, { x: event.clientX, y: event.clientY }, bar.getBoundingClientRect());
  doc.addEventListener(
    "mouseover",
    event => {
      const t = event.target;
      state.over = bar.contains(t) ? bar : t?.closest?.(".bubble") || null; // for the switch delay
      if (state.popover) {
        stay(); // the bar stays with its message while a popover is open
        return;
      }
      if (bar.contains(t)) {
        stay();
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
      } else if (b && state.bubble && !bar.hidden && aimsAtBar(event)) {
        // Another message on the way to the bar: move only when the mouse stays there. When the mouse moves on,
        // the bar hides.
        cwin.clearTimeout(state.switchTimer);
        hideSoon();
        state.switchTimer = cwin.setTimeout(() => {
          if (state.over === b && b.isConnected) {
            show(b);
          }
        }, SWITCH_MS);
      } else if (b) {
        show(b);
      } else if (!bar.hidden) {
        cwin.clearTimeout(state.switchTimer);
        hideSoon();
      }
    },
    { signal },
  );
  doc.documentElement.addEventListener(
    "mouseleave",
    () => {
      state.muteId = 0;
      if (!state.popover) {
        hideSoon();
      }
    },
    { signal },
  );
  cwin.addEventListener(
    "scroll",
    () => {
      if (!state.popover) {
        hide(); // with a popover open, the popover decides (see openPopover)
      }
    },
    { passive: true, signal },
  );
}

/**
 * The buttons of the hover bar: quick reactions, More reactions, Reply, Open thread (thread: yes or no), More
 * options. button(): the button maker of the bar. The message and its thread title are read at the click.
 */
function barButtons({ doc, browser, state, button, hide }, quick, thread) {
  const conv = talkConvOf(browser._conv);
  const emoji = new Map();
  const all = quick.map(e => {
    const b = button(
      e,
      `React ${e}`,
      (cv, mid) => {
        const mine = state.mine.has(e);
        muteBar(state, mid);
        cv.talkAccount.react(cv, mid, e, mine);
      },
      "emoji",
    );
    setEmojiFace(b, conv?.talkAccount, e);
    emoji.set(e, b);
    return b;
  });
  all.push(
    button(
      outlineIcon(doc, "react"),
      "More reactions",
      (cv, mid, event) => {
        if (state.popover?.pop.className === "react") {
          closePopover(state); // a second click closes it
          return;
        }
        // The hover bar stays: only a chosen emoji closes it.
        openReactPopover(state, doc, cv, mid, event.currentTarget.getBoundingClientRect());
        diag("more-reactions", { open: !!state.popover?.pop.isConnected, w: state.popover?.pop.offsetWidth || 0 });
      },
      "more-reactions",
    ),
    button(
      outlineIcon(doc, "reply"),
      "Reply",
      (cv, mid) => {
        hide();
        if (cv.setReply(mid)) {
          browser.closest("chat-conversation")?.inputBox?.focus();
        }
      },
      "reply",
    ),
  );
  if (thread) {
    all.push(
      button(
        outlineIcon(doc, "thread"),
        "Open thread",
        (cv, mid) => {
          hide();
          const title = cv.cache.get(mid)?.threadTitle;
          if (title) {
            cv.talkAccount.openThread(cv, mid, title);
          }
        },
        "thread",
      ),
    );
  }
  all.push(
    button(
      outlineIcon(doc, "more"),
      "More options",
      (cv, mid, event) => {
        if (state.popover?.pop.className === "menu") {
          closePopover(state);
          return;
        }
        openMenuPopover(state, doc, cv, mid, event.currentTarget.getBoundingClientRect());
        diag("more-options", {
          open: !!state.popover?.pop.isConnected,
          items: state.popover?.pop.childElementCount || 0,
        });
      },
      "more",
    ),
  );
  return { all, emoji };
}

/** After a reaction: hide the hover bar until the mouse leaves the message (or the view). */
function muteBar(state, id) {
  if (!state) {
    return;
  }
  state.bar.ownerDocument.defaultView?.clearTimeout(state.timer);
  state.bar.ownerDocument.defaultView?.clearTimeout(state.switchTimer);
  state.timer = null;
  state.muteId = id;
  if (!state.bar.hidden) {
    state.hiddenAt = Date.now();
  }
  state.bar.hidden = true;
  state.bubble = null;
  state.id = 0;
}

const SVG = "http://www.w3.org/2000/svg";

// Outline icons of the hover bar, in the style of ui/icons/*.svg (20 x 20, line 1.4, round ends). Paths with fill
// are dots. The CSP of the message view allows no inline markup and no data URLs: the SVG is made with DOM calls.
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
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("aria-hidden", "true");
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

// --- popovers in the message view (More reactions, More options) ---
// HTML inside the conversation document, next to the hover bar. XUL popups opened from a click in the
// message view did not show (positions in screen coordinates, popup roll-up). Esc, a click outside or
// scrolling closes a popover. Every action uses the message id of the hover bar and this view's conversation.

function closePopover(state) {
  const p = state.popover;
  state.popover = null;
  if (p) {
    p.ac.abort();
    p.pop.remove();
    state.onPopoverClosed?.();
  }
}

function openPopover(state, doc, anchorRect, cls, build) {
  closePopover(state);
  const cwin = doc.defaultView;
  const pop = doc.createElement("div");
  pop.id = "nctalk-popover";
  pop.className = cls;
  const ac = new cwin.AbortController();
  state.popover = { pop, ac };
  const close = () => closePopover(state);
  build(pop, close);
  // Keys typed here stay here: Thunderbird sends keys from the message view to the input box.
  for (const type of ["keypress", "keydown", "keyup"]) {
    pop.addEventListener(type, event => {
      if (event.key === "Escape" && type === "keydown") {
        event.preventDefault();
        close();
      }
      event.stopPropagation();
    });
  }
  doc.body.append(pop);
  const w = pop.offsetWidth;
  const hgt = pop.offsetHeight;
  let top = anchorRect.bottom + 4;
  if (top + hgt > cwin.innerHeight - 4) {
    top = Math.max(4, anchorRect.top - hgt - 4);
  }
  const left = Math.max(4, Math.min(anchorRect.right - w, cwin.innerWidth - w - 4));
  pop.style.top = `${Math.round(top)}px`;
  pop.style.left = `${Math.round(left)}px`;
  doc.addEventListener(
    "mousedown",
    event => {
      if (!pop.contains(event.target) && !state.bar?.contains(event.target)) {
        close();
      }
    },
    { capture: true, signal: ac.signal },
  );
  doc.addEventListener(
    "keydown",
    event => {
      if (event.key === "Escape") {
        close();
      }
    },
    { signal: ac.signal },
  );
  // Only a real scroll closes it: Thunderbird moves the view by a few pixels by itself (to keep it at the bottom).
  const y0 = cwin.scrollY;
  cwin.addEventListener(
    "scroll",
    () => {
      if (Math.abs(cwin.scrollY - y0) > 30) {
        close();
      }
    },
    { passive: true, signal: ac.signal },
  );
  return pop;
}

/**
 * More reactions: the same emoji list as the emoji picker of the input card (talkUiEmojiList: all emoji in one list
 * that scrolls, the category bar, search). A click reacts, or removes your reaction.
 */
export function openReactPopover(state, doc, conv, id, anchorRect) {
  const mine = new Set(conv.reactionData?.get(String(id))?.self || []);
  return openPopover(state, doc, anchorRect, "react", (pop, close) => {
    const search = h(doc, "input", { class: "nctalk-pop-search", type: "search", placeholder: "Search emoji" });
    const tabs = h(doc, "div", { class: "nctalk-emoji-tabs" });
    const grid = h(doc, "div", { class: "nctalk-emoji-grid nctalk-pop-grid" });
    const acc = conv.talkAccount;
    const list = emojiList({
      doc,
      grid,
      tabs,
      acc: () => acc,
      mine,
      pick: emoji => {
        close();
        muteBar(state, id);
        addRecent(emoji);
        acc.react(conv, id, emoji, mine.has(emoji));
      },
      clearSearch: () => (search.value = ""),
    });
    let timer = 0;
    search.addEventListener("input", () => {
      doc.defaultView.clearTimeout(timer);
      timer = doc.defaultView.setTimeout(() => {
        list.search(search.value.trim()).catch(e => log.error("emoji search", e));
      }, 120);
    });
    search.addEventListener("keydown", event => {
      if (event.key === "Enter") {
        event.preventDefault();
        grid.querySelector("[data-emoji], .nctalk-custom")?.click();
      }
    });
    pop.append(h(doc, "div", { class: "nctalk-pop-search-box" }, [search]), tabs, grid);
    list
      .buildTabs()
      .then(() => list.showList())
      .catch(e => log.error("emoji list", e));
    doc.defaultView.setTimeout(() => search.focus({ preventScroll: true }), 0);
  });
}

/** More options: Edit, Delete, Open thread, Load older, Copy text (what the message allows). */
export function openMenuPopover(state, doc, conv, id, anchorRect) {
  const actions = conv.actionsFor({ _talkId: id, system: false }).filter(a => a.kind !== "react" && a.kind !== "reply");
  if (!actions.length) {
    return null;
  }
  return openPopover(state, doc, anchorRect, "menu", (pop, close) => {
    pop.setAttribute("role", "menu");
    for (const a of actions) {
      const item = cell(
        doc,
        "nctalk-pop-item",
        "",
        () => {
          close();
          a.run();
        },
        [a.label],
      );
      item.setAttribute("role", "menuitem");
      pop.append(item);
    }
    doc.defaultView.setTimeout(() => pop.firstElementChild?.focus({ preventScroll: true }), 0);
  });
}

/** The avatar of the person at the start of a message group (not for your own messages). */
function decorateAvatar({ c, id, roots }) {
  const entry = c.cache.get(Number(id));
  if (!entry || entry.props?._own) {
    return;
  }
  for (const root of roots) {
    const av = root.matches(".msg") ? root.querySelector(":scope > .av") : null;
    if (av) {
      fillAvatar(av, c.talkAccount, entry.actorType, entry.who, entry.props?._alias || entry.who);
    }
  }
}

// --- day separators (Teams style): a centred date line before the first message of each day ---

const daySepPending = new WeakSet(); // content documents with a separator pass queued

/** The label of a day: "Today", "Yesterday", the weekday in the last week, else the date. */
export function dayLabel(date, now = new Date()) {
  const start = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / 86400000);
  if (days === 0 || days === 1) {
    const s = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-days, "day");
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  const opts = days > 1 && days < 7 ? { weekday: "long" } : { weekday: "long", day: "numeric", month: "long" };
  if (date.getFullYear() !== now.getFullYear()) {
    opts.year = "numeric";
  }
  return new Intl.DateTimeFormat(undefined, opts).format(date);
}

/** Make the separators match the messages in the document: one before the first message of each day. */
export function updateDaySeparators(doc, c, now = new Date()) {
  const keep = new Set();
  let prev = "";
  for (const root of doc.querySelectorAll(".msg[data-remote-id], .bubble[data-remote-id], .status[data-remote-id]")) {
    const time = c.cache.get(Number(root.dataset.remoteId))?.props?.time;
    if (!time) {
      continue;
    }
    const date = new Date(time * 1000);
    const key = date.toDateString();
    if (key === prev) {
      continue;
    }
    prev = key;
    let sep = root.previousElementSibling;
    if (!sep?.classList.contains("nctalk-day")) {
      sep = doc.createElement("div");
      sep.className = "nctalk-day";
      sep.setAttribute("role", "separator");
      sep.append(doc.createElement("span"));
      root.before(sep);
    }
    const label = dayLabel(date, now);
    if (sep.firstChild.textContent !== label) {
      sep.firstChild.textContent = label;
    }
    keep.add(sep);
  }
  for (const sep of doc.querySelectorAll(".nctalk-day")) {
    if (!keep.has(sep)) {
      sep.remove();
    }
  }
}

/** One separator pass per frame: a history load adds many messages at a time. */
function queueDaySeparators({ doc, c }) {
  if (daySepPending.has(doc)) {
    return;
  }
  daySepPending.add(doc);
  doc.defaultView.requestAnimationFrame(() => {
    daySepPending.delete(doc);
    try {
      updateDaySeparators(doc, c);
    } catch (e) {
      log.error("day separators", e);
    }
  });
}

/**
 * Thunderbird's chat tooltip shows the time of the message under the mouse. Talk messages show the time
 * in the message head and the day in the separators, so the tooltip is not shown for them. Tooltips of
 * names and of the add-on's own controls (they have their own title) stay.
 */
export function muteTimeTooltip(win) {
  const tip = win.document.getElementById("imTooltip");
  if (!tip) {
    return;
  }
  const onShowing = e => {
    if (e.target !== tip || e.defaultPrevented || tip.querySelector(".htmlTooltip")?.hidden !== false) {
      return;
    }
    const node = tip.triggerNode;
    const titled = node?.closest?.("[title]");
    if (!titled?.hasAttribute("data-remote-id")) {
      return; // a title of its own, not the message time
    }
    const browser = node.ownerDocument?.defaultView?.browsingContext?.embedderElement;
    if (talkConvOf(browser?._conv)) {
      titled.removeAttribute("title");
      e.preventDefault();
    }
  };
  tip.addEventListener("popupshowing", onShowing, { signal: signalOf(win) });
}

/**
 * Thunderbird's chat tooltip (imTooltip, on each conversation view) shows only messages, names and contacts: it
 * cancels the tooltip of other elements. The add-on's controls in a Talk view (input card, reply banner, call bar)
 * have a title: the tooltip shows it.
 */
export function showControlTitles(win) {
  const doc = win.document;
  const tip = doc.getElementById("imTooltip");
  if (!tip) {
    return;
  }
  const onShowing = e => {
    const node = tip.triggerNode;
    const titled = (node?.nodeType === node?.TEXT_NODE ? node.parentElement : node)?.closest?.("[title]");
    const text = titled?.getAttribute("title");
    if (
      e.target !== tip ||
      !text ||
      titled.ownerDocument !== doc ||
      !titled.closest("chat-conversation[nctalk-view]")
    ) {
      return;
    }
    e.stopPropagation(); // the chat tooltip's own handler must not cancel it
    tip.removeAttribute("label");
    tip.querySelector(".largeTooltip").hidden = true;
    const html = tip.querySelector(".htmlTooltip");
    html.textContent = text;
    html.hidden = false;
  };
  doc.addEventListener("popupshowing", onShowing, { capture: true, signal: signalOf(win) });
}

// --- delivery ticks on your own messages (as in Talk): sending, sent, read by everyone, not sent ---

const TICKS = {
  sending: ["◌", "Sending…"],
  sent: ["✓", "Sent"],
  read: ["✓✓", "Read"],
  failed: ["!", "Not sent. Right-click the line below the message to retry."],
};

/** The tick state of one message of conversation c: null for messages of other people and system lines. */
export function tickState(c, id) {
  if (id.startsWith("p")) {
    return c.pending?.get(id)?.state || null;
  }
  const entry = c.cache.get(Number(id));
  if (!entry?.props?._own || entry.props._deleted) {
    return null;
  }
  return Number(id) <= (c.readByAll || 0) ? "read" : "sent";
}

function decorateTick({ doc, c, id, roots }) {
  const state = tickState(c, id);
  for (const root of roots) {
    const b = root.matches(".bubble") ? root : root.querySelector(".bubble:not(.next)");
    if (!b) {
      continue;
    }
    let tick = b.querySelector(":scope > .nctalk-tick");
    if (!state) {
      tick?.remove();
      continue;
    }
    if (!tick) {
      tick = doc.createElement("span");
      tick.className = "nctalk-tick";
      b.append(tick);
    }
    tick.dataset.state = state;
    tick.textContent = TICKS[state][0];
    tick.title = TICKS[state][1];
  }
}

/** Redraw the ticks of every view that shows the conversation with this key. */
function refreshTicks(key) {
  for (const win of windows.keys()) {
    for (const browser of win.document.querySelectorAll("browser")) {
      const c = browser._conv ? talkConvOf(browser._conv) : null;
      const doc = c?.key === key ? browser.contentDocument : null;
      if (!doc) {
        continue;
      }
      const ids = new Set([...doc.querySelectorAll(".outgoing[data-remote-id]")].map(e => e.dataset.remoteId));
      for (const id of ids) {
        decorateTick({ doc, c, id, roots: doc.querySelectorAll(`[data-remote-id="${id}"]`) });
      }
    }
  }
}

const tickObserver = {
  observe(subject, topic, key) {
    try {
      refreshTicks(key);
    } catch (e) {
      log.error("ticks", e);
    }
  },
};
let tickObserving = false;

export function installTickObserver() {
  if (!tickObserving) {
    Services.obs.addObserver(tickObserver, "nctalk-ticks");
    tickObserving = true;
  }
}

export function removeTickObserver() {
  if (tickObserving) {
    Services.obs.removeObserver(tickObserver, "nctalk-ticks");
    tickObserving = false;
  }
}

/** After Thunderbird shows or replaces a message: the add-on's additions, from one shared context. */
function decorate(browser, remoteId) {
  const id = String(remoteId ?? "");
  const doc = browser?.contentDocument;
  // Talk ids are integers. "p" + referenceId: your message on its way (its picture and the tick apply).
  const pending = /^p[0-9a-f]{64}$/.test(id);
  const c = doc && (pending || /^\d+$/.test(id)) ? talkConvOf(browser._conv) : null;
  if (!c) {
    return;
  }
  if (pending) {
    const ctx = { browser, doc, c, id, roots: doc.querySelectorAll(`[data-remote-id="${id}"]`) };
    injectMedia(ctx);
    decorateTick(ctx);
    return;
  }
  const ctx = { browser, doc, c, id, roots: doc.querySelectorAll(`[data-remote-id="${id}"]`) };
  for (const fn of [
    injectMedia,
    decorateCustomEmoji,
    decorateReactions,
    decorateQuote,
    decorateAvatar,
    decorateTick,
    ensureHoverBar,
    queueDaySeparators,
  ]) {
    try {
      fn(ctx);
    } catch (e) {
      log.error("message decoration", e);
    }
  }
}

// --- replacing a message (reaction, edit, thread count) must keep the messages that follow it ---

/**
 * In the Talk style, the next messages of the same person go inside the first message's block (.msg > .body,
 * at #insert). Thunderbird replaces the whole block when the first message changes, and the next messages would
 * go with it. Take them out before the replace and put them back after it.
 *
 * @returns {{rid: string, nodes: Element[]}|null}
 */
function detachFollowers(browser, msg) {
  const doc = browser?.contentDocument;
  const rid = String(msg?.remoteId ?? "");
  if (!doc || !rid || !talkConvOf(browser._conv)) {
    return null;
  }
  const head = [...doc.querySelectorAll(".msg[data-remote-id]")].find(e => e.dataset.remoteId === rid);
  const body = head?.querySelector(":scope > .body");
  const first = body?.querySelector(":scope > .bubble:not(.next)");
  if (!first) {
    return null;
  }
  const nodes = [];
  for (let n = first.nextElementSibling; n; n = n.nextElementSibling) {
    nodes.push(n);
  }
  for (const n of nodes) {
    n.remove();
  }
  return nodes.length ? { rid, nodes } : null;
}

function reattachFollowers(browser, kept) {
  if (!kept) {
    return;
  }
  const doc = browser.contentDocument;
  const head = [...doc.querySelectorAll(".msg[data-remote-id]")].find(e => e.dataset.remoteId === kept.rid);
  const body = head?.querySelector(":scope > .body");
  if (!body) {
    // The block is gone (should not happen): keep the messages in the view, after the place of the old one.
    doc.getElementById("Chat")?.append(...kept.nodes);
    return;
  }
  body.querySelector(":scope > #insert")?.remove(); // the kept #insert (if any) is the right one
  body.append(...kept.nodes);
}

/**
 * Thunderbird removes a message with all elements that carry its remote id. For the first message of a block, that
 * is the whole block: the next messages and the insert point go with it, and Thunderbird then puts the next message
 * of the same person into the view without a block (on the left, without name). This happens when the server's copy
 * of a message replaces the local copy (talkAccount.dropPending) while you send fast. Here only the first bubble
 * goes, and the next message becomes the first message of the block.
 *
 * @returns {boolean} true if the message is removed here
 */
function removeBlockHead(browser, remoteId) {
  const doc = browser?.contentDocument;
  const rid = String(remoteId ?? "");
  if (!doc || !rid || !browser.browsingContext?.isActive || !talkConvOf(browser._conv)) {
    return false;
  }
  const head = [...doc.querySelectorAll(".msg[data-remote-id]")].find(e => e.dataset.remoteId === rid);
  const body = head?.querySelector(":scope > .body");
  const first = body?.querySelector(":scope > .bubble:not(.next)");
  const next = first && body.querySelector(":scope > .bubble.next[data-remote-id]");
  if (!next) {
    return false;
  }
  while (first.nextElementSibling !== next) {
    first.nextElementSibling.remove(); // the parts of the removed message (media, reactions)
  }
  first.remove();
  next.classList.remove("next");
  head.dataset.remoteId = next.dataset.remoteId;
  head._originalMsg = next._originalMsg;
  delete next.dataset.remoteId;
  delete next.dataset.isNext;
  const time = head.querySelector(":scope > .body > .head > .time");
  const when = new Date((next._originalMsg?.time || 0) * 1000);
  if (time && next._originalMsg?.time) {
    time.textContent = `${String(when.getHours()).padStart(2, "0")}:${String(when.getMinutes()).padStart(2, "0")}`;
  }
  return true;
}

// --- showing a view's waiting messages ---

const FILL_CHUNK_MS = 40; // ms per step when a view shows waiting messages (below 50 ms: no long task)
const FILL_WAIT_MS = 100; // ms: waiting messages that had no idle time by then are shown from a timer

/**
 * Thunderbird shows the waiting messages of a view only in idle time (requestIdleCallback without a timeout). While
 * the window is busy (mail sync, indexing, the start of the add-on) no idle time comes, sometimes for many seconds:
 * the messages then appeared only when you left the chat and came back (that shows them at once). Talk views: when
 * no idle time came within FILL_WAIT_MS, the next step runs from a timer.
 */
function fillSoon(browser) {
  if (browser._nctalkFillTimer || !browser._messageDisplayPending) {
    return;
  }
  browser._nctalkFillTimer = browser.ownerDocument.defaultView.setTimeout(() => {
    browser._nctalkFillTimer = 0;
    if (browser._messageDisplayPending && browser.browsingContext?.isActive) {
      browser._nctalkFillByTimer = true;
      browser.displayPendingMessages({ timeRemaining: () => 0 }); // at least FILL_CHUNK_MS (see the patch below)
    }
  }, FILL_WAIT_MS);
}

/** Debug log: slow shows of waiting messages (counts and times only), see talkDiag.noteFill. */
function fillStep(browser, before) {
  const now = Date.now();
  if (before) {
    browser._nctalkFill ||= {
      t0: now,
      waitMs: now - (browser._nctalkQueuedAt || now),
      n: browser.getPendingMessagesCount?.() || 0,
      timerSteps: 0,
    };
    if (browser._nctalkFillByTimer) {
      browser._nctalkFill.timerSteps++;
      browser._nctalkFillByTimer = false;
    }
    return;
  }
  if (browser._messageDisplayPending) {
    fillSoon(browser);
    return;
  }
  const fill = browser._nctalkFill;
  browser._nctalkFill = null;
  if (fill) {
    noteFill({ messages: fill.n, waitMs: fill.waitMs, ms: now - fill.t0, timerSteps: fill.timerSteps });
  }
}

export function patchConvBrowser(win, st) {
  win.customElements
    .whenDefined("conversation-browser")
    .then(() => {
      const proto = win.customElements.get("conversation-browser")?.prototype;
      if (!proto || proto._nctalkOrig) {
        return;
      }
      // appendMessage only queues a message. displayMessage adds it to the document, so the image goes in after it.
      const orig = {
        init: proto.init,
        displayMessage: proto.displayMessage,
        replaceMessage: proto.replaceMessage,
        removeMessage: proto.removeMessage,
        displayPendingMessages: proto.displayPendingMessages,
        startDisplayingPendingMessages: proto.startDisplayingPendingMessages,
      };
      proto._nctalkOrig = orig;
      proto.init = function (conversation, ...rest) {
        const r = orig.init.call(this, conversation, ...rest);
        if (talkConvOf(conversation)) {
          try {
            this._theme = getTalkTheme(); // Talk conversations use the add-on's message style
          } catch (e) {
            log.error("message style", e);
          }
        }
        return r;
      };
      // The style of a view is read from "theme" each time Thunderbird (re)builds the view or shows a message.
      // Answer it for Talk views here too, so that no rebuild of the view can fall back to Thunderbird's style.
      const themeDesc = Object.getOwnPropertyDescriptor(proto, "theme");
      if (themeDesc?.get) {
        proto._nctalkThemeDesc = themeDesc;
        Object.defineProperty(proto, "theme", {
          configurable: true,
          enumerable: themeDesc.enumerable,
          get() {
            try {
              if (talkConvOf(this._conv)) {
                return (this._theme = getTalkTheme());
              }
            } catch (e) {
              log.error("message style", e);
            }
            return themeDesc.get.call(this);
          },
        });
      }
      proto.displayMessage = function (msg, ...rest) {
        const r = orig.displayMessage.call(this, msg, ...rest);
        decorate(this, msg?.remoteId);
        return r;
      };
      if (orig.displayPendingMessages) {
        proto.displayPendingMessages = function (timing, ...rest) {
          // Thunderbird shows waiting messages in the idle time of each frame: on screen only about 6 ms, then a
          // layout and paint. A long history then takes hundreds of frames. Talk views get at least FILL_CHUNK_MS
          // per step: fewer, larger steps, and the window still paints between them.
          const talk = Boolean(talkConvOf(this._conv));
          if (timing && talk) {
            const end = ChromeUtils.now() + Math.max(timing.timeRemaining(), FILL_CHUNK_MS);
            timing = { timeRemaining: () => end - ChromeUtils.now() };
          }
          if (talk && this._messageDisplayPending) {
            fillStep(this, true);
          }
          const r = orig.displayPendingMessages.call(this, timing, ...rest);
          if (talk) {
            try {
              fillStep(this, false); // still waiting messages: the next step comes from idle time or a timer
            } catch (e) {
              log.error("view fill", e);
            }
          }
          return r;
        };
      }
      if (orig.startDisplayingPendingMessages) {
        proto.startDisplayingPendingMessages = function (...args) {
          const talk = Boolean(talkConvOf(this._conv));
          if (talk && !this._messageDisplayPending) {
            this._nctalkQueuedAt = Date.now();
          }
          const r = orig.startDisplayingPendingMessages.apply(this, args);
          if (talk) {
            fillSoon(this); // no idle time within FILL_WAIT_MS: a timer shows them
          }
          return r;
        };
      }
      proto.replaceMessage = function (msg, ...rest) {
        let kept = null;
        try {
          kept = detachFollowers(this, msg);
        } catch (e) {
          log.error("keep next messages", e);
        }
        let r;
        try {
          r = orig.replaceMessage.call(this, msg, ...rest);
        } finally {
          try {
            reattachFollowers(this, kept);
          } catch (e) {
            log.error("keep next messages", e);
          }
        }
        decorate(this, msg?.remoteId);
        return r;
      };
      proto.removeMessage = function (remoteId, ...rest) {
        try {
          if (removeBlockHead(this, remoteId)) {
            if (this._lastMessage?.remoteId === remoteId) {
              this._lastMessage = null; // as Thunderbird does
            }
            return undefined;
          }
        } catch (e) {
          log.error("remove message", e);
        }
        return orig.removeMessage.call(this, remoteId, ...rest);
      };
      st.browserProto = proto;
    })
    .catch(e => log.error("conversation browser", e));
}

/** Add (or show or hide) the emoji button in one conversation view. */
// --- input card (Teams style) ---
