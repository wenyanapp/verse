# Verse

An iOS 26-style music player that runs as a web app. Add it to the Home Screen
and it behaves like a native app: full screen, lock-screen controls, and
downloaded songs that play offline.

Live: https://wenyanapp.github.io/verse/

## Sources

- **Music**: the open [Audius](https://audius.co) catalog through its public,
  keyless API (`api.audius.co`, CORS-open, 320 kbps MP3 streams).
- **Bilibili**: video search and playback through `relay/` (see Backend).
  Multi-part videos open as albums. Audio streams straight from Bilibili's CDN
  with no Referer (hence `<meta name="referrer" content="no-referrer">`).
- **YouTube Music**: songs, albums and radio (autoplay) through `relay/`
  (ytmusicapi + yt-dlp). YouTube binds stream URLs to the requesting IP, so
  the relay proxies the audio (`/yt/stream`, signed links, 1 MB upstream
  ranges, waiting for the URL's `available_at`).
- **Lyrics**: [LRCLIB](https://lrclib.net), synced LRC when available.

YouTube's m4a files are fragmented but still give the full length in the
track's `mdhd` box, and Apple's decoder adds the two: the song reports twice
its length and plays silence after the music. The relay zeroes that field in
what it serves, and `library.js` repairs songs saved before that.

## Crossfade

Songs fade into each other (Library > account menu > Crossfade, 6 s by
default; not between songs of the same album, which still run gaplessly). The
next song loads in a second `<audio>` element. iOS ignores `<audio>.volume`,
so both elements feed Web Audio gain nodes; iOS interrupts the AudioContext
when the app goes to the background, and `player.js` resumes it at once,
which keeps it running in the native shell. In an iOS Home Screen web app it
is off by default. With the graph on, every source must allow CORS, so
Bilibili then plays through the relay (`/bili/stream`) instead of its CDN.

## Backend

The app is private: it opens only after a GitHub sign-in by an allowed
account (ids in `worker/wrangler.jsonc` and `relay/verse_relay.py`).

- `worker/` (Cloudflare, `verse-api.uenian33.workers.dev`): GitHub OAuth
  Device Flow. The GitHub token is the session; nothing is stored server-side.
  Deploy with `npx wrangler deploy` from `worker/`.
- `relay/` (office PC, user service `verse-relay`): the Bilibili API.
  Bilibili answers every Cloudflare IP with HTTP 412, so this runs where it is
  accepted, bound to the Tailscale address with a `tailscale cert`
  certificate: `https://<office-pc>.ts.net:8790`, tailnet only. It checks the
  same GitHub token itself. Installed at `~/.local/share/verse-relay/` (own
  venv: Python 3.12, yt-dlp nightly, ytmusicapi; deno in `~/.local/bin` for
  yt-dlp) with the unit in `~/.config/systemd/user/`. (`tailscale serve` is not used: the
  existing serve config there can only be changed by root.)
- Browsers refuse requests from a public site to a private address, so the
  Pages copy cannot reach the relay. The relay therefore also mirrors the app
  from Pages at `https://<office-pc>.ts.net:8790/verse/`: that is the copy to
  use (and add to the Home Screen) for Bilibili. It follows each Pages deploy;
  only `relay/verse_relay.py` changes need copying to the office PC.
- Library sync: iOS deletes a Home Screen app's storage with the app, so
  favourites, playlists, saved items, history, settings and the list of
  downloaded songs are kept on the relay too (`GET/POST /sync`, one JSON file
  per GitHub account in `~/.local/share/verse-relay/sync/`, plus the previous
  version). `js/sync.js` merges record by record; a fresh install gets its
  library back and downloads its songs again.

## Native shell (iOS)

`ios/` is a small WKWebView app (`com.wenyan.verse`) around the relay copy.
It exists because iOS shows a Home Screen web app's playback in the Dynamic
Island even while the app is open; a native app in front does not get it.
The page knows it runs there through `window.__verseShell` (it then counts
as installed) and asks the shell for a light status bar over Now Playing.
Service workers work because the relay host is listed in `WKAppBoundDomains`.
Build and install with `./ios/install.sh` (XcodeGen, free-team signing): the
profile lasts 7 days, so run it again to renew. Storage is the shell's own:
it does not share the Safari or Home Screen copy's library, except through sync.

## Layout

Plain ES modules, no build step.

| File | Role |
|---|---|
| `js/app.js` | boot, tab bar, per-tab navigation stacks, edge-swipe back |
| `js/views.js` | every page: Home, New, Library, Search, details, playlists |
| `js/nowplaying.js` | mini player, full-screen player, lyrics, queue |
| `js/player.js` | `<audio>` engine, queue, shuffle/repeat/autoplay, Media Session |
| `js/library.js` | favourites, playlists, saved items, downloads, history |
| `js/db.js` | IndexedDB (`verse1`; never rename it, see the comment there) |
| `js/api.js` | Audius + LRCLIB clients and normalisation |
| `js/bili.js` | Bilibili client (via the relay), parts → album tracks |
| `js/yt.js` | YouTube Music client (via the relay): search, albums, radio, streams |
| `js/sync.js` | library sync with the relay, download restore after a reinstall |
| `js/auth.js` | GitHub Device Flow sign-in, authenticated backend fetch |
| `js/config.js` | Worker and relay URLs |
| `sw.js` | shell precache, catalog network-first, artwork cache-first |

## Deploy

```zsh
./build.sh          # stamps sw.js with a hash of the shell files
git commit -am "…" && git push
```

Always run `build.sh` before pushing: installed copies only pick up a new
build when the service worker's `VERSION` changes. When it does, the app shows
a "new version" banner instead of reloading mid-song.

Icons are rebuilt from `tools/note.svg` with `tools/make-icons.sh`.

## Local testing

```zsh
python3 -m http.server 8765 --bind 127.0.0.1
```
