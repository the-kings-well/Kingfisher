/*
 * The @ list of the input card, as in Teams: type @ and the start of a name, pick a person (or everyone) with a
 * click, or with Up, Down and Enter or Tab. Escape closes the list. The input box gets a mention "@Name" (one unit);
 * the people you picked go with the next message (core/talkMentions.mjs mentionText makes Talk mentions of them).
 */
import { everyoneLast } from "../core/talkMentions.mjs";
import { h } from "./dom.mjs";
import { initials } from "./avatar.mjs";

const WAIT_MS = 120; // ms after the last key before the list asks the server
const KEYS = new Set(["Enter", "Tab", "ArrowDown", "ArrowUp"]);

export class MentionList {
  #el;
  #box;
  #session;
  #conv = () => null;
  #items = [];
  #selected = 0;
  #at = null; // {range, query} of the @word at the cursor
  #timer = 0;
  #run = 0;

  /**
   * el: the list element (in the input card). box: the RichBox. conv(): the conversation of the box. The list
   * takes its keys in the capture phase of `keys`, before the box (Enter sends there).
   */
  constructor({ el, box, session, conv, keys }) {
    this.#el = el;
    this.#box = box;
    this.#session = session;
    this.#conv = conv;
    box.el.addEventListener("click", () => this.update());
    box.el.addEventListener("blur", () => setTimeout(() => document.activeElement !== box.el && this.close(), 150));
    keys.addEventListener("keydown", e => this.#key(e), { capture: true });
  }

  get open() {
    return !this.#el.hidden;
  }

  close() {
    this.#el.hidden = true;
    this.#el.replaceChildren();
    this.#items = [];
    this.#at = null;
    this.#run++;
  }

  /** The text of the box changed or the cursor moved: show the people that match the @word at the cursor. */
  update() {
    const conv = this.#conv();
    this.#at = conv ? this.#box.mentionAtCursor() : null;
    clearTimeout(this.#timer);
    if (!this.#at) {
      this.close();
      return;
    }
    const mine = ++this.#run;
    const query = this.#at.query;
    // At once: the list shows only what still matches what you typed (Enter never picks an older suggestion).
    // The server's answer follows after WAIT_MS.
    const q = query.toLowerCase();
    const still = this.#items.filter(x => x.label.toLowerCase().includes(q) || x.id.toLowerCase().includes(q));
    if (still.length !== this.#items.length) {
      this.#render(everyoneLast(still, query));
    }
    this.#timer = setTimeout(() => {
      Promise.resolve(this.#session.mentions?.suggest({ token: conv.token, threadId: conv.threadId }, query) ?? [])
        .then(found => mine === this.#run && this.#at && this.#render(found))
        .catch(e => this.#session.log.error("mentions", e));
    }, WAIT_MS);
  }

  #select(i) {
    const rows = [...this.#el.children];
    this.#selected = (i + this.#items.length) % this.#items.length;
    rows.forEach((el, k) => el.toggleAttribute("selected", k === this.#selected));
    rows[this.#selected]?.scrollIntoView({ block: "nearest" });
  }

  /** Put the mention in place of the @word, and remember the person for the send. */
  #pick(item) {
    const conv = this.#conv();
    if (!conv || !this.#at) {
      return;
    }
    const range = this.#at.range;
    conv.pickedMentions = [...conv.pickedMentions.filter(p => p.label !== item.label), item];
    this.close();
    this.#box.insertMention(range, item.label);
  }

  #avatar(item) {
    const av = h("span", { class: "nctalk-mention-av" });
    if (item.source === "calls") {
      av.classList.add("all");
      av.textContent = "@";
      return av;
    }
    av.textContent = initials(item.label);
    if (item.source === "users") {
      this.#session.images
        ?.userAvatar("users", item.id)
        .then(url => av.append(h("img", { src: url, alt: "" })))
        .catch(() => {}); // the initials stay
    }
    return av;
  }

  #render(found) {
    this.#items = found;
    if (!found.length) {
      this.close();
      return;
    }
    this.#el.replaceChildren(
      ...found.map((item, i) =>
        h(
          "div",
          {
            class: "nctalk-mention",
            role: "option",
            onmousedown: e => e.preventDefault(), // the focus stays in the input box
            onclick: () => this.#pick(item),
            onmouseenter: () => this.#select(i),
          },
          [
            this.#avatar(item),
            h("span", { class: "nctalk-mention-name" }, [item.label]),
            ...(item.source === "calls" ? [h("span", { class: "nctalk-mention-note" }, ["Everyone here"])] : []),
          ],
        ),
      ),
    );
    this.#el.hidden = false;
    this.#place();
    this.#select(0);
  }

  /** The list above the input box, at the left edge of the card. */
  #place() {
    const parent = this.#el.offsetParent?.getBoundingClientRect();
    const r = this.#box.el.getBoundingClientRect();
    if (parent) {
      this.#el.style.left = `${Math.round(r.left - parent.left)}px`;
      this.#el.style.bottom = `${Math.round(parent.bottom - r.top + 6)}px`;
    }
  }

  #key(e) {
    if (!this.open || e.target !== this.#box.el) {
      return;
    }
    if (e.key === "Escape" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation(); // not the Escape of the reply, the edit or the conversation
      this.close();
      return;
    }
    if (!KEYS.has(e.key) || !this.#items.length || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      this.#select(this.#selected + (e.key === "ArrowDown" ? 1 : -1));
    } else {
      this.#pick(this.#items[this.#selected]);
    }
  }
}
