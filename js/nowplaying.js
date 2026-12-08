// Mini player and the full-screen Now Playing sheet: artwork-tinted animated
// background, scrubber, transport, synced lyrics and the Playing Next queue.

import { onMirror } from './config.js';
import { icon } from './icons.js';
import { t } from './i18n.js';
import { db } from './db.js';
import { fetchLyrics } from './api.js';
import * as P from './player.js';
import * as lib from './library.js';
import { h, esc, art, fmtTime, trackMenu, toast, eq, dragToDismiss } from './ui.js';
import { reorderable } from './views.js';

const app = document.getElementById('app');
const mini = document.getElementById('mini');
const np = document.getElementById('np');
let nav = null;
let mode = 'art'; // art | lyrics | queue
let isOpen = false;

// ---- Colour extraction -----------------------------------------------------------------

const colorCache = new Map();
async function artColors(url) {
  if (!url) return null;
  if (colorCache.has(url)) return colorCache.get(url);
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.src = url;
  try { await img.decode(); } catch { return null; }
  const c = document.createElement('canvas');
  c.width = c.height = 12;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0, 12, 12);
  let data;
  try { data = x.getImageData(0, 0, 12, 12).data; } catch { return null; }
  // Average four quadrants, then push towards a rich, darkish tone for white text.
  const quad = (qx, qy) => {
    let r = 0, g = 0, b = 0, n = 0;
    for (let yy = qy * 6; yy < qy * 6 + 6; yy++) for (let xx = qx * 6; xx < qx * 6 + 6; xx++) {
      const i = (yy * 12 + xx) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
    }
    return tone([r / n, g / n, b / n]);
  };
  const cols = [quad(0, 0), quad(1, 0), quad(0, 1), quad(1, 1)];
  colorCache.set(url, cols);
  return cols;
}

function tone([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let hh = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    hh = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hh *= 60;
  }
  const S = Math.min(80, s * 100 * 1.3 + 8);
  const L = Math.max(18, Math.min(46, l * 100 * 0.8));
  return `hsl(${Math.round(hh)} ${Math.round(S)}% ${Math.round(L)}%)`;
}

// ---- Build ---------------------------------------------------------------------------------

export function initNowPlaying(navigator_) {
  nav = navigator_;
  mini.innerHTML = `
    <div class="mini-bg glass"></div>
    <button class="mini-main" aria-label="Now Playing">
      <div class="mini-art"></div>
      <div class="mini-text"><div class="mini-title"></div><div class="mini-sub"></div></div>
    </button>
    <button class="mini-btn" data-a="toggle">${icon('play')}</button>
    <button class="mini-btn" data-a="next">${icon('next')}</button>`;
  mini.querySelector('.mini-main').addEventListener('click', open);
  mini.querySelector('[data-a="toggle"]').addEventListener('click', () => P.toggle());
  mini.querySelector('[data-a="next"]').addEventListener('click', () => P.next());
  swipeUp(mini, open);

  np.innerHTML = `
    <div class="np-inner">
      <div class="np-bg"><i class="b1"></i><i class="b2"></i><i class="b3"></i><i class="b4"></i></div>
      <div class="np-grab-zone"><div class="np-grab"></div></div>
      <div class="np-stage">
        <div class="np-art-wrap"><div class="np-art"></div></div>
        <div class="np-head">
          <div class="np-head-art"></div>
          <div class="np-head-text"><div class="np-head-title"></div><div class="np-head-sub"></div></div>
          <button class="np-icon np-fav2">${icon('heart')}</button>
          <button class="np-icon np-more2">${icon('more')}</button>
        </div>
        <div class="np-lyrics" tabindex="-1"></div>
        <div class="np-queue"></div>
      </div>
      <div class="np-info">
        <div class="np-text"><div class="np-title"><span></span></div><button class="np-artist"></button></div>
        <button class="np-icon np-fav">${icon('heart')}</button>
        <button class="np-icon np-more">${icon('more')}</button>
      </div>
      <div class="np-scrub">
        <div class="np-bar"><div class="np-buf"></div><div class="np-fill"></div></div>
        <div class="np-times"><span class="np-el">0:00</span><span class="np-rem">-0:00</span></div>
      </div>
      <div class="np-controls">
        <button class="np-ctl" data-a="prev">${icon('prev')}</button>
        <button class="np-ctl big" data-a="toggle">${icon('play')}</button>
        <button class="np-ctl" data-a="next">${icon('next')}</button>
      </div>
      <div class="np-volume" ${P.canSetVolume ? '' : 'hidden'}>
        ${icon('speaker')}<div class="np-vol"><div class="np-vol-fill"></div></div>${icon('speakerLoud')}
      </div>
      <div class="np-bottom">
        <button class="np-tool" data-m="lyrics">${icon('lyrics')}</button>
        <button class="np-tool" data-a="airplay">${icon('airplay')}</button>
        <button class="np-tool" data-m="queue">${icon('queue')}</button>
      </div>
    </div>`;

  np.querySelector('[data-a="prev"]').addEventListener('click', () => P.prev());
  np.querySelector('[data-a="next"]').addEventListener('click', () => P.next());
  np.querySelector('.np-ctl[data-a="toggle"]').addEventListener('click', () => P.toggle());
  np.querySelector('[data-a="airplay"]').addEventListener('click', () => P.airplay());
  np.querySelectorAll('[data-m]').forEach((b) => b.addEventListener('click', () => setMode(mode === b.dataset.m ? 'art' : b.dataset.m)));
  np.querySelector('.np-artist').addEventListener('click', () => {
    const tr = P.current();
    if (tr?.artistId) { close(); nav.push('artist', { id: tr.artistId, name: tr.artist }); }
    else if (tr?.src === 'bili') { close(); nav.push('biliAlbum', { bvid: tr.bvid }); }
    else if (tr?.src === 'yt' && tr.albumId) { close(); nav.push('collection', { id: `yta:${tr.albumId}` }); }
  });
  const favFn = async () => {
    const tr = P.current(); if (!tr) return;
    const on = await lib.toggleLike(tr);
    toast(on ? t('addedFav') : t('removedFav'), on ? 'heartFill' : 'heart');
  };
  np.querySelector('.np-fav').addEventListener('click', favFn);
  np.querySelector('.np-fav2').addEventListener('click', favFn);
  const moreFn = (e) => trackMenu(e.currentTarget, P.current(), {
    nav: { push: (...a) => { close(); nav.push(...a); } },
  });
  np.querySelector('.np-more').addEventListener('click', moreFn);
  np.querySelector('.np-more2').addEventListener('click', moreFn);
  np.querySelector('.np-head').addEventListener('click', (e) => { if (!e.target.closest('button')) setMode('art'); });

  scrubber(np.querySelector('.np-scrub'), np.querySelector('.np-bar'), (f) => P.seek(f * P.getState().duration));
  if (P.canSetVolume) {
    const vol = np.querySelector('.np-vol');
    const fill = np.querySelector('.np-vol-fill');
    fill.style.transform = `scaleX(${P.getVolume()})`;
    scrubber(vol, vol, (f) => { P.setVolume(f); fill.style.transform = `scaleX(${f})`; });
  }

  dragToDismiss(np.querySelector('.np-inner'), np.querySelector('.np-grab-zone'), close, { threshold: 140 });
  dragToDismiss(np.querySelector('.np-inner'), np.querySelector('.np-art-wrap'), close, { threshold: 140 });
  dragToDismiss(np.querySelector('.np-inner'), np.querySelector('.np-info .np-text'), close, { threshold: 140 });

  P.player.addEventListener('track', onTrack);
  P.player.addEventListener('state', onState);
  P.player.addEventListener('time', onTime);
  P.player.addEventListener('queue', () => { if (mode === 'queue') renderQueue(); });
  P.player.addEventListener('error', (e) => toast(t({ offline: 'offlineUnavailable', relay: onMirror ? 'relayOff' : 'relayMirror' }[e.detail.reason] || 'loadFailed'), 'offline'));
  lib.bus.addEventListener('change', (e) => { if (e.detail?.what === 'liked') syncFav(); });
}

function swipeUp(el, fn) {
  let y0 = null;
  el.addEventListener('pointerdown', (e) => { y0 = e.clientY; });
  el.addEventListener('pointerup', (e) => { if (y0 !== null && y0 - e.clientY > 30) fn(); y0 = null; });
}

// Horizontal drag control. The bar thickens while held, like iOS 26.
function scrubber(zone, bar, onSet) {
  let active = false;
  const frac = (e) => {
    const r = bar.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  };
  zone.addEventListener('pointerdown', (e) => {
    active = true;
    zone.classList.add('held');
    zone.setPointerCapture(e.pointerId);
    zone.dataset.preview = frac(e);
    preview(zone, frac(e));
  });
  zone.addEventListener('pointermove', (e) => { if (active) preview(zone, frac(e)); });
  const end = (e) => {
    if (!active) return;
    active = false;
    zone.classList.remove('held');
    onSet(frac(e));
    delete zone.dataset.dragging;
  };
  zone.addEventListener('pointerup', end);
  zone.addEventListener('pointercancel', () => { active = false; zone.classList.remove('held'); delete zone.dataset.dragging; });
}

function preview(zone, f) {
  zone.dataset.dragging = '1';
  if (zone.classList.contains('np-scrub')) {
    const d = P.getState().duration;
    np.querySelector('.np-fill').style.transform = `scaleX(${f})`;
    np.querySelector('.np-el').textContent = fmtTime(f * d);
    np.querySelector('.np-rem').textContent = '-' + fmtTime(d - f * d);
  } else {
    zone.querySelector('.np-vol-fill').style.transform = `scaleX(${f})`;
    P.setVolume(f);
  }
}

// ---- Open / close ---------------------------------------------------------------------------

// The native shell (ios/) draws the status bar itself; Now Playing is dark.
const shellStatusBar = (style) => window.webkit?.messageHandlers?.verse?.postMessage({ statusBar: style });

export function open() {
  if (!P.current() || isOpen) return;
  isOpen = true;
  np.setAttribute('aria-hidden', 'false');
  np.classList.add('open');
  app.classList.add('np-open');
  document.documentElement.classList.add('np-page');
  shellStatusBar('light');
  if (mode === 'lyrics') renderLyrics();
  if (mode === 'queue') renderQueue();
}

export function close() {
  if (!isOpen) return;
  isOpen = false;
  np.setAttribute('aria-hidden', 'true');
  np.classList.remove('open');
  app.classList.remove('np-open');
  document.documentElement.classList.remove('np-page');
  shellStatusBar('auto');
  np.querySelector('.np-inner').style.transform = '';
}

function setMode(m) {
  mode = m;
  np.dataset.mode = m;
  np.querySelectorAll('[data-m]').forEach((b) => b.classList.toggle('on', b.dataset.m === m));
  if (m === 'lyrics') renderLyrics();
  if (m === 'queue') renderQueue();
}

// ---- Updates -----------------------------------------------------------------------------------

let currentId = null;
async function onTrack(e) {
  const tr = e.detail;
  mini.hidden = false;
  app.classList.add('has-mini');
  if (tr.id === currentId) return;
  currentId = tr.id;

  const local = lib.isDownloaded(tr.id) && !navigator.onLine ? await lib.localArt(tr.id) : null;
  const a = local ? { s: local, m: local, l: local } : tr.art;
  mini.querySelector('.mini-art').innerHTML = art(a, 's');
  mini.querySelector('.mini-title').textContent = tr.title;
  mini.querySelector('.mini-sub').textContent = tr.artist;
  np.querySelector('.np-art').innerHTML = art(a, 'l');
  np.querySelector('.np-head-art').innerHTML = art(a, 's');
  np.querySelector('.np-title span').textContent = tr.title;
  np.querySelector('.np-head-title').textContent = tr.title;
  np.querySelector('.np-artist').textContent = tr.artist;
  np.querySelector('.np-head-sub').textContent = tr.artist;
  marquee();
  syncFav();
  onTime();

  const cols = await artColors(a?.m);
  if (currentId !== tr.id) return;
  const bg = np.querySelector('.np-bg');
  const c = cols || ['hsl(240 10% 22%)', 'hsl(240 8% 30%)', 'hsl(240 10% 18%)', 'hsl(240 8% 26%)'];
  c.forEach((col, i) => bg.style.setProperty(`--c${i + 1}`, col));
  document.querySelector('meta[name="theme-color"]:not([media])')?.setAttribute('content', c[0]);
  document.documentElement.style.setProperty('--np-bottom', c[3]);

  lyricsState = null;
  if (mode === 'lyrics') renderLyrics();
  if (mode === 'queue') renderQueue();
  refreshRows();
}

function marquee() {
  const box = np.querySelector('.np-title');
  const span = box.querySelector('span');
  box.classList.remove('scroll');
  requestAnimationFrame(() => {
    const over = span.scrollWidth - box.clientWidth;
    if (over > 4) {
      box.style.setProperty('--dist', `-${over + 32}px`);
      box.style.setProperty('--dur', `${Math.max(6, (over + 32) / 28)}s`);
      box.classList.add('scroll');
    }
  });
}

function syncFav() {
  const tr = P.current(); if (!tr) return;
  const on = lib.isLiked(tr.id);
  for (const b of np.querySelectorAll('.np-fav, .np-fav2')) {
    b.innerHTML = icon(on ? 'heartFill' : 'heart');
    b.classList.toggle('on', on);
  }
}

function onState() {
  const s = P.getState();
  const ic = icon(s.playing ? 'pause' : 'play');
  mini.querySelector('[data-a="toggle"]').innerHTML = ic;
  np.querySelector('.np-ctl[data-a="toggle"]').innerHTML = ic;
  np.classList.toggle('paused', !s.playing);
  np.classList.toggle('loading', s.loading);
  mini.classList.toggle('loading', s.loading);
  document.querySelectorAll('.eq').forEach((e) => e.classList.toggle('on', s.playing));
  if (mode === 'queue') syncQueueToggles();
}

let lastLyricIdx = -1;
function onTime() {
  const s = P.getState();
  const scrub = np.querySelector('.np-scrub');
  if (!scrub.dataset.dragging) {
    const f = s.duration ? s.time / s.duration : 0;
    np.querySelector('.np-fill').style.transform = `scaleX(${f})`;
    np.querySelector('.np-el').textContent = fmtTime(s.time);
    np.querySelector('.np-rem').textContent = '-' + fmtTime(Math.max(0, s.duration - s.time));
  }
  if (isOpen && mode === 'lyrics' && lyricsState?.synced) syncLyrics(s.time);
}

// Mark the playing row in any visible track list.
function refreshRows() {
  const id = P.current()?.id;
  document.querySelectorAll('.row.track').forEach((r) => {
    const on = r.dataset.id === id;
    if (on === r.classList.contains('is-current')) return;
    r.classList.toggle('is-current', on);
    const num = r.querySelector('.row-num');
    if (num) num.innerHTML = on ? eq() : (+r.dataset.i + 1);
    const ra = r.querySelector('.row-art');
    if (ra && !num) {
      ra.querySelector('.row-eq')?.remove();
      if (on) ra.insertAdjacentHTML('beforeend', `<div class="row-eq">${eq()}</div>`);
    }
  });
}

// ---- Lyrics ------------------------------------------------------------------------------------

let lyricsState = null;
let userScrollAt = 0;

async function renderLyrics() {
  const box = np.querySelector('.np-lyrics');
  const tr = P.current();
  if (!tr) return;
  if (lyricsState?.id === tr.id) return;
  lyricsState = { id: tr.id, loading: true };
  lastLyricIdx = -1;
  box.innerHTML = `<p class="ly-note">${esc(t('loadingLyrics'))}</p>`;
  let res = await db.kvGet('lrc:' + tr.id, undefined);
  if (res === undefined) {
    if (!navigator.onLine) res = null;
    else {
      res = await fetchLyrics(tr).catch(() => null);
      db.kvSet('lrc:' + tr.id, res);
    }
  }
  if (lyricsState?.id !== tr.id) return;
  lyricsState = { id: tr.id, ...(res || {}) };
  if (res?.synced?.length) {
    // Blank LRC lines mark pauses; only a long one earns the breathing dots.
    const lines = res.synced;
    box.innerHTML = `<div class="ly-pad"></div>${lines.map((l, i) => {
      if (l.text) return `<p class="ly-line" data-i="${i}">${esc(l.text)}</p>`;
      const gap = (lines[i + 1]?.t ?? l.t + 99) - l.t;
      return gap >= 6 ? `<p class="ly-line ly-gap" data-i="${i}"><span class="ly-dots"><i></i><i></i><i></i></span></p>` : `<p class="ly-line ly-skip" data-i="${i}"></p>`;
    }).join('')}<div class="ly-pad end"></div>`;
    syncLyrics(P.getState().time, true);
  } else if (res?.plain) {
    box.innerHTML = `<div class="ly-plain">${res.plain.split('\n').map((l) => `<p>${esc(l) || '&nbsp;'}</p>`).join('')}</div>`;
  } else if (res?.instrumental) {
    box.innerHTML = `<p class="ly-note big">${esc(t('instrumental'))}</p>`;
  } else {
    box.innerHTML = `<p class="ly-note">${esc(t('noLyrics'))}</p>`;
  }
}

function syncLyrics(time, jump = false) {
  const lines = lyricsState.synced;
  let idx = -1;
  for (let i = 0; i < lines.length; i++) { if (lines[i].t <= time + 0.25) idx = i; else break; }
  if (idx === lastLyricIdx && !jump) return;
  lastLyricIdx = idx;
  const box = np.querySelector('.np-lyrics');
  box.querySelectorAll('.ly-line').forEach((p, i) => {
    p.classList.toggle('on', i === idx);
    p.classList.toggle('past', i < idx);
  });
  if (Date.now() - userScrollAt < 3000) return;
  const el = box.querySelector(`.ly-line[data-i="${Math.max(0, idx)}"]`);
  if (el) box.scrollTo({ top: el.offsetTop - box.clientHeight * 0.28, behavior: jump ? 'auto' : 'smooth' });
}

np.addEventListener('click', (e) => {
  const line = e.target.closest('.ly-line');
  if (line && lyricsState?.synced) {
    userScrollAt = 0;
    P.seek(lyricsState.synced[+line.dataset.i].t);
    P.play();
  }
});
np.addEventListener('touchmove', (e) => { if (e.target.closest('.np-lyrics')) userScrollAt = Date.now(); }, { passive: true });
np.addEventListener('wheel', (e) => { if (e.target.closest('.np-lyrics')) userScrollAt = Date.now(); }, { passive: true });

// ---- Queue ---------------------------------------------------------------------------------------

function renderQueue() {
  const box = np.querySelector('.np-queue');
  const s = P.getState();
  const up = s.upNext;
  box.innerHTML = `
    <div class="q-toggles">
      <button class="q-tog" data-q="shuffle">${icon('shuffle')}</button>
      <button class="q-tog" data-q="repeat">${icon('repeat')}</button>
      <button class="q-tog" data-q="autoplay">${icon('infinity')}</button>
    </div>
    <div class="q-head"><h3>${esc(t('playingNext'))}</h3>${up.length ? `<button class="q-clear">${esc(t('clearQueue'))}</button>` : ''}</div>
    <div class="q-list">${up.map((tr, k) => `<div class="row track q-row" data-i="${s.index + 1 + k}" data-id="${esc(tr.id)}">
      <div class="row-art">${art(tr.art, 's')}</div>
      <div class="row-main"><div class="row-title">${esc(tr.title)}</div><div class="row-sub">${esc(tr.artist)}</div></div>
      <div class="row-grip" data-act="grip">${icon('grip')}</div></div>`).join('')}</div>
    ${s.autoplay ? `<p class="q-note">${icon('infinity')} ${esc(t('autoplayHint'))}</p>` : ''}`;
  syncQueueToggles();
  box.querySelector('[data-q="shuffle"]').onclick = () => P.setShuffle(!P.getState().shuffle);
  box.querySelector('[data-q="repeat"]').onclick = () => P.cycleRepeat();
  box.querySelector('[data-q="autoplay"]').onclick = () => { P.setAutoplay(!P.getState().autoplay); renderQueue(); };
  box.querySelector('.q-clear')?.addEventListener('click', () => P.clearUpNext());
  const list = box.querySelector('.q-list');
  list.addEventListener('click', (e) => {
    if (e.target.closest('[data-act]')) return;
    const r = e.target.closest('.q-row');
    if (r) P.jumpTo(+r.dataset.i);
  });
  reorderable(list, (from, to) => P.move(s.index + 1 + from, s.index + 1 + to));
}

function syncQueueToggles() {
  const s = P.getState();
  const box = np.querySelector('.np-queue');
  box.querySelector('[data-q="shuffle"]')?.classList.toggle('on', s.shuffle);
  const r = box.querySelector('[data-q="repeat"]');
  if (r) { r.classList.toggle('on', s.repeat !== 'off'); r.innerHTML = icon(s.repeat === 'one' ? 'repeatOne' : 'repeat'); }
  box.querySelector('[data-q="autoplay"]')?.classList.toggle('on', s.autoplay);
}

export const isNowPlayingOpen = () => isOpen;
