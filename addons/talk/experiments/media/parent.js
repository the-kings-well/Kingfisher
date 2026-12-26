"use strict";
/* global ChromeUtils */
/*
 * The camera permission of the call window (see child.js). The camera process opens a camera or a screen only when the principal
 * of the page has the permission "MediaManagerVideo", and uses it up with each request. This gives it to the pages of
 * this add-on only, for the session (it is not saved).
 */
var { ExtensionCommon } = ChromeUtils.importESModule("resource://gre/modules/ExtensionCommon.sys.mjs");

this.kingfisherMedia = class extends ExtensionCommon.ExtensionAPI {
  getAPI(context) {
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
      },
    };
  }
};
