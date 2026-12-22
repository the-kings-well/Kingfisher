/*
 * The conversation of the Talk page: the messages in the view (app/view.html) and the input card
 * (app/composer.mjs). The view has the elements and classes of msgstyle/main.css:
 *
 * - A message: <div class="msg message incoming|outgoing delayed nick" data-remote-id>, with .av (the avatar) and
 *   .body (.head with the name and the time, then the bubble .bubble > .text > .ib-msg-txt). The next message of the
 *   same person within 5 minutes is a .bubble.next in the same .body (Thunderbird's rule).
 * - A line: <div class="status event error delayed" data-remote-id>, with the time and the text.
 * - Before the first message of each day: <div class="nctalk-day" role="separator"><span>Today</span></div>.
 * - Your messages have a tick: ◌ sending, ✓ sent, ✓✓ read, ! not sent.
 * - A bubble shows the pictures of its message (app/decorate.mjs), custom emoji as images, and the reactions as
 *   pills. The hover bar (app/hoverbar.mjs) is above the message under the mouse.
 */
import { bubbleTree, rawTree } from "../core/talkMessageTree.mjs";
import { renderCustomEmoji } from "./customEmoji.mjs";
import { addPictures, showReactions } from "./decorate.mjs";
import { hoverBar } from "./hoverbar.mjs";
import { fillAvatar } from "./avatar.mjs";
import { renderTree } from "./render.mjs";

const COMBINE_S = 300; // Thunderbird combines the messages of one person within 5 minutes
const BOTTOM_PX = 10; // the view is at the bottom when less than this is below it
const TICKS = {
  sending: ["◌", "Sending…"],
  sent: ["✓", "Sent"],
  read: ["✓✓", "Read"],
  failed: ["!", "Not sent. Right-click the line below the message to retry."],
};
const MENU_KINDS = new Set(["retry", "react", "reply", "edit", "delete", "thread", "copy", "more"]);
const FIRST = 60; // messages that a conversation draws at once: more than a window shows
const STEP = 25; // older messages that it adds in each frame after that
const LINE_PX = 40; // ArrowUp and ArrowDown in the empty input box scroll the messages this far
const OPEN_EXTERNAL = /^(https?|ftp):/i;

const pad = n => String(n).padStart(2, "0");
const timeText = s => {
  const d = new Date(s * 1000);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** The label of a day: "Today", "Yesterday", the weekday in the last week, else the date. */
export function dayLabel(date, now = new Date()) {
  const start = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(now) - start(date)) / 86400000);
  if (days === 0 || days === 1) {
    const s = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(-days, "day");
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  const opts = days > 1 && days < 7 ? { weekday: "long" } : { weekday: "long", day: "numeric", month: "long" };
  if (date.getFullYear() !== now.getFullYear()) {
    opts.year = "numeric";
  }
  return new Intl.DateTimeFormat(undefined, opts).format(date);
}

/** Thunderbird's rule: does `entry` go into the block of `prev` (same person, same direction, within 5 min)? */
export function isNext(prev, entry) {
  if (!prev) {
    return false;
  }
  const system = e => e.kind === "system";
  if (system(prev) && system(entry)) {
    return true;
  }
  if (system(prev) !== system(entry) || prev.who !== entry.who || prev.own !== entry.own) {
    return false;
  }
  if (!!prev.incoming !== !!entry.incoming) {
    return false;
  }
  const dt = entry.time - prev.time;
  return dt >= 0 && dt <= COMBINE_S;
}

/** The classes of a message or a line, in Thunderbird's order. */
function classesOf(entry) {
  if (entry.kind === "system") {
    return ["event", entry.error && "error", entry.delayed && "delayed"].filter(Boolean);
  }
  return [
    "message",
    entry.own ? "outgoing" : entry.incoming ? "incoming" : "",
    entry.mention && "nick",
    entry.delayed && "delayed",
  ].filter(Boolean);
}

/** What the text of a bubble shows: it is drawn again only when this changes. */
const textKey = e =>
  JSON.stringify([
    [e.text, e.params, e.markdown, e.quote, e.deleted, e.edited, e.threadTitle, e.threadReplies],
    (e.images || []).map(f => [f.id, f.etag]),
  ]);

export class ConversationView {
  #frame;
  #doc = null;
  #session;
  #menu;
  #confirm;
  #composer;
  #onEscape;
  #showConv;
  #openLink;
  #bar = null;
  #conv = null;
  #offs = [];
  #order = []; // the rids of the view, in order
  #roots = new Map(); // rid -> root element (.msg, .bubble.next or .status)
  #shown = new Map(); // rid -> the entry that the bubble shows (a change makes a new entry)
  #oldTexts = new Map(); // rid -> the .text of a drawing that is made again: its pictures stay
  #last = null; // {entry, block}: the last entry and the .msg block of the last message
  #lastDay = null; // {key, entry}: the day of the last message with a separator
  #older = []; // the rids of the older messages that are not drawn yet, in order
  #today = "";
  #follow = 0; // the frame request of #followSoon()
  #atEnd = true; // the view shows the newest message: it stays there when the view gets smaller

  /**
   * confirm(title, body): Promise<boolean>. composer: the input card. onEscape(): close the conversation.
   * show(conv): show another conversation (a thread). openLink(url): opens a link in the web browser.
   */
  constructor({ frame, session, menu, confirm, composer, onEscape, show, openLink }) {
    this.#frame = frame;
    this.#openLink = openLink;
    this.#session = session;
    this.#menu = menu;
    this.#confirm = confirm;
    this.#composer = composer;
    this.#onEscape = onEscape;
    this.#showConv = show;
    document.addEventListener("visibilitychange", () => this.#displayed());
  }

  /** Wait for the view document. */
  async ready() {
    const frame = this.#frame;
    if (frame.contentDocument?.readyState !== "complete" || !frame.contentDocument.getElementById("Chat")) {
      await new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
    }
    this.#doc = frame.contentDocument;
    this.#composer.acceptDrops(this.#doc);
    this.#doc.addEventListener("contextmenu", e => this.#contextMenu(e));
    this.#doc.addEventListener("click", e => this.#click(e));
    this.#doc.addEventListener("keydown", e => {
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        this.#onEscape();
      }
    });
    // The input card grows (more lines, the format row, files, the reply): the newest message stays in view.
    const win = this.#doc.defaultView;
    // Only a move up leaves the end: on the way down to the newest message the view is not at the bottom yet.
    let last = 0;
    win.addEventListener("scroll", () => {
      const top = this.#scroller.scrollTop;
      this.#atEnd = this.#atBottom() || (this.#atEnd && top >= last);
      last = top;
    });
    win.addEventListener("resize", () => this.#atEnd && this.#scrollToBottom());
    this.#bar = hoverBar({
      doc: this.#doc,
      session: this.#session,
      conversation: () => this.#conv,
      actionsOf: entry => this.#actions(entry),
      run: a => this.#run(a)(),
    });
  }

  get conversation() {
    return this.#conv;
  }

  /** Show a conversation. */
  show(conv) {
    if (this.#conv === conv) {
      return;
    }
    this.hide();
    this.#bar.reset();
    this.#conv = conv;
    const on = (type, fn) => this.#offs.push(conv.on(type, fn));
    on("reset", () => this.#renderAll());
    on("older", entries => this.#addOlder(entries));
    on("add", entry => this.#add(entry));
    on("update", entry => this.#update(entry));
    on("remove", rid => this.#remove(rid));
    on("replace", (rid, entry) => this.#replace(rid, entry));
    on("ticks", () => this.#ticks());
    this.#renderAll();
    this.#composer.show(conv);
  }

  /** Draw the messages again (the custom emoji changed). */
  refresh() {
    if (this.#conv) {
      this.#bar.reset();
      this.#renderAll();
    }
  }

  /** No conversation in the view. The text in the input box stays for the next show. */
  hide() {
    const conv = this.#conv;
    if (!conv) {
      return;
    }
    this.#offs.splice(0).forEach(off => off());
    this.#composer.hide();
    conv.close();
    this.#bar.reset();
    this.#conv = null;
    this.#clear();
  }

  focusInput() {
    this.#composer.focus();
  }

  /** A scroll key of the empty input box: the messages scroll. */
  scrollKey(key) {
    const s = this.#scroller;
    const page = Math.max(s.clientHeight - LINE_PX, LINE_PX);
    const by = { PageUp: -page, PageDown: page, ArrowUp: -LINE_PX, ArrowDown: LINE_PX }[key];
    if (by) {
      s.scrollBy({ top: by });
    } else {
      s.scrollTop = key === "Home" ? 0 : s.scrollHeight;
    }
  }

  // --- drawing ---

  #clear() {
    this.#doc.getElementById("Chat").replaceChildren();
    this.#order = [];
    this.#older = [];
    this.#roots.clear();
    this.#shown.clear();
    this.#oldTexts.clear();
    this.#last = null;
    this.#lastDay = null;
  }

  /**
   * Draw the conversation: the newest messages at once, the older ones above them in small steps. A long history would
   * stop the page for a time that you notice.
   */
  #renderAll() {
    const texts = this.#textsOf(this.#order);
    this.#clear();
    this.#oldTexts = texts;
    this.#today = new Date().toDateString();
    this.#older = this.#conv.entries.map(e => e.rid);
    this.#drawOlder(FIRST);
    this.#scrollToBottom();
    this.#displayed();
    this.#drawRest(this.#older);
  }

  /** The .text elements of the messages, for #oldTexts. */
  #textsOf(rids) {
    return new Map(rids.map(r => [r, this.#bubbleOf(r)?.querySelector(":scope > .text")]));
  }

  /** Draw the rest of `older` in steps, one in each frame. A new drawing has another list: it ends this one. */
  #drawRest(older) {
    if (!older.length) {
      this.#oldTexts.clear();
      return;
    }
    requestAnimationFrame(() => {
      if (this.#older === older) {
        this.#drawOlder(STEP);
        this.#drawRest(older);
      }
    });
  }

  /** Draw the newest `count` (or some more: only whole blocks) of the older messages above the others. */
  #drawOlder(count) {
    const older = this.#older;
    if (!older.length) {
      return;
    }
    const entryAt = i => this.#conv.entry(older[i]);
    let start = Math.max(older.length - count, 0);
    while (start > 0 && isNext(entryAt(start - 1), entryAt(start))) {
      start--;
    }
    const rids = older.splice(start);
    const newer = { order: this.#order, last: this.#last, lastDay: this.#lastDay };
    this.#order = [];
    this.#last = null;
    this.#lastDay = this.#dayOf(older);
    const fragment = this.#doc.createDocumentFragment();
    for (const rid of rids) {
      this.#append(this.#conv.entry(rid), fragment);
    }
    if (newer.order.length) {
      this.#order.push(...newer.order);
      this.#last = newer.last;
      this.#lastDay = newer.lastDay;
    }
    const chat = this.#doc.getElementById("Chat");
    const first = chat.firstElementChild;
    const top = first?.getBoundingClientRect().top;
    chat.prepend(fragment);
    if (this.#atEnd) {
      this.#scrollToBottom();
    } else if (first) {
      this.#scroller.scrollBy({ top: first.getBoundingClientRect().top - top, behavior: "instant" });
    }
  }

  /**
   * "Load older messages": the entries go above the others. The first block is drawn again with them: it can go on
   * from the message before it, and its day can have started earlier.
   */
  #addOlder(entries) {
    this.#bar.reset();
    const rids = entries.map(e => e.rid);
    if (!this.#older.length) {
      let n = 0;
      let message = false; // a Talk message is in the part: the day separator is there
      while (n < this.#order.length && (!message || this.#roots.get(this.#order[n]).matches(".bubble.next"))) {
        message ||= this.#conv.entry(this.#order[n])?.kind === "msg";
        n++;
      }
      const first = this.#order.slice(0, n);
      this.#textsOf(first).forEach((text, r) => this.#oldTexts.set(r, text));
      const top = this.#scroller.scrollHeight - this.#scroller.scrollTop;
      this.#undraw(first);
      this.#order = this.#order.slice(n);
      this.#older = [...rids, ...first];
      this.#atEnd = false;
      this.#drawOlder(FIRST);
      this.#scroller.scrollTo({ top: this.#scroller.scrollHeight - top, behavior: "instant" });
      this.#drawRest(this.#older);
    } else {
      this.#older.unshift(...rids);
    }
  }

  /** Remove the elements of messages, with their day separators. */
  #undraw(rids) {
    for (const r of rids) {
      const root = this.#roots.get(r);
      const sep = root?.previousElementSibling;
      if (sep?.classList.contains("nctalk-day")) {
        sep.remove();
      }
      root?.remove();
      this.#roots.delete(r);
      this.#shown.delete(r);
    }
  }

  get #scroller() {
    return this.#doc.scrollingElement;
  }

  #atBottom() {
    const s = this.#scroller;
    return s.scrollHeight - s.scrollTop - s.clientHeight < BOTTOM_PX;
  }

  #scrollToBottom() {
    const s = this.#scroller;
    s.scrollTop = s.scrollHeight;
    this.#atEnd = true;
  }

  /** The view goes to the newest message before the next frame: one layout for all changes of this frame. */
  #followSoon() {
    this.#atEnd = true;
    if (!this.#follow) {
      this.#follow = requestAnimationFrame(() => {
        this.#follow = 0;
        this.#scrollToBottom();
      });
    }
  }

  #add(entry) {
    if (new Date().toDateString() !== this.#today) {
      this.#relabelDays();
    }
    this.#append(entry, this.#doc.getElementById("Chat"));
    if (this.#atEnd || entry.own) {
      this.#followSoon();
    }
    this.#displayed();
  }

  /** Put the elements of an entry at the end of `parent` (the #Chat element or a fragment of it). */
  #append(entry, parent) {
    const next = isNext(this.#last?.entry, entry) && this.#last.block;
    let root;
    if (entry.kind === "system") {
      root = this.#statusLine(entry);
      parent.append(root);
    } else if (next) {
      root = this.#bubble(entry, true);
      next.querySelector(":scope > .body").append(root);
    } else {
      root = this.#block(entry);
      parent.append(root);
    }
    root.dataset.remoteId = entry.rid;
    this.#daySeparator(entry, root);
    this.#roots.set(entry.rid, root);
    this.#order.push(entry.rid);
    this.#last = {
      entry,
      block: entry.kind === "system" ? null : next || root,
    };
  }

  /** A separator before the first message of a day (Talk messages only). */
  #daySeparator(entry, root) {
    if (entry.kind !== "msg" || !entry.id || !entry.time) {
      return;
    }
    const date = new Date(entry.time * 1000);
    const key = date.toDateString();
    if (this.#lastDay?.key === key) {
      return;
    }
    this.#lastDay = { key, entry };
    const sep = this.#doc.createElement("div");
    sep.className = "nctalk-day";
    sep.setAttribute("role", "separator");
    const span = this.#doc.createElement("span");
    span.textContent = dayLabel(date);
    sep.append(span);
    sep.dataset.day = String(entry.time);
    root.before(sep);
  }

  /** After midnight: "Today" becomes "Yesterday". */
  #relabelDays() {
    this.#today = new Date().toDateString();
    for (const sep of this.#doc.querySelectorAll(".nctalk-day")) {
      sep.firstChild.textContent = dayLabel(new Date(Number(sep.dataset.day) * 1000));
    }
  }

  #el(tag, cls, children = []) {
    const el = this.#doc.createElement(tag);
    if (cls) {
      el.className = cls;
    }
    el.append(...children);
    return el;
  }

  #statusLine(entry) {
    const tree = entry.tree || [{ t: "text", v: entry.text || "" }];
    return this.#el("div", ["status", ...classesOf(entry)].join(" "), [
      this.#el("span", "time", [timeText(entry.time)]),
      " ",
      this.#el("span", "ib-msg-txt", renderTree(this.#doc, tree)),
    ]);
  }

  /** The text of a bubble: the message, its pictures and its custom emoji. from: {old, sent} of addPictures(). */
  #text(entry, from) {
    let tree;
    try {
      tree = bubbleTree(entry, !!this.#conv.threadId, this.#session.server);
    } catch (e) {
      this.#session.log.error("format a message", e); // the other messages of the conversation must still show
      tree = rawTree(entry);
    }
    const text = this.#el("div", "text", [this.#el("span", "ib-msg-txt", renderTree(this.#doc, tree))]);
    if (entry.images?.length) {
      addPictures(text, entry, this.#session, () => this.#atEnd && this.#scrollToBottom(), from);
    }
    renderCustomEmoji(text, this.#session);
    return text;
  }

  #bubble(entry, next) {
    this.#shown.set(entry.rid, entry);
    const b = this.#el("div", ["bubble", next && "next", ...classesOf(entry)].filter(Boolean).join(" "), [
      this.#text(entry, { old: this.#oldTexts.get(entry.rid) }),
    ]);
    this.#tick(b, entry);
    this.#reactions(b, entry);
    return b;
  }

  /** The reaction pills. A click reacts, or removes your reaction. */
  #reactions(bubble, entry) {
    if (entry.kind !== "msg" || !entry.id) {
      return;
    }
    const conv = this.#conv;
    showReactions(bubble, entry, this.#session, (id, emoji, mine) => {
      this.#bar.mute(id);
      conv.react(id, emoji, mine);
    });
  }

  #block(entry) {
    const av = this.#el("div", "av");
    if (!entry.own) {
      fillAvatar(av, this.#session.images, entry.actorType, entry.who, entry.alias || entry.who);
    }
    const head = this.#el("div", "head", [
      this.#el("span", "nick", [this.#el("span", "ib-sender", [entry.alias || entry.who])]),
      this.#el("span", "time", [timeText(entry.time)]),
    ]);
    return this.#el("div", ["msg", ...classesOf(entry)].join(" "), [
      av,
      this.#el("div", "body", [head, this.#bubble(entry, false)]),
    ]);
  }

  /** The bubble of an entry: the root itself (.bubble.next), or the first bubble of its block. */
  #bubbleOf(rid) {
    const root = this.#roots.get(rid);
    if (!root) {
      return null;
    }
    return root.matches(".bubble") ? root : root.querySelector(":scope > .body > .bubble:not(.next)");
  }

  #tick(bubble, entry) {
    const state = this.#conv.tickOf(entry);
    let tick = bubble.querySelector(":scope > .nctalk-tick");
    if (!state) {
      tick?.remove();
      return;
    }
    if (!tick) {
      tick = this.#el("span", "nctalk-tick");
      bubble.append(tick);
    }
    tick.dataset.state = state;
    tick.textContent = TICKS[state][0];
    tick.title = TICKS[state][1];
  }

  #ticks() {
    for (const rid of this.#order) {
      const entry = this.#conv.entry(rid);
      const bubble = entry?.own ? this.#bubbleOf(rid) : null;
      if (bubble) {
        this.#tick(bubble, entry);
      }
    }
  }

  /** A changed message (edit, delete, thread replies, reactions): its text, tick and pills, in place. */
  #update(entry) {
    if (entry.kind === "system") {
      const root = this.#roots.get(entry.rid);
      if (root) {
        const line = this.#statusLine(entry);
        line.dataset.remoteId = entry.rid;
        root.replaceWith(line);
        this.#roots.set(entry.rid, line);
      }
      return;
    }
    const bubble = this.#bubbleOf(entry.rid);
    if (!bubble) {
      return;
    }
    this.#redrawBubble(bubble, entry, false);
  }

  /** The new state of a bubble. Its text is drawn again only when it changed. sent: see addPictures(). */
  #redrawBubble(bubble, entry, sent) {
    const shown = this.#shown.get(entry.rid);
    this.#shown.set(entry.rid, entry);
    if (sent || !shown || textKey(shown) !== textKey(entry)) {
      const old = bubble.querySelector(":scope > .text");
      old.replaceWith(this.#text(entry, { old, sent }));
    }
    this.#tick(bubble, entry);
    this.#reactions(bubble, entry);
    if (this.#atEnd) {
      this.#followSoon(); // new pills make the last message higher
    }
  }

  /** The server's copy takes the place of your message on its way (rid): the bubble and its pictures stay. */
  #replace(rid, entry) {
    const waiting = this.#older.indexOf(rid);
    if (waiting >= 0) {
      this.#older[waiting] = entry.rid;
      return;
    }
    const i = this.#order.indexOf(rid);
    if (i < 0) {
      return;
    }
    const root = this.#roots.get(rid);
    const bubble = this.#bubbleOf(rid);
    this.#order[i] = entry.rid;
    this.#roots.delete(rid);
    this.#roots.set(entry.rid, root);
    this.#shown.delete(rid);
    root.dataset.remoteId = entry.rid;
    this.#redrawBubble(bubble, entry, true);
    const next = this.#conv.entry(this.#order[i + 1]);
    const joined = r => !!this.#roots.get(r)?.matches(".bubble.next");
    const newDay =
      entry.time && this.#dayOf(this.#order.slice(0, i))?.key !== new Date(entry.time * 1000).toDateString();
    if (
      newDay ||
      isNext(this.#conv.entry(this.#order[i - 1]), entry) !== joined(entry.rid) ||
      (next && isNext(entry, next) !== joined(next.rid))
    ) {
      this.#redrawFrom(i); // a day separator is missing, or the time of the server gives other blocks
      return;
    }
    if (!root.matches(".bubble")) {
      root.querySelector(":scope > .body > .head > .time").textContent = timeText(entry.time);
    }
    if (this.#order.length === i + 1) {
      this.#last.entry = entry;
      this.#lastDay = this.#dayOf(this.#order);
    }
    this.#displayed();
  }

  /** An entry left the view: its block is drawn again from its first message on. */
  #remove(rid) {
    const waiting = this.#older.indexOf(rid);
    if (waiting >= 0) {
      this.#older.splice(waiting, 1);
      return;
    }
    this.#drawOlder(Infinity); // its block can go into the messages that are not drawn yet
    const i = this.#order.indexOf(rid);
    if (i < 0) {
      return;
    }
    this.#redrawFrom(i, rid);
  }

  /** Draw the messages again from the block of the message at index i on, without the message `gone`. */
  #redrawFrom(i, gone = "") {
    let start = i;
    while (start > 0 && this.#roots.get(this.#order[start])?.matches(".bubble.next")) {
      start--;
    }
    const redraw = this.#order.slice(start).filter(r => r !== gone);
    this.#textsOf(redraw).forEach((text, r) => this.#oldTexts.set(r, text));
    this.#undraw(this.#order.slice(start));
    this.#order = this.#order.slice(0, start);
    this.#rebuildState();
    const chat = this.#doc.getElementById("Chat");
    for (const r of redraw) {
      const entry = this.#conv.entry(r);
      if (entry) {
        this.#append(entry, chat);
      }
      this.#oldTexts.delete(r);
    }
    if (this.#atEnd) {
      this.#followSoon();
    }
  }

  /** #last and #lastDay from the entries that are still drawn. */
  #rebuildState() {
    const last = this.#conv.entry(this.#order.at(-1));
    const root = last && this.#roots.get(last.rid);
    this.#last = last ? { entry: last, block: last.kind === "system" ? null : root.closest(".msg") } : null;
    this.#lastDay = this.#dayOf(this.#order);
  }

  /** The day of the last Talk message of the rids, for #lastDay. */
  #dayOf(rids) {
    for (let i = rids.length - 1; i >= 0; i--) {
      const e = this.#conv.entry(rids[i]);
      if (e?.kind === "msg" && e.id && e.time) {
        return { key: new Date(e.time * 1000).toDateString(), entry: e };
      }
    }
    return null;
  }

  /** The newest messages are seen: Talk gets the read marker (after a short time). */
  #displayed() {
    if (this.#conv && document.visibilityState === "visible") {
      this.#conv.displayed();
    }
  }

  // --- the menu and the links of the view ---

  #contextMenu(e) {
    const conv = this.#conv;
    if (!conv) {
      return;
    }
    const root = e.target.closest?.("[data-remote-id]");
    const entry = root ? conv.entry(root.dataset.remoteId) : null;
    let react = 0;
    const items = this.#actions(entry)
      .filter(a => MENU_KINDS.has(a.kind))
      .map(a => ({ id: a.kind === "react" ? `react-${react++}` : a.kind, title: a.label, run: this.#run(a) }));
    const selection = !!this.#doc.getSelection()?.toString();
    const special = !!e.target.closest?.("a[href], img");
    this.#menu.open(e, items, { defaults: selection || special });
  }

  /** The actions of an entry in this view. */
  #actions(entry) {
    return this.#conv?.actionsFor(entry, { confirm: this.#confirm, show: c => c && this.#showConv(c) }) ?? [];
  }

  /** The function of an action: Copy text puts the text on the clipboard. */
  #run(a) {
    return a.kind === "copy" ? () => navigator.clipboard.writeText(a.text) : a.run;
  }

  /** A link opens in the web browser. */
  #click(e) {
    const a = e.target.closest?.("a[href]");
    if (!a || e.button !== 0 || !OPEN_EXTERNAL.test(a.href)) {
      return;
    }
    e.preventDefault();
    this.#openLink(a.href);
  }
}
