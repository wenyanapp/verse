// Catalog: the Audius public API (keyless, CORS-open, 320 kbps MP3 streams).
// Lyrics: LRCLIB (keyless, CORS-open, synced LRC when available).
// Responses are normalised here so the rest of the app never sees raw shapes.

const BASE = 'https://api.audius.co/v1';
const APP = 'verse';
const memo = new Map();

async function get(path, params = {}, { ttl = 5 * 60e3 } = {}) {
  const qs = new URLSearchParams({ ...params, app_name: APP });
  const url = `${BASE}/${path}?${qs}`;
  const hit = memo.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Audius ${res.status}`);
  const v = (await res.json()).data;
  memo.set(url, { t: Date.now(), v });
  return v;
}

const playable = (t) => t && t.is_streamable !== false && !t.is_stream_gated && !t.is_delete;

// Artwork URLs from one content node, plus the node's mirrors to fall back on.
function artOf(a) {
  if (!a) return null;
  return { s: a['150x150'], m: a['480x480'], l: a['1000x1000'], x: (a.mirrors || []).slice(0, 3) };
}

export function normTrack(t) {
  return {
    id: t.id,
    title: (t.title || '').trim(),
    artist: t.user?.name || '',
    artistId: t.user?.id || '',
    art: artOf(t.artwork),
    duration: t.duration || 0,
    genre: t.genre || '',
    mood: t.mood || '',
    plays: t.play_count || 0,
    released: t.release_date || t.created_at || '',
  };
}

export function normPlaylist(p) {
  return {
    id: p.id,
    kind: p.is_album ? 'album' : 'playlist',
    title: (p.playlist_name || '').trim(),
    artist: p.user?.name || '',
    artistId: p.user?.id || '',
    art: artOf(p.artwork),
    count: p.track_count || 0,
    desc: p.description || '',
    released: p.release_date || p.created_at || '',
  };
}

export function normArtist(u) {
  return {
    id: u.id,
    name: u.name,
    handle: u.handle,
    verified: !!u.is_verified,
    art: artOf(u.profile_picture),
    cover: u.cover_photo ? (u.cover_photo['2000x'] || u.cover_photo['640x']) : null,
    followers: u.follower_count || 0,
    bio: u.bio || '',
    location: u.location || '',
    tracks: u.track_count || 0,
  };
}

const tracks = (list) => (list || []).filter(playable).map(normTrack);
const playlists = (list) => (list || []).filter((p) => p && !p.is_private && !p.is_delete && p.track_count > 0).map(normPlaylist);

export const GENRES = [
  'Electronic', 'Hip-Hop/Rap', 'Pop', 'R&B/Soul', 'Lo-Fi', 'Alternative', 'Rock', 'House',
  'Ambient', 'Jazz', 'Classical', 'Acoustic', 'Folk', 'Soundtrack', 'Techno', 'World',
  'Latin', 'Dubstep', 'Trap', 'Experimental',
];

export const api = {
  streamUrl: (id) => `${BASE}/tracks/${encodeURIComponent(id)}/stream?app_name=${APP}`,

  trending: (opts = {}) => get('tracks/trending', { limit: 50, time: 'week', ...opts }).then(tracks),
  underground: () => get('tracks/trending/underground', { limit: 40 }).then(tracks),
  trendingPlaylists: (time = 'week') => get('playlists/trending', { limit: 30, time }).then(playlists),
  lucky: () => get('tracks/feeling-lucky', { limit: 30 }, { ttl: 0 }).then(tracks),

  track: (id) => get(`tracks/${id}`).then(normTrack),
  playlist: async (id) => {
    const d = await get(`playlists/${id}`);
    const p = Array.isArray(d) ? d[0] : d;
    return normPlaylist(p);
  },
  playlistTracks: (id) => get(`playlists/${id}/tracks`, {}).then(tracks),

  artist: (id) => get(`users/${id}`).then(normArtist),
  artistTracks: (id, sort = 'plays') => get(`users/${id}/tracks`, { limit: 50, sort }).then(tracks),
  artistAlbums: (id) => get(`users/${id}/albums`, { limit: 30 }).then(playlists).catch(() => []),
  artistPlaylists: (id) => get(`users/${id}/playlists`, { limit: 30 }).then(playlists).catch(() => []),
  related: (id) => get(`users/${id}/related`, { limit: 12 }).then((l) => (l || []).map(normArtist)).catch(() => []),

  search: async (q) => {
    const [t, a, p] = await Promise.all([
      get('tracks/search', { query: q, limit: 25 }).then(tracks).catch(() => []),
      get('users/search', { query: q, limit: 10 }).then((l) => (l || []).map(normArtist)).catch(() => []),
      get('playlists/search', { query: q, limit: 12 }).then(playlists).catch(() => []),
    ]);
    return { tracks: t, artists: a, playlists: p };
  },
};

// ---- Lyrics -----------------------------------------------------------------

function cleanTitle(s) {
  return s
    .replace(/\s*[([][^)\]]*(official|video|audio|lyric|visualizer|prod\.?|free download|out now)[^)\]]*[)\]]/gi, '')
    .replace(/\s+-\s+(official|audio).*$/i, '')
    .trim();
}

export function parseLrc(text) {
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const stamps = [...raw.matchAll(/\[(\d{1,2}):(\d{1,2}(?:\.\d{1,3})?)\]/g)];
    if (!stamps.length) continue;
    const words = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of stamps) lines.push({ t: +m[1] * 60 + +m[2], text: words });
  }
  return lines.sort((a, b) => a.t - b.t);
}

// Returns { synced: [{t,text}] } | { plain: string } | null
export async function fetchLyrics(track) {
  const title = cleanTitle(track.title);
  const tryGet = async (params) => {
    const res = await fetch(`https://lrclib.net/api/get?${new URLSearchParams(params)}`);
    return res.ok ? res.json() : null;
  };
  let hit = await tryGet({ track_name: title, artist_name: track.artist, duration: Math.round(track.duration) }).catch(() => null);
  if (!hit) {
    const res = await fetch(`https://lrclib.net/api/search?${new URLSearchParams({ track_name: title, artist_name: track.artist })}`).catch(() => null);
    const list = res && res.ok ? await res.json() : [];
    hit = list.find((l) => Math.abs((l.duration || 0) - track.duration) < 4) || null;
  }
  if (!hit || hit.instrumental) return hit?.instrumental ? { instrumental: true } : null;
  if (hit.syncedLyrics) return { synced: parseLrc(hit.syncedLyrics) };
  if (hit.plainLyrics) return { plain: hit.plainLyrics };
  return null;
}
