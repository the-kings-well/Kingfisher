/*
 * Custom emoji on the Talk page: the image for ":name:" in messages, reaction pills and pickers, and the "Add
 * emoji" form. The session side (folder, list, upload) is EmojiService (core/talkCustomEmoji.mjs).
 */
import {
  EMOJI_MAX_BYTES,
  EMOJI_NAME_MAX,
  customName,
  emojiNameProblem,
  splitCustomEmoji,
} from "../core/talkCustomEmoji.mjs";
import { cell, hIn } from "./dom.mjs";

const SIZE = 128; // px: still images are scaled to this size
const SKIP = "code, pre, a, script, style, .nctalk-reactions, .nctalk-custom-emoji";

/** The attributes of the <img> of a custom emoji. */
export const customAttrs = name => ({ class: "nctalk-custom-emoji", alt: `:${name}:`, title: `:${name}:` });

/** Load the source of an <img> of customAttrs() in the background (image cache). */
export function loadCustomImage(img, session) {
  const item = session.emoji.now().get(customName(img.alt));
  if (item) {
    const now = session.emoji.imageNow(item);
    if (now) {
      img.src = now;
      return;
    }
    session.emoji
      .imageURL(item)
      .then(url => (img.src = url))
      .catch(() => img.classList.add("failed"));
  }
}

/** An <img> for a known custom emoji. */
export function customImage(doc, session, item) {
  const img = hIn(doc, "img", customAttrs(item.name));
  loadCustomImage(img, session);
  return img;
}

/** Set the content of an element to an emoji: the image for a known ":name:", else the text. */
export function setEmojiFace(el, session, emoji) {
  const item = session?.emoji?.now().get(customName(emoji));
  el.replaceChildren(item ? customImage(el.ownerDocument, session, item) : emoji);
}

/**
 * Replace the known ":name:" in the text of a message (an element .text) with the images. Not inside code or links.
 * A message of only emoji (up to 5) shows them large, as in Teams. Loads the list one time when it is not there.
 */
export function renderCustomEmoji(text, session, retry = true) {
  if (!session?.emoji?.available()) {
    return;
  }
  const known = session.emoji.now();
  if (!known.size) {
    if (retry) {
      session.emoji
        .list()
        .then(list => list.size && text.isConnected && renderCustomEmoji(text, session, false))
        .catch(() => {});
    }
    return;
  }
  const doc = text.ownerDocument;
  const walker = doc.createTreeWalker(text, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) {
    const n = walker.currentNode;
    if (n.nodeValue.includes(":") && !n.parentElement?.closest(SKIP)) {
      nodes.push(n);
    }
  }
  let count = 0;
  for (const n of nodes) {
    const parts = splitCustomEmoji(n.nodeValue, known);
    if (!parts.some(p => p.emoji)) {
      continue;
    }
    n.replaceWith(...parts.map(p => (p.emoji ? customImage(doc, session, known.get(p.emoji)) : p.text)));
    count += parts.filter(p => p.emoji).length;
  }
  if (count) {
    const onlyEmoji = !text.textContent.replace(/\p{Extended_Pictographic}|\uFE0F|\u200D|\s/gu, "");
    text.classList.toggle("nctalk-jumbo", onlyEmoji && text.querySelectorAll(".nctalk-custom-emoji").length <= 5);
  }
}

/** Picker cells for custom emoji. onPick(":name:"). onDelete(item): a right-click, only on an emoji that you added. */
export function customCells(doc, session, items, onPick, onDelete) {
  return items.map(item => {
    const c = cell(doc, "nctalk-emoji nctalk-custom", `:${item.name}:`, () => onPick(`:${item.name}:`), [
      customImage(doc, session, item),
    ]);
    if (onDelete) {
      c.addEventListener("contextmenu", async e => {
        e.preventDefault();
        if (await session.emoji.isMine(item.name)) {
          onDelete(item);
        }
      });
    }
    return c;
  });
}

/** The image as a custom emoji: GIFs as they are (animation), still images scaled to 128 px PNG. */
async function prepareImage(file) {
  const ext = (/\.([a-z0-9]+)$/i.exec(file.name)?.[1] || "").toLowerCase();
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (ext === "gif") {
    if (bytes.length > EMOJI_MAX_BYTES) {
      throw new Error("The GIF is larger than 256 KB.");
    }
    return { ext: "gif", bytes };
  }
  if (!["png", "jpg", "jpeg", "webp"].includes(ext)) {
    throw new Error("Use a PNG, GIF, WebP or JPEG image.");
  }
  const bitmap = await createImageBitmap(new Blob([bytes]));
  const scale = Math.min(1, SIZE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  const out = new Uint8Array(await blob.arrayBuffer());
  if (out.length > EMOJI_MAX_BYTES) {
    throw new Error("The image is too large.");
  }
  return { ext: "png", bytes: out };
}

/** A name from the file name: "Party Parrot.gif" -> "party_parrot". */
export function nameFromFile(fileName) {
  return String(fileName)
    .replace(/\.[^.]*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, EMOJI_NAME_MAX);
}

/** The "Add emoji" form, in place of the picker grid. done(name) after an add, done(null) on cancel. */
export function addEmojiForm(session, done) {
  const h = (tag, props, children) => hIn(document, tag, props, children);
  let file = null;
  const preview = h("img", { class: "nctalk-add-preview", alt: "" });
  const name = h("input", { class: "nctalk-add-name", type: "text", placeholder: "name", maxlength: "32" });
  const error = h("div", { class: "nctalk-add-error" });
  const add = h("button", { type: "button", class: "nctalk-add-ok", disabled: true }, ["Add"]);
  const picker = h("input", { type: "file", accept: ".png,.gif,.webp,.jpg,.jpeg", hidden: true });
  const check = () => {
    const problem = name.value ? emojiNameProblem(name.value, session.shortcodes, session.emoji.now()) : "";
    error.textContent = problem;
    add.disabled = !file || !name.value || Boolean(problem);
  };
  picker.addEventListener("change", async () => {
    const chosen = picker.files[0];
    picker.value = "";
    if (!chosen) {
      return;
    }
    try {
      file = await prepareImage(chosen);
    } catch (e) {
      file = null;
      error.textContent = e.message;
      add.disabled = true;
      return;
    }
    URL.revokeObjectURL(preview.src);
    preview.src = URL.createObjectURL(new Blob([file.bytes], { type: file.ext === "gif" ? "image/gif" : "image/png" }));
    if (!name.value) {
      name.value = nameFromFile(chosen.name);
    }
    check();
  });
  name.addEventListener("input", () => {
    name.value = name.value.toLowerCase();
    check();
  });
  add.addEventListener("click", async () => {
    add.disabled = true;
    error.textContent = "Saving…";
    try {
      await session.emoji.add(name.value, file.ext, file.bytes);
      done(name.value);
    } catch (e) {
      error.textContent = e.message;
      add.disabled = false;
    }
  });
  return h("div", { class: "nctalk-add-form" }, [
    h("div", { class: "nctalk-grid-label" }, ["Add a custom emoji for everyone"]),
    h("button", { type: "button", class: "nctalk-add-choose", onclick: () => picker.click() }, ["Choose image…"]),
    picker,
    preview,
    name,
    h("div", { class: "nctalk-emoji-hint" }, ["PNG, GIF, WebP or JPEG. GIFs up to 256 KB keep their animation."]),
    error,
    h("div", { class: "nctalk-add-buttons" }, [
      h("button", { type: "button", class: "nctalk-add-cancel", onclick: () => done(null) }, ["Cancel"]),
      add,
    ]),
  ]);
}
