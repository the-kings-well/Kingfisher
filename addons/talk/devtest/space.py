"""The lab of the Space version (2.0): Thunderbird's policies, and the add-on pages in the test Thunderbird.

Marionette knows no tabs in Thunderbird. A script for an add-on page goes from the chrome context to Marionette's
window actor of the page (MarionetteCommands). A click is a WebDriver action in the chrome context at the place of
the element: a real click, which a permission request needs.
"""

import json
import os

from lab import poll

# Thunderbird reads the policies (organisation settings) at its start. The dev container lets the test user make
# this folder.
POLICIES = "/opt/thunderbird/distribution/policies.json"
APP = "/app/app.html"
OPTIONS = "/options/options.html"
SPACE_TITLE = "Kingfisher Talk"

CHROME = """
const win = Services.wm.getMostRecentWindow("mail:3pane");
const doc = win.document;
const tabmail = doc.getElementById("tabmail");
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function poll(fn, ms = 5000, step = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value || Date.now() >= end) return value;
    await sleep(step);
  }
}
const tabOf = path => tabmail.tabInfo.find(t => t.browser?.currentURI?.spec.endsWith(path));
const spaceButton = () => [...doc.querySelectorAll("#spacesToolbar button")].find(b => b.title === TITLE);
""".replace("TITLE", json.dumps(SPACE_TITLE))

# Runs in the page (Marionette's content sandbox). page() puts in ARGS and BODY. The body has `app` (the API of
# the background page), `w` (the page window), `$` and `args`, and returns a value that JSON can write.
PAGE = """
const done = arguments[arguments.length - 1];
const w = window.wrappedJSObject || window;
const args = JSON.parse(ARGS);
const $ = sel => w.document.querySelector(sel);
const sleep = ms => new Promise(r => w.setTimeout(r, ms));
async function poll(fn, ms = 5000, step = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value || Date.now() >= end) return value;
    await sleep(step);
  }
}
(async () => {
  const app = await (await w.browser.runtime.getBackgroundPage()).kingfisher;
  BODY
})().then(v => done(JSON.stringify(v === undefined ? null : v)), e => done(JSON.stringify({ __error: String(e) + "\\n" + (e && e.stack || "") })));
"""


def write_policies(values, addon_id):
    """The organisation settings of the add-on, for the next start of Thunderbird."""
    os.makedirs(os.path.dirname(POLICIES), exist_ok=True)
    with open(POLICIES, "w") as f:
        json.dump({"policies": {"3rdparty": {"Extensions": {addon_id: values}}}}, f)


def remove_policies():
    """Remove the policies and the distribution folder: the other tests run without it."""
    if os.path.exists(POLICIES):
        os.remove(POLICIES)
    if os.path.isdir(os.path.dirname(POLICIES)):
        os.rmdir(os.path.dirname(POLICIES))


class Space:
    """The test Thunderbird with the Space version: chrome scripts, page scripts, clicks."""

    def __init__(self, session, restart=None):
        self.attach(session)
        self.restart = restart  # quit Thunderbird and start it again with the same profile

    def attach(self, session):
        """session: lab.Session of the running Thunderbird (the fake server and its request log)."""
        history = self.session.all_requests() if getattr(self, "session", None) else []
        self.session = session
        self.session.history = history
        self.m = session.m

    def chrome(self, script, *args, timeout=60000):
        self.m.cmd("Marionette:SetContext", {"value": "chrome"})
        return self.m.js(CHROME + script, *args, timeout=timeout)

    def page(self, path, body, *args, timeout=30000):
        """Run `body` in the add-on page whose URL ends with `path`. Returns its value."""
        script = PAGE.replace("ARGS", json.dumps(json.dumps(list(args)))).replace("BODY", body)
        value = self.chrome(
            """
const tab = await poll(() => tabOf(args[0]));
if (!tab) throw new Error("no tab " + args[0]);
await poll(() => tab.browser.browsingContext.currentWindowGlobal);
const actor = tab.browser.browsingContext.currentWindowGlobal.getActor("MarionetteCommands");
const r = await actor.executeScript(args[1], [], { async: true, timeout: args[2] });
resolve(typeof r === "string" || r === null ? r : (r.serializedValue ?? r));
""",
            path,
            script,
            timeout,
            timeout=timeout + 10000,
        )
        out = json.loads(value) if isinstance(value, str) else value
        if isinstance(out, dict) and "__error" in out:
            raise RuntimeError(out["__error"])
        return out

    def wait_page(self, path, seconds=20):
        """Wait until the page is open and its script is ready."""
        self.chrome("resolve(!!(await poll(() => tabOf(args[0]), args[1])));", path, seconds * 1000)
        return self.page(path, f"return !!(await poll(() => w.document.body.dataset.ready, {seconds * 1000}));")

    def wait(self, path, body, *args, seconds=20):
        """Run `body` in the page until it gives a truthy value. Returns the last value."""
        return poll(lambda: self.page(path, body, *args), seconds, 0.2)

    def tabs(self):
        return self.chrome("resolve(tabmail.tabInfo.map(t => t.browser?.currentURI?.spec || t.mode.name));")

    def toolbar_shown(self, path):
        """True when Thunderbird shows its address toolbar above the tab whose URL ends with `path`."""
        return self.chrome(
            """
const tab = await poll(() => tabOf(args[0]));
const box = tab?.root?.querySelector(".contentTabToolbox");
if (!box) throw new Error("no toolbar of " + args[0]);
resolve(win.getComputedStyle(box).display !== "none");
""",
            path,
        )

    def open_tab(self, url):
        """A content tab of Thunderbird with `url`."""
        self.chrome('tabmail.openTab("contentTab", { url: args[0] }); resolve(true);', url)

    def close_tab(self, path):
        self.chrome("const t = tabOf(args[0]); if (t) tabmail.closeTab(t); resolve(!!t);", path)

    def close_first_run_dialog(self):
        """Thunderbird's first-run account dialog (a modal <dialog> in the account-hub-container shadow DOM)."""
        self.chrome(
            """
const hubs = [];
const walk = root => { for (const el of root.querySelectorAll("*")) { if (el.localName === "account-hub-container") hubs.push(el); if (el.shadowRoot) walk(el.shadowRoot); } };
for (let i = 0; i < 20 && !hubs.length; i++) { walk(doc); if (!hubs.length) await sleep(250); }
for (const hub of hubs) { hub.shadowRoot?.querySelector("dialog")?.close(); hub.remove(); }
resolve(hubs.length);
"""
        )

    def open_space(self):
        """A click on the Kingfisher button in the Spaces toolbar. Waits for the Talk page."""
        self.chrome(
            """
const button = await poll(() => spaceButton());
if (!button) throw new Error("no Kingfisher button");
button.click();
resolve(!!(await poll(() => tabmail.currentTabInfo.browser?.currentURI?.spec.endsWith(args[0]))));
""",
            APP,
        )
        return self.wait_page(APP)

    def badge(self):
        """The text of the badge of the Kingfisher button, or "" when it shows none."""
        return self.chrome(
            """
const button = await poll(() => spaceButton());
const badge = button?.querySelector(".spaces-badge-container");
resolve(button?.classList.contains("has-badge") && badge ? badge.textContent : "");
"""
        )

    def click(self, path, selector):
        """A real mouse click on the element of the page (the tab is selected first)."""
        box = self.page(
            path,
            """
const r = (await poll(() => $(args[0]))).getBoundingClientRect();
return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
""",
            selector,
        )
        origin = self.chrome(
            """
const tab = tabOf(args[0]);
tabmail.switchToTab(tab);
await sleep(100);
const r = tab.browser.getBoundingClientRect();
resolve({ x: r.left, y: r.top });
""",
            path,
        )
        x, y = int(origin["x"] + box["x"]), int(origin["y"] + box["y"])
        self.m.cmd("Marionette:SetContext", {"value": "chrome"})
        mouse = [
            {"type": "pointerMove", "x": x, "y": y, "origin": "viewport"},
            {"type": "pointerDown", "button": 0},
            {"type": "pointerUp", "button": 0},
        ]
        actions = [{"type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"}, "actions": mouse}]
        self.m.cmd("WebDriver:PerformActions", {"actions": actions})
        self.m.cmd("WebDriver:ReleaseActions", {})

    def answer_permission(self, allow=True):
        """Thunderbird's permission prompt of the add-on: "Allow" or "Don't allow". Returns its text."""
        return self.chrome(
            """
const panel = win.PopupNotifications.panel;
const note = await poll(() => [...panel.children].find(c => c.localName === "popupnotification"));
if (!note) throw new Error("no permission prompt");
const text = note.querySelector(".popup-notification-description")?.textContent || note.getAttribute("label") || "";
(args[0] ? note.button : note.secondaryButton).click();
resolve(text);
""",
            allow,
        )

    def click_alert(self):
        """A click on the notification (Thunderbird's own alert window). Returns its title, or None."""
        return self.chrome(
            """
const alertWin = await poll(() => Services.wm.getMostRecentWindow("alert:alert"), 10000);
if (!alertWin) { resolve(null); return; }
await poll(() => alertWin.document.readyState === "complete");
const label = alertWin.document.getElementById("alertTitleLabel");
const title = label?.value || label?.textContent;
alertWin.document.getElementById("alertTextLabel").click();
resolve(title);
"""
        )

    def alert_texts(self):
        """Title and text of the open notification, or None."""
        return self.chrome(
            """
const alertWin = await poll(() => Services.wm.getMostRecentWindow("alert:alert"), 10000);
if (!alertWin) { resolve(null); return; }
await poll(() => alertWin.document.readyState === "complete");
const d = alertWin.document;
const title = d.getElementById("alertTitleLabel");
resolve({ title: title?.value || title?.textContent, text: d.getElementById("alertTextLabel")?.textContent });
"""
        )
