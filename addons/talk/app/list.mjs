/*
 * The conversation list of the Talk page: the sections (★ Favourites, Direct messages, Groups) with their headers,
 * a row for each room, the selection, the keyboard, drag and drop, and the menus of the rows and headers. The order
 * and the saved state come from core/talkRoomList.mjs.
 *
 * - A click opens a conversation (not the mousedown: a drag does not open it). Up and Down select the next row and
 *   open it; Home and End the first and the last row.
 * - A click on a header collapses or expands its section. Its menu sets the sort order of the section.
 * - Drag a row to a new place in its section, into ★ Favourites, or out of it into the room's own section. Without
 *   favourites, a drop zone above the list adds the first one.
 * - The open threads of a room are rows under it (🧵 and the thread title, the count of new replies). They move with
 *   their room and are not dragged.
 */
import { ROOM_TYPE as T } from "../core/talkApi.mjs";
import { SORT_MODES, dropBefore, dropKind, rankOf, sectionLabel } from "../core/talkRoomList.mjs";
import { roomName } from "../core/talkMessageTree.mjs";
import { h } from "./dom.mjs";

const PRESENCE = { online: "online", away: "away", busy: "busy", dnd: "dnd" };
const PRESENCE_LABELS = { online: "Online", away: "Away", busy: "Busy", dnd: "Do not disturb", offline: "Offline" };
const DIRECT = new Set([T.ONE_TO_ONE, T.FORMER_ONE_TO_ONE]);
const MIME = "application/x-kingfisher-room";

/** "AE" for "Alex Example", "PR" for "Project". */
export function initials(name) {
  const words = String(name || "?")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] || "?").slice(0, 2);
  return letters.toUpperCase();
}

/** "Busy · 📅 In a meeting": the tooltip of a presence dot. */
export function presenceTitle(presence, icon, message) {
  const msg = [icon, message].filter(Boolean).join(" ");
  return [PRESENCE_LABELS[presence] || presence, msg].filter(Boolean).join(" · ");
}

const kindOf = room => (room.type === T.NOTE_TO_SELF ? "note" : DIRECT.has(room.type) ? "direct" : "group");

export class ConversationList {
  #el;
  #session;
  #rooms; // core RoomList
  #menu;
  #onOpen;
  #rows = new Map(); // key (a room token, or "token/threadId") -> row element
  #heads = new Map(); // rank -> header element
  #sections = []; // the last result of RoomList.sections()
  #selected = null;
  #drag = null; // {token, room, fromRank}

  /**
   * el: the #list element. onOpen(key, click): open the conversation (a room token, or the key of a thread); click:
   * with the mouse (not the keyboard).
   */
  constructor({ el, session, roomList, menu, onOpen }) {
    this.#el = el;
    this.#session = session;
    this.#rooms = roomList;
    this.#menu = menu;
    this.#onOpen = onOpen;
    el.addEventListener("click", e => this.#click(e));
    el.addEventListener("keydown", e => this.#key(e));
    el.addEventListener("contextmenu", e => this.#contextMenu(e));
    el.addEventListener("dragstart", e => this.#dragStart(e));
    el.addEventListener("dragover", e => this.#dragOver(e));
    el.addEventListener("drop", e => this.#drop(e));
    el.addEventListener("dragend", () => this.#endDrag());
  }

  get selected() {
    return this.#selected;
  }

  /** The room tokens of a section as the list shows them. */
  #shown(rank) {
    return this.#sections.find(s => s.rank === rank)?.rooms.map(r => r.token) || [];
  }

  /** Draw the list again from the rooms of the session. */
  update() {
    const session = this.#session;
    this.#sections = this.#rooms.sections(session.listRooms(), room => session.activityOf(room));
    const keep = new Set();
    const nodes = [];
    for (const section of this.#sections) {
      nodes.push(this.#head(section));
      for (const room of section.rooms) {
        const row = this.#row(room);
        row.hidden = section.collapsed;
        keep.add(room.token);
        nodes.push(row);
        for (const conv of session.threadsOf(room.token)) {
          const t = this.#threadRow(conv, rankOf(room));
          t.hidden = section.collapsed;
          keep.add(conv.key);
          nodes.push(t);
        }
      }
    }
    for (const [key, row] of this.#rows) {
      if (!keep.has(key)) {
        row.remove();
        this.#rows.delete(key);
      }
    }
    for (const [rank, head] of this.#heads) {
      if (!this.#sections.some(s => s.rank === rank)) {
        head.remove();
        this.#heads.delete(rank);
      }
    }
    // Move only what is not in place: the rows keep their focus, hover and drag state.
    let at = this.#el.firstElementChild;
    for (const node of nodes) {
      if (node !== at) {
        this.#el.insertBefore(node, at);
      } else {
        at = at.nextElementSibling;
      }
    }
    if (this.#selected && !this.#rows.has(this.#selected)) {
      this.#selected = null;
    }
  }

  #head(section) {
    let head = this.#heads.get(section.rank);
    if (!head) {
      head = h("div", { class: "section-head", "data-rank": section.rank }, [h("span", { class: "label" })]);
      this.#heads.set(section.rank, head);
    }
    const label = sectionLabel(section);
    if (head.firstChild.textContent !== label) {
      head.firstChild.textContent = label;
    }
    head.firstChild.setAttribute("aria-expanded", String(!section.collapsed));
    return head;
  }

  #row(room) {
    let row = this.#rows.get(room.token);
    if (!row) {
      row = h("div", { class: "item", role: "option", draggable: "true", id: `room-${room.token}` }, [
        h("span", { class: "box-line" }),
        h("span", { class: "close-space" }),
        h("span", { class: "icon" }, [h("span", { class: "nctalk-avatar" })]),
        h("span", { class: "names" }, [h("span", { class: "name" })]),
      ]);
      row.dataset.token = room.token;
      row.dataset.key = room.token;
      this.#rows.set(room.token, row);
    }
    const unread = Number(room.unreadMessages) || 0;
    const selected = room.token === this.#selected;
    row.classList.toggle("unread", unread > 0);
    row.classList.toggle("selected", selected);
    row.setAttribute("aria-selected", String(selected));
    row.dataset.rank = rankOf(room);
    this.#names(row, room, unread);
    this.#avatar(row, room);
    return row;
  }

  /** The row of a thread conversation, under its room. */
  #threadRow(conv, rank) {
    let row = this.#rows.get(conv.key);
    if (!row) {
      const av = h("span", { class: "nctalk-avatar", "data-kind": "thread", "data-label": "🧵" }, ["🧵"]);
      row = h("div", { class: "item thread", role: "option", id: `thread-${conv.token}-${conv.threadId}` }, [
        h("span", { class: "box-line" }),
        h("span", { class: "close-space" }),
        h("span", { class: "icon" }, [av]),
        h("span", { class: "names" }, [h("span", { class: "name" })]),
      ]);
      row.dataset.token = conv.token;
      row.dataset.key = conv.key;
      this.#rows.set(conv.key, row);
    }
    const unread = conv.unseen;
    const selected = conv.key === this.#selected;
    row.classList.toggle("unread", unread > 0);
    row.classList.toggle("selected", selected);
    row.setAttribute("aria-selected", String(selected));
    row.dataset.rank = rank;
    this.#setName(row, conv.threadTitle, unread);
    return row;
  }

  #names(row, room, unread) {
    const box = this.#setName(row, this.#session.titleOf(room, roomName(room)), unread);
    this.#statusLine(row, room, box);
  }

  /** The name and the unread count of a row. Returns the .names element. */
  #setName(row, title, unread) {
    const box = row.querySelector(".names");
    const name = box.querySelector(".name");
    if (name.textContent !== title) {
      name.textContent = title;
    }
    let count = box.querySelector(".unread-count");
    if (unread > 0 && !count) {
      count = h("span", { class: "unread-count" });
      name.after(count);
    }
    if (count) {
      count.hidden = !unread;
      count.textContent = String(unread);
    }
    return box;
  }

  #statusLine(row, room, box) {
    // Direct messages: the status message of the partner as a second line.
    const line = kindOf(room) === "direct" ? [room.statusIcon, room.statusMessage].filter(Boolean).join(" ") : "";
    let el = box.querySelector(".status-line");
    if (line && !el) {
      el = h("span", { class: "status-line" });
      box.append(el);
    }
    if (el) {
      el.hidden = !line;
      if (el.textContent !== line) {
        el.textContent = line;
      }
    }
    row.classList.toggle("has-status", !!line);
  }

  #avatar(row, room) {
    const icon = row.querySelector(".icon");
    const av = icon.querySelector(".nctalk-avatar");
    const kind = kindOf(room);
    const label = kind === "note" ? "📝" : initials(roomName(room));
    if (av.dataset.label !== label) {
      av.dataset.label = label;
      if (av.firstChild?.nodeType === Node.TEXT_NODE) {
        av.firstChild.data = label;
      } else {
        av.prepend(label);
      }
    }
    av.dataset.kind = kind;
    // The real picture: one request for each version of it. Talk's generated pictures (SVG) keep the initials.
    const ver = `${room.token}:${room.avatarVersion || ""}`;
    const images = this.#session.images;
    if (kind !== "note" && images && this.#session.connected && av.dataset.ver !== ver) {
      av.dataset.ver = ver;
      images
        .roomAvatar(room.token)
        .then(url => {
          let img = av.querySelector("img");
          if (!img) {
            img = h("img", { alt: "" });
            av.append(img);
          }
          img.src = url;
        })
        .catch(() => {});
    }
    const presence = kind === "direct" ? PRESENCE[room.status] || "offline" : "";
    let dot = icon.querySelector(".nctalk-presence");
    if (presence && !dot) {
      dot = h("span", { class: "nctalk-presence" });
      icon.append(dot);
    }
    if (dot) {
      dot.hidden = !presence;
      dot.dataset.status = presence;
      dot.title = presence ? presenceTitle(presence, room.statusIcon, room.statusMessage) : "";
    }
  }

  /** Select the row of a conversation (its key; null: none). The section of the row opens. False: no such row. */
  select(key) {
    if (key && !this.#rows.has(key)) {
      return false;
    }
    const old = this.#rows.get(this.#selected);
    old?.classList.remove("selected");
    old?.setAttribute("aria-selected", "false");
    this.#selected = key;
    const row = this.#rows.get(key);
    if (!row) {
      this.#el.removeAttribute("aria-activedescendant");
      return true;
    }
    const rank = Number(row.dataset.rank);
    if (this.#rooms.isCollapsed(rank)) {
      this.#rooms.toggle(rank);
      this.update();
    }
    row.classList.add("selected");
    row.setAttribute("aria-selected", "true");
    this.#el.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView({ block: "nearest" });
    return true;
  }

  focus() {
    this.#el.focus();
  }

  #click(e) {
    if (e.button !== 0) {
      return;
    }
    const head = e.target.closest(".section-head > .label");
    if (head) {
      this.#rooms.toggle(Number(head.parentNode.dataset.rank));
      this.update();
      return;
    }
    const row = e.target.closest(".item");
    if (row) {
      this.#el.focus();
      this.#onOpen(row.dataset.key, true);
    }
  }

  #key(e) {
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) {
      return;
    }
    const rows = [...this.#el.querySelectorAll(".item:not([hidden])")];
    const at = rows.findIndex(r => r.dataset.key === this.#selected);
    const next = {
      ArrowDown: Math.min(at + 1, rows.length - 1),
      ArrowUp: at < 0 ? rows.length - 1 : Math.max(at - 1, 0),
      Home: 0,
      End: rows.length - 1,
    }[e.key];
    if (next === undefined || !rows[next]) {
      return;
    }
    e.preventDefault();
    if (next !== at) {
      this.#onOpen(rows[next].dataset.key, false);
    }
  }

  // --- menus ---

  #contextMenu(e) {
    const head = e.target.closest(".section-head");
    if (head) {
      const rank = Number(head.dataset.rank);
      const mode = this.#rooms.sortModeOf(rank);
      const items = SORT_MODES.map(([m, title]) => ({
        id: `sort-${m}`,
        title,
        checked: m === mode,
        run: () => {
          this.#rooms.setSortMode(rank, m, this.#shown(rank));
          this.update();
        },
      }));
      this.#menu.open(e, items);
      return;
    }
    const row = e.target.closest(".item:not(.thread)");
    const room = row && this.#session.rooms.get(row.dataset.token);
    const items = [];
    if (room && this.#session.canFavorite()) {
      const on = !room.isFavorite;
      items.push({
        id: on ? "fav-add" : "fav-remove",
        title: on ? "Add to favourites" : "Remove from favourites",
        run: () => this.#setFavorite(room, on),
      });
    }
    this.#menu.open(e, items);
  }

  /** Add or remove a favourite from the menu. A new favourite in a custom order goes to the top of ★ Favourites. */
  #setFavorite(room, on) {
    if (on) {
      this.#rooms.forget(room.token, 0);
    }
    this.#session.setFavorite(room.token, on).catch(() => {});
  }

  // --- drag and drop ---

  #zone() {
    return document.getElementById("favDrop");
  }

  #endDrag() {
    this.#drag = null;
    for (const el of this.#el.querySelectorAll(".dragging, [data-drop]")) {
      el.classList.remove("dragging");
      delete el.dataset.drop;
    }
    this.#zone()?.remove();
  }

  #dragStart(e) {
    const row = e.target.closest?.(".item:not(.thread)");
    const room = row && this.#session.rooms.get(row.dataset.token);
    if (!room) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData(MIME, room.token);
    e.dataTransfer.effectAllowed = "move";
    this.#drag = { token: room.token, room, fromRank: rankOf(room) };
    row.classList.add("dragging");
    if (this.#session.canFavorite() && this.#drag.fromRank !== 0) {
      this.#showZone();
    }
  }

  /** No ★ Favourites section yet: during a drag, a drop zone above the list. */
  #showZone() {
    if (this.#sections.some(s => s.rank === 0) || this.#zone()) {
      return;
    }
    const zone = h("div", { id: "favDrop" }, ["★ Drop here to add to favourites"]);
    zone.addEventListener("dragover", e => {
      if (this.#drag && this.#drag.fromRank !== 0) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        zone.classList.add("over");
      }
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("over"));
    zone.addEventListener("drop", e => {
      if (!this.#drag) {
        return;
      }
      e.preventDefault();
      const { room } = this.#drag;
      this.#endDrag();
      this.#rooms.move(room.token, 0, null, []);
      this.#session.setFavorite(room.token, true).catch(() => {});
    });
    this.#el.before(zone);
  }

  /** The place under the pointer: {row, token, rank, after}, or null. */
  #placeAt(e) {
    const head = e.target.closest?.(".section-head");
    if (head) {
      // A header: the top of its section (a collapsed section has no rows to point at).
      const rank = Number(head.dataset.rank);
      const first = this.#shown(rank)[0];
      return first ? { row: this.#rows.get(first), token: first, rank, after: false } : null;
    }
    let row = e.target.closest?.(".item");
    if (!row) {
      return null;
    }
    const token = row.dataset.token;
    const rect = row.getBoundingClientRect();
    // A room and its threads are one block: "after" is below its last thread. A thread row is always "after".
    const after = row.classList.contains("thread") || e.clientY > rect.top + rect.height / 2;
    if (after) {
      row = [...this.#el.querySelectorAll(".item")].filter(r => r.dataset.token === token).at(-1);
    }
    return { row, token, rank: Number(row.dataset.rank), after };
  }

  #kind(place) {
    return this.#drag && place
      ? dropKind(this.#drag.fromRank, place.rank, this.#drag.room, this.#session.canFavorite())
      : "";
  }

  #dragOver(e) {
    if (!this.#drag) {
      return; // files and other drags: not ours
    }
    const place = this.#placeAt(e);
    for (const el of this.#el.querySelectorAll("[data-drop]")) {
      if (el !== place?.row) {
        delete el.dataset.drop;
      }
    }
    if (!this.#kind(place)) {
      return; // the cursor shows that you cannot drop here
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    place.row.dataset.drop = place.after && !place.row.hidden ? "after" : "before";
  }

  #drop(e) {
    const place = this.#placeAt(e);
    const kind = this.#kind(place);
    if (!kind) {
      return;
    }
    e.preventDefault();
    const { token } = this.#drag;
    this.#endDrag();
    const order = this.#shown(place.rank);
    this.#rooms.move(token, place.rank, dropBefore(order, place.token, place.after, token), order);
    if (kind === "move") {
      this.update();
    } else {
      this.#session.setFavorite(token, kind === "add").catch(() => {});
    }
  }
}
