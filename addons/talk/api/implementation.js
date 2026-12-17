"use strict";
/* global ChromeUtils, Components, Cc, Ci, Services */
/*
 * Registers the chat protocol "prpl-nctalk" (Nextcloud Talk) with Thunderbird's chat core.
 *
 * 1. resource://nctalk/ points to the root of this add-on, so the protocol code loads as ES modules.
 * 2. A JS XPCOM factory is registered under CONTRACT. imCore creates protocol instances with Cc[CONTRACT].
 * 3. imCore.registerProtocol() adds the protocol to the list that the account wizard shows.
 * 4. The chat core can load its accounts before this runs. Such accounts have ERROR_UNKNOWN_PRPL.
 *    repairAccounts() attaches the protocol to them. It copies the relevant part of the imAccount
 *    constructor (imAccounts.sys.mjs, TB 162). Check it after each Thunderbird update.
 * 5. talkUi adds the list sections and the selection hook to the main window (removed on shutdown).
 * 6. Two chrome packages for the chat view, which only loads chrome: URLs (its CSP is "default-src chrome:"):
 *    - chrome://nctalkstyle/content/ the CSS of the "Talk" message style (msgstyle/; templates in talkUi)
 *    - chrome://nctalkmedia/content/ the local image cache <profile>/nctalk-media (see talkMedia.sys.mjs).
 *      It is emptied at start and at shutdown.
 *    - chrome://nctalkcall/content/ the call window and the ring window (call/, see talkCall.sys.mjs). As chrome
 *      pages they get the camera and microphone without a prompt; Thunderbird has no prompt for other pages.
 */
var { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");
var { IMServices } = ChromeUtils.importESModule("resource:///modules/IMServices.sys.mjs");
var { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");
var { FileUtils } = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs");

const PRPL_ID = "prpl-nctalk";
const CONTRACT = "@kingfisher/chat/nctalk;1";
const CID = Components.ID("{5d0b7c1e-3f4a-4c8e-9b2d-7a61e0c4f2b9}");
const RES_HOST = "nctalk";

function log(msg) {
  console.log("nctalk: " + msg);
}

function resProto() {
  return Services.io.getProtocolHandler("resource").QueryInterface(Ci.nsIResProtocolHandler);
}

// registerChrome accepts only "content", "locale" and "override" entries (not "skin"). One call per package,
// so one failure does not take the other package with it.
function registerChrome(rootURI) {
  const { mediaDir } = ChromeUtils.importESModule("resource://nctalk/modules/talkMedia.sys.mjs");
  const aomStartup = Cc["@mozilla.org/addons/addon-manager-startup;1"].getService(Ci.amIAddonManagerStartup);
  const manifestURI = Services.io.newURI("manifest.json", null, rootURI);
  const mediaURL = Services.io.newFileURI(new FileUtils.File(mediaDir())).spec.replace(/\/?$/, "/");
  const handles = [];
  for (const entry of [
    ["content", "nctalkstyle", "msgstyle/"],
    ["content", "nctalkmedia", mediaURL],
    ["content", "nctalkcall", "call/"],
  ]) {
    try {
      handles.push(aomStartup.registerChrome(manifestURI, [entry]));
    } catch (e) {
      console.error("nctalk: chrome registration " + entry[1], e);
    }
  }
  return { destruct: () => handles.forEach(h => h.destruct()) };
}

function clearMedia() {
  ChromeUtils.importESModule("resource://nctalk/modules/talkMedia.sys.mjs")
    .clearMedia()
    .catch(e => console.error("nctalk: media cache", e));
}

function registrar() {
  return Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
}

function talkAccounts() {
  if (!IMServices.core.initialized) {
    return [];
  }
  return IMServices.accounts.getAccounts().filter(a => {
    try {
      return a.prefBranch.getCharPref("prpl") === PRPL_ID;
    } catch (e) {
      return false;
    }
  });
}

function repairAccounts() {
  for (const acc of talkAccounts()) {
    if (acc.prplAccount) {
      continue;
    }
    try {
      const proto = IMServices.core.getProtocolById(PRPL_ID);
      if (!proto) {
        log("repair: protocol not available");
        return;
      }
      acc.protocol = proto;
      IMServices.contacts.storeAccount(acc.numericId, acc.name, PRPL_ID);
      acc.prplAccount = proto.getAccount(acc);
      acc.observedStatusInfo = null; // runs the setter: status observer
      if (acc._connectionErrorReason === Ci.imIAccount.ERROR_UNKNOWN_PRPL) {
        delete acc._connectionErrorReason;
      }
      Services.obs.notifyObservers(acc, "account-updated");
      log("repaired account " + acc.id);
      acc.checkAutoLogin();
    } catch (e) {
      console.error("nctalk: repair failed for " + acc.id, e);
    }
  }
}

const initObserver = {
  observe(subject, topic) {
    if (topic === "prpl-init") {
      // Accounts were created after our registration: nothing to repair, but harmless.
      repairAccounts();
    }
  },
};

this.talkChat = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {
    resProto().setSubstitution(RES_HOST, this.extension.rootURI);
    const { TalkProtocol } = ChromeUtils.importESModule("resource://nctalk/modules/talkProtocol.sys.mjs");
    clearMedia();
    try {
      this._chrome = registerChrome(this.extension.rootURI);
    } catch (e) {
      console.error("nctalk: chrome registration", e);
    }

    this._factory = {
      createInstance(iid) {
        return new TalkProtocol().QueryInterface(iid);
      },
      QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
    };
    if (!registrar().isCIDRegistered(CID)) {
      registrar().registerFactory(CID, "Nextcloud Talk chat protocol", CONTRACT, this._factory);
    }
    const imCore = ChromeUtils.importESModule("resource:///modules/imCore.sys.mjs");
    imCore.registerProtocol(PRPL_ID, CONTRACT);
    log("protocol registered (core initialized: " + IMServices.core.initialized + ")");

    repairAccounts();
    Services.obs.addObserver(initObserver, "prpl-init");

    // ES modules stay loaded until Thunderbird restarts. If the add-on was updated or enabled again in a running
    // Thunderbird, the old code still runs: reconnect the accounts that were connected and ask for a restart.
    const core = IMServices.core;
    if (core._nctalkStarted) {
      log("add-on reloaded in a running Thunderbird: restart Thunderbird to use this version");
      for (const acc of talkAccounts()) {
        if ((core._nctalkReconnect || []).includes(acc.id) && !acc.connected && !acc.connecting) {
          try {
            acc.connect();
          } catch (e) {
            console.error("nctalk: reconnect " + acc.id, e);
          }
        }
      }
      core._nctalkReconnect = [];
      Services.tm.dispatchToMainThread(() => {
        const win = Services.wm.getMostRecentWindow("mail:3pane");
        Services.prompt.alert(
          win,
          "KingsWell Kingfisher Talk",
          "Kingfisher Talk was updated while Thunderbird was running.\nRestart Thunderbird to use the new version.",
        );
      });
    }
    core._nctalkStarted = true;
    try {
      ChromeUtils.importESModule("resource://nctalk/modules/talkUi.sys.mjs").register(ExtensionSupport);
    } catch (e) {
      console.error("nctalk: window integration", e);
    }
  }

  onShutdown(isAppShutdown) {
    clearMedia();
    if (isAppShutdown) {
      return; // the call window closes with Thunderbird and leaves the call
    }
    try {
      ChromeUtils.importESModule("resource://nctalk/modules/talkCall.sys.mjs").shutdownCalls();
    } catch (e) {
      console.error("nctalk: calls", e);
    }
    this._chrome?.destruct();
    this._chrome = null;
    Services.obs.removeObserver(initObserver, "prpl-init");
    try {
      ChromeUtils.importESModule("resource://nctalk/modules/talkUi.sys.mjs").unregister(ExtensionSupport);
    } catch (e) {
      console.error("nctalk: window integration", e);
    }
    IMServices.core._nctalkReconnect = [];
    for (const acc of talkAccounts()) {
      if (acc.connected || acc.connecting) {
        IMServices.core._nctalkReconnect.push(acc.id);
        acc.disconnect();
      }
    }
    const imCore = ChromeUtils.importESModule("resource:///modules/imCore.sys.mjs");
    imCore.unregisterProtocol(PRPL_ID);
    try {
      registrar().unregisterFactory(CID, this._factory);
    } catch (e) {
      console.error("nctalk: unregisterFactory", e);
    }
    resProto().setSubstitution(RES_HOST, null);
    // ES modules cannot be unloaded: restart Thunderbird after an update of this add-on.
  }

  getAPI() {
    return { talkChat: {} };
  }
};
