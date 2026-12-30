# AGENTS.md — Spicetify Local Vault & Apple Music Liquid Glass Pro

## Workspace & Live Runtime

Two components live in this repo:
- **Apple Music Liquid Glass Pro** (`themes/AppleMusicLiquidGlassPro/`) — Apple-inspired Liquid Glass Spicetify theme (dark graphite & light frosted modes, 16 schemes).
- **Local Vault** (`local-vault-companion/`, `spicetify-apps/local-vault/`, `spicetify-extensions/local-vault-quickdrop.js`) — active development focus: link downloader & streaming-link matcher, local audio file drop/import, AI metadata & artwork manager, and Spotify Local Files integration.

Live environment facts:
- **Zero external Python dependencies:** Keep `local-vault-companion/` strictly Python stdlib only (`tests/test_platform_utils.py` enforces this). External CLI tools used are `yt-dlp`, `ffmpeg`, and `ffprobe` (resolved dynamically via `platform_utils.resolve_tool`).
- **Marketplace paths:** Root `manifest.json` hardcodes `themes/AppleMusicLiquidGlassPro/...` and `images/...` (including a jsDelivr CDN URL). Do not move or rename those top-level paths.
- **macOS live runtime:** Spicetify symlinks `~/.config/spicetify/{Themes/AppleMusicLiquidGlassPro,CustomApps/local-vault,Extensions/local-vault-quickdrop.js}`. Companion runs via LaunchAgent `~/Library/LaunchAgents/com.spicetify.localvault.plist` on `http://127.0.0.1:48721`.
- **Windows live runtime:** Companion runs via Scheduled Task `SpicetifyLocalVaultCompanion` using `pythonw.exe` from `~/.config/spicetify-local-vault/companion/server.py` on `http://127.0.0.1:48721`; Spicetify assets live under `%APPDATA%\spicetify\{Themes,CustomApps,Extensions}`.
- **Runtime state:** `~/.config/spicetify-local-vault/` (`config.json`, `library.db`, `metadata-cache.json`, `art-cache/`, `staging/`, `logs/`).
- **Guardrails:** Treat `ai_api_key` in `~/.config/spicetify-local-vault/config.json` as secret (redact when inspecting config). Keep `~/.config/spicetify-local-vault/backup/config-xpui.ini.original` and the user's `watched_dirs` intact. Leave live Spotify playback untouched when testing. Commit/push only when asked.

## Verification Loop

Run after every edit to verify before replying:
- **Companion (`local-vault-companion/*.py`):**
  1. Compile all modules (`python -m py_compile` across `local-vault-companion/*.py`) and run `python -m unittest discover -s tests`.
  2. Reload live daemon if syncing live:
     - **macOS:** `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.spicetify.localvault.plist 2>/dev/null || true; sleep 0.6; launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.spicetify.localvault.plist` and confirm `lsof -nP -p $(lsof -t -iTCP:48721 -sTCP:LISTEN) | grep library.db` reports zero leaked DB handles.
     - **Windows:** Copy updated `local-vault-companion\*.py` to `%USERPROFILE%\.config\spicetify-local-vault\companion\`, restart `SpicetifyLocalVaultCompanion` (`Stop-ScheduledTask` / `Start-ScheduledTask`).
  3. Confirm `GET http://127.0.0.1:48721/api/health` (including `tools.yt_dlp` != `"missing"`) and `GET http://127.0.0.1:48721/api/library` return `200`.
- **Spicetify app / extension / theme (`spicetify-apps/`, `spicetify-extensions/`, `themes/`):**
  1. `node --check` on every edited `.js` file and `node tests/test_frontend_perf.mjs`.
  2. Apply via `spicetify apply` (or `spicetify apply -n` to avoid interrupting live Spotify playback, followed by a hard reload `Ctrl+Shift+R` / `Cmd+Shift+R` in Spotify so CEF clears cached custom-app chunks).

## Backend Architecture & Gotchas

### SQLite, HTTP Server & Folder Watcher (`library_index.py`, `server.py`)
- Route every SQLite query through `LibraryIndex._connect()`, a `@contextmanager` that always calls `conn.close()` in `finally:`. Python's `with sqlite3.connect(...)` only commits/rolls back and leaves descriptors open, exhausting macOS's 256-FD LaunchAgent limit.
- Keep `LocalVaultHandler.timeout = 30`, guard `log_message` with `_LOG_LOCK`, and keep signal handlers (`_shutdown`) free of `print()` calls (avoids `Fatal Python error: _enter_buffered_busy`).
- Keep `Access-Control-Allow-Private-Network: true` and `X-Filename, X-Batch-Id, X-Relative-Path` in `_cors_headers()` for Spotify CEF requests.
- Catch `(BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError)` in `_serve_audio_stream()` — Windows Chromium aborts mid-stream range probes with `ConnectionAbortedError` (WinError 10053), which otherwise triggers bogus HTTP 500s.
- **Background folder watcher:** `_folder_watcher()` in `server.py` checks `INDEX.compute_watched_fingerprint(watched_dirs)` every 3s (pure stat-only scan, zero `ffprobe` when unchanged), debounces 0.8s, and auto-indexes changes + syncs missing album art. Exposes `library_version` in `/api/health` and `/api/library` so the frontend refreshes on window focus/visibility without idle polling.

### Cross-Platform Windows / macOS / Linux Primitives (`platform_utils.py`, `media_engine.py`)
- **Subprocess encoding:** PyInstaller `yt-dlp.exe` on Windows runs in isolated mode (ignores `PYTHONUTF8=1`) and emits stderr/progress in `cp1252`. Capture binary bytes and decode via `platform_utils.decode_process_bytes()` (strict UTF-8 first, OS codepage fallback) so curly apostrophes and Unicode never garble into ``.
- **Tool detection timeout:** PyInstaller `yt-dlp.exe` takes ~5–7s to cold-unpack on Windows; keep `detect_tool_versions()` timeout >= 15s so `yt_dlp` is not falsely reported as `"missing"`.
- **Windows native folder/file pickers:** Avoid PowerShell + legacy WinForms `FolderBrowserDialog` as the primary path (slow cold boot, stalls enumerating drives, pops behind Spotify). Use an isolated Tk subprocess via `_windows_tk_python()` (resolving the `python.exe` sibling when running under headless `pythonw.exe` so stdout pipes work while `CREATE_NO_WINDOW` prevents any console flash) for the modern Windows 11 Explorer dialog (~0.4s), guarded by `_PICKER_LOCK` in `server.py`.
- **Windows CEF HTML5 `<audio>` preview:** Spotify's Windows CEF build omits proprietary AAC decoders in `<audio>`. `GET /api/stream/<id>?preview=1` uses `get_preview_audio_path()` to fast-decode `.m4a`/`.aac`/`.aiff`/`.wma` on demand to a cached WAV (`staging/preview-cache/`, bounded to 2 files, per-key locked, ~1–3s cold / ~20ms warm) with full `206` range seeking. Native `.mp3`/`.wav`/`.ogg`/`.opus`/`.flac` pass through untouched.

### Downloads, Cookies & Cross-Platform Links (`media_engine.py`, `link_resolver.py`, `config.py`)
- **YouTube cookies & retries:** `yt_cookies_mode` (`none` | `browser` | `file`), `yt_cookies_browser`, and `yt_cookies_file` pass `--cookies-from-browser` or `--cookies` to both `probe_url()` and `DownloadManager._run_job()`. On Windows, Chrome/Edge lock their cookie store (App-Bound Encryption), so Firefox or an exported Netscape `cookies.txt` is recommended. Both probing and downloading retry with `--force-ipv4` and alternate clients on transient errors, and surface clear errors via `friendly_yt_dlp_error()`.
- **Streaming catalog link resolver (`link_resolver.py`):** Qobuz, Tidal, Apple Music, Deezer, Spotify, Amazon Music, and Songlink URLs resolve official track/album metadata, full album tracklists, and high-res artwork via public catalog/OpenGraph/Songlink endpoints (`facebookexternalhit/1.1` for `open.qobuz.com` OG tags + UPC lookup on Deezer/iTunes, `api.deezer.com`, `itunes.apple.com/lookup`, `tidal.com/browse` + `song.link`), then match playable YouTube/SoundCloud streams via duration-aware scoring (`find_audio_matches()`, skipping 30s previews, remixes, and DRM-locked candidates). Albums defer tracks 2..N via `lvmatch://track?...` URIs resolved at download time.

### Albums, Singles, Artwork & WAV Embedding (`library_index.py`, `media_engine.py`)
- **Singles vs. Albums:** Tracks with album `""`, `"Unknown Album"`, `"Single"`, or `"Singles"` (`LOOSE_SINGLE_BUCKETS`) live in `single_track_ids`, never appear as album cards, and keep independent per-track artwork. Generic bucket names (`PER_ARTIST_ALBUM_BUCKETS`) stay separated per artist.
- **Compilation / multi-artist albums:** Non-generic named albums unify tracks across guest/producer/reference artists whenever release years do not conflict.
- **Unified album cover art:** Every track in a non-single album shares one canonical cover in `get_library_snapshot()` and on disk. Editing cover art on one album track syncs all sibling tracks (`sync_album_artwork_on_disk`).
- **Native WAV cover art:** `ffmpeg` cannot write `APIC` cover art into `.wav` files. `write_track_metadata()` uses pure-Python `_write_wav_id3v2_metadata()` for `.wav` to write a standard RIFF `id3 ` chunk (ID3v2.3 UTF-16 tags + `APIC` JPEG) bit-exact without touching PCM samples. Non-WAV formats without attached-pic support (`.aiff`) fall back to `art-cache/custom-<sha1>.jpg`.
- **Folder organizer:** `organize_tracks()` resolves `<base>/<Canonical Album Artist>/<Album>/` (and `<Primary Artist>/Singles/`), clamps long Windows paths deterministically, migrates sidecar artwork across moves, and prunes empty directories.

### AI Metadata, Artwork Search & Imports (`metadata_ai.py`, `media_engine.py`)
- **Multi-artist support:** `extract_track_artists()` splits multi-artist strings while preserving comma-artists (`Tyler, The Creator`, etc.), indexing tracks under every individual artist.
- **Rate limits & caching:** External lookups (Gemini/Groq/OpenRouter/Ollama, Genius, iTunes, Deezer, Cover Art Archive, Bing Square Web Images) run through per-provider `_RateLimiter`, `429 Retry-After` cooldowns, and a 7-day disk cache (`metadata-cache.json`). Artist portrait downloads pass `reject_blank=True`.
- **Local audio file drop/import:** `POST /api/import/stage` streams raw binary up to 500 MB into `staging/<batch_id>/<stage_id>/<original_filename>` (explicitly stripping `stage_id` so it never leaks as an album name; inferring album from folder `rel_path` when tag is empty). `POST /api/import/commit` converts/tags/organizes, syncs album art, indexes, and deletes the staging batch.

## Spotify 1.3.14 CEF Frontend, Theme & Extension Gotchas

- **Inspect real Spotify bundles before writing selectors or API calls:** Inspect installed `xpui` (`xpui.js`, `dwp-luc.js`, `dwp-now-playing-bar.js`, `dwp-panel-section.js`, `xpui-root-dialogs.js`) rather than guessing class names or Redux actions.
- **Native Spotify playback & queue:** Multi-track album/artist playback uses `spotify:internal:local-files` with ordered `pages` restricted strictly to `contextTracks` (`window.__LV_ACTIVE_QUEUE__`). Spotify's native engine supports `.mp3`, `.m4a`, `.mp4` only (not `.flac`), and requires the track's directory to be added in Spotify → Settings → Local Files.
- **Spotify Import to Library (`LibraryUserCustomization`):** Available on both Free (10h) and Premium (100h) accounts, but gated server-side by `enableLibraryUserCustomizationCreation` and `enableLibraryUserCustomizationDistribution` (18+ gradual rollout). Always check `getSpotifyCloudImportFlagState()` + modal mount guard before dispatching `libraryUserCustomizationModal/open*` so ineligible accounts get a clear notice instead of a silent no-op.
- **Notistack error toasts (`themes/AppleMusicLiquidGlassPro/user.css`):** `Spicetify.showNotification(msg, true)` uses Notistack's `MaterialDesignContent`, which applies solid red Material styling directly to `.notistack-MuiContent` (`[role="alert"]`). Style `.notistack-MuiContent` directly as a Liquid Glass surface and clear `.notistack-MuiContent > div` (only apply the inner-div rule to `[role="alert"]:not(.notistack-MuiContent) > div`) so error toasts never render as a pill nested inside a red rectangle.
- **Skip forward/back & clickable local artists (`local-vault-quickdrop.js`):** Hooks enabled/disabled skip buttons plus `MediaTrackNext`/`F9` with stuck-track recovery into `window.__LV_ACTIVE_QUEUE__`. Supports clickable local artists across Bottom Bar, Right Pane, and Playlists.
- **Tooltips & drag-drop isolation:** Keep injected search-bar tooltips in standalone `#lv-nav-tooltip`. Global URL drop overlay ignores `Files` drags and `open.spotify.com` drags (pasting Spotify links inside Add Music still works via `link_resolver.py`).
- **Frontend performance (`index.js`):** Maintain zero idle polling (only poll `/api/downloads` while jobs run; check `/api/health` `library_version` only on window focus/visibility), `O(1)` `buildSpotifyIndex` lookup, `React.memo` `TrackRow`, `useDeferredValue` search, and `sessionStorage` instant-mount cache (`lv-library-cache-v2`).

## Design Bar & Planning

- **Design:** Keep every surface clean, minimal, and faithful to Apple Liquid Glass in both dark graphite and light frosted modes; avoid extra badges, noisy gradients, or cluttered chrome.
- **Roadmap:** Track active passes, queued QoL items, and structural refactors in `docs/roadmap.md`.
