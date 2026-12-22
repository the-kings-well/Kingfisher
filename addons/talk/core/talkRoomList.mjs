/*
 * The conversation list of the Talk page: which rooms it shows, its sections (★ Favourites, Direct messages,
 * Groups), the sort order of each section, your own order, and the collapsed sections. Data only: app/list.mjs
 * draws it.
 *
 * - Sort order of a section: "recent" (the newest message first), "name", or "custom" (the order that you drag the
 *   rooms into). Direct messages sort by "recent" by default, the others by name. The note to self comes first in
 *   its section.
 * - A drag moves a room in its section (the section then uses the custom order), into ★ Favourites (adds the
 *   favourite), or out of it into the room's own section (removes the favourite).
 * - The state (collapsed sections, sort orders, custom orders, the widths of the list and of the participants pane)
 *   is saved with store.save(state).
 */
import { ROOM_TYPE as T } from "./talkApi.mjs";
import { roomName } from "./talkMessageTree.mjs";
import { isOneToOne } from "./talkSync.mjs";

export const SECTIONS = ["★ Favourites", "Direct messages", "Groups", "Other chats"];
export const SORT_MODES = [
  ["recent", "Sort by recent activity"],
  ["name", "Sort by name"],
  ["custom", "Custom order"],
];
const SORT_DEFAULT = { 1: "recent" };
const ORDER_MAX = 500; // tokens for each section

/** The section of a room without its favourite mark: Direct messages (1) or Groups (2). */
export function ownRank(room) {
  return isOneToOne(room?.type) || room?.type === T.NOTE_TO_SELF ? 1 : 2;
}

/** The section of a room: 0 favourites, 1 direct messages, 2 groups. */
export function rankOf(room) {
  return room?.isFavorite ? 0 : ownRank(room);
}

/**
 * May a room from section fromRank go to section toRank? canFavorite: the server can change favourites.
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
 * The room before which a dropped room goes (null: at the end). order: the tokens of the section; target: the token
 * under the pointer; after: the pointer is in the lower half of it.
 */
export function dropBefore(order, target, after, dragged) {
  const i = order.indexOf(target);
  let before = i < 0 ? null : after ? (order[i + 1] ?? null) : target;
  if (before === dragged) {
    before = order[order.indexOf(dragged) + 1] ?? null; // just before itself: no move
  }
  return before;
}

function cleanState(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const collapsed = Array.isArray(s.collapsed) ? s.collapsed.filter(Number.isInteger) : [];
  const sort = {};
  for (const [rank, mode] of Object.entries(s.sort && typeof s.sort === "object" ? s.sort : {})) {
    if (SORT_MODES.some(([m]) => m === mode)) {
      sort[rank] = mode;
    }
  }
  const order = {};
  for (const [rank, tokens] of Object.entries(s.order && typeof s.order === "object" ? s.order : {})) {
    if (Array.isArray(tokens)) {
      order[rank] = tokens.filter(t => typeof t === "string").slice(0, ORDER_MAX);
    }
  }
  const width = Number.isFinite(s.width) ? s.width : 0;
  const paneWidth = Number.isFinite(s.paneWidth) ? s.paneWidth : 0;
  return { collapsed, sort, order, width, paneWidth };
}

export class RoomList {
  #state;
  #store;
  #index = new Map(); // rank -> Map(token -> place from 1)

  /** store: {load(), save(state)}. */
  constructor(store) {
    this.#store = store;
    this.#state = cleanState(store.load());
  }

  #save() {
    this.#store.save(structuredClone(this.#state));
  }

  /** The width of the list (px) that you set with the splitter, or 0. */
  get width() {
    return this.#state.width;
  }

  set width(px) {
    this.#state.width = Math.round(px);
    this.#save();
  }

  /** The width of the participants pane (px) that you set with its splitter, or 0. */
  get paneWidth() {
    return this.#state.paneWidth;
  }

  set paneWidth(px) {
    this.#state.paneWidth = Math.round(px);
    this.#save();
  }

  /** Forget the order and the sections of the conversations. The widths stay. */
  reset() {
    this.#index.clear();
    this.#state = cleanState({ width: this.width, paneWidth: this.paneWidth });
    this.#save();
  }

  isCollapsed(rank) {
    return this.#state.collapsed.includes(rank);
  }

  toggle(rank) {
    const c = this.#state.collapsed;
    this.#state.collapsed = c.includes(rank) ? c.filter(r => r !== rank) : [...c, rank];
    this.#save();
  }

  sortModeOf(rank) {
    const m = this.#state.sort[rank] || SORT_DEFAULT[rank];
    return SORT_MODES.some(([k]) => k === m) ? m : "name";
  }

  #placeOf(rank, token) {
    let m = this.#index.get(rank);
    if (!m) {
      m = new Map((this.#state.order[rank] || []).map((t, i) => [t, i + 1]));
      this.#index.set(rank, m);
    }
    return m.get(token) || 0;
  }

  #setOrder(rank, tokens) {
    this.#state.order[rank] = [...new Set(tokens)].slice(0, ORDER_MAX);
    this.#index.delete(rank);
  }

  /** Change the sort order of a section. shown: the tokens of the section in the order of the list now. */
  setSortMode(rank, mode, shown) {
    if (!SORT_MODES.some(([k]) => k === mode) || this.sortModeOf(rank) === mode) {
      return;
    }
    if (mode === "custom" && !this.#state.order[rank]?.length) {
      this.#setOrder(rank, shown); // the first custom order is the order that you see now: nothing moves
    }
    this.#state.sort[rank] = mode;
    this.#save();
  }

  /**
   * Put a room into section toRank, before the room `before` (null: at the end). The section then uses the custom
   * order. order: the tokens of the section as the list shows them now.
   */
  move(token, toRank, before, order) {
    for (const rank of Object.keys(this.#state.order)) {
      if (Number(rank) !== toRank) {
        this.#forget(token, Number(rank)); // a room has its place in one section only
      }
    }
    const tokens = order.filter(t => t !== token);
    const at = before ? tokens.indexOf(before) : -1;
    tokens.splice(at < 0 ? tokens.length : at, 0, token);
    this.#setOrder(toRank, tokens);
    this.#state.sort[toRank] = "custom";
    this.#save();
  }

  #forget(token, rank) {
    if (this.#state.order[rank]?.includes(token)) {
      this.#setOrder(
        rank,
        this.#state.order[rank].filter(t => t !== token),
      );
    }
  }

  /** Remove a room from the custom order of a section: it then comes to the top as a new room. */
  forget(token, rank) {
    this.#forget(token, rank);
    this.#save();
  }

  /** The sort key of a room. activity(room): the time (s) of its newest message. */
  sortKey(room, activity) {
    const rank = rankOf(room);
    const mode = this.sortModeOf(rank);
    // "custom": the place in the saved order. 0 (not in it): a new room, at the top of its section.
    const custom = mode === "custom" ? this.#placeOf(rank, room.token) : 0;
    const byTime = mode === "recent" || (mode === "custom" && !custom);
    return {
      rank,
      custom,
      pin: room.type === T.NOTE_TO_SELF ? 0 : 1,
      recent: byTime ? activity(room) || 0 : 0,
      name: roomName(room).toLowerCase() + "\u0001" + room.token,
    };
  }

  /**
   * The list: the rooms in sections, in order.
   * @returns {{rank, collapsed, unread, rooms: object[]}[]} unread: the rooms of the section with unread messages
   */
  sections(rooms, activity) {
    const keyed = rooms.map(room => ({ room, k: this.sortKey(room, activity) }));
    keyed.sort((a, b) => compareKeys(a.k, b.k));
    const out = [];
    for (const { room, k } of keyed) {
      let section = out[out.length - 1];
      if (section?.rank !== k.rank) {
        section = { rank: k.rank, collapsed: this.isCollapsed(k.rank), unread: 0, rooms: [] };
        out.push(section);
      }
      section.rooms.push(room);
      if (Number(room.unreadMessages) > 0) {
        section.unread++;
      }
    }
    return out;
  }
}

export function compareKeys(a, b) {
  return (
    a.rank - b.rank ||
    a.custom - b.custom ||
    a.pin - b.pin ||
    b.recent - a.recent || // newest first
    a.name.localeCompare(b.name)
  );
}

/** The text of a section header: "▾ Groups", or "▸ Groups · 2 unread" when it is collapsed. */
export function sectionLabel(section) {
  const mark = section.collapsed ? "▸" : "▾";
  const unread = section.collapsed && section.unread ? ` · ${section.unread} unread` : "";
  return `${mark} ${SECTIONS[section.rank]}${unread}`;
}
