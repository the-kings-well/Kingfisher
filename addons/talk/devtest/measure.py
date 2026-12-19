"""Measurements in the dev test Thunderbird (fake server only). Usage: python3 -I devtest/measure.py [picker|thread|days|status|load|start|shot NAME]"""

import json
import os
import ssl
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from marionette import Marionette

RUN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "run")

# Common helpers for the chrome scripts.
PRE = """
const win = Services.wm.getMostRecentWindow("mail:3pane");
const doc = win.document;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const framesOf = w => new Promise(r => w.requestAnimationFrame(() => w.requestAnimationFrame(r)));
const frames = () => framesOf(win);
const acc = IMServices.accounts.getAccounts().find(a => a.protocol.id === "prpl-nctalk").prplAccount.wrappedJSObject;
const ui = c => IMServices.conversations.getUIConversation(c);
/** Runs fn until it gives a truthy value, for at most ms. Returns the value, or the last value at the timeout. */
async function poll(fn, ms = 5000, step = 20) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value || Date.now() >= end) return value;
    await sleep(step);
  }
}
/** As poll, but a timeout is an error. */
async function until(fn, ms = 5000, what = "") {
  const value = await poll(fn, ms);
  if (!value) throw new Error(`until: no result after ${ms} ms ${what}`);
  return value;
}
/** The Talk conversations of the test account, from the chat core. key: the token, or token/thread id. */
const convs = () =>
  IMServices.conversations.getConversations().map(c => c.wrappedJSObject ?? c).filter(c => c.account?.id === acc.imAccount.id);
const conv = key => convs().find(c => c.name === key);
async function select(c) {
  if (typeof c === "string") c = conv(c);
  doc.getElementById("tabmail").openTab("chat", { convType: "focus", conv: ui(c) });
  return until(() => doc.getElementById("conversationsGroup").contactsById[ui(c).id]?.convView?.loaded &&
    doc.getElementById("conversationsGroup").contactsById[ui(c).id].convView, 5000, "view not loaded");
}
/** The message view shows all messages that it has, and it does not scroll (a scroll hides the hover bar). */
async function settled(view) {
  const b = view.convBrowser;
  await until(() => !b._messageDisplayPending && !b.getPendingMessagesCount(), 10000, "messages not shown");
  const w = b.contentWindow;
  let y = -1;
  let still = 0;
  await poll(async () => {
    await framesOf(w);
    still = w.scrollY === y ? still + 1 : 0;
    y = w.scrollY;
    return still >= 3;
  }, 3000);
}
/** Selects the conversation and waits until its messages show. Returns the view. */
async function openChat(key) {
  const view = await select(key);
  await settled(view);
  await poll(() => view._nctalkCard, 2000); // the input card of a Talk conversation
  return view;
}
/** The texts of the message bubbles of a view. */
const bubbleTexts = view => [...view.convBrowser.contentDocument.querySelectorAll(".bubble .text")].map(t => t.textContent);
"""


def picker(m, font=""):
    print(
        m.js(
            PRE
            + """
const [font] = args;
let st = doc.getElementById("nctalk-test-font");
if (!st) { st = doc.createElementNS("http://www.w3.org/1999/xhtml", "style"); st.id = "nctalk-test-font"; doc.documentElement.append(st); }
st.textContent = font ? `#nctalk-emoji-panel .nctalk-emoji { font-family: ${font} !important; }` : "";
const view = await select(conv("GroupTeam1"));
await sleep(500);
const btn = view.querySelector('.nctalk-tool[data-kind="emoji"], .nctalk-card-tools button[title="Emoji"], [title="Emoji"]');
if (!btn) return resolve({error: "no emoji button", html: view.querySelector(".nctalk-card-tools")?.outerHTML?.slice(0, 500)});
const panel = doc.getElementById("nctalk-emoji-panel");
const out = {};
let t = performance.now();
btn.click();
for (let i = 0; i < 50 && panel.state !== "open"; i++) await sleep(20);
await frames();
out.open = Math.round(performance.now() - t);
panel.querySelector('.nctalk-mode[data-mode="emoji"]').click(); // the button opens All
await sleep(300);
const tabs = [...panel.querySelectorAll(".nctalk-emoji-tab")];
for (const round of [1, 2]) {
  for (const tab of tabs) {
    t = performance.now();
    tab.click();
    await sleep(0);
    for (let i = 0; i < 100 && !tab.hasAttribute("selected"); i++) await sleep(5);
    await frames();
    const cells = panel.querySelectorAll(".nctalk-emoji").length;
    out[`r${round} ${tab.dataset.cat}`] = `${Math.round(performance.now() - t)} ms / ${cells}`;
  }
}
panel.hidePopup();
resolve(out);
""",
            font,
            timeout=180000,
        )
    )


def thread(m):
    print(
        m.js(
            PRE
            + """
const main = conv("GroupTeam1");
const start = [...(main.cache || main._cache).entries()].find(([id, e]) => e.threadTitle)?.[0];
if (!start) return resolve({error: "no thread start in cache"});
await (acc.openThread || acc._openThread).call(acc, main, start, "Budget");
const tc = conv("GroupTeam1/" + start);
const view = await select(tc);
await sleep(800);
const b = view.convBrowser;
const count = () => b.contentDocument.querySelectorAll(".msg, .message, [data-remote-id]").length;
const before = count();
const t0 = performance.now();
view.inputBox.value = "Thread answer " + Date.now();
view.inputBox.dispatchEvent(new win.KeyboardEvent("keypress", { key: "Enter", keyCode: 13, bubbles: true }));
let shownAt = 0;
for (let i = 0; i < 400; i++) { if (count() > before) { shownAt = performance.now() - t0; break; } await sleep(25); }
resolve({ before, after: count(), shownMs: Math.round(shownAt), loaded: view.loaded, active: b.browsingContext.isActive,
  pending: b._pendingMessages.length, displaying: b._messageDisplayPending, written: tc._written.length });
""",
            timeout=60000,
        )
    )


def pickshot(m, cat="1"):
    """Open the emoji picker on a category and take a screenshot (run/picker.png)."""
    m.js(
        PRE
        + """
const view = await select(conv("GroupTeam1"));
await sleep(300);
view.querySelector('[title="Emoji"]').click();
const panel = doc.getElementById("nctalk-emoji-panel");
for (let i = 0; i < 50 && panel.state !== "open"; i++) await sleep(20);
panel.querySelector('.nctalk-mode[data-mode="emoji"]').click(); // the button opens All
await sleep(300);
panel.querySelector(`.nctalk-emoji-tab[data-cat="${args[0]}"]`).click();
await sleep(1500);
resolve(true);
""",
        cat,
    )
    shot(m, "picker")


def days(m):
    """Day separators in the team room, and whether the time tooltip still opens over a message."""
    print(
        m.js(
            PRE
            + """
const view = await select(conv("GroupTeam1"));
await sleep(800);
const b = view.convBrowser, cdoc = b.contentDocument, cwin = cdoc.defaultView;
const seps = [...cdoc.querySelectorAll(".nctalk-day")].map(s => s.textContent);
const msgs = cdoc.querySelectorAll(".msg[data-remote-id], .bubble[data-remote-id]").length;
// Tooltip: open it over a message text, as the mouse would.
const tip = doc.getElementById("imTooltip");
async function tryTip(node) {
  const ev = new cwin.MouseEvent("mousemove", { bubbles: true });
  node.dispatchEvent(ev);
  tip.openPopup(null, "", 10, 10, false, false, ev);
  await sleep(300);
  const state = tip.state;
  tip.hidePopup();
  await sleep(100);
  return state;
}
const text = cdoc.querySelector(".msg[data-remote-id] .text");
const nick = cdoc.querySelector(".msg[data-remote-id] .nick");
const sep = cdoc.querySelector(".nctalk-day");
sep?.scrollIntoView({ block: "center" });
await frames();
resolve({ msgs, seps, tipOverText: await tryTip(text), titleLeft: text.closest("[title]")?.getAttribute("title") ?? null, tipOverNick: nick ? await tryTip(nick) : "no nick" });
"""
        )
    )


def status(m):
    """Your Nextcloud status: the bar, the menu, a custom message, Back to …, partner and participant dots, heartbeat, DND."""
    import ssl
    import urllib.request

    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE

    def post(path, body):
        req = urllib.request.Request(
            "https://127.0.0.1:8443" + path,
            data=json.dumps(body).encode(),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        return urllib.request.urlopen(req, context=ctx).read()

    def log():
        return json.loads(urllib.request.urlopen("https://127.0.0.1:8443/_test/log?n=2000", context=ctx).read())

    print("heartbeats so far:", [r["m"] for r in log() if r["p"].endswith("/heartbeat")])
    print(
        m.js(
            PRE
            + """
const label = () => doc.querySelector(".nctalk-status-btn .nctalk-status-label")?.textContent;
const dot = () => doc.querySelector(".nctalk-status-btn .nctalk-status-dot")?.dataset.status;
const btn = doc.querySelector(".nctalk-status-btn");
const r = { start: [dot(), label()] };
btn.click(); await sleep(200);
const menu = doc.getElementById("nctalk-status-menu");
r.menuOpen = menu.state;
r.items = [...menu.children].map(mi => mi.getAttribute("label") + (mi.getAttribute("acceltext") ? " [" + mi.getAttribute("acceltext") + "]" : "") + (mi.hasAttribute("checked") ? " ✓" : "")).filter(Boolean);
menu.querySelector('[nctalk-type="busy"]').doCommand(); menu.hidePopup(); await sleep(400);
r.afterBusy = [dot(), label()];
btn.click(); await sleep(150);
menu.querySelector('[nctalk-item="pre:meeting"]').doCommand(); menu.hidePopup(); await sleep(400);
r.afterMeeting = [dot(), label()];
btn.click(); await sleep(150);
menu.querySelector('[nctalk-item="custom"]').doCommand(); menu.hidePopup(); await sleep(300);
const panel = doc.getElementById("nctalk-status-panel");
r.panel = panel?.state;
panel.querySelector(".nctalk-sp-emoji").click();
panel.querySelector(".nctalk-sp-text").value = "Testing the status bar";
panel.querySelector(".nctalk-sp-clear").value = "1h";
panel.querySelector(".nctalk-sp-set").click(); await sleep(500);
r.afterCustom = [dot(), label(), !!doc.getElementById("nctalk-status-panel")];
btn.click(); await sleep(150);
menu.querySelector('[nctalk-item="clear"]').doCommand(); menu.hidePopup(); await sleep(400);
r.afterClear = [dot(), label()];
btn.click(); await sleep(150);
menu.querySelector('[nctalk-type="dnd"]').doCommand(); menu.hidePopup(); await sleep(400);
r.dnd = [dot(), label()];
// Do not disturb: Thunderbird's chat notification is not shown for Talk
const { Notifications } = ChromeUtils.importESModule("resource:///modules/chatNotifications.sys.mjs");
const chat = convs().find(c => c.name.startsWith("DmAlex"));
let shown = 0; const realShow = Notifications._showMessageNotification;
const origFn = realShow; // our wrapper
Notifications._showMessageNotification = function (...a) { return origFn.apply(this, a); };
const restoreAlert = win.AlertsService;
// count calls that reach Thunderbird's own function: wrap the stored original via a fake message path
r.dndMuted = (() => { try { return Notifications._showMessageNotification({ conversation: chat }) === undefined && (acc.isMuted?.() ?? acc._muted()); } catch (e) { return String(e); } })();
Notifications._showMessageNotification = realShow;
btn.click(); await sleep(150);
menu.querySelector('[nctalk-type="online"]').doCommand(); menu.hidePopup(); await sleep(400);
r.back = [dot(), label(), acc.isMuted?.() ?? acc._muted()];
// participants of the team room: dots from includeStatus
const view = await select(conv("GroupTeam1")); await sleep(600);
r.nickDots = [...doc.querySelectorAll("#nicklist .nctalk-nick-dot")].map(d => d.dataset.status + (d.title ? ":" + d.title : ""));
resolve(r);
"""
        )
    )
    # the calendar sets your status (busy, In a meeting) and keeps the old one: Back to …
    post("/_test/status", {"uid": "me", "auto": "meeting"})
    post("/_test/status", {"uid": "eli", "status": "away", "icon": "🍽️", "message": "Lunch"})
    print(
        m.js(
            PRE
            + """
await (acc.userStatus ? acc.userStatus.refresh() : acc._fetchOwnStatus()); await sleep(300);
const btn = doc.querySelector(".nctalk-status-btn");
const r = { auto: btn.textContent, backup: (acc.userStatus?.own || acc._ownStatus).backup };
btn.click(); await sleep(150);
const menu = doc.getElementById("nctalk-status-menu");
const rev = menu.querySelector('[nctalk-item="revert"]');
r.revertItem = rev?.getAttribute("label");
rev?.doCommand(); menu.hidePopup(); await sleep(500);
r.afterRevert = btn.textContent;
await sleep(11000); // the next room list tick brings Eli's new status
const eli = [...doc.getElementById("conversationsGroup").contacts].find(e => e.contact.title === "Eli Fake");
r.eli = [eli.querySelector(".nctalk-presence")?.dataset.status, eli.querySelector(".nctalk-status-line")?.textContent];
resolve(r);
"""
        )
    )
    print(
        "status requests:",
        sorted(
            {
                (r["m"], r["p"].replace("/ocs/v2.php/apps/user_status/api/v1", ""))
                for r in log()
                if "user_status" in r["p"]
            }
        ),
    )


LOAD = (
    PRE
    + """
const [key, count, mode] = args;
const tabmail = doc.getElementById("tabmail");
const chat = conv(key);
if (!chat) return resolve({ error: "no conversation " + key });
// Time in displayMessage: all (with the add-on's decoration) and Thunderbird's own part.
const proto = win.customElements.get("conversation-browser").prototype;
const T = { all: 0, tb: 0, n: 0 };
const outer = proto.displayMessage, inner = proto._nctalkOrig.displayMessage;
proto.displayMessage = function (...a) { const t = performance.now(); try { return outer.apply(this, a); } finally { T.all += performance.now() - t; T.n++; } };
proto._nctalkOrig.displayMessage = function (...a) { const t = performance.now(); try { return inner.apply(this, a); } finally { T.tb += performance.now() - t; } };
// Frames while the view fills: many long frames = a busy main thread (layout, scripts).
let frameStop = false, frameN = 0, frameMax = 0, last = performance.now();
const tick = () => { const t = performance.now(); frameMax = Math.max(frameMax, t - last); last = t; frameN++; if (!frameStop) win.requestAnimationFrame(tick); };
const done = async b => { while (b._messageDisplayPending || b.getPendingMessagesCount()) await sleep(10); };
const out = { key, mode };
try {
  const t0 = performance.now();
  if (mode === "open") {
    win.requestAnimationFrame(tick);
    const view = await select(chat);
    await done(view.convBrowser);
    out.fillMs = Math.round(performance.now() - t0);
    out.bubbles = view.convBrowser.contentDocument.querySelectorAll("[data-remote-id]").length;
  } else {
    const view = await select(chat);
    await done(view.convBrowser);
    if (mode === "hidden") tabmail.switchToTab(0); // the mail tab: the chat view is not on screen
    await frames();
    const t1 = performance.now();
    win.requestAnimationFrame(tick);
    await acc._showHistory(chat, count);
    out.fetchMs = Math.round(performance.now() - t1);
    if (mode === "hidden") { await sleep(3000); await select(chat); }
    const t2 = performance.now();
    await done(view.convBrowser);
    out.showMs = Math.round(performance.now() - t2);
    out.totalMs = Math.round(performance.now() - t1) - (mode === "hidden" ? 3000 : 0);
    out.bubbles = view.convBrowser.contentDocument.querySelectorAll(".bubble[data-remote-id]").length;
    out.written = chat._written.length;
  }
} finally {
  frameStop = true;
  proto.displayMessage = outer;
  proto._nctalkOrig.displayMessage = inner;
}
Object.assign(out, { displayed: T.n, displayMs: Math.round(T.all), thunderbirdMs: Math.round(T.tb), addonMs: Math.round(T.all - T.tb), frames: frameN, longestFrameMs: Math.round(frameMax) });
resolve(out);
"""
)


def load(m):
    """Load time of "Big Room": first open, then a rewrite with 1000 messages on screen and off screen."""
    print(m.js(LOAD, "GroupBig06", 100, "open", timeout=300000))
    for mode in ("visible", "hidden", "visible"):
        print(m.js(LOAD, "GroupBig06", 1000, mode, timeout=300000))


START = (
    PRE
    + """
const started = () => acc.sync?.started || !!acc._tickTimer; // the start is done when the first tick is planned
for (let i = 0; i < 600 && !started(); i++) await sleep(100);
const group = doc.getElementById("conversationsGroup");
const titles = [...group.contacts].map(e => e.contact?.title || "").filter(t => /Room|Team|Finance/.test(t));
resolve({ startDone: started(), groupsInOrder: titles.map(t => t.split(" · ")[0]) });
"""
)


def start(m):
    """After a fresh start: when the start loading ends, how many requests it made, and the order of the groups."""
    m.js(
        """for (let i = 0; i < 600 && !IMServices.accounts.getAccounts().some(a => a.protocol.id === "prpl-nctalk"); i++)
  await new Promise(r => setTimeout(r, 100));
resolve(true);""",
        timeout=120000,
    )
    r = m.js(START, timeout=120000)
    reqs = [x for x in log() if "/chat/" in x["p"]]
    if reqs:
        first = min(x["at"] for x in reqs)
        r["chatRequests"] = len(reqs)
        r["historyRequests"] = sum(1 for x in reqs if x["q"].get("lookIntoFuture") == "0")
        r["chatSpanMs"] = int((max(x["at"] + x["ms"] / 1000 for x in reqs) - first) * 1000)
    print(r)


OPEN = (
    PRE
    + """
const [key] = args;
const chat = conv(key);
if (!chat) return resolve({ error: "no conversation " + key });
const t0 = Date.now();
doc.getElementById("tabmail").openTab("chat", { convType: "focus", conv: ui(chat) });
let view = null, shownAt = 0, cardGoneAt = 0;
for (let i = 0; i < 400; i++) {
  view = doc.getElementById("conversationsGroup").contactsById[ui(chat).id]?.convView;
  const b = view?.convBrowser;
  if (!shownAt && view?.loaded && b?.contentDocument?.querySelector("[data-remote-id]")) shownAt = Date.now();
  if (view?._nctalkOpenSeen && !view._nctalkOpening && !cardGoneAt) cardGoneAt = Date.now();
  if (shownAt && cardGoneAt) break;
  await sleep(25);
}
resolve({ key, t0, messagesShownMs: shownAt ? shownAt - t0 : -1, cardGoneMs: cardGoneAt ? cardGoneAt - t0 : -1,
  lazy: !!chat._lazy, loadingHistory: !!chat._loadingHistory, viewLoaded: !!view?.loaded });
"""
)


def open_(m, key):
    """Open one conversation: when its messages show, when the opening card goes, and the server requests meanwhile."""
    r = m.js(OPEN, key, timeout=30000)
    t0 = r["t0"] / 1000
    reqs = log()
    busy = [x for x in reqs if x["at"] <= t0 < x["at"] + x["ms"] / 1000]
    own = [x for x in reqs if x["at"] >= t0 - 0.05 and x["p"].endswith("/chat/" + key)]
    r["inFlightAtClick"] = len(busy)
    if own:
        r["ownHistoryReceivedMs"] = int((own[0]["at"] - t0) * 1000)
        r["ownHistoryServerMs"] = own[0]["ms"]
        r["requestsBeforeOwn"] = sum(1 for x in reqs if t0 <= x["at"] < own[0]["at"])
    kinds = {}
    for x in reqs:
        if t0 <= x["at"] <= t0 + max(r["messagesShownMs"], r["cardGoneMs"], 0) / 1000:
            k = x["p"].split("/")[-1] if "/chat/" not in x["p"] else "chat"
            k = "avatar" if "avatar" in x["p"] else "participants" if x["p"].endswith("participants") else k
            kinds[k] = kinds.get(k, 0) + 1
    r["requestsDuring"] = kinds
    print(r)


def log():
    ctx = ssl.create_default_context(cafile=os.path.join(RUN, "cert.pem"))
    return json.load(urllib.request.urlopen("https://127.0.0.1:8443/_test/log?n=100000", context=ctx))


def shot(m, name):
    m.screenshot(os.path.join(RUN, name + ".png"))
    print(os.path.join(RUN, name + ".png"))


if __name__ == "__main__":
    m = Marionette()
    what = sys.argv[1] if len(sys.argv) > 1 else "picker"
    {
        "picker": lambda: picker(m, sys.argv[2] if len(sys.argv) > 2 else ""),
        "thread": lambda: thread(m),
        "days": lambda: days(m),
        "status": lambda: status(m),
        "shot": lambda: shot(m, sys.argv[2]),
        "load": lambda: load(m),
        "start": lambda: start(m),
        "open": lambda: open_(m, sys.argv[2]),
        "pickshot": lambda: pickshot(m, sys.argv[2] if len(sys.argv) > 2 else "1"),
    }[what]()
