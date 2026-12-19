/*
 * The next meeting of a Talk group, at the top of the participants pane: its title and when it starts. No
 * buttons: a right-click on the card gives "Open in Calendar". After the start the card shows "Now" (the call bar
 * above the chat has Join). The data comes from EventService (core/talkEvents.mjs). Part of the window integration, see
 * talkUi.sys.mjs.
 */
import { h, signalOf, talkConvOf, windows } from "./talkUiCommon.sys.mjs";
import { log } from "./platformChrome.sys.mjs";

const GROUP_TYPES = new Set([2, 3]); // group and public rooms
const TICK_MS = 30 * 1000; // the relative time ("in 25 min") and a new request after the TTL
const SOON_S = 60 * 60; // "in n min" for a start within this time

/** Opens a link in the browser. An object, so the e2e tests can replace open(). */
export const meetingLinks = {
  open(url) {
    const { openLinkExternally } = ChromeUtils.importESModule("resource:///modules/LinkHelper.sys.mjs");
    openLinkExternally(url);
  },
};

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "Today", "Tomorrow" or "Mon 22 Dec" (the date in your locale). */
function dayLabel(date, now) {
  if (sameDay(date, now)) {
    return "Today";
  }
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (sameDay(date, tomorrow)) {
    return "Tomorrow";
  }
  return new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" }).format(date);
}

function timeLabel(date) {
  return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
}

/**
 * The text under the title: "Today · 14:00 · in 25 min", or "Now · started 5 min ago" after the start.
 * start: Unix time (s). Returns {now: started, text}.
 */
export function meetingWhen(start, nowMs = Date.now()) {
  const date = new Date(start * 1000);
  const now = new Date(nowMs);
  const diff = Math.round(start - nowMs / 1000); // s, negative after the start
  if (diff <= 0) {
    const min = Math.floor(-diff / 60);
    const since = min < 1 ? "started just now" : min < 60 ? `started ${min} min ago` : `started at ${timeLabel(date)}`;
    return { now: true, text: `Now · ${since}` };
  }
  let text = `${dayLabel(date, now)} · ${timeLabel(date)}`;
  if (diff < SOON_S) {
    text += ` · in ${Math.max(1, Math.round(diff / 60))} min`;
  }
  return { now: false, text };
}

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
  if (!room || !GROUP_TYPES.has(room.type)) {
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
  const full = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" }).format(
    new Date(event.start * 1000),
  );
  const titleEl = box.querySelector(".nctalk-meeting-title");
  const whenEl = box.querySelector(".nctalk-meeting-when");
  if (titleEl.textContent !== title) {
    titleEl.textContent = title;
  }
  if (whenEl.textContent !== when.text) {
    whenEl.textContent = when.text;
  }
  box.title = `${title}\n${full}`;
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
