/*
 * The next meeting of a Talk group, at the top of the participants pane: its title and when it starts. No
 * buttons: a right-click on the card gives "Open in Calendar". After the start the card shows "Now" (the call bar
 * above the chat has Join). The data comes from EventService (core/talkEvents.mjs), the texts from core/talkCard.mjs.
 * Part of the window integration, see talkUi.sys.mjs.
 */
import { hasMeetings, meetingTitle, meetingWhen } from "../core/talkCard.mjs";
import { h, signalOf, talkConvOf, windows } from "./talkUiCommon.sys.mjs";
import { log } from "./platformChrome.sys.mjs";

const TICK_MS = 30 * 1000; // the relative time ("in 25 min") and a new request after the TTL

/** Opens a link in the browser. An object, so the e2e tests can replace open(). */
export const meetingLinks = {
  open(url) {
    const { openLinkExternally } = ChromeUtils.importESModule("resource:///modules/LinkHelper.sys.mjs");
    openLinkExternally(url);
  },
};

function cardOf(win) {
  const doc = win.document;
  let box = doc.getElementById("nctalk-meeting");
  if (box) {
    return box;
  }
  const pane = doc.querySelector("#contextPane .conv-chat");
  if (!pane) {
    return null;
  }
  const title = h(doc, "div", { class: "nctalk-meeting-title", dir: "auto" });
  const when = h(doc, "div", { class: "nctalk-meeting-when" });
  box = h(doc, "div", { id: "nctalk-meeting", tabindex: "0", hidden: "hidden" }, [
    h(doc, "div", { class: "nctalk-meeting-head" }, ["Next meeting"]),
    h(doc, "div", { class: "nctalk-meeting-card" }, [title, when]),
  ]);
  pane.insertBefore(box, pane.firstChild);
  box.addEventListener(
    "contextmenu",
    event => {
      const link = box._nctalkLink;
      if (!link) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const menu = meetingMenu(win);
      if (event.screenX || event.screenY) {
        menu.openPopupAtScreen(event.screenX, event.screenY, true, event);
      } else {
        menu.openPopup(box, "after_start"); // the Menu key
      }
    },
    { signal: signalOf(win) },
  );
  return box;
}

function meetingMenu(win) {
  const doc = win.document;
  let menu = doc.getElementById("nctalk-meeting-menu");
  if (menu) {
    return menu;
  }
  menu = doc.createXULElement("menupopup");
  menu.id = "nctalk-meeting-menu";
  const item = doc.createXULElement("menuitem");
  item.setAttribute("label", "Open in Calendar");
  item.addEventListener(
    "command",
    () => {
      const link = doc.getElementById("nctalk-meeting")?._nctalkLink;
      if (link) {
        meetingLinks.open(link);
      }
    },
    { signal: signalOf(win) },
  );
  menu.append(item);
  (doc.getElementById("mainPopupSet") || doc.documentElement).append(menu);
  return menu;
}

/** Show the next meeting of the selected conversation, or hide the card. Asks the server after the TTL. */
export function updateMeeting(win) {
  const st = windows.get(win);
  if (!st) {
    return;
  }
  const c = talkConvOf(st.list?.selectedItem?.conv);
  const room = c && (c.talkAccount.rooms?.get(c.token) || c.room);
  const existing = win.document.getElementById("nctalk-meeting");
  if (!hasMeetings(room)) {
    existing?.setAttribute("hidden", "hidden");
    return;
  }
  c.talkAccount.events?.refresh(c.token, () => updateMeeting(win));
  const event = c.talkAccount.events?.cached(c.token);
  if (!event) {
    existing?.setAttribute("hidden", "hidden");
    return;
  }
  const box = cardOf(win);
  if (!box) {
    return;
  }
  const when = meetingWhen(event.start);
  const title = event.summary || "Meeting";
  const titleEl = box.querySelector(".nctalk-meeting-title");
  const whenEl = box.querySelector(".nctalk-meeting-when");
  if (titleEl.textContent !== title) {
    titleEl.textContent = title;
  }
  if (whenEl.textContent !== when.text) {
    whenEl.textContent = when.text;
  }
  box.title = meetingTitle(event);
  box._nctalkLink = event.link || "";
  box.toggleAttribute("nctalk-now", when.now);
  box.removeAttribute("hidden");
}

/** The card follows the selected conversation and the clock. Ends with the window's signal. */
export function setupMeeting(win, st) {
  const update = () => {
    try {
      updateMeeting(win);
    } catch (e) {
      log.error("meeting", e);
    }
  };
  st.list.addEventListener("select", update, { signal: st.ac.signal });
  const timer = win.setInterval(update, TICK_MS);
  st.ac.signal.addEventListener("abort", () => win.clearInterval(timer));
}
