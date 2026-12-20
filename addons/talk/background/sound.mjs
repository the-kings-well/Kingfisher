/*
 * The sound of a new message: a short chime of two notes, made with Web Audio (no sound file). Messages that come
 * close together give one sound.
 */
const NOTES = [
  [880, 0], // Hz, start (s)
  [1318.5, 0.11],
];
const NOTE_S = 0.25;
const VOLUME = 0.12;
const GAP_MS = 3000;

export class Chime {
  #AudioContext;
  #ctx = null;
  #last = -Infinity;

  /** AudioContext: the class of the page (globalThis.AudioContext). */
  constructor(AudioContext) {
    this.#AudioContext = AudioContext;
  }

  play() {
    const now = Date.now();
    if (now - this.#last < GAP_MS) {
      return;
    }
    this.#last = now;
    this.#ctx ||= new this.#AudioContext();
    const ctx = this.#ctx;
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
    const t0 = ctx.currentTime;
    for (const [freq, at] of NOTES) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = t0 + at;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(VOLUME, start + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + NOTE_S);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + NOTE_S);
    }
  }
}
