"""Configuration management for Spicetify Local Vault Companion."""

from __future__ import annotations

import json
import os
import re
import tempfile
import threading
from pathlib import Path
from typing import Any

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

        # Normalize artist_aliases keys to lowercase & prevent circular loops
        raw_aliases = defaults.get("artist_aliases")
        base_aliases = {} if saved_has_aliases else dict(DEFAULT_ARTIST_ALIASES)
        if isinstance(raw_aliases, dict):
            base_aliases.update(raw_aliases)
        defaults["artist_aliases"] = _sanitize_aliases(base_aliases)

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
