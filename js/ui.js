// Shared UI building blocks: element helpers, artwork, track rows, cards,
// context menus, sheets and toasts.

import { icon } from './icons.js';
import { t, genreName } from './i18n.js';
import * as lib from './library.js';
import * as P from './player.js';

// ---- Helpers ---------------------------------------------------------------------

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function h(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

export function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  s = Math.floor(s);
  const m = Math.floor(s / 60), r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export function fmtTotal(sec) {
  const m = Math.round(sec / 60);
  return m >= 60 ? t('hoursMinutes', Math.floor(m / 60), m % 60) : t('minutes', m);
}

export const fmtCount = (n) => n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K' : String(n);

export function fmtBytes(b) {
  if (b < 1e6) return `${Math.round(b / 1e3)} KB`;
  if (b < 1e9) return `${(b / 1e6).toFixed(1)} MB`;
  return `${(b / 1e9).toFixed(2)} GB`;
}

export const year = (d) => (d ? new Date(d).getFullYear() : '');

// ---- Artwork -----------------------------------------------------------------------

// <img> with a placeholder underneath; falls back to the downloaded copy offline.
export function art(a, size = 'm', { cls = '', id = null, round = false, ph = 'note' } = {}) {
  const src = a ? a[size] || a.m || a.s : '';
  return `<div class="art ${round ? 'round' : ''} ${cls}" ${id ? `data-art-id="${esc(id)}"` : ''}>` +
    `<div class="ph">${icon(ph)}</div>` +
    (src ? `<img src="${esc(src)}" crossorigin="anonymous" loading="lazy" decoding="async" alt="" ${a.x?.length ? `data-mirrors="${esc(a.x.join(' '))}"` : ''} onload="this.classList.add('on')" onerror="artFallback(this)">` : '') +
    `</div>`;
}

// A content node can be down: retry the same path on the node's mirrors.
window.artFallback = (img) => {
  const mirrors = (img.dataset.mirrors || '').split(' ').filter(Boolean);
  if (!mirrors.length || !navigator.onLine) { img.remove(); return; }
  const next = mirrors.shift();
  img.dataset.mirrors = mirrors.join(' ');
  const u = new URL(img.src);
  img.src = next.replace(/\/$/, '') + u.pathname;
};

// Offline: swap remote artwork for the downloaded copy where we have one.
export async function hydrateLocalArt(root) {
  for (const el of root.querySelectorAll('[data-art-id]')) {
    const id = el.dataset.artId;
    if (!lib.isDownloaded(id)) continue;
    const img = el.querySelector('img');
    if (img && img.complete && img.naturalWidth) continue;
    const url = await lib.localArt(id);
    if (!url) continue;
    const n = document.createElement('img');
    n.src = url; n.alt = ''; n.className = 'on';
    img ? img.replaceWith(n) : el.appendChild(n);
  }
}

// ---- Toast -------------------------------------------------------------------------------

let toastTimer;
export function toast(msg, ic = null) {
  const el = document.getElementById('toast');
  el.innerHTML = `${ic ? icon(ic) : ''}<span>${esc(msg)}</span>`;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

// ---- Press feedback & long-press ------------------------------------------------------------

document.addEventListener('touchstart', () => {}, { passive: true }); // enables :active on iOS

export function onLongPress(root, selector, fn) {
  let timer = null, sx = 0, sy = 0, target = null;
  root.addEventListener('pointerdown', (e) => {
    target = e.target.closest(selector);
    if (!target || e.target.closest('button')) return;
    sx = e.clientX; sy = e.clientY;
    timer = setTimeout(() => {
      timer = null;
      target.dataset.longpressed = '1';
      target.classList.add('lifted');
      fn(target, e);
      setTimeout(() => target.classList.remove('lifted'), 250);
    }, 480);
  });
  const cancel = () => { clearTimeout(timer); timer = null; };
  root.addEventListener('pointermove', (e) => { if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 8) cancel(); });
  root.addEventListener('pointerup', cancel);
  root.addEventListener('pointercancel', cancel);
  root.addEventListener('contextmenu', (e) => { if (e.target.closest(selector)) e.preventDefault(); });
  root.addEventListener('click', (e) => {
    const el = e.target.closest(selector);
    if (el?.dataset.longpressed) { e.stopPropagation(); e.preventDefault(); delete el.dataset.longpressed; }
  }, true);
}

// ---- Context menu (iOS 26 glass popover) ---------------------------------------------------------

export function menu(anchor, items, { header = null } = {}) {
  closeMenu();
  const overlay = document.getElementById('overlay');
  const rect = anchor.getBoundingClientRect();
  const el = h(`<div class="menu glass-strong" role="menu"></div>`);
  if (header) el.appendChild(h(header));
  for (const group of items) {
    const g = h(`<div class="menu-group"></div>`);
    for (const it of group) {
      if (!it) continue;
      const b = h(`<button class="menu-item ${it.destructive ? 'destructive' : ''}" role="menuitem"><span>${esc(it.label)}</span>${it.icon ? icon(it.icon) : ''}</button>`);
      b.addEventListener('click', () => { closeMenu(); setTimeout(() => it.action(), 120); });
      g.appendChild(b);
    }
    if (g.children.length) el.appendChild(g);
  }
  const scrim = h(`<div class="scrim menu-scrim"></div>`);
  scrim.addEventListener('click', closeMenu);
  scrim.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
  overlay.append(scrim, el);

  const vw = innerWidth, vh = innerHeight, mw = Math.min(260, vw - 32);
  el.style.width = mw + 'px';
  const mh = el.offsetHeight;
  let left = Math.min(Math.max(16, rect.right - mw), vw - mw - 16);
  let top = rect.bottom + 8;
  let origin = 'top';
  if (top + mh > vh - 24) { top = rect.top - mh - 8; origin = 'bottom'; }
  top = Math.max(env('top') + 8, Math.min(top, vh - mh - 16));
  el.style.left = left + 'px';
  el.style.top = top + 'px';
  el.style.transformOrigin = `${rect.left + rect.width / 2 - left}px ${origin === 'top' ? '0' : '100%'}`;
  requestAnimationFrame(() => { scrim.classList.add('on'); el.classList.add('on'); });
}

export function closeMenu() {
  const overlay = document.getElementById('overlay');
  overlay.querySelectorAll('.menu, .menu-scrim').forEach((n) => {
    n.classList.remove('on');
    setTimeout(() => n.remove(), 220);
  });
}

// Resolved safe-area inset in px (a custom property would return the env() text).
function env(side) {
  const probe = document.createElement('div');
  probe.style.cssText = `position:fixed;visibility:hidden;padding-top:env(safe-area-inset-${side},0px)`;
  document.body.appendChild(probe);
  const v = parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return v;
}

// ---- Sheets ----------------------------------------------------------------------------------

export function sheet({ title = '', left = null, right = null, body, onClose, tall = false }) {
  const overlay = document.getElementById('overlay');
  const scrim = h(`<div class="scrim sheet-scrim"></div>`);
  const el = h(`<div class="sheet ${tall ? 'tall' : ''}">
    <div class="sheet-grab"></div>
    <header class="sheet-head">
      <div class="sheet-l"></div><div class="sheet-title">${esc(title)}</div><div class="sheet-r"></div>
    </header>
    <div class="sheet-body"></div>
  </div>`);
  const close = () => {
    el.classList.remove('on'); scrim.classList.remove('on');
    el.style.transform = '';
    document.getElementById('app').classList.remove('sheet-open');
    setTimeout(() => { el.remove(); scrim.remove(); }, 380);
    onClose?.();
  };
  const btn = (spec, slot) => {
    if (!spec) return;
    const b = h(`<button class="sheet-btn ${spec.primary ? 'primary' : ''} ${spec.icon ? 'glass circle' : ''}">${spec.icon ? icon(spec.icon) : esc(spec.label)}</button>`);
    b.addEventListener('click', () => spec.action(close, b));
    el.querySelector(slot).appendChild(b);
    return b;
  };
  btn(left, '.sheet-l'); btn(right, '.sheet-r');
  body(el.querySelector('.sheet-body'), close);
  scrim.addEventListener('click', close);
  overlay.append(scrim, el);
  document.getElementById('app').classList.add('sheet-open');
  dragToDismiss(el, el.querySelector('.sheet-head'), close);
  requestAnimationFrame(() => { scrim.classList.add('on'); el.classList.add('on'); });
  return { el, close };
}

export function dragToDismiss(el, handle, close, { threshold = 120 } = {}) {
  let y0 = null, dy = 0, t0 = 0;
  handle.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    y0 = e.clientY; dy = 0; t0 = Date.now();
    el.style.transition = 'none';
    handle.setPointerCapture(e.pointerId);
  });
  handle.addEventListener('pointermove', (e) => {
    if (y0 === null) return;
    dy = Math.max(0, e.clientY - y0);
    el.style.transform = `translateY(${dy}px)`;
  });
  const end = () => {
    if (y0 === null) return;
    y0 = null;
    el.style.transition = '';
    const v = dy / Math.max(1, Date.now() - t0);
    if (dy > threshold || v > 0.6) close();
    else el.style.transform = '';
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}

// ---- Track rows --------------------------------------------------------------------------------

export function trackRow(tr, i, { num = false, showArt = true, sub = null, editable = false } = {}) {
  const cur = P.current();
  const playing = cur && cur.id === tr.id;
  const dl = lib.isDownloaded(tr.id);
  return `<div class="row track ${playing ? 'is-current' : ''}" data-i="${i}" data-id="${esc(tr.id)}">
    ${editable ? `<button class="row-remove" data-act="remove" aria-label="${esc(t('remove'))}">${icon('minusCircle')}</button>` : ''}
    ${num ? `<div class="row-num">${playing ? eq() : i + 1}</div>` : ''}
    ${showArt ? `<div class="row-art">${art(tr.art, 's', { id: tr.id })}${playing && !num ? `<div class="row-eq">${eq()}</div>` : ''}</div>` : ''}
    <div class="row-main">
      <div class="row-title">${esc(tr.title)}</div>
      <div class="row-sub">${dl ? `<span class="dl-dot">${icon('downloaded')}</span>` : ''}${esc(sub ?? tr.artist)}</div>
    </div>
    ${editable
      ? `<div class="row-grip" data-act="grip">${icon('grip')}</div>`
      : `<button class="row-more" data-act="more" aria-label="${esc(t('more'))}">${icon('more')}</button>`}
  </div>`;
}

export const eq = () => `<span class="eq ${P.getState().playing ? 'on' : ''}"><i></i><i></i><i></i><i></i></span>`;

// Wire a list of track rows: tap plays the list from that row, ··· and
// long-press open the track menu. `getTracks` returns the current array.
export function bindTracks(container, getTracks, { nav } = {}) {
  container.addEventListener('click', (e) => {
    const row = e.target.closest('.row.track');
    if (!row || e.defaultPrevented) return;
    const i = +row.dataset.i;
    const tracks = getTracks();
    if (e.target.closest('[data-act="more"]')) return trackMenu(e.target.closest('[data-act="more"]'), tracks[i], { nav });
    if (e.target.closest('[data-act]')) return;
    P.playList(tracks, i);
  });
  onLongPress(container, '.row.track', (row) => trackMenu(row, getTracks()[+row.dataset.i], { nav }));
}

export function trackMenu(anchor, tr, { nav, extra = [] } = {}) {
  if (!tr) return;
  const liked = lib.isLiked(tr.id);
  const dl = lib.isDownloaded(tr.id);
  const header = `<div class="menu-head">${art(tr.art, 's', { id: tr.id })}<div><div class="menu-head-t">${esc(tr.title)}</div><div class="menu-head-s">${esc(tr.artist)}</div></div></div>`;
  menu(anchor, [
    [
      { label: t('playNext'), icon: 'playNext', action: () => { P.playNext([tr]); toast(t('willPlayNext'), 'playNext'); } },
      { label: t('playLast'), icon: 'playLast', action: () => { P.playLater([tr]); toast(t('willPlayLast'), 'playLast'); } },
    ],
    [
      { label: t('addToPlaylist'), icon: 'addToList', action: () => addToPlaylistSheet([tr]) },
      { label: liked ? t('unfavorite') : t('favorite'), icon: liked ? 'heartFill' : 'heart', action: async () => {
        const on = await lib.toggleLike(tr); toast(on ? t('addedFav') : t('removedFav'), on ? 'heartFill' : 'heart');
      } },
      dl
        ? { label: t('removeDownload'), icon: 'trash', destructive: true, action: () => lib.removeDownload(tr.id) }
        : { label: t('download'), icon: 'download', action: () => { lib.download(tr); toast(t('downloading'), 'download'); } },
    ],
    [
      tr.artistId && nav ? { label: t('goToArtist'), icon: 'person', action: () => nav.push('artist', { id: tr.artistId, name: tr.artist }) } : null,
      tr.src === 'bili' && nav ? { label: t('goToVideo'), icon: 'album', action: () => nav.push('biliAlbum', { bvid: tr.bvid }) } : null,
      tr.src === 'yt' && tr.albumId && nav ? { label: t('goToAlbum'), icon: 'album', action: () => nav.push('collection', { id: `yta:${tr.albumId}` }) } : null,
      ...extra,
    ],
  ], { header });
}

// ---- Add to playlist ------------------------------------------------------------------------------

export async function addToPlaylistSheet(tracks) {
  const pls = await lib.playlistsAll();
  sheet({
    title: t('addToPlaylist').replace('…', ''),
    left: { label: t('cancel'), action: (close) => close() },
    body: (body, close) => {
      const list = h(`<div class="list inset"></div>`);
      const add = h(`<button class="row action-row"><div class="row-art"><div class="art tile-plus">${icon('plus')}</div></div><div class="row-main"><div class="row-title accent">${esc(t('newPlaylistDots'))}</div></div></button>`);
      add.addEventListener('click', () => { close(); newPlaylistSheet(tracks); });
      list.appendChild(add);
      for (const p of pls) {
        const r = h(`<button class="row"><div class="row-art">${playlistCover(p)}</div><div class="row-main"><div class="row-title">${esc(p.name)}</div><div class="row-sub">${esc(t('songsN', p.trackIds.length))}</div></div></button>`);
        r.addEventListener('click', async () => {
          await lib.addToPlaylist(p.id, tracks);
          close(); toast(t('addedTo', p.name), 'addToList');
        });
        list.appendChild(r);
      }
      body.appendChild(list);
    },
  });
}

export function newPlaylistSheet(tracks = [], onCreated) {
  let nameInput, descInput;
  sheet({
    title: t('newPlaylist'),
    left: { label: t('cancel'), action: (close) => close() },
    right: { label: t('create'), primary: true, action: async (close) => {
      const p = await lib.createPlaylist(nameInput.value || t('newPlaylist'), descInput.value, tracks);
      close();
      if (tracks.length) toast(t('addedTo', p.name), 'addToList');
      onCreated?.(p);
    } },
    body: (body) => {
      body.appendChild(h(`<div class="new-pl">
        <div class="new-pl-cover">${icon('note')}</div>
        <input class="field big" type="text" placeholder="${esc(t('playlistName'))}" maxlength="80" enterkeyhint="done">
        <textarea class="field" rows="3" placeholder="${esc(t('description'))}" maxlength="300"></textarea>
      </div>`));
      nameInput = body.querySelector('input');
      descInput = body.querySelector('textarea');
      setTimeout(() => nameInput.focus(), 350);
    },
  });
}

// Four-up mosaic of the first artworks, like Apple Music's playlist covers.
export function playlistCover(p, tracksById = null, size = 's') {
  if (p.coverArts?.length >= 4) {
    return `<div class="art mosaic">${p.coverArts.slice(0, 4).map((a) => `<img src="${esc(a[size] || a.s)}" crossorigin="anonymous" alt="" loading="lazy">`).join('')}</div>`;
  }
  if (p.coverArts?.length) return art(p.coverArts[0], size === 's' ? 's' : 'm');
  return `<div class="art pl-empty">${icon('playlist')}</div>`;
}

// ---- Cards ----------------------------------------------------------------------------------------

export function card(item, { kind, sub = null, big = false } = {}) {
  const round = kind === 'artist';
  return `<button class="card ${big ? 'big' : ''} ${round ? 'artist' : ''}" data-kind="${kind}" data-id="${esc(item.id)}">
    ${art(item.art, big ? 'l' : 'm', { round, ph: round ? 'person' : kind === 'track' ? 'note' : 'playlist', id: kind === 'track' ? item.id : null })}
    <div class="card-t">${esc(item.title || item.name)}</div>
    <div class="card-s">${esc(sub ?? (round ? '' : item.artist))}</div>
  </button>`;
}

export function shelf(title, inner, { onSeeAll = null, cls = '' } = {}) {
  const el = h(`<section class="shelf ${cls}">
    <header class="shelf-head"><h2>${esc(title)}${onSeeAll ? icon('chevronRight', 'see') : ''}</h2></header>
    <div class="shelf-body">${inner}</div>
  </section>`);
  if (onSeeAll) el.querySelector('h2').addEventListener('click', onSeeAll);
  return el;
}

export function genreLabel(g) { return genreName(g); }

export function emptyState(ic, title, hint, action = null) {
  const el = h(`<div class="empty">${icon(ic)}<h3>${esc(title)}</h3><p>${esc(hint)}</p></div>`);
  if (action) {
    const b = h(`<button class="pill accent">${esc(action.label)}</button>`);
    b.addEventListener('click', action.fn);
    el.appendChild(b);
  }
  return el;
}

export function skeletonRows(n = 8) {
  return `<div class="list">${Array.from({ length: n }, () => `<div class="row skel"><div class="row-art"><div class="art"></div></div><div class="row-main"><div class="bar w60"></div><div class="bar w40"></div></div></div>`).join('')}</div>`;
}

export function skeletonShelf(n = 4) {
  return `<div class="hscroll">${Array.from({ length: n }, () => `<div class="card skel"><div class="art"></div><div class="bar w80"></div><div class="bar w50"></div></div>`).join('')}</div>`;
}
