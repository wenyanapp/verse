#!/usr/bin/env python3
"""Verse relay: the Bilibili half of the backend.

Bilibili refuses every Cloudflare IP (HTTP 412 on all its hosts), so the
Worker cannot call it. This relay runs on the office PC, whose university IP
Bilibili accepts, and is reachable only inside the tailnet: it listens on the machine's
Tailscale address with a certificate from `tailscale cert`, at
https://<office-pc>.ts.net:8790. (`tailscale serve` cannot be used: the
office PC's existing serve config holds path and socket mounts, and only root
may resubmit those.)

Requests must carry the same GitHub token the app got from the Worker's
sign-in; the relay checks it against GitHub and the allowlist itself, so it
trusts nothing about the network.

Audio bytes never pass through here: the app streams them from Bilibili's CDN.

It also serves the app itself at /verse/, mirrored from GitHub Pages.
Browsers refuse requests from a public site (wenyanapp.github.io) to a
private address such as a Tailscale 100.x one, so the Pages copy can never
reach this relay; opened from here, app and relay share one origin.

YouTube Music is here too: search, albums and radio through ytmusicapi, and
audio through yt-dlp. YouTube's stream URLs are bound to the IP that asked
for them, so for YouTube the audio does pass through: /yt/stream proxies it in
1 MB ranges. A fresh stream URL answers 403 until its `available_at`, about
five seconds after it is issued, so the first bytes wait for that. The
<audio> element cannot send a token, so stream links carry an HMAC signature
instead.

Runs in its own venv (Python 3.12, yt-dlp nightly, ytmusicapi); yt-dlp needs
deno on PATH to solve YouTube's JS challenges.
"""

import concurrent.futures
import hashlib
import hmac
import json
import os
import re
import secrets
import ssl
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("VERSE_RELAY_HOST", "127.0.0.1")
PORT = int(os.environ.get("VERSE_RELAY_PORT", "8790"))
# GitHub user ids: wenyanapp, uenian33.
ALLOWED_IDS = {int(x) for x in os.environ.get("VERSE_ALLOWED_GITHUB_IDS", "351969433,44872697").split(",")}
ALLOWED_ORIGINS = os.environ.get(
    "VERSE_ALLOWED_ORIGINS", "https://wenyanapp.github.io,https://wenyan-hp-z2-tower-g9-workstation-desktop-pc.taildce260.ts.net:8790,http://127.0.0.1:8765,http://localhost:8765"
).split(",")
# With a domain set, serve HTTPS using a Tailscale certificate for it.
TLS_DOMAIN = os.environ.get("VERSE_RELAY_TLS_DOMAIN", "")
CERT_DIR = os.path.dirname(os.path.abspath(__file__))
# The app mirrored at /verse/ (public files; no sign-in needed to load them).
APP_UPSTREAM = os.environ.get("VERSE_APP_UPSTREAM", "https://wenyanapp.github.io/verse/")
APP_PREFIX = "/verse/"

BROWSER_UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")


class HttpError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


# ---- Small TTL cache ---------------------------------------------------------------------

_cache = {}
_cache_lock = threading.Lock()


def cached(key, ttl, produce):
    now = time.time()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and hit[0] > now:
            return hit[1]
    value = produce()
    with _cache_lock:
        _cache[key] = (now + ttl, value)
        if len(_cache) > 2000:
            for k in [k for k, v in _cache.items() if v[0] <= now]:
                _cache.pop(k, None)
    return value


def get_json(url, headers):
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=12) as res:
            return res.status, json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read()
        try:
            return e.code, json.loads(body.decode("utf-8"))
        except ValueError:
            return e.code, None
    except ValueError:
        return 200, None


# ---- GitHub token check -------------------------------------------------------------------

def github_user(token):
    status, u = get_json("https://api.github.com/user", {
        "Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json", "User-Agent": "verse-relay",
    })
    if status == 401:
        raise HttpError(401, "signed_out", "GitHub token is no longer valid")
    if status != 200 or not u:
        raise HttpError(502, "github", f"GitHub {status}")
    return {"id": u["id"], "login": u["login"]}


def authenticate(headers):
    auth = headers.get("Authorization", "")
    token = re.sub(r"^Bearer\s+", "", auth, flags=re.I)
    if not token:
        raise HttpError(401, "signed_out", "Sign in required")
    key = "auth:" + hashlib.sha256(token.encode()).hexdigest()
    user = cached(key, 3600, lambda: github_user(token))
    if user["id"] not in ALLOWED_IDS:
        raise HttpError(403, "not_allowed", f"{user['login']} is not allowed")
    return user


# ---- Bilibili --------------------------------------------------------------------------------

_buvid = {"cookie": None, "at": 0}


def bili_cookie(force=False):
    if not force and _buvid["cookie"] and time.time() - _buvid["at"] < 6 * 3600:
        return _buvid["cookie"]
    status, d = get_json("https://api.bilibili.com/x/frontend/finger/spi", {"User-Agent": BROWSER_UA})
    if d and d.get("data"):
        b3, b4 = d["data"]["b_3"], d["data"]["b_4"]
        cookie = f"buvid3={b3}; buvid4={urllib.parse.quote(b4)}"
    else:
        cookie = f"buvid3={str(uuid.uuid4()).upper()}{int(time.time()) % 100000:05d}infoc"
    _buvid.update(cookie=cookie, at=time.time())
    return cookie


def bili(path, params, tries=3):
    # Risk control answers 412 now and then; a fresh buvid and a short pause
    # usually get through.
    url = f"https://api.bilibili.com{path}?{urllib.parse.urlencode(params)}"
    status, d = get_json(url, {"User-Agent": BROWSER_UA, "Referer": "https://www.bilibili.com/", "Cookie": bili_cookie()})
    if (not d or d.get("code") in (-412, -352)) and tries > 1:
        bili_cookie(force=True)
        time.sleep(0.5)
        return bili(path, params, tries - 1)
    if not d:
        raise HttpError(502, "bili_blocked", f"Bilibili {status}")
    if d.get("code") != 0:
        raise HttpError(404 if d.get("code") == -404 else 502, "bili", f"{d.get('code')} {d.get('message')}")
    return d["data"]


def https(u):
    u = u or ""
    if u.startswith("//"):
        return "https:" + u
    return re.sub(r"^http:", "https:", u)


ENTITIES = {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "#39": "'", "nbsp": " "}


def clean(s):
    s = re.sub(r"<[^>]+>", "", s or "")
    return re.sub(r"&(amp|lt|gt|quot|#39|nbsp);", lambda m: ENTITIES[m.group(1)], s).strip()


def seconds(s):
    """Search durations come as "M:SS" (minutes may exceed 59) or "H:MM:SS"."""
    if isinstance(s, (int, float)):
        return int(s)
    total = 0
    for part in str(s or "0").split(":"):
        total = total * 60 + (int(part) if part.isdigit() else 0)
    return total


def bili_search(q, page):
    d = bili("/x/web-interface/search/type", {"search_type": "video", "keyword": q, "page": page})
    return {
        "page": d.get("page"), "pages": d.get("numPages"),
        "results": [{
            "bvid": v["bvid"], "title": clean(v.get("title")), "author": v.get("author"), "mid": v.get("mid"),
            "duration": seconds(v.get("duration")), "pic": https(v.get("pic")), "plays": v.get("play"),
            "pubdate": v.get("pubdate"),
        } for v in (d.get("result") or []) if v.get("bvid")],
    }


def bili_view(bvid):
    v = bili("/x/web-interface/view", {"bvid": bvid})
    owner = v.get("owner") or {}
    return {
        "bvid": v["bvid"], "title": v.get("title"), "author": owner.get("name"), "mid": owner.get("mid"),
        "pic": https(v.get("pic")), "pubdate": v.get("pubdate"), "desc": v.get("desc"), "duration": v.get("duration"),
        "pages": [{"cid": p["cid"], "page": p.get("page"), "part": p.get("part"), "duration": p.get("duration")}
                  for p in (v.get("pages") or [])],
    }


def bili_space(mid):
    """An uploader: profile card and their latest videos. The archive list
    comes from the series endpoint, which (unlike /x/space/wbi/arc/search)
    needs no WBI signature and is not risk-controlled."""
    card = bili("/x/web-interface/card", {"mid": mid, "photo": "true"})
    c = card.get("card") or {}
    d = bili("/x/series/recArchivesByKeywords", {"mid": mid, "keywords": "", "ps": 50, "pn": 1})
    name = c.get("name") or ""
    return {
        "mid": int(mid), "name": name, "face": https(c.get("face")), "sign": c.get("sign") or "",
        "fans": c.get("fans") or 0, "count": card.get("archive_count") or 0,
        "videos": [{
            "bvid": v["bvid"], "title": clean(v.get("title")), "author": name, "mid": int(mid),
            "pic": https(v.get("pic")), "duration": v.get("duration") or 0,
            "plays": (v.get("stat") or {}).get("view") or 0, "pubdate": v.get("pubdate"),
        } for v in d.get("archives") or [] if v.get("bvid")],
    }


def bili_audio(bvid, cid, mp4=False):
    """Audio-only DASH (AAC in fMP4), or with mp4=True the progressive html5 MP4."""
    expires = int(time.time() * 1000) + 100 * 60 * 1000
    if mp4:
        d = bili("/x/player/playurl", {"bvid": bvid, "cid": cid, "qn": "16", "fnval": "1",
                                       "platform": "html5", "high_quality": "1"})
        durl = (d.get("durl") or [None])[0]
        if not durl:
            raise HttpError(404, "no_stream", "No MP4 stream")
        return {"url": https(durl["url"]), "backups": [https(u) for u in durl.get("backup_url") or []],
                "kind": "mp4", "expires": expires}
    d = bili("/x/player/playurl", {"bvid": bvid, "cid": cid, "fnval": "16", "fourk": "0"})
    audio = [a for a in ((d.get("dash") or {}).get("audio") or []) if str(a.get("codecs", "")).startswith("mp4a")]
    audio.sort(key=lambda a: a.get("bandwidth", 0), reverse=True)
    if not audio:
        raise HttpError(404, "no_stream", "No audio stream")
    a = audio[0]
    return {"url": https(a.get("baseUrl") or a.get("base_url")),
            "backups": [https(u) for u in (a.get("backupUrl") or a.get("backup_url") or [])],
            "kind": "dash", "bandwidth": a.get("bandwidth"), "codecs": a.get("codecs"), "expires": expires}


# ---- YouTube Music ---------------------------------------------------------------------------

def stream_key():
    """Kept on disk so stream links survive a relay restart."""
    path = os.path.join(CERT_DIR, "stream.key")
    if not os.path.exists(path):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(secrets.token_hex(32))
    with open(path) as f:
        return bytes.fromhex(f.read().strip())


STREAM_KEY = stream_key()
VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")


def sign(vid, exp):
    return hmac.new(STREAM_KEY, f"{vid}:{exp}".encode(), hashlib.sha256).hexdigest()[:32]


# Regions the app offers for YouTube Music's home and charts.
REGIONS = {"FI", "TW", "HK", "US", "JP", "KR", "GB", "SG"}


def ytm(hl, gl="FI"):
    from ytmusicapi import YTMusic
    return YTMusic(language="zh_CN" if hl == "zh" else "en", location=gl if gl in REGIONS else "FI")


def sized(u, n):
    return re.sub(r"=w\d+-h\d+[^&?]*", f"=w{n}-h{n}-l90-rj", u)


def yt_art(thumbs, crop=False):
    """crop=True for artist photos, which come in banner shapes: ask for a square crop."""
    if not thumbs:
        return None
    u = thumbs[-1]["url"]
    if re.search(r"=w\d+-h\d+", u):
        if crop:
            u = re.sub(r"=w\d+-h\d+[^&?]*", "=w0-h0-p-l90-rj", u)
            return {k: u.replace("=w0-h0", f"=w{n}-h{n}") for k, n in (("s", 120), ("m", 544), ("l", 1200))}
        return {"s": sized(u, 120), "m": sized(u, 544), "l": sized(u, 1200)}
    return {"s": u, "m": u, "l": u}


def clock(s):
    if isinstance(s, (int, float)):
        return int(s)
    return seconds(s)


def yt_song(x, album=None):
    vid = x.get("videoId")
    if not vid:
        return None
    artists = [a for a in (x.get("artists") or []) if a.get("name")]
    alb = x.get("album") or {}
    if isinstance(alb, str):  # album pages give the album name as a string
        alb = {"name": alb}
    return {
        "videoId": vid, "title": x.get("title") or "",
        "artist": " & ".join(a["name"] for a in artists) or (album or {}).get("artist", ""),
        "artistId": next((a["id"] for a in artists if a.get("id")), ""),
        "album": alb.get("name") or (album or {}).get("title", ""),
        "albumId": alb.get("id") or (album or {}).get("id", ""),
        "duration": clock(x.get("duration_seconds") or x.get("duration") or x.get("length") or 0),
        "art": yt_art(x.get("thumbnails") or x.get("thumbnail")) or (album or {}).get("art"),
        "explicit": bool(x.get("isExplicit")),
    }


def yt_playlist_item(p):
    return {"kind": "playlist", "id": re.sub(r"^VL", "", p["playlistId"]), "title": p.get("title") or "",
            "artist": p.get("description") or " & ".join(a["name"] for a in (p.get("author") or p.get("artists") or [])
                                                     if isinstance(a, dict) and a.get("name")),
            "art": yt_art(p.get("thumbnails"))}


def yt_album_item(a):
    return {"kind": "album", "id": a["browseId"], "title": a.get("title") or "",
            "artist": " & ".join(r["name"] for r in (a.get("artists") or []) if r.get("name")),
            "year": a.get("year") or "", "type": a.get("type") or "", "art": yt_art(a.get("thumbnails"))}


def yt_item(x):
    """Any home or explore entry as a song, album or playlist; artists and the rest are dropped."""
    if x.get("videoId"):
        song = yt_song(x)
        return song and {"kind": "song", **song}
    if str(x.get("browseId", "")).startswith("MPRE"):
        return yt_album_item(x)
    if x.get("playlistId"):
        return yt_playlist_item(x)
    return None


def yt_artist_ref(a):
    return {"id": a.get("browseId"), "name": a.get("title") or a.get("artist") or "",
            "art": yt_art(a.get("thumbnails"), crop=True), "followers": a.get("subscribers") or ""}


def yt_artist(cid, hl, gl):
    a = ytm(hl, gl).get_artist(cid)
    me = {"name": a.get("name") or "", "id": cid}
    sect = lambda k: (a.get(k) or {}).get("results") or []

    def albums(k):
        return [yt_album_item({**x, "artists": x.get("artists") or [me]}) for x in sect(k) if x.get("browseId")]

    return {
        "id": cid, "name": me["name"], "description": a.get("description") or "",
        "followers": a.get("subscribers") or "", "listeners": a.get("monthlyListeners") or "",
        "art": yt_art(a.get("thumbnails"), crop=True),
        "songsPlaylistId": re.sub(r"^VL", "", (a.get("songs") or {}).get("browseId") or ""),
        "songs": [x for x in (yt_song(t) for t in sect("songs")) if x],
        "albums": albums("albums"), "singles": albums("singles"),
        "videos": [x for x in (yt_song(t) for t in sect("videos")) if x],
        "playlists": [yt_playlist_item(x) for x in sect("playlists") if x.get("playlistId")],
        "related": [yt_artist_ref(x) for x in sect("related") if x.get("browseId")],
    }


def yt_home(hl, gl):
    shelves = []
    for sh in ytm(hl, gl).get_home(limit=10):
        items = [i for i in (yt_item(x) for x in sh.get("contents") or []) if i]
        if items:
            shelves.append({"title": sh.get("title") or "", "items": items})
    return {"shelves": shelves}


def yt_explore(hl, gl):
    # get_explore's "trending" follows this machine's IP (Finland) whatever the
    # region; the region's charts do follow it, so trending comes from there.
    api = ytm(hl, gl)
    e = api.get_explore()
    charts = [yt_playlist_item(x) for x in (api.get_charts(country=gl).get("videos") or []) if x.get("playlistId")]
    top = yt_playlist(charts[0]["id"], hl) if charts else {"id": "", "tracks": []}
    return {
        "newReleases": [i for i in (yt_item(x) for x in e.get("new_releases") or []) if i],
        "trending": {"playlistId": top["id"], "title": top.get("title", ""), "songs": top["tracks"]},
        "charts": charts,
        "moods": [{"title": m.get("title"), "params": m.get("params")} for m in e.get("moods_and_genres") or []
                  if m.get("params")],
    }


def yt_mood(params, hl, gl):
    # The mood page's shelves repeat playlists; keep each once, and a screenful or so.
    seen, out = set(), []
    for p in ytm(hl, gl).get_mood_playlists(params):
        if p.get("playlistId") and p["playlistId"] not in seen:
            seen.add(p["playlistId"])
            out.append(yt_playlist_item(p))
    return {"playlists": out[:60]}


def yt_playlist(pid, hl):
    p = ytm(hl).get_playlist(re.sub(r"^VL", "", pid), limit=150)
    author = p.get("author")
    item = {"kind": "playlist", "id": p.get("id") or pid, "title": p.get("title") or "",
            "artist": author.get("name") if isinstance(author, dict) else (author or ""),
            "art": yt_art(p.get("thumbnails")), "description": p.get("description") or "", "year": p.get("year") or ""}
    item["tracks"] = [x for x in (yt_song(t) for t in p.get("tracks") or []) if x]
    return item


def yt_search(q, hl):
    api = ytm(hl)
    with concurrent.futures.ThreadPoolExecutor(3) as ex:
        songs = ex.submit(api.search, q, filter="songs", limit=20)
        albums = ex.submit(api.search, q, filter="albums", limit=10)
        artists = ex.submit(api.search, q, filter="artists", limit=6)
        songs, albums, artists = songs.result(), albums.result(), artists.result()
    return {
        "artists": [yt_artist_ref(a) for a in artists if a.get("browseId")],
        "songs": [x for x in (yt_song(s) for s in songs) if x],
        "albums": [{
            "id": a["browseId"], "title": a.get("title") or "",
            "artist": " & ".join(r["name"] for r in (a.get("artists") or []) if r.get("name")),
            "year": a.get("year") or "", "type": a.get("type") or "", "art": yt_art(a.get("thumbnails")),
        } for a in albums if a.get("browseId")],
    }


def yt_album(browse_id, hl):
    a = ytm(hl).get_album(browse_id)
    album = {
        "id": browse_id, "title": a.get("title") or "",
        "artistId": next((r["id"] for r in (a.get("artists") or []) if r.get("id")), ""),
        "artist": " & ".join(r["name"] for r in (a.get("artists") or []) if r.get("name")),
        "year": a.get("year") or "", "type": a.get("type") or "", "art": yt_art(a.get("thumbnails")),
        "description": a.get("description") or "",
    }
    album["tracks"] = [x for x in (yt_song(t, album) for t in a.get("tracks") or []) if x]
    return album


def yt_radio(vid, hl):
    w = ytm(hl).get_watch_playlist(videoId=vid, limit=30)
    return {"tracks": [x for x in (yt_song(t) for t in (w.get("tracks") or [])[1:]) if x]}


_resolved = {}  # videoId -> (upstream url, size, expires, available_at)
_resolve_lock = threading.Lock()


def yt_resolve(vid, force=False):
    with _resolve_lock:
        hit = _resolved.get(vid)
    if hit and not force and hit[2] - 900 > time.time():
        return hit
    import yt_dlp
    opts = {"quiet": True, "no_warnings": True, "noplaylist": True,
            "format": "140/bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]"}
    with yt_dlp.YoutubeDL(opts) as y:
        info = y.extract_info(f"https://music.youtube.com/watch?v={vid}", download=False)
    url = info["url"]
    m = re.search(r"[?&]expire=(\d+)", url)
    expires = int(m.group(1)) if m else int(time.time()) + 3 * 3600
    size = info.get("filesize") or 0
    if not size:
        wait_until(info.get("available_at") or 0)
        size = upstream_size(url)
    hit = (url, size, expires, info.get("available_at") or 0)
    with _resolve_lock:
        _resolved[vid] = hit
    return hit


def wait_until(t):
    delay = t - time.time()
    if delay > 0:
        time.sleep(min(delay, 15))


def upstream_get(url, start, end, headers=None):
    req = urllib.request.Request(url, headers={"User-Agent": BROWSER_UA, **(headers or {}), "Range": f"bytes={start}-{end}"})
    return urllib.request.urlopen(req, timeout=20)


def upstream_size(url, headers=None):
    with upstream_get(url, 0, 0, headers) as res:
        m = re.search(r"/(\d+)$", res.headers.get("Content-Range", ""))
        return int(m.group(1)) if m else 0


def yt_audio(vid):
    if not VIDEO_ID.match(vid or ""):
        raise HttpError(400, "bad_id", "Bad video id")
    yt_resolve(vid)  # resolve now, so a failure surfaces here and the stream starts at once
    exp = int(time.time()) + 6 * 3600
    return {"url": f"/yt/stream/{vid}.m4a?exp={exp}&sig={sign(vid, exp)}", "kind": "m4a", "expires": exp * 1000}


CHUNK = 1 << 20


# ---- Fragmented MP4 duration fix -------------------------------------------------------------
# YouTube's m4a files are fragmented and still give the track's full length in
# its mdhd box. Apple's decoder (Safari, iOS WebKit) adds that to the length of
# the fragments, so a 4-minute song reports 8 minutes and plays 4 minutes of
# silence after the music. Bilibili's files carry 0 there and play correctly.
# The stream handler zeroes that field in the bytes it relays.

def mdhd_duration_field(head):
    """(offset, length) of a fragmented file's non-zero mdhd duration, else None."""
    def boxes(off, end):
        while off + 8 <= end:
            size, kind = struct.unpack(">I4s", head[off:off + 8])
            hdr = 8
            if size == 1 and off + 16 <= end:
                size, hdr = struct.unpack(">Q", head[off + 8:off + 16])[0], 16
            if size < hdr or off + size > end:
                return
            yield kind, off + hdr, off + size
            off += size
    for kind, body, end in boxes(0, len(head)):
        if kind != b"moov":
            continue
        children = list(boxes(body, end))
        if not any(k == b"mvex" for k, _, _ in children):
            return None
        for k, b, e in children:
            if k != b"trak":
                continue
            for k2, b2, e2 in boxes(b, e):
                if k2 != b"mdia":
                    continue
                for k3, b3, e3 in boxes(b2, e2):
                    if k3 == b"mdhd" and b3 < e3:
                        off, n = (b3 + 24, 8) if head[b3] == 1 else (b3 + 16, 4)
                        return (off, n) if off + n <= e3 and any(head[off:off + n]) else None
    return None


_fixes = {}


def duration_fix(key, url, size, headers=None):
    if key not in _fixes:
        try:
            with upstream_get(url, 0, min(size, 16384) - 1, headers) as res:
                _fixes[key] = mdhd_duration_field(res.read())
        except Exception:
            return None  # serve unpatched rather than fail; try again next request
    return _fixes[key]


# ---- Library sync ----------------------------------------------------------------------------
# One JSON document per GitHub account: favourites, playlists, saved
# collections, followed artists, history and which songs were downloaded.
# Clients merge record by record before they write, so the server only keeps
# the latest document (and the one before it, as a safety copy).

SYNC_DIR = os.path.join(CERT_DIR, "sync")
SYNC_MAX = 16 << 20
_sync_lock = threading.Lock()


def sync_path(user, suffix=""):
    return os.path.join(SYNC_DIR, f"{int(user['id'])}{suffix}.json")


def sync_get(user):
    try:
        with open(sync_path(user), encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {"rev": 0, "data": None}


def sync_put(user, body):
    doc = json.loads(body)
    if not isinstance(doc, dict) or not isinstance(doc.get("data"), dict):
        raise HttpError(400, "bad_body", "Expected {data: {...}}")
    os.makedirs(SYNC_DIR, mode=0o700, exist_ok=True)
    with _sync_lock:
        rev = sync_get(user).get("rev", 0) + 1
        out = {"rev": rev, "at": int(time.time() * 1000), "data": doc["data"]}
        path, tmp = sync_path(user), sync_path(user, ".tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False)
        if os.path.exists(path):
            os.replace(path, sync_path(user, ".prev"))
        os.replace(tmp, path)
    return {"rev": rev}


# ---- Bilibili downloads ----------------------------------------------------------------------
# Bilibili's CDN refuses (403) any request that carries a web page's Origin
# header, and any open-ended Range. fetch() always sends Origin, so the app
# cannot download from the CDN itself (playback works: <audio> sends none).
# Downloads come through here instead, in bounded 1 MB ranges.

BILI_ID = re.compile(r"^(BV[0-9A-Za-z]{10})_(\d{1,15})$")
BILI_CDN_HEADERS = {"Referer": "https://www.bilibili.com/"}


def bili_resolve(bvid, cid, force=False):
    key = f"bv:{bvid}:{cid}"
    with _resolve_lock:
        hit = _resolved.get(key)
    if hit and not force and hit[2] - 600 > time.time():
        return hit
    a = bili_audio(bvid, cid)
    last = None
    for url in [a["url"], *a["backups"]]:
        try:
            size = upstream_size(url, BILI_CDN_HEADERS)
        except Exception as e:  # try the next mirror
            last = e
            continue
        if size:
            hit = (url, size, a["expires"] // 1000, 0)
            with _resolve_lock:
                _resolved[key] = hit
            return hit
    raise HttpError(502, "no_stream", f"No reachable Bilibili mirror ({last})")


def bili_download(bvid, cid):
    sid = f"{bvid}_{cid}"
    if not BILI_ID.match(sid):
        raise HttpError(400, "bad_id", "Bad video id")
    bili_resolve(bvid, cid)
    exp = int(time.time()) + 6 * 3600
    return {"url": f"/bili/stream/{sid}.m4a?exp={exp}&sig={sign(sid, exp)}", "kind": "m4a", "expires": exp * 1000}


# ---- HTTP --------------------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "verse-relay"
    timeout = 30  # also bounds a TLS handshake that never finishes

    def cors(self):
        origin = self.headers.get("Origin", "")
        self.send_header("Access-Control-Allow-Origin", origin if origin in ALLOWED_ORIGINS else ALLOWED_ORIGINS[0])
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Vary", "Origin")

    def send(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        try:
            user = authenticate(self.headers)
            if path != "/sync":
                raise HttpError(404, "not_found", "No such route")
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > SYNC_MAX:
                raise HttpError(413, "too_large", "Library document too large")
            return self.send(200, sync_put(user, self.rfile.read(n)))
        except HttpError as e:
            self.send(e.status, {"error": e.code, "message": e.message})
        except Exception as e:
            self.send(400, {"error": "bad_body", "message": str(e)})

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.end_headers()

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        path = url.path
        q = dict(urllib.parse.parse_qsl(url.query))
        if path in ("/", "/verse"):
            self.send_response(302)
            self.send_header("Location", APP_PREFIX)
            self.send_header("Content-Length", "0")
            return self.end_headers()
        if path.startswith(APP_PREFIX):
            return self.mirror(path[len(APP_PREFIX):])
        if path.startswith("/yt/stream/"):
            vid = path[len("/yt/stream/"):].removesuffix(".m4a")
            return self.stream(vid, q, VIDEO_ID.match(vid), lambda force=False: yt_resolve(vid, force))
        if path.startswith("/bili/stream/"):
            sid = path[len("/bili/stream/"):].removesuffix(".m4a")
            m = BILI_ID.match(sid)
            return self.stream(sid, q, m, lambda force=False: bili_resolve(m.group(1), m.group(2), force), BILI_CDN_HEADERS)
        try:
            if path == "/health":
                return self.send(200, {"ok": True})
            user = authenticate(self.headers)
            if path == "/auth/me":
                return self.send(200, user)
            if path == "/sync":
                return self.send(200, sync_get(user))
            if path == "/bili/search":
                key = f"s:{q.get('q', '')}:{q.get('page', '1')}"
                return self.send(200, cached(key, 600, lambda: bili_search(q.get("q", ""), q.get("page", "1"))))
            if path == "/bili/view":
                return self.send(200, cached(f"v:{q.get('bvid')}", 3600, lambda: bili_view(q.get("bvid"))))
            if path == "/bili/space":
                mid = str(int(q.get("mid", "0")))
                return self.send(200, cached(f"u:{mid}", 1800, lambda: bili_space(mid)))
            if path == "/bili/download":
                return self.send(200, bili_download(q.get("bvid", ""), q.get("cid", "")))
            if path == "/bili/audio":
                return self.send(200, bili_audio(q.get("bvid"), q.get("cid"), mp4=bool(q.get("mp4"))))
            hl = "zh" if q.get("hl") == "zh" else "en"
            gl = q.get("gl") if q.get("gl") in REGIONS else "FI"
            if path == "/yt/home":
                return self.send(200, cached(f"yh:{hl}:{gl}", 1800, lambda: yt_home(hl, gl)))
            if path == "/yt/explore":
                return self.send(200, cached(f"ye:{hl}:{gl}", 1800, lambda: yt_explore(hl, gl)))
            if path == "/yt/mood":
                return self.send(200, cached(f"ym:{hl}:{gl}:{q.get('params')}", 3600, lambda: yt_mood(q.get("params"), hl, gl)))
            if path == "/yt/playlist":
                return self.send(200, cached(f"yp:{hl}:{q.get('id')}", 1800, lambda: yt_playlist(q.get("id"), hl)))
            if path == "/yt/search":
                key = f"ys:{hl}:{q.get('q', '')}"
                return self.send(200, cached(key, 600, lambda: yt_search(q.get("q", ""), hl)))
            if path == "/yt/album":
                return self.send(200, cached(f"ya:{hl}:{q.get('id')}", 3600, lambda: yt_album(q.get("id"), hl)))
            if path == "/yt/artist":
                return self.send(200, cached(f"yar:{hl}:{gl}:{q.get('id')}", 3600, lambda: yt_artist(q.get("id"), hl, gl)))
            if path == "/yt/radio":
                return self.send(200, cached(f"yr:{hl}:{q.get('id')}", 600, lambda: yt_radio(q.get("id"), hl)))
            if path == "/yt/audio":
                return self.send(200, yt_audio(q.get("id")))
            raise HttpError(404, "not_found", "No such route")
        except HttpError as e:
            self.send(e.status, {"error": e.code, "message": e.message})
        except Exception as e:  # keep the relay up whatever upstream does
            self.send(502, {"error": "upstream", "message": str(e)})

    def mirror(self, rest):
        if ".." in rest.split("/"):
            return self.send(404, {"error": "not_found"})
        req = urllib.request.Request(APP_UPSTREAM + rest, headers={"User-Agent": "verse-relay"})
        try:
            with urllib.request.urlopen(req, timeout=15) as res:
                status, ctype, body = res.status, res.headers.get("Content-Type", ""), res.read()
        except urllib.error.HTTPError as e:
            status, ctype, body = e.code, e.headers.get("Content-Type", ""), e.read()
        except Exception as e:
            return self.send(502, {"error": "upstream", "message": str(e)})
        self.send_response(status)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header("Content-Length", str(len(body)))
        # The service worker does the app's caching; the HTTP cache must not
        # hold a stale shell file across releases.
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def stream(self, vid, q, valid, resolve, headers=None):
        """Signed link → the audio bytes, honouring Range, fetched upstream in 1 MB pieces."""
        try:
            exp = int(q.get("exp", "0"))
        except ValueError:
            exp = 0
        if not valid or exp < time.time() or not hmac.compare_digest(q.get("sig", ""), sign(vid, exp)):
            return self.send(403, {"error": "bad_link"})
        try:
            url, size, _, available_at = resolve()
            wait_until(available_at)
        except Exception as e:
            return self.send(502, {"error": "upstream", "message": str(e)})
        m = re.match(r"bytes=(\d*)-(\d*)", self.headers.get("Range", ""))
        start, end = 0, size - 1
        if m and m.group(1):
            start = int(m.group(1))
            if m.group(2):
                end = min(int(m.group(2)), size - 1)
        elif m and m.group(2):  # suffix range: the last N bytes
            start = max(0, size - int(m.group(2)))
        if start > end:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            self.send_header("Content-Length", "0")
            return self.end_headers()
        self.send_response(206 if m else 200)
        self.cors()  # downloads read it with fetch()
        self.send_header("Content-Type", "audio/mp4")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if m:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Cache-Control", "private, max-age=3600")
        self.end_headers()
        fix = duration_fix(vid, url, size, headers) if start < 16384 else None
        pos, retried = start, False
        while pos <= end:
            stop = min(pos + CHUNK - 1, end)
            try:
                with upstream_get(url, pos, stop, headers) as res:
                    data = res.read()
            except urllib.error.HTTPError as e:
                if e.code == 403 and not retried:  # link expired or rotated: resolve again once
                    retried = True
                    url, _, _, available_at = resolve(force=True)
                    wait_until(available_at)
                    continue
                return
            except Exception:
                return
            if not data:
                return
            if fix and pos < fix[0] + fix[1] and fix[0] < pos + len(data):
                data = bytearray(data)
                for i in range(max(fix[0], pos), min(fix[0] + fix[1], pos + len(data))):
                    data[i - pos] = 0
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                return  # the player moved on
            pos += len(data)

    def log_message(self, fmt, *args):
        # One line per request without query strings (they hold search terms).
        print(f"{self.command} {self.path.split('?')[0]} {args[1] if len(args) > 1 else ''}", flush=True)


# ---- TLS -----------------------------------------------------------------------------------

def fetch_cert():
    """`tailscale cert` returns the cached certificate and renews it when it nears expiry."""
    crt, key = os.path.join(CERT_DIR, "tls.crt"), os.path.join(CERT_DIR, "tls.key")
    subprocess.run(["tailscale", "cert", "--cert-file", crt, "--key-file", key, TLS_DOMAIN],
                   check=True, capture_output=True, timeout=120)
    return crt, key


def tls_context():
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(*fetch_cert())

    def renew():
        while True:
            time.sleep(24 * 3600)
            try:
                ctx.load_cert_chain(*fetch_cert())  # applies to new connections
            except Exception as e:
                print(f"cert renewal failed: {e}", flush=True)

    threading.Thread(target=renew, daemon=True).start()
    return ctx


if __name__ == "__main__":
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    if TLS_DOMAIN:
        # Handshake lazily in the request thread, so a slow client cannot stall accept().
        server.socket = tls_context().wrap_socket(server.socket, server_side=True, do_handshake_on_connect=False)
    print(f"verse-relay on {'https' if TLS_DOMAIN else 'http'}://{HOST}:{PORT}", flush=True)
    server.serve_forever()
