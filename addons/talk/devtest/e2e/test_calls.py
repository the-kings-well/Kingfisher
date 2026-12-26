"""Calls: ringing, and real WebRTC calls between the test account ("me") and a second login
("alex").

The "alex" side is a second call window with its own CallService and login, opened by the test. Both sides run the
real call engine; media are the fake camera and microphone, on 127.0.0.1. The fake server runs the signaling (built-in
or a fake High Performance Backend, see devtest/mockcall.py).
"""

import base64
import json
import os
import time

import pytest
from common import ESCAPE, open_chat
from conftest import DISPLAY_SIZE, E2E
from lab import ADDON, poll
from space import APP

DM = "DmAlexx"  # the one-to-one room of "me" and "alex"
CALL = "/call/call.html"
RING = "/call/ring.html"
PUSH = {"raw": "notify_notification"}  # the add-on reads the room list now, not in 10 s

# A call window for "alex": a CallSession with alex's login. The classes come from the objects of the add-on. The call
# page finds the session through app.callSession(). args: video, width, height.
ALEX = """
const [token, video, width, height] = args;
const mine = app.session.calls;
const client = new app.session.client.constructor({ server: mine.server, user: "alex", password: "test-password-not-real",
  sessionFetch: app.session.platform.sessionFetch });
const calls = new mine.constructor({ rooms: t => app.session.rooms.get(t), sendMode: () => "all",
  platform: { ...app.session.platform, openWindow: o => app.session.platform.openWindow({ ...o, width, height }) },
  log: app.session.log });
calls.connected({ client, config: {}, myId: "alex", myName: "Alex Example", images: null, signal: null });
calls.ability = () => ({ start: true, join: true, audio: true, video: true, reason: "" });
if (!app.testSessions) {
  app.testSessions = new w.Map();
  const own = app.callSession;
  app.callSession = id => app.testSessions.get(Number(id)) || own(id);
}
const start = calls.sessions.set.bind(calls.sessions);
calls.sessions.set = (id, s) => { app.testSessions.set(id, s); return start(id, s); };
const s = await calls.start(token, { video });
return s.id;
"""

STATE = "return w.nctalkCallState ? w.nctalkCallState() : null;"
UP = """
const s = w.nctalkCallState?.();
return s && s.joined && s.remoteVideo >= 1 && s.peers.some(p => ["connected", "completed"].includes(p.state)) ? s : null;
"""


def in_call(tb):
    """user -> call flags of the people in the call, from the fake server."""
    return {c["user"]: c["inCall"] for c in tb.session.server(f"/_test/call?token={DM}")}


def start_call(tb, video=True):
    """A click on the call button of the conversation. Returns the page of the call window (for tb.page)."""
    open_chat(tb, DM)
    tb.click(APP, f'#callBar [data-action="{"video" if video else "audio"}"]')
    return my_window(tb)


def my_window(tb):
    """The call window of "me"."""
    sid = tb.wait(APP, "return [...app.session.calls.sessions.keys()][0];")
    return f"{CALL}?session={sid}"


def alex_joins(tb, video=True, width=640, height=400):
    sid = tb.page(APP, ALEX, DM, video, width, height)
    return f"{CALL}?session={sid}"


def wait_connected(tb, *windows):
    """The call windows are in the call, with a connected peer and a remote video track."""
    states = [tb.wait(w, UP, seconds=20) for w in windows]
    if not all(states):
        raise AssertionError(f"not connected: {[tb.page(w, STATE) for w in windows]}")
    return states


def ring(tb):
    """alex calls. Returns the texts of the ring window."""
    tb.session.server("/_test/ring", {"token": DM, "actor": "alex"})
    shown = tb.wait(
        RING, "return w.document.body.dataset.ready && [$('#ring-name').textContent, $('#ring-text').textContent];"
    )
    assert shown, "no ring"
    return shown


def no_ring(tb):
    return poll(lambda: not tb.popups(RING), 10) and not tb.page(
        APP, "return app.session.calls.isRinging(args[0]);", DM
    )


def end_all(tb):
    """Close the call windows, end the call on the server, and wait until the add-on knows it."""
    tb.page(
        APP,
        "for (const s of [...app.session.calls.sessions.values(), ...(app.testSessions?.values() || [])]) {"
        " s.window?.close(); await s.leave(); } app.testSessions?.clear(); app.session.calls.stopRing(args[0]);",
        DM,
    )
    assert poll(lambda: not tb.popups("/call/"), 10), tb.popups()
    tb.session.server("/_test/endcall", {"token": DM})
    tb.session.server("/_test/push", PUSH)
    assert tb.wait(APP, "return !app.session.rooms.get(args[0]).hasCall && !app.session.calls.active;", DM)


@pytest.fixture
def no_calls(tb):
    yield
    end_all(tb)
    tb.session.server("/_test/signaling-mode", {"mode": "internal"})


@pytest.mark.parametrize("mode", ["internal", "hpb", "hpb-mcu"])
def test_video_call_between_two_logins(tb, no_calls, mode):
    tb.session.server("/_test/signaling-mode", {"mode": mode})
    mine = start_call(tb)
    states = wait_connected(tb, mine, alex_joins(tb))
    expect = "internal" if mode == "internal" else "external"
    assert all(s["mode"] == expect for s in states), states
    assert all(s["mcu"] == (mode == "hpb-mcu") for s in states), states
    if mode == "hpb-mcu":
        assert sorted(p["kind"] for p in states[0]["peers"]) == ["publisher", "subscriber"], states
    assert in_call(tb) == {"me": 7, "alex": 7}
    # The remote picture runs, and its sound is not blocked (Gecko's autoplay rule).
    playing = "const v = $('.tile:not(.local) video'); return v && !v.paused && !v.muted && v.currentTime > 0 && v.videoWidth > 0;"
    assert tb.wait(mine, playing)


def test_the_call_cookies_stay_out_of_the_cookie_store(tb, no_calls):
    wait_connected(tb, start_call(tb), alex_joins(tb))
    assert tb.chrome("resolve(Services.cookies.cookies.map(c => c.name));") == []


def test_an_incoming_call_rings_and_decline_closes_the_ring_window(tb, no_calls):
    assert ring(tb) == ["Alex Example", "is calling you"]
    tb.page(RING, "$('#decline').click();")
    assert no_ring(tb)
    # Declined: the same call does not ring again (also after the next room list).
    tb.session.reset()
    tb.session.server("/_test/push", PUSH)
    assert tb.session.wait_request(lambda x: x["p"].endswith("/notifications/api/v2/notifications"))
    assert tb.session.wait_request(lambda x: x["p"] == "/ocs/v2.php/apps/spreed/api/v4/room")
    time.sleep(0.5)  # the add-on reads the answers: a ring would start now
    assert tb.popups(RING) == []


def test_a_closed_ring_window_declines(tb, no_calls):
    ring(tb)
    tb.chrome("popupOf(args[0]).ownerDocument.defaultView.close(); resolve(true);", RING)
    assert no_ring(tb)


def test_the_ring_stops_when_the_call_ends(tb, no_calls):
    ring(tb)
    tb.session.server("/_test/endcall", {"token": DM})
    tb.session.server("/_test/push", PUSH)
    assert no_ring(tb)


def test_accept_an_incoming_call_with_audio_only(tb, no_calls):
    ring(tb)
    tb.page(RING, "$('#accept-audio').click();")
    state = tb.wait(my_window(tb), "const s = w.nctalkCallState?.(); return s?.joined && s.tiles ? s : null;")
    assert state["audioOn"] and not state["videoOn"], state
    assert in_call(tb).get("me") == 3  # 3: in the call with audio
    assert no_ring(tb)


def test_camera_off_then_hang_up_leaves_the_call(tb, no_calls):
    mine = start_call(tb)
    alex = alex_joins(tb)
    wait_connected(tb, mine, alex)
    tb.page(mine, "$('#cam').click();")
    assert tb.wait(mine, "return w.nctalkCallState().videoOn === false;")
    assert poll(lambda: in_call(tb) == {"me": 3, "alex": 7}), in_call(tb)
    # alex sees the camera of "me" off (a "mute" message for video)
    assert tb.wait(alex, "return !!$('.tile:not(.local).no-video');")
    tb.page(mine, "$('#hangup').click();")
    assert poll(lambda: not tb.popups(mine))
    assert tb.page(APP, "return app.session.calls.active === null;")
    # DELETE call and DELETE participants/active
    assert poll(lambda: in_call(tb) == {"alex": 7}), in_call(tb)


def test_a_closed_call_window_leaves_the_call(tb, no_calls):
    mine = start_call(tb, video=False)
    assert tb.wait(mine, "return w.nctalkCallState?.()?.joined;")
    tb.chrome("popupOf(args[0]).ownerDocument.defaultView.close(); resolve(true);", mine)
    assert poll(lambda: in_call(tb) == {}), in_call(tb)


BAR = """
const bar = $("#callBar");
const shown = bar.hidden ? [] : [...bar.querySelectorAll("button")].filter(b => !b.hidden).map(b => b.getAttribute("aria-label") || b.textContent);
const row = $(`#list .item[data-token="${args[0]}"]`);
const r = { status: bar.querySelector(".nctalk-call-status").textContent, shown, marker: row.classList.contains("call") };
return args[1] === undefined || r.status === args[1] ? r : null;
"""


def test_the_call_bar_of_the_conversation(tb, no_calls):
    open_chat(tb, DM)
    assert tb.page(APP, BAR, DM) == {"status": "", "shown": ["Audio call", "Video call"], "marker": False}
    ring(tb)
    bar = tb.wait(APP, BAR, DM, "Incoming call")
    assert bar == {"status": "Incoming call", "shown": ["Join call", "Join with video"], "marker": True}
    tb.page(RING, "$('#accept-video').click();")
    bar = tb.wait(APP, BAR, DM, "In call")
    assert bar == {"status": "In call", "shown": ["Mute", "Show call", "Leave"], "marker": True}
    mine = my_window(tb)
    assert tb.wait(mine, "return w.nctalkCallState().tiles > 0;")
    tb.click(APP, '#callBar [data-action="mute"]')
    assert tb.wait(APP, "return $('#callBar [data-action=mute]').textContent === 'Unmute';")
    assert tb.page(mine, "return w.nctalkCallState().audioOn;") is False
    tb.click(APP, '#callBar [data-action="leave"]')
    assert poll(lambda: not tb.popups(CALL))
    assert tb.page(APP, "return !app.session.calls.active;")


def test_a_second_call_asks_before_it_leaves_the_first(tb, no_calls):
    mine = start_call(tb, video=False)
    assert tb.wait(mine, "return w.nctalkCallState?.()?.joined;")
    open_chat(tb, "GroupTeam1")
    tb.click(APP, '#callBar [data-action="audio"]')
    assert tb.wait(APP, "return $('#confirm').open && $('#confirmBody').textContent;").startswith(
        "You are in another call"
    )
    tb.click(APP, '#confirm [value="cancel"]')
    assert tb.popups(CALL) == [u for u in tb.popups(CALL) if u.endswith(mine)]
    tb.click(APP, '#callBar [data-action="audio"]')
    tb.wait(APP, "return $('#confirm').open;")
    tb.click(APP, "#confirmOk")
    assert poll(lambda: in_call(tb) == {}), in_call(tb)
    # A group call starts with the device check: nothing joins before "Join".
    group = my_window(tb)
    assert group != mine
    assert tb.wait(group, "return !$('#prejoin').hidden && !!$('#preview').srcObject;")
    assert tb.page(group, "return w.nctalkCallState().joined;") is False
    tb.page(group, "$('#join').click();")
    assert tb.wait(group, "return w.nctalkCallState().joined;")


def test_the_device_panel_selects_a_device(tb, no_calls):
    mine = start_call(tb)
    assert tb.wait(mine, "return w.nctalkCallState?.()?.joined && w.nctalkCallState().tiles;")
    r = tb.page(
        mine,
        """
$("#devices").click();
const radios = id => [...w.document.querySelectorAll(`#${id} input[type=radio]`)];
await poll(() => radios("video-input").length && radios("audio-input").length);
const cam = radios("video-input")[0];
const out = { selects: w.document.querySelectorAll("select").length, mics: radios("audio-input").length,
  cams: radios("video-input").length, checked: radios("video-input").filter(x => x.checked).length };
for (const x of radios("video-input")) x.checked = false;
cam.click();
// the new camera track replaces the old one in the call
const track = () => $(".tile.local video")?.srcObject?.getVideoTracks()[0];
await poll(() => track()?.getSettings().deviceId === cam.value && w.nctalkCallState().videoOn);
out.saved = app.session.platform.prefs.string("call.videoInput") === cam.value;
out.videoOn = w.nctalkCallState().videoOn;
return out;
""",
    )
    assert r == {"selects": 0, "mics": r["mics"], "cams": r["cams"], "checked": 1, "saved": True, "videoOn": True}
    assert r["mics"] >= 1 and r["cams"] >= 1, r


def resize(tb, page, width, height):
    tb.chrome(
        """
const [part, width, height] = args;
const popup = popupOf(part).ownerDocument.defaultView;
popup.resizeTo(width, height);
await poll(() => popup.outerWidth === width && popup.outerHeight === height, 2000);
resolve(true);
""",
        page,
        width,
        height,
    )
    # The page has the new size, and drew it.
    tb.page(
        page,
        "let last = 0; await poll(() => { const same = last === w.innerWidth * w.innerHeight;"
        " last = w.innerWidth * w.innerHeight; return same; });"
        " await new Promise(r => w.requestAnimationFrame(() => w.requestAnimationFrame(r)));",
    )


def in_window(tb, page, *actions):
    """Real mouse and key input (WebDriver actions) in the popup window of the page."""
    m = tb.m
    m.cmd("Marionette:SetContext", {"value": "chrome"})
    main = m.cmd("WebDriver:GetWindowHandle")["value"]
    try:
        for handle in m.cmd("WebDriver:GetWindowHandles"):
            m.cmd("WebDriver:SwitchToWindow", {"handle": handle})
            box = m.js(
                """
const b = document.getElementById("requestFrame");
if (!b?.currentURI?.spec.includes(args[0])) { resolve(null); return; }
window.focus();
b.focus();
const r = b.getBoundingClientRect();
resolve({ x: r.left, y: r.top });
""",
                page,
            )
            if box:
                break
        else:
            raise AssertionError(f"no window {page}")
        for action in actions:
            if isinstance(action, str):
                keys = [{"type": "keyDown", "value": action}, {"type": "keyUp", "value": action}]
                m.cmd("WebDriver:PerformActions", {"actions": [{"type": "key", "id": "kb", "actions": keys}]})
            else:
                x, y = int(box["x"] + action[0]), int(box["y"] + action[1])
                move = {"type": "pointerMove", "x": x, "y": y, "origin": "viewport"}
                click = [move, {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]
                mouse = {"type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"}, "actions": click}
                m.cmd("WebDriver:PerformActions", {"actions": [mouse]})
            m.cmd("WebDriver:ReleaseActions", {})
    finally:
        m.cmd("WebDriver:SwitchToWindow", {"handle": main})


PANEL = """
const p = $("#device-panel").getBoundingClientRect(), b = $("#devices").getBoundingClientRect();
const mid = r => r.left + r.width / 2;
return { open: p.width > 0, off: Math.round(Math.abs(mid(p) - mid(b))), above: p.bottom <= b.top,
  inside: p.left >= 0 && p.top >= 0 && p.right <= w.innerWidth, gear: [mid(b), b.top + b.height / 2],
  panel: [p.left + 4, p.top + 4] };
"""


def test_the_device_panel_opens_above_its_button_and_closes(tb, no_calls):
    mine = start_call(tb)
    assert tb.wait(mine, "return w.nctalkCallState?.()?.joined && w.nctalkCallState().tiles;")
    shut = "return $('#device-panel').getBoundingClientRect().width === 0;"
    shown = "return $('#device-panel').getBoundingClientRect().width > 0 && !!$('#video-input input');"

    def gear():
        in_window(tb, mine, tb.page(mine, PANEL)["gear"])

    resize(tb, mine, 900, 600)
    for close in ("outside", ESCAPE, "gear"):
        gear()
        assert tb.wait(mine, shown), close
        p = tb.page(mine, PANEL)
        assert p["above"] and p["inside"] and p["off"] <= 1, p
        in_window(tb, mine, p["panel"])
        assert tb.page(mine, PANEL)["open"], "a click in the panel keeps it open"
        in_window(tb, mine, {"outside": [20, 60], "gear": p["gear"]}.get(close, close))
        assert tb.wait(mine, shut), close
    assert tb.page(mine, STATE)["joined"], "the call goes on"
    resize(tb, mine, 320, 500)
    gear()
    assert tb.wait(mine, shown)
    p = tb.page(mine, PANEL)
    assert p["above"] and p["inside"], p


def test_the_tiles_keep_16_9_in_a_small_window(tb, no_calls):
    mine = start_call(tb)
    wait_connected(tb, mine, alex_joins(tb))
    sizes = set()
    for width, height in [(900, 600), (700, 260), (320, 500)]:
        resize(tb, mine, width, height)
        r = tb.page(
            mine,
            """
const grid = $("#grid").getBoundingClientRect();
const tiles = [...w.document.querySelectorAll(".tile")].map(t => t.getBoundingClientRect());
return {
  size: `${Math.round(grid.width)}x${Math.round(grid.height)}`,
  ratio: tiles.every(t => Math.abs(t.width / t.height - 16 / 9) < 0.05),
  inside: tiles.every(t => t.left >= grid.left - 1 && t.right <= grid.right + 1 && t.top >= grid.top - 1 && t.bottom <= grid.bottom + 1),
  fit: w.getComputedStyle($(".tile:not(.local) video")).objectFit,
};
""",
        )
        sizes.add(r.pop("size"))
        assert r == {"ratio": True, "inside": True, "fit": "contain"}, (width, height, r)
    assert len(sizes) == 3, sizes  # the window size changed


def test_hostile_names_show_as_text_in_the_call(tb, no_calls):
    with open(os.path.join(ADDON, "tests", "hostile.json"), encoding="utf-8") as f:
        names = json.load(f)["names"]
    tb.session.server("/_test/signaling-mode", {"mode": "hpb"})  # names from the join events of the signaling server
    try:
        for name in names:
            tb.session.server("/_test/displayname", {"uid": "alex", "name": name})
            mine = start_call(tb, video=False)
            alex_joins(tb, video=False)
            shown = tb.wait(
                mine,
                """
const label = $(".tile:not(.local) .label");
return label?.querySelector(".name").textContent
  ? { text: label.querySelector(".name").textContent, elements: label.querySelectorAll("*").length, pwned: !!w.nctalkPwned }
  : null;
""",
            )
            # the muted icon and the name
            assert shown == {"text": name.replace("\u202e", ""), "elements": 2, "pwned": False}, name
            end_all(tb)
    finally:
        tb.session.server("/_test/displayname", {"uid": "alex", "name": "Alex Example"})


# A screen share of "alex", as the Talk web client sends it in a mesh call: an extra connection with roomType
# "screen". The fake camera is the screen picture. Runs in the call window of alex. args: the session id of "me".
SHARE_SCREEN = """
const [myId] = args;
const alex = [...app.testSessions.values()].at(-1);
const to = app.session.calls.sessions.get(myId).signaling.sessionId;
const stream = await w.navigator.mediaDevices.getUserMedia({ video: true });
const pc = new w.RTCPeerConnection({ iceServers: [] });
for (const t of stream.getTracks()) pc.addTrack(t, stream);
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
await poll(() => pc.iceGatheringState === "complete", 10000);
alex.signaling.send(to, { type: "offer", roomType: "screen", sid: "screen-1", payload: { type: "offer", sdp: pc.localDescription.sdp } });
w.nctalkTestScreen = { pc, stream, to, alex };
"""

UNSHARE_SCREEN = """
const { pc, stream, to, alex } = w.nctalkTestScreen;
alex.signaling.send(to, { type: "unshareScreen", roomType: "screen" });
pc.close();
for (const t of stream.getTracks()) t.stop();
"""

SHARE_PANEL = """
const buttons = [...w.document.querySelectorAll("#share-panel:popover-open button")];
return buttons.length ? buttons.map(b => { const r = b.getBoundingClientRect(); return { text: b.textContent, at: [r.left + 10, r.top + r.height / 2] }; }) : null;
"""
CENTER = "const r = $(args[0]).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2];"
MY_SCREEN = """
const v = $(".tile.local.screen video");
return !v || !v.videoWidth ? null : { size: [v.videoWidth, v.videoHeight], label: $(".tile.local.screen .name").textContent,
  mirrored: w.getComputedStyle(v).transform !== "none", stage: !!$(".tile.on-stage"), on: $("#share").classList.contains("on") };
"""
THEIR_SCREEN = """
const v = $(".tile.screen.on-stage:not(.local) video");
return v?.videoWidth && !v.paused ? [v.videoWidth, v.videoHeight] : null;
"""


def share_my_screen(tb, mine):
    """Real clicks: the share button, then the screen in the list. The virtual display is the screen (conftest.py)."""
    in_window(tb, mine, tb.page(mine, CENTER, "#share"))
    sources = tb.wait(mine, SHARE_PANEL)
    assert [s["text"] for s in sources] == ["Entire screen"], sources
    in_window(tb, mine, sources[0]["at"])
    shown = tb.wait(mine, MY_SCREEN)
    assert shown == {
        "size": DISPLAY_SIZE,
        "label": "Your screen",
        "mirrored": False,
        "stage": True,
        "on": True,
    }, shown


@pytest.mark.parametrize("mode", ["internal", "hpb", "hpb-mcu"])
def test_share_the_screen_and_stop(tb, no_calls, mode):
    tb.session.server("/_test/signaling-mode", {"mode": mode})
    mine = start_call(tb)
    alex = alex_joins(tb)
    wait_connected(tb, mine, alex)
    share_my_screen(tb, mine)
    size = tb.wait(alex, THEIR_SCREEN, seconds=20)
    assert size and abs(size[0] / size[1] - DISPLAY_SIZE[0] / DISPLAY_SIZE[1]) < 0.02, size
    in_window(tb, mine, tb.page(mine, CENTER, "#share"))
    assert tb.wait(mine, "return !w.nctalkCallState().sharing && !$('.tile.screen');")
    assert tb.wait(alex, "return !$('.tile.screen') && !$('#grid').classList.contains('presenting');")
    assert tb.page(mine, STATE)["videoOn"], "the camera stays on"


def test_a_person_who_joins_later_gets_the_shared_screen(tb, no_calls):
    mine = start_call(tb)
    assert tb.wait(mine, "return w.nctalkCallState?.()?.joined && !$('#share').disabled;")
    share_my_screen(tb, mine)
    alex = alex_joins(tb)
    assert tb.wait(alex, THEIR_SCREEN, seconds=20)


def test_no_screen_without_a_choice(tb, no_calls):
    mine = start_call(tb)
    assert tb.wait(mine, "return w.nctalkCallState?.()?.joined && !$('#share').disabled;")
    share = tb.page(mine, CENTER, "#share")
    for close in ([20, 60], ESCAPE, share):
        in_window(tb, mine, share)
        assert tb.wait(mine, SHARE_PANEL), close
        in_window(tb, mine, close)
        assert tb.wait(mine, "return !$('#share-panel:popover-open');"), close
        assert not tb.page(
            mine, "await sleep(500); return w.nctalkCallState().sharing || $('#share-panel:popover-open');"
        )
    # The Experiment refuses a request that did not ask for the list.
    tb.page(
        mine,
        """
$("#title").addEventListener("click", () => w.navigator.mediaDevices.getDisplayMedia({ video: true })
  .then(() => (w.nctalkTestResult = "allowed"), e => (w.nctalkTestResult = e.name)), { once: true });
return true;
""",
    )
    in_window(tb, mine, tb.page(mine, CENTER, "#title"))
    assert tb.wait(mine, "return w.nctalkTestResult;") == "NotAllowedError"


# The layout of the call window: stage, rail and tiles.
PRESENTING = """
const d = w.document;
await poll(() => [...d.querySelectorAll(".tile video")].every(v => !v.paused), 3000); // the moved tiles play again
const box = el => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
const stage = $("#grid > .tile.on-stage");
const rail = $("#rail");
return {
  presenting: $("#grid").classList.contains("presenting") && !rail.hidden,
  grid: box($("#grid")), rail: box(rail),
  railW: parseInt(w.getComputedStyle($("#grid")).getPropertyValue("--rail-w")),
  stage: stage ? { screen: stage.classList.contains("screen"), ...box(stage), track: !!stage.querySelector("video").srcObject?.getVideoTracks().length } : null,
  tiles: [...rail.querySelectorAll(".tile")].map(t => ({ screen: t.classList.contains("screen"), ...box(t) })),
  playing: [...d.querySelectorAll(".tile video")].every(v => !v.paused),
};
"""


def share_screen(tb, mine, alex):
    tb.page(alex, SHARE_SCREEN, int(mine.rsplit("=", 1)[1]))
    assert tb.wait(mine, "return !!$('.tile.on-stage');")


def picture(tb, page, name):
    """A picture of the popup window, in devtest/run/e2e/."""
    png = tb.chrome(
        """
const b = popupOf(args[0]);
const bitmap = await b.browsingContext.currentWindowGlobal.drawSnapshot(null, 1, "black");
const canvas = b.ownerDocument.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
canvas.width = bitmap.width;
canvas.height = bitmap.height;
canvas.getContext("2d").drawImage(bitmap, 0, 0);
resolve(canvas.toDataURL("image/png").split(",")[1]);
""",
        page,
    )
    with open(os.path.join(E2E, name), "wb") as f:
        f.write(base64.b64decode(png))


def test_a_shared_screen_fills_the_stage_with_the_tiles_on_the_right(tb, no_calls):
    mine = start_call(tb)
    alex = alex_joins(tb)
    wait_connected(tb, mine, alex)
    share_screen(tb, mine, alex)
    for width, height in [(1100, 650), (640, 420)]:
        resize(tb, mine, width, height)
        assert poll(lambda: tb.page(mine, PRESENTING)["playing"]), "the videos play after the new size"
        r = tb.page(mine, PRESENTING)
        picture(tb, mine, f"call-presenting-{width}x{height}.png")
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
    tb.page(alex, UNSHARE_SCREEN)
    assert tb.wait(
        mine,
        """
const grid = $("#grid");
return !grid.classList.contains("presenting") && $("#rail").hidden
  && [...grid.children].filter(c => c.classList.contains("tile")).length === 2
  && [...w.document.querySelectorAll(".tile video")].every(v => !v.paused);
""",
    )
