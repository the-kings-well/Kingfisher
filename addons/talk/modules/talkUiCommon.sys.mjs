/*
 * Shared helpers of the chat window integration: DOM helpers, recent emoji, avatars (initials and picture).
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { countAvatar } from "./talkDiag.sys.mjs";

export const HTML = "http://www.w3.org/1999/xhtml";

const RECENT_PREF = "extensions.nctalk.recentEmoji";

export const CAT_ICONS = ["😀", "👋", "🐶", "🍕", "✈️", "⚽", "💡", "❤️", "🏁"];

export const PRPL = "prpl-nctalk";

export const windows = new Map(); // window -> state

/**
 * The window's AbortSignal: every listener on a Thunderbird element or document uses it, so unloading the
 * add-on (onUnloadWindow aborts it) removes them all. Without it, old code would keep running after an update.
 */
export function signalOf(win) {
  return windows.get(win)?.ac?.signal;
}

const ACTIVE_NOTE_MS = 30 * 1000;

/**
 * Reading counts as use: a conversation stays long-polled (new messages and reactions at once) while you move the
 * mouse, type or scroll in it, also when no new message shows for a long time. target: the view or its messages.
 */
export function watchActivity(target, view, signal) {
  if (!target || !view) {
    return;
  }
  const note = () => {
    const c = talkConvOf(view._conv);
    const a = c?._account;
    if (a && (a._activeConv !== c || Date.now() - (a._activeAt || 0) >= ACTIVE_NOTE_MS)) {
      a._setActive(c);
    }
  };
  for (const type of ["mousemove", "keydown", "wheel", "focusin"]) {
    target.addEventListener(type, note, { signal, passive: true });
  }
}

export function talkConvOf(uiConv) {
  try {
    if (uiConv?.account?.protocol?.id !== PRPL) {
      return null;
    }
    const t = uiConv.target;
    const c = t?.wrappedJSObject || t;
    return c && c._token ? c : null;
  } catch (e) {
    return null;
  }
}

export function initials(name) {
  const words = String(name || "?")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] || "?").slice(0, 2);
  return letters.toUpperCase();
}

/** Set or remove an attribute only when it changes. */
export function setAttr(el, name, value) {
  if (value === null || value === false) {
    if (el.hasAttribute(name)) {
      el.removeAttribute(name);
    }
  } else {
    const v = value === true ? "" : String(value);
    if (el.getAttribute(name) !== v) {
      el.setAttribute(name, v);
    }
  }
}

export function recentEmoji() {
  try {
    return JSON.parse(Services.prefs.getStringPref(RECENT_PREF, "[]")).slice(0, 32);
  } catch (e) {
    return [];
  }
}

export function addRecent(emoji) {
  const list = [emoji, ...recentEmoji().filter(e => e !== emoji)].slice(0, 32);
  Services.prefs.setStringPref(RECENT_PREF, JSON.stringify(list));
}

export function h(doc, tag, props = {}, children = []) {
  const el = doc.createElementNS(HTML, tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") {
      el.className = v;
    } else if (k.startsWith("on")) {
      el.addEventListener(k.slice(2), v);
    } else {
      el.setAttribute(k, v);
    }
  }
  for (const c of children) {
    el.append(c);
  }
  return el;
}

/** Insert text at the cursor of the chat input, as if typed. Nothing is sent. */
export function insertAtCursor(input, text) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.setRangeText(text, start, end, "end");
  input.dispatchEvent(new input.ownerDocument.defaultView.Event("input", { bubbles: true }));
}

/** A grid cell that acts as a button (click, Enter, Space). Not a <button>: Thunderbird styles buttons. */
export function cell(doc, cls, title, onActivate, children) {
  const el = h(doc, "div", { class: cls, title, role: "button", tabindex: "0" }, children);
  el.addEventListener("click", onActivate);
  el.addEventListener("keydown", event => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      event.stopPropagation();
      onActivate(event);
    }
  });
  return el;
}

/** Initials for people without a picture (neutral grey, no colours). */
function setInitials(el, name) {
  if (el.dataset.label !== initials(name)) {
    el.dataset.label = initials(name);
    el.textContent = el.dataset.label;
  }
}

export function fillAvatar(el, account, actorType, actorId, name) {
  setInitials(el, name);
  const key = `${actorType}/${actorId}`;
  if (el.dataset.who === key) {
    return;
  }
  el.dataset.who = key;
  account
    ._userAvatar(actorType, actorId)
    .then(url => {
      countAvatar(true);
      if (el.dataset.who !== key) {
        return;
      }
      let img = el.querySelector("img");
      if (!img) {
        img = el.ownerDocument.createElement("img");
        img.alt = "";
        el.append(img);
      }
      img.src = url;
    })
    .catch(e => countAvatar(false, e));
}
