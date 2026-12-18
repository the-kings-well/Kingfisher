/*
 * Your Nextcloud status at the top of the Chat tab, in place of Thunderbird's own status (green dot and the
 * "Available" text field, which Nextcloud does not know). A click opens a menu with Nextcloud's statuses and
 * messages, as on the Nextcloud web page. Also: Do not disturb mutes Thunderbird's chat pop-ups and sounds for Talk.
 * Part of the window integration, see talkUi.sys.mjs. The requests are in talkStatus.sys.mjs.
 */
import { IMServices } from "resource:///modules/IMServices.sys.mjs";
import {
  CLEAR_AFTER,
  MESSAGE_MAX,
  OWN_STATUS_TOPIC,
  STATUS_LABELS,
  STATUS_TYPES,
  clearAtLabel,
} from "./talkStatus.sys.mjs";
import { PRPL, h, setAttr, signalOf } from "./talkUiCommon.sys.mjs";

/** Status names in the menu, with a coloured symbol (Nextcloud's colours). */
const MENU_ITEMS = {
  online: ["🟢", "Online"],
  away: ["🟡", "Away"],
  busy: ["🔴", "Busy"],
  dnd: ["⛔", "Do not disturb (mute notifications)"],
  invisible: ["⚪", "Invisible (appear offline)"],
};

/** Emoji for a custom message, for a quick choice. Any other emoji can be typed into the field. */
const QUICK_EMOJI = ["📅", "🚌", "⏳", "🏡", "🤒", "🌴", "🍽️", "☕", "🎧", "✈️", "🤝", "💬"];

/** Connected Talk accounts with Nextcloud's user status app. */
function statusAccounts() {
  const out = [];
  for (const a of IMServices.accounts.getAccounts()) {
    try {
      if (a.protocol?.id !== PRPL || !a.connected) {
        continue;
      }
      const p = a.prplAccount;
      const acc = p?.wrappedJSObject || p;
      if (acc?._statusOn?.()) {
        out.push(acc);
      }
    } catch (e) {
      // an account that is just going away
    }
  }
  return out;
}

function untilText(clearAt) {
  if (!clearAt) {
    return "";
  }
  const d = new Date(clearAt * 1000);
  const today = new Date().toDateString() === d.toDateString();
  const fmt = new Intl.DateTimeFormat(
    undefined,
    today ? { timeStyle: "short" } : { weekday: "short", timeStyle: "short" },
  );
  return `until ${fmt.format(d)}`;
}

/** The text of the button: the message (with its emoji), else the status name. */
export function statusText(st) {
  if (!st) {
    return { label: "…", title: "" };
  }
  const name = STATUS_LABELS[st.status] || st.status;
  const msg = [st.icon, st.message].filter(Boolean).join(" ");
  const until = untilText(st.clearAt);
  return {
    label: msg ? `${msg}${until ? ` · ${until}` : ""}` : name,
    title: [name, msg, until].filter(Boolean).join(" · "),
  };
}

// --- the bar at the top of the Chat tab ---

/** Draw the status buttons (one per Talk account) and hide Thunderbird's own status, or restore it. */
export function updateStatusBar(win) {
  const doc = win.document;
  const anchor = doc.getElementById("statusTypeIcon");
  if (!anchor) {
    return;
  }
  const accounts = statusAccounts();
  let bar = doc.getElementById("nctalk-status-bar");
  setAttr(doc.documentElement, "nctalk-status", accounts.length > 0);
  if (!accounts.length) {
    bar?.remove();
    return;
  }
  if (!bar) {
    bar = doc.createXULElement("hbox"); // XUL: only XUL elements show the tooltip of an HTML title in them
    bar.id = "nctalk-status-bar";
    bar.setAttribute("tooltip", "aHTMLTooltip");
    anchor.before(bar);
  }
  const buttons = accounts.map(acc => {
    const id = acc.imAccount?.id || "";
    let b = [...bar.children].find(x => x.dataset.account === id);
    if (!b) {
      b = h(doc, "button", { class: "nctalk-status-btn", type: "button" }, [
        h(doc, "span", { class: "nctalk-presence nctalk-status-dot" }),
        h(doc, "span", { class: "nctalk-status-label" }),
      ]);
      b.dataset.account = id;
      b.addEventListener("click", () => openStatusMenu(win, acc, b));
    }
    const st = acc._ownStatus;
    const { label, title } = statusText(st);
    const prefix = accounts.length > 1 ? `${acc.name}: ` : "";
    b.querySelector(".nctalk-status-label").textContent = prefix + label;
    b.title = prefix + (title || "Your Nextcloud status") + "\nClick to change";
    b.querySelector(".nctalk-status-dot").dataset.status = st?.status || "offline";
    return b;
  });
  bar.replaceChildren(...buttons);
}

/** Show an error on the button for a few seconds (the request failed). */
function flashError(win, button, e) {
  console.error("nctalk: status", e);
  const label = button.querySelector(".nctalk-status-label");
  const old = label.textContent;
  button.setAttribute("nctalk-error", "true");
  label.textContent = e?.kind === "client" && e?.message ? e.message : "Could not change the status";
  win.setTimeout(() => {
    button.removeAttribute("nctalk-error");
    if (label.textContent !== old) {
      updateStatusBar(win);
    }
  }, 4000);
}

function menuitem(doc, label, onCommand, attrs = {}) {
  const mi = doc.createXULElement("menuitem");
  mi.setAttribute("label", label);
  for (const [k, v] of Object.entries(attrs)) {
    mi.setAttribute(k, v);
  }
  if (onCommand) {
    mi.addEventListener("command", onCommand);
  }
  return mi;
}

/** The menu of one account: statuses, Back to …, predefined messages, custom message, clear. */
function openStatusMenu(win, acc, button) {
  const doc = win.document;
  let menu = doc.getElementById("nctalk-status-menu");
  if (!menu) {
    menu = doc.createXULElement("menupopup");
    menu.id = "nctalk-status-menu";
    (doc.getElementById("mainPopupSet") || doc.documentElement).append(menu);
  }
  const run = action => () => {
    action().then(
      () => updateStatusBar(win),
      e => flashError(win, button, e),
    );
  };
  const st = acc._ownStatus || {};
  const items = [];
  for (const type of STATUS_TYPES) {
    if (type === "busy" && !acc._userStatusCaps?.supports_busy) {
      continue;
    }
    const [sym, text] = MENU_ITEMS[type];
    const mi = menuitem(
      doc,
      `${sym}  ${text}`,
      run(() => acc._setStatusType(type)),
      { type: "radio", name: "nctalk-status" },
    );
    mi.toggleAttribute("checked", st.status === type);
    mi.setAttribute("nctalk-type", type);
    items.push(mi);
  }
  items.push(doc.createXULElement("menuseparator"));
  if (st.backup) {
    const b = st.backup;
    const what = [b.icon, b.message].filter(Boolean).join(" ") || STATUS_LABELS[b.status] || b.status;
    items.push(
      menuitem(
        doc,
        `↩  Back to: ${what}`,
        run(() => acc._revertStatus()),
        { "nctalk-item": "revert" },
      ),
    );
  }
  for (const p of acc._predefined || []) {
    const mi = menuitem(
      doc,
      `${p.icon}  ${p.message}`,
      run(() => acc._setPredefinedMessage(p.id)),
      { "nctalk-item": `pre:${p.id}` },
    );
    const when = clearAtLabel(p.clearAt);
    if (when) {
      mi.setAttribute("acceltext", when);
    }
    items.push(mi);
  }
  if (!acc._predefined) {
    acc._fetchPredefined(); // for the next time
  }
  items.push(doc.createXULElement("menuseparator"));
  items.push(
    menuitem(doc, "✏️  Set a custom message…", () => openCustomPanel(win, acc, button), { "nctalk-item": "custom" }),
  );
  const clear = menuitem(
    doc,
    "Clear status message",
    run(() => acc._clearMessage()),
    { "nctalk-item": "clear" },
  );
  if (!st.message && !st.icon) {
    clear.setAttribute("disabled", "true");
  }
  items.push(clear);
  menu.replaceChildren(...items);
  menu.openPopup(button, "after_start", 0, 2, false, false);
  return menu;
}

/** A message of your own: emoji, text (at most 80 characters) and when it clears. */
function openCustomPanel(win, acc, button) {
  const doc = win.document;
  doc.getElementById("nctalk-status-panel")?.remove();
  const panel = doc.createXULElement("panel");
  panel.id = "nctalk-status-panel";
  panel.setAttribute("type", "arrow");
  panel.setAttribute("tooltip", "aHTMLTooltip"); // the titles of the HTML items in the panel
  const st = acc._ownStatus || {};
  const icon = h(doc, "input", {
    class: "nctalk-sp-icon",
    type: "text",
    maxlength: "16",
    placeholder: "😀",
    "aria-label": "Emoji",
  });
  icon.value = st.icon || "";
  const text = h(doc, "input", {
    class: "nctalk-sp-text",
    type: "text",
    maxlength: String(MESSAGE_MAX),
    placeholder: "What is your status?",
    "aria-label": "Status message",
  });
  text.value = st.message || "";
  const count = h(doc, "span", { class: "nctalk-sp-count" });
  const quick = h(
    doc,
    "div",
    { class: "nctalk-sp-quick" },
    QUICK_EMOJI.map(e =>
      h(
        doc,
        "button",
        {
          type: "button",
          class: "nctalk-sp-emoji",
          title: e,
          onclick: () => {
            icon.value = e;
            text.focus();
          },
        },
        [e],
      ),
    ),
  );
  const clearList = doc.createXULElement("menulist");
  clearList.classList.add("nctalk-sp-clear");
  const pop = doc.createXULElement("menupopup");
  for (const [key, label] of CLEAR_AFTER) {
    pop.append(menuitem(doc, label, null, { value: key }));
  }
  clearList.append(pop);
  clearList.value = "none";
  const error = h(doc, "div", { class: "nctalk-sp-error", role: "alert" });
  const setBtn = h(doc, "button", { type: "button", class: "nctalk-sp-set" }, ["Set"]);
  const cancel = h(doc, "button", { type: "button", class: "nctalk-sp-cancel", onclick: () => panel.hidePopup() }, [
    "Cancel",
  ]);
  const updateCount = () => (count.textContent = `${[...text.value].length}/${MESSAGE_MAX}`);
  text.addEventListener("input", updateCount);
  updateCount();
  const submit = () => {
    error.textContent = "";
    setBtn.disabled = true;
    acc._setCustomMessage(icon.value, text.value, clearList.value || "none").then(
      () => {
        panel.hidePopup();
        updateStatusBar(win);
      },
      e => {
        setBtn.disabled = false;
        error.textContent = e?.kind === "client" && e?.message ? e.message : "Could not set the message.";
        console.error("nctalk: status message", e);
      },
    );
  };
  setBtn.addEventListener("click", submit);
  text.addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    }
  });
  panel.append(
    h(doc, "div", { class: "nctalk-sp-box" }, [
      h(doc, "div", { class: "nctalk-sp-title" }, ["Status message"]),
      h(doc, "div", { class: "nctalk-sp-row" }, [icon, text]),
      quick,
      h(doc, "div", { class: "nctalk-sp-row" }, [
        h(doc, "span", { class: "nctalk-sp-label" }, ["Clear after"]),
        clearList,
        count,
      ]),
      error,
      h(doc, "div", { class: "nctalk-sp-buttons" }, [cancel, setBtn]),
    ]),
  );
  (doc.getElementById("mainPopupSet") || doc.documentElement).append(panel);
  panel.addEventListener("popupshown", () => text.focus(), { once: true });
  panel.addEventListener("popuphidden", () => panel.remove(), { once: true });
  panel.openPopup(button, "after_start", 0, 2, false, false);
  return panel;
}

/** Per window: draw the bar now and on every change (your status, accounts connecting or going away). */
export function setupStatusBar(win, st) {
  const signal = signalOf(win);
  const redraw = () => {
    try {
      updateStatusBar(win);
    } catch (e) {
      console.error("nctalk: status bar", e);
    }
  };
  st.statusObserver = { observe: () => win.setTimeout(redraw, 0) };
  for (const topic of [OWN_STATUS_TOPIC, "account-connected", "account-disconnected"]) {
    Services.obs.addObserver(st.statusObserver, topic);
  }
  signal?.addEventListener("abort", () => {
    for (const topic of [OWN_STATUS_TOPIC, "account-connected", "account-disconnected"]) {
      try {
        Services.obs.removeObserver(st.statusObserver, topic);
      } catch (e) {
        // already removed
      }
    }
  });
  redraw();
}

/** On unload: Thunderbird's own status comes back. */
export function removeStatusBar(win) {
  const doc = win.document;
  doc.getElementById("nctalk-status-bar")?.remove();
  doc.getElementById("nctalk-status-menu")?.remove();
  doc.getElementById("nctalk-status-panel")?.remove();
  doc.documentElement.removeAttribute("nctalk-status");
}

// --- Do not disturb: no chat pop-up and no sound for Talk ---

let notifOrig = null;

/** The Talk account of a message's conversation, or null. */
function talkAccountOfMessage(msg) {
  const conv = msg?.conversation;
  for (const c of [conv, conv?.target]) {
    const r = c?.wrappedJSObject || c;
    if (r?._account?._muted) {
      return r._account;
    }
  }
  const a = conv?.account;
  if (a?.protocol?.id === PRPL) {
    const p = a.prplAccount;
    return p?.wrappedJSObject || p || null;
  }
  return null;
}

/** True: Thunderbird must not show a pop-up or play a sound for this message (Nextcloud: Do not disturb). */
export function mutedMessage(msg) {
  try {
    return !!talkAccountOfMessage(msg)?._muted?.();
  } catch (e) {
    return false;
  }
}

/** Wrap Thunderbird's chat notification (pop-up and sound), once per Thunderbird. Undo with removeDndFilter. */
export function installDndFilter() {
  if (notifOrig) {
    return;
  }
  try {
    const { Notifications } = ChromeUtils.importESModule("resource:///modules/chatNotifications.sys.mjs");
    const fn = Notifications?._showMessageNotification;
    if (typeof fn !== "function") {
      return;
    }
    notifOrig = { obj: Notifications, fn };
    Notifications._showMessageNotification = function (msg, ...rest) {
      if (mutedMessage(msg)) {
        this._heldMessage = null;
        this._msgCounter = 0;
        return undefined;
      }
      return fn.call(this, msg, ...rest);
    };
  } catch (e) {
    console.error("nctalk: chat notifications", e);
  }
}

export function removeDndFilter() {
  if (notifOrig) {
    notifOrig.obj._showMessageNotification = notifOrig.fn;
    notifOrig = null;
  }
}
