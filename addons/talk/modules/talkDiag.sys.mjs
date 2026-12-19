/*
 * Diagnostics for UI problems that tests outside Thunderbird cannot show.
 * Active only when a Talk account has the option "Debug log" on. Output goes to the Error Console as
 * "nctalk diag: <event> <json>". It holds sizes, states, counts and times. It never holds message text,
 * names, user ids, tokens or file names.
 */
import { IMServices } from "resource:///modules/IMServices.sys.mjs";
import { talkAccountOf } from "./talkAccount.sys.mjs";
import { log } from "./platformChrome.sys.mjs";

const PRPL = "prpl-nctalk";
let cached = { at: 0, on: false };

export function diagOn() {
  const now = Date.now();
  if (now - cached.at > 10000) {
    let on = false;
    try {
      for (const a of IMServices.accounts.getAccounts()) {
        if (a.protocol?.id === PRPL && talkAccountOf(a)?.getBool("debugLog")) {
          on = true;
          break;
        }
      }
    } catch (e) {
      on = false;
    }
    cached = { at: now, on };
  }
  return cached.on;
}

export function diag(event, data = {}) {
  if (diagOn()) {
    log.info(`diag: ${event} ${JSON.stringify(data)}`);
  }
}

/** Size and display of an element: {w, h, d} or null. */
function box(el) {
  if (!el) {
    return null;
  }
  const r = el.getBoundingClientRect();
  const cs = el.ownerDocument.defaultView.getComputedStyle(el);
  return { w: Math.round(r.width), h: Math.round(r.height), d: cs.display, ov: cs.overflow, hidden: !!el.hidden };
}

/** The layout of one conversation view: the parts of the input card and the message area. */
export function layoutReport(view) {
  const bottom = view.convBottom;
  const card = view._nctalkCard;
  return {
    view: box(view),
    nctalkView: view.hasAttribute("nctalk-view"),
    card: !!card,
    top: box(view.querySelector(".conv-top")),
    splitter: box(view.querySelector(":scope > .splitter, :scope > splitter")),
    bottom: box(bottom),
    bottomStyleHeight: bottom?.style.height || "",
    input: box(card?.box || view.inputBox),
    toolbar: box(card?.toolbar),
    tools: box(card?.tools),
    toolbarInBottom: !!card && card.toolbar.parentNode === bottom,
    children: [...view.children].map(c => c.className || c.localName),
    avatars: avatarReport(view),
  };
}

/** Counts only: message avatars, participants pane, header picture. */
function avatarReport(view) {
  const doc = view.ownerDocument;
  const cdoc = view.convBrowser?.contentDocument;
  const msgAv = cdoc ? [...cdoc.querySelectorAll(".msg > .av")] : [];
  const nick = [...doc.querySelectorAll("#nicklist richlistitem")];
  const icon = doc.querySelector("#conv-top-info .userIcon");
  const shape = el => (el ? doc.defaultView.getComputedStyle(el).borderRadius : "");
  return {
    msg: msgAv.length,
    msgImg: msgAv.filter(a => a.querySelector("img")?.complete).length,
    msgShape: msgAv[0] ? cdoc.defaultView.getComputedStyle(msgAv[0]).borderRadius : "",
    nick: nick.length,
    nickTalk: nick.filter(i => i.hasAttribute("nctalk-nick")).length,
    nickImg: nick.filter(i => i.querySelector(".nctalk-nick-av img")).length,
    header: icon ? (icon.getAttribute("src") || "").split(":")[0] || "none" : "missing",
    headerShape: shape(icon),
  };
}

// Counters, reported every minute while diagnostics are on.
const counts = { avatarOk: 0, avatarFail: {}, avatarFirstMs: 0, avatarLastMs: 0, listPasses: 0, listMs: 0 };
const started = Date.now();

// Showing messages, and how busy the window was. Reported every minute, then reset.
//   fills:     messages shown in a view (one batch: one fill); slowFills: waited and showed more than SLOW_FILL_MS
//   fillWaitMax: the longest wait from "queued" to the first message on screen (ms)
//   timerSteps:  steps that no idle time came for (a timer did them, see talkUiMessages.fillSoon)
//   lagMax, lag100, lag500, lagMs: a timer due every LAG_STEP_MS ran this much late (the window was busy):
//     the largest delay, the number of delays over 100 and over 500 ms, and their sum (about the busy time)
const SLOW_FILL_MS = 300;
const LAG_STEP_MS = 200;
const perf = { fills: 0, slowFills: 0, fillWaitMax: 0, timerSteps: 0, lagMax: 0, lag100: 0, lag500: 0, lagMs: 0 };

/** One batch of messages is on screen. fill: {messages, waitMs, ms, timerSteps}. Slow ones go to the log. */
export function noteFill(fill) {
  perf.fills++;
  perf.timerSteps += fill.timerSteps;
  perf.fillWaitMax = Math.max(perf.fillWaitMax, fill.waitMs);
  if (fill.waitMs + fill.ms >= SLOW_FILL_MS) {
    perf.slowFills++;
    diag("view-fill", fill);
  }
}

/** Measures how late a regular timer runs: a busy window delays it. Runs only while diagnostics are on. */
let lagTimer = null;
function lagSampler(win, on) {
  if (!on) {
    win.clearInterval(lagTimer);
    lagTimer = null;
    return;
  }
  if (lagTimer) {
    return;
  }
  let last = ChromeUtils.now();
  lagTimer = win.setInterval(() => {
    const now = ChromeUtils.now();
    const late = Math.max(0, now - last - LAG_STEP_MS);
    last = now;
    perf.lagMax = Math.max(perf.lagMax, Math.round(late));
    perf.lagMs += late;
    perf.lag100 += late > 100 ? 1 : 0;
    perf.lag500 += late > 500 ? 1 : 0;
  }, LAG_STEP_MS);
}

export function countAvatar(ok, err) {
  const t = Date.now() - started;
  if (ok) {
    counts.avatarOk++;
    counts.avatarFirstMs ||= t;
    counts.avatarLastMs = t;
    return;
  }
  const reason = err?.status
    ? `http-${err.status}`
    : err?.message === "not an image"
      ? "not-raster"
      : err?.message === "no avatar"
        ? "not-a-user"
        : err?.message === "no room"
          ? "no-room"
          : err?.kind || "other";
  counts.avatarFail[reason] = (counts.avatarFail[reason] || 0) + 1;
}

export function countListPass(ms) {
  counts.listPasses++;
  counts.listMs += ms;
}

let timer = null;
export function startDiagTimer(win) {
  if (timer) {
    return;
  }
  lagSampler(win, diagOn());
  timer = win.setInterval(() => {
    const on = diagOn();
    if (on) {
      diag("minute", { ...counts, listMs: Math.round(counts.listMs), ...perf, lagMs: Math.round(perf.lagMs) });
    }
    counts.listPasses = 0;
    counts.listMs = 0;
    Object.keys(perf).forEach(k => (perf[k] = 0));
    lagSampler(win, on); // starts or stops with the Debug log option
  }, 60000);
  win.addEventListener("unload", () => {
    win.clearInterval(timer);
    timer = null;
    lagSampler(win, false);
  });
}
