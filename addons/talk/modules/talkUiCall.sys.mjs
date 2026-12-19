/*
 * Calls in the main window (part of the window integration, see talkUi.sys.mjs):
 * - The call bar at the top of each Talk conversation: start an audio or video call, join a call in progress, and
 *   while in the call: mute, show the call window, leave.
 * - A call marker on the conversation list items of rooms with a call.
 * The bars and markers update on the observer topic CALL_TOPIC (talkCall) and when the view changes.
 */
import { CALL_TOPIC, activeCall } from "./talkCall.sys.mjs";
import { h, setAttr, talkConvOf, windows } from "./talkUiCommon.sys.mjs";
import { log } from "./platformChrome.sys.mjs";

const ONE_TO_ONE = 1;

/** A button of the call bar. icon: an outline icon of ui/icons (chatlist.css) in place of the text. */
function button(doc, cls, text, title, onClick, icon = "") {
  const b = icon
    ? h(doc, "button", { class: `nctalk-call-btn icon ${cls}`, type: "button", title, "aria-label": text }, [
        h(doc, "span", { class: `nctalk-icon i-${icon}` }),
      ])
    : h(doc, "button", { class: `nctalk-call-btn ${cls}`, type: "button", title }, [text]);
  b.addEventListener("click", onClick);
  return b;
}

/** The call bar of a conversation view (chat-conversation element). Built once, updated with updateCallBar. */
function barOf(view) {
  if (view._nctalkCallBar) {
    return view._nctalkCallBar;
  }
  const doc = view.ownerDocument;
  const conv = () => talkConvOf(view._conv);
  const start = video => {
    const c = conv();
    if (c) {
      c.talkAccount.calls.start(c.token, { video, prejoin: c.room?.type !== ONE_TO_ONE });
    }
  };
  const status = h(doc, "span", { class: "nctalk-call-status", role: "status" });
  const parts = {
    status,
    audio: button(doc, "audio", "Audio call", "Start an audio call", () => start(false), "call"),
    video: button(doc, "video", "Video call", "Start a video call", () => start(true), "video"),
    join: button(doc, "join", "Join call", "Join the call", () => start(false)),
    joinVideo: button(doc, "join-video", "Join with video", "Join the call with the camera on", () => start(true)),
    mute: button(doc, "mute", "Mute", "Microphone on or off", () => activeCall()?.controls?.toggleMic()),
    show: button(doc, "show", "Show call", "Show the call window", () => activeCall()?.window?.focus()),
    leave: button(doc, "leave", "Leave", "Leave the call", () => activeCall()?.controls?.hangUp()),
  };
  const bar = h(doc, "div", { class: "nctalk-call-bar", hidden: "true" }, [
    status,
    h(doc, "span", { class: "nctalk-call-spacer" }),
    parts.audio,
    parts.video,
    parts.join,
    parts.joinVideo,
    parts.mute,
    parts.show,
    parts.leave,
  ]);
  bar._parts = parts;
  view.convTop.insertBefore(bar, view.convTop.firstChild);
  view._nctalkCallBar = bar;
  return bar;
}

/** The state of the bar for a conversation. */
export function callBarState({ room, ability, inThisCall, ringing, audioOn }) {
  const hasCall = !!room?.hasCall;
  const never = !ability.start && !ability.join && !ability.reason; // Note to self, changelog
  if (!room || never) {
    return { visible: false };
  }
  if (inThisCall) {
    return { visible: true, status: "In call", show: ["mute", "show", "leave"], muted: !audioOn };
  }
  const status = ringing ? "Incoming call" : hasCall ? "Call in progress" : "";
  return {
    visible: true,
    status,
    show: hasCall ? ["join", "joinVideo"] : ["audio", "video"],
    disabled: hasCall ? !ability.join : !ability.start,
    reason: ability.reason,
    active: hasCall,
  };
}

export function updateCallBar(view) {
  const c = talkConvOf(view?._conv);
  if (!c && !view?._nctalkCallBar) {
    return;
  }
  const bar = barOf(view);
  if (!c || c.threadId) {
    bar.hidden = true; // a thread opens as its own chat: its calls are the calls of the room
    return;
  }
  const account = c.talkAccount;
  const session = account.calls.callIn(c.token);
  const state = callBarState({
    room: account.rooms.get(c.token),
    ability: account.calls.ability(c.token),
    inThisCall: !!session,
    ringing: account.calls.isRinging(c.token),
    audioOn: session?.controls?.audioOn() ?? true,
  });
  bar.hidden = !state.visible;
  if (!state.visible) {
    return;
  }
  setAttr(bar, "active", !!state.active || !!session);
  bar._parts.status.textContent = state.status;
  for (const [name, el] of Object.entries(bar._parts)) {
    if (name === "status") {
      continue;
    }
    el.hidden = !state.show.includes(name);
    el.disabled = !!state.disabled;
    if (state.reason && state.disabled) {
      el.title = state.reason;
    }
  }
  bar._parts.mute.textContent = state.muted ? "Unmute" : "Mute";
}

/** The call marker of the list items: rooms with a call. Also after each list pass (items are rebuilt). */
export function updateListMarkers(win) {
  const list = win.document.getElementById("contactlistbox");
  for (const item of list?.querySelectorAll("richlistitem[is='chat-imconv-richlistitem']") || []) {
    const c = talkConvOf(item.conv);
    const room = c && !c.threadId ? c.talkAccount.rooms.get(c.token) : null;
    setAttr(item, "nctalk-call", !!room?.hasCall);
  }
}

function updateWindow(win) {
  for (const view of win.document.querySelectorAll("chat-conversation")) {
    try {
      updateCallBar(view);
    } catch (e) {
      log.error("call bar", e);
    }
  }
  updateListMarkers(win);
}

const observer = {
  QueryInterface: ChromeUtils.generateQI(["nsIObserver", "nsISupportsWeakReference"]),
  observe() {
    for (const win of windows.keys()) {
      updateWindow(win);
    }
  },
};
let observing = false;

export function setupCalls(win) {
  if (!observing) {
    Services.obs.addObserver(observer, CALL_TOPIC);
    observing = true;
  }
  updateWindow(win);
}

/** After the window left `windows`. restore: the add-on stops, remove the bars. The last window: no observer. */
export function removeCalls(win, restore) {
  for (const view of restore ? win.document.querySelectorAll("chat-conversation") : []) {
    view._nctalkCallBar?.remove();
    delete view._nctalkCallBar;
  }
  if (observing && windows.size === 0) {
    Services.obs.removeObserver(observer, CALL_TOPIC);
    observing = false;
  }
}
