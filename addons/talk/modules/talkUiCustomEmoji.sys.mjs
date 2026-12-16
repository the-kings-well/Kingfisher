/*
 * Custom emoji in the window: the image for ":name:" in messages, reaction pills and pickers, and the "Add emoji"
 * form. The account side (folder, list, upload) is talkCustomEmoji.sys.mjs.
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { EMOJI_MAX_BYTES, emojiNameProblem, splitCustomEmoji } from "./talkCustomEmoji.sys.mjs";
import { cell, h } from "./talkUiCommon.sys.mjs";

const CUSTOM_RE = /^:([a-z0-9_-]{2,32}):$/;
const SIZE = 128; // px: still images are scaled to this size
const SKIP = "code, pre, a, script, style, .nctalk-reactions, .nctalk-custom-emoji";

/** The custom emoji name in a reaction or picker value (":name:"), or "". */
export function customName(value) {
  return CUSTOM_RE.exec(String(value))?.[1] || "";
}

/** An <img> for a known custom emoji. The source loads in the background (media cache). */
export function customImage(doc, acc, item) {
  const img = h(doc, "img", { class: "nctalk-custom-emoji", alt: `:${item.name}:`, title: `:${item.name}:` });
  acc
    .customEmojiURL(item)
    .then(url => (img.src = url))
    .catch(() => img.classList.add("failed"));
  return img;
}

/** Set an element's content to an emoji: the image for a known ":name:", else the text. */
export function setEmojiFace(el, acc, emoji) {
  const item = acc?.customEmojiNow?.().get(customName(emoji));
  el.replaceChildren(item ? customImage(el.ownerDocument, acc, item) : emoji);
}

/**
 * Replace known ":name:" in the message text with the images. Not inside code or links. A message of only emoji
 * (up to 5) shows them large, as in Teams. Loads the list once when it is not there yet.
 */
export function renderCustomEmoji(doc, roots, acc, retry = true) {
  if (!acc?.hasCustomEmoji?.()) {
    return;
  }
  const known = acc.customEmojiNow();
  if (!known.size) {
    if (retry) {
      acc
        .customEmoji()
        .then(list => list.size && renderCustomEmoji(doc, roots, acc, false))
        .catch(() => {});
    }
    return;
  }
  for (const root of roots) {
    const texts = root.matches(".text") ? [root] : root.querySelectorAll(".text");
    for (const text of texts) {
      replaceIn(doc, text, known, acc);
    }
  }
}

function replaceIn(doc, text, known, acc) {
  const walker = doc.createTreeWalker(text, doc.defaultView.NodeFilter.SHOW_TEXT);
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
    n.replaceWith(...parts.map(p => (p.emoji ? customImage(doc, acc, known.get(p.emoji)) : p.text)));
    count += parts.filter(p => p.emoji).length;
  }
  if (count) {
    const onlyEmoji = !text.textContent.replace(/\p{Extended_Pictographic}|\uFE0F|\u200D|\s/gu, "");
    text.classList.toggle("nctalk-jumbo", onlyEmoji && text.querySelectorAll(".nctalk-custom-emoji").length <= 5);
  }
}

/** Picker cells for custom emoji. onPick(":name:"). onDelete(item) only for emoji that you added. */
export function customCells(doc, acc, items, onPick, onDelete) {
  return items.map(item => {
    const c = cell(doc, "nctalk-emoji nctalk-custom", `:${item.name}:`, () => onPick(`:${item.name}:`), [
      customImage(doc, acc, item),
    ]);
    if (onDelete) {
      c.addEventListener("contextmenu", async event => {
        event.preventDefault();
        if (await acc.isMyCustomEmoji(item.name)) {
          onDelete(item);
        }
      });
    }
    return c;
  });
}

/** The image as a custom emoji: GIFs as they are (animation), still images scaled to 128 px PNG. */
async function prepareImage(win, bytes, fileName) {
  const ext = (/\.([a-z0-9]+)$/i.exec(fileName)?.[1] || "").toLowerCase();
  if (ext === "gif") {
    if (bytes.length > EMOJI_MAX_BYTES) {
      throw new Error("The GIF is larger than 256 KB.");
    }
    return { ext: "gif", bytes };
  }
  if (!["png", "jpg", "jpeg", "webp"].includes(ext)) {
    throw new Error("Use a PNG, GIF, WebP or JPEG image.");
  }
  const bitmap = await win.createImageBitmap(new win.Blob([bytes]));
  const scale = Math.min(1, SIZE / Math.max(bitmap.width, bitmap.height));
  const canvas = win.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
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
    .slice(0, 32);
}

/**
 * The "Add emoji" form, shown in place of the picker grid. done(name) after a successful add, done(null) on cancel.
 */
export function addEmojiForm(win, acc, done) {
  const doc = win.document;
  let file = null;
  const preview = h(doc, "img", { class: "nctalk-add-preview", alt: "" });
  const name = h(doc, "input", { class: "nctalk-add-name", type: "text", placeholder: "name", maxlength: "32" });
  const error = h(doc, "div", { class: "nctalk-add-error" });
  const add = h(doc, "button", { class: "nctalk-add-ok", disabled: "true" }, ["Add"]);
  const check = () => {
    const problem = name.value ? emojiNameProblem(name.value, acc._shortcodes, acc.customEmojiNow()) : "";
    error.textContent = problem;
    add.disabled = !file || !name.value || Boolean(problem);
  };
  const choose = () => {
    const fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
    fp.init(win.browsingContext, "Choose an emoji image", Ci.nsIFilePicker.modeOpen);
    fp.appendFilter("Images", "*.png; *.gif; *.webp; *.jpg; *.jpeg");
    fp.open(async rv => {
      if (rv !== Ci.nsIFilePicker.returnOK) {
        return;
      }
      const f = fp.file;
      const bytes = await IOUtils.read(f.path);
      try {
        file = { ...(await prepareImage(win, bytes, f.leafName)) };
      } catch (e) {
        file = null;
        error.textContent = e.message;
        add.disabled = true;
        return;
      }
      const type = { gif: "image/gif", png: "image/png" }[file.ext];
      // A data: URL: the window's content security policy refuses blob: images.
      let text = "";
      for (let i = 0; i < file.bytes.length; i += 0x8000) {
        text += String.fromCharCode(...file.bytes.subarray(i, i + 0x8000));
      }
      preview.src = `data:${type};base64,${win.btoa(text)}`;
      if (!name.value) {
        name.value = nameFromFile(f.leafName);
      }
      check();
    });
  };
  name.addEventListener("input", () => {
    name.value = name.value.toLowerCase();
    check();
  });
  add.addEventListener("click", async () => {
    add.disabled = true;
    error.textContent = "Saving…";
    try {
      await acc.addCustomEmoji(name.value, file.ext, file.bytes);
      done(name.value);
    } catch (e) {
      error.textContent = e.message;
      add.disabled = false;
    }
  });
  return h(doc, "div", { class: "nctalk-add-form" }, [
    h(doc, "div", { class: "nctalk-grid-label" }, ["Add a custom emoji for everyone"]),
    h(doc, "button", { class: "nctalk-add-choose", onclick: choose }, ["Choose image…"]),
    preview,
    name,
    h(doc, "div", { class: "nctalk-emoji-hint" }, ["PNG, GIF, WebP or JPEG. GIFs up to 256 KB keep their animation."]),
    error,
    h(doc, "div", { class: "nctalk-add-buttons" }, [
      h(doc, "button", { class: "nctalk-add-cancel", onclick: () => done(null) }, ["Cancel"]),
      add,
    ]),
  ]);
}
