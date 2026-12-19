/*
 * Arrange the conversation list: drag a Talk chat to a new place, into ★ Favourites or out of it, and the
 * "Add to favourites" / "Remove from favourites" items in the menus of the list and of the participants pane ("Add Alex
 * to favourites": the name of the person).
 * A drag puts the section into the custom order (talkUiList). Part of the window integration, see talkUi.sys.mjs.
 *
 * Allowed drops: a new place in the same section; into ★ Favourites (adds the favourite); out of ★ Favourites into
 * the chat's own section, Direct messages or Groups (removes the favourite). A thread is not dragged: it stays under
 * its room.
 */
import { HTML, setAttr, talkConvOf } from "./talkUiCommon.sys.mjs";
import {
  forgetPlace,
  headerRankAt,
  moveConversation,
  roomKey,
  roomKeyOf,
  shownKeys,
  sortKey,
} from "./talkUiList.sys.mjs";

const MIME = "application/x-nctalk-conv";
const ITEM_SELECTOR = 'richlistitem[is="chat-imconv-richlistitem"]';
const T_DIRECT = new Set([1, 5, 6]);

/** The section of a room without its favourite mark: Direct messages (1) or Groups (2). */
export function ownRank(room) {
  return T_DIRECT.has(room?.type) ? 1 : 2;
}

/**
 * May a chat from section fromRank go to section toRank? canFavorite: the server can change favourites.
 * Returns "move", "add" (favourite), "remove" (favourite) or "".
 */
export function dropKind(fromRank, toRank, room, canFavorite) {
  if (fromRank === toRank) {
    return "move";
  }
  if (!canFavorite) {
    return "";
  }
  if (toRank === 0) {
    return "add";
  }
  return fromRank === 0 && toRank === ownRank(room) ? "remove" : "";
}

/**
 * The room before which a dropped chat goes (null: at the end). order: the room keys of the section; target: the
 * key of the item under the pointer; after: the pointer is in the lower half of the item, or the item is a thread.
 */
export function dropBefore(order, target, after, dragged) {
  const i = order.indexOf(target);
  let before = i < 0 ? null : after ? (order[i + 1] ?? null) : target;
  if (before === dragged) {
    before = order[order.indexOf(dragged) + 1] ?? null; // just before itself: no move
  }
  return before;
}

function clearDropMarks(list) {
  for (const el of list.querySelectorAll("[nctalk-drop], [nctalk-dragging]")) {
    el.removeAttribute("nctalk-drop");
    el.removeAttribute("nctalk-dragging");
  }
}

/** Add or remove a favourite from a menu. A new favourite in a custom order goes to the top of ★ Favourites. */
function toggleFavorite(c) {
  const on = !c._room?.isFavorite;
  if (on) {
    forgetPlace(roomKey(c), 0);
  }
  c._account._setFavorite(c._token, on).catch(e => console.error("nctalk: favourite", e));
}

/** Drag and drop in the conversation list and the favourite menus. Listeners end with signal (window unload). */
export function setupArrange(win, st) {
  const doc = win.document;
  const list = st.list;
  const signal = st.ac.signal;
  let drag = null; // {item, conv, key, fromRank}

  const zone = () => doc.getElementById("nctalk-fav-drop");
  const endDrag = () => {
    drag = null;
    clearDropMarks(list);
    zone()?.remove();
  };
  // No ★ Favourites section yet: during a drag, a drop zone above the list.
  const showZone = () => {
    const hasFavorites = (st.group.contacts || []).some(e => talkConvOf(e.contact)?._room?.isFavorite);
    if (hasFavorites || zone() || !list.parentNode) {
      return;
    }
    const z = doc.createElementNS(HTML, "div");
    z.id = "nctalk-fav-drop";
    z.textContent = "★ Drop here to add to favourites";
    z.addEventListener("dragover", event => {
      if (drag && drag.fromRank !== 0) {
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        z.setAttribute("nctalk-over", "true");
      }
    });
    z.addEventListener("dragleave", () => z.removeAttribute("nctalk-over"));
    z.addEventListener("drop", event => {
      if (!drag) {
        return;
      }
      event.preventDefault();
      const { conv, key } = drag;
      endDrag();
      moveConversation(key, 0, null, []);
      conv._account._setFavorite(conv._token, true).catch(e => console.error("nctalk: favourite", e));
    });
    list.parentNode.insertBefore(z, list);
  };

  // A Talk chat opens on click, not on mousedown: Thunderbird's item selects itself on mousedown, so a drag would
  // open the chat that you move. Its click handler selects it, and no click comes after a drag.
  list.addEventListener(
    "mousedown",
    event => {
      if (event.button !== 0 || headerRankAt(event) !== null) {
        return;
      }
      const c = talkConvOf(event.target?.closest?.(ITEM_SELECTOR)?.conv);
      if (c && !c._threadId) {
        event.stopPropagation();
      }
    },
    { capture: true, signal },
  );

  list.addEventListener(
    "dragstart",
    event => {
      const item = event.target?.closest?.(ITEM_SELECTOR);
      const c = talkConvOf(item?.conv);
      if (!c || c._threadId || headerRankAt(event) !== null) {
        return;
      }
      const key = roomKey(c);
      event.dataTransfer.setData(MIME, key);
      event.dataTransfer.effectAllowed = "move";
      drag = { item, conv: c, key, fromRank: sortKey(item.conv, c).rank };
      item.setAttribute("nctalk-dragging", "true");
      if (c._account.canFavorite?.() && drag.fromRank !== 0) {
        showZone();
      }
    },
    { signal },
  );

  // The place under the pointer: {item, conv, rank, after}, or null.
  const placeAt = event => {
    const item = event.target?.closest?.(ITEM_SELECTOR);
    const c = talkConvOf(item?.conv);
    if (!c || item.hasAttribute("nctalk-hidden")) {
      return null;
    }
    const rect = item.getBoundingClientRect();
    const closedHead = item.hasAttribute("nctalk-head-closed"); // a collapsed section: to its top
    const after = !closedHead && (!!c._threadId || event.clientY > rect.top + rect.height / 2);
    return { item, conv: c, rank: sortKey(item.conv, c).rank, after };
  };
  const kindOf = place =>
    drag && place ? dropKind(drag.fromRank, place.rank, drag.conv._room, !!drag.conv._account.canFavorite?.()) : "";

  list.addEventListener(
    "dragover",
    event => {
      if (!drag) {
        return; // files and other drags: not ours
      }
      const place = placeAt(event);
      for (const el of list.querySelectorAll("[nctalk-drop]")) {
        if (el !== place?.item) {
          el.removeAttribute("nctalk-drop");
        }
      }
      if (!kindOf(place)) {
        return; // the cursor shows that you cannot drop here
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setAttr(place.item, "nctalk-drop", place.after ? "after" : "before");
    },
    { signal },
  );

  list.addEventListener(
    "drop",
    event => {
      const place = placeAt(event);
      const kind = kindOf(place);
      if (!kind) {
        return;
      }
      event.preventDefault();
      const { conv, key } = drag;
      endDrag();
      const order = shownKeys(st.group, place.rank);
      moveConversation(key, place.rank, dropBefore(order, roomKey(place.conv), place.after, key), order);
      if (kind !== "move") {
        conv._account._setFavorite(conv._token, kind === "add").catch(e => console.error("nctalk: favourite", e));
      }
    },
    { signal },
  );
  list.addEventListener("dragend", endDrag, { signal });

  setupListMenu(win, signal);
  setupParticipantMenu(win, signal);
}

/** "Add to favourites" in Thunderbird's menu of the conversation list. */
function setupListMenu(win, signal) {
  const doc = win.document;
  const menu = doc.getElementById("buddyListContextMenu");
  if (!menu) {
    return;
  }
  const sep = doc.createXULElement("menuseparator");
  sep.id = "nctalk-fav-sep";
  const item = doc.createXULElement("menuitem");
  item.id = "nctalk-fav-item";
  menu.append(sep, item);
  let target = null;
  menu.addEventListener(
    "popupshowing",
    event => {
      if (event.target !== menu) {
        return;
      }
      const c = talkConvOf(menu.triggerNode?.closest?.(ITEM_SELECTOR)?.conv);
      target = c && !c._threadId && c._account.canFavorite?.() ? c : null;
      sep.hidden = item.hidden = !target;
      if (target) {
        item.setAttribute("label", target._room?.isFavorite ? "Remove from favourites" : "Add to favourites");
      }
    },
    { signal },
  );
  item.addEventListener("command", () => target && toggleFavorite(target), { signal });
}

/** The add-on's menu on a person in the participants pane: their one-to-one chat as a favourite. */
function setupParticipantMenu(win, signal) {
  const doc = win.document;
  const nicklist = doc.getElementById("nicklist");
  if (!nicklist) {
    return;
  }
  let target = null; // {account, userId, label, on}
  const menu = doc.createXULElement("menupopup");
  menu.id = "nctalk-participant-menu";
  const item = doc.createXULElement("menuitem");
  menu.append(item);
  item.addEventListener(
    "command",
    () => {
      const t = target;
      const room = t?.on && t.account._directRoomOf(t.userId);
      if (room) {
        forgetPlace(roomKeyOf(t.account, room.token), 0); // to the top of a custom order
      }
      t?.account._favoritePerson(t.userId, t.label, t.on).catch(e => console.error("nctalk: favourite", e));
    },
    { signal },
  );
  (doc.getElementById("mainPopupSet") || doc.documentElement).append(menu);
  nicklist.addEventListener(
    "contextmenu",
    event => {
      const buddy = event.target?.closest?.("richlistitem")?.chatBuddy?.wrappedJSObject;
      const account = buddy?._account;
      if (!account?.canFavorite?.()) {
        return; // Thunderbird's menu
      }
      const [actorType, actorId] = buddy._name.includes("/") ? buddy._name.split(/\/(.*)/s) : ["users", buddy._name];
      if (actorType !== "users" || !actorId || String(actorId).toLowerCase() === String(account._myId).toLowerCase()) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const on = !account._directRoomOf(actorId)?.isFavorite;
      const label = buddy.alias || actorId;
      target = { account, userId: actorId, label, on };
      // The name in the label: the user sees which person they clicked.
      item.setAttribute("label", on ? `Add ${label} to favourites` : `Remove ${label} from favourites`);
      menu.openPopupAtScreen(event.screenX, event.screenY, true, event);
    },
    { capture: true, signal },
  );
}
