// YouTube Music as a music source, through the relay (ytmusicapi for search,
// albums and radio; yt-dlp for audio). YouTube binds stream URLs to the IP
// that asked for them, so audio comes from the relay's /yt/stream proxy, on
// the same origin as the app.
//
// Track ids are `yt:<videoId>`, album ids `yta:<browseId>`, so neither can
// collide with Audius or Bilibili ids in the shared library stores. Artist
// (channel) ids are `ytc:<channelId>`.

import { api as backend } from './auth.js';
import { RELAY } from './config.js';
import { lang } from './i18n.js';
import { db } from './db.js';

// The region YouTube Music's home and charts are for.
export const REGIONS = ['TW', 'HK', 'FI', 'US', 'GB', 'JP', 'KR', 'SG'];
let region = null;
export async function getRegion() {
  if (!region) region = await db.kvGet('ytRegion', lang === 'zh' ? 'TW' : 'FI');
  return region;
}
export async function setRegion(r) { region = r; await db.kvSet('ytRegion', r); }

const api = async (path, params) =>
  backend(`${path}?${new URLSearchParams({ ...params, hl: lang, gl: await getRegion() })}`, { base: RELAY });

export const isYt = (t) => t?.src === 'yt';

const trackOf = (s) => ({
  id: `yt:${s.videoId}`,
  src: 'yt',
  videoId: s.videoId,
  title: s.title,
  artist: s.artist,
  artistId: s.artistId ? `ytc:${s.artistId}` : '',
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
  artistId: a.artistId ? `ytc:${a.artistId}` : '',
  year: a.year || '',
  count: a.tracks?.length || 0,
  released: a.year ? `${a.year}-01-01` : '',
});

export const playlistOf = (p) => ({
  id: `ytp:${p.id}`,
  src: 'yt',
  playlistId: p.id,
  kind: 'playlist',
  title: p.title,
  artist: p.artist || '',
  art: p.art,
  count: p.tracks?.length || 0,
  released: '',
});

export const artistOf = (a) => ({
  id: `ytc:${a.id}`,
  src: 'yt',
  channelId: a.id,
  name: a.name,
  art: a.art,
  followers: a.followers || '',
});

// A home or explore entry: a song (as a track), an album or a playlist.
const itemOf = (x) => x.kind === 'song' ? trackOf(x) : x.kind === 'album' ? albumOf(x) : playlistOf(x);

export async function home() {
  const d = await api('/yt/home', {});
  return d.shelves.map((s) => ({ title: s.title, items: s.items.map(itemOf) }));
}

export async function explore() {
  const d = await api('/yt/explore', {});
  return {
    newReleases: d.newReleases.map(itemOf),
    trending: { title: d.trending.title, id: d.trending.playlistId ? `ytp:${d.trending.playlistId}` : '', songs: d.trending.songs.map(trackOf) },
    charts: d.charts.map(playlistOf),
    moods: d.moods,
  };
}

export async function mood(params) {
  const d = await api('/yt/mood', { params });
  return d.playlists.map(playlistOf);
}

const playlists = new Map();
export function playlist(id) {
  if (!playlists.has(id)) {
    playlists.set(id, api('/yt/playlist', { id })
      .then((p) => ({ album: playlistOf(p), tracks: p.tracks.map(trackOf), description: p.description || '' }))
      .catch((e) => { playlists.delete(id); throw e; }));
  }
  return playlists.get(id);
}

export async function search(q) {
  const d = await api('/yt/search', { q });
  return { songs: d.songs.map(trackOf), albums: d.albums.map(albumOf), artists: (d.artists || []).map(artistOf) };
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

const artists = new Map();
export function artist(channelId) {
  if (!artists.has(channelId)) {
    artists.set(channelId, api('/yt/artist', { id: channelId })
      .then((a) => ({
        artist: artistOf(a),
        description: a.description || '',
        listeners: a.listeners || '',
        songsPlaylistId: a.songsPlaylistId ? `ytp:${a.songsPlaylistId}` : '',
        songs: a.songs.map(trackOf),
        albums: a.albums.map(albumOf),
        singles: a.singles.map(albumOf),
        videos: a.videos.map(trackOf),
        playlists: a.playlists.map(playlistOf),
        related: a.related.map(artistOf),
      }))
      .catch((e) => { artists.delete(channelId); throw e; }));
  }
  return artists.get(channelId);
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
