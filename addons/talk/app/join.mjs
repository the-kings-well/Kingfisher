/*
 * The "New conversation" dialog: type a name, pick a conversation or a person from the suggestions
 * (TalkSession.suggest). Up and Down move in the suggestions, Enter or a click picks one. A person without a
 * one-to-one conversation gets one (TalkSession.roomOfPick); then the conversation opens.
 */
import { h } from "./dom.mjs";

const TYPE_DELAY_MS = 250;

export class JoinDialog {
  #dialog;
  #input;
  #list;
  #note;
  #session;
  #onOpen;
  #items = [];
  #active = -1;
  #timer = 0;
  #search = null; // the AbortController of the running search
  #busy = false;

  /** onOpen(token): open the conversation. */
  constructor({ dialog, input, list, note, session, onOpen }) {
    this.#dialog = dialog;
    this.#input = input;
    this.#list = list;
    this.#note = note;
    this.#session = session;
    this.#onOpen = onOpen;
    input.addEventListener("input", () => this.#typed());
    input.addEventListener("keydown", e => this.#key(e));
    dialog.addEventListener("close", () => this.#reset());
  }

  open() {
    this.#reset();
    this.#dialog.showModal();
    this.#input.focus();
  }

  #reset() {
    clearTimeout(this.#timer);
    this.#search?.abort();
    this.#search = null;
    this.#busy = false;
    this.#input.value = "";
    this.#show([]);
    this.#note.textContent = "";
  }

  #typed() {
    clearTimeout(this.#timer);
    this.#search?.abort();
    this.#note.textContent = "";
    const text = this.#input.value;
    this.#timer = setTimeout(() => this.#find(text), TYPE_DELAY_MS);
  }

  async #find(text) {
    const search = new AbortController();
    this.#search = search;
    let found;
    try {
      found = await this.#session.suggest(text, search.signal);
    } catch {
      found = [];
    }
    if (search.signal.aborted) {
      return; // a newer text
    }
    this.#show(found);
    if (!found.length && text.trim().length >= 2) {
      this.#note.textContent = this.#session.connected
        ? `No conversation or person found for «${text.trim()}».`
        : "Kingfisher Talk is not connected.";
    }
  }

  #show(items) {
    this.#items = items;
    this.#active = items.length ? 0 : -1;
    this.#list.replaceChildren(
      ...items.map((item, i) => {
        const row = h("div", { class: "join-item", role: "option", id: `join-${i}` }, [
          h("span", { class: "join-label" }, [item.label]),
          h("span", { class: "join-detail" }, [item.detail]),
        ]);
        row.addEventListener("mousedown", e => e.preventDefault()); // the focus stays in the field
        row.addEventListener("click", () => this.#pick(i));
        return row;
      }),
    );
    this.#input.setAttribute("aria-expanded", String(items.length > 0));
    this.#mark();
  }

  #mark() {
    [...this.#list.children].forEach((row, i) => row.setAttribute("aria-selected", String(i === this.#active)));
    if (this.#active >= 0) {
      this.#input.setAttribute("aria-activedescendant", `join-${this.#active}`);
      this.#list.children[this.#active].scrollIntoView({ block: "nearest" });
    } else {
      this.#input.removeAttribute("aria-activedescendant");
    }
  }

  #key(e) {
    if (e.key === "Enter") {
      e.preventDefault(); // the form must not close the dialog
      if (this.#active >= 0) {
        this.#pick(this.#active);
      }
      return;
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && this.#items.length) {
      e.preventDefault();
      const n = this.#items.length;
      this.#active = (this.#active + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
      this.#mark();
    }
  }

  async #pick(i) {
    const item = this.#items[i];
    if (!item || this.#busy) {
      return;
    }
    this.#busy = true;
    try {
      const token = await this.#session.roomOfPick(item);
      this.#dialog.close();
      this.#onOpen(token);
    } catch (e) {
      this.#note.textContent = `Not opened: ${e?.message || "error"}`;
    } finally {
      this.#busy = false;
    }
  }
}
