/*
 * The background page: the one Talk session of the add-on, the Space button with the unread count and the
 * notifications. It runs while Thunderbird runs, also when the Talk page is closed.
 *
 * The pages of the add-on (app/, options/) use globalThis.kingfisher, a Promise of the API below, through
 * runtime.getBackgroundPage(). They are in the same process: they call the session directly. A page removes its
 * handlers when it closes.
 */
import { Logger } from "../core/talkLog.mjs";
import { loadEmoji } from "../core/talkEmojiData.mjs";
import { TalkSession } from "../core/talkSession.mjs";
import { Alerts } from "./alerts.mjs";
import { loadPrefs, webPlatform } from "./platformWeb.mjs";
import { Settings, hostPattern } from "./settings.mjs";
import { Space } from "./space.mjs";

const SYNC_KEY = "sync";

const consoleSink = {
  debug: text => console.log(text),
  info: text => console.info(text),
  warn: text => console.warn(text),
  error: text => console.error(text),
};

/** The saved state of the sync: a copy in memory, so that the sync can read it at once. */
async function syncStore(storage) {
  let text = (await storage.local.get(SYNC_KEY))[SYNC_KEY] || "{}";
  return {
    load: () => text,
    save(value) {
      text = value;
      storage.local.set({ [SYNC_KEY]: value }).catch(() => {});
    },
  };
}

/** True when the add-on may send requests to the server (the host permission of the setup). */
export function canReach(server) {
  const origin = hostPattern(server);
  return origin ? browser.permissions.contains({ origins: [origin] }) : Promise.resolve(false);
}

async function start() {
  const settings = await Settings.load(browser.storage);
  const log = new Logger({ sink: consoleSink, debugOn: () => settings.get("debugLog") });
  const platform = webPlatform({ browser, prefs: await loadPrefs(browser.storage), log });
  const session = new TalkSession({
    settings,
    store: await syncStore(browser.storage),
    platform,
    log,
    emojiData: loadEmoji,
  });

  const space = new Space(browser.spaces);
  try {
    await space.init();
  } catch (e) {
    log.error("space button", e);
  }
  const badge = () => space.setCount(session.unread).catch(e => log.error("badge", e));
  session.on("rooms", badge);
  session.on("state", badge);

  let wanted = null; // the conversation that the Talk page must show (a notification click)
  const app = {
    session,
    settings,
    canReach,

    /** Show the conversation in the Talk page: Thunderbird's window to the front, the Space, the chat. */
    async openChat(token) {
      wanted = token;
      const win = await browser.windows.getLastFocused().catch(() => null);
      if (win) {
        await browser.windows.update(win.id, { focused: true }).catch(() => {});
      }
      await space.open();
      session.emit("open-chat", token);
    },

    /** The conversation that the Talk page must show when it opens, or null. */
    takeWantedChat() {
      const token = wanted;
      wanted = null;
      return token;
    },

    openSpace: () => space.open(),
    openOptions: () => browser.runtime.openOptionsPage(),
  };

  const alerts = new Alerts({ browser, settings, session, openChat: token => app.openChat(token) });
  await alerts.init();

  // The options apply at once: the session reads them when it needs them. A new login connects with "Connect".
  globalThis.addEventListener("online", () => session.retryNow());

  if (session.configured && settings.get("autoConnect") && (await canReach(settings.get("server")))) {
    session.connect();
  }
  return app;
}

// The first install opens the setup. The listener must be there at the start of the page.
browser.runtime.onInstalled.addListener(async ({ reason }) => {
  const app = await globalThis.kingfisher;
  if (reason === "install" && !app.session.configured) {
    app.openOptions();
  }
});
globalThis.kingfisher = start();
