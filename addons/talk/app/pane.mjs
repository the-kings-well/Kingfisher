/*
 * The participants pane at the right of a group conversation, as in the Chat tab: the group name, the next meeting,
 * "Participants: n" and the people with their picture and Nextcloud status. A one-to-one conversation and the note
 * to self have no pane. The splitter at its left sets its width.
 *
 * - The meeting card (core/talkEvents.mjs, texts in core/talkCard.mjs) has no buttons. Its menu has "Open in
 *   Calendar". After the start it shows "Now". The relative time and the next request follow a 30 s timer.
 * - A click on a person does nothing. The menu of a person adds your one-to-one conversation with them to your
 *   favourites, or removes it.
 */
import { ROOM_TYPE as T } from "../core/talkApi.mjs";
import { hasMeetings, meetingTitle, meetingWhen } from "../core/talkCard.mjs";
import { roomName } from "../core/talkMessageTree.mjs";
import { paneRows } from "../core/talkPeople.mjs";
import { presenceTitle } from "../core/talkStatus.mjs";
import { isOneToOne, sameId } from "../core/talkSync.mjs";
import { h } from "./dom.mjs";
import { initials } from "./list.mjs";

const TICK_MS = 30 * 1000;
const PRESENCE = { online: "online", away: "away", busy: "busy", dnd: "dnd" };
const WIDTH_MIN = 150;
const WIDTH_MAX_PART = 0.5; // of the page width

/** True for a room with a participants pane: not a one-to-one room and not the note to self. */
export function hasPane(room) {
  return !!room && !isOneToOne(room.type) && room.type !== T.NOTE_TO_SELF;
}

/** The name above the participants: "Team", or "Team › 🧵 Thread" for a thread. */
export function paneTitle(conv, room) {
  const name = roomName(room);
  return conv.threadId ? `${name} › 🧵 ${conv.threadTitle}` : name;
}

export class ParticipantsPane {
  #els;
  #session;
  #roomList;
  #menu;
  #openLink;
  #conv = null;
  #rows = new Map(); // participant name -> row element
  #link = ""; // the calendar link of the meeting card
  #timer = null;

  /**
   * els: {pane, splitter, title, meeting, count, list}. openLink(url): opens a link in the browser. track(off):
   * removes the handlers when the page closes.
   */
  constructor({ els, session, roomList, menu, openLink, track }) {
    this.#els = els;
    this.#session = session;
    this.#roomList = roomList;
    this.#menu = menu;
    this.#openLink = openLink;
    track(session.on("participants", token => token === this.#conv?.token && this.#people()));
    track(session.on("rooms", () => this.#conv && this.update()));
    els.list.addEventListener("contextmenu", e => this.#personMenu(e));
    els.meeting.addEventListener("contextmenu", e => this.#meetingMenu(e));
    els.pane.addEventListener("contextmenu", e => {
      if (!e.defaultPrevented && !e.target.closest("#participants, #meeting")) {
        menu.open(e, []);
      }
    });
    this.#setupSplitter();
  }

  /** Show the pane of a conversation (none for a one-to-one room). */
  show(conv) {
    this.#conv = conv;
    for (const row of this.#rows.values()) {
      row.remove();
    }
    this.#rows.clear();
    this.update();
    clearInterval(this.#timer);
    this.#timer = setInterval(() => this.#meeting(), TICK_MS);
  }

  hide() {
    this.#conv = null;
    clearInterval(this.#timer);
    this.#timer = null;
    this.#els.pane.hidden = true;
    this.#els.splitter.hidden = true;
  }

  /** Draw the pane again: the title, the meeting card and the people. */
  update() {
    const room = this.#conv && this.#session.rooms.get(this.#conv.token);
    const shown = hasPane(room);
    this.#els.pane.hidden = !shown;
    this.#els.splitter.hidden = !shown;
    if (!shown) {
      return;
    }
    const title = paneTitle(this.#conv, room);
    if (this.#els.title.textContent !== title) {
      this.#els.title.textContent = title;
      this.#els.title.title = title;
    }
    this.#meeting();
    this.#people();
  }

  // --- the next meeting ---

  #meeting() {
    const conv = this.#conv;
    const room = conv && this.#session.rooms.get(conv.token);
    const card = this.#els.meeting;
    const events = this.#session.events;
    if (!hasMeetings(room) || !events) {
      card.hidden = true;
      return;
    }
    events.refresh(conv.token, () => conv === this.#conv && this.#meeting());
    const event = events.cached(conv.token);
    if (!event) {
      card.hidden = true;
      return;
    }
    const when = meetingWhen(event.start);
    const title = event.summary || "Meeting";
    const titleEl = card.querySelector(".meeting-title");
    const whenEl = card.querySelector(".meeting-when");
    if (titleEl.textContent !== title) {
      titleEl.textContent = title;
    }
    if (whenEl.textContent !== when.text) {
      whenEl.textContent = when.text;
    }
    card.title = meetingTitle(event);
    card.classList.toggle("now", when.now);
    this.#link = event.link || "";
    card.hidden = false;
  }

  #meetingMenu(e) {
    const link = this.#link;
    this.#menu.open(e, link ? [{ id: "calendar", title: "Open in Calendar", run: () => this.#openLink(link) }] : []);
  }

  // --- the people ---

  #people() {
    const list = this.#conv && this.#session.participantsOf(this.#conv.token);
    const rows = paneRows(list);
    this.#els.count.textContent = list ? String(rows.length) : "";
    const keep = new Set(rows.map(r => r.name));
    for (const [name, row] of this.#rows) {
      if (!keep.has(name)) {
        row.remove();
        this.#rows.delete(name);
      }
    }
    let at = this.#els.list.firstElementChild;
    for (const p of rows) {
      const row = this.#row(p);
      if (row !== at) {
        this.#els.list.insertBefore(row, at);
      } else {
        at = at.nextElementSibling;
      }
    }
  }

  #row(p) {
    let row = this.#rows.get(p.name);
    if (!row) {
      const av = h("span", { class: "nctalk-avatar" }, [initials(p.alias)]);
      row = h("div", { class: "participant", role: "listitem" }, [av, h("span", { class: "name" })]);
      this.#rows.set(p.name, row);
      this.#session.images
        ?.userAvatar(p.actorType, p.actorId)
        .then(url => av.append(h("img", { alt: "", src: url })))
        .catch(() => {});
    }
    row.dataset.name = p.name;
    row.dataset.actorType = p.actorType;
    row.dataset.actorId = p.actorId;
    const name = row.querySelector(".name");
    if (name.textContent !== p.alias) {
      name.textContent = p.alias;
      name.title = p.alias;
    }
    const presence = p.status ? PRESENCE[p.status] || "offline" : "";
    let dot = row.querySelector(".nctalk-presence");
    if (presence && !dot) {
      dot = h("span", { class: "nctalk-presence" });
      row.append(dot);
    }
    if (dot) {
      dot.hidden = !presence;
      dot.dataset.status = presence;
      dot.title = presence ? presenceTitle(presence, p.statusIcon, p.statusMessage) : "";
    }
    return row;
  }

  /** The menu of a person: "Add Alex Example to favourites" (users only, not you). */
  #personMenu(e) {
    const row = e.target.closest(".participant");
    const session = this.#session;
    const { actorType, actorId } = row?.dataset || {};
    if (!row || actorType !== "users" || !actorId || sameId(actorId, session.myId) || !session.canFavorite()) {
      this.#menu.open(e, []);
      return;
    }
    const label = row.querySelector(".name").textContent;
    const on = !session.directRoomOf(actorId)?.isFavorite;
    const conv = this.#conv;
    this.#menu.open(e, [
      {
        id: on ? "fav-add" : "fav-remove",
        // The name in the title: you see which person you clicked.
        title: on ? `Add ${label} to favourites` : `Remove ${label} from favourites`,
        run: () => {
          const room = session.directRoomOf(actorId);
          if (on && room) {
            this.#roomList.forget(room.token, 0); // to the top of a custom order
          }
          return session.favoritePerson(actorId, label, on, conv);
        },
      },
    ]);
  }

  // --- the width ---

  #setWidth(px) {
    const max = Math.max(WIDTH_MIN, window.innerWidth * WIDTH_MAX_PART);
    const width = Math.round(Math.min(Math.max(px, WIDTH_MIN), max));
    document.body.style.setProperty("--pane-width", `${width}px`);
    return width;
  }

  #setupSplitter() {
    const { splitter, pane } = this.#els;
    if (this.#roomList.paneWidth) {
      this.#setWidth(this.#roomList.paneWidth);
    }
    splitter.addEventListener("pointerdown", e => {
      if (e.button !== 0) {
        return;
      }
      e.preventDefault();
      splitter.setPointerCapture(e.pointerId);
      splitter.classList.add("dragging");
      const start = e.clientX;
      const from = pane.getBoundingClientRect().width;
      let width = from;
      const move = ev => (width = this.#setWidth(from - (ev.clientX - start)));
      splitter.addEventListener("pointermove", move);
      splitter.addEventListener(
        "pointerup",
        () => {
          splitter.removeEventListener("pointermove", move);
          splitter.classList.remove("dragging");
          if (width !== from) {
            this.#roomList.paneWidth = width;
          }
        },
        { once: true },
      );
    });
  }
}
