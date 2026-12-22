/*
 * The settings of the add-on: the login, the options and the organisation settings.
 * - The values of the user are in storage.local ("settings").
 * - Organisation settings come from Thunderbird's policies (storage.managed): in policies.json,
 *   {"policies": {"3rdparty": {"Extensions": {"talk@kingfisher": {"server": "https://…", "customEmoji": true,
 *   "emojiFolder": "…"}}}}}. A value there is locked: the add-on always uses it, and the options page shows it
 *   greyed out.
 */
import { normalizeServer } from "../core/talkApi.mjs";

const STORE_KEY = "settings";

/** The host permission that the add-on needs for the server ("https://host/*"), or "" for a bad address. */
export function hostPattern(server) {
  const s = normalizeServer(server);
  return s ? `https://${new URL(s).hostname}/*` : "";
}

/**
 * The options, in the order of the settings page. type: "string", "folder" (empty: the default), "password", "int"
 * (min, max), "bool" or "list" (values). managed: an organisation can set it. group: the section of the settings page. help: the text below the
 * input, for an effect or a condition that the label does not show.
 */
export const OPTIONS = Object.freeze({
  server: { group: "account", label: "Nextcloud address", type: "string", default: "", managed: true },
  user: { group: "account", label: "Login name", type: "string", default: "" },
  password: {
    group: "account",
    label: "App password",
    help:
      "Create one in Nextcloud: Settings > Security > Devices & sessions. You can revoke it there at any time. " +
      "Thunderbird stores it unencrypted in your profile.",
    type: "password",
    default: "",
  },
  autoConnect: {
    group: "account",
    label: "Connect when Thunderbird starts",
    help: "When off, you get no messages or calls until you select Connect.",
    type: "bool",
    default: true,
  },
  notifications: {
    group: "notifications",
    label: "Show notifications",
    help: "For one-to-one messages and for mentions in groups. None appear while you use Thunderbird's main window.",
    type: "bool",
    default: true,
  },
  notificationInfo: {
    group: "notifications",
    label: "Notifications show",
    type: "list",
    default: "all",
    values: { all: "Sender and message", name: "Sender only", none: "No details" },
  },
  playSound: {
    group: "notifications",
    label: "Play a sound",
    help: "For the same messages, unless the Talk page is in front.",
    type: "bool",
    default: true,
  },
  reportPresence: {
    group: "notifications",
    label: "Update my online status from Thunderbird",
    help: "Others see you as online while Thunderbird is connected, and as away when you leave your computer.",
    type: "bool",
    default: true,
  },
  activeDays: {
    group: "list",
    label: "Hide inactive conversations after (days)",
    help: "They stay on the server and come back when there is a new message.",
    type: "int",
    min: 1,
    default: 30,
  },
  allDirect: {
    group: "list",
    label: "Always show one-to-one conversations",
    help: "When off, inactive ones are hidden too.",
    type: "bool",
    default: true,
  },
  showChangelog: {
    group: "list",
    label: 'Show the "Talk updates" conversation',
    help: "Nextcloud posts news about Talk features there.",
    type: "bool",
    default: false,
  },
  historyCount: {
    group: "list",
    label: "Messages to load when you open a conversation",
    help: "1 to 1000. You can load older messages from the conversation. A high number makes it open more slowly.",
    type: "int",
    min: 1,
    max: 1000,
    default: 100,
  },
  sendMode: {
    group: "sending",
    label: "Where you can send messages",
    help:
      '"Only Note to self" makes every other conversation read-only: no messages, reactions, edits, files or calls. ' +
      "Others still see what you have read.",
    type: "list",
    default: "all",
    values: { all: "All conversations", "note-to-self": "Only Note to self" },
  },
  quickReactions: {
    group: "sending",
    label: "Quick reactions",
    help: "Up to 10 emoji, separated by spaces.",
    type: "string",
    default: "👍 ❤️ 😂 😮 😢 🎉 👀 ✅",
  },
  attachmentFolder: {
    group: "sending",
    label: "Upload folder",
    help:
      "Files that you send are stored in this folder in your Nextcloud Files. So are GIFs and stickers, except those " +
      "from your library. Sending fails if the folder is shared.",
    type: "folder",
    default: "Chat attachments",
  },
  gifsStickers: {
    group: "media",
    label: "GIFs and stickers",
    help:
      "Adds GIFs and stickers to the picker. If your Nextcloud has a GIF search, it sends your search words to GIPHY. " +
      "The picker asks you before it uses Google stickers or your own GIPHY key.",
    type: "bool",
    default: false,
    managed: true,
  },
  libraryFolder: {
    group: "media",
    label: "GIF and sticker library",
    help:
      "A folder in your Nextcloud Files with your own GIFs and stickers. Add them with gifkit (see the README): it " +
      "makes the index that the picker reads.",
    type: "folder",
    default: "Talk/GIFs",
    managed: true,
  },
  giphyKey: {
    group: "media",
    label: "GIPHY API key",
    help:
      "Optional. Used only if your Nextcloud has no GIF search. GIPHY then gets your search words and IP address. " +
      "Thunderbird stores the key unencrypted in your profile.",
    type: "password",
    default: "",
  },
  giphyRating: {
    group: "media",
    label: "GIPHY content rating",
    help: "The highest rating in the search results. Applies only with your own key.",
    type: "list",
    default: "g",
    values: { g: "G – everyone", pg: "PG – parental guidance", "pg-13": "PG-13 – 13 and older", r: "R – adults" },
  },
  customEmoji: {
    group: "media",
    label: "Custom emoji",
    help:
      "For messages and reactions. In Nextcloud's own Talk, people see the image in messages if they can open the " +
      "emoji folder, and 🦩 as the reaction. Notifications and phone apps may show a link.",
    type: "bool",
    default: false,
    managed: true,
  },
  emojiFolder: {
    group: "media",
    label: "Custom emoji folder",
    help:
      "A folder in your Nextcloud Files, shared with everyone who uses the emoji. They need write access to add " +
      "their own.",
    type: "folder",
    default: "Talk/CustomEmojis",
    managed: true,
  },
  pollSeconds: {
    group: "advanced",
    label: "Check for new messages every (seconds)",
    help: "At least 5. A lower number shows messages sooner, but sends more requests to your server.",
    type: "int",
    min: 5,
    default: 10,
  },
  debugLog: {
    group: "advanced",
    label: "Write a debug log",
    help: "For troubleshooting. Goes to Thunderbird's Error Console, without message text, file names or passwords.",
    type: "bool",
    default: false,
  },
});

/** A value of the type of the option, or undefined if it cannot be one. */
export function coerce(name, value) {
  const option = OPTIONS[name];
  if (!option || value === undefined || value === null) {
    return undefined;
  }
  switch (option.type) {
    case "bool":
      return Boolean(value);
    case "int": {
      const n = Math.trunc(Number(value));
      return Number.isFinite(n) && n >= 0 ? Math.min(Math.max(n, option.min ?? 0), option.max ?? Infinity) : undefined;
    }
    case "list":
      return Object.hasOwn(option.values, value) ? value : undefined;
    default:
      return String(value).trim();
  }
}

/** The organisation settings of a policy: only the managed options with a value of the right type. */
export function managedValues(policy) {
  const out = {};
  for (const [name, option] of Object.entries(OPTIONS)) {
    const value = option.managed ? coerce(name, policy?.[name]) : undefined;
    if (value !== undefined && value !== "") {
      out[name] = value;
    }
  }
  return out;
}

export class Settings {
  #values = {};
  #managed = {};
  #storage;
  #handlers = [];

  /** storage: browser.storage (local and managed). */
  constructor(storage) {
    this.#storage = storage;
  }

  /** The settings of the profile and the organisation. */
  static async load(storage) {
    const settings = new Settings(storage);
    const stored = (await storage.local.get(STORE_KEY))[STORE_KEY];
    settings.#values = stored && typeof stored === "object" ? stored : {};
    try {
      settings.#managed = managedValues(await storage.managed.get());
    } catch (e) {
      settings.#managed = {}; // no policy for the add-on
    }
    return settings;
  }

  /** The value that the add-on uses: the organisation value, else the user's value, else the default. */
  get(name) {
    if (Object.hasOwn(this.#managed, name)) {
      return this.#managed[name];
    }
    const value = coerce(name, this.#values[name]);
    const unset = value === undefined || (value === "" && OPTIONS[name].type === "folder");
    return unset ? OPTIONS[name]?.default : value;
  }

  /** True when the organisation sets the option. */
  locked(name) {
    return Object.hasOwn(this.#managed, name);
  }

  /** Delete values of the user: the options have their defaults again. */
  async clear(names) {
    const changed = names.filter(name => Object.hasOwn(this.#values, name));
    changed.forEach(name => delete this.#values[name]);
    await this.#saved(changed);
  }

  /** Save values of the user. Unknown names, values of a wrong type and locked options are ignored. */
  async set(values) {
    const changed = [];
    for (const [name, raw] of Object.entries(values)) {
      const value = coerce(name, raw);
      if (value !== undefined && !this.locked(name) && this.#values[name] !== value) {
        this.#values[name] = value;
        changed.push(name);
      }
    }
    await this.#saved(changed);
    return changed;
  }

  /** Write the values, and tell the handlers which ones changed. */
  async #saved(changed) {
    if (changed.length) {
      await this.#storage.local.set({ [STORE_KEY]: { ...this.#values } });
      for (const fn of [...this.#handlers]) {
        try {
          fn(changed);
        } catch (e) {
          // the handler of a page that is closed
        }
      }
    }
  }

  /** fn(names) after each change. Returns the function that removes it. */
  onChange(fn) {
    this.#handlers.push(fn);
    return () => this.#handlers.splice(this.#handlers.indexOf(fn) >>> 0, 1);
  }
}
