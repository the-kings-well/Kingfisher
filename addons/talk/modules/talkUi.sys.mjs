/*
 * Window integration for the chat tab (messenger.xhtml):
 * - The conversation list is sorted into sections: ★ Favourites, Direct messages, Groups (threads under
 *   their room), Other chats. Thunderbird's own list stays one group: only its sort comparator is replaced,
 *   and the first item of each section gets an attribute that ui/chatlist.css shows as a header.
 *   No rows are added, so keyboard navigation and unread counts work as before.
 * - A click on a section header collapses or expands that section (saved in the pref COLLAPSE_PREF).
 *   Hidden items are display:none, so keyboard navigation skips them. A collapsed section keeps its header
 *   and shows its unread count. Selecting a hidden conversation (for example from a notification) expands it.
 * - You can drag a Talk chat to a new place in its section (the section then uses its custom order), into
 *   ★ Favourites, or out of it into its own section (talkUiDrag). The menus of the list and of the participants pane
 *   add and remove favourites.
 * - The participants pane of a group shows its next meeting from your calendars (talkUiMeeting).
 * - Selecting a Talk conversation tells its account, which moves the long poll to it (fast updates).
 * - Talk conversations have no nick colours (Teams style). People are shown with avatars: next to the message
 *   bubbles, in the participants pane and in the conversation list.
 * - Talk conversation views get a Teams-style input card: format row, emoji, stickers/GIFs, attachments, send.
 *   Emoji and format buttons never send. Attachments are sent only with Enter or the send button.
 *   The Stickers and GIFs tabs show the library (index.json in your Nextcloud, see gifs/gifkit.py).
 *   A click on a sticker sends it at once to the conversation named above the grid (all send checks apply).
 * - The Join Chat dialog suggests rooms and people while you type (Talk accounts only).
 * - Talk conversations use the add-on's message style ("Talk", msgstyle/) and show images inline.
 * - The Kingfisher bird sits on the empty chat screen (Escape closes a Talk chat) and marks the start of a
 *   conversation (talkUiKingfisher).
 * Nothing here reads message text. The only send action is a click on a sticker or GIF in the picker.
 */
import { setInlineReactions } from "./talkAccount.sys.mjs";
import { countListPass, startDiagTimer } from "./talkDiag.sys.mjs";
import { setAttr, talkConvOf, windows } from "./talkUiCommon.sys.mjs";
import { patchConvViews } from "./talkUiComposer.sys.mjs";
import { hookAccountWizard, hookJoinDialog } from "./talkUiJoin.sys.mjs";
import { registerSettingsUi, unregisterSettingsUi } from "./talkSettingsUi.sys.mjs";
import {
  SORT_MODES,
  collapsed,
  compare,
  headerRankAt,
  markSections,
  patchListItems,
  resort,
  setSortMode,
  setupPaneTitle,
  sortKey,
  sortModeOf,
  toggleSection,
  updateContacts,
  updateNicklist,
  widenList,
} from "./talkUiList.sys.mjs";
import {
  bars,
  getTalkTheme,
  installTickObserver,
  muteTimeTooltip,
  showControlTitles,
  patchConvBrowser,
  removeTickObserver,
} from "./talkUiMessages.sys.mjs";
import { buildPanel } from "./talkUiPicker.sys.mjs";
import { setupArrange } from "./talkUiDrag.sys.mjs";
import { setupMeeting } from "./talkUiMeeting.sys.mjs";
import { setupChatCard } from "./talkUiTooltip.sys.mjs";
import { removeCalls, setupCalls, updateListMarkers } from "./talkUiCall.sys.mjs";
import { setupPerch } from "./talkUiKingfisher.sys.mjs";
import { installDndFilter, removeDndFilter, removeStatusBar, setupStatusBar } from "./talkUiStatus.sys.mjs";
export { sortKey, compareKeys, SECTIONS } from "./talkUiList.sys.mjs";
export { pillParts } from "./talkUiMessages.sys.mjs";

const SHEET = "resource://nctalk/ui/chatlist.css";

function onLoadWindow(win) {
  const doc = win.document;
  const group = doc.getElementById("conversationsGroup");
  const list = doc.getElementById("contactlistbox");
  if (!group || !list || windows.has(win)) {
    return;
  }
  const st = {
    group,
    list,
    ac: new win.AbortController(),
    hadOwn: Object.prototype.hasOwnProperty.call(group, "sortComparator"),
  };
  const signal = st.ac.signal;
  st.orig = st.hadOwn ? group.sortComparator : undefined;
  // chatHandler sets its own comparator during its init (maybe later than this): keep ours, remember theirs.
  Object.defineProperty(group, "sortComparator", {
    configurable: true,
    get: () => compare,
    set: v => {
      st.orig = v;
      st.hadOwn = true;
    },
  });
  keepViewsOnMove(win, group, st);
  try {
    win.windowUtils.loadSheetUsingURIString(SHEET, win.windowUtils.AUTHOR_SHEET);
    st.sheet = true;
  } catch (e) {
    console.error("nctalk: list stylesheet", e);
  }
  let pending = false;
  // Only Thunderbird's changes count: items added, moved or removed, and its "unread"/"displayname" updates.
  // Avatars and pictures that this add-on puts into items must not start another pass.
  const relevant = r =>
    r.type === "attributes" ||
    r.target === list ||
    [...r.addedNodes, ...r.removedNodes].some(n => n.localName === "richlistitem");
  const schedule = records => {
    if (records && !records.some(relevant)) {
      return;
    }
    if (!pending) {
      pending = true;
      win.requestAnimationFrame(() => {
        pending = false;
        const t0 = win.performance.now();
        markSections(group);
        updateContacts(list);
        updateListMarkers(win);
        countListPass(win.performance.now() - t0);
      });
    }
  };
  // Participants pane: avatars when Thunderbird adds items (or shows another conversation).
  const nicklist = doc.getElementById("nicklist");
  if (nicklist) {
    // Directly in the observer callback (before the next paint): no flash of Thunderbird's nick colours.
    st.nickObserver = new win.MutationObserver(() => updateNicklist(win));
    st.nickObserver.observe(nicklist, { childList: true });
  }
  st.observer = new win.MutationObserver(schedule);
  // childList: items added or moved. "unread": the unread count of a collapsed section.
  // "displayname": set by Thunderbird on every item update, also when a contact's status changes.
  st.observer.observe(list, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["unread", "displayname"],
  });
  st.onHeader = event => {
    // Online contacts / Offline contacts: Thunderbird toggles only on its (hidden) twisty. A click on the header does it.
    const grp = event.target?.closest?.('richlistitem[is="chat-group-richlistitem"]');
    if (grp && list.hasAttribute("nctalk-sections") && grp.id !== "conversationsGroup") {
      if (event.type === "click") {
        event.preventDefault();
        event.stopPropagation();
        if (event.detail <= 1) {
          grp.toggleClosed();
        }
      }
      return;
    }
    const rank = headerRankAt(event);
    if (rank === null || Number.isNaN(rank)) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.type === "click") {
      toggleSection(rank);
    }
  };
  for (const type of ["mousedown", "click"]) {
    list.addEventListener(type, st.onHeader, { capture: true, signal });
  }
  // Right-click on a section header: its sort order.
  list.addEventListener(
    "contextmenu",
    event => {
      const rank = headerRankAt(event);
      if (rank === null || Number.isNaN(rank)) {
        return; // on a conversation: Thunderbird's menu
      }
      event.preventDefault();
      event.stopPropagation();
      const menu = sortMenu(win);
      menu.setAttribute("nctalk-rank", rank);
      for (const mi of menu.children) {
        mi.toggleAttribute("checked", mi.getAttribute("nctalk-mode") === sortModeOf(rank));
      }
      menu.openPopupAtScreen(event.screenX, event.screenY, true, event);
    },
    { capture: true, signal },
  );
  st.onSelect = () => {
    const item = list.selectedItem;
    if (item?.hasAttribute("nctalk-hidden") || item?.hasAttribute("nctalk-head-closed")) {
      // Opened from elsewhere (notification, Join Chat): show its section.
      const k = sortKey(item.conv);
      if (collapsed.has(k.rank)) {
        toggleSection(k.rank);
      }
    }
    const c = talkConvOf(item?.conv);
    const info = doc.getElementById("conv-top-info");
    if (info) {
      setAttr(info, "nctalk", !!c);
    }
    // chatlist.css hides the header and Previous Conversations of Talk conversations (and the pane of a one-to-one chat).
    const pane = doc.getElementById("contextPane");
    if (pane) {
      setAttr(pane, "nctalk", !!c);
      setAttr(pane, "nctalk-solo", c?._room?.type === 6); // Note to self: nobody else, no participant list
    }
    try {
      c?._account?._onSelected?.(c);
    } catch (e) {
      console.error("nctalk: select", e);
    }
  };
  list.addEventListener("select", st.onSelect, { signal });
  windows.set(win, st);
  // Each part on its own: a failure in one must not stop the others.
  for (const [what, fn] of [
    ["diagnostics", () => startDiagTimer(win)],
    ["picker", () => buildPanel(win, st)],
    ["input card", () => patchConvViews(win, st)],
    ["message view", () => patchConvBrowser(win, st)],
    ["unread bubble", () => patchListItems(win, st)],
    ["message tooltip", () => muteTimeTooltip(win)],
    ["control tooltips", () => showControlTitles(win)],
    ["chat card", () => setupChatCard(win)],
    ["status", () => setupStatusBar(win, st)],
    ["list width", () => widenList(win)],
    ["list order", () => resort(group)],
    ["sections", () => markSections(group)],
    ["contacts", () => updateContacts(list)],
    ["calls", () => setupCalls(win)],
    ["arrange", () => setupArrange(win, st)],
    ["pane title", () => setupPaneTitle(win, st)],
    ["meeting", () => setupMeeting(win, st)],
    ["perch", () => setupPerch(win, st)],
  ]) {
    try {
      fn();
    } catch (e) {
      console.error(`nctalk: window setup (${what})`, e);
    }
  }
}

/** The menu of a section header: Sort by recent activity, Sort by name. */
function sortMenu(win) {
  const doc = win.document;
  let menu = doc.getElementById("nctalk-sort-menu");
  if (menu) {
    return menu;
  }
  menu = doc.createXULElement("menupopup");
  menu.id = "nctalk-sort-menu";
  for (const [mode, label] of SORT_MODES) {
    const mi = doc.createXULElement("menuitem");
    mi.setAttribute("type", "radio");
    mi.setAttribute("name", "nctalk-sort");
    mi.setAttribute("label", label);
    mi.setAttribute("nctalk-mode", mode);
    mi.addEventListener("command", () => setSortMode(Number(menu.getAttribute("nctalk-rank")), mode));
    menu.append(mi);
  }
  (doc.getElementById("mainPopupSet") || doc.documentElement).append(menu);
  return menu;
}

/** Put back a method that the add-on replaced: obj[name] = obj[saved]. */
function restoreMethod(obj, name, saved) {
  if (obj?.[saved]) {
    obj[name] = obj[saved];
    delete obj[saved];
    return true;
  }
  return false;
}

/** Thunderbird's own list, view and item methods again. */
function restorePatches(st) {
  delete st.group.removeContact; // keepViewsOnMove: back to Thunderbird's own methods
  delete st.group.addContact;
  delete st.group.sortComparator;
  if (st.hadOwn && st.orig) {
    st.group.sortComparator = st.orig;
  }
  const browser = st.browserProto;
  if (browser?._nctalkOrig) {
    Object.assign(browser, browser._nctalkOrig);
    delete browser._nctalkOrig;
  }
  if (browser?._nctalkThemeDesc) {
    Object.defineProperty(browser, "theme", browser._nctalkThemeDesc);
    delete browser._nctalkThemeDesc;
  }
  if (restoreMethod(st.itemProto, "update", "_nctalkOrigUpdate")) {
    for (const e of st.group.contacts || []) {
      e.update?.();
    }
  }
  restoreMethod(st.viewProto, "initConversationUI", "_nctalkOrigInitUI");
}

const ITEM_ATTRS = [
  "nctalk-section",
  "nctalk-rank",
  "nctalk-thread",
  "nctalk-hidden",
  "nctalk-head-closed",
  "nctalk-item",
  "nctalk-avatar",
  "nctalk-has-status",
  "nctalk-drop",
  "nctalk-dragging",
];
const MARK_ATTRS = ["nctalk-nick", "nctalk-contact", "nctalk-empty", "nctalk-thread-name", "nctalk-avatar"];
const ADDED_NODES = [
  "#nicklist .nctalk-nick-av",
  "#nicklist .nctalk-nick-name",
  "#nicklist .nctalk-nick-dot",
  "#contactlistbox .nctalk-status-line",
  "#contactlistbox .nctalk-avatar",
  "#contactlistbox .nctalk-presence",
  "#nctalk-fav-drop",
  "#nctalk-fav-sep",
  "#nctalk-fav-item",
  "#nctalk-participant-menu",
  "#nctalk-pane-title",
  "#nctalk-meeting",
  "#nctalk-meeting-menu",
  "#nctalk-perch",
].join(", ");

/** The list, the participants and the panes without the add-on's attributes and elements. */
function clearListMarks(win, st) {
  const doc = win.document;
  for (const e of st.group.contacts || []) {
    ITEM_ATTRS.forEach(a => e.removeAttribute(a));
  }
  for (const el of doc.querySelectorAll(ADDED_NODES)) {
    el.remove();
  }
  for (const el of doc.querySelectorAll(MARK_ATTRS.map(a => `#nicklist [${a}], #contactlistbox [${a}]`).join(", "))) {
    MARK_ATTRS.forEach(a => el.removeAttribute(a));
  }
  doc.getElementById("contactlistbox")?.removeAttribute("nctalk-sections");
  doc.getElementById("conv-top-info")?.removeAttribute("nctalk");
  doc.getElementById("contextPane")?.removeAttribute("nctalk");
  doc.getElementById("contextPane")?.removeAttribute("nctalk-solo");
  doc.getElementById("nctalk-sort-menu")?.remove();
}

/** Conversation views: no reply banner, input card, hover bar or popover. */
function clearViews(win) {
  for (const view of win.document.querySelectorAll("chat-conversation")) {
    view.querySelector(":scope > .nctalk-reply-banner")?.remove();
    const card = view._nctalkCard;
    if (card) {
      card.files.length = 0;
      card.box.detach();
      card.format.remove();
      card.tools.remove();
      delete view._nctalkCard;
    }
    view.removeAttribute("nctalk-view");
    try {
      view.onConvResize?.(); // Thunderbird's own text box height again
    } catch (e) {
      // the view may be half built
    }
    const doc = view.convBrowser?.contentDocument;
    if (doc) {
      doc.getElementById("nctalk-hoverbar")?.remove();
      doc.getElementById("nctalk-popover")?.remove();
      bars.delete(doc);
    }
  }
}

function onUnloadWindow(win, restore = false) {
  const st = windows.get(win);
  if (!st) {
    return;
  }
  windows.delete(win);
  removeCalls(win, restore);
  st.ac.abort(); // all listeners of this window (see signalOf)
  st.observer?.disconnect();
  st.nickObserver?.disconnect();
  if (!restore) {
    return; // the window closes
  }
  restorePatches(st);
  st.panel?.remove();
  clearListMarks(win, st);
  clearViews(win);
  try {
    removeStatusBar(win);
  } catch (e) {
    console.error("nctalk: status bar", e);
  }
  try {
    resort(st.group);
  } catch (e) {
    console.error("nctalk: restore list order", e);
  }
  if (st.sheet) {
    try {
      win.windowUtils.removeSheetUsingURIString(SHEET, win.windowUtils.AUTHOR_SHEET);
    } catch (e) {
      // window already gone
    }
  }
}

/**
 * Thunderbird moves an item in the list (new activity, title change, our sort) by removing it and adding a new one.
 * Removing destroys the item's conversation view: the open chat would be rebuilt, and lose its scroll position and
 * the text you were typing. For Talk conversations the view goes to the new item instead. A view whose item is
 * not added again in the same task (the conversation was closed) is destroyed right after that task.
 */
function keepViewsOnMove(win, group, st) {
  const kept = new Map(); // ui conversation id -> conversation view
  const ownRemove = group.removeContact;
  const ownAdd = group.addContact;
  group.removeContact = function (contact, ...rest) {
    const elt = this.contactsById?.[contact?.id];
    if (elt?.convView && talkConvOf(elt.conv)) {
      const view = elt.convView;
      kept.set(contact.id, view);
      elt.convView = null; // destroy() leaves it alone
      // A new task, not a microtask: Thunderbird's select handlers between remove and add can run microtasks.
      win.setTimeout(() => {
        if (kept.get(contact.id) === view) {
          kept.delete(contact.id); // not added again: closed
          view.destroy();
          view.remove();
        }
      }, 0);
    }
    return ownRemove.call(this, contact, ...rest);
  };
  group.addContact = function (contact, ...rest) {
    const elt = ownAdd.call(this, contact, ...rest);
    const view = kept.get(contact?.id);
    if (view && elt) {
      kept.delete(contact.id);
      elt.convView = view;
      view.tab = elt;
    }
    return elt;
  };
  st.keptViews = kept;
}

export function register(ExtensionSupport) {
  try {
    getTalkTheme();
    setInlineReactions(true); // the message style can show reaction pills
    installDndFilter(); // Nextcloud "Do not disturb": no chat pop-ups or sounds for Talk
    installTickObserver(); // delivery ticks on your own messages
  } catch (e) {
    console.error("nctalk: message style", e);
  }
  registerSettingsUi();
  ExtensionSupport.registerWindowListener("nctalk-ui", {
    chromeURLs: ["chrome://messenger/content/messenger.xhtml"],
    onLoadWindow,
    onUnloadWindow: win => onUnloadWindow(win, false),
  });
  ExtensionSupport.registerWindowListener("nctalk-wizard", {
    chromeURLs: ["chrome://messenger/content/chat/imAccountWizard.xhtml"],
    onLoadWindow: win => {
      try {
        hookAccountWizard(win);
      } catch (e) {
        console.error("nctalk: account wizard", e);
      }
    },
  });
  ExtensionSupport.registerWindowListener("nctalk-join", {
    chromeURLs: ["chrome://messenger/content/chat/joinchat.xhtml"],
    onLoadWindow: win => {
      try {
        hookJoinDialog(win);
      } catch (e) {
        console.error("nctalk: join dialog", e);
      }
    },
  });
}

export function unregister(ExtensionSupport) {
  setInlineReactions(false);
  unregisterSettingsUi();
  removeDndFilter();
  removeTickObserver();
  ExtensionSupport.unregisterWindowListener("nctalk-join");
  ExtensionSupport.unregisterWindowListener("nctalk-wizard");
  ExtensionSupport.unregisterWindowListener("nctalk-ui");
  for (const win of [...windows.keys()]) {
    onUnloadWindow(win, true);
  }
}
