"use strict";
/*
 * WebRTC for the call window. Thunderbird has no permission prompt for the camera and the microphone: a request of a
 * page gets no answer, and BrowserProcessChild refuses each peer connection. No WebExtension API changes this.
 *
 * enable() answers these requests for the page that calls it, a page of this add-on in its own top-level window, until
 * the page closes. Requests of other pages get no answer here. The page asks for the camera and the microphone only
 * after you start or accept a call.
 *
 * Thunderbird has no list of screens and windows for getDisplayMedia() either. screenSources() gives the page this list
 * for its next request, and chooseSource() allows the one that you chose. Without them, each request for a screen is
 * refused. Where the system has its own dialog (Wayland, newer macOS), that dialog asks you, and the list is empty.
 *
 * Depends on: the observer topics getUserMedia:request and PeerConnection:request with their response topics (TB 162).
 * Check it after each Thunderbird update (devtest/e2e/test_calls.py).
 */
this.kingfisherMedia = class extends ExtensionAPI {
  getAPI(context) {
    const { extension } = context;
    const isOwn = windowId => {
      const win = context.contentWindow;
      const id = win?.windowGlobalChild?.innerWindowId;
      return id === windowId && win.top === win && win.document.nodePrincipal.addonId === extension.id;
    };

    /** One device of each kind that the page asked for: the page chose it with its constraints. */
    const pick = request => {
      const devices = request.devices.map(d => d.QueryInterface(Ci.nsIMediaDevice));
      const chosen = [];
      const first = source => devices.find(d => d.mediaSource === source);
      const { audio, video } = request.getConstraints();
      chosen.push(audio && first("microphone"), video && first("camera"));
      return chosen.filter(Boolean);
    };

    let waiting = null; // the resolve function of screenSources()
    let asked = null; // {devices, done}: a request for a screen that waits for chooseSource()

    /** The screen or the window that you chose, or nothing. */
    const pickScreen = async request => {
      const tell = waiting;
      waiting = null;
      asked?.done([]);
      if (!tell) {
        return [];
      }
      const devices = request.devices
        .map(d => d.QueryInterface(Ci.nsIMediaDevice))
        .filter(d => d.mediaSource === "screen" || d.mediaSource === "window");
      const system = devices.find(d => d.canRequestOsLevelPrompt);
      if (system || !devices.length) {
        tell([]);
        return system ? [system] : [];
      }
      return new Promise(resolve => {
        asked = { devices, done: resolve };
        tell(devices.map((d, i) => ({ id: String(i), kind: d.mediaSource, name: d.rawName })));
      });
    };

    const isScreenRequest = request => {
      const source = request.getConstraints().video?.mediaSource;
      return !!source && source !== "camera";
    };

    const answerDevices = async request => {
      const list = Cc["@mozilla.org/array;1"].createInstance(Ci.nsIMutableArray);
      const chosen = isScreenRequest(request) ? await pickScreen(request) : pick(request);
      if (chosen.some(d => d.type === "videoinput")) {
        await context.childManager.callParentAsyncFunction("kingfisherMedia.allowCamera", []);
      }
      chosen.forEach(d => list.appendElement(d));
      if (list.length) {
        Services.obs.notifyObservers(list, "getUserMedia:response:allow", request.callID);
      } else {
        Services.obs.notifyObservers(null, "getUserMedia:response:deny", request.callID);
      }
    };

    const observer = {
      observe(request, topic) {
        if (!isOwn(request.innerWindowID)) {
          return;
        }
        if (topic === "PeerConnection:request") {
          Services.obs.notifyObservers(null, "PeerConnection:response:allow", request.callID);
        } else {
          answerDevices(request).catch(e => {
            console.error("kingfisher: media request", e.name);
            Services.obs.notifyObservers(null, "getUserMedia:response:deny", request.callID);
          });
        }
      },
    };
    const TOPICS = ["getUserMedia:request", "PeerConnection:request"];
    let on = false;

    return {
      kingfisherMedia: {
        async enable() {
          if (on) {
            return;
          }
          on = true;
          TOPICS.forEach(t => Services.obs.addObserver(observer, t));
          context.callOnClose({ close: () => TOPICS.forEach(t => Services.obs.removeObserver(observer, t)) });
        },
        screenSources() {
          return new Promise(resolve => (waiting = resolve));
        },
        async chooseSource(id) {
          const device = asked?.devices[Number(id)];
          asked?.done(id !== "" && device ? [device] : []);
          asked = null;
        },
      },
    };
  }
};
