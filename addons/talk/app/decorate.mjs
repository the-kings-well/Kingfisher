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

/**
 * The pictures of a message in its text. A picture takes the place of its file link ("📎 name"); the link stays
 * (hidden) for "Open in Nextcloud". A picture that cannot load gives the link back, so the message is never empty.
 * onLoad(): a picture is on screen (the view stays at the bottom).
 */
export function addPictures(text, entry, session, onLoad) {
  const doc = text.ownerDocument;
  const body = text.querySelector(":scope > .ib-msg-txt") || text;
  for (const f of entry.images || []) {
    const a = [...body.querySelectorAll("a")].find(x => x.getAttribute("href") === f.link && f.link) || null;
    const img = hIn(doc, "img", { class: "nctalk-media", alt: f.name });
    img.dataset.nctalkFile = f.id;
    if (/\/stickers\//i.test(f.path) || (f.width && f.width <= 200)) {
      img.classList.add("sticker");
    }
    if (f.width > 0 && f.height > 0) {
      img.style.aspectRatio = `${f.width} / ${f.height}`; // keeps its place while it loads: the view does not jump
    }
    let prevText = null;
    if (a) {
      const prev = a.previousSibling;
      if (prev?.nodeType === Node.TEXT_NODE && prev.data.endsWith("📎 ")) {
        prevText = prev;
        prev.data = prev.data.slice(0, -"📎 ".length);
      }
      a.classList.add("nctalk-media-link");
      a.after(img);
    } else {
      body.append(img);
    }
    img.addEventListener("click", e => {
      e.preventDefault();
      e.stopPropagation();
      openViewer(doc, session, f, img, a);
    });
    img.addEventListener("load", onLoad);
    (session.images?.messageImage(f) ?? Promise.reject(new Error("not connected")))
      .then(url => (img.src = url))
      .catch(() => {
        img.remove();
        if (a) {
          a.classList.remove("nctalk-media-link");
          if (prevText) {
            prevText.data += "📎 ";
          }
        }
      });
  }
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
