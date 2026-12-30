"""Configuration management for Spicetify Local Vault Companion."""

from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

from platform_utils import normalize_path, path_key

_CONFIG_LOCK = threading.RLock()

CONFIG_DIR = Path.home() / ".config" / "spicetify-local-vault"
CONFIG_FILE = CONFIG_DIR / "config.json"
ART_CACHE_DIR = CONFIG_DIR / "art-cache"
DB_FILE = CONFIG_DIR / "library.db"

DEFAULT_DOWNLOAD_DIR = Path.home() / "Music" / "Spotify Local Files"
DEFAULT_PORT = 48721
DEFAULT_HOST = "127.0.0.1"

AUDIO_EXTENSIONS = {
    ".mp3",
    ".m4a",
    ".mp4",
    ".wav",
    ".flac",
    ".ogg",
    ".opus",
    ".aac",
    ".aiff",
    ".aif",
    ".wma",
}

SPOTIFY_NATIVE_EXTENSIONS = {".mp3", ".m4a", ".mp4"}


_WIN_DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")


def _is_abs_prefs_path(candidate: str) -> bool:
    if not candidate:
        return False
    if candidate.startswith("/") or candidate.startswith("\\\\"):
        return True
    return bool(_WIN_DRIVE_RE.match(candidate))


def parse_spotify_prefs_local_dirs(content: str, *, check_exists: bool = True) -> list[str]:
    """Parse local-files directories from a Spotify prefs file across Windows, macOS, and Linux."""
    detected: list[str] = []
    seen_keys: set[str] = set()
    for match in re.finditer(r'local-files\.[^=]+="([^"]+)"', content or ""):
        raw = match.group(1)
        for candidate in raw.split(","):
            candidate = candidate.strip()
            if not candidate:
                continue
            # Unescape JSON-style doubled backslashes from Windows Spotify prefs (e.g. C:\\Users\\...)
            # without mangling already-unescaped UNC paths like \\server\share.
            if candidate.startswith("\\\\\\\\"):
                candidate = "\\\\" + candidate[4:].replace("\\\\", "\\")
            elif not candidate.startswith("\\\\") and "\\\\" in candidate:
                candidate = candidate.replace("\\\\", "\\")
            if not _is_abs_prefs_path(candidate):
                continue
            if check_exists and not os.path.isdir(candidate):
                continue
            norm = normalize_path(candidate) if (check_exists or os.path.isabs(candidate)) else candidate
            key = path_key(norm) if os.path.isabs(norm) else norm.lower()
            if key not in seen_keys:
                seen_keys.add(key)
                detected.append(norm)
    return detected


def _candidate_spotify_prefs_files() -> list[Path]:
    home = Path.home()
    prefs_files: list[Path] = []
    user_dirs: list[Path] = []

    if sys.platform == "darwin":
        user_dirs.append(home / "Library" / "Application Support" / "Spotify" / "Users")
    elif sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        if appdata:
            user_dirs.append(Path(appdata) / "Spotify" / "Users")
        local_appdata = os.environ.get("LOCALAPPDATA")
        if local_appdata:
            packages_dir = Path(local_appdata) / "Packages"
            if packages_dir.is_dir():
                for pkg in packages_dir.glob("SpotifyAB.SpotifyMusic_*"):
                    user_dirs.append(pkg / "LocalState" / "Spotify" / "Users")
    else:
        xdg_cfg = os.environ.get("XDG_CONFIG_HOME")
        cfg_root = Path(xdg_cfg) if xdg_cfg else (home / ".config")
        user_dirs.extend([
            cfg_root / "spotify" / "Users",
            home / ".var" / "app" / "com.spotify.Client" / "config" / "spotify" / "Users",
            home / "snap" / "spotify" / "common" / ".config" / "spotify" / "Users",
        ])

    for udir in user_dirs:
        if udir.is_dir():
            prefs_files.extend(udir.glob("*/prefs"))
    return prefs_files


def detect_spotify_local_dirs() -> list[str]:
    """Best-effort detection of Spotify's configured Local Files directories on Windows, macOS, and Linux."""
    detected: list[str] = []
    seen_keys: set[str] = set()

    for prefs_file in _candidate_spotify_prefs_files():
        try:
            content = prefs_file.read_text(encoding="utf-8", errors="ignore")
            for found in parse_spotify_prefs_local_dirs(content, check_exists=True):
                key = path_key(found)
                if key not in seen_keys:
                    seen_keys.add(key)
                    detected.append(found)
        except OSError:
            continue

    default_dl = normalize_path(DEFAULT_DOWNLOAD_DIR)
    if Path(default_dl).is_dir() and path_key(default_dl) not in seen_keys:
        seen_keys.add(path_key(default_dl))
        detected.insert(0, default_dl)

    return detected


DEFAULT_ARTIST_ALIASES: dict[str, str] = {
    "lonny breaux": "Frank Ocean",
    "christopher breaux": "Frank Ocean",
    "christopher francis ocean": "Frank Ocean",
    "ye": "Kanye West",
    "kanye": "Kanye West",
    "yeezy": "Kanye West",
    "kanye omari west": "Kanye West",
    "childish gambino": "Childish Gambino",
    "the weeknd": "The Weeknd",
    "abel tesfaye": "The Weeknd",
    "king kunta": "Kendrick Lamar",
    "k. dot": "Kendrick Lamar",
    "k-dot": "Kendrick Lamar",
    "kdot": "Kendrick Lamar",
    "la flame": "Travis Scott",
    "travi$ scott": "Travis Scott",
    "asap rocky": "A$AP Rocky",
    "a$ap rocky": "A$AP Rocky",
    "tyler the creator": "Tyler, The Creator",
    "tyler, the creator": "Tyler, The Creator",
    "playboi carti": "Playboi Carti",
    "sir cartier": "Playboi Carti",
    "king vamp": "Playboi Carti",
    "joey bada$$": "Joey Bada$$",
    "joey badass": "Joey Bada$$",
    "mf doom": "MF DOOM",
    "viktor vaughn": "MF DOOM",
    "king geedorah": "MF DOOM",
    "daniel dumile": "MF DOOM",
    "mac miller": "Mac Miller",
    "larry fisherman": "Mac Miller",
    "delusional thomas": "Mac Miller",
    "young thug": "Young Thug",
    "jeffery": "Young Thug",
    "sex": "Young Thug",
    "weeknd": "The Weeknd",
    "beabadoobee": "beabadoobee",
}


def _sanitize_aliases(raw: dict[str, Any]) -> dict[str, str]:
    """Normalize alias keys and prevent circular loops (e.g. 'ye' -> 'Kanye West' AND 'kanye west' -> 'Ye')."""
    cleaned: dict[str, str] = {}
    for k, v in raw.items():
        ks = str(k or "").strip().lower()
        vs = str(v or "").strip()
        if not ks or not vs or ks == vs.lower():
            continue
        cleaned[ks] = vs
    # Resolve chains & break 2-cycles: if A -> B and B -> A, keep the earlier mapping and drop the reverse
    final: dict[str, str] = {}
    for ks, vs in cleaned.items():
        vl = vs.lower()
        # Drop reverse cycle if vl already maps back to ks
        if vl in final and final[vl].lower() == ks:
            continue
        # Follow 1-hop chain if vl itself maps to a canonical target (not back to ks)
        if vl in cleaned and cleaned[vl].lower() != ks:
            vs = cleaned[vl]
        final[ks] = vs
    return final


def _normalize_watched_dirs(download_dir: str, watched_dirs: list[str] | None) -> tuple[str, list[str]]:
    raw_dl = str(download_dir or "").strip()
    norm_dl = normalize_path(raw_dl) if raw_dl else normalize_path(DEFAULT_DOWNLOAD_DIR)
    watched_clean: list[str] = []
    seen_keys: set[str] = set()
    for d in watched_dirs or []:
        raw_d = str(d or "").strip()
        if not raw_d:
            continue
        expanded = normalize_path(raw_d)
        dk = path_key(expanded)
        if expanded and dk not in seen_keys:
            seen_keys.add(dk)
            watched_clean.append(expanded)
    dl_key = path_key(norm_dl)
    if dl_key not in seen_keys:
        watched_clean.insert(0, norm_dl)
    return norm_dl, watched_clean


VALID_COOKIE_MODES = {"none", "browser", "file"}


def _sanitize_cookie_settings(cfg: dict[str, Any]) -> None:
    mode = str(cfg.get("yt_cookies_mode") or "none").strip().lower()
    if mode not in VALID_COOKIE_MODES:
        mode = "none"
    cfg["yt_cookies_mode"] = mode
    cfg["yt_cookies_browser"] = str(cfg.get("yt_cookies_browser") or "").strip()
    raw_file = str(cfg.get("yt_cookies_file") or "").strip()
    cfg["yt_cookies_file"] = normalize_path(raw_file) if raw_file else ""


def default_config() -> dict[str, Any]:
    detected = detect_spotify_local_dirs()
    primary = detected[0] if detected else normalize_path(DEFAULT_DOWNLOAD_DIR)
    primary, watched = _normalize_watched_dirs(primary, [primary, *detected])
    return {
        "host": DEFAULT_HOST,
        "port": DEFAULT_PORT,
        "download_dir": primary,
        "watched_dirs": watched,
        "default_format": "best_spotify",
        "organize_by_artist_album": False,
        "embed_artwork": True,
        "embed_metadata": True,
        "clean_titles": True,
        # YouTube / yt-dlp authentication cookies (optional)
        "yt_cookies_mode": "none",  # none | browser | file
        "yt_cookies_browser": "",   # firefox | chrome | edge | brave | safari | opera | vivaldi | chromium
        "yt_cookies_file": "",      # path to Netscape cookies.txt
        # AI & Metadata Cleanup settings
        "ai_provider": "auto",  # auto | groq | openrouter | gemini | ollama | none
        "ai_api_key": "",
        "ai_model": "",
        "ollama_url": "http://127.0.0.1:11434",
        "auto_fetch_artwork": True,
        "preserve_version_tags": True,
        "artist_aliases": dict(DEFAULT_ARTIST_ALIASES),
    }


def ensure_dirs(cfg: dict[str, Any]) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    ART_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    dl_dir = Path(cfg["download_dir"]).expanduser()
    dl_dir.mkdir(parents=True, exist_ok=True)


def load_config() -> dict[str, Any]:
    with _CONFIG_LOCK:
        defaults = default_config()
        saved_has_aliases = False
        if CONFIG_FILE.exists():
            try:
                saved = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
                if isinstance(saved, dict):
                    saved_has_aliases = "artist_aliases" in saved and isinstance(saved["artist_aliases"], dict)
                    defaults.update(saved)
            except (OSError, json.JSONDecodeError):
                pass

        # Normalize & deduplicate paths across OS case/slash rules
        defaults["download_dir"], defaults["watched_dirs"] = _normalize_watched_dirs(
            defaults.get("download_dir", ""),
            defaults.get("watched_dirs", []),
        )

        # Normalize artist_aliases keys to lowercase & prevent circular loops
        raw_aliases = defaults.get("artist_aliases")
        base_aliases = {} if saved_has_aliases else dict(DEFAULT_ARTIST_ALIASES)
        if isinstance(raw_aliases, dict):
            base_aliases.update(raw_aliases)
        defaults["artist_aliases"] = _sanitize_aliases(base_aliases)
        _sanitize_cookie_settings(defaults)

        ensure_dirs(defaults)
        return defaults


def save_config(cfg: dict[str, Any]) -> dict[str, Any]:
    with _CONFIG_LOCK:
        current = load_config()
        allowed_keys = {
            "download_dir",
            "watched_dirs",
            "default_format",
            "organize_by_artist_album",
            "embed_artwork",
            "embed_metadata",
            "clean_titles",
            "yt_cookies_mode",
            "yt_cookies_browser",
            "yt_cookies_file",
            "ai_provider",
            "ai_api_key",
            "ai_model",
            "ollama_url",
            "auto_fetch_artwork",
            "preserve_version_tags",
            "artist_aliases",
        }
        for key in allowed_keys:
            if key in cfg:
                if key == "artist_aliases" and isinstance(cfg[key], dict):
                    current[key] = _sanitize_aliases(cfg[key])
                else:
                    current[key] = cfg[key]

        current["download_dir"], current["watched_dirs"] = _normalize_watched_dirs(
            current.get("download_dir", ""),
            current.get("watched_dirs", []),
        )
        _sanitize_cookie_settings(current)

        ensure_dirs(current)
        # Atomic write so concurrent HTTP threads can never read a truncated config.json
        fd, tmp_name = tempfile.mkstemp(dir=str(CONFIG_DIR), prefix=".config.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(current, indent=2))
            os.replace(tmp_name, CONFIG_FILE)
        finally:
            if os.path.exists(tmp_name):
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
        return current
