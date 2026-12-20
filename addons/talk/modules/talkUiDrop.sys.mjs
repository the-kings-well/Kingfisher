/*
 * Paste and drop of files, as in Teams. A picture or a file that you paste into the input box, or files that you
 * drop on the input card or on the messages, go into the card as chips (the same as 📎 Attach files). Send then
 * sends them, with the text as the caption.
 */
import { onlyNamesFiles } from "../core/talkFiles.mjs";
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

/** Drop on the input card of one conversation view. The input box calls pasteFiles for a paste. */
export function acceptFiles(view) {
  dropTarget(view, view, signalOf(view.ownerDocument.defaultView));
}

/** Drop on the messages of a view (its conversation document). browser: the view's conversation browser. */
export function acceptDropsInMessages(doc, browser) {
  const view = browser?.closest?.("chat-conversation");
  if (view) {
    dropTarget(doc, view, signalOf(view.ownerDocument.defaultView)); // the add-on's unload removes the listeners
  }
}
