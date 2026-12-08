// YouTube Music as a music source, through the relay (ytmusicapi for search,
// albums and radio; yt-dlp for audio). YouTube binds stream URLs to the IP
// that asked for them, so audio comes from the relay's /yt/stream proxy, on
// the same origin as the app.
//
// Track ids are `yt:<videoId>`, album ids `yta:<browseId>`, so neither can
// collide with Audius or Bilibili ids in the shared library stores.

import { api as backend } from './auth.js';
import { RELAY } from './config.js';
import { lang } from './i18n.js';

const api = (path, params) => backend(`${path}?${new URLSearchParams({ ...params, hl: lang })}`, { base: RELAY });

export const isYt = (t) => t?.src === 'yt';

const trackOf = (s) => ({
  id: `yt:${s.videoId}`,
  src: 'yt',
  videoId: s.videoId,
  title: s.title,
  artist: s.artist,
  artistId: '', // the artist page is Audius-only
  album: s.album || '',
  albumId: s.albumId || '',
  art: s.art,
  duration: s.duration || 0,
  genre: '',
  released: '',
});

export const albumOf = (a) => ({
  id: `yta:${a.id}`,
  src: 'yt',
  browseId: a.id,
  kind: 'album',
  title: a.title,
  artist: a.artist,
  art: a.art,
  type: a.type || '',
  count: a.tracks?.length || 0,
  released: a.year ? `${a.year}-01-01` : '',
});

export async function search(q) {
  const d = await api('/yt/search', { q });
  return { songs: d.songs.map(trackOf), albums: d.albums.map(albumOf) };
}

const albums = new Map();
export function album(browseId) {
  if (!albums.has(browseId)) {
    albums.set(browseId, api('/yt/album', { id: browseId })
      .then((a) => ({ album: albumOf(a), tracks: a.tracks.map(trackOf), description: a.description || '' }))
      .catch((e) => { albums.delete(browseId); throw e; }));
  }
  return albums.get(browseId);
}

// "Up next" from YouTube Music's radio for this song, for autoplay.
export async function radio(t) {
  const d = await api('/yt/radio', { id: t.videoId });
  return d.tracks.map(trackOf);
}

// Signed stream links last six hours; the relay resolves the upstream URL when
// the link is made, so asking early (see prefetch) hides most of the start-up
// wait.
const streams = new Map();
export async function streamUrl(t, { fresh = false } = {}) {
  const hit = streams.get(t.videoId);
  if (hit && !fresh && hit.expires - 10 * 60e3 > Date.now()) return RELAY + hit.url;
  const d = await api('/yt/audio', { id: t.videoId });
  streams.set(t.videoId, d);
  return RELAY + d.url;
}

export const prefetch = (t) => { streamUrl(t).catch(() => {}); };
