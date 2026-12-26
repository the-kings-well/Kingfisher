"use strict";
/* global ChromeUtils */
/*
 * The camera permission of the call window (see child.js). The camera process opens a camera or a screen only when the principal
 * of the page has the permission "MediaManagerVideo", and uses it up with each request. This gives it to the pages of
 * this add-on only, for the session (it is not saved).
 *
 * untilQuit() and quitReady(): when Thunderbird quits, it waits until the call window left the call, for at most
 * QUIT_WAIT_MS. Without this, Thunderbird stops the add-on before the request goes out, and the others in the call see a
 * frozen picture. Depends on: the observer topic quit-application-granted, which comes while the windows are open.
 */
var { clearTimeout, setTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
var { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");

const QUIT_WAIT_MS = 3000;

this.kingfisherMedia = class extends ExtensionCommon.ExtensionAPI {
  getAPI(context) {
    let ready = () => {};
    return {
      kingfisherMedia: {
        async allowCamera() {
          const { perms } = Services;
          perms.addFromPrincipal(
            context.extension.principal,
            "MediaManagerVideo",
            perms.ALLOW_ACTION,
            perms.EXPIRE_SESSION,
          );
        },
        untilQuit() {
          return new Promise(resolve => {
            let left = false;
            ready = () => (left = true);
            const observer = {
              observe() {
                const timer = setTimeout(ready, QUIT_WAIT_MS);
                resolve();
                Services.tm.spinEventLoopUntil("Kingfisher: leave the call", () => left);
                clearTimeout(timer);
              },
            };
            Services.obs.addObserver(observer, "quit-application-granted");
            context.callOnClose({
              close() {
                Services.obs.removeObserver(observer, "quit-application-granted");
                ready();
              },
            });
          });
        },
        async quitReady() {
          ready();
        },
      },
    };
  }
};
