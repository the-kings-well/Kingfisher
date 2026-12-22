/*
 * The emoji and the stickers that you used last, for the pickers (storage.local "recent"). setupRecent() reads
 * them one time when the page opens; then the lists are in memory.
 */
const KEY = "recent";
const EMOJI_MAX = 32;
const STICKERS_MAX = 30;

let lists = { emoji: [], stickers: [] };
let storage = null;

const strings = (value, max) => (Array.isArray(value) ? value.filter(v => typeof v === "string").slice(0, max) : []);

const clean = saved => ({
  emoji: strings(saved?.emoji, EMOJI_MAX),
  stickers: strings(saved?.stickers, STICKERS_MAX),
});

/** Read the lists, now and when they change (another page, or "Disconnect and delete data"). store: browser.storage. */
export async function setupRecent(store) {
  storage = store;
  store.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[KEY]) {
      lists = clean(changes[KEY].newValue);
    }
  });
  try {
    lists = clean((await store.local.get(KEY))[KEY]);
  } catch (e) {
    lists = clean(null);
  }
}

function add(name, value, max) {
  lists = { ...lists, [name]: [value, ...lists[name].filter(v => v !== value)].slice(0, max) };
  storage?.local.set({ [KEY]: lists }).catch(() => {});
}

export const recentEmoji = () => lists.emoji;
export const addRecentEmoji = emoji => add("emoji", emoji, EMOJI_MAX);
export const recentStickers = () => lists.stickers;
export const addRecentSticker = id => add("stickers", id, STICKERS_MAX);
