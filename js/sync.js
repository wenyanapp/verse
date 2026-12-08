// Library sync through the relay, so the library survives deleting the
// home-screen app (iOS deletes its storage with it) and is shared between
// the Safari tab, the home-screen app and other devices.
//
// The relay keeps one document per GitHub account. Each client pulls it,
// merges record by record (the newer `mt` wins; deletions leave dated
// tombstones), writes what changed locally, and pushes the merge back.
// Downloaded audio is not uploaded: the document only records which songs
// were downloaded, and a fresh install fetches them again.

import { api as backend } from './auth.js';
import { RELAY, onMirror } from './config.js';
import { db, changes } from './db.js';
import * as lib from './library.js';

const PREFS = ['recent', 'searches', 'feedSource', 'ytRegion', 'searchSource', 'crossfade'];
const TOMB_DAYS = 180;

let applying = false;   // writes made by a merge are not local edits
let running = null;
let again = false;
let timer = 0;

const mtTrack = (t) => t.mt || Math.max(t.added || 0, t.likedAt || 0, t.lastPlayed || 0, t.downloadedAt || 0);
const mtPlaylist = (p) => p.updated || p.created || 0;
const mtSaved = (s) => s.at || 0;

async function snapshot() {
  const [tracks, playlists, saved, tombs, prefsAt, ...prefVals] = await Promise.all([
    db.all('tracks'), db.all('playlists'), db.all('saved'),
    db.kvGet('syncTombs', {}), db.kvGet('prefsAt', 0), ...PREFS.map((k) => db.kvGet(k, undefined)),
  ]);
  const prefs = { at: prefsAt };
  PREFS.forEach((k, i) => { if (prefVals[i] !== undefined) prefs[k] = prefVals[i]; });
  // Settings from before sync existed carry no time: older than any edit,
  // but newer than an empty install.
  if (!prefs.at && Object.keys(prefs).length > 1) prefs.at = 1;
  return {
    v: 1,
    tracks: Object.fromEntries(tracks.map((t) => [t.id, t])),
    playlists: Object.fromEntries(playlists.map((p) => [p.id, p])),
    saved: Object.fromEntries(saved.map((s) => [s.key, s])),
    tombs,
    prefs,
  };
}

function mergeMap(a = {}, b = {}, mt, tombs, prefix) {
  const out = {};
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[id], y = b[id];
    const pick = !x ? y : !y ? x : mt(y) > mt(x) ? y : x;
    const dead = tombs[prefix + id];
    if (dead && dead >= mt(pick)) continue;
    out[id] = pick;
  }
  return out;
}

const hasPrefs = (p) => !!p && Object.keys(p).length > 1;
const pickPrefs = (local, remote) => {
  if (!hasPrefs(remote)) return local;
  if (!hasPrefs(local)) return remote;
  return (remote.at || 0) > (local.at || 0) ? remote : local;
};

export function merge(local, remote) {
  if (!remote) return local;
  const cutoff = Date.now() - TOMB_DAYS * 864e5;
  const tombs = {};
  for (const src of [local.tombs, remote.tombs || {}]) {
    for (const [k, ts] of Object.entries(src)) if (ts > cutoff && !(tombs[k] >= ts)) tombs[k] = ts;
  }
  return {
    v: 1,
    tracks: mergeMap(local.tracks, remote.tracks, mtTrack, {}, ''),
    playlists: mergeMap(local.playlists, remote.playlists, mtPlaylist, tombs, 'pl:'),
    saved: mergeMap(local.saved, remote.saved, mtSaved, tombs, 'sv:'),
    tombs,
    prefs: pickPrefs(local.prefs, remote.prefs),
  };
}

// A cheap fingerprint: two documents with the same records at the same times
// need no write.
function signature(d) {
  if (!d) return '';
  const part = (m, mt) => Object.keys(m || {}).sort().map((k) => `${k}@${mt(m[k])}`).join(',');
  return [part(d.tracks, mtTrack), part(d.playlists, mtPlaylist), part(d.saved, mtSaved),
    Object.keys(d.tombs || {}).sort().map((k) => `${k}@${d.tombs[k]}`).join(','), d.prefs?.at || 0].join('|');
}

async function apply(merged, local) {
  let n = 0;
  applying = true;
  try {
    for (const [store, mt] of [['tracks', mtTrack], ['playlists', mtPlaylist], ['saved', mtSaved]]) {
      const want = merged[store], have = local[store];
      for (const [id, rec] of Object.entries(want)) {
        if (!have[id] || mt(rec) > mt(have[id])) { await db.put(store, rec); n++; }
      }
      for (const id of Object.keys(have)) if (!want[id]) { await db.del(store, id); n++; }
    }
    if (merged.prefs !== local.prefs) {
      for (const k of PREFS) if (merged.prefs[k] !== undefined) await db.kvSet(k, merged.prefs[k]);
      await db.kvSet('prefsAt', merged.prefs.at);
      n++;
    }
    await db.kvSet('syncTombs', merged.tombs);
  } finally {
    applying = false;
  }
  return n;
}

async function run() {
  const remote = await backend('/sync', { base: RELAY });
  const local = await snapshot();
  const merged = merge(local, remote.data);
  if (await apply(merged, local)) await lib.reloadFromStore();
  if (signature(merged) !== signature(remote.data)) {
    await backend('/sync', { method: 'POST', base: RELAY, body: { data: merged } });
  }
  if (await db.kvGet('restorePending', false)) restoreDownloads(merged);
}

export function syncNow() {
  if (running) { again = true; return running; }
  running = run()
    .catch((e) => console.warn('sync failed', e))
    .finally(() => { running = null; if (again) { again = false; schedule(); } });
  return running;
}

function schedule(ms = 2500) {
  clearTimeout(timer);
  timer = setTimeout(syncNow, ms);
}

// A fresh install (the home-screen app was deleted and added again) gets the
// songs it had downloaded back, one at a time.
// Songs that fail (relay or Tailscale off) are tried again on the next sync.
let restoring = false;
async function restoreDownloads(merged) {
  if (restoring) return;
  const todo = Object.values(merged.tracks).filter((t) => t.downloadedAt > 0 && !lib.isDownloaded(t.id))
    .sort((a, b) => b.downloadedAt - a.downloadedAt);
  if (!todo.length) return db.kvSet('restorePending', false);
  restoring = true;
  try {
    if (!(await db.kvGet('restoreAnnounced', false))) {
      await db.kvSet('restoreAnnounced', true);
      lib.bus.dispatchEvent(new CustomEvent('restore-downloads', { detail: { n: todo.length } }));
    }
    for (const t of todo) await lib.download(t);
    if (todo.every((t) => lib.isDownloaded(t.id))) await db.kvSet('restorePending', false);
  } finally {
    restoring = false;
  }
}

export async function startSync() {
  // Only the relay's own origin can reach the relay (see config.js).
  if (!onMirror) return;
  // The first run on this install decides whether it is a fresh one, whose
  // downloads should come back after the first successful sync.
  if (!(await db.kvGet('syncSeen', false))) {
    const [t, p, s] = await Promise.all([db.keys('tracks'), db.keys('playlists'), db.keys('saved')]);
    await db.kvSet('restorePending', !t.length && !p.length && !s.length);
    await db.kvSet('syncSeen', true);
  }
  changes.addEventListener('change', (e) => {
    if (applying) return;
    const { store, op, key } = e.detail;
    if (store === 'kv') {
      if (!PREFS.includes(key)) return;
      db.kvSet('prefsAt', Date.now());
    } else if (store === 'playlists' || store === 'saved') {
      if (op === 'del') recordTomb(`${store === 'playlists' ? 'pl:' : 'sv:'}${key}`);
    } else if (store !== 'tracks') return;
    schedule();
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') schedule(300); });
  addEventListener('online', () => schedule(300));
  return syncNow();
}

async function recordTomb(k) {
  const tombs = await db.kvGet('syncTombs', {});
  tombs[k] = Date.now();
  await db.kvSet('syncTombs', tombs);
}
