/*
 * The parts of a message bubble that the view adds to its text (app/conversation.mjs): the pictures of the message
 * with the picture viewer, and the reactions as pills on the bottom edge of the bubble (as in Teams). The elements
 * and classes are those of msgstyle/main.css.
 */
import { hIn } from "./dom.mjs";
import { setEmojiFace } from "./customEmoji.mjs";

const VIEWER_SIZE = 2048; // px: the preview size for the viewer (GIFs: the file itself, animated)

export const countLabel = n => `${n} ${n === 1 ? "reaction" : "reactions"}`;
export const hintOf = (mine, emoji) => (mine ? "Click to remove yours" : `Click to react with ${emoji}`);

/** Pill content: the count only when it is 2 or more (as in Teams). */
export function pillParts(reactions, self) {
  const mine = new Set(self || []);
  return Object.entries(reactions || {})
    .filter(([, n]) => n > 0)
    .map(([emoji, n]) => ({ emoji, count: n > 1 ? String(n) : "", n, mine: mine.has(emoji) }));
}

const MAX_PX = 280; // the largest side of a picture in a bubble, and of a sticker (msgstyle/main.css)
const STICKER_PX = 160;
const UNKNOWN_SIZE = [160, 120]; // the place of a picture whose size Talk does not tell

/** The box that waits for a picture: as large as the picture, without its name. */
function waitingBox(doc, f, sticker) {
  const max = sticker ? STICKER_PX : MAX_PX;
  const [w, h] = f.width > 0 && f.height > 0 ? [f.width, f.height] : UNKNOWN_SIZE;
  const scale = Math.min(1, max / w, max / h);
  const box = hIn(doc, "span", { class: "nctalk-media-wait", role: "img", "aria-label": f.name });
  box.style.width = `${Math.round(w * scale)}px`;
  box.style.height = `${Math.round(h * scale)}px`;
  return box;
}

/**
 * One picture of a message: node is the box that waits, then the <img>. The <img> goes into the page when it can be
 * drawn: before that, a browser shows its file name. f and link can change while the picture stays (a new state of
 * the message, or the server's copy of a picture that you sent).
 */
class Picture {
  constructor(doc, f, session, onLoad) {
    this.f = f;
    this.link = null;
    const sticker = /\/stickers\//i.test(f.path) || (f.width > 0 && f.width <= 200);
    this.node = waitingBox(doc, f, sticker);
    this.#load(doc, session, sticker, onLoad);
  }

  async #load(doc, session, sticker, onLoad) {
    try {
      const { f } = this;
      const url = await (session.images?.messageImage(f) ?? Promise.reject(new Error("not connected")));
      const img = hIn(doc, "img", { class: "nctalk-media", src: url });
      img.classList.toggle("sticker", sticker);
      await img.decode();
      img.alt = this.f.name;
      if (f.width > 0 && f.height > 0) {
        img.style.aspectRatio = `${f.width} / ${f.height}`;
      }
      img.addEventListener("click", e => {
        e.preventDefault();
        e.stopPropagation();
        openViewer(doc, session, this.f, img, this.link);
      });
      this.node.replaceWith(img);
      this.node = img;
      onLoad();
    } catch (e) {
      this.failed = true;
      this.#showLink();
    }
  }

  /** Put the picture at the place of its file link a ("📎 name"), or at the end of body. */
  place(body, a) {
    this.link = a;
    if (this.failed) {
      this.#showLink(body);
      return;
    }
    if (!a) {
      body.append(this.node);
      return;
    }
    const prev = a.previousSibling;
    if (prev?.nodeType === Node.TEXT_NODE && prev.data.endsWith("📎 ")) {
      prev.data = prev.data.slice(0, -"📎 ".length);
      this.clip = prev;
    }
    a.classList.add("nctalk-media-link");
    a.after(this.node);
  }

  /** The picture cannot load: its link or its name shows, so the message is never empty. */
  #showLink(body = null) {
    if (this.link) {
      this.link.classList.remove("nctalk-media-link");
      if (this.clip) {
        this.clip.data += "📎 ";
        this.clip = null;
      }
      this.node.remove();
    } else {
      const name = `📎 ${this.f.name}`;
      body ? body.append(name) : this.node.replaceWith(name);
    }
  }
}

const pictures = new WeakMap(); // .text element -> its Picture objects

/**
 * The pictures of a message in its text. A picture takes the place of its file link ("📎 name"); the link stays
 * (hidden) for "Open in Nextcloud". onLoad(): a picture is on screen (the view stays at the bottom). old: the text
 * element that this one replaces. Its pictures move to the new text, so they do not load again. sent: old is your
 * message on its way and entry is the server's copy, so the files have other ids.
 */
export function addPictures(text, entry, session, onLoad, { old = null, sent = false } = {}) {
  const body = text.querySelector(":scope > .ib-msg-txt") || text;
  const before = pictures.get(old) || [];
  const list = (entry.images || []).map((f, i) => {
    const a = [...body.querySelectorAll("a")].find(x => x.getAttribute("href") === f.link && f.link) || null;
    const same = before.find((p, j) => (sent ? i === j : p.f.id === f.id && p.f.etag === f.etag));
    const picture = same && !same.failed ? same : new Picture(text.ownerDocument, f, session, onLoad);
    picture.f = f;
    picture.clip = null;
    picture.place(body, a);
    return picture;
  });
  pictures.set(text, list);
}

/**
 * The reactions of the entry as pills on the bubble. onPick(id, emoji, mine): a click on a pill. The card of the
 * people who reacted shows on hover (app/hoverbar.mjs): a pill has no title, it would show a second tooltip.
 */
export function showReactions(bubble, entry, session, onPick) {
  const doc = bubble.ownerDocument;
  bubble.querySelector(":scope > .nctalk-reactions")?.remove();
  const parts = entry.deleted ? [] : pillParts(entry.reactions, entry.reactionsSelf);
  bubble.classList.toggle("has-reactions", parts.length > 0);
  if (!parts.length) {
    return;
  }
  const box = hIn(doc, "div", { class: "nctalk-reactions" });
  for (const { emoji, count, n, mine } of parts) {
    const pill = hIn(doc, "span", {
      class: "nctalk-pill",
      mine,
      "aria-label": `${countLabel(n)} ${emoji}. ${hintOf(mine, emoji)}.`,
    });
    pill.nctalkPill = { id: entry.id, emoji, n, mine };
    const e = hIn(doc, "span", { class: "e" });
    setEmojiFace(e, session, emoji);
    pill.append(e);
    if (count) {
      pill.append(hIn(doc, "span", { class: "n" }, [count]));
    }
    pill.addEventListener("click", ev => {
      ev.preventDefault();
      ev.stopPropagation();
      onPick(entry.id, emoji, mine);
    });
    box.append(pill);
  }
  bubble.append(box);
}

// --- the picture viewer: a picture of a message, large, in the view ---

function closeViewer(doc) {
  doc.getElementById("nctalk-viewer")?.nctalkClose?.();
}

function openViewer(doc, session, f, thumb, link) {
  closeViewer(doc);
  const win = doc.defaultView;
  const h = (tag, props, children) => hIn(doc, tag, props, children);
  const close = () => {
    win.removeEventListener("keydown", onKey, true);
    box.remove();
  };
  const onKey = e => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation(); // Escape closes the picture, not the conversation
      close();
    }
  };
  const button = (cls, label, title, run) =>
    h(
      "button",
      {
        type: "button",
        class: `nctalk-viewer-btn ${cls}`.trim(),
        title,
        onclick: e => {
          e.stopPropagation();
          run();
        },
      },
      [label],
    );
  const bar = h("div", { class: "nctalk-viewer-bar" }, [h("span", { class: "nctalk-viewer-name" }, [f.name || ""])]);
  if (link) {
    bar.append(
      button("", "Open in Nextcloud", "Open the file in your browser", () => {
        close();
        link.click();
      }),
    );
  }
  bar.append(button("nctalk-viewer-close", "✕", "Close (Esc)", close));
  const pic = h("img", { class: "nctalk-viewer-img", alt: f.name || "" });
  pic.src = thumb.src; // at once: the picture of the bubble, then the larger one
  const box = h("div", { id: "nctalk-viewer", tabindex: "-1", role: "dialog", "aria-label": f.name || "Picture" }, [
    bar,
    pic,
  ]);
  box.nctalkClose = close;
  box.addEventListener("click", e => {
    if (e.target === box) {
      close(); // a click beside the picture
    }
  });
  win.addEventListener("keydown", onKey, true);
  doc.body.append(box);
  box.focus({ preventScroll: true });
  (session.images?.messageImage(f, VIEWER_SIZE) ?? Promise.reject(new Error("not connected")))
    .then(url => {
      if (box.isConnected) {
        pic.src = url;
      }
    })
    .catch(() => {}); // the smaller picture stays
}
