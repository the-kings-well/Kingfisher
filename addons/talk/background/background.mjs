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
import { RoomList } from "../core/talkRoomList.mjs";
import { TalkSession } from "../core/talkSession.mjs";
import { Alerts } from "./alerts.mjs";
import { Chime } from "./sound.mjs";
import { MENU_ITEMS, createMenus } from "./menus.mjs";
import { loadPrefs, webPlatform } from "./platformWeb.mjs";
import { Settings, hostPattern } from "./settings.mjs";
import { Space } from "./space.mjs";

const SYNC_KEY = "sync";
const LIST_KEY = "list";
const RECENT_KEY = "recent"; // app/recent.mjs
// The settings that tell who you are, or give access. "Disconnect and delete data" deletes them.
const LOGIN_OPTIONS = ["server", "user", "password", "giphyKey"];

const consoleSink = {
  debug: text => console.log(text),
  info: text => console.info(text),
  warn: text => console.warn(text),
  error: text => console.error(text),
};

/** A value in storage.local (the state of the sync, of the list): a copy in memory, so that it is read at once. */
async function keyStore(storage, key, empty) {
  let value = (await storage.local.get(key))[key] ?? empty;
  return {
    load: () => value,
    save(next) {
      value = next;
      storage.local.set({ [key]: next }).catch(() => {});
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
  const platform = await webPlatform({ browser, prefs: await loadPrefs(browser.storage), log });
  const session = new TalkSession({
    settings,
    store: await keyStore(browser.storage, SYNC_KEY, "{}"),
    platform,
    log,
    emojiData: loadEmoji,
  });

  settings.onChange(names => session.settingsChanged(names).catch(e => log.error("settings", e)));

  const space = new Space(browser.spaces);
  try {
    await space.init();
  } catch (e) {
    log.error("space button", e);
  }
  try {
    await createMenus(browser.menus, browser.runtime.getURL("app/*"));
  } catch (e) {
    log.error("menus", e);
  }
  const badge = () => space.setCount(session.unread).catch(e => log.error("badge", e));
  session.on("rooms", badge);
  session.on("state", badge);

  let wanted = null; // the conversation that the Talk page must show (a notification click)
  const app = {
    session,
    settings,
    canReach,
    /** The sections, sort orders and own order of the list (core/talkRoomList.mjs). */
    roomList: new RoomList(await keyStore(browser.storage, LIST_KEY, null)),
    /** The ids of the context menu items (background/menus.mjs). */
    menuIds: MENU_ITEMS.map(([id]) => id),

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

    /** The CallSession of the call window with this id, and the ring record of the ring window (core/talkCall.mjs). */
    callSession: id => session.calls.sessions.get(Number(id)) || null,
    ringRecord: id => session.calls.rings.get(Number(id)) || null,

    /** Disconnect, and delete your data on this computer: login, state, pictures, recent emoji, permissions. */
    async deleteData() {
      session.disconnect();
      session.forget();
      await settings.clear(LOGIN_OPTIONS);
      app.roomList.reset();
      await platform.prefs.clear();
      await platform.media.clear();
      await browser.storage.local.remove([SYNC_KEY, RECENT_KEY]);
      const { origins } = await browser.permissions.getAll();
      await browser.permissions.remove({ origins, permissions: ["sensitiveDataUpload"] });
    },

    openSpace: () => space.open(),
    openOptions: () => browser.runtime.openOptionsPage(),
    /** Open a link (http or https) in the web browser. */
    openLink: url => browser.windows.openDefaultBrowser(url).catch(e => log.warn("open link", e)),
  };

  const chime = new Chime(globalThis.AudioContext);
  const alerts = new Alerts({ browser, settings, session, openChat: token => app.openChat(token), chime });
  await alerts.init();

  // The options apply at once: the session reads them when it needs them. A new login connects with "Connect".
  globalThis.addEventListener("online", () => session.retryNow());

  if (session.configured && settings.get("autoConnect") && (await canReach(settings.get("server")))) {
    session.connect();
  }
  return app;
}

// The first install opens the setup, and also the update from version 1: its login is in a chat account, which the
// add-on cannot read. The listener must be there at the start of the page.
browser.runtime.onInstalled.addListener(async ({ reason, previousVersion }) => {
  const app = await globalThis.kingfisher;
  const first = reason === "install" || previousVersion?.startsWith("1.");
  if (first && !app.session.configured) {
    app.openOptions();
  }
});
globalThis.kingfisher = start();
