// IndexedDB wrapper. Everything the user owns lives here, so the library,
// playlists and downloads all work offline.
//
// Stores:
//   tracks    keyPath id   track metadata for anything in the library
//   playlists keyPath id   user playlists { id, name, desc, trackIds, created, updated }
//   saved     keyPath key  saved remote playlists/albums ('pl:<id>') and artists ('ar:<id>')
//   audio     keyPath id   downloaded audio { id, blob, size, saved }
//   art       keyPath id   downloaded artwork blobs { id, blob }
//   kv        out-of-line  settings, recents, queue state, lyrics cache
//
// The database name carries a version suffix for a change of meaning only.
// Do not rename it: that orphans every library and download on every device.

const DB_NAME = 'verse1';
const DB_VERSION = 1;
let dbp;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('playlists')) db.createObjectStore('playlists', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('saved')) db.createObjectStore('saved', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('art')) db.createObjectStore('art', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

// Every write is announced here (sync.js listens to send changes upstream).
export const changes = new EventTarget();
const announce = (store, op, key) => changes.dispatchEvent(new CustomEvent('change', { detail: { store, op, key } }));

export const db = {
  async get(name, key) { return wrap((await store(name)).get(key)); },
  async all(name) { return wrap((await store(name)).getAll()); },
  async keys(name) { return wrap((await store(name)).getAllKeys()); },
  async put(name, value, key) {
    const s = await store(name, 'readwrite');
    const r = await wrap(key === undefined ? s.put(value) : s.put(value, key));
    announce(name, 'put', key ?? value?.id ?? value?.key);
    return r;
  },
  async del(name, key) {
    const r = await wrap((await store(name, 'readwrite')).delete(key));
    announce(name, 'del', key);
    return r;
  },
  async kvGet(key, fallback) {
    const v = await db.get('kv', key);
    return v === undefined ? fallback : v;
  },
  kvSet(key, value) { return db.put('kv', value, key); },
};

// Ask the browser not to evict downloads under storage pressure.
export async function persistStorage() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
      await navigator.storage.persist();
    }
  } catch { /* not supported */ }
}
