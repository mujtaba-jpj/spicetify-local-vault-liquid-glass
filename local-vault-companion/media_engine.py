"""Media probing, downloading, metadata tagging, artwork, and conversion engine."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from config import ART_CACHE_DIR, SPOTIFY_NATIVE_EXTENSIONS

YT_DLP_BIN = shutil.which("yt-dlp") or "/opt/homebrew/bin/yt-dlp"
FFMPEG_BIN = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
FFPROBE_BIN = shutil.which("ffprobe") or "/opt/homebrew/bin/ffprobe"

JUNK_TITLE_PATTERNS = [
    r"\s*[\(\[]\s*official\s*(music\s*)?(video|audio|visualizer|lyric\s*video|lyrics|hd|4k|mv)\s*[\)\]]",
    r"\s*[\(\[]\s*(lyrics?|audio|hd|4k|hq|mv|full\s*song|explicit|clean)\s*[\)\]]",
    r"\s*[\(\[]\s*prod\.?\s+by\s+[^\)\]]+[\)\]]",
    r"\s*\|\s*official\s*(music\s*)?(video|audio).*$",
]


def sanitize_filename(name: str, max_len: int = 140) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "", name or "").strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    if not cleaned or cleaned in {".", ".."}:
        cleaned = "Untitled"
    return cleaned[:max_len].rstrip(". ")


def clean_track_title(raw_title: str) -> str:
    title = (raw_title or "").strip()
    for pat in JUNK_TITLE_PATTERNS:
        title = re.sub(pat, "", title, flags=re.IGNORECASE)
    title = re.sub(r"\s+", " ", title).strip(" -–—|")
    return title or raw_title.strip() or "Untitled"


def infer_artist_and_title(info: dict[str, Any], clean_titles: bool = True) -> tuple[str, str]:
    """Infer clean artist and track title from yt-dlp metadata."""
    raw_title = (info.get("track") or info.get("title") or "Untitled").strip()
    artist = (
        info.get("artist")
        or info.get("creator")
        or info.get("album_artist")
        or ""
    ).strip()
    uploader = (info.get("uploader") or info.get("channel") or "").strip()
    uploader = re.sub(r"\s*-\s*Topic$", "", uploader, flags=re.IGNORECASE).strip()

    title = clean_track_title(raw_title) if clean_titles else raw_title

    if not artist:
        # Try splitting "Artist - Title"
        split_match = re.match(r"^(.+?)\s+[-–—]\s+(.+)$", title)
        if split_match and len(split_match.group(1)) <= 60:
            artist = split_match.group(1).strip()
            title = split_match.group(2).strip()
        else:
            artist = uploader or "Unknown Artist"

    return artist, title


def format_bytes(num_bytes: int | float | None) -> str:
    if not num_bytes or num_bytes <= 0:
        return ""
    for unit in ("B", "KB", "MB", "GB"):
        if num_bytes < 1024:
            return f"{num_bytes:.1f} {unit}" if unit != "B" else f"{int(num_bytes)} B"
        num_bytes /= 1024.0
    return f"{num_bytes:.1f} TB"


def detect_tool_versions() -> dict[str, str]:
    versions: dict[str, str] = {}
    for name, cmd in [
        ("yt_dlp", [YT_DLP_BIN, "--version"]),
        ("ffmpeg", [FFMPEG_BIN, "-version"]),
        ("ffprobe", [FFPROBE_BIN, "-version"]),
    ]:
        try:
            out = subprocess.check_output(cmd, stderr=subprocess.STDOUT, text=True, timeout=5)
            versions[name] = out.splitlines()[0].strip() if out else "unknown"
        except Exception:
            versions[name] = "missing"
    return versions


def _select_best_audio_stream(formats: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Inspect yt-dlp format list and identify the best audio stream."""
    if not formats:
        return None

    audio_only = [
        f
        for f in formats
        if f.get("acodec") and f.get("acodec") != "none" and (not f.get("vcodec") or f.get("vcodec") == "none")
    ]
    candidates = audio_only if audio_only else [
        f for f in formats if f.get("acodec") and f.get("acodec") != "none"
    ]
    if not candidates:
        return None

    def score(fmt: dict[str, Any]) -> tuple[int, float, float]:
        ext = (fmt.get("ext") or "").lower()
        acodec = (fmt.get("acodec") or "").lower()
        is_lossless = 1 if (ext in {"flac", "wav", "alac", "aiff"} or "flac" in acodec or "pcm" in acodec) else 0
        abr = float(fmt.get("abr") or fmt.get("tbr") or 0)
        asr = float(fmt.get("asr") or 0)
        return (is_lossless, abr, asr)

    return max(candidates, key=score)


def _select_best_spotify_native_stream(formats: list[dict[str, Any]]) -> dict[str, Any] | None:
    native = [
        f
        for f in formats
        if f.get("acodec")
        and f.get("acodec") != "none"
        and (not f.get("vcodec") or f.get("vcodec") == "none")
        and f".{(f.get('ext') or '').lower()}" in SPOTIFY_NATIVE_EXTENSIONS
    ]
    if not native:
        return None
    return max(native, key=lambda f: float(f.get("abr") or f.get("tbr") or 0))


def _describe_stream(stream: dict[str, Any] | None) -> dict[str, Any]:
    if not stream:
        return {
            "ext": "unknown",
            "acodec": "best",
            "abr": None,
            "asr": None,
            "filesize": None,
            "label": "Best available source audio",
            "spotify_native": False,
        }

    ext = (stream.get("ext") or "audio").lower()
    acodec = (stream.get("acodec") or ext).lower()
    if acodec.startswith("mp4a"):
        codec_pretty = "AAC"
    elif "opus" in acodec:
        codec_pretty = "Opus"
    elif "mp3" in acodec:
        codec_pretty = "MP3"
    elif "flac" in acodec:
        codec_pretty = "FLAC"
    elif "vorbis" in acodec:
        codec_pretty = "Vorbis"
    else:
        codec_pretty = acodec.upper()

    abr = stream.get("abr") or stream.get("tbr")
    asr = stream.get("asr")
    size = stream.get("filesize") or stream.get("filesize_approx")

    parts = [f"{ext.upper()} ({codec_pretty})"]
    if abr:
        parts.append(f"{round(float(abr))} kbps")
    if asr:
        parts.append(f"{round(float(asr) / 1000, 1):g} kHz")
    if size:
        parts.append(f"~{format_bytes(size)}")

    return {
        "ext": ext,
        "acodec": codec_pretty,
        "abr": round(float(abr)) if abr else None,
        "asr": int(asr) if asr else None,
        "filesize": int(size) if size else None,
        "label": " · ".join(parts),
        "spotify_native": f".{ext}" in SPOTIFY_NATIVE_EXTENSIONS,
    }


def build_format_options(best_stream: dict[str, Any], best_native: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Build format options showing both the detected best available format and user choices."""
    raw_ext = best_stream.get("ext", "audio").upper()
    raw_label = best_stream.get("label", "Best source stream")
    raw_native = bool(best_stream.get("spotify_native"))

    if best_native:
        native_desc = _describe_stream(best_native)
        spotify_sub = f"Direct {native_desc['label']} (no re-encode)" if (
            best_native.get("abr") and best_stream.get("abr") and float(best_native.get("abr") or 0) >= float(best_stream.get("abr") or 0) * 0.85
        ) else f"Transcodes best source ({raw_ext}) → M4A AAC 256k"
    else:
        spotify_sub = f"Transcodes best source ({raw_ext}) → M4A AAC 256k"

    return [
        {
            "id": "best_spotify",
            "label": "Best for Spotify (Auto M4A/MP3)",
            "ext": "m4a",
            "description": spotify_sub,
            "badges": ["Recommended", "Spotify Native"],
            "spotify_compatible": True,
        },
        {
            "id": "best_raw",
            "label": f"Best Original Source ({raw_ext})",
            "ext": best_stream.get("ext", "original"),
            "description": f"{raw_label} — untouched highest quality stream",
            "badges": ["Best Source", "Spotify Native" if raw_native else "Archive / Raw"],
            "spotify_compatible": raw_native,
        },
        {
            "id": "m4a",
            "label": "M4A (AAC · Highest Quality)",
            "ext": "m4a",
            "description": "Apple & Spotify native AAC with crisp cover art & tags",
            "badges": ["Spotify Native"],
            "spotify_compatible": True,
        },
        {
            "id": "mp3",
            "label": "MP3 (320 kbps)",
            "ext": "mp3",
            "description": "Universal compatibility across all Spotify Local Files devices",
            "badges": ["Spotify Native"],
            "spotify_compatible": True,
        },
        {
            "id": "wav",
            "label": "WAV (Uncompressed PCM)",
            "ext": "wav",
            "description": "Uncompressed lossless audio (large file, limited Spotify tag support)",
            "badges": ["Lossless"],
            "spotify_compatible": False,
        },
        {
            "id": "flac",
            "label": "FLAC (Lossless)",
            "ext": "flac",
            "description": "Lossless compressed archive with full Vorbis tags & cover art",
            "badges": ["Lossless"],
            "spotify_compatible": False,
        },
    ]


def probe_url(url: str, clean_titles: bool = True) -> dict[str, Any]:
    """Probe any yt-dlp supported URL (YouTube, SoundCloud, Bandcamp, etc.)."""
    url = (url or "").strip()
    if not url:
        raise ValueError("URL is required")

    cmd = [
        YT_DLP_BIN,
        "--dump-single-json",
        "--no-warnings",
        "--skip-download",
        "--flat-playlist",
        url,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=45)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "Failed to probe URL").strip()
        raise RuntimeError(err.splitlines()[-1] if err else "Failed to probe URL")

    data = json.loads(proc.stdout)
    is_playlist = data.get("_type") == "playlist" or bool(data.get("entries"))

    if is_playlist:
        entries = [e for e in (data.get("entries") or []) if e]
        # Probe first entry for accurate format detection if available
        first_best = _describe_stream(None)
        first_native = None
        if entries:
            first_url = entries[0].get("webpage_url") or entries[0].get("url")
            if first_url and str(first_url).startswith("http"):
                try:
                    sub_proc = subprocess.run(
                        [YT_DLP_BIN, "--dump-single-json", "--no-warnings", "--skip-download", first_url],
                        capture_output=True,
                        text=True,
                        timeout=25,
                    )
                    if sub_proc.returncode == 0:
                        sub_data = json.loads(sub_proc.stdout)
                        formats = sub_data.get("formats") or []
                        first_best = _describe_stream(_select_best_audio_stream(formats))
                        first_native = _select_best_spotify_native_stream(formats)
                except Exception:
                    pass

        playlist_title = (data.get("title") or "Downloaded Playlist").strip()
        playlist_artist = (data.get("uploader") or data.get("channel") or "").strip()
        parsed_entries = []
        for idx, entry in enumerate(entries, start=1):
            e_artist, e_title = infer_artist_and_title(entry, clean_titles=clean_titles)
            if e_artist == "Unknown Artist" and playlist_artist:
                e_artist = playlist_artist
            e_url = entry.get("webpage_url") or entry.get("url") or ""
            if e_url and not str(e_url).startswith("http") and entry.get("id"):
                if "youtube" in (data.get("extractor_key") or "").lower():
                    e_url = f"https://www.youtube.com/watch?v={entry['id']}"
            thumb = entry.get("thumbnail")
            if not thumb and entry.get("thumbnails"):
                thumb = entry["thumbnails"][-1].get("url")
            parsed_entries.append(
                {
                    "index": idx,
                    "url": e_url,
                    "title": e_title,
                    "artist": e_artist,
                    "album": playlist_title,
                    "duration": entry.get("duration") or 0,
                    "thumbnail": thumb or data.get("thumbnail") or "",
                }
            )

        thumb = data.get("thumbnail")
        if not thumb and data.get("thumbnails"):
            thumb = data["thumbnails"][-1].get("url")
        if not thumb and parsed_entries:
            thumb = parsed_entries[0].get("thumbnail", "")

        return {
            "kind": "playlist",
            "url": url,
            "extractor": data.get("extractor_key") or data.get("extractor") or "Web",
            "title": playlist_title,
            "artist": playlist_artist or "Various Artists",
            "album": playlist_title,
            "thumbnail": thumb or "",
            "track_count": len(parsed_entries),
            "entries": parsed_entries,
            "best_source": first_best,
            "format_options": build_format_options(first_best, first_native),
        }

    # Single track
    formats = data.get("formats") or []
    best_stream = _select_best_audio_stream(formats)
    best_native = _select_best_spotify_native_stream(formats)
    best_desc = _describe_stream(best_stream)

    artist, title = infer_artist_and_title(data, clean_titles=clean_titles)
    album = (data.get("album") or "").strip()
    year = ""
    if data.get("release_year"):
        year = str(data["release_year"])
    elif data.get("upload_date") and len(str(data["upload_date"])) >= 4:
        year = str(data["upload_date"])[:4]

    thumb = data.get("thumbnail") or ""
    if not thumb and data.get("thumbnails"):
        thumb = data["thumbnails"][-1].get("url") or ""

    # Expose top available raw audio streams for transparency
    audio_streams = []
    seen_keys: set[tuple[str, int]] = set()
    for f in sorted(
        [x for x in formats if x.get("acodec") and x.get("acodec") != "none"],
        key=lambda x: float(x.get("abr") or x.get("tbr") or 0),
        reverse=True,
    ):
        d = _describe_stream(f)
        key = (d["ext"], d["abr"] or 0)
        if key not in seen_keys:
            seen_keys.add(key)
            audio_streams.append(
                {
                    "format_id": f.get("format_id"),
                    "ext": d["ext"],
                    "acodec": d["acodec"],
                    "abr": d["abr"],
                    "asr": d["asr"],
                    "filesize": d["filesize"],
                    "label": d["label"],
                    "spotify_native": d["spotify_native"],
                }
            )
        if len(audio_streams) >= 6:
            break

    return {
        "kind": "track",
        "url": data.get("webpage_url") or url,
        "extractor": data.get("extractor_key") or data.get("extractor") or "Web",
        "title": title,
        "raw_title": data.get("title") or title,
        "artist": artist,
        "album": album or "Singles",
        "album_artist": (data.get("album_artist") or artist),
        "year": year,
        "genre": (data.get("genre") or ""),
        "duration": data.get("duration") or 0,
        "thumbnail": thumb,
        "best_source": best_desc,
        "available_streams": audio_streams,
        "format_options": build_format_options(best_desc, best_native),
    }


# ---------------------------------------------------------------------------
# FFprobe / FFmpeg Metadata & Artwork Engine
# ---------------------------------------------------------------------------

def probe_audio_file(file_path: str | Path) -> dict[str, Any]:
    """Read tags, technical audio stats, and embedded cover art info using ffprobe."""
    path = Path(file_path)
    cmd = [
        FFPROBE_BIN,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
    if proc.returncode != 0:
        raise RuntimeError(f"ffprobe failed for {path.name}")

    data = json.loads(proc.stdout or "{}")
    fmt = data.get("format") or {}
    streams = data.get("streams") or []

    # Merge tags from format and audio streams only (never video/cover-art streams!)
    tags_lower: dict[str, str] = {}
    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    for container in [*audio_streams, fmt]:
        for k, v in (container.get("tags") or {}).items():
            if v is not None and str(v).strip():
                tags_lower[k.lower()] = str(v).strip()

    audio_stream = next((s for s in streams if s.get("codec_type") == "audio"), {})
    has_artwork = any(
        s.get("codec_type") == "video"
        and (
            (s.get("disposition") or {}).get("attached_pic") == 1
            or (s.get("codec_name") or "").lower() in {"mjpeg", "png", "webp", "bmp"}
        )
        for s in streams
    )

    stem = path.stem
    fallback_artist = "Unknown Artist"
    fallback_title = stem
    split_match = re.match(r"^(?:\d{1,2}\s*[-.]\s*)?(.+?)\s+[-–—]\s+(.+)$", stem)
    if split_match and not tags_lower.get("title"):
        fallback_artist = split_match.group(1).strip()
        fallback_title = split_match.group(2).strip()

    generic_folders = {
        "spotify local files",
        "music",
        "downloads",
        "media",
        "media.localized",
        "automatically add to music",
        "automatically add to music.localized",
        "unknown album",
    }
    parent_name = path.parent.name
    fallback_album = (
        parent_name
        if parent_name and parent_name.lower() not in generic_folders and not parent_name.endswith(".localized")
        else "Unknown Album"
    )

    title = tags_lower.get("title") or fallback_title
    artist = tags_lower.get("artist") or fallback_artist
    album = tags_lower.get("album") or fallback_album
    album_artist = tags_lower.get("album_artist") or tags_lower.get("albumartist") or artist
    genre = tags_lower.get("genre") or ""
    year_raw = tags_lower.get("date") or tags_lower.get("year") or tags_lower.get("tyer") or ""
    year_match = re.search(r"(\d{4})", year_raw)
    year = year_match.group(1) if year_match else ""

    def parse_num(val: str) -> int:
        m = re.match(r"(\d+)", val or "")
        return int(m.group(1)) if m else 0

    track_number = parse_num(tags_lower.get("track") or tags_lower.get("tracknumber") or "")
    disc_number = parse_num(tags_lower.get("disc") or tags_lower.get("discnumber") or "")

    duration = float(fmt.get("duration") or audio_stream.get("duration") or 0)
    bitrate_bps = int(float(audio_stream.get("bit_rate") or fmt.get("bit_rate") or 0))
    sample_rate = int(float(audio_stream.get("sample_rate") or 0))
    channels = int(audio_stream.get("channels") or 0)
    codec = (audio_stream.get("codec_name") or path.suffix.lstrip(".")).upper()
    ext = path.suffix.lower()

    st = path.stat()
    return {
        "path": str(path),
        "filename": path.name,
        "folder": str(path.parent),
        "ext": ext.lstrip("."),
        "spotify_compatible": ext in SPOTIFY_NATIVE_EXTENSIONS,
        "title": title,
        "artist": artist,
        "album": album,
        "album_artist": album_artist,
        "genre": genre,
        "year": year,
        "track_number": track_number,
        "disc_number": disc_number,
        "comment": tags_lower.get("comment") or tags_lower.get("description") or "",
        "duration": round(duration, 2),
        "bitrate": round(bitrate_bps / 1000) if bitrate_bps else 0,
        "sample_rate": sample_rate,
        "channels": channels,
        "codec": codec,
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
        "added_at": int(st.st_mtime),
        "has_artwork": has_artwork,
    }


def get_artwork_cache_path(track_id: str, mtime_ns: int) -> Path:
    key = hashlib.sha1(f"{track_id}:{mtime_ns}".encode()).hexdigest()[:20]
    return ART_CACHE_DIR / f"{key}.jpg"


def extract_embedded_artwork(file_path: str | Path, track_id: str, mtime_ns: int) -> Path | None:
    """Extract embedded cover art to cache JPEG, or return folder cover image if present."""
    ART_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = get_artwork_cache_path(track_id, mtime_ns)
    if cache_path.exists() and cache_path.stat().st_size > 0:
        return cache_path

    path = Path(file_path)
    tmp_path = cache_path.with_suffix(".tmp.jpg")
    cmd = [
        FFMPEG_BIN,
        "-y",
        "-v",
        "error",
        "-i",
        str(path),
        "-an",
        "-vframes",
        "1",
        "-vf",
        "scale='min(600,iw)':-2",
        "-q:v",
        "3",
        str(tmp_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, timeout=15)
    if proc.returncode == 0 and tmp_path.exists() and tmp_path.stat().st_size > 0:
        os.replace(tmp_path, cache_path)
        return cache_path

    tmp_path.unlink(missing_ok=True)

    # Fallback: check for folder cover.jpg / folder.jpg / album.jpg
    for candidate_name in ("cover.jpg", "cover.png", "folder.jpg", "folder.png", "front.jpg", "artwork.jpg"):
        candidate = path.parent / candidate_name
        if candidate.exists():
            return candidate
    return None


def _prepare_artwork_file(artwork_url: str | None = None, artwork_base64: str | None = None) -> Path | None:
    """Download or decode artwork and normalize to a crisp square-cropped JPEG."""
    raw_tmp = None
    try:
        if artwork_base64:
            payload = artwork_base64.split(",", 1)[-1]
            data = base64.b64decode(payload)
            fd, raw_name = tempfile.mkstemp(suffix=".img")
            os.write(fd, data)
            os.close(fd)
            raw_tmp = Path(raw_name)
        elif artwork_url and artwork_url.startswith(("http://", "https://")):
            req = urllib.request.Request(
                artwork_url,
                headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"},
            )
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = resp.read()
            fd, raw_name = tempfile.mkstemp(suffix=".img")
            os.write(fd, data)
            os.close(fd)
            raw_tmp = Path(raw_name)
        else:
            return None

        out_fd, out_name = tempfile.mkstemp(suffix=".jpg")
        os.close(out_fd)
        out_path = Path(out_name)

        # Center-crop to square (ideal for YouTube 16:9 thumbnails -> crisp album covers!) & cap at 1000px
        crop_filter = "crop='min(iw,ih)':'min(iw,ih)',scale='min(1000,iw)':-2"
        cmd = [
            FFMPEG_BIN,
            "-y",
            "-v",
            "error",
            "-i",
            str(raw_tmp),
            "-vf",
            crop_filter,
            "-q:v",
            "2",
            str(out_path),
        ]
        proc = subprocess.run(cmd, capture_output=True, timeout=20)
        if proc.returncode == 0 and out_path.exists() and out_path.stat().st_size > 0:
            return out_path
        out_path.unlink(missing_ok=True)
        return None
    except Exception:
        return None
    finally:
        if raw_tmp:
            raw_tmp.unlink(missing_ok=True)


def write_track_metadata(
    file_path: str | Path,
    tags: dict[str, Any],
    artwork_url: str | None = None,
    artwork_base64: str | None = None,
) -> dict[str, Any]:
    """Losslessly update metadata tags and/or cover art via ffmpeg stream copy."""
    path = Path(file_path)
    if not path.exists():
        raise FileNotFoundError(f"File not found: {path}")

    ext = path.suffix.lower()
    art_file = _prepare_artwork_file(artwork_url=artwork_url, artwork_base64=artwork_base64)
    tmp_out = path.with_name(f".{path.stem}.lvtmp{ext}")

    try:
        cmd = [FFMPEG_BIN, "-y", "-v", "error", "-i", str(path)]

        can_embed_art = ext in {".mp3", ".m4a", ".mp4", ".flac"}
        if art_file and can_embed_art:
            cmd += ["-i", str(art_file), "-map", "0:a", "-map", "1:v"]
            cmd += ["-c:a", "copy", "-c:v", "mjpeg", "-disposition:v:0", "attached_pic"]
            if ext == ".mp3":
                cmd += ["-id3v2_version", "3", "-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)"]
        else:
            cmd += ["-map", "0", "-c", "copy"]
            if ext == ".mp3":
                cmd += ["-id3v2_version", "3"]

        # Map standard tag fields
        tag_map = {
            "title": "title",
            "artist": "artist",
            "album": "album",
            "album_artist": "album_artist",
            "genre": "genre",
            "year": "date",
            "comment": "comment",
        }
        for key, ff_key in tag_map.items():
            if key in tags and tags[key] is not None:
                cmd += ["-metadata", f"{ff_key}={str(tags[key]).strip()}"]

        if "track_number" in tags and tags["track_number"] not in (None, "", 0, "0"):
            cmd += ["-metadata", f"track={tags['track_number']}"]
        if "disc_number" in tags and tags["disc_number"] not in (None, "", 0, "0"):
            cmd += ["-metadata", f"disc={tags['disc_number']}"]

        if ext in {".m4a", ".mp4"}:
            cmd += ["-movflags", "+faststart"]

        cmd.append(str(tmp_out))
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        if proc.returncode != 0 or not tmp_out.exists():
            raise RuntimeError(f"Metadata update failed: {proc.stderr.strip()}")

        os.replace(tmp_out, path)
        return probe_audio_file(path)
    finally:
        tmp_out.unlink(missing_ok=True)
        if art_file:
            art_file.unlink(missing_ok=True)


def convert_audio_file(
    file_path: str | Path,
    target_format: str,
    keep_original: bool = True,
) -> Path:
    """Convert an existing local audio file to m4a, mp3, wav, or flac preserving tags & artwork."""
    src = Path(file_path)
    if not src.exists():
        raise FileNotFoundError(f"File not found: {src}")

    fmt = target_format.lower().lstrip(".")
    if fmt not in {"m4a", "mp3", "wav", "flac"}:
        raise ValueError(f"Unsupported target format: {target_format}")

    dst = src.with_suffix(f".{fmt}")
    if dst == src:
        return src
    if dst.exists():
        dst = src.with_name(f"{src.stem} ({fmt.upper()}).{fmt}")

    # Probe whether src has attached artwork
    info = probe_audio_file(src)
    has_art = info.get("has_artwork", False)
    embed_art = has_art and fmt in {"m4a", "mp3", "flac"}

    cmd = [FFMPEG_BIN, "-y", "-v", "error", "-i", str(src), "-map", "0:a"]
    if embed_art:
        cmd += ["-map", "0:v:0", "-c:v", "mjpeg", "-disposition:v:0", "attached_pic"]
    else:
        cmd += ["-vn"]

    if fmt == "mp3":
        cmd += ["-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3"]
    elif fmt == "m4a":
        cmd += ["-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"]
    elif fmt == "wav":
        cmd += ["-c:a", "pcm_s16le"]
    elif fmt == "flac":
        cmd += ["-c:a", "flac", "-compression_level", "5"]

    cmd += ["-map_metadata", "0", str(dst)]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    if proc.returncode != 0 or not dst.exists():
        dst.unlink(missing_ok=True)
        raise RuntimeError(f"Conversion failed: {proc.stderr.strip()}")

    if not keep_original:
        src.unlink(missing_ok=True)

    return dst


# ---------------------------------------------------------------------------
# Threaded Download Manager
# ---------------------------------------------------------------------------

@dataclass
class DownloadJob:
    id: str
    url: str
    format_choice: str
    title: str
    artist: str
    album: str
    album_artist: str = ""
    year: str = ""
    genre: str = ""
    track_number: int = 0
    thumbnail: str = ""
    target_dir: str = ""
    organize_by_artist_album: bool = False
    embed_artwork: bool = True
    embed_metadata: bool = True
    status: str = "queued"  # queued, downloading, processing, tagging, completed, error, cancelled
    progress: float = 0.0
    speed: str = ""
    eta: str = ""
    message: str = "Queued"
    output_path: str = ""
    detected_format: str = ""
    error: str = ""
    created_at: float = field(default_factory=time.time)
    completed_at: float | None = None
    _process: subprocess.Popen[str] | None = field(default=None, repr=False)
    _cancelled: bool = field(default=False, repr=False)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "url": self.url,
            "format_choice": self.format_choice,
            "title": self.title,
            "artist": self.artist,
            "album": self.album,
            "album_artist": self.album_artist,
            "year": self.year,
            "genre": self.genre,
            "track_number": self.track_number,
            "thumbnail": self.thumbnail,
            "status": self.status,
            "progress": round(self.progress, 1),
            "speed": self.speed,
            "eta": self.eta,
            "message": self.message,
            "output_path": self.output_path,
            "detected_format": self.detected_format,
            "error": self.error,
            "created_at": self.created_at,
            "completed_at": self.completed_at,
        }


class DownloadManager:
    """Background download queue with live progress and post-download tagging."""

    def __init__(self, on_complete: Callable[[str], None] | None = None, max_workers: int = 2) -> None:
        self._jobs: dict[str, DownloadJob] = {}
        self._order: list[str] = []
        self._lock = threading.Lock()
        self._sem = threading.Semaphore(max_workers)
        self._on_complete = on_complete

    def list_jobs(self) -> list[dict[str, Any]]:
        with self._lock:
            return [self._jobs[jid].to_dict() for jid in reversed(self._order) if jid in self._jobs]

    def enqueue(self, payload: dict[str, Any], cfg: dict[str, Any]) -> DownloadJob:
        job_id = uuid.uuid4().hex[:10]
        target_dir = payload.get("target_dir") or cfg["download_dir"]
        job = DownloadJob(
            id=job_id,
            url=payload["url"].strip(),
            format_choice=payload.get("format_choice") or cfg.get("default_format", "best_spotify"),
            title=(payload.get("title") or "Untitled").strip(),
            artist=(payload.get("artist") or "Unknown Artist").strip(),
            album=(payload.get("album") or "Singles").strip(),
            album_artist=(payload.get("album_artist") or payload.get("artist") or "Unknown Artist").strip(),
            year=str(payload.get("year") or "").strip(),
            genre=str(payload.get("genre") or "").strip(),
            track_number=int(payload.get("track_number") or 0),
            thumbnail=str(payload.get("thumbnail") or "").strip(),
            target_dir=str(Path(target_dir).expanduser()),
            organize_by_artist_album=bool(payload.get("organize_by_artist_album", cfg.get("organize_by_artist_album", False))),
            embed_artwork=bool(payload.get("embed_artwork", cfg.get("embed_artwork", True))),
            embed_metadata=bool(payload.get("embed_metadata", cfg.get("embed_metadata", True))),
        )
        with self._lock:
            self._jobs[job_id] = job
            self._order.append(job_id)

        thread = threading.Thread(target=self._run_job, args=(job,), daemon=True)
        thread.start()
        return job

    def cancel(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return False
            job._cancelled = True
            proc = job._process
            if proc and proc.poll() is None:
                try:
                    proc.terminate()
                except OSError:
                    pass
            if job.status in {"queued", "downloading", "processing", "tagging"}:
                job.status = "cancelled"
                job.message = "Cancelled"
            return True

    def remove(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return False
            if job.status in {"queued", "downloading", "processing", "tagging"}:
                self.cancel(job_id)
            self._jobs.pop(job_id, None)
            if job_id in self._order:
                self._order.remove(job_id)
            return True

    def _resolve_output_dir(self, job: DownloadJob) -> Path:
        base = Path(job.target_dir).expanduser()
        if job.organize_by_artist_album:
            artist_dir = sanitize_filename(job.album_artist or job.artist or "Unknown Artist")
            album_dir = sanitize_filename(job.album or "Singles")
            dest = base / artist_dir / album_dir
        else:
            dest = base
        dest.mkdir(parents=True, exist_ok=True)
        return dest

    def _build_filename_stem(self, job: DownloadJob) -> str:
        if job.organize_by_artist_album and job.track_number > 0:
            return sanitize_filename(f"{job.track_number:02d} - {job.title}")
        if job.artist and job.artist.lower() != "unknown artist":
            return sanitize_filename(f"{job.artist} - {job.title}")
        return sanitize_filename(job.title)

    def _run_job(self, job: DownloadJob) -> None:
        with self._sem:
            if job._cancelled:
                return

            tmp_dir = Path(tempfile.mkdtemp(prefix="lv_dl_"))
            try:
                job.status = "downloading"
                job.message = "Starting yt-dlp…"
                job.progress = 2.0

                out_template = str(tmp_dir / "track.%(ext)s")
                cmd = [
                    YT_DLP_BIN,
                    "--newline",
                    "--no-playlist",
                    "--no-warnings",
                    "--ffmpeg-location",
                    str(Path(FFMPEG_BIN).parent),
                    "--progress-template",
                    "LVPROG:%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
                    "-o",
                    out_template,
                ]

                fmt_choice = job.format_choice
                if fmt_choice == "best_spotify":
                    # Prefer high-quality native m4a/mp3 if available, otherwise transcode best audio to m4a
                    cmd += ["-f", "bestaudio[ext=m4a][abr>=192]/bestaudio[ext=mp3][abr>=256]/bestaudio/best"]
                    cmd += ["-x", "--audio-format", "m4a", "--audio-quality", "0"]
                elif fmt_choice == "best_raw":
                    cmd += ["-f", "bestaudio/best", "-x", "--audio-format", "best", "--audio-quality", "0"]
                elif fmt_choice == "mp3":
                    cmd += ["-f", "bestaudio/best", "-x", "--audio-format", "mp3", "--audio-quality", "320K"]
                elif fmt_choice == "m4a":
                    cmd += ["-f", "bestaudio[ext=m4a]/bestaudio/best", "-x", "--audio-format", "m4a", "--audio-quality", "0"]
                elif fmt_choice == "wav":
                    cmd += ["-f", "bestaudio/best", "-x", "--audio-format", "wav", "--audio-quality", "0"]
                elif fmt_choice == "flac":
                    cmd += ["-f", "bestaudio/best", "-x", "--audio-format", "flac", "--audio-quality", "0"]
                else:
                    cmd += ["-f", "bestaudio/best", "-x", "--audio-format", "m4a", "--audio-quality", "0"]

                cmd.append(job.url)

                proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    bufsize=1,
                )
                job._process = proc

                last_lines: list[str] = []
                assert proc.stdout is not None
                for raw_line in proc.stdout:
                    if job._cancelled:
                        break
                    line = raw_line.strip()
                    if not line:
                        continue
                    last_lines.append(line)
                    if len(last_lines) > 15:
                        last_lines.pop(0)

                    if line.startswith("LVPROG:"):
                        parts = line[7:].split("|")
                        if parts:
                            pct_match = re.search(r"([\d.]+)", parts[0])
                            if pct_match:
                                # Scale download progress 2% -> 82%
                                job.progress = min(82.0, 2.0 + float(pct_match.group(1)) * 0.8)
                        if len(parts) > 1:
                            job.speed = parts[1].strip()
                        if len(parts) > 2:
                            job.eta = parts[2].strip()
                        job.message = f"Downloading… {job.speed}".strip()
                    elif "[ExtractAudio]" in line or "[ffmpeg]" in line or "Converting" in line:
                        job.status = "processing"
                        job.progress = max(job.progress, 86.0)
                        job.message = "Converting & packaging audio…"

                rc = proc.wait()
                if job._cancelled:
                    job.status = "cancelled"
                    job.message = "Cancelled"
                    return
                if rc != 0:
                    err_msg = next((l for l in reversed(last_lines) if "ERROR" in l), last_lines[-1] if last_lines else "yt-dlp failed")
                    raise RuntimeError(err_msg)

                # Locate downloaded audio file
                files = [p for p in tmp_dir.iterdir() if p.is_file() and not p.name.endswith((".part", ".ytdl", ".webp", ".jpg", ".png"))]
                if not files:
                    raise RuntimeError("Download completed but output audio file was not found")
                downloaded_file = max(files, key=lambda p: p.stat().st_size)

                # Move into destination folder with clean filename
                dest_dir = self._resolve_output_dir(job)
                stem = self._build_filename_stem(job)
                ext = downloaded_file.suffix.lower()
                dest_path = dest_dir / f"{stem}{ext}"
                counter = 2
                while dest_path.exists():
                    dest_path = dest_dir / f"{stem} ({counter}){ext}"
                    counter += 1

                shutil.move(str(downloaded_file), str(dest_path))

                # Write crisp tags + square-cropped artwork
                if job.embed_metadata or job.embed_artwork:
                    job.status = "tagging"
                    job.progress = 92.0
                    job.message = "Embedding artwork & tags…"
                    tags = {
                        "title": job.title,
                        "artist": job.artist,
                        "album": job.album,
                        "album_artist": job.album_artist or job.artist,
                        "year": job.year,
                        "genre": job.genre,
                        "track_number": job.track_number,
                        "comment": f"Source: {job.url}",
                    }
                    try:
                        write_track_metadata(
                            dest_path,
                            tags=tags if job.embed_metadata else {},
                            artwork_url=job.thumbnail if job.embed_artwork else None,
                        )
                    except Exception as tag_err:
                        # Non-fatal for formats with limited tagging (e.g., WAV artwork)
                        job.message = f"Saved (partial tag warning: {tag_err})"

                info = probe_audio_file(dest_path)
                job.output_path = str(dest_path)
                job.detected_format = f"{info['ext'].upper()} · {info['bitrate']} kbps" if info["bitrate"] else info["ext"].upper()
                job.progress = 100.0
                job.status = "completed"
                job.completed_at = time.time()
                job.message = f"Saved to {dest_path.parent.name}"

                if self._on_complete:
                    self._on_complete(str(dest_path))

            except Exception as exc:
                if not job._cancelled:
                    job.status = "error"
                    job.error = str(exc)
                    job.message = f"Error: {exc}"
            finally:
                shutil.rmtree(tmp_dir, ignore_errors=True)
