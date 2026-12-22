/*
 * Small helpers that more than one module uses.
 */

/** The text as a part of a regular expression. */
export const escapeRegExp = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Set a value as the newest one of the map. The oldest values go when there are more than max. */
export function bounded(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    map.delete(map.keys().next().value);
  }
}

/** A folder of a setting without slashes at the ends. */
export const trimSlashes = path => String(path || "").replace(/^\/+|\/+$/g, "");
