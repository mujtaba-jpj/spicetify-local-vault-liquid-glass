# Roadmap — Spicetify Local Vault & Apple Music Liquid Glass Pro

Shared backlog and handoff across active branches and threads.

## Completed & Verified

- **Core Local Vault v2/v3 & Apple Music Liquid Glass Pro**
  - Dark Graphite & Light Frosted Liquid Glass theme (16 schemes, glass clarity presets, floating player capsule, Control Center appearance popover).
  - Native Spotify Local Files playback & strict album/artist queue ordering, media-key/skip fix, clickable local artists across bottom bar / right pane / playlists, Back/Forward sub-route history.
  - Hybrid AI metadata cleanup (Gemini, Groq, OpenRouter, local Ollama) + Genius/iTunes/Deezer/MusicBrainz lookup, multi-artist indexing, artist portraits, Singles separation, unified multi-artist albums & cover art, native RIFF ID3v2.3 `APIC` WAV embedding, drag-and-drop file/folder import, zero SQLite FD leaks.
- **Cross-Platform Companion Backend (`phase1/pr1-backend`)**
  - Full Windows, macOS, and Linux path normalization, dynamic tool resolution, headless UTF-8 logging & in-place log rotation, native Trash/Recycle Bin safety, file manager reveal, and Spotify prefs parsing.
  - **YouTube cookies & error handling:** Optional browser cookie import (`--cookies-from-browser`) and `cookies.txt` (`--cookies`) in Settings, IPv4/client probe retries, Windows `cp1252`/UTF-8 subprocess decoding (`decode_process_bytes`), and clear sign-in / Chrome cookie-lock guidance.
  - **Cross-platform streaming link resolver:** Qobuz, Tidal, Apple Music, Deezer, Spotify, Amazon Music, and Songlink track/album resolution with canonical metadata/artwork, duration-aware YouTube/SoundCloud audio matching (skipping previews, remixes, and DRM-locked tracks), and deferred `lvmatch://` album resolution.
  - **Windows playback & folder UX fixes:** Fast cached WAV Local Preview transcoding (`?preview=1`) for Windows Spotify CEF without HTML5 AAC codecs, Windows socket-abort handling, fast Windows 11 Explorer folder/file picker (~0.4s via Tk subprocess) + inline watched-folder path input, lightweight 3s background folder watcher with focus-triggered UI refresh, Spotify Import to Library rollout detection, and Liquid Glass Notistack error toast styling.

---

## Active & Queued Passes

### Pass 1 — Finish & Merge Phase 1 PRs
- [ ] Review & merge `phase1/pr1-backend` (cross-platform backend, cookies, streaming link resolver, WAV preview, folder watcher, fast Windows picker).
- [ ] Review & merge `phase1/pr3-theme` (Apple Music Liquid Glass Pro polish, spring hover volume, and Notistack error toast Liquid Glass fix).
- [ ] Cross-platform installer & setup scripts (Windows PowerShell installer/uninstaller + Scheduled Task setup alongside `install.sh` / `revert.sh`).

### Pass 2 — Modularize Local Vault Frontend *(after Phase 1 PRs merge)*
- **Why wait:** Doing this after Phase 1 PRs land avoids rebase conflicts across open branches.
- **Goal:** Split `spicetify-apps/local-vault/index.js` (~8.5k lines) into clean, focused modules using Spicetify CustomApp native `manifest.json` `subfiles` (zero bundler/build step required), e.g.:
  - `api-and-spotify.js` (companion API client, `LocalFilesAPI` / `LibraryUserCustomization` integration, playback & history helpers)
  - `modals.js` (`SettingsModal`, `TrackEditorModal`, `AiMetadataModal`, `ArtistMergeModal`)
  - `add-music.js` (URL inspection, streaming link preview card, drag-and-drop import staging, download queue)
  - `index.js` (library views: Tracks, Albums, Artists, Folders, and main app shell)
- **Acceptance checks:** `node --check` on every module, `node tests/test_frontend_perf.mjs` passes, `spicetify apply` loads `/local-vault` cleanly with zero console errors.

### Pass 3 — Local Vault UI & QoL Improvements

#### Bundle 1 — Playback & Conversion Friction (Do First)
- [ ] **1-click Convert Album & Bulk Selection to M4A / MP3:** Convert an entire FLAC/lossless album from the album header/menu or multi-track selection with live progress (instead of one track at a time), plus an inline prompt banner on non-native/FLAC albums.
- [ ] **Separate Spotify-ready M4A output folder:** Save converted M4A files into a dedicated Spotify-ready directory (e.g. `<download_dir>/<Artist>/<Album>/`) rather than next to archival FLACs, keeping lossless catalogs untouched and clean.
- [ ] **Smart FLAC + M4A pair deduplication:** When both a lossless archive folder and a Spotify-ready M4A folder are watched, collapse matching FLAC/M4A pairs into a single library entry (preferring Spotify-native playback while surfacing lossless archive status) so tracks and albums don't appear duplicated.
- [ ] **Spotify Local Files Sync Doctor:** Compare Local Vault's `watched_dirs` against Spotify's configured Local Files folders (parsed from Spotify `prefs`) and display a dismissible setup banner naming missing folders with a 1-click path copy when they diverge.
- [ ] **Smart Spotify column when Cloud Import beta isn't rolled out:** When Spotify's `LibraryUserCustomization` rollout flags are off for the account, repurpose the column to show actual playback readiness (Ready in Spotify / Folder not in Spotify / Needs M4A conversion) instead of dead idle/hover Upload pills.

#### Bundle 2 — Add Music Search & Liquid Glass Preview Player
- [ ] **In-app search in Add Music:** When input isn't a URL, search YouTube, SoundCloud, and catalog metadata inline (displaying cover art, artist, duration, and single/album match) instead of failing with `not a valid URL`, plus a subtle clipboard-link chip when a supported music URL is copied.
- [ ] **Custom Liquid Glass Local Preview mini-player:** Replace the raw Chromium `<audio controls>` widget with a Liquid Glass mini-player matching the floating player capsule (Play/Pause, Prev/Next across the preview queue, hover-swelling scrubber, volume control, mutual auto-pause with Spotify's main player, active equalizer highlight on the previewing track row, and 1-click Convert to M4A when previewing FLACs).

#### Bundle 3 — Visual & Layout Polish
- [ ] **Tabbed Settings modal with sticky footer:** Fixed header + sticky Save/Cancel footer with segmented tabs (**Folders**, **Downloads & Cookies**, **AI & Tagging**, **Storage**) and auto-hidden scrollbars.
- [ ] **Album & Artist page polish:** Hide the redundant Album column inside album detail views; add Shuffle, quick Edit/Playlist actions, and subtle cover-tinted hero gradients; show track count and format hint on album cards; optional folding of 1-track self-titled files into Singles; spring reveal animations on modals and context menus.
- [ ] **Actionable empty states:** Distinguish an empty library (onboarding actions for Add Music and Watch Folder) from no filter/search matches (1-click Clear Filters).

#### Bundle 4 — Power QoL
- [ ] **Wi-Fi Send to Phone (QR transfer):** Opt-in temporary LAN download link + QR code on any track or album (single file or album ZIP, ephemeral token expiring after transfer/timeout) so accounts without Spotify Premium or Cloud Import can transfer tracks to mobile Spotify in seconds.
- [ ] **Drag-to-reorder album tracklists & multi-disc dividers:** Reorder tracks inside an album page and batch-save `track_number` tags in one click, plus Disc 1 / Disc 2 section headers.
- [ ] **Synced lyrics (`.lrc`) support:** Fetch via LRCLIB (free, no API key, stdlib HTTP) or attach local sidecar `.lrc` files for local/unreleased tracks.
- [ ] **Optional loudness normalization (`-14 LUFS`):** Optional `ffmpeg` loudness normalization on download/convert so leaks and YouTube rips match Spotify's streaming catalog volume.
- [ ] **Keyboard shortcuts, Track Technical Inspector, & side-by-side Duplicate Resolver:** `/` or `Ctrl+F` search, `Ctrl+V` quick-inspect URL, `Ctrl+A`, `Delete`, `Space` (preview); compact Track Details drawer (codec, bit depth/sample rate, path, cover resolution, Spotify match diagnostics); side-by-side duplicate comparison across folders/formats.

### Pass 4 — Backend Performance, Concurrency & Maintainability *(Phase 2 PRs 5–8)*
- [ ] **Backend perf:** Run `ffprobe` scanning outside the SQLite write lock with batch upsert, reuse a shared SSL context, and eliminate Windows IPv6 fallback delay when probing local Ollama.
- [ ] **Concurrency & Windows file-lock safety:** Remove duplicate metadata flush thread, guard cache/rate-limit state under one lock, add retry-with-backoff helper for locked files, and fix art-cache eviction when fast rewrites keep identical timestamps.
- [ ] **Frontend & theme perf:** Skip heavy backdrop blur on flat controls outside Liquid Glass, cap unbounded theme DOM retry loops, and paginate Spotify imported/synced library fetches past the 1,000-track cap.
- [ ] **Cleanup & resilience:** Replace fragile hashed/English-only Quick-Drop selectors, replace native browser `confirm()` popups with Liquid Glass confirmation modals, and align remaining theme accent contrast mismatches.
