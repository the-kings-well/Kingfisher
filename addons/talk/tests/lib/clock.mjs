// A fake clock for the add-on's timers (Thunderbird's Timer module) and for Date.now(). A timer runs only when a
// test moves the clock with advance(), so a test controls each poll and each retry.

const timers = new Map(); // id -> {at, fn, args, every}
let nextId = 1;
let now = Date.now();

/** Wait until all promise chains that do not wait for a timer are done. */
export async function settle(rounds = 3) {
  for (let i = 0; i < rounds; i++) {
    await new Promise(r => setImmediate(r));
  }
}

function add(fn, ms, args, every) {
  const id = nextId++;
  timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args, every });
  return id;
}

export const clock = {
  setTimeout: (fn, ms, ...args) => add(fn, ms, args, 0),
  setInterval: (fn, ms, ...args) => add(fn, ms, args, Math.max(1, Number(ms) || 0)),
  clearTimeout: id => timers.delete(id),
  clearInterval: id => timers.delete(id),

  get now() {
    return now;
  },

  /** The delays of the timers that wait now, in ms from now, sorted. */
  pending() {
    return [...timers.values()].map(t => t.at - now).sort((a, b) => a - b);
  },

  /** Move the clock by ms. Each timer that is due runs in time order; the promises settle after each one. */
  async advance(ms) {
    const end = now + ms;
    await settle();
    for (;;) {
      let next = null;
      for (const [id, t] of timers) {
        if (t.at <= end && (!next || t.at < next[1].at)) {
          next = [id, t];
        }
      }
      if (!next) {
        break;
      }
      const [id, t] = next;
      now = t.at;
      if (t.every) {
        t.at += t.every;
      } else {
        timers.delete(id);
      }
      t.fn(...t.args);
      await settle(6); // a request with its answer takes some rounds
    }
    now = end;
  },

  /** Remove all timers, for example after a test stops an account. */
  reset() {
    timers.clear();
  },
};

Date.now = () => now;
