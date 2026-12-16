"""Configuration management for Spicetify Local Vault Companion."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any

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


def detect_spotify_local_dirs() -> list[str]:
    """Best-effort detection of Spotify's configured Local Files directories on macOS."""
    detected: list[str] = []
    spotify_users_dir = Path.home() / "Library" / "Application Support" / "Spotify" / "Users"
    if spotify_users_dir.exists():
        for prefs_file in spotify_users_dir.glob("*/prefs"):
            try:
                content = prefs_file.read_text(encoding="utf-8", errors="ignore")
                # Spotify stores local-files.sources or local-files paths in prefs
                for match in re.finditer(r'local-files\.[^=]+="([^"]+)"', content):
                    raw = match.group(1)
                    for candidate in raw.split(","):
                        candidate = candidate.strip()
                        if candidate.startswith("/") and os.path.isdir(candidate):
                            if candidate not in detected:
                                detected.append(candidate)
            except OSError:
                continue

    # Also check common macOS Music folders if they exist
    for fallback in [
        DEFAULT_DOWNLOAD_DIR,
        Path.home() / "Downloads",
    ]:
        if fallback.exists() and str(fallback) not in detected and fallback == DEFAULT_DOWNLOAD_DIR:
            detected.insert(0, str(fallback))

    return detected


def default_config() -> dict[str, Any]:
    detected = detect_spotify_local_dirs()
    primary = detected[0] if detected else str(DEFAULT_DOWNLOAD_DIR)
    watched = list(dict.fromkeys([primary, *detected]))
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
    }


def ensure_dirs(cfg: dict[str, Any]) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    ART_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    dl_dir = Path(cfg["download_dir"]).expanduser()
    dl_dir.mkdir(parents=True, exist_ok=True)


def load_config() -> dict[str, Any]:
    defaults = default_config()
    if CONFIG_FILE.exists():
        try:
            saved = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                defaults.update(saved)
        except (OSError, json.JSONDecodeError):
            pass

    # Normalize paths
    defaults["download_dir"] = str(Path(defaults["download_dir"]).expanduser())
    watched_clean: list[str] = []
    for d in defaults.get("watched_dirs", []):
        expanded = str(Path(d).expanduser())
        if expanded not in watched_clean:
            watched_clean.append(expanded)
    if defaults["download_dir"] not in watched_clean:
        watched_clean.insert(0, defaults["download_dir"])
    defaults["watched_dirs"] = watched_clean

    ensure_dirs(defaults)
    return defaults


def save_config(cfg: dict[str, Any]) -> dict[str, Any]:
    current = load_config()
    allowed_keys = {
        "download_dir",
        "watched_dirs",
        "default_format",
        "organize_by_artist_album",
        "embed_artwork",
        "embed_metadata",
        "clean_titles",
    }
    for key in allowed_keys:
        if key in cfg:
            current[key] = cfg[key]

    current["download_dir"] = str(Path(current["download_dir"]).expanduser())
    watched_clean: list[str] = []
    for d in current.get("watched_dirs", []):
        expanded = str(Path(d).expanduser())
        if expanded and expanded not in watched_clean:
            watched_clean.append(expanded)
    if current["download_dir"] not in watched_clean:
        watched_clean.insert(0, current["download_dir"])
    current["watched_dirs"] = watched_clean

    ensure_dirs(current)
    CONFIG_FILE.write_text(json.dumps(current, indent=2), encoding="utf-8")
    return current
