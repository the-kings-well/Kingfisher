/*
 * The chat card: when the mouse rests on a row of the conversation list, a card shows the details of the
 * conversation, with the look of Thunderbird's chat tooltip. A one-to-one conversation shows the status of the
 * other person, a group its members, a running call and the next meeting; all show the last message and the unread
 * messages. The texts come from core/talkCard.mjs, from the data in memory: no request to the server.
 *
 * The card goes away when the mouse leaves the row, at a click, a key, or a scroll.
 */
import { cardFor } from "../core/talkCard.mjs";
import { h } from "./dom.mjs";

const SHOW_MS = 500; // Gecko's tooltip delay (ui.tooltipDelay)
const BELOW_CURSOR = 21; // px: the tooltip of Gecko starts under the mouse pointer
const MARGIN = 2;

const STATUS_ICONS = {
  available: "status-online",
  away: "status-away",
  unavailable: "status-away",
  offline: "status-offline",
  chat: "status-chat",
};

export class ChatCard {
  #session;
  #card;
  #timer = null;
  #shown = null; // the row of the card that shows
  #at = { x: 0, y: 0 };

  constructor({ list, session }) {
    this.#session = session;
    this.#card = h("div", { id: "chatCard", role: "tooltip", hidden: true });
    document.body.append(this.#card);
    list.addEventListener("mousemove", e => this.#move(e));
    list.addEventListener("mouseleave", () => this.hide());
    for (const type of ["mousedown", "keydown", "wheel", "scroll", "dragstart"]) {
      list.addEventListener(type, () => this.hide(), { passive: true });
    }
    window.addEventListener("blur", () => this.hide());
  }

  #move(e) {
    const row = e.target.closest?.(".item");
    if (row && row === this.#shown) {
      return; // the card stays while the mouse moves on its row
    }
    this.hide();
    this.#at = { x: e.clientX, y: e.clientY };
    if (row) {
      this.#timer = setTimeout(() => this.show(row, this.#at), SHOW_MS);
    }
  }

  hide() {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#shown = null;
    this.#card.hidden = true;
  }

  /** Show the card of a row at a place of the page (x, y: the mouse pointer). */
  show(row, { x, y }) {
    const key = row.dataset.key;
    const token = row.dataset.token;
    const session = this.#session;
    const room = session.rooms.get(token);
    if (!room || !row.isConnected) {
      return;
    }
    const conv = key !== token ? session.conversation(key) : null;
    const card = cardFor(room, {
      thread: conv ? conv.threadTitle || "Thread" : "",
      partList: session.participantsOf(token) || null,
      event: session.events?.cached(token) || null,
      myId: session.myId,
    });
    this.#fill(row, room, conv, card);
    this.#shown = row;
    this.#place(x, y);
  }

  #fill(row, room, thread, card) {
    const name = row.querySelector(".name")?.textContent || "";
    const icon = h("img", { class: "card-user-icon", alt: "" });
    if (!thread) {
      this.#session.images
        ?.roomAvatar(room.token)
        .then(url => {
          icon.src = url;
        })
        .catch(() => {});
    }
    const rows = card.rows.map(([label, value]) => h("tr", {}, [h("th", {}, [label]), h("td", {}, [value])]));
    this.#card.replaceChildren(
      h("div", { class: "card-head" }, [
        h("div", { class: "card-icons" }, [
          icon,
          h("img", { class: "card-status", alt: "", src: `../ui/icons/${STATUS_ICONS[card.status]}.svg` }),
        ]),
        h("div", { class: "card-names" }, [
          h("div", { class: "card-name" }, [name]),
          h("img", { class: "card-protocol", alt: "", src: "../icons/icon.png" }),
          h("hr"),
          h("div", { class: "card-message" }, [card.message]),
        ]),
      ]),
      h("table", { class: "card-rows" }, rows),
    );
  }

  /** At the mouse pointer, under it; above it or to the left when the page has no room. */
  #place(x, y) {
    const card = this.#card;
    card.style.left = "0px";
    card.style.top = "0px";
    card.hidden = false;
    const { width, height } = card.getBoundingClientRect();
    let left = x;
    let top = y + BELOW_CURSOR;
    if (left + width > window.innerWidth - MARGIN) {
      left = Math.max(MARGIN, window.innerWidth - MARGIN - width);
    }
    if (top + height > window.innerHeight - MARGIN) {
      top = Math.max(MARGIN, y - height - MARGIN);
    }
    card.style.left = `${Math.round(left)}px`; // whole pixels, as a popup
    card.style.top = `${Math.round(top)}px`;
  }
}
