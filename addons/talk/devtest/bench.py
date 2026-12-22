"""The benchmark of the Talk add-on in the test lab (fake server only): start, open, send, receive, idle cost, load,
memory and draw time.

Usage: python3 -I devtest/bench.py [--ref REF] [--runs 3] [--idle 300] [--load 60] [--delay-ms 80]

The add-on comes from the git ref (default: HEAD); the lab comes from the working tree. Each run uses a new profile
and a new fake server (mockserver.py --bench). Each value in the result is the median of the runs. The result is a
JSON file in devtest/run/bench/. Run it in the dev container, with no other lab on ports 2829 and 8443.
"""

import argparse
import json
import os
import platform
import statistics
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lab  # noqa: E402
from space import APP, OPTIONS, Space  # noqa: E402

OUT = os.path.join(lab.RUN, "bench")
BENCH_ROOM = "GroupBench08"
BENCH_LAST = "See you tomorrow."  # the last message of Bench Room (mockserver.py add_bench_room)
LAZY_ROOM = "DmUserO1x"  # Person 01: an old one-to-one chat
DM_ALEX = "DmAlexx"
TEAM = "GroupTeam1"
BIG_ROOM = "GroupBig06"
DRAWN = 500  # messages of the draw measurement
SAMPLES = 5  # samples of each latency in a run (their median)
CLK = os.sysconf("SC_CLK_TCK")

# --- Probes: the page scripts that know the add-on's UI and internals. Change only this part when they change. ---

# Page script part: the document of the messages, and the end of a drawn frame.
VIEW = """
const d = $('#view').contentDocument;
const frame = () => new Promise(r => w.requestAnimationFrame(r));
const frames = async () => { await frame(); await frame(); };
const row = token => $(`#list .item[data-token="${token}"]`);
const texts = () => [...d.querySelectorAll('#Chat .msg')].slice(-8).map(m => m.textContent);
const hasText = text => texts().some(t => t.includes(text));
"""

# Connect the session: the times from connect() to connected, to the list with all rooms, and to the end of the start.
PROBE_START = """
const s = app.session;
const t0 = Date.now();
s.connect();
let connected = 0, listed = 0, done = 0;
while (!(connected && listed && done) && Date.now() - t0 < 60000) {
  if (!connected && s.connected) connected = Date.now();
  if (!listed && w.document.querySelectorAll('#list .item').length >= args[0]) listed = Date.now();
  if (!done && s.sync.started) done = Date.now();
  await sleep(5);
}
return { connectAt: t0, connectedMs: connected - t0, listMs: listed - t0, startDoneMs: done - t0 };
"""

# Click the row of a conversation, and wait until the message with the text is drawn.
PROBE_OPEN = (
    VIEW
    + """
const [token, text] = args;
const t0 = w.performance.now();
row(token).click();
while (!(w.document.body.dataset.chat === token && hasText(text)) && w.performance.now() - t0 < 30000) await frame();
await frames();
return { ms: Math.round(w.performance.now() - t0), shown: hasText(text) };
"""
)

# Press Enter in the input box, and wait for the message.
PROBE_SEND = (
    VIEW
    + """
const enter = new window.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true });
const t0 = w.performance.now();
window.document.getElementById('input').dispatchEvent(enter);
while (!hasText(args[0]) && w.performance.now() - t0 < 30000) await frame();
await frames();
return { ms: Math.round(w.performance.now() - t0), shown: hasText(args[0]) };
"""
)

# Attach `count` pictures (about 1 MB each), press Enter, and wait until all of them are drawn.
PROBE_PICTURES = (
    VIEW
    + """
const [name, count] = args;
const canvas = window.document.createElement('canvas');
[canvas.width, canvas.height] = [640, 480];
const dt = new w.DataTransfer();
for (let i = 0; i < count; i++) {
  const noise = new w.ImageData(640, 480);
  for (let at = 0; at < noise.data.length; at += 65536) {
    w.crypto.getRandomValues(noise.data.subarray(at, at + 65536));
  }
  for (let at = 3; at < noise.data.length; at += 4) noise.data[at] = 255;
  canvas.getContext('2d').putImageData(noise, 0, 0);
  const blob = await new Promise(r => canvas.toBlob(r, 'image/png'));
  dt.items.add(new w.File([blob], `${name}-${i}.png`, { type: 'image/png' }));
}
const picker = window.document.getElementById('filePicker');
picker.files = dt.files;
picker.dispatchEvent(new w.Event('change'));
while (window.document.querySelectorAll('#chips > *').length < count) await frame();
const drawn = () => [...d.querySelectorAll('img.nctalk-media')].filter(i => i.alt.startsWith(name) && i.naturalWidth).length;
const enter = new window.KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true });
const t0 = w.performance.now(), at = Date.now();
window.document.getElementById('input').dispatchEvent(enter);
while (drawn() < count && w.performance.now() - t0 < 30000) await frame();
await frames();
return { at, ms: Math.round(w.performance.now() - t0), shown: drawn() === count };
"""
)

# Wait for a text from the server: in the open conversation, or as a higher unread count of a row of the list.
PROBE_WATCH = (
    VIEW
    + """
const [token, text, where] = args;
const unread = () => Number(row(token)?.querySelector('.unread-count')?.textContent.replace(/\\D/g, '')) || 0;
const before = unread();
const seen = where === 'open' ? () => hasText(text) : () => unread() > before;
w.benchSeen = 0;
(async () => {
  const end = Date.now() + 60000;
  while (!seen() && Date.now() < end) await frame();
  await frames();
  w.benchSeen = Date.now();
})();
return true;
"""
)

# Draw the newest `count` messages of the open conversation again: the time and the longest frame.
PROBE_DRAW = (
    VIEW
    + """
const [token, count] = args;
await app.settings.set({ historyCount: count });
let stop = false, longest = 0, last = w.performance.now();
const tick = () => {
  const now = w.performance.now();
  longest = Math.max(longest, now - last);
  last = now;
  if (!stop) w.requestAnimationFrame(tick);
};
const t0 = w.performance.now();
w.requestAnimationFrame(tick);
row(token).click();
const drawn = () => d.querySelectorAll('#Chat [data-remote-id]').length;
while (drawn() < count && w.performance.now() - t0 < 60000) await frame();
await frames();
stop = true;
const totalMs = Math.round(w.performance.now() - t0);
await app.settings.set({ historyCount: 100 });
return { totalMs, longestFrameMs: Math.round(longest), displayed: drawn() };
"""
)

# Garbage collection in all processes.
PROBE_GC = """
for (let i = 0; i < 2; i++) {
  Services.obs.notifyObservers(null, "child-gc-request");
  Services.obs.notifyObservers(null, "child-cc-request");
  Services.obs.notifyObservers(null, "memory-pressure", "heap-minimize");
  Cu.forceGC(); Cu.forceCC(); Cu.forceShrinkingGC();
  await sleep(3000);
}
resolve(true);
"""

# --- end of the probes ---


def median(values):
    """The median of numbers, of dicts (for each key) and of lists of the same length."""
    values = [v for v in values if v is not None]
    if not values:
        return None
    if isinstance(values[0], dict):
        keys = {k for v in values for k in v}
        return {k: median([v.get(k) for v in values]) for k in sorted(keys)}
    if isinstance(values[0], (int, float)) and not isinstance(values[0], bool):
        m = statistics.median(values)
        return round(m, 1) if isinstance(m, float) else m
    return values[0]


def tree(pid):
    """The process and all its descendants (Thunderbird's content and utility processes)."""
    children = {}
    for entry in os.listdir("/proc"):
        if entry.isdigit():
            try:
                with open(f"/proc/{entry}/stat") as f:
                    ppid = int(f.read().rsplit(")", 1)[1].split()[1])
                children.setdefault(ppid, []).append(int(entry))
            except (OSError, IndexError, ValueError):
                pass
    out, todo = [], [pid]
    while todo:
        p = todo.pop()
        out.append(p)
        todo += children.get(p, [])
    return out


def cpu_ms(pid):
    """CPU time (user + system) of the main process and of the whole process tree, in ms."""
    main = total = 0
    for p in tree(pid):
        try:
            with open(f"/proc/{p}/stat") as f:
                fields = f.read().rsplit(")", 1)[1].split()
            ms = (int(fields[11]) + int(fields[12])) * 1000 // CLK
        except (OSError, IndexError, ValueError):
            continue
        total += ms
        if p == pid:
            main = ms
    return {"main": main, "tree": total}


def memory_mb(pid):
    """RSS of the main process, and PSS of the whole tree (shared pages counted once), in MB."""
    out = {"rssMain": 0, "pssTree": 0}
    for p in tree(pid):
        try:
            with open(f"/proc/{p}/smaps_rollup") as f:
                rows = dict(line.split(":", 1) for line in f if ":" in line and not line.startswith(" "))
        except OSError:
            continue
        pss = int(rows.get("Pss", "0 kB").split()[0])
        out["pssTree"] += pss
        if p == pid:
            out["rssMain"] = int(rows.get("Rss", "0 kB").split()[0])
    return {k: round(v / 1024, 1) for k, v in out.items()}


def kind(r):
    """A short name for the purpose of a request (for the breakdown of the idle and load traffic)."""
    p, q = r["p"], r["q"]
    if p.endswith("/room") or p.endswith("/note-to-self"):
        return "room list"
    if "/chat/" in p and r["m"] == "GET" and p.count("/") == 8:
        if q.get("lookIntoFuture") == "1":
            return "long poll" if int(q.get("timeout", 0) or 0) > 0 else "catch-up"
        return "history"
    for key, name in [
        ("/notifications", "notifications"),
        ("user_status", "user status"),
        ("/participants", "participants"),
        ("avatar", "avatars"),
        ("/reaction/", "reactions"),
        ("/read", "read marker"),
        ("/core/preview", "previews"),
        ("/events/", "events"),
    ]:
        if key in p:
            return name
    return "other"


def traffic(log, since, until):
    """Requests in [since, until): their number, the bytes in and out, and the number of each kind."""
    rows = [r for r in log if since <= r["at"] < until and not r["p"].startswith("/_test")]
    kinds = {}
    for r in rows:
        k = kind(r)
        kinds[k] = kinds.get(k, 0) + 1
    return {
        "requests": len(rows),
        "kbIn": round(sum(r.get("out", 0) for r in rows) / 1024, 1),
        "kbOut": round(sum(r.get("in", 0) for r in rows) / 1024, 1),
        "kinds": kinds,
    }


def latency(sp, token, where, push):
    """ms from a message on the server to the message in the open conversation (open) or to the unread count (list)."""
    text = f"bench {where} {time.time():.3f}"
    sp.page(APP, PROBE_WATCH, token, text, where)
    t0 = time.time()
    sp.session.say(token, "alex", text)
    if push:
        sp.session.server("/_test/push", {"token": token})
    seen = lab.poll(lambda: sp.page(APP, "return w.benchSeen;"), 70, 0.05)
    if not seen or seen - t0 * 1000 > 59000:
        raise RuntimeError(f"no message ({where}) after 60 s")
    return round(seen - t0 * 1000)


def pictures(sp, name, count):
    """ms from Enter to all pictures in the view (visibleMs) and to the last share on the server (sharedMs)."""
    r = sp.page(APP, PROBE_PICTURES, name, count, timeout=60000)

    def shares():
        rows = [q for q in sp.session.requests(100000) if q["m"] == "POST" and q["p"].endswith("/shares")]
        return [q["at"] for q in rows if q["at"] * 1000 >= r["at"]]

    if not lab.poll(lambda: len(shares()) >= count, 30, 0.05):
        raise RuntimeError("the pictures were not shared after 30 s")
    return {"visibleMs": timed(r), "sharedMs": round(max(shares()) * 1000 - r["at"])}


def timed(result):
    """The time of a probe that waits for a text."""
    if not result["shown"]:
        raise RuntimeError("the text did not show after 30 s")
    return result["ms"]


def wait_quiet(s, seconds=1.0):
    """Wait until the server got no request for `seconds`. Returns the time of the last request."""
    while True:
        last = max((r["at"] for r in s.requests(100000) if not r["p"].startswith("/_test")), default=0)
        if time.time() - last > seconds:
            return last
        time.sleep(0.1)


def load(s, seconds):
    """The scripted load: each second one event, in turn: a message in the open chat, a message in another group,
    a reaction, an edit, and a direct message with a push (as Talk sends a notification)."""
    ids = []
    end = time.time() + seconds
    i = 0
    while time.time() < end:
        step = i % 5
        if step == 0:
            ids.append(s.say(BENCH_ROOM, "alex", f"Load message {i}")["ocs"]["data"]["id"])
        elif step == 1:
            s.say(TEAM, "bo", f"Load message {i} in the team")
        elif step == 2 and ids:
            s.server("/_test/react", {"token": BENCH_ROOM, "id": ids[-1], "actor": "bo", "emoji": "👍"})
        elif step == 3 and ids:
            s.server("/_test/edit", {"token": BENCH_ROOM, "id": ids[-1], "text": f"Load message {i - 3} (edited)"})
        elif step == 4:
            s.say(DM_ALEX, "alex", f"Direct load message {i}")
            s.server("/_test/push", {"token": DM_ALEX})
        i += 1
        time.sleep(max(0.0, end - seconds + i - time.time()))
    return i


def start(profile):
    """A Thunderbird on the profile that trusts the fake server."""
    tb = lab.Thunderbird(profile)
    lab.trust_certificate(tb.m)
    sp = Space(tb.session)
    sp.close_first_run_dialog()
    return tb, sp


def run(xpi, n, args):
    """One run: a new profile and fake server, a first start (setup), then a measured restart and the probes."""
    folder = os.path.join(OUT, "work")
    profile = os.path.join(folder, "profile")
    lab.make_profile(profile, xpi)
    server = lab.FakeServer(os.path.join(folder, f"mockserver-{n}.log"), ["--bench", "--delay-ms", str(args.delay_ms)])
    tb = None
    r = {}
    try:
        tb, sp = start(profile)
        sp.wait_page(OPTIONS)
        if not sp.setup_account("me", "test-password-not-real", lab.SERVER):
            raise RuntimeError("the test account did not connect")
        sp.open_space()
        wait_quiet(sp.session)
        rows = sp.page(APP, "return w.document.querySelectorAll('#list .item').length;")
        sp.page(APP, "await app.settings.set({ autoConnect: false });")
        sp.close_tab(OPTIONS)
        sp.close_tab(APP)
        tb.quit()

        tb, sp = start(profile)  # the session stays offline (autoConnect)
        s = sp.session
        sp.open_space()
        time.sleep(3)  # Thunderbird's own start work ends
        s.server("/_test/reset", {})
        begin = sp.page(APP, PROBE_START, rows, timeout=90000)
        if min(begin["connectedMs"], begin["listMs"], begin["startDoneMs"]) < 0:
            raise RuntimeError(f"the restart did not complete: {begin}")
        wait_quiet(s)
        t0 = begin.pop("connectAt") / 1000
        r["start"] = begin | traffic(s.requests(100000), t0, t0 + begin["startDoneMs"] / 1000)
        sp.chrome("win.resizeTo(1280, 800); await sleep(500); resolve(true);")

        r["open"] = {
            "historyMs": timed(sp.page(APP, PROBE_OPEN, BENCH_ROOM, BENCH_LAST, timeout=60000)),
            "lazyMs": timed(sp.page(APP, PROBE_OPEN, LAZY_ROOM, "An old message", timeout=60000)),
        }
        sp.page(APP, PROBE_OPEN, BENCH_ROOM, BENCH_LAST, timeout=60000)
        sends, active, other = [], [], []
        for i in range(SAMPLES):
            text = f"Bench send {n}.{i}"
            sp.click(APP, "#input")
            sp.type(text)
            sends.append(timed(sp.page(APP, PROBE_SEND, text, timeout=60000)))
            time.sleep(1)
            active.append(latency(sp, BENCH_ROOM, "open", push=False))
            time.sleep(1)
            other.append(latency(sp, DM_ALEX, "list", push=True))
            time.sleep(1)
        r["sendMs"] = median(sends)
        r["receiveOpenMs"] = median(active)
        r["receivePushMs"] = median(other)

        r["picture"] = pictures(sp, f"one-{n}", 1)
        time.sleep(2)
        r["pictures3"] = pictures(sp, f"three-{n}", 3)

        r["draw500"] = sp.page(APP, PROBE_DRAW, BIG_ROOM, DRAWN, timeout=90000)
        if r["draw500"]["displayed"] < DRAWN:
            raise RuntimeError(f"not all messages are drawn: {r['draw500']}")

        sp.page(APP, PROBE_OPEN, BENCH_ROOM, "Bench send", timeout=60000)  # the user works in Bench Room
        time.sleep(5)
        cpu0, w0 = cpu_ms(tb.pid), time.time()
        time.sleep(args.idle)
        cpu1, w1 = cpu_ms(tb.pid), time.time()
        r["idle"] = {"seconds": args.idle, "cpuMs": {k: cpu1[k] - cpu0[k] for k in cpu0}}
        r["idle"].update(traffic(s.requests(100000), w0, w1))

        cpu0, w0 = cpu_ms(tb.pid), time.time()
        events = load(s, args.load)
        time.sleep(5)  # the last events arrive
        cpu1, w1 = cpu_ms(tb.pid), time.time()
        r["load"] = {"seconds": args.load, "events": events, "cpuMs": {k: cpu1[k] - cpu0[k] for k in cpu0}}
        r["load"].update(traffic(s.requests(100000), w0, w1))
        sp.chrome(PROBE_GC)
        r["memoryMB"] = memory_mb(tb.pid)
        r["thunderbird"] = s.m.js("resolve(Services.appinfo.version);")
    finally:
        if tb:
            tb.stop()
        server.stop()
    return r


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--ref", default="HEAD", help=f"the git ref of the add-on (default: HEAD), or {lab.WORKTREE}")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--idle", type=int, default=300, help="seconds of the idle measurement")
    ap.add_argument("--load", type=int, default=60, help="seconds of the scripted load")
    ap.add_argument("--delay-ms", type=int, default=80, help="the answer time of the fake server")
    args = ap.parse_args()
    lab.ports_free()
    commit = lab.commit_of(args.ref)
    os.makedirs(OUT, exist_ok=True)
    xpi = lab.build(os.path.join(OUT, "work", "xpi"), ref=args.ref)
    runs = []
    for n in range(args.runs):
        print(f"run {n + 1} of {args.runs}", flush=True)
        runs.append(run(xpi, n, args))
        print(json.dumps(runs[-1]), flush=True)
    result = {
        "ref": args.ref,
        "commit": commit,
        "date": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "settings": {"runs": args.runs, "idle": args.idle, "load": args.load, "delayMs": args.delay_ms},
        "machine": {"cpus": os.cpu_count(), "kernel": platform.release()},
        "median": median(runs),
        "runs": runs,
    }
    label = commit if commit == lab.WORKTREE else commit[:7]
    name = os.path.join(OUT, f"{label}-{time.strftime('%Y%m%d-%H%M%S')}.json")
    with open(name, "w") as f:
        json.dump(result, f, indent=1, ensure_ascii=False)
    print(json.dumps(result["median"], indent=1, ensure_ascii=False))
    print(name)


if __name__ == "__main__":
    main()
