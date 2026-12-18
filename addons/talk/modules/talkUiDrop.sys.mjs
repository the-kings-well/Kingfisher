/*
 * Paste and drop of files, as in Teams. A picture or a file that you paste into the input box, or files that you
 * drop on the input card or on the messages, go into the card as chips (the same as 📎 Attach files). Send then
 * sends them, with the text as the caption. Thunderbird's input box is a plain text box: without this, a pasted
 * picture did nothing.
 */
import { signalOf, talkConvOf } from "./talkUiCommon.sys.mjs";

const hasFiles = dt => [...(dt?.types || [])].includes("Files");

/** The files of a drop, without folders (a folder cannot be sent). */
function droppedFiles(dt) {
  const items = [...(dt?.items || [])].filter(i => i.kind === "file");
  if (!items.length) {
    return [...(dt?.files || [])];
  }
  return items
    .filter(i => !i.webkitGetAsEntry?.()?.isDirectory)
    .map(i => i.getAsFile())
    .filter(Boolean);
}

/** dragover, dragleave and drop on one target: the files go to the card of view. */
function dropTarget(target, view, signal) {
  const card = () => (talkConvOf(view._conv) ? view._nctalkCard : null);
  target.addEventListener(
    "dragover",
    event => {
      if (hasFiles(event.dataTransfer) && card()) {
        event.preventDefault(); // allows the drop (and no other drop action, such as opening the file)
        event.dataTransfer.dropEffect = "copy";
        view.setAttribute("nctalk-drop", "");
      }
    },
    { signal },
  );
  target.addEventListener("dragleave", () => view.removeAttribute("nctalk-drop"), { signal });
  target.addEventListener(
    "drop",
    event => {
      view.removeAttribute("nctalk-drop");
      if (!hasFiles(event.dataTransfer) || !card()) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      card().addFiles(droppedFiles(event.dataTransfer));
    },
    { signal },
  );
}

/** True when text is only the paths or file:// addresses of the files (a file manager copies them with the files). */
export function onlyPathsOf(text, files) {
  const name = line => {
    const last = line.replace(/\/+$/, "").split("/").pop();
    try {
      return decodeURIComponent(last);
    } catch (e) {
      return last;
    }
  };
  const lines = String(text)
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  return lines.every(
    l => /^(file:\/\/|\/|[A-Za-z]:\\)/.test(l) && files.some(f => f.name === name(l.replace(/\\/g, "/"))),
  );
}

/**
 * True when the text of a paste only names the pasted files: nothing, their paths, or the addresses and <img> tags
 * that a browser or an image viewer copies with a picture.
 */
export function onlyNamesFiles(text, files) {
  const words = String(text)
    .replace(/<(img|meta)\b[^>]*>/gi, " ")
    .split(/\s+/)
    .filter(Boolean);
  const address = w => /^(https?:|file:|data:|\/[^/\s])/i.test(w);
  return words.every(address) || onlyPathsOf(text, files);
}

/**
 * A paste into the input box of view: files and pictures in the clipboard go into the card. Text first: a copy from
 * a table or a document can carry a picture of it as well. But a file manager, a browser and an image viewer copy
 * a picture or a file with its path or address as text: then the files. Returns true when it took the paste.
 */
export function pasteFiles(view, event) {
  const dt = event.clipboardData;
  const files = [...(dt?.files || [])];
  const text = dt?.getData("text/plain") || "";
  if (!files.length || !onlyNamesFiles(text, files) || !talkConvOf(view._conv)) {
    return false;
  }
  if (!view._nctalkCard?.addFiles(files)) {
    return false;
  }
  event.preventDefault();
  return true;
}

/** Paste into the input box, and drop on the input card, of one conversation view. */
export function acceptFiles(view) {
  const signal = signalOf(view.ownerDocument.defaultView);
  view.inputBox.addEventListener("paste", event => pasteFiles(view, event), { signal });
  dropTarget(view, view, signal);
}

/** Drop on the messages of a view (its conversation document). browser: the view's conversation browser. */
export function acceptDropsInMessages(doc, browser) {
  const view = browser?.closest?.("chat-conversation");
  if (view) {
    dropTarget(doc, view, signalOf(view.ownerDocument.defaultView)); // the add-on's unload removes the listeners
  }
}
