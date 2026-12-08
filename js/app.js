// Boot, tab bar and per-tab navigation stacks with iOS push/pop transitions,
// large titles, edge-swipe back and the scroll-minimising tab bar.

import { icon } from './icons.js';
import { t } from './i18n.js';
import { db } from './db.js';
import { initLibrary, bus as libBus } from './library.js';
import * as P from './player.js';
import * as V from './views.js';
import { initNowPlaying, open as openNowPlaying, close as closeNowPlaying, isNowPlayingOpen } from './nowplaying.js';
import { h, esc, toast, closeMenu } from './ui.js';
import { loadSession, signInScreen, api as backend, bus as authBus } from './auth.js';

const app = document.getElementById('app');
const tabsEl = document.getElementById('tabs');
const tabbar = document.querySelector('#tabbar .tabgroup');
const searchBtn = document.querySelector('#tabbar .tab-search');

const VIEWS = {
  home: V.home, browse: V.browse, library: V.library, search: V.search,
  chart: V.chart, collection: V.collection, artist: V.artist, trackList: V.trackList,
  libSongs: V.libSongs, favorites: V.favorites, history: V.history, downloads: V.downloads,
  libPlaylists: V.libPlaylists, libAlbums: V.libAlbums, libArtists: V.libArtists, localPlaylist: V.localPlaylist,
  biliAlbum: V.biliAlbum,
  ytMood: V.ytMood,
};

const TABS = [
  { id: 'home', label: () => t('home'), ic: 'home', icOn: 'homeFill' },
  { id: 'browse', label: () => t('new'), ic: 'grid', icOn: 'gridFill' },
  { id: 'library', label: () => t('library'), ic: 'library', icOn: 'libraryFill' },
];

const stacks = {};   // tab id -> [{ el, cleanup, page }]
let activeTab = 'home';
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
if (standalone) document.documentElement.classList.add('standalone');

// ---- Page object -----------------------------------------------------------------------

function makePage(depth) {
  const el = h(`<div class="page">
    <header class="navbar">
      <div class="nav-bg"></div>
      ${depth > 0 ? `<button class="nav-back glass circle" aria-label="Back">${icon('back')}</button>` : '<span class="nav-spacer"></span>'}
      <div class="nav-title"></div>
      <div class="nav-actions"></div>
    </header>
    ${depth > 0 ? '<div class="edge-grip"></div>' : ''}
    <div class="scroller">
      <div class="page-head"><h1 class="large-title"></h1></div>
      <div class="page-body"></div>
      <div class="page-end"></div>
    </div>
  </div>`);
  const scroller = el.querySelector('.scroller');
  const navbar = el.querySelector('.navbar');
  const titleEl = el.querySelector('.nav-title');
  const largeEl = el.querySelector('.large-title');
  let threshold = 44;
  let lastY = 0;

  const page = {
    el,
    body: el.querySelector('.page-body'),
    header: el.querySelector('.page-head'),
    onShow: null,
    large(title) {
      el.classList.add('mode-large');
      largeEl.textContent = title;
      titleEl.textContent = title;
      threshold = 44;
    },
    compact(title, { overlay = false } = {}) {
      el.classList.add('mode-compact');
      if (overlay) el.classList.add('mode-overlay');
      titleEl.textContent = title;
      threshold = 230;
    },
    setTitle(title) { titleEl.textContent = title; if (el.classList.contains('mode-large')) largeEl.textContent = title; },
    setActions(actions) {
      const box = el.querySelector('.nav-actions');
      box.replaceChildren();
      for (const a of actions) {
        const b = h(`<button class="nav-act ${a.icon ? 'glass circle' : 'glass pill-btn'} ${a.primary ? 'primary' : ''}">${a.icon ? icon(a.icon) : esc(a.label)}</button>`);
        b.addEventListener('click', () => a.action(b));
        box.appendChild(b);
      }
    },
    watchHero(hero) { threshold = Math.max(60, hero.offsetHeight - 110); },
  };

  scroller.addEventListener('scroll', () => {
    const y = scroller.scrollTop;
    navbar.classList.toggle('scrolled', y > threshold);
    navbar.classList.toggle('edge', y > 2);
    if (y > lastY + 6 && y > 80) app.classList.add('bar-min');
    else if (y < lastY - 6 || y < 40) app.classList.remove('bar-min');
    lastY = y;
  }, { passive: true });

  if (depth > 0) el.querySelector('.nav-back').addEventListener('click', () => nav.pop());
  return page;
}

// ---- Navigation -----------------------------------------------------------------------------

export const nav = {
  async push(view, params = {}, { tab = activeTab, animate = true } = {}) {
    closeMenu();
    const stack = stacks[tab];
    const depth = stack.length;
    const page = makePage(depth);
    const container = tabsEl.querySelector(`.stack[data-tab="${tab}"]`);
    const prev = stack[depth - 1];
    if (animate && prev) page.el.classList.add('enter');
    container.appendChild(page.el);
    const entry = { page, el: page.el, cleanup: null };
    stack.push(entry);
    if (animate && prev) {
      page.el.getBoundingClientRect();
      page.el.classList.remove('enter');
      prev.el.classList.add('behind');
    }
    app.classList.remove('bar-min');
    try { entry.cleanup = await VIEWS[view](page, params, nav); } catch (e) { console.error(e); }
  },

  pop({ animate = true } = {}) {
    const stack = stacks[activeTab];
    if (stack.length < 2) return;
    const top = stack.pop();
    const under = stack[stack.length - 1];
    under.el.classList.remove('behind');
    top.cleanup?.();
    if (animate) {
      top.el.classList.add('leave');
      setTimeout(() => top.el.remove(), 420);
    } else top.el.remove();
    under.page.onShow?.();
  },

  popToRoot() {
    const stack = stacks[activeTab];
    while (stack.length > 2) { const p = stack.splice(1, 1)[0]; p.cleanup?.(); p.el.remove(); }
    nav.pop();
  },

  switchTab(id) {
    closeMenu();
    if (isNowPlayingOpen()) closeNowPlaying();
    if (id === activeTab) {
      const stack = stacks[id];
      if (stack.length > 1) nav.popToRoot();
      else stack[0].el.querySelector('.scroller').scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    activeTab = id;
    tabsEl.querySelectorAll('.stack').forEach((s) => s.classList.toggle('active', s.dataset.tab === id));
    renderTabbar();
    app.classList.remove('bar-min');
    const stack = stacks[id];
    stack[stack.length - 1].page.onShow?.();
    if (id === 'search') {
      const input = stack[0].el.querySelector('.searchbar input');
      if (stack.length === 1) setTimeout(() => input?.focus(), 60);
    }
  },

  // Re-render the root pages, e.g. when the connection comes back.
  async refreshRoots() {
    for (const id of ['home', 'browse']) {
      const root = stacks[id][0];
      root.cleanup?.();
      const page = makePage(0);
      root.el.replaceWith(page.el);
      if (stacks[id].length > 1) page.el.classList.add('behind');
      Object.assign(root, { page, el: page.el });
      root.cleanup = await VIEWS[id](page, {}, nav);
    }
  },
};

// ---- Tab bar -----------------------------------------------------------------------------------

function renderTabbar() {
  tabbar.innerHTML = TABS.map((tb) => `<button class="tab ${tb.id === activeTab ? 'on' : ''}" data-tab="${tb.id}" role="tab" aria-selected="${tb.id === activeTab}">
    ${icon(tb.id === activeTab ? tb.icOn : tb.ic)}<span>${esc(tb.label())}</span></button>`).join('');
  searchBtn.innerHTML = icon('search');
  searchBtn.classList.toggle('on', activeTab === 'search');
  tabbar.dataset.active = activeTab;
}

tabbar.addEventListener('click', (e) => {
  const b = e.target.closest('.tab');
  if (!b) return;
  // A minimised bar expands on first tap instead of switching.
  if (app.classList.contains('bar-min')) { app.classList.remove('bar-min'); return; }
  nav.switchTab(b.dataset.tab);
});
searchBtn.addEventListener('click', () => nav.switchTab('search'));

// ---- Edge swipe back -------------------------------------------------------------------------------

(function edgeSwipe() {
  let s = null;
  // A thin strip on the left edge of every pushed page owns the gesture
  // (touch-action: none), so shelves that scroll sideways are unaffected.
  // The pointer is captured, so releasing over the dock still ends the swipe.
  tabsEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || !e.target.closest('.edge-grip')) return;
    const stack = stacks[activeTab];
    if (stack.length < 2) return;
    e.target.setPointerCapture(e.pointerId);
    s = { x0: e.clientX, y0: e.clientY, t0: Date.now(), top: stack[stack.length - 1].el, under: stack[stack.length - 2].el, on: false, dx: 0 };
  });
  tabsEl.addEventListener('pointermove', (e) => {
    if (!s) return;
    const dx = e.clientX - s.x0, dy = e.clientY - s.y0;
    if (!s.on) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { s = null; return; }
      if (dx < 10) return;
      s.on = true;
      s.top.classList.add('dragging'); s.under.classList.add('dragging');
    }
    s.dx = Math.max(0, dx);
    const f = s.dx / innerWidth;
    s.top.style.transform = `translateX(${s.dx}px)`;
    s.under.style.transform = `translateX(${-30 * (1 - f)}%)`;
    s.under.style.setProperty('--dim', String(0.12 * (1 - f)));
  });
  const end = () => {
    if (!s) return;
    const { top, under, dx, t0, on } = s;
    s = null;
    if (!on) return;
    top.classList.remove('dragging'); under.classList.remove('dragging');
    top.style.transform = ''; under.style.transform = ''; under.style.removeProperty('--dim');
    const v = dx / Math.max(1, Date.now() - t0);
    if (dx > innerWidth / 3 || v > 0.5) {
      top.style.transform = `translateX(${dx}px)`;
      requestAnimationFrame(() => { top.style.transform = ''; nav.pop(); });
    }
  };
  tabsEl.addEventListener('pointerup', end);
  tabsEl.addEventListener('pointercancel', end);
})();

// ---- Install hint (Safari, not yet on the Home Screen) ---------------------------------------------

async function installHint() {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!ios || standalone || (await db.kvGet('installHintDismissed', false))) return;
  const card = h(`<div class="install glass"><div class="install-ic"><img src="icons/icon-192.png" alt=""></div>
    <div class="install-text"><b>${esc(t('install'))}</b><span>${esc(t('installHint'))}</span></div>
    <button class="install-x" aria-label="Close">${icon('close')}</button></div>`);
  card.querySelector('.install-x').addEventListener('click', () => { card.remove(); db.kvSet('installHintDismissed', true); });
  stacks.home[0].page.body.prepend(card);
}

// ---- Service worker ----------------------------------------------------------------------------------

function registerSW() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    // An update that finished installing on an earlier visit would otherwise
    // wait for every window to close, which an iOS Home Screen app rarely
    // does. At launch nothing is playing yet, so apply it right away.
    if (reg.waiting && navigator.serviceWorker.controller) {
      window.__verseUpdate = true;
      reg.waiting.postMessage('skipWaiting');
    }
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) updateBanner(w);
      });
    });
    setInterval(() => reg.update().catch(() => {}), 60 * 60e3);
  }).catch(() => {});
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || !window.__verseUpdate) return;
    reloading = true;
    location.reload();
  });
}

function updateBanner(worker) {
  const b = h(`<div class="update glass"><span>${esc(t('updateReady'))}</span><button class="pill accent small">${esc(t('reload'))}</button></div>`);
  b.querySelector('button').addEventListener('click', () => { window.__verseUpdate = true; worker.postMessage('skipWaiting'); });
  app.appendChild(b);
  requestAnimationFrame(() => b.classList.add('on'));
}

// ---- Boot --------------------------------------------------------------------------------------------

async function boot() {
  // Nothing renders until a permitted GitHub account has signed in. A saved
  // session is trusted offline and re-checked with the Worker when online.
  registerSW();
  if (!(await loadSession())) await signInScreen();
  authBus.addEventListener('signedout', async () => {
    P.pause();
    await signInScreen();
    location.reload();
  });
  if (navigator.onLine) backend('/auth/me').catch(() => {});

  await initLibrary();
  libBus.addEventListener('download-error', () => toast(t('downloadFailed'), 'offline'));
  for (const id of ['home', 'browse', 'library', 'search']) {
    stacks[id] = [];
    tabsEl.appendChild(h(`<div class="stack ${id === activeTab ? 'active' : ''}" data-tab="${id}"></div>`));
  }
  renderTabbar();
  initNowPlaying(nav);
  await Promise.all(['home', 'browse', 'library', 'search'].map((id) => nav.push(id, {}, { tab: id, animate: false })));
  installHint();
  P.restore().catch(() => {});

  addEventListener('offline', () => { app.classList.add('is-offline'); toast(t('offline'), 'offline'); });
  addEventListener('online', () => { app.classList.remove('is-offline'); nav.refreshRoots(); });
  if (!navigator.onLine) app.classList.add('is-offline');

  // Keyboard: space toggles playback on desktop.
  addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea')) return;
    if (e.code === 'Space') { e.preventDefault(); P.toggle(); }
    if (e.key === 'Escape' && isNowPlayingOpen()) closeNowPlaying();
  });
}

boot();
window.verse = { nav, P, openNowPlaying };
