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

Standard library only (the office PC has Python 3.10 and Node 12).
"""

import hashlib
import json
import os
import re
import ssl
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


def bili(path, params, retry=True):
    url = f"https://api.bilibili.com{path}?{urllib.parse.urlencode(params)}"
    status, d = get_json(url, {"User-Agent": BROWSER_UA, "Referer": "https://www.bilibili.com/", "Cookie": bili_cookie()})
    if (not d or d.get("code") in (-412, -352)) and retry:
        bili_cookie(force=True)
        return bili(path, params, retry=False)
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


# ---- HTTP --------------------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    server_version = "verse-relay"
    timeout = 30  # also bounds a TLS handshake that never finishes

    def cors(self):
        origin = self.headers.get("Origin", "")
        self.send_header("Access-Control-Allow-Origin", origin if origin in ALLOWED_ORIGINS else ALLOWED_ORIGINS[0])
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, OPTIONS")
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
        try:
            if path == "/health":
                return self.send(200, {"ok": True})
            user = authenticate(self.headers)
            if path == "/auth/me":
                return self.send(200, user)
            if path == "/bili/search":
                key = f"s:{q.get('q', '')}:{q.get('page', '1')}"
                return self.send(200, cached(key, 600, lambda: bili_search(q.get("q", ""), q.get("page", "1"))))
            if path == "/bili/view":
                return self.send(200, cached(f"v:{q.get('bvid')}", 3600, lambda: bili_view(q.get("bvid"))))
            if path == "/bili/audio":
                return self.send(200, bili_audio(q.get("bvid"), q.get("cid"), mp4=bool(q.get("mp4"))))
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
