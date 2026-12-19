/*
 * The Kingfisher bird in the chat tab:
 * - The perch: when no chat is open (#noConvScreen), the bird sits on a branch above the water. Thunderbird's
 *   text and buttons stay below it. ui/chatlist.css animates it; with "reduce motion" in the system settings, it does
 *   not move. Talk chats have no close button: Escape closes the open Talk chat, from the conversation list or from
 *   the chat itself.
 * - The start mark: the bird above "Start of the conversation." (talkAccount._startMark, msgstyle/main.css).
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { h, talkConvOf } from "./talkUiCommon.sys.mjs";

const IMAGE = "chrome://nctalkstyle/content/kingfisher.png";
const SVG = "http://www.w3.org/2000/svg";

function svg(doc, tag, attrs, children = []) {
  const el = doc.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, v);
  }
  el.append(...children);
  return el;
}

/**
 * Escape that nothing else used (cancel an edit or a reply, close the @ list) closes the open Talk chat. The focus
 * goes to the conversation list: its current row stays, so the focus selects no chat.
 */
function closeOnEscape(doc, signal) {
  const list = doc.getElementById("contactlistbox");
  doc.getElementById("chatPanel")?.addEventListener(
    "keydown",
    event => {
      const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
      if (event.key !== "Escape" || !plain || event.defaultPrevented) {
        return;
      }
      if (!event.target.closest?.("#contactlistbox, chat-conversation") || !talkConvOf(list?.selectedItem?.conv)) {
        return;
      }
      event.preventDefault();
      list.clearSelection(); // Thunderbird then shows #noConvScreen
      list.focus();
    },
    { signal },
  );
}

/** The perch on the empty chat screen. Removed with the add-on's other elements (talkUi.clearListMarks). */
export function setupPerch(win, st) {
  const doc = win.document;
  closeOnEscape(doc, st.ac.signal);
  const screen = doc.getElementById("noConvScreen");
  const box = doc.getElementById("noConvBox");
  if (!screen || !box || doc.getElementById("nctalk-perch")) {
    return;
  }
  // The branch passes under the feet of the bird (chatlist.css puts the bird on it). Coordinates: the 240x200 scene.
  const branch = svg(doc, "svg", { class: "nctalk-perch-branch", viewBox: "0 0 240 200" }, [
    svg(doc, "path", { class: "nctalk-perch-wood", d: "M -4 146 Q 90 128 244 122" }),
    svg(doc, "path", { class: "nctalk-perch-wood nctalk-perch-twig", d: "M 186 123 Q 200 112 214 100" }),
    svg(doc, "path", { class: "nctalk-perch-leaf", d: "M 214 100 Q 226 88 238 92 Q 228 104 214 100 Z" }),
    svg(doc, "path", { class: "nctalk-perch-leaf", d: "M 30 140 Q 22 152 10 152 Q 16 140 30 140 Z" }),
  ]);
  const perch = h(doc, "div", { id: "nctalk-perch", "aria-hidden": "true" }, [
    h(doc, "div", { class: "nctalk-perch-water" }),
    branch,
    h(doc, "img", { class: "nctalk-perch-bird", src: IMAGE, alt: "" }),
  ]);
  screen.insertBefore(perch, box);
}
