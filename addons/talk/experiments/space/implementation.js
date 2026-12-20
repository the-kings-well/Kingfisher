"use strict";
/* global ChromeUtils */
/*
 * Hides Thunderbird's address toolbar (back, forward, the moz-extension address) above the tabs of this add-on:
 * the Talk page in its Space and the settings page. No WebExtension API does this.
 *
 * Thunderbird shows the toolbar of a content tab for each address that is not "about:" (specialTabs.js,
 * tabProgressListener.onLocationChange sets tabtoolbar="true" on the tab root). An inline style on the toolbox
 * stays when the page loads. A tab monitor runs synchronously after the tab opens, before the first paint.
 *
 * Depends on: the tab monitors of #tabmail (onTabOpened, onTabRestored, tabInfo), tab.mode.name "contentTab",
 * tab.urlbar, tab.root and the class .contentTabToolbox (TB 162). If they change, the toolbar shows again and the
 * add-on still works. Check it after each Thunderbird update (devtest/e2e_space).
 */
var { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");
var { ExtensionSupport } = ChromeUtils.importESModule("resource:///modules/ExtensionSupport.sys.mjs");

const MAIN_WINDOW = "chrome://messenger/content/messenger.xhtml";

this.kingfisherSpace = class extends ExtensionCommon.ExtensionAPI {
  onStartup() {
    // An error here must not stop the add-on: without this API, the toolbar shows.
    try {
      this.start();
    } catch (e) {
      console.error("kingfisher: address toolbar", e);
    }
  }

  start() {
    const base = this.extension.baseURL; // moz-extension://<uuid>/
    const ownTab = tab => tab?.mode?.name === "contentTab" && String(tab.urlbar?.value).startsWith(base);
    const toolbox = tab => tab.root?.querySelector?.(".contentTabToolbox");
    const hide = tab => {
      if (ownTab(tab)) {
        toolbox(tab)?.style.setProperty("display", "none", "important");
      }
    };
    this.monitor = {
      monitorName: "kingfisherSpace",
      onTabOpened: hide,
      onTabRestored: hide,
      onTabTitleChanged() {},
      onTabSwitched() {},
    };
    this.show = tab => {
      if (ownTab(tab)) {
        toolbox(tab)?.style.removeProperty("display");
      }
    };
    this.tabmails = new Set();
    ExtensionSupport.registerWindowListener(this.extension.id, {
      chromeURLs: [MAIN_WINDOW],
      onLoadWindow: win => {
        const tabmail = win.document.getElementById("tabmail");
        if (!tabmail?.registerTabMonitor) {
          return;
        }
        tabmail.registerTabMonitor(this.monitor);
        this.tabmails.add(tabmail);
        // Tabs that the window restored before the add-on started.
        for (const tab of tabmail.tabInfo || []) {
          hide(tab);
        }
      },
      onUnloadWindow: win => {
        this.tabmails.delete(win.document.getElementById("tabmail"));
      },
    });
  }

  onShutdown(isAppShutdown) {
    if (isAppShutdown || !this.tabmails) {
      return;
    }
    // Disabled or updated: give the open tabs their toolbar back.
    ExtensionSupport.unregisterWindowListener(this.extension.id);
    for (const tabmail of this.tabmails) {
      tabmail.unregisterTabMonitor(this.monitor);
      for (const tab of tabmail.tabInfo || []) {
        this.show(tab);
      }
    }
    this.tabmails.clear();
  }

  getAPI() {
    return { kingfisherSpace: {} };
  }
};
