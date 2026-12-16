# Spicetify Local Vault + Apple Music Liquid Glass Pro

Two Spicetify upgrades built for macOS:

## 1. Local Vault (Custom App + Companion Service + Quick-Drop Extension)

A Spotify-native **Custom App** (`spicetify-apps/local-vault/`) paired with a zero-dependency Python 3 companion daemon (`local-vault-companion/`) powered by `yt-dlp` and `ffmpeg`/`ffprobe`, plus an optional global drag-and-drop extension (`spicetify-extensions/local-vault-quickdrop.js`).

### Highlights
- **Drop or Paste Any Link**: YouTube, YouTube Music, SoundCloud, Bandcamp, Mixcloud, Vimeo, and full playlists/albums.
- **Shows Best Available Format + Full Format Control**:
  - Automatically probes the source URL and shows the exact highest-quality audio stream available (codec, bitrate, sample rate, estimated size).
  - Lets you choose between **Best for Spotify (Auto M4A/MP3)**, **Best Original Source (Untouched Raw)**, **M4A (AAC)**, **MP3 (320 kbps)**, **WAV (Uncompressed)**, and **FLAC (Lossless)** — clearly badged for Spotify native compatibility vs. lossless archive.
- **Pre-Download Tagging & Artwork**: Auto-cleans YouTube title noise, square-crops and embeds crisp cover art, and writes ID3/MP4/Vorbis tags before saving into your Spotify Local Files folder.
- **Improved Local Files Manager**:
  - Browse by **Albums** (with full Album Detail view & album-wide editing), **Artists** (with Artist Detail view), **All Tracks** (sortable, filterable by `Needs Metadata`, `Non-Spotify Format`, `Lossless`), and **Folders**.
  - **Lossless Metadata & Cover Art Editor**: Single-track and multi-track **Batch Editing** (with URL or image upload cover replacement using `ffmpeg -c:a copy`).
  - **Native Spotify Playback + Fallback Preview**: Matches local files to `spotify:local:...` URIs via `Spicetify.Platform.LocalFilesAPI` for direct Spotify playback & queueing, with a floating audio preview player and 1-click **Convert to Spotify M4A** for FLAC/WAV/unindexed files.
  - **Auto-Organize & Safe Delete**: Organize files into `Artist/Album/Track` folders, reveal in Finder, or move safely to macOS Trash.

---

## 2. Apple Music Liquid Glass Pro (`themes/AppleMusicLiquidGlassPro/`)

A local overhaul inspired by `Raitofod/spicetify-apple-music-liquid-glass` (inspected locally without touching or contributing to the upstream repo), re-engineered with authentic macOS Tahoe / iOS 26 Liquid Glass depth and cross-view consistency.

### What Was Upgraded
- **True Optical Liquid Glass Material System**: Replaced weak `4px` blur and hardcoded white-only rims with dual-mode Dark & Light Fresnel specular rims, optical hairlines, and `28px–40px` saturated frosted depth.
- **Interactive Pointer-Tracked Specular Lighting**: Light subtly glides across floating glass capsules (Now Playing pill, topbar capsules, control popover) as your cursor moves.
- **Subtle Ambient Album-Art Aura**: Soft, ultra-blurred album artwork gently illuminates behind translucent glass sidebars and floating pills (toggleable on/off).
- **Control-Center Appearance Popover**: Topbar popover with **8 Apple Accents** (Red, Pink, Orange, Blue, Indigo, Purple, Teal, Green), **Glass Clarity** switcher (`Liquid` / `Frosted` / `Clear`), and **Ambient Album Aura** toggle alongside the Light/Dark switcher.
- **Cross-View Consistency Fixes**:
  - Translucent frosted sidebars instead of flat opaque slabs, with Apple Music accent-pill active selection.
  - Strict concentric radii (`26px` player pill + `12px` artwork).
  - Search pill retains its specular rim on focus + readable high-blur search dropdown.
  - Consistent frosted glass cards, secondary buttons, sticky tracklist headers, context menus (with macOS Tahoe accent hover pills), dialogs, tooltips, toasts, and seamless harmony with **Local Vault**.

---

## Quick Install

```bash
chmod +x install.sh
./install.sh
```

Options:
- `./install.sh --link` — symlink instead of copy (live-edit friendly)
- `./install.sh --no-agent` — skip macOS login auto-start LaunchAgent (run manually via `local-vault-companion/run.sh`)
- `./install.sh --no-theme` — install theme files without switching your active theme

> **Tip:** Make sure your Local Vault download folder (default: `~/Music/Spotify Local Files`, configurable inside Local Vault → Settings via native Finder picker) is added in **Spotify → Settings → Your Library → Local Files → Add a source**.
