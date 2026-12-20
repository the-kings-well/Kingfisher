/*
 * Emoji data for the picker and for :shortcodes: (data/emoji.json, built from github/gemoji, MIT).
 * Loaded once from inside the add-on. No network.
 */
const DATA_URL = new URL("../data/emoji.json", import.meta.url);
let dataPromise = null;

export function loadEmoji() {
  dataPromise ||= fetch(DATA_URL)
    .then(r => r.json())
    .then(d => {
      const list = d.emoji.map(([emoji, name, cat, aliases, tags]) => ({
        emoji,
        name,
        cat,
        aliases: aliases ? aliases.split(" ") : [],
        search: `${name} ${aliases} ${tags}`.toLowerCase(),
      }));
      const shortcodes = new Map();
      for (const e of list) {
        for (const a of e.aliases) {
          shortcodes.set(a.toLowerCase(), e.emoji);
        }
      }
      return { categories: d.categories, list, shortcodes };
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
