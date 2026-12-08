// Bilibili as a music source, through the Worker. A video becomes one track;
// a multi-part video (分P) becomes an album whose parts are its tracks.
//
// Track ids are `bv:<bvid>:<cid>` so they never collide with Audius ids in the
// shared library stores.

import { api as backend } from './auth.js';
import { RELAY } from './config.js';

const api = (path) => backend(path, { base: RELAY });

const cover = (pic) => pic ? {
  s: `${pic}@160w_160h_1c.jpg`, m: `${pic}@480w_480h_1c.jpg`, l: `${pic}@1000w_1000h_1c.jpg`,
} : null;

export const isBili = (t) => t?.src === 'bili';

// "001.周杰伦-晴天" → { artist: "周杰伦", title: "晴天" }.
// Part names follow no standard; anything that does not parse stays the title.
export function parsePart(part, fallbackArtist) {
  const s = (part || '').replace(/^\s*(P?\d+)[.\s、_\-)）]+/i, '').trim();
  const m = s.match(/^(.{1,30}?)\s*[-–—]\s*(.+)$/);
  if (m && !/^\d+$/.test(m[1])) return { artist: m[1].trim(), title: m[2].trim() };
  return { artist: fallbackArtist, title: s || part };
}

// Video titles carry decoration: 【...】, [...], "MV", "4K" and so on.
export function cleanVideoTitle(title) {
  const stripped = title.replace(/【[^】]*】|\[[^\]]*\]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return stripped || title;
}

function trackOf(video, page) {
  const single = !video.pages || video.pages.length <= 1;
  const { artist, title } = single
    ? { artist: video.author, title: cleanVideoTitle(video.title) }
    : parsePart(page.part, video.author);
  return {
    id: `bv:${video.bvid}:${page.cid}`,
    src: 'bili',
    bvid: video.bvid,
    cid: page.cid,
    title,
    artist,
    uploader: video.author,
    artistId: video.mid ? `bu:${video.mid}` : '',
    album: single ? '' : video.title,
    art: cover(video.pic),
    duration: page.duration || video.duration || 0,
    genre: '',
    released: video.pubdate ? new Date(video.pubdate * 1000).toISOString() : '',
  };
}

export function albumOf(video) {
  return {
    id: `bv:${video.bvid}`,
    src: 'bili',
    bvid: video.bvid,
    kind: 'album',
    title: video.title,
    artist: video.author,
    art: cover(video.pic),
    count: video.pages?.length || 1,
    desc: video.desc || '',
    released: video.pubdate ? new Date(video.pubdate * 1000).toISOString() : '',
  };
}

// An uploader (UP主), shown as an artist: id `bu:<mid>`.
const spaces = new Map();
export function space(mid) {
  if (!spaces.has(mid)) {
    spaces.set(mid, api(`/bili/space?mid=${encodeURIComponent(mid)}`)
      .then((u) => ({
        artist: { id: `bu:${u.mid}`, src: 'bili', mid: u.mid, name: u.name, art: cover(u.face), followers: u.fans, count: u.count },
        sign: u.sign,
        videos: u.videos.map((v) => ({ ...albumOf(v), plays: v.plays, duration: v.duration })),
      }))
      .catch((e) => { spaces.delete(mid); throw e; }));
  }
  return spaces.get(mid);
}

export async function search(q, page = 1) {
  const d = await api(`/bili/search?${new URLSearchParams({ q, page })}`);
  return d.results.map((v) => ({ ...v, art: cover(v.pic) }));
}

const views = new Map();
export async function view(bvid) {
  if (!views.has(bvid)) views.set(bvid, api(`/bili/view?bvid=${encodeURIComponent(bvid)}`).catch((e) => { views.delete(bvid); throw e; }));
  const v = await views.get(bvid);
  return { video: v, album: albumOf(v), tracks: v.pages.map((p) => trackOf(v, p)) };
}

// Downloads come through the relay: Bilibili's CDN refuses any request that
// carries a web page's Origin header, which fetch() always sends. (Playback
// is direct: an <audio> element sends none.)
export async function downloadUrl(t) {
  const d = await api(`/bili/download?${new URLSearchParams({ bvid: t.bvid, cid: t.cid })}`);
  return RELAY + d.url;
}

// Stream URLs expire after about two hours; keep them a little under that.
const streams = new Map();
export async function streamUrl(t, { mp4 = false } = {}) {
  const key = `${t.id}:${mp4 ? 'mp4' : 'dash'}`;
  const hit = streams.get(key);
  if (hit && hit.expires > Date.now()) return hit.url;
  const d = await api(`/bili/audio?${new URLSearchParams({ bvid: t.bvid, cid: t.cid, ...(mp4 ? { mp4: 1 } : {}) })}`);
  streams.set(key, d);
  return d.url;
}
