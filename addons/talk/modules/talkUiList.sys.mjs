/*
 * The conversation list: Talk sections, sort order (also a custom order), collapse, avatars of rooms and contacts. The
 * participants pane: group name and participants.
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { countAvatar } from "./talkDiag.sys.mjs";
import { talkAccountOf } from "./talkAccount.sys.mjs";
import { cleanRoomName } from "../core/talkFormat.mjs";
import { HTML, PRPL, fillAvatar, initials, setAttr, talkConvOf, windows } from "./talkUiCommon.sys.mjs";
import { log } from "./platformChrome.sys.mjs";

const ITEM_TAG = "chat-imconv-richlistitem";

export const SECTIONS = ["★ Favourites", "Direct messages", "Groups", "Other chats"];

const T_DIRECT = new Set([1, 5, 6]); // one-to-one, former one-to-one, note to self

const COLLAPSE_PREF = "extensions.nctalk.collapsedSections";

function loadCollapsed() {
  try {
    return new Set(JSON.parse(Services.prefs.getStringPref(COLLAPSE_PREF, "[]")));
  } catch (e) {
    return new Set();
  }
}

function saveCollapsed(set) {
  Services.prefs.setStringPref(COLLAPSE_PREF, JSON.stringify([...set]));
}

export const collapsed = loadCollapsed(); // section ranks, shared by all windows

// Sort order of each section: "recent" (last message first), "name", or "custom" (the order that you drag the chats
// into, see talkUiDrag). Right-click on a section header.
const SORT_PREF = "extensions.nctalk.sectionSort";
const SORT_DEFAULT = { 1: "recent" }; // Direct messages: the last person you wrote to or who wrote to you first

export const SORT_MODES = [
  ["recent", "Sort by recent activity"],
  ["name", "Sort by name"],
  ["custom", "Custom order"],
];

function loadObject(pref) {
  try {
    const v = JSON.parse(Services.prefs.getStringPref(pref, "{}"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch (e) {
    return {};
  }
}

const sectionSort = loadObject(SORT_PREF); // shared by all windows

// Custom order of each section: room keys ("<imAccount id>/<token>") from the top down. Threads follow their room.
const ORDER_PREF = "extensions.nctalk.customOrder";
const ORDER_MAX = 500; // keys for each section

function loadOrder() {
  const v = loadObject(ORDER_PREF);
  const out = {};
  for (const [rank, keys] of Object.entries(v)) {
    if (Array.isArray(keys)) {
      out[rank] = keys.filter(k => typeof k === "string").slice(0, ORDER_MAX);
    }
  }
  return out;
}

const customOrder = loadOrder(); // shared by all windows
const orderIndex = new Map(); // rank -> Map(key -> position from 1)

function indexOf(rank) {
  let m = orderIndex.get(rank);
  if (!m) {
    m = new Map((customOrder[rank] || []).map((k, i) => [k, i + 1]));
    orderIndex.set(rank, m);
  }
  return m;
}

function setOrder(rank, keys) {
  customOrder[rank] = [...new Set(keys)].slice(0, ORDER_MAX);
  orderIndex.delete(rank);
  Services.prefs.setStringPref(ORDER_PREF, JSON.stringify(customOrder));
}

/** The key of a Talk room in the custom order: the same token can be in two accounts. */
export function roomKey(talkConv) {
  return roomKeyOf(talkConv?.talkAccount, talkConv?.token);
}

export function roomKeyOf(account, token) {
  return `${account?.imAccount?.id || ""}/${token || ""}`;
}

export function sortModeOf(rank) {
  const m = sectionSort[rank] || SORT_DEFAULT[rank];
  return SORT_MODES.some(([k]) => k === m) ? m : "name";
}

/** The room keys of a section in the order of the list in a window (threads left out). */
export function shownKeys(group, rank) {
  const keys = [];
  for (const e of group?.contacts || []) {
    const c = talkConvOf(e.contact);
    if (c && !c.threadId && sortKey(e.contact, c).rank === rank) {
      keys.push(roomKey(c));
    }
  }
  return keys;
}

function resortAll() {
  for (const st of windows.values()) {
    resort(st.group);
    markSections(st.group);
  }
}

/** Change the sort order of a section and put the lists of all windows in the new order. */
export function setSortMode(rank, mode) {
  if (!SORT_MODES.some(([k]) => k === mode) || sortModeOf(rank) === mode) {
    return;
  }
  if (mode === "custom" && !customOrder[rank]?.length) {
    // The first custom order is the order that you see now: nothing moves.
    const st = windows.values().next().value;
    setOrder(rank, shownKeys(st?.group, rank));
  }
  sectionSort[rank] = mode;
  Services.prefs.setStringPref(SORT_PREF, JSON.stringify(sectionSort));
  resortAll();
}

/**
 * Put a room into section toRank, before the room beforeKey (null: at the end). The section then uses the custom
 * order. order: the room keys of the section as the list shows them now.
 */
export function moveConversation(key, toRank, beforeKey, order) {
  for (const rank of Object.keys(customOrder)) {
    if (Number(rank) !== toRank) {
      forgetPlace(key, Number(rank)); // a room has its place in one section only
    }
  }
  const keys = order.filter(k => k !== key);
  const at = beforeKey ? keys.indexOf(beforeKey) : -1;
  keys.splice(at < 0 ? keys.length : at, 0, key);
  setOrder(toRank, keys);
  if (sortModeOf(toRank) !== "custom") {
    sectionSort[toRank] = "custom";
    Services.prefs.setStringPref(SORT_PREF, JSON.stringify(sectionSort));
  }
  resortAll();
}

/** Remove a room from the custom order of a section: it then comes to the top as a new room. */
export function forgetPlace(key, rank) {
  if (customOrder[rank]?.includes(key)) {
    setOrder(
      rank,
      customOrder[rank].filter(k => k !== key),
    );
  }
}

/** Sort key of a conversation in the list. Uses room names, not titles: a changed title never moves a room. */
export function sortKey(uiConv, talkConv = talkConvOf(uiConv)) {
  if (!talkConv) {
    return { rank: 3, custom: 0, pin: 1, recent: 0, room: String(uiConv?.title || "").toLowerCase(), thread: "" };
  }
  const r = talkConv.room || {};
  const rank = r.isFavorite ? 0 : T_DIRECT.has(r.type) ? 1 : 2;
  const name = cleanRoomName(r.displayName || r.name).toLowerCase();
  const mode = sortModeOf(rank);
  // "custom": the place in the saved order. 0 (not in it): a new room, at the top of its section.
  const custom = mode === "custom" ? indexOf(rank).get(roomKey(talkConv)) || 0 : 0;
  // "recent": the time of the room's last message (a thread uses its room's time, so it stays below its room).
  // New rooms in a custom order also sort by it.
  const byTime = mode === "recent" || (mode === "custom" && !custom);
  const recent = byTime ? talkConv.talkAccount?.activityOf?.(talkConv.token, r) || 0 : 0;
  return {
    rank,
    custom,
    pin: r.type === 6 ? 0 : 1, // note to self first in its section
    recent,
    room: name + "\u0001" + talkConv.token,
    thread: talkConv.threadId ? String(talkConv.threadTitle || "").toLowerCase() + "\u0001" + talkConv.threadId : "",
  };
}

export function compareKeys(ka, kb) {
  if (ka.rank !== kb.rank) {
    return ka.rank - kb.rank;
  }
  if ((ka.custom || 0) !== (kb.custom || 0)) {
    return (ka.custom || 0) - (kb.custom || 0);
  }
  if (ka.pin !== kb.pin) {
    return ka.pin - kb.pin;
  }
  if (ka.recent !== kb.recent) {
    return kb.recent - ka.recent; // newest first
  }
  const r = ka.room.localeCompare(kb.room);
  if (r) {
    return r;
  }
  if (!ka.thread !== !kb.thread) {
    return ka.thread ? 1 : -1; // the room before its threads
  }
  return ka.thread.localeCompare(kb.thread);
}

export const compare = (a, b) => compareKeys(sortKey(a), sortKey(b));

/** Rebuild the list in the current order, with Thunderbird's own remove/add (as on a title change). */
export function resort(group) {
  const list = group.parentNode;
  const selected = list?.selectedItem?.conv;
  const convs = group.contacts.map(e => e.contact).filter(Boolean);
  if (convs.length < 2 || convs.every((c, i) => i === 0 || group.sortComparator(convs[i - 1], c) <= 0)) {
    return; // already in order: moving items would make the list jump
  }
  for (const c of convs) {
    group.removeContact(c);
  }
  convs.sort(group.sortComparator);
  for (const c of convs) {
    group.addContact(c, ITEM_TAG);
  }
  if (selected && group.contactsById[selected.id]) {
    list.selectedItem = group.contactsById[selected.id];
  }
}

// --- avatars in the conversation list ---
// Nextcloud's statuses. Invisible people are shown as offline by Nextcloud itself.
const PRESENCE = { online: "online", away: "away", busy: "busy", dnd: "dnd" };
const PRESENCE_LABELS = { online: "Online", away: "Away", busy: "Busy", dnd: "Do not disturb", offline: "Offline" };

/** "Busy · 📅 In a meeting": the tooltip of a presence dot. */
/**
 * Group chats get the unread bubble of a one-to-one chat. Thunderbird shows only mentions in the bubble of a group
 * and puts the other unread messages in "(n)" after the name. For Talk groups the bubble counts all of them.
 */
export function groupUnread(item) {
  if (!item?.conv?.isChat || !talkConvOf(item.conv)) {
    return;
  }
  const plain = Number(String(item.getAttribute("unreadCount") || "").replace(/\D/g, "")) || 0;
  const targeted = Number(item.getAttribute("unreadTargetedCount")) || 0;
  if (plain + targeted === 0) {
    return;
  }
  item.setAttribute("unreadCount", "0");
  item.setAttribute("unreadTargetedCount", String(plain + targeted));
}

/** Wrap the update() of Thunderbird's conversation list item (restored on unload, see talkUi). */
export function patchListItems(win, st) {
  win.customElements
    .whenDefined(ITEM_TAG)
    .then(() => {
      const proto = win.customElements.get(ITEM_TAG)?.prototype;
      if (!proto || proto._nctalkOrigUpdate || typeof proto.update !== "function") {
        return;
      }
      const orig = proto.update;
      proto._nctalkOrigUpdate = orig;
      proto.update = function (...args) {
        const r = orig.apply(this, args);
        try {
          groupUnread(this);
        } catch (e) {
          log.error("unread bubble", e);
        }
        return r;
      };
      st.itemProto = proto;
      for (const item of win.document.getElementById("conversationsGroup")?.contacts || []) {
        groupUnread(item);
      }
    })
    .catch(e => log.error("list items", e));
}

const LIST_WIDTH = 260; // px: room for name, status line and unread bubble
const LIST_WIDTH_PREF = "extensions.nctalk.listWidthSet";

/**
 * One time: a wider conversation list than Thunderbird's 200 px. Only when the width is still Thunderbird's
 * default, so a width that you set with the splitter is kept. Thunderbird stores the width (persist="width").
 */
export function widenList(win) {
  if (Services.prefs.getBoolPref(LIST_WIDTH_PREF, false)) {
    return;
  }
  const pane = win.document.getElementById("listPaneBox");
  if (!pane) {
    return;
  }
  Services.prefs.setBoolPref(LIST_WIDTH_PREF, true);
  if ((pane.getAttribute("width") || "200") !== "200") {
    return;
  }
  pane.setAttribute("width", String(LIST_WIDTH));
  pane.style.width = LIST_WIDTH + "px";
  Services.xulStore.persist(pane, "width");
}

export function presenceTitle(presence, icon, message) {
  const msg = [icon, message].filter(Boolean).join(" ");
  return [PRESENCE_LABELS[presence] || presence, msg].filter(Boolean).join(" · ");
}

/**
 * Avatar and presence dot for one list item (conversation or contact). Idempotent: runs on every list change.
 * kind: direct | group | note | thread. presence: online | away | dnd | offline | "" (no dot).
 */
function drawAvatar(item, { account, token, name, kind, presence, statusIcon, statusMessage }) {
  const doc = item.ownerDocument;
  const stack = item.querySelector(".prplBuddyIcon");
  if (!stack) {
    return;
  }
  let av = stack.querySelector(".nctalk-avatar");
  if (!av) {
    av = doc.createElementNS(HTML, "span");
    av.className = "nctalk-avatar";
    stack.append(av);
    item.setAttribute("nctalk-avatar", "true");
  }
  const label = kind === "thread" ? "🧵" : kind === "note" ? "📝" : initials(name);
  if (av.dataset.label !== label) {
    av.dataset.label = label;
    av.textContent = label;
  }
  av.dataset.kind = kind;
  // The real picture: one request per room and session. Talk's generated pictures (SVG) keep the initials.
  const room = token && account.rooms.get(token);
  const ver = room ? `${token}:${room.avatarVersion || ""}` : "";
  if (ver && kind !== "thread" && kind !== "note" && av.dataset.ver !== ver) {
    av.dataset.ver = ver;
    (account.images?.roomAvatar(token) ?? Promise.reject(new Error("not connected")))
      .then(url => {
        countAvatar(true);
        let img = av.querySelector("img");
        if (!img) {
          img = doc.createElementNS(HTML, "img");
          img.alt = "";
          av.append(img);
        }
        img.src = url;
      })
      .catch(e => countAvatar(false, e));
  }
  let dot = stack.querySelector(".nctalk-presence");
  if (presence && !dot) {
    dot = doc.createElementNS(HTML, "span");
    dot.className = "nctalk-presence";
    stack.append(dot);
  }
  if (dot) {
    dot.hidden = !presence;
    const title = presence ? presenceTitle(presence, statusIcon, statusMessage) : "";
    if (dot.dataset.status !== presence || dot.title !== title) {
      dot.dataset.status = presence;
      dot.title = title;
    }
  }
}

/**
 * Under its room, a thread shows only its title (the avatar shows 🧵; the full title "Room › 🧵 Title" stays for
 * the header). Drawn by CSS from an attribute on Thunderbird's own row box (chatlist.css), no extra element.
 */
function updateThreadName(item, c) {
  const box = item.querySelector(".conv-hbox");
  if (box) {
    setAttr(box, "nctalk-thread-name", c.threadId ? c.threadTitle || "Thread" : null);
  }
}

function updateAvatar(item, c) {
  updateThreadName(item, c);
  const room = c.talkAccount.rooms.get(c.token) || c.room || {};
  const kind = c.threadId ? "thread" : room.type === 6 ? "note" : T_DIRECT.has(room.type) ? "direct" : "group";
  drawAvatar(item, {
    account: c.talkAccount,
    token: c.token,
    name: room.displayName || c.title || "?",
    kind,
    presence: kind === "direct" ? PRESENCE[room.status] || "offline" : "",
    statusIcon: room.statusIcon,
    statusMessage: room.statusMessage,
  });
  // Direct messages: the status message as a second line under the name (the row wraps, chatlist.css).
  const box = item.querySelector(".conv-hbox");
  if (box) {
    const line = kind === "direct" ? [room.statusIcon, room.statusMessage].filter(Boolean).join(" ") : "";
    let el = box.querySelector(":scope > .nctalk-status-line");
    if (line && !el) {
      el = item.ownerDocument.createElementNS(HTML, "span");
      el.className = "nctalk-status-line";
      box.append(el);
    }
    if (el && el.textContent !== line) {
      el.textContent = line;
    }
    el?.toggleAttribute("hidden", !line);
    setAttr(item, "nctalk-has-status", !!line);
  }
}

/** Avatars in the participants pane (#nicklist) of Talk conversations. No colours: chatlist.css and main.css override Thunderbird's nick colours. */
export function updateNicklist(win) {
  const list = win.document.getElementById("nicklist");
  if (!list) {
    return;
  }
  for (const item of list.querySelectorAll("richlistitem")) {
    const buddy = item.chatBuddy;
    let av = item.querySelector(":scope > .nctalk-nick-av");
    let label = item.querySelector(":scope > .nctalk-nick-name");
    if (!buddy?.talkAccount) {
      av?.remove();
      label?.remove();
      item.removeAttribute("nctalk-nick");
      continue;
    }
    if (!av) {
      // Appended after Thunderbird's label: its insertBuddy expects image, then label as the first children.
      av = win.document.createElementNS(HTML, "span");
      av.className = "nctalk-nick-av";
      label = win.document.createElementNS(HTML, "span");
      label.className = "nctalk-nick-name";
      item.append(av, label);
      item.setAttribute("nctalk-nick", "true");
    }
    const [actorType, actorId] = buddy.name.includes("/") ? buddy.name.split(/\/(.*)/s) : ["users", buddy.name];
    // Thunderbird shows the participant's internal name (user id, "guests/…"). Shown here: the display name.
    const shown = buddy.alias || actorId;
    if (label.textContent !== shown) {
      label.textContent = shown;
      label.title = shown;
    }
    fillAvatar(av, buddy.talkAccount, actorType, actorId, shown);
    // Nextcloud status (if the server sent it): a dot on the avatar.
    let dot = item.querySelector(":scope > .nctalk-nick-dot");
    const presence = buddy.status ? PRESENCE[buddy.status] || "offline" : "";
    if (presence && !dot) {
      dot = win.document.createElementNS(HTML, "span");
      dot.className = "nctalk-presence nctalk-nick-dot";
      item.append(dot);
    }
    if (dot) {
      dot.hidden = !presence;
      dot.dataset.status = presence;
      dot.title = presence ? presenceTitle(presence, buddy.statusIcon, buddy.statusMessage) : "";
    }
  }
}

/**
 * The group name at the top of the participants pane (#contextPane): the conversation title without who reads along
 * ("Team", not "Team · 5 people"). Ends with the window's signal.
 */
export function setupPaneTitle(win, st) {
  const doc = win.document;
  const pane = doc.getElementById("contextPane");
  if (!pane) {
    return;
  }
  const el = doc.createElementNS(HTML, "div");
  el.id = "nctalk-pane-title";
  el.setAttribute("dir", "auto");
  pane.prepend(el);
  let watched = null; // the selected conversation
  const update = () => {
    const text = talkConvOf(watched)?.shortTitle || "";
    el.hidden = !text;
    if (el.textContent !== text) {
      el.textContent = text;
      el.title = text;
    }
  };
  // A new group name: the selected conversation sends "update-conv-title".
  const observer = { observe: (_subject, topic) => topic === "update-conv-title" && update() };
  const watch = () => {
    const conv = st.list.selectedItem?.conv || null;
    if (conv !== watched) {
      watched?.removeObserver?.(observer);
      watched = conv;
      watched?.addObserver?.(observer);
    }
    update();
  };
  st.list.addEventListener("select", watch, { signal: st.ac.signal });
  st.ac.signal.addEventListener("abort", () => watched?.removeObserver?.(observer));
  watch();
}

/**
 * Talk people are listed under Direct messages (every one-to-one chat, account option "allDirect"), so
 * Thunderbird's Online and Offline contact groups do not show them. A group with only Talk people is hidden.
 */
export function updateContacts(list) {
  const isTalk = item => {
    try {
      const ab = item.contact?.preferredBuddy?.preferredAccountBuddy;
      // A contact loaded before the add-on started is a placeholder with an unknown protocol: check its account too.
      if (ab?.protocol?.id !== PRPL && ab?.account?.protocol?.id !== PRPL) {
        return false;
      }
      const account = ab.talkAccount?.sync ? ab.talkAccount : talkAccountOf(ab.account);
      return account?.getBool?.("allDirect") !== false;
    } catch (e) {
      return false;
    }
  };
  for (const id of ["onlinecontactsGroup", "offlinecontactsGroup"]) {
    const group = list.querySelector(`#${id}`);
    if (!group) {
      continue;
    }
    const items = (group.contacts || []).filter(Boolean);
    let others = 0;
    for (const item of items) {
      const talk = isTalk(item);
      setAttr(item, "nctalk-contact", talk);
      others += talk ? 0 : 1;
    }
    setAttr(group, "nctalk-empty", items.length > 0 && others === 0);
  }
}

export function markSections(group) {
  const items = group.contacts || [];
  const info = items.map(e => {
    const c = talkConvOf(e.contact);
    return { k: sortKey(e.contact, c), talk: !!c, thread: !!c?.threadId };
  });
  const anyTalk = info.some(x => x.talk);
  // With Talk sections, Thunderbird's "Conversations" header is hidden (chatlist.css): the sections stand on the
  // same level as Online contacts and Offline contacts. It must stay open, or its items would be hidden.
  if (group.parentNode) {
    setAttr(group.parentNode, "nctalk-sections", anyTalk);
  }
  if (anyTalk && group.classList.contains("closed") && typeof group.toggleClosed === "function") {
    group.toggleClosed();
  }
  const unread = new Map(); // rank -> number of conversations with unread messages
  items.forEach((e, i) => {
    if (e.hasAttribute("unread")) {
      unread.set(info[i].k.rank, (unread.get(info[i].k.rank) || 0) + 1);
    }
  });
  let last = -1;
  items.forEach((e, i) => {
    const { k, thread } = info[i];
    const rank = k.rank;
    const isHead = anyTalk && rank !== last;
    const closed = anyTalk && collapsed.has(rank);
    if (isHead) {
      const n = unread.get(rank) || 0;
      const label = `${closed ? "▸" : "▾"} ${SECTIONS[rank]}${closed && n ? ` · ${n} unread` : ""}`;
      setAttr(e, "nctalk-section", label);
      setAttr(e, "nctalk-rank", rank);
      setAttr(e, "nctalk-head-closed", closed);
      setAttr(e, "nctalk-hidden", false);
    } else {
      setAttr(e, "nctalk-section", null);
      setAttr(e, "nctalk-rank", null);
      setAttr(e, "nctalk-head-closed", false);
      setAttr(e, "nctalk-hidden", closed);
    }
    last = rank;
    setAttr(e, "nctalk-thread", anyTalk && thread);
    setAttr(e, "nctalk-item", info[i].talk);
    const c = info[i].talk && talkConvOf(e.contact);
    if (c) {
      try {
        updateAvatar(e, c);
      } catch (err) {
        log.error("avatar", err);
      }
    }
  });
}

export function toggleSection(rank) {
  if (collapsed.has(rank)) {
    collapsed.delete(rank);
  } else {
    collapsed.add(rank);
  }
  saveCollapsed(collapsed);
  for (const st of windows.values()) {
    markSections(st.group);
  }
}

/** A click on the header text above an item (the ::before part) toggles its section. */
export function headerRankAt(event) {
  const item = event.target?.closest?.("richlistitem[nctalk-section]");
  if (!item) {
    return null;
  }
  const rect = item.getBoundingClientRect();
  if (!item.hasAttribute("nctalk-head-closed") && event.clientY >= rect.top) {
    return null; // a click on the conversation itself
  }
  return Number(item.getAttribute("nctalk-rank"));
}

// --- emoji picker ---
