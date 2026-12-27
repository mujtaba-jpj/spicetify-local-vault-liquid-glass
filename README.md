<div align="center">

<img src="images/preview.png" alt="Apple Music Liquid Glass Pro — Dark Graphite & Light Frosted Liquid Glass theme for Spotify" width="100%">

# Apple Music Liquid Glass Pro + Local Vault

**macOS Tahoe / iOS 26 Liquid Glass for Spotify — paired with a lightweight local music & link manager.**

<p>
  <img src="https://img.shields.io/badge/platform-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-1C1C1E?style=flat-square" alt="Platform: macOS, Windows, Linux">
  <img src="https://img.shields.io/badge/Spicetify-2.46%2B-FA2D48?style=flat-square" alt="Spicetify 2.46+">
  <img src="https://img.shields.io/badge/schemes-16%20(Dark%20%26%20Light)-FA2D48?style=flat-square" alt="16 Color Schemes">
  <img src="https://img.shields.io/badge/companion-Python%20stdlib%20only-30D158?style=flat-square" alt="Zero-Dependency Python Companion">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-5E5CE6?style=flat-square" alt="MIT License"></a>
</p>

</div>

---

## Demo

<div align="center">
  <img src="images/demo.webp" alt="Local Vault demo: paste a YouTube link, inspect formats, auto AI-tag album and cover art, download, and play natively in Spotify" width="100%">
  <br><sub>Paste a link → inspect formats &amp; auto AI-tag with cover art → download → play natively in Spotify (recorded live on macOS, download sped up)</sub>
</div>

---

## Gallery

<table>
  <tr>
    <td width="50%" align="center">
      <img src="images/dark-artist.png" alt="Apple Music Liquid Glass Pro — Dark Graphite Artist Page with Immersive Hero Gradient" width="100%">
      <br><sub><b>Dark Graphite</b> — Immersive artist hero gradient &amp; floating glass player</sub>
    </td>
    <td width="50%" align="center">
      <img src="images/light-album.png" alt="Apple Music Liquid Glass Pro — Light Frosted Album Page" width="100%">
      <br><sub><b>Light Frosted</b> — Crisp frosted glass capsules &amp; luminous light mode</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="images/local-vault-dark.png" alt="Local Vault Tracks view in Dark Graphite showing Imported badges and audio formats" width="100%">
      <br><sub><b>Local Vault · Dark Graphite</b> — Tracks, Spotify Cloud Import badges &amp; audio quality</sub>
    </td>
    <td width="50%" align="center">
      <img src="images/local-vault-tracks.png" alt="Local Vault Tracks view in Light Frosted showing Imported badges and audio formats" width="100%">
      <br><sub><b>Local Vault · Light Frosted</b> — Seamless theme harmony in both modes</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="images/local-vault-album-dark.png" alt="Local Vault Album Detail view in Dark Graphite" width="100%">
      <br><sub><b>Local Vault · Albums</b> — Unified multi-artist albums &amp; synced cover art</sub>
    </td>
    <td width="50%" align="center">
      <img src="images/local-vault-artist.png" alt="Local Vault Artist page showing artist portrait, unified albums, and tracks" width="100%">
      <br><sub><b>Local Vault · Artists</b> — Artist portraits, discography &amp; lossless tags</sub>
    </td>
  </tr>
</table>

---

## What's Included

### 1. Apple Music Liquid Glass Pro (Theme)
A ground-up Liquid Glass theme for Spotify inspired by macOS Tahoe and Apple Music, engineered for crisp readability in both Dark Graphite and Light Frosted modes.

- **Dark Graphite & Light Frosted:** Switch live anytime from the top-left sun/moon button — your accent preference is saved per mode.
- **Control Center Appearance Popover:** Click the colored glass dot in the top-right capsule to customize:
  - **8 Apple Accents** across **16 schemes** (Red, Pink, Orange, Blue, Indigo, Purple, Teal, Green)
  - **Glass Clarity** presets (`Liquid`, `Frosted`, `Clear`)
  - **Artist Hero Gradient** toggle for immersive artist headers
  - **Player Buttons** toggles (Lyrics, Queue, Connect, Fullscreen, Miniplayer) with automatic capsule rebalancing
- **Floating Liquid Glass Player:** Concentric `26px` capsule with `12px` artwork, pointer-tracked specular rims, and pages scrolling cleanly underneath.
- **Fast & Consistent:** Cleanly unified glass tooltips, menus, search pills, and dialogs with lightweight DOM observers that ignore playback timer ticks.

### 2. Local Vault (Cross-Platform Custom App + Companion + Extension)
A native-feeling local audio library, link downloader, and AI tagger for macOS, Windows, and Linux that plugs straight into Spotify's search bar.

- **Link Downloader & Local File Drop:** Paste or drag-and-drop YouTube, SoundCloud, Bandcamp, or playlist URLs — or drop local audio files and folders (`MP3`, `M4A`, `WAV`, `FLAC`, `AIFF`, `OGG`, `OPUS`). Shows exact source audio quality and converts to Spotify-native `M4A`/`MP3` or lossless `WAV`/`FLAC`.
- **Automatic AI Tagging & Cover Art:** Auto-tags downloads and dropped files using your choice of free cloud AI (Gemini, Groq, OpenRouter), local Ollama, or zero-key music databases (Genius, iTunes, Deezer, MusicBrainz). Embeds lossless tags and full-resolution square covers — including native RIFF ID3v2.3 artwork inside `.wav` files.
- **Native Spotify Playback & Cloud Imports:** Plays tracks in exact album/artist order via Spotify's `LocalFilesAPI`, tracks and uploads songs to Spotify's Imported Library, supports Back/Forward navigation, clickable local artists across Spotify, and fixes MacBook `◀◀` / `▶▶` media-key skipping on local files.
- **Lightweight Storage:** Never duplicates your audio files. Uses a tiny SQLite metadata index (`~100 KB`), auto-pruned 400 px Retina thumbnails, automatic staging/log cleanup, and zero idle polling — with a live **Plugin Storage** readout and **Optimize & Clean** button in Settings.

---

## Install

### Option A — Theme Only (Spicetify Marketplace)
1. Open **Marketplace** in Spotify → **Themes**.
2. Search for **Apple Music Liquid Glass Pro** and click **Install**.
3. Use the top-left sun/moon icon to switch Dark/Light and the top-right colored dot to pick accents and glass clarity.

### Option B — Full Suite: Theme + Local Vault (Windows)
Requires [Spicetify](https://spicetify.app), Python 3, `yt-dlp`, and `ffmpeg` (`winget install Python.Python.3.13 yt-dlp.yt-dlp Gyan.FFmpeg` or `scoop install python yt-dlp ffmpeg`).

```powershell
git clone https://github.com/mujtaba-jpj/spicetify-local-vault-liquid-glass.git
cd spicetify-local-vault-liquid-glass
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

**Windows installer flags:**
- `.\install.ps1 -VaultOnly` (`--vault-only`) — install Local Vault app, extension, and companion only (skip theme)
- `.\install.ps1 -ThemeOnly` (`--theme-only`) — install Apple Music Liquid Glass Pro theme only
- `.\install.ps1 -NoTheme` (`--no-theme`) — install theme files without switching your active Spicetify theme
- `.\install.ps1 -Link` (`--link`) — create directory junctions instead of copying (no admin required)
- `.\install.ps1 -NoAgent` (`--no-agent`) — skip creating the background logon task for the companion server
- `.\install.ps1 -InstallDeps` (`--install-deps`) — auto-install missing Python / `yt-dlp` / `ffmpeg` via `winget`

### Option C — Full Suite: Theme + Local Vault (macOS & Linux)
Requires [Spicetify](https://spicetify.app), Python 3, `yt-dlp`, and `ffmpeg` (`brew install yt-dlp ffmpeg` on macOS, or your distro package manager on Linux).

```bash
git clone https://github.com/mujtaba-jpj/spicetify-local-vault-liquid-glass.git
cd spicetify-local-vault-liquid-glass
chmod +x install.sh
./install.sh
```

**macOS / Linux installer flags:**
- `./install.sh --vault-only` — install Local Vault app, extension, and companion only (skip theme)
- `./install.sh --theme-only` — install Apple Music Liquid Glass Pro theme only
- `./install.sh --no-theme` — install theme files without switching your active Spicetify theme
- `./install.sh --link` — symlink files instead of copying (ideal for live edits)
- `./install.sh --no-agent` — skip installing the background service (macOS LaunchAgent / Linux `systemd --user` unit)

> **Setup tip:** In **Spotify → Settings → Your Library → Local Files**, add your Local Vault folder (default: `~/Music/Spotify Local Files` on macOS/Linux, `%USERPROFILE%\Music\Spotify Local Files` on Windows — changeable in Local Vault → Settings).

### Uninstall / Revert
**Windows (PowerShell):**
```powershell
powershell -ExecutionPolicy Bypass -File .\revert.ps1
```

**macOS / Linux:**
```bash
./revert.sh
```

---

## Credits
- Visual direction inspired by Apple Music & macOS Tahoe Liquid Glass, and [Raitofod/spicetify-apple-music-liquid-glass](https://github.com/Raitofod/spicetify-apple-music-liquid-glass).
- Powered by [Spicetify](https://spicetify.app), [yt-dlp](https://github.com/yt-dlp/yt-dlp), and [FFmpeg](https://ffmpeg.org).
