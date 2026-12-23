# AGENTS.md — Spicetify Local Vault & Apple Music Liquid Glass Pro

## Workspace & Live Runtime

Two components live in this repo:
- **Apple Music Liquid Glass Pro** (`themes/AppleMusicLiquidGlassPro/`) — Apple-inspired Liquid Glass Spicetify theme (stable; dark graphite & light frosted modes).
- **Local Vault** (`local-vault-companion/`, `spicetify-apps/local-vault/`, `spicetify-extensions/local-vault-quickdrop.js`) — active development focus: link downloader, local audio file drop/import, AI metadata & artwork manager, and Spotify Local Files integration.

Live environment facts:
- Spicetify symlinks `~/.config/spicetify/{Themes/AppleMusicLiquidGlassPro,CustomApps/local-vault,Extensions/local-vault-quickdrop.js}` directly to this workspace.
- Companion daemon runs via LaunchAgent `~/Library/LaunchAgents/com.spicetify.localvault.plist` on `http://127.0.0.1:48721` using Homebrew Python (`/opt/homebrew/opt/python@3.15/bin/python3.15`), `yt-dlp`, `ffmpeg`, and `ffprobe`. Keep `local-vault-companion/` **zero external Python dependencies** (stdlib only).
- Runtime state lives in `~/.config/spicetify-local-vault/` (`config.json`, `library.db`, `metadata-cache.json`, `art-cache/`, `staging/`, `logs/`).
- **Guardrails:** Treat `ai_api_key` in `~/.config/spicetify-local-vault/config.json` as secret (redact when inspecting config). Keep `~/.config/spicetify-local-vault/backup/config-xpui.ini.original` and the user's `watched_dirs` intact. Leave live Spotify playback untouched when testing. Commit/push only when asked.

## Verification Loop

Run after every edit to verify before replying:
- **Companion (`local-vault-companion/*.py`):**
  1. `/opt/homebrew/opt/python@3.15/bin/python3.15 -m py_compile local-vault-companion/*.py`
  2. Reload LaunchAgent:
     `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.spicetify.localvault.plist 2>/dev/null || true; sleep 0.6; launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.spicetify.localvault.plist`
  3. Confirm `GET http://127.0.0.1:48721/api/health` and `GET http://127.0.0.1:48721/api/library` return `200`, and `lsof -nP -p $(lsof -t -iTCP:48721 -sTCP:LISTEN) | grep library.db` reports zero leaked DB handles.
- **Spicetify app / extension / theme (`spicetify-apps/`, `spicetify-extensions/`, `themes/`):**
  1. `node --check` on every edited `.js` file.
  2. Run `spicetify apply`.

## Backend Architecture & Gotchas

### SQLite & HTTP Server (`library_index.py`, `server.py`)
- Route every SQLite query through `LibraryIndex._connect()`, a `@contextmanager` that always calls `conn.close()` in `finally:`. Python's `with sqlite3.connect(...)` only commits/rolls back and leaves descriptors open, quickly exhausting macOS's 256-FD LaunchAgent limit.
- Keep `LocalVaultHandler.timeout = 30` (reaps idle HTTP/1.1 keep-alive sockets), guard `log_message` with `_LOG_LOCK`, and keep signal handlers (`_shutdown`) free of `print()` calls (avoids `Fatal Python error: _enter_buffered_busy`).
- Keep `Access-Control-Allow-Private-Network: true` and `X-Filename, X-Batch-Id, X-Relative-Path` in `_cors_headers()` for Spotify CEF requests.

### Albums, Singles, Artwork & WAV Embedding (`library_index.py`, `media_engine.py`)
- **Singles vs. Albums:** Tracks with album `""`, `"Unknown Album"`, `"Single"`, or `"Singles"` (`LOOSE_SINGLE_BUCKETS`) live in `single_track_ids`, never appear as album cards, and keep independent per-track artwork. Generic bucket names (`PER_ARTIST_ALBUM_BUCKETS`: `Demos`, `Live Sessions`, `Greatest Hits`, `Untitled`, etc.) stay separated per artist.
- **Compilation / multi-artist albums:** Non-generic named albums unify tracks across guest/producer/reference artists whenever release years do not conflict (only splitting if tracks have conflicting non-empty years *and* share neither artist nor folder).
- **Unified album cover art:** Every track in a non-single album shares one canonical cover in `get_library_snapshot()` and on disk. Editing cover art on one album track syncs all sibling tracks (`sync_album_artwork_on_disk`); adding/importing/downloading/merging a track into an existing album inherits its cover automatically.
- **Native WAV cover art:** `ffmpeg` cannot write `APIC` cover art into `.wav` files. `write_track_metadata()` uses pure-Python `_write_wav_id3v2_metadata()` for `.wav` to write a standard RIFF `id3 ` chunk (ID3v2.3 UTF-16 tags + `APIC` JPEG) bit-exact without touching PCM samples—read natively by Spotify, Finder, and `ffprobe`. Non-WAV formats without attached-pic support (`.aiff`) fall back to `art-cache/custom-<sha1>.jpg`.
- **Folder organizer:** `organize_tracks()` resolves `<base>/<Canonical Album Artist>/<Album>/` (and `<Primary Artist>/Singles/`), migrates sidecar artwork across moves, and prunes empty directories.

### AI Metadata, Artwork Search & Imports (`metadata_ai.py`, `media_engine.py`)
- **Multi-artist support:** `extract_track_artists()` splits multi-artist strings while preserving comma-artists (`Tyler, The Creator`, etc.), indexing tracks under every individual artist.
- **Rate limits & caching:** External lookups (Gemini/Groq/OpenAI/Ollama, Genius, iTunes, Deezer, Cover Art Archive, Bing Square Web Images) run through per-provider `_RateLimiter`, `429 Retry-After` cooldowns, and a 7-day disk cache (`metadata-cache.json`). Artist portrait downloads pass `reject_blank=True` to skip solid-black/placeholder thumbnails.
- **Downloads (`yt-dlp`):** Auto-retries with `--force-ipv4` and alternate YouTube `player_client` profiles on HTTP 403, with `POST /api/downloads/<id>/retry`.
- **Local audio file drop/import:** `POST /api/import/stage` streams raw binary up to 500 MB into `staging/<batch_id>/<stage_id>/<original_filename>` (keeps original stem for untagged filename parsing; explicitly strips `stage_id` so it never leaks as a fallback album name; infers album from dropped folder `rel_path` when tag is empty). `POST /api/import/commit` converts/tags/organizes, syncs album art, indexes, and deletes the staging batch.

## Spotify 1.3.14 CEF Frontend & Extension Gotchas

- **Inspect real Spotify DOM before writing selectors:** Spotify 1.3.14 strips many `data-testid` attributes and splits UI across modern `dwp-*` bundles. Inspect live installed bundles in `/Applications/Spotify.app/Contents/Resources/Apps/xpui/` (`dwp-now-playing-bar.js`, `dwp-panel-section.js`, `dwp-luc.js`, `xpui-modules.js`) rather than guessing class names.
- **Native Spotify playback & queue:** Multi-track album/artist playback uses `spotify:internal:local-files` with ordered `pages` restricted strictly to `contextTracks` (`window.__LV_ACTIVE_QUEUE__`), preventing Spotify from appending unrelated local files.
- **Skip forward/back on local tracks (`local-vault-quickdrop.js`):** Hooks both enabled (`click`) and disabled (`pointerdown` bounding-rect hit-test) skip buttons plus `MediaTrackNext`/`F9` with a 180ms stuck-track recovery into `window.__LV_ACTIVE_QUEUE__`.
- **Clickable local artists across Spotify (`local-vault-quickdrop.js`):** Supports Bottom Bar (`.main-trackInfo-artists`, `context-item-info-second-row`, `now-playing-widget-v2-byline`), Right Pane (`dwp-panel-section.js` `.xWxKc65wzdsgLlhxW_rT` + hash-independent `.Root__right-sidebar` / `aside` text match), and Playlists (`.main-trackList-trackListRow` / `.main-trackList-rowSubTitle`). Uses `isCurrentTrackLocal()` to match both `spotify:local:` and cloud-synced local files.
- **Tooltips & drag-drop isolation:** Keep injected search-bar button tooltips in standalone `#lv-nav-tooltip` (Tippy clobbers `popper.id`). Global URL drop overlay ignores `Files` drags so local audio drops go straight to Local Vault's `.lv-dropzone` (which also handles dropped folders via `webkitGetAsEntry()`).
- **Frontend performance (`index.js`):** Maintain zero idle polling (only poll `/api/downloads` while jobs run), `O(1)` `buildSpotifyIndex` lookup, `React.memo` `TrackRow`, `useDeferredValue` search, and `sessionStorage` instant-mount cache (`lv-library-cache-v2`).

## Design Bar & Resume Point

- **Design:** Keep every surface clean, minimal, and faithful to Apple Liquid Glass in both dark graphite and light modes; avoid extra badges, noisy gradients, or cluttered chrome. The theme owns Spotify's entire visual style (keep Marketplace enabled, avoid conflicting themes/extensions).
- **Resume point (as of latest commit on `main`):**
  - Completed & verified: Local Vault v2/v3 (native Spotify playback/playlists/queue, skip-button fix, AI metadata + hints + ranked cover art, multi-artist chips & artist portraits, Singles separation, unified multi-artist albums & unified album cover art with native RIFF ID3v2.3 `APIC` WAV embedding, drag-and-drop local music file/folder import, clickable local artists in bottom bar / right pane / playlists, zero SQLite FD leaks).
  - Discussed next candidate feature: lightweight background folder watcher on `watched_dirs` so files dropped straight into Finder (`~/Music/Spotify Local Files`) auto-index within ~2s without clicking **Rescan**.
