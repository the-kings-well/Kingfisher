/*
 * The @ list of the input card, as in Teams: type @ and the start of a name, pick a person (or everyone) with a
 * click, or with Up, Down and Enter or Tab. Escape closes the list. The input box gets "@Name "; the people you
 * picked go with the next message (talkMentions.mentionText makes Talk mentions of them).
 */
import { everyoneLast, mentionAt } from "./talkMentions.sys.mjs";
import { fillAvatar, h, signalOf, talkConvOf } from "./talkUiCommon.sys.mjs";

const WAIT_MS = 120; // ms after the last key before the list asks the server

/** The @ list of one conversation view (chat-conversation element). Call one time for each view. */
export function attachMentions(view) {
  const doc = view.ownerDocument;
  const win = doc.defaultView;
  const input = view.inputBox;
  const signal = signalOf(win);
  const list = h(doc, "div", { class: "nctalk-mention-list", role: "listbox", hidden: "true" });
  view.append(list);
  let items = [];
  let selected = 0;
  let at = null; // {start, query} of the @word at the cursor
  let timer = 0;
  let run = 0;

  const close = () => {
    list.hidden = true;
    list.replaceChildren();
    items = [];
    at = null;
    run++;
  };
  const select = i => {
    selected = (i + items.length) % items.length;
    [...list.children].forEach((el, k) => el.toggleAttribute("selected", k === selected));
    list.children[selected]?.scrollIntoView({ block: "nearest" });
  };
  /** Put "@Name " in place of the @word, and remember the person for the send. */
  const pick = item => {
    const conv = talkConvOf(view._conv);
    if (!conv || !at) {
      return;
    }
    const text = `@${item.label} `;
    const end = input.selectionStart;
    input.value = input.value.slice(0, at.start) + text + input.value.slice(end);
    input.selectionStart = input.selectionEnd = at.start + text.length;
    conv._mentions = [...(conv._mentions || []).filter(p => p.label !== item.label), item];
    close();
    input.focus();
    input.dispatchEvent(new win.Event("input", { bubbles: true })); // Thunderbird's input size, our preview
  };
  /** The list above the input box, at the left edge of the card. */
  const place = () => {
    const v = view.getBoundingClientRect();
    const r = input.getBoundingClientRect();
    list.style.left = `${Math.round(r.left - v.left)}px`;
    list.style.bottom = `${Math.round(v.bottom - r.top + 6)}px`;
  };
  const render = (found, conv) => {
    items = found;
    if (!found.length) {
      close();
      return;
    }
    list.replaceChildren(
      ...found.map((item, i) => {
        const av = h(doc, "span", { class: "nctalk-mention-av" });
        if (item.source === "calls") {
          av.textContent = "@";
          av.classList.add("all");
        } else {
          fillAvatar(av, conv._account, item.source === "users" ? "users" : item.source, item.id, item.label);
        }
        const row = h(doc, "div", { class: "nctalk-mention", role: "option" }, [
          av,
          h(doc, "span", { class: "nctalk-mention-name" }, [item.label]),
          ...(item.source === "calls" ? [h(doc, "span", { class: "nctalk-mention-note" }, ["Everyone here"])] : []),
        ]);
        row.addEventListener("mousedown", event => event.preventDefault()); // keep the focus in the input box
        row.addEventListener("click", () => pick(item));
        row.addEventListener("mouseenter", () => select(i));
        return row;
      }),
    );
    list.hidden = false;
    place();
    select(0);
  };
  const update = () => {
    const conv = talkConvOf(view._conv);
    at = conv ? mentionAt(input.value, input.selectionStart) : null;
    win.clearTimeout(timer);
    if (!at) {
      close();
      return;
    }
    const mine = ++run;
    const query = at.query;
    // At once: the list shows only what still matches what you typed (Enter never picks an older suggestion).
    // The server's answer follows after WAIT_MS.
    const q = query.toLowerCase();
    const still = items.filter(x => x.label.toLowerCase().includes(q) || x.id.toLowerCase().includes(q));
    if (still.length !== items.length) {
      render(everyoneLast(still, query), conv);
    }
    timer = win.setTimeout(() => {
      conv._account
        .mentionSuggestions(conv, query)
        .then(found => mine === run && at && render(found, conv))
        .catch(e => console.error("nctalk: mentions", e));
    }, WAIT_MS);
  };

  input.addEventListener("input", update, { signal });
  input.addEventListener("click", update, { signal });
  input.addEventListener("blur", () => win.setTimeout(close, 150), { signal });
  // Before Thunderbird (Enter sends, Tab completes nicks, Up shows the last message) and before the card (Enter
  // sends attached files): the view's capture phase runs first.
  view.addEventListener(
    "keypress",
    event => {
      if (list.hidden || event.target !== input || !items.length) {
        return;
      }
      const keys = { Enter: 1, Tab: 1, ArrowDown: 1, ArrowUp: 1 };
      if (!keys[event.key] || event.shiftKey || event.ctrlKey || event.altKey) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        select(selected + (event.key === "ArrowDown" ? 1 : -1));
      } else {
        pick(items[selected]);
      }
    },
    { capture: true, signal },
  );
  view.addEventListener(
    "keydown",
    event => {
      if (!list.hidden && event.target === input && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation(); // not the reply banner's Escape
        close();
      }
    },
    { capture: true, signal },
  );
  return { close };
}
