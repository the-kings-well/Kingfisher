"""Calls: ringing, and real WebRTC calls between the test account ("me") and a second login ("alex").

The "alex" side is a second call window with its own CallSession and login, opened by the test. Both sides run the
real call engine; media are the fake camera and microphone, on 127.0.0.1. The fake server runs the signaling (built-in
or a fake High Performance Backend, see devtest/mockcall.py).
"""

import base64
import json
import os
import time

import pytest
from conftest import ADDON, E2E
from lab import poll

HOSTILE = os.path.join(ADDON, "tests")

# The one-to-one room of "me" and "alex", and helpers for the call windows.
CALL = """
const C = ChromeUtils.importESModule("resource://nctalk/modules/talkCall.sys.mjs");
const dm = [...acc.rooms.values()].find(r => r.type === 1 && r.name === "alex").token;
const callWindows = () => [...Services.wm.getEnumerator(null)].filter(w => w.location?.href.startsWith("chrome://nctalkcall/content/call.html"));
const ringWindows = () => [...Services.wm.getEnumerator(null)].filter(w => w.location?.href.startsWith("chrome://nctalkcall/content/ring.html"));
const stateOf = w => (w.nctalkCallState ? w.nctalkCallState() : null);
"""

# A call window for "alex": a CallSession with alex's login, as the account would make it.
ALEX = """
const [token, video] = args;
const { TalkClient } = ChromeUtils.importESModule("resource://nctalk/core/talkClient.mjs");
const { platform } = ChromeUtils.importESModule("resource://nctalk/modules/platformChrome.sys.mjs");
const client = new TalkClient({
  server: acc._server,
  user: "alex",
  password: "test-password-not-real",
  sessionFetch: platform.sessionFetch,
});
const fake = {
  client,
  server: client.server,
  config: {},
  myName: "Alex Example",
  myId: "alex",
  images: { userAvatar: () => Promise.reject(new Error("no avatar in this test")) },
  room: t => (t === token ? acc.rooms.get(token) : null),
  ability: () => ({ start: true, join: true, audio: true, video: true, reason: "" }),
  log() {},
  stopRing() {},
};
const s = new C.CallSession(fake, token, { video });
s.window = Services.ww.openWindow(null, "chrome://nctalkcall/content/call.html?session=" + s.id, "alex-" + s.id,
  "chrome,dialog=no,width=640,height=400", null);
resolve(s.id);
"""

STATES = """
resolve(callWindows().map(w => ({ alex: w.name.startsWith("alex-"), ...stateOf(w) })));
"""

CLOSE_ALL = """
for (const w of [...callWindows(), ...ringWindows()]) w.close();
await poll(() => !callWindows().length && !ringWindows().length);
resolve(callWindows().length + ringWindows().length);
"""


CONNECTED = """
const states = callWindows().map(w => ({ alex: w.name.startsWith("alex-"), ...stateOf(w) }));
const up = s => s.joined && s.remoteVideo >= 1 && s.peers.some(p => p.state === "connected" || p.state === "completed");
resolve(states.length === 2 && states.every(up) ? states : null);
"""


def wait_connected(tb, seconds=40):
    """Both call windows in the call, with a connected peer and a remote video track."""
    states = tb.wait(CALL + CONNECTED, seconds=seconds)
    if not states:
        raise AssertionError(f"not connected: {tb.js(CALL + STATES)}")
    return states


@pytest.fixture
def no_calls(tb):
    yield
    tb.js(CALL + CLOSE_ALL)
    dm = tb.js(CALL + "resolve(dm);")
    tb.server("/_test/endcall", {"token": dm})
    tb.server("/_test/signaling-mode", {"mode": "internal"})
    tb.server("/_test/push", {"raw": "notify_notification"})  # the room list now: the next test starts clean
    assert tb.wait(CALL + "resolve(!acc.rooms.get(dm).hasCall && !C.activeCall());", seconds=20)


@pytest.mark.parametrize("mode", ["internal", "hpb", "hpb-mcu"])
def test_video_call_between_two_logins(tb, no_calls, mode):
    tb.server("/_test/signaling-mode", {"mode": mode})
    dm = tb.js(CALL + "resolve(dm);")
    tb.js(CALL + "acc.calls.start(dm, { video: true }); resolve(true);")
    tb.js(CALL + ALEX, dm, True)
    states = wait_connected(tb)
    expect = "internal" if mode == "internal" else "external"
    assert all(s["mode"] == expect for s in states), states
    assert all(s["mcu"] == (mode == "hpb-mcu") for s in states), states
    if mode == "hpb-mcu":
        kinds = sorted(p["kind"] for p in states[0]["peers"])
        assert kinds == ["publisher", "subscriber"], states
    who = {c["user"]: c["inCall"] for c in tb.server(f"/_test/call?token={dm}")}
    assert who == {"me": 7, "alex": 7}, who


def wait_for(tb, script, *args, seconds=20):
    value = tb.wait(CALL + script, *args, seconds=seconds)
    assert value, f"timeout: {script.strip()[:120]}"
    return value


RINGING = """
const w = ringWindows()[0];
resolve(w && w.document.readyState === "complete" && acc.calls.isRinging(dm)
  ? { name: w.document.getElementById("ring-name").textContent, text: w.document.getElementById("ring-text").textContent }
  : null);
"""


def test_incoming_call_rings_and_decline_closes_the_ring_window(tb, no_calls):
    dm = tb.js(CALL + "resolve(dm);")
    tb.server("/_test/ring", {"token": dm, "actor": "alex"})
    ring = wait_for(tb, RINGING)
    assert ring == {"name": "Alex Example", "text": "is calling you"}, ring
    tb.js(CALL + 'ringWindows()[0].document.getElementById("decline").click(); resolve(true);')
    assert wait_for(tb, "resolve(!ringWindows().length && !acc.calls.isRinging(dm));")
    # Declined: the same call does not ring again (also after the next room list).
    tb.reset()
    tb.server("/_test/push", {"raw": "notify_notification"})
    assert tb.wait_request(lambda x: x["p"].endswith("/notifications/api/v2/notifications"))
    assert tb.wait_request(lambda x: x["p"] == "/ocs/v2.php/apps/spreed/api/v4/room")
    time.sleep(0.5)  # the add-on reads the answers: a ring would start now
    assert tb.js(CALL + "resolve(ringWindows().length);") == 0


def test_ring_stops_when_the_call_ends(tb, no_calls):
    dm = tb.js(CALL + "resolve(dm);")
    tb.server("/_test/ring", {"token": dm, "actor": "alex"})
    wait_for(tb, RINGING)
    tb.server("/_test/endcall", {"token": dm})
    tb.server("/_test/push", {"raw": "notify_notification"})  # the room list now, not in 10 s
    assert wait_for(tb, "resolve(!ringWindows().length && !acc.calls.isRinging(dm));")


def test_accept_an_incoming_call_with_audio_only(tb, no_calls):
    dm = tb.js(CALL + "resolve(dm);")
    tb.server("/_test/ring", {"token": dm, "actor": "alex"})
    wait_for(tb, RINGING)
    tb.js(CALL + 'ringWindows()[0].document.getElementById("accept-audio").click(); resolve(true);')
    mine = wait_for(tb, "const w = callWindows()[0]; resolve(w?.nctalkCallState?.()?.joined ? stateOf(w) : null);")
    assert mine["audioOn"] and not mine["videoOn"], mine
    who = {c["user"]: c["inCall"] for c in tb.server(f"/_test/call?token={dm}")}
    assert who.get("me") == 3, who  # 3: in the call with audio
    assert tb.js(CALL + "resolve(ringWindows().length);") == 0


def test_camera_off_then_hang_up_leaves_the_call(tb, no_calls):
    dm = tb.js(CALL + "resolve(dm);")
    tb.js(CALL + "acc.calls.start(dm, { video: true }); resolve(true);")
    tb.js(CALL + ALEX, dm, True)
    wait_connected(tb)
    mine = 'callWindows().find(w => !w.name.startsWith("alex-"))'
    tb.js(CALL + f'{mine}.document.getElementById("cam").click(); resolve(true);')
    assert wait_for(tb, f"resolve({mine}.nctalkCallState().videoOn === false);")
    flags = lambda: {c["user"]: c["inCall"] for c in tb.server(f"/_test/call?token={dm}")}  # noqa: E731
    assert poll(lambda: flags().get("me") == 3), flags()
    assert flags() == {"me": 3, "alex": 7}, flags()
    # alex sees the camera of "me" off (a "mute" message for video)
    alex = 'callWindows().find(w => w.name.startsWith("alex-"))'
    assert wait_for(
        tb,
        f'resolve([...{alex}.document.querySelectorAll(".tile:not(.local)")].some(t => t.classList.contains("no-video")));',
    )
    tb.js(CALL + f'{mine}.document.getElementById("hangup").click(); resolve(true);')
    # alex's test session joined last, so it can be the active call now: check only the call of "me"
    assert wait_for(
        tb, 'resolve(!callWindows().some(w => !w.name.startsWith("alex-")) && C.activeCall()?.account !== acc);'
    )
    assert poll(lambda: "me" not in flags()), flags()
    assert flags() == {"alex": 7}, flags()  # DELETE call and DELETE participants/active


BAR = """
const view = await select(conv(dm));
const bar = view.querySelector(".nctalk-call-bar");
const shown = bar && !bar.hidden ? [...bar.querySelectorAll(".nctalk-call-btn")].filter(b => !b.hidden).map(b => b.getAttribute("aria-label") || b.textContent) : [];
const item = doc.getElementById("conversationsGroup").contactsById[ui(conv(dm)).id];
resolve({ status: bar?.querySelector(".nctalk-call-status")?.textContent, shown, marker: item?.hasAttribute("nctalk-call") });
"""


def test_call_bar_in_the_conversation(tb, no_calls):
    dm = tb.js(CALL + "resolve(dm);")
    assert tb.js(CALL + BAR) == {"status": "", "shown": ["Audio call", "Video call"], "marker": False}
    tb.server("/_test/ring", {"token": dm, "actor": "alex"})
    wait_for(tb, RINGING)
    bar = wait_for(tb, BAR.replace("resolve({", "const r = {").replace("});\n", "}; resolve(r.status ? r : null);\n"))
    assert bar == {"status": "Incoming call", "shown": ["Join call", "Join with video"], "marker": True}, bar
    tb.js(CALL + 'ringWindows()[0].document.getElementById("accept-video").click(); resolve(true);')
    assert wait_for(tb, "resolve(C.activeCall()?.state === 'joined');")
    bar = wait_for(
        tb, BAR.replace("resolve({", "const r = {").replace("});\n", "}; resolve(r.status === 'In call' ? r : null);\n")
    )
    assert bar["shown"] == ["Mute", "Show call", "Leave"], bar
    tb.js(CALL + '(await select(conv(dm))).querySelector(".nctalk-call-btn.mute").click(); resolve(true);')
    assert wait_for(tb, "resolve(C.activeCall()?.controls.audioOn() === false);")
    tb.js(CALL + '(await select(conv(dm))).querySelector(".nctalk-call-btn.leave").click(); resolve(true);')
    assert wait_for(tb, "resolve(!C.activeCall() && !callWindows().length);")


def test_device_panel_selects_a_device(tb, no_calls):
    tb.js(CALL + "acc.calls.start(dm, { video: true }); resolve(true);")
    wait_for(tb, "resolve(callWindows()[0]?.nctalkCallState?.()?.joined);")
    r = tb.js(
        CALL
        + """
const w = callWindows()[0];
const d = w.document;
d.getElementById("devices").click();
const radios = id => [...d.querySelectorAll(`#${id} input[type=radio]`)];
await until(() => radios("video-input").length && radios("audio-input").length);
const cam = radios("video-input")[0];
// a <select> list does not open in this window (CSP): the panel must have none
const out = { selects: d.querySelectorAll("select").length, mics: radios("audio-input").length, cams: radios("video-input").length,
  checked: radios("video-input").filter(x => x.checked).length };
for (const x of radios("video-input")) x.checked = false;
cam.click();
// the new camera track replaces the old one in the call
const track = () => d.querySelector(".tile.local video")?.srcObject?.getVideoTracks()[0];
await poll(() => track()?.getSettings().deviceId === cam.value && w.nctalkCallState().videoOn);
out.pref = Services.prefs.getStringPref("extensions.nctalk.call.videoInput", "") === cam.value;
out.videoOn = w.nctalkCallState().videoOn;
resolve(out);
"""
    )
    assert r == {"selects": 0, "mics": r["mics"], "cams": r["cams"], "checked": 1, "pref": True, "videoOn": True}, r
    assert r["mics"] >= 1 and r["cams"] >= 1, r


def test_tiles_keep_16_9_in_a_small_window(tb, no_calls):
    dm = tb.js(CALL + "resolve(dm);")
    tb.js(CALL + "acc.calls.start(dm, { video: true }); resolve(true);")
    tb.js(CALL + ALEX, dm, True)
    wait_connected(tb)
    r = tb.js(
        CALL
        + """
const w = callWindows().find(x => !x.name.startsWith("alex-"));
const out = [];
for (const [width, height] of [[900, 600], [700, 260], [320, 500]]) {
  w.resizeTo(width, height);
  await poll(() => w.outerWidth === width && w.outerHeight === height, 2000);
  await new Promise(r => w.requestAnimationFrame(() => w.requestAnimationFrame(r)));
  const grid = w.document.getElementById("grid").getBoundingClientRect();
  const tiles = [...w.document.querySelectorAll(".tile")].map(t => t.getBoundingClientRect());
  out.push({
    size: `${Math.round(grid.width)}x${Math.round(grid.height)}`,
    ratio: tiles.every(t => Math.abs(t.width / t.height - 16 / 9) < 0.05),
    inside: tiles.every(t => t.left >= grid.left - 1 && t.right <= grid.right + 1 && t.top >= grid.top - 1 && t.bottom <= grid.bottom + 1),
  });
}
const remote = w.document.querySelector(".tile:not(.local) video");
out.push({ fit: w.getComputedStyle(remote).objectFit });
resolve(out);
"""
    )
    assert len({x["size"] for x in r[:3]}) == 3, r  # the window size changed
    ok = {"ratio": True, "inside": True}
    assert [{k: x[k] for k in ok} for x in r[:3]] == [ok, ok, ok], r
    assert r[3] == {"fit": "contain"}, r


def test_hostile_names_show_as_text_in_the_call(tb, no_calls):
    with open(os.path.join(HOSTILE, "hostile.json"), encoding="utf-8") as f:
        names = json.load(f)["names"]
    tb.server("/_test/signaling-mode", {"mode": "hpb"})  # names from the signaling server's join events
    dm = tb.js(CALL + "resolve(dm);")
    try:
        for name in names:
            tb.server("/_test/displayname", {"uid": "alex", "name": name})
            tb.js(CALL + "acc.calls.start(dm, { video: false }); resolve(true);")
            tb.js(CALL + ALEX, dm, False)
            wait_for(
                tb,
                'resolve(callWindows().find(w => !w.name.startsWith("alex-"))?.document.querySelectorAll(".tile").length === 2);',
            )
            r = tb.js(
                CALL
                + """
const w = callWindows().find(w => !w.name.startsWith("alex-"));
const label = await until(() => [...w.document.querySelectorAll(".tile:not(.local) .label")].find(l => l.querySelector(".name")?.textContent));
resolve({ text: label.querySelector(".name").textContent, elements: label.querySelectorAll("*").length,
  pwned: !!(w.nctalkPwned || win.nctalkPwned) });
"""
            )
            shown = name.replace("\u202e", "")
            assert r == {"text": shown, "elements": 2, "pwned": False}, (name, r)  # the muted icon and the name
            tb.js(CALL + CLOSE_ALL)
            tb.server("/_test/endcall", {"token": dm})
            # The next start would ask "You are in another call" while this call still leaves.
            assert tb.wait(CALL + "resolve(!C.activeCall());")
    finally:
        tb.server("/_test/displayname", {"uid": "alex", "name": "Alex Example"})


# A screen share of "alex", as the Talk web client sends it in a mesh call: an extra connection with roomType
# "screen". The fake camera is the screen picture. args: the CallSession id of alex.
SHARE_SCREEN = """
const [alexId] = args;
const alex = C.sessionById(alexId);
const aw = alex.window;
const mine = callWindows().find(w => !w.name.startsWith("alex-"));
const to = C.sessionById(new URLSearchParams(mine.location.search).get("session")).signaling.sessionId;
const stream = await aw.navigator.mediaDevices.getUserMedia({ video: true });
const pc = new aw.RTCPeerConnection({ iceServers: [] });
for (const t of stream.getTracks()) pc.addTrack(t, stream);
const sid = "screen-1";
const early = [];
alex.signaling.on("message", async msg => {
  if (msg.roomType !== "screen" || msg.from !== to || pc.signalingState === "closed") return;
  if (msg.type === "answer") {
    await pc.setRemoteDescription({ type: "answer", sdp: msg.payload.sdp });
    for (const c of early.splice(0)) await pc.addIceCandidate(c);
  } else if (msg.type === "candidate") {
    if (pc.remoteDescription) await pc.addIceCandidate(msg.payload.candidate);
    else early.push(msg.payload.candidate);
  }
});
await pc.setLocalDescription(await pc.createOffer());
await new Promise(r => {
  pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && r();
  if (pc.iceGatheringState === "complete") r();
});
alex.signaling.send(to, { type: "offer", roomType: "screen", sid, payload: { type: "offer", sdp: pc.localDescription.sdp } });
aw.nctalkTestScreen = { pc, stream, to };
resolve(true);
"""

UNSHARE_SCREEN = """
const [alexId] = args;
const alex = C.sessionById(alexId);
const { pc, stream, to } = alex.window.nctalkTestScreen;
alex.signaling.send(to, { type: "unshareScreen", roomType: "screen" });
pc.close();
for (const t of stream.getTracks()) t.stop();
resolve(true);
"""

# The layout of the call window of "me": stage, rail and tiles, with a picture of the window. args: width, height.
PRESENTING = """
const [width, height] = args;
const w = callWindows().find(x => !x.name.startsWith("alex-"));
w.resizeTo(width, height);
const d = w.document;
await poll(() => w.outerWidth === width && w.outerHeight === height, 2000);
await poll(() => [...d.querySelectorAll(".tile video")].every(v => !v.paused), 3000); // the moved tiles play again
await new Promise(r => w.requestAnimationFrame(() => w.requestAnimationFrame(r)));
const box = el => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
const grid = box(d.getElementById("grid"));
const stage = d.querySelector("#grid > .tile.on-stage");
const railEl = d.getElementById("rail");
const rail = box(railEl);
const inRail = [...railEl.querySelectorAll(".tile")];
const canvas = d.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
canvas.width = w.innerWidth;
canvas.height = w.innerHeight;
canvas.getContext("2d").drawWindow(w, 0, 0, w.innerWidth, w.innerHeight, "rgb(0,0,0)");
resolve({
  presenting: d.getElementById("grid").classList.contains("presenting") && !railEl.hidden,
  grid, rail,
  railW: parseInt(w.getComputedStyle(d.getElementById("grid")).getPropertyValue("--rail-w")),
  stage: stage ? { screen: stage.classList.contains("screen"), ...box(stage), track: !!stage.querySelector("video").srcObject?.getVideoTracks().length } : null,
  tiles: inRail.map(t => ({ screen: t.classList.contains("screen"), ...box(t) })),
  playing: [...d.querySelectorAll(".tile video")].every(v => !v.paused),
  png: canvas.toDataURL("image/png").split(",")[1],
});
"""


def test_a_shared_screen_fills_the_stage_with_the_tiles_on_the_right(tb, no_calls):
    dm = tb.js(CALL + "resolve(dm);")
    tb.js(CALL + "acc.calls.start(dm, { video: true }); resolve(true);")
    alex = tb.js(CALL + ALEX, dm, True)
    wait_connected(tb)
    tb.js(CALL + SHARE_SCREEN, alex)
    wait_for(
        tb, 'resolve(callWindows().find(w => !w.name.startsWith("alex-")).document.querySelector(".tile.on-stage"));'
    )
    os.makedirs(E2E, exist_ok=True)
    for width, height in [(1100, 650), (640, 420)]:
        r = tb.js(CALL + PRESENTING, width, height)
        with open(os.path.join(E2E, f"call-presenting-{width}x{height}.png"), "wb") as f:
            f.write(base64.b64decode(r.pop("png")))
        grid, rail, stage = r["grid"], r["rail"], r["stage"]
        assert r["presenting"] and r["playing"], r
        assert stage and stage["screen"] and stage["track"], r
        # the stage: the full height of the grid, from its left side to the rail
        assert abs(stage["l"] - grid["l"]) < 1 and abs(stage["h"] - grid["h"]) < 1, r
        assert stage["r"] <= rail["l"] and rail["l"] - stage["r"] < 12, r
        # the rail: on the right, at the computed width, with the two video tiles at 16:9
        assert abs(rail["r"] - grid["r"]) < 1 and abs(rail["w"] - r["railW"]) < 1, r
        assert [t["screen"] for t in r["tiles"]] == [False, False], r
        assert all(t["l"] >= rail["l"] and abs(t["w"] / t["h"] - 16 / 9) < 0.05 for t in r["tiles"]), r
    tb.js(CALL + UNSHARE_SCREEN, alex)
    back = wait_for(
        tb,
        """
const d = callWindows().find(w => !w.name.startsWith("alex-")).document;
const grid = d.getElementById("grid");
resolve(!grid.classList.contains("presenting") && d.getElementById("rail").hidden
  && [...grid.children].filter(c => c.classList.contains("tile")).length === 2
  && [...d.querySelectorAll(".tile video")].every(v => !v.paused));
""",
    )
    assert back is True
