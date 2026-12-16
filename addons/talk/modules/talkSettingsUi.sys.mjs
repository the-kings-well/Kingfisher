/*
 * Account Settings of a Talk account: options that the build sets for the organisation (talkConfig) show the build
 * value, greyed out. The account uses the build value in any case (TalkAccount._setting): this only shows it.
 */
import { ORG_SETTINGS } from "./talkConfig.sys.mjs";
import { PRPL } from "./talkUiCommon.sys.mjs";

const PAGE = "chrome://messenger/content/am-im.xhtml";
const TOPIC = "document-element-inserted";

/** Grey out the organisation options in the protocol options of one am-im page. */
export function lockOrgFields(doc, org = ORG_SETTINGS) {
  for (const [name, value] of Object.entries(org)) {
    const field = value && doc.getElementById(`server.${name}`);
    if (field && !field.disabled) {
      field.value = value;
      field.disabled = true;
      field.title = "Set by your organisation";
    }
  }
}

/** Watch one am-im page: Thunderbird fills the options after load, and again for each account shown. */
function watchPage(doc) {
  const win = doc.defaultView;
  const apply = () => {
    if (win.account?.proto?.id === PRPL) {
      lockOrgFields(doc);
    }
  };
  win.addEventListener(
    "load",
    () => {
      const grid = doc.getElementById("protoSpecific");
      if (grid) {
        new win.MutationObserver(apply).observe(grid, { childList: true });
      }
      apply();
    },
    { once: true },
  );
}

const observer = {
  observe(doc) {
    if (doc?.documentURI === PAGE) {
      watchPage(doc);
    }
  },
};

export function registerSettingsUi() {
  if (Object.values(ORG_SETTINGS).some(Boolean)) {
    Services.obs.addObserver(observer, TOPIC);
  }
}

export function unregisterSettingsUi() {
  try {
    Services.obs.removeObserver(observer, TOPIC);
  } catch (e) {
    // not registered: the build has no organisation settings
  }
}
