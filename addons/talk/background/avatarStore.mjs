/*
 * The avatars on disk (IndexedDB of the add-on): the list shows the pictures at once after a restart, without a
 * request for each room. A record is {key, at, blob}; blob null: the server has no raster picture. Records older
 * than maxAgeMs are removed at the start.
 */
const DB = "avatars";
const STORE = "avatars";

function request(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** The store, or null when IndexedDB is not available (the cache then works in memory only). */
export async function openAvatarStore(maxAgeMs) {
  let db;
  try {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE, { keyPath: "key" });
    db = await request(open);
  } catch {
    return null;
  }
  const tx = mode => db.transaction(STORE, mode).objectStore(STORE);
  const prune = async () => {
    const old = Date.now() - maxAgeMs;
    const records = await request(tx("readonly").getAll());
    const store = tx("readwrite");
    records.filter(r => !(r.at > old)).forEach(r => store.delete(r.key));
  };
  prune().catch(() => {});
  return {
    /** The record of a key, or undefined. */
    get: key => request(tx("readonly").get(key)),
    clear: () => request(tx("readwrite").clear()).catch(() => {}),
    put: (key, at, blob) => request(tx("readwrite").put({ key, at, blob })).catch(() => {}),
  };
}
