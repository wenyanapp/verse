// Playback engine: two <audio> elements (the one playing and the next song,
// for crossfades), a play queue, shuffle/repeat, autoplay of similar music
// when the queue runs out, lock-screen controls through the Media Session
// API, and queue persistence across launches.

import { api } from './api.js';
import * as bili from './bili.js';
import * as yt from './yt.js';
import { db } from './db.js';
import { audioBlob, isDownloaded, localArt, recordPlay } from './library.js';

// `audio` is always the element of the current song; `els` holds both.
const els = [document.getElementById('audio')];
els.push(Object.assign(els[0].cloneNode(), { id: 'audio2' }));
els[0].after(els[1]);
let audio = els[0];
const other = () => (audio === els[0] ? els[1] : els[0]);
// Element events only count for the current song's element.
const on = (type, fn) => els.forEach((el) => el.addEventListener(type, (e) => { if (e.target === audio) fn(e); }));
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
  crossfade: 6,    // seconds; 0 = off
  volume: 1,
  prep: null,      // the next song, loaded in the other element: { track, el, blobUrl, ready }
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
  st.triedMp4 = false;
  emit('track', t);
  emit('state');

  endFade();
  if (st.prep?.ready && st.prep.track === t && autoPlay && !startAt) {
    // The next song is already loaded in the other element: switch to it.
    const { el, blobUrl } = st.prep;
    st.prep = null;
    stopElement(audio);
    if (st.blobUrl) URL.revokeObjectURL(st.blobUrl);
    st.blobUrl = blobUrl;
    audio = el;
    setGain(audio, 1);
    audio.currentTime = 0;
    updateMediaSession(t);
    persist();
    try { await audio.play(); } catch (e) { if (e.name !== 'AbortError') { st.loading = false; emit('state'); } }
    return;
  }
  clearPrep();
  ensureGraph(); // before the source lookup: it decides how Bilibili is fetched
  setGain(audio, 1);
  if (st.blobUrl) { URL.revokeObjectURL(st.blobUrl); st.blobUrl = null; }
  let src = null;
  if (isDownloaded(t.id)) {
    const blob = await audioBlob(t.id);
    if (blob) src = st.blobUrl = URL.createObjectURL(blob);
  }
  st.resumeAt = 0;
  // A relay track (Bilibili, YouTube) restored at launch resolves its stream
  // on Play, so a launch with Tailscale off does not greet the user with an error.
  if (!src && !autoPlay && (bili.isBili(t) || yt.isYt(t))) {
    audio.removeAttribute('src');
    st.resumeAt = startAt;
    st.loading = false;
    updateMediaSession(t);
    emit('state');
    return;
  }
  if (!src) {
    if (!navigator.onLine) {
      emit('error', { reason: 'offline', track: t });
      st.loading = false;
      emit('state');
      return skipUnavailable();
    }
    try {
      src = await streamSrc(t);
    } catch (e) {
      console.warn('stream lookup failed', e);
      emit('error', { reason: e.code === 'relay_unreachable' ? 'relay' : 'load', track: t });
      st.loading = false; emit('state');
      return;
    }
    if (current() !== t) return; // skipped while resolving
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

// With the Web Audio graph on, every source must be same-origin or CORS-open,
// or the element plays silence. Bilibili's CDN refuses CORS requests, so its
// audio then comes through the relay (as downloads do).
async function streamSrc(t) {
  if (bili.isBili(t)) return ctx ? bili.downloadUrl(t) : bili.streamUrl(t);
  if (yt.isYt(t)) return yt.streamUrl(t);
  return api.streamUrl(t.id);
}

// ---- Crossfade ------------------------------------------------------------------------
// iOS ignores <audio>.volume, so fades run through Web Audio: each element
// feeds its own gain node. iOS interrupts the AudioContext when the app goes
// to the background; resuming it at once keeps it running (tested in the
// native shell), so keepAlive() does that whenever music is playing.

let ctx = null, master = null;
const gains = new Map();
let fade = null; // the outgoing song: { el, blobUrl, timer }

function ensureGraph() {
  if (ctx || !st.crossfade) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  try {
    ctx = new AC();
    master = ctx.createGain();
    master.connect(ctx.destination);
    for (const el of els) {
      el.crossOrigin = 'anonymous';
      el.volume = 1;
      const g = ctx.createGain();
      ctx.createMediaElementSource(el).connect(g).connect(master);
      gains.set(el, g);
    }
    master.gain.value = st.volume;
    ctx.onstatechange = keepAlive;
  } catch (e) {
    console.warn('no Web Audio', e);
    ctx = null;
  }
}

function keepAlive() {
  if (ctx && ctx.state !== 'running' && (!audio.paused || fade)) ctx.resume().catch(() => {});
}
// A tap anywhere also counts as the gesture some browsers want before audio starts.
addEventListener('pointerdown', () => ctx && ctx.state !== 'running' && ctx.resume().catch(() => {}), { capture: true });

function setGain(el, v) {
  const g = gains.get(el);
  if (!g) return;
  g.gain.cancelScheduledValues(ctx.currentTime);
  g.gain.setValueAtTime(v, ctx.currentTime);
}

function stopElement(el) {
  el.pause();
  el.removeAttribute('src');
  el.load();
}

// The song after the current one, as next(true) would pick it.
function upcoming() {
  if (st.repeat === 'one') return null;
  if (st.index < st.list.length - 1) return st.list[st.index + 1];
  if (st.repeat === 'all') return st.list[0];
  return null;
}

// Songs of one album played in order run into each other: no fade between them.
const sameAlbum = (a, b) => !!(a && b && ((a.albumId && a.albumId === b.albumId) || (a.bvid && a.bvid === b.bvid)));

function clearPrep() {
  const p = st.prep;
  st.prep = null;
  if (!p) return;
  if (p.el && p.el !== audio && p.el !== fade?.el) stopElement(p.el);
  if (p.blobUrl) URL.revokeObjectURL(p.blobUrl);
}

let extending = false;
async function prepareNext() {
  if (st.prep || !ctx || !navigator.onLine && !isDownloaded(upcoming()?.id)) return;
  let t = upcoming();
  if (!t && st.autoplay && st.repeat === 'off' && navigator.onLine && !extending) {
    extending = true;
    try { if (await extendWithSimilar()) t = upcoming(); } finally { extending = false; }
  }
  if (!t || st.prep) return;
  const p = st.prep = { track: t, el: null, blobUrl: null, ready: false };
  try {
    let src = null;
    if (isDownloaded(t.id)) {
      const blob = await audioBlob(t.id);
      if (blob) src = p.blobUrl = URL.createObjectURL(blob);
    }
    if (!src) src = await streamSrc(t);
    if (st.prep !== p) { if (p.blobUrl) URL.revokeObjectURL(p.blobUrl); return; }
    const el = other();
    if (el === fade?.el) endFade();
    setGain(el, 0);
    el.src = src;
    el.load();
    p.el = el;
    p.ready = true;
  } catch (e) {
    console.warn('could not prepare the next song', e);
    if (st.prep === p) st.prep = null;
  }
}

const curve = (fn) => Float32Array.from({ length: 64 }, (_, i) => fn((i / 63) * Math.PI / 2));
const FADE_OUT = curve(Math.cos), FADE_IN = curve(Math.sin);

function startFade(len) {
  const p = st.prep;
  const old = audio;
  st.prep = null;
  if (st.index < st.list.length - 1) st.index++;
  else st.index = 0; // repeat all
  st.recorded = null;
  st.triedMp4 = false;
  fade = { el: old, blobUrl: st.blobUrl, timer: setTimeout(endFade, len * 1000 + 400) };
  old.addEventListener('ended', endFade, { once: true });
  st.blobUrl = p.blobUrl;
  audio = p.el;
  const now = ctx.currentTime;
  const go = gains.get(old).gain, gi = gains.get(audio).gain;
  go.cancelScheduledValues(now); go.setValueCurveAtTime(FADE_OUT, now, len);
  gi.cancelScheduledValues(now); gi.setValueCurveAtTime(FADE_IN, now, len);
  audio.currentTime = 0;
  audio.play().catch((e) => { console.warn('crossfade start failed', e); endFade(); next(true); });
  emit('track', p.track);
  emit('queue');
  emit('state');
  updateMediaSession(p.track);
  persist();
}

// Finish (or cut short) a crossfade: silence and unload the outgoing song.
function endFade() {
  if (!fade) return;
  const { el, blobUrl, timer } = fade;
  fade = null;
  clearTimeout(timer);
  el.removeEventListener('ended', endFade);
  stopElement(el);
  setGain(el, 1);
  if (blobUrl) URL.revokeObjectURL(blobUrl);
  if (ctx) setGain(audio, 1);
}

function crossfadeTick() {
  if (!ctx || !st.crossfade || fade || audio.paused) return;
  const t = current(), d = audio.duration;
  if (!t || !d || !isFinite(d)) return;
  const left = d - audio.currentTime;
  if (left <= st.crossfade + 30) prepareNext();
  const p = st.prep;
  if (!p?.ready || sameAlbum(t, p.track)) return; // same album: the prepared element still makes it gapless
  const len = Math.min(st.crossfade, d / 4, (p.track.duration || 60) / 4);
  if (left <= len && left > 0.3 && p.el.readyState >= 2) startFade(left);
}

export const getCrossfade = () => st.crossfade;
export async function setCrossfade(sec) {
  st.crossfade = sec;
  await db.kvSet('crossfade', sec);
  if (!sec) { endFade(); clearPrep(); return; }
  if (ctx) return;
  // Route the elements through Web Audio. The current song must be fetched
  // again in CORS mode for that, so reload it where it is.
  const t = current(), at = audio.currentTime, wasPlaying = !audio.paused;
  ensureGraph();
  if (t && audio.getAttribute('src')) {
    stopElement(audio);
    await load(wasPlaying, at);
  }
  emit('state');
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
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
  if (audio.paused) {
    if (!audio.src) return load(true, st.resumeAt || 0);
    audio.play().catch(() => {});
  } else {
    endFade();
    audio.pause();
  }
}

export const play = () => audio.paused && toggle();
export const pause = () => !audio.paused && toggle();

export async function next(auto = false) {
  if (!st.list.length) return;
  if (auto && st.repeat === 'one') { audio.currentTime = 0; return audio.play(); }
  if (st.index < st.list.length - 1) { st.index++; return load(true); }
  if (st.repeat === 'all') { st.index = 0; return load(true); }
  if (st.autoplay && navigator.onLine && (await extendWithSimilar())) { st.index++; return load(true); }
  if (auto) { audio.pause(); audio.currentTime = 0; emit('state'); }
}

export function prev() {
  endFade();
  if (audio.currentTime > 3 || st.index <= 0) { audio.currentTime = 0; return; }
  st.index--;
  load(true);
}

export function seek(t) {
  if (!isFinite(t)) return;
  endFade();
  audio.currentTime = Math.max(0, Math.min(t, getState().duration || t));
  emit('time');
}

export function setVolume(v) {
  st.volume = Math.max(0, Math.min(1, v));
  if (master) master.gain.value = st.volume;
  else els.forEach((el) => { el.volume = st.volume; });
}
export const getVolume = () => st.volume;

export function jumpTo(i) {
  if (i < 0 || i >= st.list.length) return;
  st.index = i;
  emit('queue');
  load(true);
}

export function playNext(tracks) {
  if (!current()) return playList(tracks);
  clearPrep();
  st.list.splice(st.index + 1, 0, ...tracks);
  st.original?.splice(st.original.indexOf(current()) + 1, 0, ...tracks);
  emit('queue'); persist();
}

export function playLater(tracks) {
  if (!current()) return playList(tracks);
  clearPrep();
  st.list.push(...tracks);
  st.original?.push(...tracks);
  emit('queue'); persist();
}

export function removeAt(i) {
  if (i <= st.index || i >= st.list.length) return;
  clearPrep();
  const [t] = st.list.splice(i, 1);
  if (st.original) st.original.splice(st.original.indexOf(t), 1);
  emit('queue'); persist();
}

export function move(from, to) {
  clearPrep();
  const [t] = st.list.splice(from, 1);
  st.list.splice(to, 0, t);
  emit('queue'); persist();
}

export function clearUpNext() {
  clearPrep();
  st.list.splice(st.index + 1);
  emit('queue'); persist();
}

export function setShuffle(on) {
  if (on === st.shuffle) return;
  clearPrep();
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
  clearPrep();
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
  if (!cur || bili.isBili(cur)) return false; // no notion of "similar" for Bilibili videos
  const seen = new Set(st.list.map((t) => t.id));
  let pool = [];
  try {
    if (yt.isYt(cur)) {
      // YouTube Music's own radio, in its order: it is already a mix.
      const fresh = (await yt.radio(cur)).filter((t) => !seen.has(t.id)).slice(0, 15);
      if (!fresh.length) return false;
      st.list.push(...fresh);
      st.original?.push(...fresh);
      emit('queue');
      return true;
    }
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
on('playing', () => {
  keepAlive();
  st.loading = false;
  emit('state');
  positionState();
  const t = current();
  if (t && st.recorded !== t.id) { st.recorded = t.id; recordPlay(t); }
  // Warm the relay for the next YouTube song: its stream takes seconds to set up.
  const nx = st.list[st.index + 1];
  if (yt.isYt(nx) && !isDownloaded(nx.id) && navigator.onLine) yt.prefetch(nx);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
});
on('pause', () => {
  emit('state'); persist(true);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
});
on('waiting', () => { st.loading = true; emit('state'); });
on('canplay', () => { if (st.loading && audio.paused) { st.loading = false; emit('state'); } });
on('timeupdate', () => {
  emit('time');
  crossfadeTick();
  const now = Date.now();
  if (now - lastPos > 5000) { lastPos = now; positionState(); persist(true); }
});
on('durationchange', () => { emit('time'); positionState(); });
on('ended', () => next(true));
// A next song that fails to load just means no crossfade into it.
els.forEach((el) => el.addEventListener('error', () => { if (st.prep?.el === el) st.prep = null; }));
on('error', async () => {
  if (!audio.src || !current()) return;
  // Bilibili's audio-only DASH file is fMP4; if this browser refuses it, fall
  // back to the progressive MP4 (video + audio) of the same part.
  const t = current();
  if (bili.isBili(t) && !ctx && !st.triedMp4 && !isDownloaded(t.id) && navigator.onLine) {
    st.triedMp4 = true;
    try {
      const at = audio.currentTime || 0;
      audio.src = await bili.streamUrl(t, { mp4: true });
      if (at) audio.addEventListener('loadedmetadata', () => { audio.currentTime = at; }, { once: true });
      await audio.play();
      return;
    } catch (e) { console.warn('mp4 fallback failed', e); }
  }
  // A YouTube stream link can go stale (relay restarted, upstream rotated): ask once more.
  if (yt.isYt(t) && !st.triedMp4 && !isDownloaded(t.id) && navigator.onLine) {
    st.triedMp4 = true;
    try {
      const at = audio.currentTime || 0;
      audio.src = await yt.streamUrl(t, { fresh: true });
      if (at) audio.addEventListener('loadedmetadata', () => { audio.currentTime = at; }, { once: true });
      await audio.play();
      return;
    } catch (e) { console.warn('stream retry failed', e); }
  }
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
  // On by default, except in an iOS Home Screen web app, where iOS may silence
  // Web Audio in the background (the native shell keeps it running).
  st.crossfade = await db.kvGet('crossfade', /iPhone|iPad|iPod/.test(navigator.userAgent) && !window.__verseShell ? 0 : 6);
  const q = await db.kvGet('queue', null);
  if (!q || !q.list?.length) return;
  Object.assign(st, {
    list: q.list, index: Math.min(q.index, q.list.length - 1), shuffle: q.shuffle,
    original: q.original, repeat: q.repeat || 'off', autoplay: q.autoplay !== false,
  });
  emit('queue');
  await load(false, q.time || 0);
}
