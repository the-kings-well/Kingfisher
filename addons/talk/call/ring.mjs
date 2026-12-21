/*
 * The ring window of an incoming call (core/talkCall.mjs). It finds its ring record with ?ring=id.
 * The ring tone comes from an oscillator, so the add-on has no audio file. Names go in as text only.
 */
import { fillAvatar, initials } from "../app/avatar.mjs";
import { backgroundApp } from "../app/dom.mjs";

const TONE_EVERY_MS = 2500;
const $ = id => document.getElementById(id);
const { app } = await backgroundApp();
const ring = app.ringRecord(new URLSearchParams(location.search).get("ring"));
let audio = null;
let toneTimer = null;

/** Two short notes, again every TONE_EVERY_MS. */
function tone() {
  try {
    audio ||= new AudioContext();
    const t0 = audio.currentTime;
    for (const [freq, at] of [
      [784, 0],
      [988, 0.18],
    ]) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, t0 + at);
      gain.gain.linearRampToValueAtTime(0.15, t0 + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + at + 0.45);
      osc.connect(gain).connect(audio.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + 0.5);
    }
  } catch (e) {
    // no audio device
  }
}

function stopTone() {
  clearInterval(toneTimer);
  audio?.close().catch(() => {});
  audio = null;
}

function setup() {
  if (!ring) {
    window.close();
    return;
  }
  document.title = `Incoming call – ${ring.title}`;
  $("ring-name").textContent = ring.title;
  $("ring-text").textContent = ring.oneToOne ? "is calling you" : "A call started in this conversation";
  $("ring-busy").hidden = !ring.busy;
  if (ring.actorId) {
    fillAvatar($("ring-avatar"), ring.calls.images, "users", ring.actorId, ring.title);
  } else {
    $("ring-avatar").textContent = initials(ring.title);
  }
  $("accept-video").addEventListener("click", () => {
    stopTone();
    ring.accept({ video: true });
  });
  $("accept-audio").addEventListener("click", () => {
    stopTone();
    ring.accept({ video: false });
  });
  $("decline").addEventListener("click", () => {
    stopTone();
    ring.decline();
  });
  window.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      ring.decline();
    }
  });
  window.addEventListener("pagehide", stopTone); // the background declines when you close the window
  tone();
  toneTimer = setInterval(tone, TONE_EVERY_MS);
}

setup();
document.body.dataset.ready = "1";
