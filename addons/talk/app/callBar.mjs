/*
 * The call bar at the top of a conversation: start an audio or video call, join a call in progress, and while in the
 * call: mute, show the call window, leave. A thread has no call bar: its calls are the calls of its room.
 */
import { ROOM_TYPE } from "../core/talkApi.mjs";
import { callBarState } from "../core/talkCall.mjs";
import { h } from "./dom.mjs";

// name -> [text, title, icon (app.css .i-…) in place of the text]
const BUTTONS = {
  audio: ["Audio call", "Start an audio call", "call"],
  video: ["Video call", "Start a video call", "video"],
  join: ["Join call", "Join the call"],
  joinVideo: ["Join with video", "Join the call with the camera on"],
  mute: ["Mute", "Microphone on or off"],
  show: ["Show call", "Show the call window"],
  leave: ["Leave", "Leave the call"],
};

export class CallBar {
  #el;
  #session;
  #confirm;
  #status = h("span", { class: "nctalk-call-status", role: "status" });
  #buttons = {};
  #conv = null;

  /** el: the bar. confirm(title, body): the question before you leave another call. track: see backgroundApp(). */
  constructor({ el, session, confirm, track }) {
    this.#el = el;
    this.#session = session;
    this.#confirm = confirm;
    const active = () => session.calls.callIn(this.#conv?.token);
    const actions = {
      audio: () => this.#start(false),
      video: () => this.#start(true),
      join: () => this.#start(false),
      joinVideo: () => this.#start(true),
      mute: () => active()?.controls?.toggleMic(),
      show: () => active()?.window?.focus(),
      leave: () => active()?.controls?.hangUp(),
    };
    for (const [name, [text, title, icon]] of Object.entries(BUTTONS)) {
      const props = { type: "button", title, "data-action": name, onclick: actions[name] };
      this.#buttons[name] = icon
        ? h("button", { class: `nctalk-call-btn icon ${name}`, "aria-label": text, ...props }, [
            h("span", { class: `nctalk-icon i-${icon}` }),
          ])
        : h("button", { class: `nctalk-call-btn ${name}`, ...props }, [text]);
    }
    el.replaceChildren(this.#status, h("span", { class: "nctalk-call-spacer" }), ...Object.values(this.#buttons));
    track(session.on("calls", token => token === this.#conv?.token && this.update()));
  }

  /** The conversation that the page shows, or null. */
  show(conv) {
    this.#conv = conv;
    this.update();
  }

  async #start(video) {
    const conv = this.#conv;
    const prejoin = conv.room?.type !== ROOM_TYPE.ONE_TO_ONE;
    try {
      await this.#session.calls.start(conv.token, { video, prejoin, confirm: this.#confirm });
    } catch (e) {
      conv.systemLine(`No call: ${e.message}`, { error: true });
    }
  }

  update() {
    const { calls, rooms } = this.#session;
    const token = this.#conv?.token;
    if (!token || this.#conv.threadId) {
      this.#el.hidden = true;
      return;
    }
    const call = calls.callIn(token);
    const state = callBarState({
      room: rooms.get(token),
      ability: calls.ability(token),
      inThisCall: !!call,
      ringing: calls.isRinging(token),
      audioOn: call?.controls?.audioOn() ?? true,
    });
    this.#el.hidden = !state.visible;
    if (!state.visible) {
      return;
    }
    this.#el.classList.toggle("active", !!state.active || !!call);
    if (this.#status.textContent !== state.status) {
      this.#status.textContent = state.status;
    }
    for (const [name, button] of Object.entries(this.#buttons)) {
      button.hidden = !state.show.includes(name);
      button.disabled = !!state.disabled;
      button.title = (state.disabled && state.reason) || BUTTONS[name][1];
    }
    this.#buttons.mute.textContent = state.muted ? "Unmute" : "Mute";
  }
}
