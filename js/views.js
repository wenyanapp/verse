// Pages. Each view is `async (page, params, nav) => cleanup?` and fills
// page.body. `page` also offers setTitle(), setActions() and large-title mode.

import { api, GENRES } from './api.js';
import { icon } from './icons.js';
import { t, genreName } from './i18n.js';
import * as lib from './library.js';
import * as P from './player.js';
import * as bili from './bili.js';
import * as yt from './yt.js';
import { currentUser, signOut } from './auth.js';
import { MIRROR, onMirror } from './config.js';
import {
  h, esc, art, trackRow, bindTracks, card, shelf, emptyState, skeletonRows, skeletonShelf,
  fmtTotal, fmtCount, fmtBytes, year, menu, toast, newPlaylistSheet, playlistCover, sheet, hydrateLocalArt,
  addToPlaylistSheet, onLongPress, trackMenu,
} from './ui.js';

// ---- Shared pieces --------------------------------------------------------------------------

function offlineBanner() {
  return emptyState('offline', t('offline'), t('offlineHint'));
}

function errorState(retry, e) {
  if (e?.code === 'relay_unreachable') {
    return onMirror
      ? emptyState('offline', t('relayOff'), t('relayOffHint'), { label: t('retry'), fn: retry })
      : emptyState('offline', t('relayMirror'), t('relayMirrorHint'), { label: t('openMirror'), fn: () => { location.href = MIRROR; } });
  }
  return emptyState('offline', t('networkError'), '', { label: t('retry'), fn: retry });
}

const failToast = (e) => toast(e?.code === 'relay_unreachable' ? t(onMirror ? 'relayOff' : 'relayMirror') : t('loadFailed'), 'offline');

async function guarded(page, fn) {
  try { await fn(); } catch (e) {
    console.warn(e);
    page.body.replaceChildren(navigator.onLine ? errorState(() => location.reload(), e) : offlineBanner());
  }
}

// Clickable cards inside a container open their detail pages.
function bindCards(root, nav, lookup = {}) {
  root.addEventListener('click', (e) => {
    const c = e.target.closest('.card');
    if (!c || c.classList.contains('skel')) return;
    const { kind, id } = c.dataset;
    if (kind === 'artist') nav.push('artist', { id, name: c.querySelector('.card-t').textContent });
    else if (kind === 'playlist' || kind === 'album') nav.push('collection', { id, item: lookup[id] });
    else if (kind === 'local') nav.push('localPlaylist', { id });
    else if (kind === 'track' && lookup.tracks) {
      const i = lookup.tracks.findIndex((x) => x.id === id);
      P.playList(lookup.tracks, i);
    }
  });
}

const cards = (items, kind, opts) => `<div class="hscroll">${items.map((x) => card(x, { kind: kind === 'auto' ? x.kind : kind, ...opts })).join('')}</div>`;

// Grid of rows, scrolled sideways in columns of four (Apple Music "Top Songs" shelf).
function rowGrid(tracks, n = 4) {
  const cols = [];
  for (let i = 0; i < tracks.length; i += n) cols.push(tracks.slice(i, i + n).map((tr, k) => trackRow(tr, i + k)).join(''));
  return `<div class="hscroll rowgrid">${cols.map((c) => `<div class="rg-col">${c}</div>`).join('')}</div>`;
}

// ---- Feed source (Home and New) -------------------------------------------------------------------
//
// Home and New show either Audius or YouTube Music. YouTube needs the relay,
// which only the Tailscale copy of the app can reach, so it is the default
// there and Audius elsewhere.

async function feedSource() {
  const { db } = await import('./db.js');
  const src = await db.kvGet('feedSource', null);
  if (src === 'yt' && !onMirror) return 'audius';
  return src || (onMirror ? 'yt' : 'audius');
}

const regionName = (r) => {
  try { return new Intl.DisplayNames([navigator.language], { type: 'region' }).of(r); } catch { return r; }
};

function sourceButton(page, nav, src) {
  page.setActions([{ label: src === 'yt' ? t('youtube') : 'Audius', action: async (b) => {
    const { db } = await import('./db.js');
    const pick = async (v) => { await db.kvSet('feedSource', v); nav.refreshRoots(); };
    const region = await yt.getRegion();
    menu(b, [[
      { label: t('youtubeMusic'), icon: src === 'yt' ? 'check' : null, action: () => pick('yt') },
      { label: 'Audius', icon: src === 'audius' ? 'check' : null, action: () => pick('audius') },
    ], [
      src === 'yt' ? { label: t('regionOf', regionName(region)), icon: 'chevronRight', action: () => menu(b, [yt.REGIONS.map((r) => ({
        label: regionName(r), icon: r === region ? 'check' : null, action: async () => { await yt.setRegion(r); nav.refreshRoots(); },
      }))], { header: `<div class="menu-head"><div><div class="menu-head-t">${esc(t('region'))}</div></div></div>` }) } : null,
    ]]);
  } }]);
}

// One YouTube Music shelf: songs as a row grid, albums and playlists as cards.
function ytShelf(title, items, nav, { big = false, onSeeAll = null } = {}) {
  const songs = items.filter((x) => !x.kind);
  const colls = items.filter((x) => x.kind);
  if (songs.length >= colls.length) {
    const s = shelf(title, rowGrid(songs.slice(0, 20)), { onSeeAll });
    bindTracks(s, () => songs, { nav });
    return s;
  }
  const s = shelf(title, cards(colls, 'auto', big ? { big: true, sub: '' } : {}), { onSeeAll });
  if (big) s.querySelectorAll('.card').forEach((c, i) => { c.querySelector('.card-s').textContent = `${colls[i].kind === 'album' ? t('album') : t('playlist')} · ${colls[i].artist}`; });
  bindCards(s, nav, Object.fromEntries(colls.map((x) => [x.id, x])));
  return s;
}

async function homeYt(page, nav, recent) {
  const body = page.body;
  const heroSlot = h(`<section class="shelf">${skeletonShelf(2)}</section>`);
  body.appendChild(heroSlot);
  if (recent.length) {
    const s = shelf(t('recentlyPlayed'), cards(recent.slice(0, 15), 'track'), { onSeeAll: () => nav.push('history') });
    bindCards(s, nav, { tracks: recent });
    onLongPress(s, '.card', (c) => trackMenu(c, recent.find((x) => x.id === c.dataset.id), { nav }));
    body.appendChild(s);
  }
  const restSlot = h(`<section class="shelf">${skeletonShelf(3)}</section>`);
  body.appendChild(restSlot);
  await guarded(page, async () => {
    const shelves = await yt.home();
    // The first shelf of albums or playlists becomes the big "Top Picks" row.
    const heroAt = shelves.findIndex((s) => s.items.filter((x) => x.kind).length > s.items.length / 2);
    if (heroAt >= 0) heroSlot.replaceWith(ytShelf(shelves[heroAt].title, shelves[heroAt].items.filter((x) => x.kind).slice(0, 8), nav, { big: true }));
    else heroSlot.remove();
    restSlot.replaceWith(...shelves.filter((_, i) => i !== heroAt).map((s) => ytShelf(s.title, s.items, nav)));
  });
  body.appendChild(h(`<p class="footnote">${esc(t('ytCatalogNote'))}</p>`));
}

async function browseYt(page, nav) {
  const body = page.body;
  body.innerHTML = `<section class="shelf">${skeletonShelf(3)}</section><section class="shelf">${skeletonShelf(3)}</section>`;
  await guarded(page, async () => {
    const e = await yt.explore();
    body.replaceChildren();
    if (e.trending.songs.length) {
      body.appendChild(ytShelf(e.trending.title || t('trendingNow'), e.trending.songs, nav,
        { onSeeAll: e.trending.id ? () => nav.push('collection', { id: e.trending.id }) : null }));
    }
    if (e.newReleases.length) body.appendChild(ytShelf(t('newReleasesYt'), e.newReleases, nav));
    if (e.charts.length) body.appendChild(ytShelf(t('charts'), e.charts, nav));
    if (e.moods.length) {
      const g = shelf(t('moodsGenres'), `<div class="genre-grid">${e.moods.map((m, i) =>
        `<button class="genre" data-i="${i}" style="--hue:${GENRE_HUES[i % GENRE_HUES.length]}"><span>${esc(m.title)}</span></button>`).join('')}</div>`);
      g.addEventListener('click', (ev) => {
        const b = ev.target.closest('.genre');
        if (b) nav.push('ytMood', e.moods[+b.dataset.i]);
      });
      body.appendChild(g);
    }
  });
}

// A YouTube Music mood or genre: its playlists.
export async function ytMood(page, p, nav) {
  page.large(p.title);
  page.body.innerHTML = skeletonShelf(4);
  await guarded(page, async () => {
    const pls = await yt.mood(p.params);
    const g = h(`<div class="grid2 pad">${pls.map((x) => card(x, { kind: 'playlist' })).join('')}</div>`);
    bindCards(g, nav, Object.fromEntries(pls.map((x) => [x.id, x])));
    page.body.replaceChildren(g);
  });
}

// ---- Home ---------------------------------------------------------------------------------------

export async function home(page, _p, nav) {
  page.large(t('home'));
  const body = page.body;
  const recent = await lib.recentTracks(20);

  if (!navigator.onLine) {
    body.appendChild(offlineBanner());
    const dl = await lib.downloadedTracks();
    if (dl.length) {
      const s = shelf(t('downloaded'), `<div class="list">${dl.slice(0, 12).map((tr, i) => trackRow(tr, i)).join('')}</div>`, { onSeeAll: () => nav.push('downloads') });
      bindTracks(s, () => dl, { nav });
      body.appendChild(s);
      hydrateLocalArt(s);
    }
    return;
  }

  const src = await feedSource();
  sourceButton(page, nav, src);
  if (src === 'yt') return homeYt(page, nav, recent);

  // Hero: big "Top Picks" cards from trending playlists, Apple-style.
  const heroSlot = h(`<section class="shelf">${skeletonShelf(2)}</section>`);
  body.appendChild(heroSlot);

  if (recent.length) {
    const s = shelf(t('recentlyPlayed'), cards(recent.slice(0, 15), 'track'), { onSeeAll: () => nav.push('history') });
    bindCards(s, nav, { tracks: recent });
    onLongPress(s, '.card', (c) => trackMenu(c, recent.find((x) => x.id === c.dataset.id), { nav }));
    body.appendChild(s);
  }

  const trendSlot = h(`<section class="shelf">${skeletonShelf(3)}</section>`);
  const plSlot = h(`<section class="shelf">${skeletonShelf(3)}</section>`);
  const ugSlot = h(`<section class="shelf">${skeletonShelf(3)}</section>`);
  body.append(trendSlot, plSlot, ugSlot);

  await guarded(page, async () => {
    const [pls, trending, ug] = await Promise.all([api.trendingPlaylists('week'), api.trending(), api.underground()]);
    const lookup = Object.fromEntries(pls.map((p) => [p.id, p]));

    const hero = shelf(t('topPicks'), cards(pls.slice(0, 6), 'auto', { big: true, sub: '' }));
    hero.querySelectorAll('.card').forEach((c, i) => {
      const p = pls[i];
      c.querySelector('.card-s').textContent = `${p.kind === 'album' ? t('album') : t('playlist')} · ${p.artist}`;
    });
    bindCards(hero, nav, lookup);
    heroSlot.replaceWith(hero);

    const tr = shelf(t('trendingNow'), rowGrid(trending.slice(0, 20)), { onSeeAll: () => nav.push('chart', { title: t('trendingNow'), kind: 'trending' }) });
    bindTracks(tr, () => trending, { nav });
    trendSlot.replaceWith(tr);

    const pl = shelf(t('trendingPlaylists'), cards(pls.slice(6, 24), 'auto'));
    bindCards(pl, nav, lookup);
    plSlot.replaceWith(pl);

    const u = shelf(t('underground'), cards(ug.slice(0, 20), 'track'), { onSeeAll: () => nav.push('chart', { title: t('underground'), kind: 'underground' }) });
    bindCards(u, nav, { tracks: ug });
    onLongPress(u, '.card', (c) => trackMenu(c, ug.find((x) => x.id === c.dataset.id), { nav }));
    ugSlot.replaceWith(u);
  });

  body.appendChild(h(`<p class="footnote">${esc(t('catalogNote'))}</p>`));
}

// ---- New (browse) ------------------------------------------------------------------------------------

const GENRE_HUES = [262, 330, 14, 200, 160, 28, 350, 280, 190, 45, 220, 120, 95, 240, 300, 175, 5, 255, 345, 60];

export async function browse(page, _p, nav) {
  page.large(t('new'));
  const body = page.body;
  if (!navigator.onLine) { body.appendChild(offlineBanner()); return; }
  const src = await feedSource();
  sourceButton(page, nav, src);
  if (src === 'yt') return browseYt(page, nav);

  const monthSlot = h(`<section class="shelf">${skeletonShelf(3)}</section>`);
  const luckySlot = h(`<section class="shelf">${skeletonShelf(3)}</section>`);
  const allSlot = h(`<section class="shelf">${skeletonShelf(3)}</section>`);
  body.append(monthSlot);

  const genres = shelf(t('browseGenres'), `<div class="genre-grid">${GENRES.map((g, i) =>
    `<button class="genre" data-g="${esc(g)}" style="--hue:${GENRE_HUES[i % GENRE_HUES.length]}"><span>${esc(genreName(g))}</span></button>`).join('')}</div>`);
  genres.addEventListener('click', (e) => {
    const b = e.target.closest('.genre');
    if (b) nav.push('chart', { title: genreName(b.dataset.g), kind: 'genre', genre: b.dataset.g });
  });
  body.append(luckySlot, genres, allSlot);

  await guarded(page, async () => {
    const [month, lucky, all, plMonth] = await Promise.all([
      api.trending({ time: 'month' }), api.lucky(), api.trending({ time: 'allTime' }), api.trendingPlaylists('month'),
    ]);
    const m = shelf(t('topThisMonth'), rowGrid(month.slice(0, 20)), { onSeeAll: () => nav.push('chart', { title: t('topThisMonth'), kind: 'trending', time: 'month' }) });
    bindTracks(m, () => month, { nav });
    monthSlot.replaceWith(m);

    const l = shelf(t('mixedForYou'), cards(lucky.slice(0, 20), 'track'));
    bindCards(l, nav, { tracks: lucky });
    onLongPress(l, '.card', (c) => trackMenu(c, lucky.find((x) => x.id === c.dataset.id), { nav }));
    luckySlot.replaceWith(l);

    const lookup = Object.fromEntries(plMonth.map((p) => [p.id, p]));
    const a = shelf(t('allTime'), rowGrid(all.slice(0, 20)), { onSeeAll: () => nav.push('chart', { title: t('allTime'), kind: 'trending', time: 'allTime' }) });
    bindTracks(a, () => all, { nav });
    const pm = shelf(t('trendingPlaylists'), cards(plMonth.slice(0, 20), 'auto'));
    bindCards(pm, nav, lookup);
    allSlot.replaceWith(a);
    a.after(pm);
  });
}

// Chart: a numbered list of songs (trending, a genre, underground).
export async function chart(page, p, nav) {
  page.large(p.title);
  const body = page.body;
  body.innerHTML = skeletonRows(12);
  await guarded(page, async () => {
    const tracks = p.kind === 'underground' ? await api.underground()
      : p.kind === 'genre' ? await api.trending({ genre: p.genre, time: 'month' })
        : await api.trending({ time: p.time || 'week' });
    body.innerHTML = '';
    body.appendChild(playButtons(() => tracks));
    const list = h(`<div class="list numbered">${tracks.map((tr, i) => trackRow(tr, i, { num: true, showArt: true })).join('')}</div>`);
    bindTracks(list, () => tracks, { nav });
    body.appendChild(list);
  });
}

function playButtons(getTracks) {
  const el = h(`<div class="play-btns">
    <button class="pill tinted" data-a="play">${icon('play')}<span>${esc(t('play'))}</span></button>
    <button class="pill tinted" data-a="shuffle">${icon('shuffle')}<span>${esc(t('shuffle'))}</span></button>
  </div>`);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const tr = getTracks();
    if (!tr.length) return;
    P.playList(tr, 0, { shuffle: b.dataset.a === 'shuffle' });
  });
  return el;
}

// ---- Collection (remote album / playlist) ----------------------------------------------------------------

export async function collection(page, p, nav) {
  if (String(p.id).startsWith('bv:')) return biliAlbum(page, { bvid: p.id.slice(3), item: p.item }, nav);
  if (String(p.id).startsWith('yta:')) return ytCollection(page, { kind: 'album', id: p.id.slice(4), item: p.item }, nav);
  if (String(p.id).startsWith('ytp:')) return ytCollection(page, { kind: 'playlist', id: p.id.slice(4), item: p.item }, nav);
  const body = page.body;
  page.compact(p.item?.title || '');
  body.innerHTML = `<div class="detail-hero">${skeletonShelf(1)}</div>${skeletonRows(8)}`;
  await guarded(page, async () => {
    const [item, tracks] = await Promise.all([p.item ? Promise.resolve(p.item) : api.playlist(p.id), api.playlistTracks(p.id)]);
    page.setTitle(item.title);
    const key = `pl:${item.id}`;
    const total = tracks.reduce((s, x) => s + x.duration, 0);
    body.innerHTML = '';
    const hero = h(`<header class="detail-hero">
      ${art(item.art, 'l', { cls: 'hero-art' })}
      <h1 class="hero-title">${esc(item.title)}</h1>
      <button class="hero-artist accent">${esc(item.artist)}</button>
      <div class="hero-meta">${esc([item.kind === 'album' ? t('album') : t('playlist'), year(item.released)].filter(Boolean).join(' · '))}</div>
    </header>`);
    hero.querySelector('.hero-artist').addEventListener('click', () => nav.push('artist', { id: item.artistId, name: item.artist }));
    body.append(hero, playButtons(() => tracks));
    if (item.desc) body.appendChild(h(`<p class="hero-desc">${esc(item.desc)}</p>`));
    const isAlbum = item.kind === 'album';
    const list = h(`<div class="list ${isAlbum ? 'numbered' : ''}">${tracks.map((tr, i) => trackRow(tr, i, { num: isAlbum, showArt: !isAlbum, sub: isAlbum ? (tr.artist === item.artist ? '' : tr.artist) : null })).join('')}</div>`);
    bindTracks(list, () => tracks, { nav });
    body.append(list, h(`<p class="list-foot">${esc(t('songsN', tracks.length))}, ${esc(fmtTotal(total))}</p>`));

    const saveBtn = () => lib.isSaved(key) ? 'downloaded' : 'plus';
    page.setActions([
      { icon: saveBtn(), id: 'save', action: async (b) => {
        const on = await lib.toggleSaved(key, item);
        b.innerHTML = icon(on ? 'downloaded' : 'plus');
        toast(on ? t('addToLibrary') : t('removeFromLibrary'), on ? 'downloaded' : 'minusCircle');
      } },
      { icon: 'more', action: (b) => menu(b, [[
        { label: t('playNext'), icon: 'playNext', action: () => P.playNext(tracks) },
        { label: t('playLast'), icon: 'playLast', action: () => P.playLater(tracks) },
      ], [
        { label: t('addToPlaylist'), icon: 'addToList', action: () => addToPlaylistSheet(tracks) },
        { label: t('download'), icon: 'download', action: () => { tracks.forEach((x) => lib.download(x)); toast(t('downloading'), 'download'); } },
      ]]) },
    ]);
  });
}

// ---- Artist ---------------------------------------------------------------------------------------------

// The artist header: full-bleed photo, name, play button, then a line with
// the audience and a Follow button (followed artists show in Library).
function artistHead(page, a, audience, play) {
  const key = `ar:${a.id}`;
  const hero = h(`<header class="artist-hero">
      ${art(a.art, 'l', { cls: 'artist-img', ph: 'person' })}
      <div class="artist-shade"></div>
      <div class="artist-name-row">
        <h1>${esc(a.name)}</h1>
        <button class="play-fab" aria-label="${esc(t('play'))}">${icon('play')}</button>
      </div>
    </header>`);
  hero.querySelector('.play-fab').addEventListener('click', play);
  page.body.appendChild(hero);
  page.watchHero(hero);
  const meta = h(`<div class="artist-meta"><span>${esc(audience)}</span>
      <button class="pill small ${lib.isSaved(key) ? 'on' : ''}">${esc(lib.isSaved(key) ? t('following') : t('follow'))}</button></div>`);
  const fb = meta.querySelector('button');
  fb.addEventListener('click', async () => {
    const on = await lib.toggleSaved(key, a);
    fb.classList.toggle('on', on);
    fb.textContent = on ? t('following') : t('follow');
  });
  page.body.appendChild(meta);
}

const bioShelf = (text, dim = '') => h(`<section class="shelf"><header class="shelf-head"><h2>${esc(t('about'))}</h2></header><p class="bio">${esc(text)}</p>${dim ? `<p class="bio dim">${esc(dim)}</p>` : ''}</section>`);

export async function artist(page, p, nav) {
  if (String(p.id).startsWith('ytc:')) return ytArtist(page, p, nav);
  if (String(p.id).startsWith('bu:')) return biliArtist(page, p, nav);
  const body = page.body;
  page.compact(p.name || '', { overlay: true });
  body.innerHTML = `<div class="artist-hero skel"></div>${skeletonRows(5)}`;
  await guarded(page, async () => {
    const [a, top, albums, playlists, related] = await Promise.all([
      api.artist(p.id), api.artistTracks(p.id, 'plays'), api.artistAlbums(p.id), api.artistPlaylists(p.id), api.related(p.id),
    ]);
    page.setTitle(a.name);
    body.innerHTML = '';
    artistHead(page, a, `${fmtCount(a.followers)} ${t('followers')}`, () => P.playList(top, 0));

    if (top.length) {
      const s = shelf(t('topSongs'), rowGrid(top.slice(0, 20)), { onSeeAll: () => nav.push('trackList', { title: `${a.name} · ${t('topSongs')}`, tracks: top }) });
      bindTracks(s, () => top, { nav });
      body.appendChild(s);
    }
    const lookup = Object.fromEntries([...albums, ...playlists].map((x) => [x.id, x]));
    if (albums.length) {
      const s = shelf(t('albums'), cards(albums, 'album', { sub: '' }));
      s.querySelectorAll('.card-s').forEach((el, i) => { el.textContent = year(albums[i].released); });
      bindCards(s, nav, lookup);
      body.appendChild(s);
    }
    if (playlists.length) {
      const s = shelf(t('playlists'), cards(playlists, 'playlist', { sub: '' }));
      bindCards(s, nav, lookup);
      body.appendChild(s);
    }
    const latest = [...top].sort((x, y) => new Date(y.released) - new Date(x.released)).slice(0, 10);
    if (latest.length > 3) {
      const s = shelf(t('latest'), cards(latest, 'track', { sub: '' }));
      s.querySelectorAll('.card-s').forEach((el, i) => { el.textContent = year(latest[i].released); });
      bindCards(s, nav, { tracks: latest });
      body.appendChild(s);
    }
    if (related.length) {
      const s = shelf(t('similarArtists'), cards(related, 'artist'));
      bindCards(s, nav);
      body.appendChild(s);
    }
    if (a.bio) body.appendChild(bioShelf(a.bio, a.location));
  });
}

// ---- YouTube Music artist ---------------------------------------------------------------------

async function ytArtist(page, p, nav) {
  const body = page.body;
  page.compact(p.name || '', { overlay: true });
  body.innerHTML = `<div class="artist-hero skel"></div>${skeletonRows(5)}`;
  await guarded(page, async () => {
    const d = await yt.artist(p.id.slice(4));
    const a = d.artist;
    page.setTitle(a.name);
    body.innerHTML = '';
    const playAll = async () => {
      // The artist's full song list when YouTube offers one, else the top five.
      let tracks = d.songs;
      if (d.songsPlaylistId) try { tracks = (await yt.playlist(d.songsPlaylistId.slice(4))).tracks; } catch { /* top songs */ }
      P.playList(tracks, 0);
    };
    artistHead(page, a, [a.followers && `${a.followers} ${t('subscribers')}`, d.listeners].filter(Boolean).join(' · '), playAll);

    if (d.songs.length) {
      const s = shelf(t('topSongs'), rowGrid(d.songs), {
        onSeeAll: d.songsPlaylistId ? () => nav.push('collection', { id: d.songsPlaylistId }) : null,
      });
      bindTracks(s, () => d.songs, { nav });
      body.appendChild(s);
    }
    const collections = (title, items) => {
      if (!items.length) return;
      const s = shelf(title, cards(items, 'album', { sub: '' }));
      s.querySelectorAll('.card-s').forEach((el, i) => { el.textContent = items[i].year || items[i].type || ''; });
      bindCards(s, nav, Object.fromEntries(items.map((x) => [x.id, x])));
      body.appendChild(s);
    };
    collections(t('albums'), d.albums);
    collections(t('singlesEps'), d.singles);
    if (d.videos.length) {
      const s = shelf(t('musicVideos'), cards(d.videos, 'track', { sub: '' }));
      bindCards(s, nav, { tracks: d.videos });
      body.appendChild(s);
    }
    if (d.playlists.length) {
      const s = shelf(t('featuredOn'), cards(d.playlists, 'playlist', { sub: '' }));
      bindCards(s, nav, Object.fromEntries(d.playlists.map((x) => [x.id, x])));
      body.appendChild(s);
    }
    if (d.related.length) {
      const s = shelf(t('similarArtists'), cards(d.related, 'artist'));
      bindCards(s, nav);
      body.appendChild(s);
    }
    if (d.description) body.appendChild(bioShelf(d.description));
  });
}

// ---- Bilibili uploader (UP主) as an artist -------------------------------------------------------

async function biliArtist(page, p, nav) {
  const body = page.body;
  page.compact(p.name || '', { overlay: true });
  body.innerHTML = `<div class="artist-hero skel"></div>${skeletonRows(5)}`;
  await guarded(page, async () => {
    const d = await bili.space(p.id.slice(3));
    const a = d.artist;
    page.setTitle(a.name);
    body.innerHTML = '';
    const popular = [...d.videos].sort((x, y) => y.plays - x.plays);
    const playVideos = async (videos) => {
      // Each video's first part, in order; multi-part videos stay albums.
      const views = await Promise.all(videos.slice(0, 20).map((v) => bili.view(v.bvid).catch(() => null)));
      const tracks = views.filter(Boolean).map((x) => x.tracks[0]);
      if (tracks.length) P.playList(tracks, 0); else failToast();
    };
    artistHead(page, a, `${fmtCount(a.followers)} ${t('followers')} · ${t('videosN', a.count)}`, () => playVideos(popular));

    if (popular.length) {
      body.append(h(`<header class="shelf-head"><h2>${esc(t('popular'))}</h2></header>`), biliVideoList(popular.slice(0, 8), nav, { author: false }));
    }
    if (d.videos.length) {
      body.append(h(`<header class="shelf-head"><h2>${esc(t('latestVideos'))}</h2></header>`), biliVideoList(d.videos, nav, { author: false }));
    }
    if (d.sign) body.appendChild(bioShelf(d.sign));
  });
}

export async function trackList(page, p, nav) {
  page.large(p.title);
  const tracks = p.tracks;
  page.body.appendChild(playButtons(() => tracks));
  const list = h(`<div class="list">${tracks.map((tr, i) => trackRow(tr, i)).join('')}</div>`);
  bindTracks(list, () => tracks, { nav });
  page.body.appendChild(list);
}

// ---- Library ----------------------------------------------------------------------------------------------

export async function library(page, _p, nav) {
  page.large(t('library'));
  page.setActions([
    { icon: 'plus', action: () => newPlaylistSheet([], (pl) => nav.push('localPlaylist', { id: pl.id })) },
    { icon: 'person', action: (b) => {
      const u = currentUser();
      const xf = P.getCrossfade();
      const fadeLabel = (n) => (n ? t('secondsN', n) : t('off'));
      menu(b, [[{ label: t('crossfadeOf', fadeLabel(xf)), icon: 'chevronRight', action: () => menu(b, [[0, 3, 6, 9, 12].map((n) => ({
        label: fadeLabel(n), icon: n === xf ? 'check' : null, action: () => P.setCrossfade(n),
      }))], { header: `<div class="menu-head"><div><div class="menu-head-t">${esc(t('crossfade'))}</div></div></div>` }) }],
      [{ label: t('signOut'), icon: 'close', destructive: true, action: () => signOut() }]], {
        header: `<div class="menu-head">${u?.avatar ? `<img class="avatar" src="${esc(u.avatar)}" alt="">` : ''}<div><div class="menu-head-t">${esc(u?.name || '')}</div><div class="menu-head-s">@${esc(u?.login || '')}</div></div></div>`,
      });
    } },
  ]);
  const body = page.body;

  const render = async () => {
    const [recent, pls, savedPl, artists] = await Promise.all([
      lib.recentTracks(12), lib.playlistsAll(), lib.savedOf('pl:'), lib.savedOf('ar:'),
    ]);
    const albums = savedPl.filter((x) => x.kind === 'album');
    const remotePls = savedPl.filter((x) => x.kind !== 'album');
    const nav_ = h(`<div class="list inset lib-nav"></div>`);
    const entries = [
      ['playlists', 'playlist', t('playlists'), 'libPlaylists'],
      ['artists', 'person', t('artists'), 'libArtists'],
      ['albums', 'album', t('albums'), 'libAlbums'],
      ['songs', 'note', t('songs'), 'libSongs'],
      ['downloaded', 'downloaded', t('downloaded'), 'downloads'],
    ];
    for (const [, ic, label, view] of entries) {
      const r = h(`<button class="row nav-row"><span class="nav-ic">${icon(ic)}</span><div class="row-main"><div class="row-title">${esc(label)}</div></div>${icon('chevronRight', 'chev')}</button>`);
      r.addEventListener('click', () => nav.push(view));
      nav_.appendChild(r);
    }
    const frag = document.createDocumentFragment();
    frag.appendChild(nav_);

    // Recently added: playlists, saved collections and liked songs, newest first.
    const liked = await lib.likedTracks();
    const recentItems = [
      ...pls.map((p) => ({ kind: 'local', id: p.id, title: p.name, sub: t('playlist'), t: p.updated, p })),
      ...savedPl.map((x) => ({ kind: x.kind, id: x.id, title: x.title, sub: x.artist, t: 0, art: x.art, item: x })),
      ...liked.slice(0, 12).map((x) => ({ kind: 'track', id: x.id, title: x.title, sub: x.artist, t: x.likedAt, art: x.art })),
    ].slice(0, 24);

    if (!recentItems.length && !recent.length && !artists.length) {
      frag.appendChild(emptyState('library', t('emptyLibrary'), t('emptyLibraryHint')));
    } else {
      if (recentItems.length) {
        const fav = { kind: 'fav', id: 'fav', title: t('favorites'), sub: t('songsN', liked.length) };
        const items = liked.length ? [fav, ...recentItems] : recentItems;
        const grid = h(`<section class="shelf"><header class="shelf-head"><h2>${esc(t('recentlyAdded'))}</h2></header><div class="grid2"></div></section>`);
        const g = grid.querySelector('.grid2');
        await Promise.all(items.filter((x) => x.kind === 'local').map(async (x) => { x.p.coverArts = await coverArts(x.p); }));
        for (const it of items) {
          const cover = it.kind === 'fav' ? `<div class="art fav-cover">${icon('heartFill')}</div>`
            : it.kind === 'local' ? playlistCover(it.p, null, 'm')
              : art(it.art, 'm', { id: it.kind === 'track' ? it.id : null });
          const c = h(`<button class="card grid-card" data-kind="${it.kind}" data-id="${esc(it.id)}">${cover}<div class="card-t">${esc(it.title)}</div><div class="card-s">${esc(it.sub)}</div></button>`);
          c.addEventListener('click', () => {
            if (it.kind === 'fav') nav.push('favorites');
            else if (it.kind === 'local') nav.push('localPlaylist', { id: it.id });
            else if (it.kind === 'track') { const i = liked.findIndex((x) => x.id === it.id); P.playList(liked, i); }
            else nav.push('collection', { id: it.id, item: it.item });
          });
          g.appendChild(c);
        }
        frag.appendChild(grid);
      }
      if (recent.length) {
        const s = shelf(t('recentlyPlayed'), cards(recent, 'track'), { onSeeAll: () => nav.push('history') });
        bindCards(s, nav, { tracks: recent });
        frag.appendChild(s);
      }
    }
    body.replaceChildren(frag);
    if (!navigator.onLine) hydrateLocalArt(body);
  };
  await render();
  const onChange = () => render();
  lib.bus.addEventListener('change', onChange);
  return () => lib.bus.removeEventListener('change', onChange);
}

async function coverArts(p) {
  const tr = await lib.tracksByIds(p.trackIds.slice(0, 8));
  const seen = new Set();
  return tr.map((x) => x.art).filter((a) => a && !seen.has(a.s) && seen.add(a.s)).slice(0, 4);
}

// Generic library list page driven by a loader; refreshes on library changes.
function libList(titleKey, loader, { emptyIc, emptyT, emptyH, sortable = true } = {}) {
  return async (page, _p, nav) => {
    page.large(t(titleKey));
    let tracks = [];
    const render = async () => {
      tracks = await loader();
      const frag = document.createDocumentFragment();
      if (!tracks.length) {
        frag.appendChild(emptyState(emptyIc, emptyT, emptyH));
      } else {
        frag.appendChild(playButtons(() => tracks));
        const list = h(`<div class="list">${tracks.map((tr, i) => trackRow(tr, i)).join('')}</div>`);
        bindTracks(list, () => tracks, { nav });
        frag.appendChild(list);
        frag.appendChild(h(`<p class="list-foot">${esc(t('songsN', tracks.length))}, ${esc(fmtTotal(tracks.reduce((s, x) => s + x.duration, 0)))}</p>`));
      }
      page.body.replaceChildren(frag);
      if (!navigator.onLine) hydrateLocalArt(page.body);
    };
    await render();
    const on = () => render();
    lib.bus.addEventListener('change', on);
    return () => lib.bus.removeEventListener('change', on);
  };
}

export const libSongs = libList('songs', lib.librarySongs, { emptyIc: 'note', emptyT: t('emptyLibrary'), emptyH: t('emptyLibraryHint') });
export const favorites = libList('favorites', lib.likedTracks, { emptyIc: 'heart', emptyT: t('emptyLibrary'), emptyH: t('emptyLibraryHint') });
export const history = libList('recentlyPlayed', () => lib.recentTracks(60), { emptyIc: 'clock', emptyT: t('emptyLibrary'), emptyH: t('emptyLibraryHint') });

export async function downloads(page, p, nav) {
  const cleanup = await libList('downloaded', lib.downloadedTracks, { emptyIc: 'download', emptyT: t('emptyDownloads'), emptyH: t('emptyDownloadsHint') })(page, p, nav);
  const used = await lib.storageUsed();
  if (used) page.body.appendChild(h(`<p class="list-foot">${esc(t('storage', fmtBytes(used)))}</p>`));
  return cleanup;
}

export async function libPlaylists(page, _p, nav) {
  page.large(t('playlists'));
  page.setActions([{ icon: 'plus', action: () => newPlaylistSheet([], (pl) => nav.push('localPlaylist', { id: pl.id })) }]);
  const render = async () => {
    const [pls, saved, liked] = await Promise.all([lib.playlistsAll(), lib.savedOf('pl:'), lib.likedTracks()]);
    const remote = saved.filter((x) => x.kind !== 'album');
    await Promise.all(pls.map(async (p) => { p.coverArts = await coverArts(p); }));
    const list = h(`<div class="list big-rows"></div>`);
    const add = h(`<button class="row action-row"><div class="row-art"><div class="art tile-plus">${icon('plus')}</div></div><div class="row-main"><div class="row-title accent">${esc(t('newPlaylistDots'))}</div></div></button>`);
    add.addEventListener('click', () => newPlaylistSheet([], (pl) => nav.push('localPlaylist', { id: pl.id })));
    list.appendChild(add);
    if (liked.length) {
      const r = h(`<button class="row"><div class="row-art"><div class="art fav-cover">${icon('heartFill')}</div></div><div class="row-main"><div class="row-title">${esc(t('favorites'))}</div><div class="row-sub">${esc(t('songsN', liked.length))}</div></div>${icon('chevronRight', 'chev')}</button>`);
      r.addEventListener('click', () => nav.push('favorites'));
      list.appendChild(r);
    }
    for (const p of pls) {
      const r = h(`<button class="row"><div class="row-art">${playlistCover(p)}</div><div class="row-main"><div class="row-title">${esc(p.name)}</div><div class="row-sub">${esc(t('songsN', p.trackIds.length))}</div></div>${icon('chevronRight', 'chev')}</button>`);
      r.addEventListener('click', () => nav.push('localPlaylist', { id: p.id }));
      list.appendChild(r);
    }
    for (const x of remote) {
      const r = h(`<button class="row"><div class="row-art">${art(x.art, 's')}</div><div class="row-main"><div class="row-title">${esc(x.title)}</div><div class="row-sub">${esc(x.artist)}</div></div>${icon('chevronRight', 'chev')}</button>`);
      r.addEventListener('click', () => nav.push('collection', { id: x.id, item: x }));
      list.appendChild(r);
    }
    page.body.replaceChildren(list);
  };
  await render();
  const on = () => render();
  lib.bus.addEventListener('change', on);
  return () => lib.bus.removeEventListener('change', on);
}

export async function libAlbums(page, _p, nav) {
  page.large(t('albums'));
  const render = async () => {
    const albums = (await lib.savedOf('pl:')).filter((x) => x.kind === 'album');
    if (!albums.length) return page.body.replaceChildren(emptyState('album', t('emptyLibrary'), t('emptyLibraryHint')));
    const g = h(`<div class="grid2 pad">${albums.map((a) => card(a, { kind: 'album' })).join('')}</div>`);
    bindCards(g, nav, Object.fromEntries(albums.map((a) => [a.id, a])));
    page.body.replaceChildren(g);
  };
  await render();
  const on = () => render();
  lib.bus.addEventListener('change', on);
  return () => lib.bus.removeEventListener('change', on);
}

export async function libArtists(page, _p, nav) {
  page.large(t('artists'));
  const render = async () => {
    const artists = await lib.savedOf('ar:');
    if (!artists.length) return page.body.replaceChildren(emptyState('person', t('emptyLibrary'), t('emptyLibraryHint')));
    const list = h(`<div class="list">${artists.map((a) => `<button class="row artist-row" data-id="${esc(a.id)}"><div class="row-art">${art(a.art, 's', { round: true, ph: 'person' })}</div><div class="row-main"><div class="row-title">${esc(a.name)}</div></div>${icon('chevronRight', 'chev')}</button>`).join('')}</div>`);
    list.addEventListener('click', (e) => {
      const r = e.target.closest('.row');
      if (r) nav.push('artist', { id: r.dataset.id, name: r.querySelector('.row-title').textContent });
    });
    page.body.replaceChildren(list);
  };
  await render();
  const on = () => render();
  lib.bus.addEventListener('change', on);
  return () => lib.bus.removeEventListener('change', on);
}

// ---- Local playlist (editable) ------------------------------------------------------------------------------

export async function localPlaylist(page, p, nav) {
  page.compact('');
  let pl, tracks = [], editing = false;

  const render = async () => {
    pl = (await lib.playlistsAll()).find((x) => x.id === p.id);
    if (!pl) { nav.pop(); return; }
    page.setTitle(pl.name);
    tracks = await lib.tracksByIds(pl.trackIds);
    pl.coverArts = await coverArts(pl);
    const total = tracks.reduce((s, x) => s + x.duration, 0);
    const frag = document.createDocumentFragment();
    const hero = h(`<header class="detail-hero">
      <div class="hero-art">${playlistCover(pl, null, 'l')}</div>
      <h1 class="hero-title">${esc(pl.name)}</h1>
      ${pl.desc ? `<div class="hero-note">${esc(pl.desc)}</div>` : ''}
    </header>`);
    frag.append(hero, playButtons(() => tracks));
    if (!tracks.length) {
      frag.appendChild(emptyState('playlist', t('emptyPlaylist'), t('emptyPlaylistHint')));
    } else {
      const list = h(`<div class="list ${editing ? 'editing' : ''}">${tracks.map((tr, i) => trackRow(tr, i, { editable: editing })).join('')}</div>`);
      if (editing) bindEditing(list); else bindTracks(list, () => tracks, { nav });
      frag.append(list, h(`<p class="list-foot">${esc(t('songsN', tracks.length))}, ${esc(fmtTotal(total))}</p>`));
    }
    page.body.replaceChildren(frag);
    if (!navigator.onLine) hydrateLocalArt(page.body);
    setActions();
  };

  const bindEditing = (list) => {
    list.addEventListener('click', async (e) => {
      const rm = e.target.closest('[data-act="remove"]');
      if (!rm) return;
      const i = +rm.closest('.row').dataset.i;
      pl.trackIds.splice(i, 1);
      await lib.updatePlaylist(pl.id, { trackIds: pl.trackIds });
    });
    reorderable(list, async (from, to) => {
      const [id] = pl.trackIds.splice(from, 1);
      pl.trackIds.splice(to, 0, id);
      await lib.updatePlaylist(pl.id, { trackIds: pl.trackIds });
    });
  };

  const setActions = () => page.setActions(editing
    ? [{ label: t('done'), primary: true, action: () => { editing = false; render(); } }]
    : [{ icon: 'more', action: (b) => menu(b, [[
      { label: t('edit'), icon: 'edit', action: () => { editing = true; render(); } },
      { label: t('playNext'), icon: 'playNext', action: () => P.playNext(tracks) },
      { label: t('download'), icon: 'download', action: () => { tracks.forEach((x) => lib.download(x)); toast(t('downloading'), 'download'); } },
    ], [
      { label: t('editPlaylist'), icon: 'edit', action: () => renameSheet() },
      { label: t('deletePlaylist'), icon: 'trash', destructive: true, action: async () => { await lib.deletePlaylist(pl.id); nav.pop(); } },
    ]]) }]);

  const renameSheet = () => {
    let name, desc;
    sheet({
      title: t('editPlaylist'),
      left: { label: t('cancel'), action: (c) => c() },
      right: { label: t('done'), primary: true, action: async (c) => { await lib.updatePlaylist(pl.id, { name: name.value.trim() || pl.name, desc: desc.value }); c(); } },
      body: (b) => {
        b.appendChild(h(`<div class="new-pl"><input class="field big" value="${esc(pl.name)}" maxlength="80"><textarea class="field" rows="3" maxlength="300">${esc(pl.desc || '')}</textarea></div>`));
        name = b.querySelector('input'); desc = b.querySelector('textarea');
      },
    });
  };

  await render();
  const on = () => render();
  lib.bus.addEventListener('change', on);
  return () => lib.bus.removeEventListener('change', on);
}

// Drag-to-reorder rows by their grip handle (pointer events, works with touch).
export function reorderable(list, onMove) {
  let drag = null;
  list.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('[data-act="grip"]');
    if (!grip) return;
    e.preventDefault();
    const row = grip.closest('.row');
    const rows = [...list.querySelectorAll('.row')];
    const rh = row.offsetHeight;
    drag = { row, rows, from: rows.indexOf(row), to: rows.indexOf(row), y0: e.clientY, rh };
    row.classList.add('dragging');
    grip.setPointerCapture(e.pointerId);
  });
  list.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dy = e.clientY - drag.y0;
    drag.row.style.transform = `translateY(${dy}px)`;
    const to = Math.max(0, Math.min(drag.rows.length - 1, drag.from + Math.round(dy / drag.rh)));
    drag.to = to;
    drag.rows.forEach((r, i) => {
      if (r === drag.row) return;
      let shift = 0;
      if (drag.from < to && i > drag.from && i <= to) shift = -drag.rh;
      if (drag.from > to && i < drag.from && i >= to) shift = drag.rh;
      r.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  });
  const end = () => {
    if (!drag) return;
    const { from, to, rows } = drag;
    rows.forEach((r) => { r.style.transform = ''; r.classList.remove('dragging'); });
    drag = null;
    if (from !== to) onMove(from, to);
  };
  list.addEventListener('pointerup', end);
  list.addEventListener('pointercancel', end);
}

// ---- Search -------------------------------------------------------------------------------------------------

export async function search(page, _p, nav) {
  page.large(t('search'));
  const body = page.body;
  const bar = h(`<div class="searchbar"><div class="search-field">${icon('search')}<input type="search" placeholder="${esc(t('searchPlaceholder'))}" autocomplete="off" autocorrect="off" enterkeyhint="search"><button class="search-clear" hidden>${icon('close')}</button></div>
    <div class="segmented" role="tablist"><button data-src="audius">Audius</button><button data-src="yt">${esc(t('youtube'))}</button><button data-src="bili">${esc(t('bilibili'))}</button><i class="seg-thumb"></i></div></div>`);
  const { db } = await import('./db.js');
  let source = await db.kvGet('searchSource', 'audius');
  const seg = bar.querySelector('.segmented');
  const syncSeg = () => {
    seg.dataset.on = source;
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.src === source));
    bar.querySelector('input').placeholder = t({ bili: 'searchBiliPlaceholder', yt: 'searchYtPlaceholder' }[source] || 'searchPlaceholder');
  };
  syncSeg();
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.dataset.src === source) return;
    source = b.dataset.src; db.kvSet('searchSource', source); syncSeg(); run();
  });
  const results = h(`<div class="search-results"></div>`);
  page.header.appendChild(bar);
  body.appendChild(results);
  const input = bar.querySelector('input');
  const clear = bar.querySelector('.search-clear');

  const recents = async () => (await import('./db.js')).db.kvGet('searches', []);
  const pushRecent = async (q) => {
    const { db } = await import('./db.js');
    const list = (await db.kvGet('searches', [])).filter((x) => x.toLowerCase() !== q.toLowerCase());
    await db.kvSet('searches', [q, ...list].slice(0, 12));
  };

  const idle = async () => {
    const rs = await recents();
    const frag = document.createDocumentFragment();
    if (rs.length) {
      const s = h(`<section class="shelf"><header class="shelf-head"><h2>${esc(t('recentSearches'))}</h2><button class="link accent">${esc(t('clear'))}</button></header>
        <div class="list">${rs.map((q) => `<button class="row recent-q" data-q="${esc(q)}">${icon('search', 'dim')}<div class="row-main"><div class="row-title">${esc(q)}</div></div></button>`).join('')}</div></section>`);
      s.querySelector('.link').addEventListener('click', async () => { (await import('./db.js')).db.kvSet('searches', []); idle(); });
      s.addEventListener('click', (e) => { const r = e.target.closest('.recent-q'); if (r) { input.value = r.dataset.q; run(); } });
      frag.appendChild(s);
    }
    const g = shelf(t('browseGenres'), `<div class="genre-grid">${GENRES.map((x, i) =>
      `<button class="genre" data-g="${esc(x)}" style="--hue:${GENRE_HUES[i % GENRE_HUES.length]}"><span>${esc(genreName(x))}</span></button>`).join('')}</div>`);
    g.addEventListener('click', (e) => {
      const b = e.target.closest('.genre');
      if (b) nav.push('chart', { title: genreName(b.dataset.g), kind: 'genre', genre: b.dataset.g });
    });
    frag.appendChild(g);
    results.replaceChildren(frag);
  };

  let seq = 0, timer;
  const run = async () => {
    const q = input.value.trim();
    clear.hidden = !q;
    if (!q) return idle();
    const my = ++seq;
    if (!navigator.onLine) { results.replaceChildren(offlineBanner()); return; }
    results.innerHTML = skeletonRows(6);
    if (source === 'bili') return runBili(q, my);
    if (source === 'yt') return runYt(q, my);
    let r;
    try { r = await api.search(q); } catch { if (my === seq) results.replaceChildren(errorState(run)); return; }
    if (my !== seq) return;
    const frag = document.createDocumentFragment();
    if (!r.tracks.length && !r.artists.length && !r.playlists.length) {
      frag.appendChild(emptyState('search', t('noResults'), t('noResultsFor', q)));
      return results.replaceChildren(frag);
    }
    // Top results: best artist, then songs, then collections, Apple-style.
    const top = h(`<div class="list"></div>`);
    if (r.artists[0]) {
      const a = r.artists[0];
      const row = h(`<button class="row artist-row"><div class="row-art">${art(a.art, 's', { round: true, ph: 'person' })}</div><div class="row-main"><div class="row-title">${esc(a.name)}</div><div class="row-sub">${esc(t('artist'))}</div></div>${icon('chevronRight', 'chev')}</button>`);
      row.addEventListener('click', () => { pushRecent(q); nav.push('artist', { id: a.id, name: a.name }); });
      top.appendChild(row);
    }
    const songs = r.tracks;
    const songList = h(`<div class="list">${songs.slice(0, 8).map((tr, i) => trackRow(tr, i, { sub: `${t('song')} · ${tr.artist}` })).join('')}</div>`);
    bindTracks(songList, () => songs, { nav });
    songList.addEventListener('click', () => pushRecent(q));
    frag.append(h(`<header class="shelf-head"><h2>${esc(t('topResults'))}</h2></header>`), top, songList);

    if (r.playlists.length) {
      const s = shelf(`${t('albums')} & ${t('playlists')}`, cards(r.playlists, 'auto'));
      bindCards(s, nav, Object.fromEntries(r.playlists.map((x) => [x.id, x])));
      frag.appendChild(s);
    }
    if (r.artists.length > 1) {
      const s = shelf(t('artists'), cards(r.artists, 'artist'));
      bindCards(s, nav);
      frag.appendChild(s);
    }
    if (songs.length > 8) {
      const s = shelf(t('songs'), `<div class="list">${songs.slice(8).map((tr, i) => trackRow(tr, i + 8)).join('')}</div>`);
      bindTracks(s, () => songs, { nav });
      frag.appendChild(s);
    }
    results.replaceChildren(frag);
  };

  // YouTube Music search: songs, then albums.
  const runYt = async (q, my) => {
    let r;
    try { r = await yt.search(q); } catch (e) { if (my === seq) results.replaceChildren(errorState(run, e)); return; }
    if (my !== seq) return;
    if (!r.songs.length && !r.albums.length && !r.artists.length) return results.replaceChildren(emptyState('search', t('noResults'), t('noResultsFor', q)));
    const frag = document.createDocumentFragment();
    if (r.artists[0]) {
      const a = r.artists[0];
      const row = h(`<button class="row artist-row"><div class="row-art">${art(a.art, 's', { round: true, ph: 'person' })}</div><div class="row-main"><div class="row-title">${esc(a.name)}</div><div class="row-sub">${esc(t('artist'))}</div></div>${icon('chevronRight', 'chev')}</button>`);
      row.addEventListener('click', () => { pushRecent(q); nav.push('artist', { id: a.id, name: a.name }); });
      frag.append(h(`<div class="list"></div>`));
      frag.lastChild.appendChild(row);
    }
    if (r.songs.length) {
      const list = h(`<div class="list">${r.songs.map((tr, i) => trackRow(tr, i, { sub: [tr.artist, tr.album].filter(Boolean).join(' · ') })).join('')}</div>`);
      bindTracks(list, () => r.songs, { nav });
      list.addEventListener('click', () => pushRecent(q));
      frag.append(h(`<header class="shelf-head"><h2>${esc(t('songs'))}</h2></header>`), list);
    }
    if (r.albums.length) {
      const s = shelf(t('albums'), cards(r.albums, 'album'));
      bindCards(s, nav, Object.fromEntries(r.albums.map((x) => [x.id, x])));
      s.addEventListener('click', () => pushRecent(q));
      frag.appendChild(s);
    }
    if (r.artists.length > 1) {
      const s = shelf(t('artists'), cards(r.artists, 'artist'));
      bindCards(s, nav);
      s.addEventListener('click', () => pushRecent(q));
      frag.appendChild(s);
    }
    results.replaceChildren(frag);
  };

  // Bilibili search: videos as rows; a multi-part video opens as an album.
  const runBili = async (q, my) => {
    let list;
    try { list = await bili.search(q); } catch (e) { if (my === seq) results.replaceChildren(errorState(run, e)); return; }
    if (my !== seq) return;
    if (!list.length) return results.replaceChildren(emptyState('search', t('noResults'), t('noResultsFor', q)));
    const el = biliVideoList(list, nav, { onTap: () => pushRecent(q) });
    results.replaceChildren(h(`<header class="shelf-head"><h2>${esc(t('bilibili'))}</h2></header>`), el);
  };

  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, source === 'audius' ? 300 : 550); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { input.blur(); clearTimeout(timer); run(); const q = input.value.trim(); if (q) pushRecent(q); } });
  clear.addEventListener('click', () => { input.value = ''; run(); input.focus(); });
  page.onShow = () => { if (!input.value) idle(); };
  await idle();
}

// ---- Bilibili video rows ------------------------------------------------------------------------

// Videos as rows: a tap plays a single video or opens a multi-part one as an
// album; the menu adds it to the queue, a playlist or the library.
function biliVideoList(list, nav, { onTap = () => {}, author = true } = {}) {
  const el = h(`<div class="list videos">${list.map((v, i) => `<div class="row video" data-i="${i}">
      <div class="row-thumb">${art(v.art && { s: v.art.s.replace(/@.*$/, '') + '@320w_200h_1c.jpg', m: v.art.s.replace(/@.*$/, '') + '@320w_200h_1c.jpg' }, 's')}<span class="thumb-dur">${esc(fmtClock(v.duration))}</span></div>
      <div class="row-main"><div class="row-title two">${esc(v.title)}</div><div class="row-sub">${esc([author ? v.author || v.artist : year(v.released), fmtCount(v.plays || 0)].filter(Boolean).join(' · '))}</div></div>
      <button class="row-more" data-act="more">${icon('more')}</button></div>`).join('')}</div>`);
  const openVideo = async (v, row) => {
    row?.classList.add('busy');
    try {
      const d = await bili.view(v.bvid);
      if (d.tracks.length > 1) nav.push('biliAlbum', { bvid: v.bvid });
      else P.playList(d.tracks, 0);
    } catch (e) { failToast(e); }
    row?.classList.remove('busy');
  };
  const videoMenu = async (anchor, v) => {
    let d;
    try { d = await bili.view(v.bvid); } catch (e) { return failToast(e); }
    const tracks = d.tracks;
    const multi = tracks.length > 1;
    const mid = v.mid || d.video.mid;
    menu(anchor, [[
      { label: t('playNext'), icon: 'playNext', action: () => { P.playNext(tracks); toast(t('willPlayNext'), 'playNext'); } },
      { label: t('playLast'), icon: 'playLast', action: () => { P.playLater(tracks); toast(t('willPlayLast'), 'playLast'); } },
    ], [
      { label: t('addToPlaylist'), icon: 'addToList', action: () => addToPlaylistSheet(tracks) },
      multi
        ? { label: t('addToLibrary'), icon: 'plus', action: () => lib.toggleSaved(`pl:${d.album.id}`, d.album) }
        : { label: lib.isLiked(tracks[0].id) ? t('unfavorite') : t('favorite'), icon: 'heart', action: () => lib.toggleLike(tracks[0]) },
      { label: t('download'), icon: 'download', action: () => { tracks.forEach((x) => lib.download(x)); toast(t('downloading'), 'download'); } },
    ], [
      multi ? { label: t('openAlbum', tracks.length), icon: 'album', action: () => nav.push('biliAlbum', { bvid: v.bvid }) } : null,
      author && mid ? { label: t('goToUploader'), icon: 'person', action: () => nav.push('artist', { id: `bu:${mid}`, name: d.video.author }) } : null,
    ]], { header: `<div class="menu-head">${art(v.art, 's')}<div><div class="menu-head-t">${esc(v.title)}</div><div class="menu-head-s">${esc(d.video.author)}${multi ? ' · ' + esc(t('songsN', tracks.length)) : ''}</div></div></div>` });
  };
  el.addEventListener('click', (e) => {
    const row = e.target.closest('.row.video');
    if (!row || e.defaultPrevented) return;
    const v = list[+row.dataset.i];
    onTap();
    if (e.target.closest('[data-act="more"]')) videoMenu(e.target.closest('[data-act="more"]'), v);
    else openVideo(v, row);
  });
  onLongPress(el, '.row.video', (row) => videoMenu(row, list[+row.dataset.i]));
  return el;
}

// ---- Bilibili album (a multi-part video) ----------------------------------------------------

const fmtClock = (s) => {
  s = Math.round(s || 0);
  const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
};

export async function biliAlbum(page, p, nav) {
  const body = page.body;
  page.compact(p.item?.title || '');
  body.innerHTML = `<div class="detail-hero">${skeletonShelf(1)}</div>${skeletonRows(8)}`;
  await guarded(page, async () => {
    const { album, tracks, video } = await bili.view(p.bvid);
    page.setTitle(album.title);
    const key = `pl:${album.id}`;
    const total = tracks.reduce((s, x) => s + x.duration, 0);
    body.innerHTML = '';
    const hero = h(`<header class="detail-hero">
      ${art(album.art, 'l', { cls: 'hero-art' })}
      <h1 class="hero-title">${esc(album.title)}</h1>
      <button class="hero-artist accent">${esc(album.artist)}</button>
      <div class="hero-meta">${esc([t('bilibili'), year(album.released)].filter(Boolean).join(' · '))}</div>
    </header>`);
    if (video.mid) hero.querySelector('.hero-artist').addEventListener('click', () => nav.push('artist', { id: `bu:${video.mid}`, name: video.author }));
    body.append(hero, playButtons(() => tracks));
    if (video.desc && video.desc !== '-') body.appendChild(h(`<p class="hero-desc">${esc(video.desc)}</p>`));
    const multi = tracks.length > 1;
    const list = h(`<div class="list ${multi ? 'numbered' : ''}">${tracks.map((tr, i) => trackRow(tr, i, { num: multi, showArt: !multi, sub: tr.artist === album.artist ? '' : tr.artist })).join('')}</div>`);
    bindTracks(list, () => tracks, { nav });
    body.append(list, h(`<p class="list-foot">${esc(t('songsN', tracks.length))}, ${esc(fmtTotal(total))}</p>`));

    page.setActions([
      { icon: lib.isSaved(key) ? 'downloaded' : 'plus', action: async (b) => {
        const on = await lib.toggleSaved(key, album);
        b.innerHTML = icon(on ? 'downloaded' : 'plus');
        toast(on ? t('addToLibrary') : t('removeFromLibrary'), on ? 'downloaded' : 'minusCircle');
      } },
      { icon: 'more', action: (b) => menu(b, [[
        { label: t('playNext'), icon: 'playNext', action: () => P.playNext(tracks) },
        { label: t('playLast'), icon: 'playLast', action: () => P.playLater(tracks) },
      ], [
        { label: t('addToPlaylist'), icon: 'addToList', action: () => addToPlaylistSheet(tracks) },
        { label: t('download'), icon: 'download', action: () => { tracks.forEach((x) => lib.download(x)); toast(t('downloading'), 'download'); } },
      ]]) },
    ]);
  });
}

// ---- YouTube Music album or playlist ------------------------------------------------------------

export async function ytCollection(page, p, nav) {
  const body = page.body;
  page.compact(p.item?.title || '');
  body.innerHTML = `<div class="detail-hero">${skeletonShelf(1)}</div>${skeletonRows(8)}`;
  await guarded(page, async () => {
    const isAlbum = p.kind === 'album';
    const { album, tracks, description } = await (isAlbum ? yt.album(p.id) : yt.playlist(p.id));
    page.setTitle(album.title);
    const key = `pl:${album.id}`;
    const total = tracks.reduce((s, x) => s + x.duration, 0);
    body.innerHTML = '';
    body.append(h(`<header class="detail-hero">
      ${art(album.art, 'l', { cls: 'hero-art' })}
      <h1 class="hero-title">${esc(album.title)}</h1>
      <button class="hero-artist accent">${esc(album.artist)}</button>
      <div class="hero-meta">${esc([isAlbum ? album.type : t('playlist'), year(album.released)].filter(Boolean).join(' · '))}</div>
    </header>`), playButtons(() => tracks));
    const artistId = album.artistId || (isAlbum && tracks.find((x) => x.artistId)?.artistId);
    body.querySelector('.hero-artist').addEventListener('click', () => { if (artistId) nav.push('artist', { id: artistId, name: album.artist }); });
    if (description) body.appendChild(h(`<p class="hero-desc">${esc(description)}</p>`));
    const list = isAlbum
      ? h(`<div class="list numbered">${tracks.map((tr, i) => trackRow(tr, i, { num: true, showArt: false, sub: tr.artist === album.artist ? '' : tr.artist })).join('')}</div>`)
      : h(`<div class="list">${tracks.map((tr, i) => trackRow(tr, i)).join('')}</div>`);
    bindTracks(list, () => tracks, { nav });
    body.append(list, h(`<p class="list-foot">${esc(t('songsN', tracks.length))}, ${esc(fmtTotal(total))}</p>`));

    const item = { ...album, count: tracks.length };
    page.setActions([
      { icon: lib.isSaved(key) ? 'downloaded' : 'plus', action: async (b) => {
        const on = await lib.toggleSaved(key, item);
        b.innerHTML = icon(on ? 'downloaded' : 'plus');
        toast(on ? t('addToLibrary') : t('removeFromLibrary'), on ? 'downloaded' : 'minusCircle');
      } },
      { icon: 'more', action: (b) => menu(b, [[
        { label: t('playNext'), icon: 'playNext', action: () => P.playNext(tracks) },
        { label: t('playLast'), icon: 'playLast', action: () => P.playLater(tracks) },
      ], [
        { label: t('addToPlaylist'), icon: 'addToList', action: () => addToPlaylistSheet(tracks) },
        { label: t('download'), icon: 'download', action: () => { tracks.forEach((x) => lib.download(x)); toast(t('downloading'), 'download'); } },
      ]]) },
    ]);
  });
}
