# Verse

An iOS 26-style music player that runs as a web app. Add it to the Home Screen
and it behaves like a native app: full screen, lock-screen controls, and
downloaded songs that play offline.

Live: https://wenyanapp.github.io/verse/

## Sources

- **Music**: the open [Audius](https://audius.co) catalog through its public,
  keyless API (`api.audius.co`, CORS-open, 320 kbps MP3 streams).
- **Lyrics**: [LRCLIB](https://lrclib.net), synced LRC when available.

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
