"""Benchmark of the Talk add-on in the test lab (fake server only): start, open, send, receive, idle cost, load,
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
from measure import LOAD  # noqa: E402

OUT = os.path.join(lab.RUN, "bench")
BENCH_ROOM = "GroupBench08"
BENCH_LAST = "See you tomorrow."  # the last message of Bench Room (mockserver.py add_bench_room)
LAZY_ROOM = "DmUserO1x"  # Person 01: an old one-to-one chat, its history loads when you open it
DM_ALEX = "DmAlexx"
TEAM = "GroupTeam1"
BIG_ROOM = "GroupBig06"
SAMPLES = 5  # samples of each latency in a run (their median)
CLK = os.sysconf("SC_CLK_TCK")

# --- Probes: the JS that knows the add-on's UI and internals. Change only this part when they change. ---

# After a restart with the account offline: connect it, then the times from connect() to connected, to the list
# with all items, and to the end of the start. No PRE: the account has no conversations yet. args: the number of
# list items when the start is complete.
PROBE_START = """
const [want] = args;
const talk = IMServices.accounts.getAccounts().find(a => a.protocol.id === "prpl-nctalk");
const win = Services.wm.getMostRecentWindow("mail:3pane");
const items = () => win.document.getElementById("conversationsGroup")?.contacts?.length || 0;
const done = () => { const a = talk.prplAccount?.wrappedJSObject; return a?.sync?.started || a?._tickTimer; }; // the start is done
const process = Date.now() - Services.startup.getStartupInfo().process.getTime();
const t0 = Date.now();
talk.connect();
let connected = 0, listed = 0, ready = 0;
while (!(connected && listed && ready) && Date.now() - t0 < 100000) {
  const now = Date.now();
  if (!connected && talk.connected) connected = now;
  if (!listed && items() >= want) listed = now;
  if (!ready && done()) ready = now;
  await new Promise(r => win.setTimeout(r, 5));
}
resolve({ thunderbirdMs: process, connectedMs: connected - t0, listMs: listed - t0, startDoneMs: ready - t0,
  connectAt: t0, items: items(), error: talk.connectionErrorReason ?? null });
"""

# The number of list items after the start, and whether the start is done.
PROBE_SETTLED = """
const started = () => acc.sync?.started || !!acc._tickTimer;
for (let i = 0; i < 1200 && !started(); i++) await sleep(100);
resolve({ done: started(), items: doc.getElementById("conversationsGroup").contacts.length });
"""

# Last bubbles of a view: does one hold the text?
HAS_TEXT = """
const hasText = (d, text) => [...d.querySelectorAll(".bubble .text")].slice(-8).some(e => e.textContent.includes(text));
"""

# Open a conversation and wait until the bubble with `text` is drawn (two frames after it is in the DOM).
PROBE_OPEN = (
    HAS_TEXT
    + """
const [token, text] = args;
const chat = conv(token);
const t0 = performance.now();
doc.getElementById("tabmail").openTab("chat", { convType: "focus", conv: ui(chat) });
let view = null;
for (let i = 0; i < 6000; i++) {
  view = doc.getElementById("conversationsGroup").contactsById[ui(chat).id]?.convView;
  const d = view?.convBrowser?.contentDocument;
  if (view?.loaded && d && hasText(d, text)) break;
  await new Promise(r => win.requestAnimationFrame(r));
}
await frames();
resolve({ ms: Math.round(performance.now() - t0), bubbles: view.convBrowser.contentDocument.querySelectorAll(".bubble").length });
"""
)

# Type a message into the composer of the open conversation, press Enter, and wait for its bubble.
PROBE_SEND = (
    HAS_TEXT
    + """
const [token, text] = args;
const view = await select(conv(token));
const d = view.convBrowser.contentDocument;
const input = view.inputBox;
input.focus();
input.value = text;
const tip = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
tip.beginInputTransaction(win, () => {});
const t0 = performance.now();
const enter = new win.KeyboardEvent("", { key: "Enter", code: "Enter", keyCode: 13 });
tip.keydown(enter);
tip.keyup(enter);
while (!hasText(d, text)) await new Promise(r => win.requestAnimationFrame(r));
await frames();
resolve(Math.round(performance.now() - t0));
"""
)

# Watch for a text from the server: in the open view (active), or as a higher unread count of a list item (other).
PROBE_WATCH = (
    HAS_TEXT
    + """
const [token, text, where] = args;
const chat = conv(token);
const item = () => doc.getElementById("conversationsGroup").contactsById[ui(chat).id];
const unread = () => Number(item()?.getAttribute("unreadTargetedCount")) || 0;
const before = unread();
const watch = { seen: 0 };
win.nctalkBench = watch;
(async () => {
  const d = where === "active" ? (await select(chat)).convBrowser.contentDocument : null;
  for (let i = 0; i < 20000 && !watch.seen; i++) {
    if (where === "active" ? hasText(d, text) : unread() > before) {
      await frames();
      watch.seen = Date.now();
    }
    await new Promise(r => win.requestAnimationFrame(r));
  }
})();
resolve(true);
"""
)
PROBE_SEEN = "resolve(win.nctalkBench?.seen || 0);"

# Open conversations: the ones that get catch-up requests (not the listed chats without history).
PROBE_OPEN_CONVS = "resolve(convs().filter(c => !c._lazy && !c._gone).length);"

# Garbage collection, then the conversation shows all messages of the load.
PROBE_GC = """
Cu.forceGC(); Cu.forceCC(); Cu.forceShrinkingGC();
Services.obs.notifyObservers(null, "memory-pressure", "heap-minimize");
await sleep(3000);
Cu.forceGC(); Cu.forceCC();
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


def latency(s, token, where, actor, push):
    """ms from a message on the server to the bubble (active) or the unread count (other) in Thunderbird."""
    text = f"bench {where} {time.time():.3f}"
    s.js(PROBE_WATCH, token, text, where)
    t0 = time.time()
    s.say(token, actor, text)
    if push:
        s.server("/_test/push", {"token": token})
    end = t0 + 60
    while time.time() < end:
        seen = s.js(PROBE_SEEN)
        if seen:
            return round(seen - t0 * 1000)
        time.sleep(0.05)
    raise RuntimeError(f"no {where} message after 60 s")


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


def run(xpi, n, args):
    """One run: a new profile and fake server, a first start (account), then a measured restart and the probes."""
    folder = os.path.join(OUT, "work")
    profile = os.path.join(folder, "profile")
    lab.make_profile(profile, xpi)
    server = lab.FakeServer(os.path.join(folder, f"mockserver-{n}.log"), ["--bench", "--delay-ms", str(args.delay_ms)])
    tb = None
    r = {}
    try:
        tb = lab.Thunderbird(profile)
        lab.connect(tb.session)
        settled = tb.session.js(PROBE_SETTLED, timeout=180000)
        if not settled["done"]:
            raise RuntimeError("the first start did not end")
        tb.quit()

        tb = lab.Thunderbird(profile)  # the account stays offline (user.js: messenger.startup.action 0)
        s = tb.session
        time.sleep(3)  # Thunderbird's own start work ends
        start = s.m.js(PROBE_START, settled["items"], timeout=120000)
        if min(start["connectedMs"], start["listMs"], start["startDoneMs"]) < 0:
            raise RuntimeError(f"the restart did not complete: {start}")
        log = s.requests(100000)
        t0 = start["connectAt"] / 1000
        r["start"] = {k: start[k] for k in ("thunderbirdMs", "connectedMs", "listMs", "startDoneMs")}
        r["start"].update(traffic(log, t0, t0 + start["startDoneMs"] / 1000))
        r["openConversations"] = s.js(PROBE_OPEN_CONVS)
        s.js("win.resizeTo(1280, 800); await sleep(500); resolve(true);")

        r["open"] = {
            "historyMs": s.js(PROBE_OPEN, BENCH_ROOM, BENCH_LAST)["ms"],
            "lazyMs": s.js(PROBE_OPEN, LAZY_ROOM, "An old message")["ms"],
        }
        sends, active, other = [], [], []
        for i in range(SAMPLES):
            sends.append(s.js(PROBE_SEND, BENCH_ROOM, f"Bench send {n}.{i}"))
            time.sleep(1)
            active.append(latency(s, BENCH_ROOM, "active", "alex", push=False))
            time.sleep(1)
            other.append(latency(s, DM_ALEX, "other", "alex", push=True))
            time.sleep(1)
        r["sendMs"] = median(sends)
        r["receiveOpenMs"] = median(active)
        r["receivePushMs"] = median(other)

        draw = s.m.js(LOAD, BIG_ROOM, 500, "visible", timeout=300000)  # LOAD has its own PRE
        r["draw500"] = {k: draw[k] for k in ("fetchMs", "showMs", "totalMs", "addonMs", "longestFrameMs", "displayed")}

        s.js(PROBE_OPEN, BENCH_ROOM, "Bench send")  # the user works in Bench Room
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
        s.js(PROBE_GC)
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
