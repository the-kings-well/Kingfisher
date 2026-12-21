/*
 * The settings of the add-on: the login, the options and the organisation settings.
 * - The values of the user are in storage.local ("settings").
 * - Organisation settings come from Thunderbird's policies (storage.managed): in policies.json,
 *   {"policies": {"3rdparty": {"Extensions": {"talk@kingfisher": {"server": "https://…", "libraryFolder": "…",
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
 * The options. type: "string", "password", "int", "bool" or "list" (values). managed: an organisation can set it.
 * group: "account" (the login) or "options".
 */
export const OPTIONS = Object.freeze({
  server: { group: "account", label: "Server (https://…)", type: "string", default: "", managed: true },
  user: { group: "account", label: "Nextcloud login name", type: "string", default: "" },
  password: { group: "account", label: "App password", type: "password", default: "" },
  autoConnect: { group: "account", label: "Connect when Thunderbird starts", type: "bool", default: true },
  sendMode: {
    group: "options",
    label: "Sending",
    type: "list",
    default: "all",
    values: { all: "All conversations", "note-to-self": "Note to self only (safe mode)" },
  },
  quickReactions: { group: "options", label: "Quick reactions", type: "string", default: "👍 ❤️ 😂 😮 😢 🎉 👀 ✅" },
  historyCount: { group: "options", label: "Messages to show per conversation", type: "int", default: 100 },
  activeDays: { group: "options", label: "Open conversations active in the last days", type: "int", default: 30 },
  allDirect: {
    group: "options",
    label: "List every one-to-one chat under Direct messages",
    type: "bool",
    default: true,
  },
  reportPresence: {
    group: "options",
    label: "Show me as online in Nextcloud while Thunderbird is open",
    type: "bool",
    default: true,
  },
  pollSeconds: { group: "options", label: "Check for new messages every (s)", type: "int", default: 10 },
  showChangelog: { group: "options", label: "Show the Talk updates conversation", type: "bool", default: false },
  attachmentFolder: {
    group: "options",
    label: "Folder for attachments you send (private, never Talk)",
    type: "string",
    default: "Chat attachments",
  },
  libraryFolder: {
    group: "options",
    label: "GIF and sticker library (folder in your Nextcloud)",
    type: "string",
    default: "",
    managed: true,
  },
  customEmoji: {
    group: "options",
    label: "Custom emoji (experimental)",
    type: "bool",
    default: false,
    managed: true,
  },
  emojiFolder: {
    group: "options",
    label: "Custom emoji folder (all users of the emoji can write it)",
    type: "string",
    default: "",
    managed: true,
  },
  giphyKey: {
    group: "options",
    label: "GIPHY API key for GIF search (optional, your own key)",
    type: "password",
    default: "",
  },
  giphyRating: {
    group: "options",
    label: "GIPHY content rating",
    type: "list",
    default: "g",
    values: { g: "G", pg: "PG", "pg-13": "PG-13", r: "R" },
  },
  notifications: { group: "notifications", label: "Show a notification for new messages", type: "bool", default: true },
  playSound: { group: "notifications", label: "Play a sound for new messages", type: "bool", default: true },
  notificationInfo: {
    group: "notifications",
    label: "In the notification",
    type: "list",
    default: "all",
    values: { all: "Show the name and the message", name: "Show the name only", none: "Show no name and no message" },
  },
  debugLog: {
    group: "options",
    label: "Debug log in the Error Console (no message text)",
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
      return Number.isFinite(n) && n >= 0 ? n : undefined;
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
    return value === undefined ? OPTIONS[name]?.default : value;
  }

  /** True when the organisation sets the option. */
  locked(name) {
    return Object.hasOwn(this.#managed, name);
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
    return changed;
  }

  /** fn(names) after each change. Returns the function that removes it. */
  onChange(fn) {
    this.#handlers.push(fn);
    return () => this.#handlers.splice(this.#handlers.indexOf(fn) >>> 0, 1);
  }
}
