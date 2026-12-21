/*
 * Emoji data for the picker and for :shortcodes: (vendor/gemoji/emoji.json: github/gemoji, MIT, unchanged).
 * Loaded once from inside the add-on. No network.
 */
const DATA_URL = new URL("../vendor/gemoji/emoji.json", import.meta.url);
// The categories of the picker, in its order. Emoji of other categories are left out.
const CATEGORIES = [
  "Smileys & Emotion",
  "People & Body",
  "Animals & Nature",
  "Food & Drink",
  "Travel & Places",
  "Activities",
  "Objects",
  "Symbols",
  "Flags",
];
let dataPromise = null;

export function loadEmoji() {
  dataPromise ||= fetch(DATA_URL)
    .then(r => r.json())
    .then(entries => {
      const list = entries
        .filter(e => CATEGORIES.includes(e.category))
        .map(({ emoji, description: name = "", category, aliases = [], tags = [] }) => ({
          emoji,
          name,
          cat: CATEGORIES.indexOf(category),
          aliases,
          search: `${name} ${aliases.join(" ")} ${tags.join(" ")}`.toLowerCase(),
        }));
      const shortcodes = new Map();
      for (const e of list) {
        for (const a of e.aliases) {
          shortcodes.set(a.toLowerCase(), e.emoji);
        }
      }
      return { categories: CATEGORIES, list, shortcodes };
    })
    .catch(e => {
      dataPromise = null;
      throw e;
    });
  return dataPromise;
}

/** Up to `max` emoji whose name, alias or tag contains every word of the query. Alias prefix hits first. */
export function searchEmoji(data, query, max = 200) {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) {
    return [];
  }
  const hits = data.list.filter(e => words.every(w => e.search.includes(w)));
  const first = words[0];
  const rank = e => (e.aliases.some(a => a.startsWith(first)) ? 0 : e.name.startsWith(first) ? 1 : 2);
  return hits.sort((a, b) => rank(a) - rank(b)).slice(0, max);
}
