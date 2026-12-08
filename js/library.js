// The user's own library: favourites, playlists, saved collections, followed
// artists, downloads and listening history. Changes are broadcast on `bus`
// so open views can refresh themselves.

import { db, persistStorage } from './db.js';
import { api } from './api.js';
import * as bili from './bili.js';
import * as yt from './yt.js';

export const bus = new EventTarget();
const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));

// In-memory mirrors for synchronous checks while rendering.
const liked = new Set();
const downloaded = new Set();
const savedKeys = new Set();
const downloading = new Map(); // id -> progress 0..1

export async function initLibrary() {
  const [tracks, audioKeys, saved] = await Promise.all([db.all('tracks'), db.keys('audio'), db.keys('saved')]);
  liked.clear(); savedKeys.clear(); downloaded.clear();
  for (const t of tracks) if (t.liked) liked.add(t.id);
  for (const k of audioKeys) downloaded.add(k);
  for (const k of saved) savedKeys.add(k);
}

const strip = (t) => ({
  id: t.id, title: t.title, artist: t.artist, artistId: t.artistId || '', art: t.art,
  duration: t.duration, genre: t.genre || '', mood: t.mood || '', released: t.released || '',
  ...(t.src ? { src: t.src, bvid: t.bvid, cid: t.cid, videoId: t.videoId, albumId: t.albumId || '', uploader: t.uploader || '', album: t.album || '' } : {}),
});

async function upsertTrack(t, patch = {}) {
  const prev = (await db.get('tracks', t.id)) || { ...strip(t), added: Date.now() };
  const next = { ...prev, ...strip(t), ...patch, mt: Date.now() };
  await db.put('tracks', next);
  return next;
}

// After a sync wrote into the stores: refresh the in-memory sets and every view.
export async function reloadFromStore() {
  await initLibrary();
  for (const what of ['liked', 'playlists', 'saved', 'recent', 'downloads']) emit('change', { what });
}

// ---- Favourites --------------------------------------------------------------

export const isLiked = (id) => liked.has(id);

export async function toggleLike(t) {
  const on = !liked.has(t.id);
  on ? liked.add(t.id) : liked.delete(t.id);
  await upsertTrack(t, { liked: on, likedAt: on ? Date.now() : 0 });
  emit('change', { what: 'liked', id: t.id });
  return on;
}

export async function likedTracks() {
  const all = await db.all('tracks');
  return all.filter((t) => t.liked).sort((a, b) => b.likedAt - a.likedAt);
}

// ---- Songs view: everything liked, downloaded or in a playlist ---------------

export async function librarySongs() {
  const [all, pls] = await Promise.all([db.all('tracks'), db.all('playlists')]);
  const inPl = new Set(pls.flatMap((p) => p.trackIds));
  return all
    .filter((t) => t.liked || downloaded.has(t.id) || inPl.has(t.id))
    .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
}

export async function tracksByIds(ids) {
  const out = await Promise.all(ids.map((id) => db.get('tracks', id)));
  return out.filter(Boolean);
}

// ---- Playlists ---------------------------------------------------------------

const uid = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export async function playlistsAll() {
  return (await db.all('playlists')).sort((a, b) => b.updated - a.updated);
}

export async function createPlaylist(name, desc = '', initial = []) {
  const p = { id: uid(), name: name.trim() || 'New Playlist', desc, trackIds: [], created: Date.now(), updated: Date.now() };
  for (const t of initial) { await upsertTrack(t); p.trackIds.push(t.id); }
  await db.put('playlists', p);
  emit('change', { what: 'playlists' });
  return p;
}

export async function updatePlaylist(id, patch) {
  const p = await db.get('playlists', id);
  if (!p) return null;
  Object.assign(p, patch, { updated: Date.now() });
  await db.put('playlists', p);
  emit('change', { what: 'playlists', id });
  return p;
}

export async function addToPlaylist(id, tracks) {
  const p = await db.get('playlists', id);
  if (!p) return null;
  for (const t of tracks) { await upsertTrack(t); p.trackIds.push(t.id); }
  return updatePlaylist(id, { trackIds: p.trackIds });
}

export async function deletePlaylist(id) {
  await db.del('playlists', id);
  emit('change', { what: 'playlists', id });
}

// ---- Saved albums / playlists / artists ---------------------------------------

export const isSaved = (key) => savedKeys.has(key);

export async function toggleSaved(key, item) {
  const on = !savedKeys.has(key);
  if (on) { savedKeys.add(key); await db.put('saved', { key, item, at: Date.now() }); }
  else { savedKeys.delete(key); await db.del('saved', key); }
  emit('change', { what: 'saved', key });
  return on;
}

export async function savedOf(prefix) {
  return (await db.all('saved')).filter((s) => s.key.startsWith(prefix)).sort((a, b) => b.at - a.at).map((s) => s.item);
}

// ---- History -------------------------------------------------------------------

export async function recordPlay(t) {
  await upsertTrack(t, { lastPlayed: Date.now() });
  const recent = await db.kvGet('recent', []);
  const next = [t.id, ...recent.filter((id) => id !== t.id)].slice(0, 60);
  await db.kvSet('recent', next);
  emit('change', { what: 'recent' });
}

export async function recentTracks(n = 30) {
  return tracksByIds((await db.kvGet('recent', [])).slice(0, n));
}

// ---- Downloads -------------------------------------------------------------------

export const isDownloaded = (id) => downloaded.has(id);
export const downloadProgress = (id) => downloading.get(id);

export async function download(t) {
  if (downloaded.has(t.id) || downloading.has(t.id)) return;
  persistStorage();
  downloading.set(t.id, 0);
  emit('download', { id: t.id, p: 0 });
  try {
    const url = bili.isBili(t) ? await bili.downloadUrl(t) : yt.isYt(t) ? await yt.streamUrl(t) : api.streamUrl(t.id);
    const res = await fetch(url, { referrerPolicy: 'no-referrer' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const total = +res.headers.get('content-length') || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0, lastEmit = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      if (total && Date.now() - lastEmit > 150) {
        lastEmit = Date.now();
        downloading.set(t.id, got / total);
        emit('download', { id: t.id, p: got / total });
      }
    }
    // Bilibili serves its audio-only DASH file as video/mp4; label it as audio.
    const type = bili.isBili(t) || yt.isYt(t) ? 'audio/mp4' : (res.headers.get('content-type') || 'audio/mpeg');
    const blob = new Blob(chunks, { type });
    await db.put('audio', { id: t.id, blob, size: blob.size, saved: Date.now() });
    if (t.art?.m) {
      const ar = await fetch(t.art.m).catch(() => null);
      if (ar?.ok) await db.put('art', { id: t.id, blob: await ar.blob() });
    }
    await upsertTrack(t, { downloadedAt: Date.now() });
    downloaded.add(t.id);
  } catch (e) {
    console.warn('download failed', t.id, e);
    emit('download-error', { id: t.id });
  } finally {
    downloading.delete(t.id);
    emit('download', { id: t.id, p: 1 });
    emit('change', { what: 'downloads', id: t.id });
  }
}

export async function removeDownload(id) {
  await db.del('audio', id);
  await db.del('art', id);
  downloaded.delete(id);
  const t = await db.get('tracks', id);
  if (t) await db.put('tracks', { ...t, downloadedAt: 0, mt: Date.now() });
  emit('change', { what: 'downloads', id });
}

export async function downloadedTracks() {
  const ids = [...downloaded];
  const list = await tracksByIds(ids);
  return list.sort((a, b) => (b.downloadedAt || 0) - (a.downloadedAt || 0));
}

export async function audioBlob(id) {
  const rec = downloaded.has(id) ? await db.get('audio', id) : null;
  if (!rec?.blob) return null;
  const fixed = await fixFragmentedDuration(rec.blob);
  if (fixed !== rec.blob) await db.put('audio', { ...rec, blob: fixed });
  return fixed;
}

// YouTube's m4a files are fragmented yet keep the full length in the track's
// mdhd box. Apple's decoder adds that to the fragments' length, so the song
// reports twice its length and plays that much silence after the music. The
// relay zeroes the field in what it serves; songs saved before that are
// repaired here, once, on first play.
async function fixFragmentedDuration(blob) {
  const head = new Uint8Array(await blob.slice(0, 16384).arrayBuffer());
  const dv = new DataView(head.buffer);
  const tag = (o) => String.fromCharCode(head[o + 4], head[o + 5], head[o + 6], head[o + 7]);
  const boxes = function* (off, end) {
    while (off + 8 <= end) {
      const size = dv.getUint32(off);
      if (size < 8 || off + size > end) return;
      yield [tag(off), off + 8, off + size];
      off += size;
    }
  };
  for (const [k, b, e] of boxes(0, head.length)) {
    if (k !== 'moov') continue;
    const kids = [...boxes(b, e)];
    if (!kids.some(([k2]) => k2 === 'mvex')) return blob;
    for (const [k2, b2, e2] of kids) {
      if (k2 !== 'trak') continue;
      for (const [k3, b3, e3] of boxes(b2, e2)) {
        if (k3 !== 'mdia') continue;
        for (const [k4, b4, e4] of boxes(b3, e3)) {
          if (k4 !== 'mdhd') continue;
          const [off, n] = head[b4] === 1 ? [b4 + 24, 8] : [b4 + 16, 4];
          if (off + n > e4 || head.subarray(off, off + n).every((x) => !x)) return blob;
          head.fill(0, off, off + n);
          return new Blob([head, blob.slice(head.length)], { type: blob.type });
        }
      }
    }
  }
  return blob;
}

const artUrls = new Map();
export async function localArt(id) {
  if (artUrls.has(id)) return artUrls.get(id);
  const rec = downloaded.has(id) ? await db.get('art', id) : null;
  const url = rec ? URL.createObjectURL(rec.blob) : null;
  artUrls.set(id, url);
  return url;
}

export async function storageUsed() {
  const all = await db.all('audio');
  return all.reduce((s, a) => s + (a.size || 0), 0);
}
