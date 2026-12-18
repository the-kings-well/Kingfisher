/*
 * The call window. It finds its CallSession (talkCall) with ?session=id, joins the call and shows it.
 * 1. Join the conversation (a new session) and read the signaling settings.
 * 2. Device check (group calls, recording consent): camera preview, microphone level, consent checkbox.
 * 3. Camera and microphone. A chrome window gets them without a prompt; the camera is on only while it is in use.
 * 4. Join the call, then the WebRTC engine (talkCallEngine) connects to the others.
 * Closing the window leaves the call. Names from the server go into the page as text only.
 */
const { CALL_TOPIC, callFlagsFor, sessionById } = ChromeUtils.importESModule(
  "resource://nctalk/modules/talkCall.sys.mjs",
);
const { CallEngine, SpeakingMeter } = ChromeUtils.importESModule("resource://nctalk/modules/talkCallEngine.sys.mjs");
const { fillAvatar } = ChromeUtils.importESModule("resource://nctalk/modules/talkUiCommon.sys.mjs");
const { gridLayout, railWidth, stageKey } = ChromeUtils.importESModule(
  "resource://nctalk/modules/talkCallLayout.sys.mjs",
);

const PREF = {
  audioInput: "extensions.nctalk.call.audioInput",
  videoInput: "extensions.nctalk.call.videoInput",
  audioOutput: "extensions.nctalk.call.audioOutput",
};
const END_CLOSE_MS = 2500;

const $ = id => document.getElementById(id);
const session = sessionById(new URLSearchParams(location.search).get("session"));
let engine = null;
let meter = null;
const localStream = new MediaStream();
let ended = false;
const tiles = new Map(); // stream key -> tile element

function pref(name) {
  return Services.prefs.getStringPref(PREF[name], "");
}

function setStatus(text) {
  $("status").textContent = text;
}

function showMessage(text) {
  $("prejoin").hidden = true;
  $("grid").hidden = true;
  $("message").hidden = false;
  $("message").textContent = text;
}

/** Ends the window: the session leaves the call (also when the window is closed with the window manager). */
function finish(text) {
  if (ended) {
    return;
  }
  ended = true;
  engine?.stop();
  meter?.stop();
  for (const t of localStream.getTracks()) {
    t.stop();
  }
  session?.leave();
  if (text) {
    showMessage(text);
    setTimeout(() => window.close(), END_CLOSE_MS);
  } else {
    window.close();
  }
}

// --- media ---

/** Camera or microphone, with the saved device if it is still there. null: none or not allowed. */
async function getTrack(kind) {
  const saved = pref(kind === "audio" ? "audioInput" : "videoInput");
  const base =
    kind === "video"
      ? { width: { ideal: 1280 }, height: { ideal: 720 } }
      : { echoCancellation: true, noiseSuppression: true };
  for (const constraints of saved ? [{ ...base, deviceId: { exact: saved } }, base] : [base]) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ [kind]: constraints });
      return stream.getTracks()[0] || null;
    } catch (e) {
      if (e.name !== "OverconstrainedError" && e.name !== "NotFoundError") {
        session.log(`${kind} device: ${e.name}`);
      }
    }
  }
  return null;
}

/**
 * The device lists of the device panel: radio buttons, not <select>. The select popup of Gecko adds an inline style,
 * which the CSP of this window blocks, so a select list does not open here.
 */
async function fillDevices() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const fill = (list, kind, prefName, current) => {
    const want = current || pref(prefName);
    const found = devices.filter(x => x.kind === kind && x.deviceId);
    list.replaceChildren();
    found.forEach((d, i) => {
      const row = document.createElement("label");
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = list.id;
      radio.value = d.deviceId;
      radio.checked = want ? d.deviceId === want : i === 0;
      const text = document.createElement("span");
      text.textContent =
        d.label || `${kind === "audioinput" ? "Microphone" : kind === "videoinput" ? "Camera" : "Speaker"} ${i + 1}`;
      row.append(radio, text);
      list.append(row);
    });
    if (!found.length) {
      const none = document.createElement("span");
      none.className = "none";
      none.textContent = "None found";
      list.append(none);
    }
  };
  const trackId = kind =>
    localStream
      .getTracks()
      .find(t => t.kind === kind)
      ?.getSettings().deviceId;
  fill($("audio-input"), "audioinput", "audioInput", trackId("audio"));
  fill($("video-input"), "videoinput", "videoInput", trackId("video"));
  const canSink = typeof HTMLMediaElement.prototype.setSinkId === "function";
  $("output-row").hidden = !canSink;
  if (canSink) {
    fill($("audio-output"), "audiooutput", "audioOutput", "");
  }
}

// --- tiles ---

function tileFor(item) {
  let tile = tiles.get(item.key);
  if (tile) {
    return tile;
  }
  tile = document.createElement("div");
  tile.className = "tile";
  tile.classList.toggle("local", item.local);
  tile.classList.toggle("screen", item.roomType === "screen");
  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  video.muted = item.local; // no echo of the own voice
  const avatar = document.createElement("div");
  avatar.className = "avatar";
  const label = document.createElement("div");
  label.className = "label";
  const name = document.createElement("span");
  name.className = "name";
  const muted = document.createElement("img");
  muted.className = "muted";
  muted.alt = "Muted";
  muted.src = "icons/muted-small.svg";
  label.append(muted, name);
  tile.append(video, avatar, label);
  tile._parts = { video, avatar, name, muted };
  const sink = pref("audioOutput");
  if (sink && !item.local && typeof video.setSinkId === "function") {
    video.setSinkId(sink).catch(() => {});
  }
  tiles.set(item.key, tile);
  $("grid").append(tile);
  return tile;
}

function personOf(sessionId) {
  return engine?.people.get(sessionId) || null;
}

function render() {
  if (!engine) {
    return;
  }
  const items = engine.streams();
  const keys = new Set(items.map(i => i.key));
  for (const [key, tile] of tiles) {
    if (!keys.has(key)) {
      meter?.unwatch(key);
      tile.remove();
      tiles.delete(key);
    }
  }
  for (const item of items) {
    const tile = tileFor(item);
    const { video, avatar, name, muted } = tile._parts;
    if (video.srcObject !== item.stream) {
      video.srcObject = item.stream;
    }
    let who;
    let audioOn;
    let videoOn;
    if (item.local) {
      who = { name: session.account._myName || "You", actorType: "users", actorId: session.account._myId };
      audioOn = engine.audioOn;
      videoOn = engine.videoOn;
    } else {
      const p = personOf(item.sessionId);
      const state = engine.remote.get(item.sessionId) || {};
      who = p ? session.who(p) : { name: state.nick || "", actorType: "guests", actorId: "" };
      if (!who.name && state.nick) {
        who.name = state.nick;
      }
      audioOn = state.audio !== false;
      videoOn = item.roomType === "screen" || (state.video !== false && !!item.stream?.getVideoTracks().length);
    }
    const label = item.roomType === "screen" ? `${who.name} (screen)` : item.local ? `${who.name} (you)` : who.name;
    name.textContent = label;
    tile.title = label;
    muted.hidden = audioOn || item.roomType === "screen";
    tile.classList.toggle("no-video", !videoOn);
    if (!videoOn) {
      fillAvatar(avatar, session.account, who.actorType, who.actorId, who.name);
    }
    if (item.stream && item.roomType === "video") {
      meter?.watch(item.key, item.stream);
    }
  }
  layout();
  const people = engine.people.size + 1;
  $("count").textContent = people === 1 ? "Only you" : `${people} people`;
}

/**
 * The grid, or with a screen share the stage and the rail. A tile goes into the rail only while a screen share is on
 * the stage. Tiles move only when their place changes: a move of a video element in the same task keeps it playing.
 */
function layout() {
  const grid = $("grid");
  const rail = $("rail");
  const all = [...tiles.entries()];
  const stage = stageKey(all.map(([key, tile]) => ({ key, screen: tile.classList.contains("screen") })));
  grid.classList.toggle("presenting", !!stage);
  rail.hidden = !stage;
  for (const [key, tile] of all) {
    tile.classList.toggle("on-stage", key === stage);
    const place = stage && key !== stage ? rail : grid;
    if (tile.parentNode !== place) {
      place.append(tile);
      const video = tile._parts.video;
      if (video.paused && video.srcObject) {
        video.play().catch(() => {});
      }
    }
  }
  const width = grid.clientWidth || 960;
  if (stage) {
    grid.style.setProperty("--rail-w", `${railWidth({ width })}px`);
    return;
  }
  const { cols, tileW, tileH } = gridLayout({ count: all.length, width, height: grid.clientHeight || 540 });
  grid.style.setProperty("--cols", String(cols));
  grid.style.setProperty("--tile-w", `${tileW}px`);
  grid.style.setProperty("--tile-h", `${tileH}px`);
}

// --- controls ---

function updateControls() {
  const audioOn = engine ? engine.audioOn : !!localStream.getAudioTracks()[0]?.enabled;
  const videoOn = engine ? engine.videoOn : !!localStream.getVideoTracks()[0];
  const ability = session.ability;
  $("mic").querySelector("img").src = audioOn ? "icons/mic.svg" : "icons/mic-off.svg";
  $("mic").classList.toggle("off", !audioOn);
  $("mic").disabled = !ability.audio || !localStream.getAudioTracks().length;
  $("cam").querySelector("img").src = videoOn ? "icons/camera.svg" : "icons/camera-off.svg";
  $("cam").classList.toggle("off", !videoOn);
  $("cam").disabled = !ability.video;
  $("mic").setAttribute("aria-pressed", String(!audioOn));
  $("cam").setAttribute("aria-pressed", String(videoOn));
}

async function toggleMic() {
  const track = localStream.getAudioTracks()[0];
  if (!track) {
    return;
  }
  const on = engine ? !engine.audioOn : !track.enabled;
  if (engine) {
    engine.setAudio(on);
  } else {
    track.enabled = on;
  }
  updateControls();
  render();
  Services.obs.notifyObservers(null, CALL_TOPIC, session.token); // the call bar in the main window
}

async function toggleCam() {
  const on = engine ? !engine.videoOn : !localStream.getVideoTracks()[0];
  let track = null;
  if (on) {
    track = await getTrack("video");
    if (!track) {
      setStatus("No camera");
      return;
    }
  }
  if (engine) {
    await engine.setVideo(track);
    await session.setFlags(flagsNow());
    engine.updateFlags(session.flags);
  } else {
    for (const t of localStream.getVideoTracks()) {
      localStream.removeTrack(t);
      t.stop();
    }
    if (track) {
      localStream.addTrack(track);
    }
    $("preview").srcObject = localStream;
  }
  session.video = on;
  updateControls();
  render();
}

function flagsNow() {
  return callFlagsFor({ audio: !!localStream.getAudioTracks().length, video: !!localStream.getVideoTracks().length });
}

async function changeDevice(kind, deviceId) {
  Services.prefs.setStringPref(kind === "audio" ? PREF.audioInput : PREF.videoInput, deviceId);
  if (kind === "video" && !localStream.getVideoTracks().length) {
    return; // the camera is off: the choice is used when it goes on
  }
  const track = await getTrack(kind);
  if (!track) {
    return;
  }
  if (engine) {
    await (kind === "audio" ? engine.setAudioTrack(track) : engine.setVideo(track));
  } else {
    const old = kind === "audio" ? localStream.getAudioTracks() : localStream.getVideoTracks();
    for (const t of old) {
      localStream.removeTrack(t);
      t.stop();
    }
    localStream.addTrack(track);
    $("preview").srcObject = localStream;
    watchLevel();
  }
  render();
}

function changeOutput(deviceId) {
  Services.prefs.setStringPref(PREF.audioOutput, deviceId);
  for (const tile of tiles.values()) {
    const v = tile._parts.video;
    if (!v.muted && typeof v.setSinkId === "function") {
      v.setSinkId(deviceId).catch(() => {});
    }
  }
}

/** The microphone level bar of the device check. */
function watchLevel() {
  meter?.stop();
  meter = new SpeakingMeter(window, () => {});
  meter.watch("self", localStream);
  const item = meter._items.get("self");
  if (!item) {
    return;
  }
  const bar = $("level-bar");
  const tick = () => {
    if (engine || ended || !meter?._items.has("self")) {
      return;
    }
    item.analyser.getFloatTimeDomainData(item.data);
    let peak = 0;
    for (const v of item.data) {
      peak = Math.max(peak, Math.abs(v));
    }
    bar.style.width = `${Math.min(100, Math.round(peak * 200))}%`;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// --- flow ---

async function deviceCheck() {
  $("prejoin").hidden = false;
  $("grid").hidden = true;
  $("preview").srcObject = localStream;
  $("consent-row").hidden = !session.consentNeeded;
  watchLevel();
  await fillDevices();
  setStatus("");
  await new Promise(resolve => {
    $("join").addEventListener("click", () => {
      if (session.consentNeeded && !$("consent").checked) {
        setStatus("Tick the recording consent to join.");
        return;
      }
      resolve();
    });
  });
  $("prejoin").hidden = true;
  $("grid").hidden = false;
}

async function join() {
  const ability = session.ability;
  setStatus("Joining …");
  await session.prepare();
  if (!session.mode) {
    finish("The signaling server of this Nextcloud is not usable (it must use https).");
    return;
  }
  const audio = ability.audio ? await getTrack("audio") : null;
  const video = ability.video && session.video ? await getTrack("video") : null;
  for (const t of [audio, video]) {
    if (t) {
      localStream.addTrack(t);
    }
  }
  updateControls();
  if (session.prejoin || session.consentNeeded) {
    await deviceCheck();
    if (ended) {
      return;
    }
  }
  meter?.stop();
  meter = new SpeakingMeter(window, (key, speaking) => tiles.get(key)?.classList.toggle("speaking", speaking));
  const hasAudio = !!localStream.getAudioTracks().length;
  const hasVideo = !!localStream.getVideoTracks().length;
  const signaling = await session.start({ audio: hasAudio, video: hasVideo, consent: session.consentNeeded });
  if (ended) {
    return;
  }
  engine = new CallEngine({
    win: window,
    signaling,
    iceServers: session.iceServers,
    localStream,
    flags: session.flags,
    nick: session.account._myName || "",
    log: msg => session.log(msg),
  });
  engine.audioOn = hasAudio && localStream.getAudioTracks()[0].enabled;
  engine.on("streams", render);
  engine.on("remote", render);
  engine.on("forceMute", () => {
    engine.setAudio(false);
    updateControls();
    render();
    setStatus("A moderator muted you.");
  });
  engine.on("ended", () => finish("The call ended."));
  signaling.on("ended", reason => finish(endText(reason)));
  signaling.on("state", s => setStatus(s === "reconnecting" ? "Reconnecting …" : ""));
  session.onNames = render;
  engine.start();
  setStatus("");
  updateControls();
  render();
  fillDevices().catch(() => {});
}

function endText(reason) {
  return (
    {
      ended: "The call ended for everyone.",
      gone: "You are no longer in this conversation.",
      duplicate: "You joined this conversation again somewhere else.",
      failed: "The connection to the signaling server failed.",
    }[reason] || "The call ended."
  );
}

function setup() {
  if (!session) {
    window.close();
    return;
  }
  session.window = window;
  session.controls = {
    toggleMic,
    hangUp: () => finish(""),
    audioOn: () => (engine ? engine.audioOn : !!localStream.getAudioTracks()[0]?.enabled),
  };
  document.title = `${session.title} – Call`;
  $("title").textContent = session.title;
  $("mic").addEventListener("click", toggleMic);
  $("cam").addEventListener("click", toggleCam);
  $("hangup").addEventListener("click", () => finish(""));
  $("devices").addEventListener("click", () => {
    $("device-panel").hidden = !$("device-panel").hidden;
    if (!$("device-panel").hidden) {
      fillDevices().catch(() => {});
    }
  });
  $("audio-input").addEventListener("change", e => changeDevice("audio", e.target.value));
  $("video-input").addEventListener("change", e => changeDevice("video", e.target.value));
  $("audio-output").addEventListener("change", e => changeOutput(e.target.value));
  window.addEventListener("keydown", e => {
    if (e.ctrlKey && !e.altKey && (e.key === "m" || e.key === "M")) {
      e.preventDefault();
      toggleMic();
    } else if (e.ctrlKey && !e.altKey && (e.key === "e" || e.key === "E")) {
      e.preventDefault();
      toggleCam();
    }
  });
  // Also when the grid changes size without a window resize (device check closed, panel, status line).
  new ResizeObserver(layout).observe($("grid"));
  window.addEventListener("unload", () => finish(""));
  join().catch(e => {
    session.log(`join failed: ${e.kind || e.name} ${e.status || ""}`);
    finish(e.kind ? e.message : "Joining the call failed.");
  });
}

/** For the e2e tests: the state of the call, without names or ids. */
window.nctalkCallState = () => ({
  mode: session?.mode,
  joined: session?.state === "joined",
  mcu: !!engine?.signaling.mcu,
  people: engine ? engine.people.size : 0,
  peers: engine
    ? [...engine.peers.values()].map(p => ({
        kind: p.kind,
        state: p.state,
        signaling: p.pc.signalingState,
        offered: p.offered,
        answered: p.answered,
        waiting: p.pending.length,
      }))
    : [],
  remoteVideo: [...tiles.values()].filter(
    t => !t.classList.contains("local") && t._parts.video.srcObject?.getVideoTracks().length,
  ).length,
  audioOn: !!engine?.audioOn,
  videoOn: !!engine?.videoOn,
  tiles: tiles.size,
});

setup();
