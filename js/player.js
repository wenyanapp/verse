// Playback engine: one <audio> element, a play queue, shuffle/repeat,
// autoplay of similar music when the queue runs out, lock-screen controls
// through the Media Session API, and queue persistence across launches.

import { api } from './api.js';
import { db } from './db.js';
import { audioBlob, isDownloaded, localArt, recordPlay } from './library.js';

const audio = document.getElementById('audio');
export const player = new EventTarget();
const emit = (type, detail) => player.dispatchEvent(new CustomEvent(type, { detail }));

const st = {
  list: [],        // play order
  original: null,  // pre-shuffle order, kept while shuffle is on
  index: -1,
  shuffle: false,
  repeat: 'off',   // off | all | one
  autoplay: true,
  loading: false,
  recorded: null,
  blobUrl: null,
};

export const getState = () => ({
  track: st.list[st.index] || null,
  index: st.index,
  list: st.list,
  upNext: st.list.slice(st.index + 1),
  history: st.list.slice(0, Math.max(0, st.index)),
  shuffle: st.shuffle,
  repeat: st.repeat,
  autoplay: st.autoplay,
  playing: !audio.paused,
  loading: st.loading,
  time: audio.currentTime || 0,
  duration: audio.duration && isFinite(audio.duration) ? audio.duration : (st.list[st.index]?.duration || 0),
});

export const current = () => st.list[st.index] || null;

// iOS ignores programmatic volume; the UI hides the slider when this is false.
export const canSetVolume = (() => {
  const a = new Audio();
  a.volume = 0.5;
  return a.volume === 0.5 && !/iPhone|iPad|iPod/.test(navigator.userAgent);
})();

// ---- Loading a track ------------------------------------------------------------

async function load(autoPlay = true, startAt = 0) {
  const t = current();
  if (!t) return;
  st.loading = true;
  st.recorded = null;
  emit('track', t);
  emit('state');

  if (st.blobUrl) { URL.revokeObjectURL(st.blobUrl); st.blobUrl = null; }
  let src = null;
  if (isDownloaded(t.id)) {
    const blob = await audioBlob(t.id);
    if (blob) src = st.blobUrl = URL.createObjectURL(blob);
  }
  if (!src) {
    if (!navigator.onLine) {
      emit('error', { reason: 'offline', track: t });
      st.loading = false;
      emit('state');
      return skipUnavailable();
    }
    src = api.streamUrl(t.id);
  }
  audio.src = src;
  if (startAt) {
    const seek = () => { audio.currentTime = startAt; audio.removeEventListener('loadedmetadata', seek); };
    audio.addEventListener('loadedmetadata', seek);
  }
  updateMediaSession(t);
  persist();
  if (autoPlay) {
    try { await audio.play(); } catch (e) {
      if (e.name !== 'AbortError') { st.loading = false; emit('state'); }
    }
  } else {
    st.loading = false;
    emit('state');
  }
}

// Offline and not downloaded: move to the next track that is.
let skipGuard = 0;
function skipUnavailable() {
  if (++skipGuard > st.list.length) { skipGuard = 0; return; }
  for (let i = st.index + 1; i < st.list.length; i++) {
    if (isDownloaded(st.list[i].id)) { st.index = i; skipGuard = 0; return load(true); }
  }
  skipGuard = 0;
}

// ---- Public controls ----------------------------------------------------------------

export function playList(tracks, startIndex = 0, { shuffle = false } = {}) {
  if (!tracks.length) return;
  const list = tracks.slice();
  st.original = null;
  if (shuffle) {
    st.shuffle = true;
    st.original = list.slice();
    shuffleInPlace(list);
    st.list = list;
    st.index = 0;
  } else {
    st.shuffle = false;
    st.list = list;
    st.index = Math.max(0, Math.min(startIndex, list.length - 1));
  }
  emit('queue');
  return load(true);
}

export function toggle() {
  if (!current()) return;
  if (audio.paused) {
    if (!audio.src) return load(true);
    audio.play().catch(() => {});
  } else audio.pause();
}

export const play = () => audio.paused && toggle();
export const pause = () => !audio.paused && audio.pause();

export async function next(auto = false) {
  if (!st.list.length) return;
  if (auto && st.repeat === 'one') { audio.currentTime = 0; return audio.play(); }
  if (st.index < st.list.length - 1) { st.index++; return load(true); }
  if (st.repeat === 'all') { st.index = 0; return load(true); }
  if (st.autoplay && navigator.onLine && (await extendWithSimilar())) { st.index++; return load(true); }
  if (auto) { audio.pause(); audio.currentTime = 0; emit('state'); }
}

export function prev() {
  if (audio.currentTime > 3 || st.index <= 0) { audio.currentTime = 0; return; }
  st.index--;
  load(true);
}

export function seek(t) {
  if (!isFinite(t)) return;
  audio.currentTime = Math.max(0, Math.min(t, getState().duration || t));
  emit('time');
}

export function setVolume(v) { audio.volume = Math.max(0, Math.min(1, v)); }
export const getVolume = () => audio.volume;

export function jumpTo(i) {
  if (i < 0 || i >= st.list.length) return;
  st.index = i;
  emit('queue');
  load(true);
}

export function playNext(tracks) {
  if (!current()) return playList(tracks);
  st.list.splice(st.index + 1, 0, ...tracks);
  st.original?.splice(st.original.indexOf(current()) + 1, 0, ...tracks);
  emit('queue'); persist();
}

export function playLater(tracks) {
  if (!current()) return playList(tracks);
  st.list.push(...tracks);
  st.original?.push(...tracks);
  emit('queue'); persist();
}

export function removeAt(i) {
  if (i <= st.index || i >= st.list.length) return;
  const [t] = st.list.splice(i, 1);
  if (st.original) st.original.splice(st.original.indexOf(t), 1);
  emit('queue'); persist();
}

export function move(from, to) {
  const [t] = st.list.splice(from, 1);
  st.list.splice(to, 0, t);
  emit('queue'); persist();
}

export function clearUpNext() {
  st.list.splice(st.index + 1);
  emit('queue'); persist();
}

export function setShuffle(on) {
  if (on === st.shuffle) return;
  const cur = current();
  if (on) {
    st.original = st.list.slice();
    const rest = st.list.slice(st.index + 1);
    shuffleInPlace(rest);
    st.list = [...st.list.slice(0, st.index + 1), ...rest];
  } else if (st.original) {
    st.list = st.original;
    st.index = Math.max(0, st.list.indexOf(cur));
    st.original = null;
  }
  st.shuffle = on;
  emit('queue'); emit('state'); persist();
}

export function cycleRepeat() {
  st.repeat = st.repeat === 'off' ? 'all' : st.repeat === 'all' ? 'one' : 'off';
  emit('state'); persist();
}

export function setAutoplay(on) { st.autoplay = on; emit('state'); persist(); }

export function airplay() {
  if (audio.webkitShowPlaybackTargetPicker) audio.webkitShowPlaybackTargetPicker();
}
export const hasAirplay = () => !!window.WebKitPlaybackTargetAvailabilityEvent;

// ---- Autoplay: keep the music going with similar tracks ---------------------------------

async function extendWithSimilar() {
  const cur = current();
  if (!cur) return false;
  const seen = new Set(st.list.map((t) => t.id));
  let pool = [];
  try {
    pool = cur.genre ? await api.trending({ genre: cur.genre, time: 'month' }) : [];
    if (pool.filter((t) => !seen.has(t.id)).length < 5) pool = pool.concat(await api.lucky());
  } catch { return false; }
  const fresh = shuffleInPlace(pool.filter((t) => !seen.has(t.id))).slice(0, 10);
  if (!fresh.length) return false;
  st.list.push(...fresh);
  st.original?.push(...fresh);
  emit('queue');
  return true;
}

function shuffleInPlace(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---- Media Session (lock screen, Control Center, headphones) ---------------------------

async function updateMediaSession(t) {
  if (!('mediaSession' in navigator)) return;
  const local = isDownloaded(t.id) ? await localArt(t.id) : null;
  const artwork = local
    ? [{ src: local, sizes: '480x480', type: 'image/jpeg' }]
    : t.art ? [
      { src: t.art.s, sizes: '150x150', type: 'image/jpeg' },
      { src: t.art.m, sizes: '480x480', type: 'image/jpeg' },
      { src: t.art.l, sizes: '1000x1000', type: 'image/jpeg' },
    ] : [{ src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' }];
  navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.genre || 'Verse', artwork });
}

function positionState() {
  if (!navigator.mediaSession?.setPositionState) return;
  const d = audio.duration;
  if (!d || !isFinite(d)) return;
  try {
    navigator.mediaSession.setPositionState({ duration: d, playbackRate: audio.playbackRate || 1, position: Math.min(audio.currentTime, d) });
  } catch { /* ignore out-of-range */ }
}

if ('mediaSession' in navigator) {
  const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch { /* unsupported */ } };
  set('play', () => play());
  set('pause', () => pause());
  set('previoustrack', () => prev());
  set('nexttrack', () => next());
  set('seekto', (e) => { seek(e.seekTime); positionState(); });
  set('stop', () => pause());
}

// ---- Audio element events ---------------------------------------------------------------

let lastPos = 0;
audio.addEventListener('playing', () => {
  st.loading = false;
  emit('state');
  positionState();
  const t = current();
  if (t && st.recorded !== t.id) { st.recorded = t.id; recordPlay(t); }
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
});
audio.addEventListener('pause', () => {
  emit('state'); persist(true);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
});
audio.addEventListener('waiting', () => { st.loading = true; emit('state'); });
audio.addEventListener('canplay', () => { if (st.loading && audio.paused) { st.loading = false; emit('state'); } });
audio.addEventListener('timeupdate', () => {
  emit('time');
  const now = Date.now();
  if (now - lastPos > 5000) { lastPos = now; positionState(); persist(true); }
});
audio.addEventListener('durationchange', () => { emit('time'); positionState(); });
audio.addEventListener('ended', () => next(true));
audio.addEventListener('error', () => {
  if (!audio.src || !current()) return;
  st.loading = false;
  emit('error', { reason: 'load', track: current() });
  emit('state');
  setTimeout(() => next(true), 600);
});

// ---- Persistence ------------------------------------------------------------------------

let persistTimer = null;
function persist(soon = false) {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    db.kvSet('queue', {
      list: st.list.slice(0, 500), index: st.index, time: audio.currentTime || 0,
      shuffle: st.shuffle, original: st.original?.slice(0, 500) || null,
      repeat: st.repeat, autoplay: st.autoplay,
    });
  }, soon ? 0 : 400);
}

export async function restore() {
  const q = await db.kvGet('queue', null);
  if (!q || !q.list?.length) return;
  Object.assign(st, {
    list: q.list, index: Math.min(q.index, q.list.length - 1), shuffle: q.shuffle,
    original: q.original, repeat: q.repeat || 'off', autoplay: q.autoplay !== false,
  });
  emit('queue');
  await load(false, q.time || 0);
}
