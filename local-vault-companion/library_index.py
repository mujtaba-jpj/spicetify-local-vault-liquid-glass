"""SQLite-cached local audio library indexer & organizer."""

from __future__ import annotations

import difflib
import hashlib
import os
import re
import shutil
import sqlite3
import stat
import threading
import time
import uuid
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import quote

from config import (
    ART_CACHE_DIR,
    AUDIO_EXTENSIONS,
    CONFIG_DIR,
    CONFIG_FILE,
    DB_FILE,
    DEFAULT_DOWNLOAD_DIR,
    SPOTIFY_NATIVE_EXTENSIONS,
    load_config,
    save_config,
)
from platform_utils import (
    IS_WINDOWS,
    is_hidden_or_system_dir,
    move_to_trash,
    normalize_path,
    path_key,
    reveal_in_file_manager,
    safe_log,
)
from media_engine import (
    STAGING_DIR,
    compact_jpeg_image,
    convert_audio_file,
    delete_staging_batch,
    extract_embedded_artwork,
    extract_full_artwork_temp,
    get_artist_portrait_path,
    get_artwork_cache_path,
    get_custom_artwork_path,
    import_staged_file,
    load_staged_item,
    probe_audio_file,
    sanitize_filename,
    write_track_metadata,
)
from metadata_ai import (
    METADATA_CACHE_FILE,
    detect_artist_merge_suggestions,
    detect_duplicates,
    extract_primary_artist,
    extract_track_artists,
    replace_artist_in_string,
    split_artist_parts,
)


LOOSE_SINGLE_BUCKETS = {"", "unknown album", "singles", "single"}
PER_ARTIST_ALBUM_BUCKETS = {
    "live sessions",
    "demos",
    "greatest hits",
    "b-sides",
    "remixes",
    "unreleased",
    "untitled",
    "self-titled",
    "self titled",
    "mixtape",
    "compilations",
    "bootlegs",
    "ep",
    "lp",
    "album",
    "misc",
    "other",
}


def is_single_album(album_name: str | None) -> bool:
    return (album_name or "").strip().lower() in LOOSE_SINGLE_BUCKETS


def _norm_album_key(name: str | None) -> str:
    return re.sub(r"[^a-z0-9]+", "", (name or "").lower())


def track_id_for_path(path: str) -> str:
    return hashlib.sha1(path_key(path).encode("utf-8")).hexdigest()[:16]


_PRUNABLE_JUNK_FILES = {".ds_store", "thumbs.db", "desktop.ini"}


def _clamp_organize_path(
    base: Path,
    artist_dir: str,
    album_dir: str,
    track_prefix: str,
    title_stem: str,
    ext: str,
    max_path: int = 240,
    *,
    windows_compat: bool | None = None,
) -> tuple[str, str, str]:
    """Clamp artist/album/filename segments for Windows MAX_PATH headroom without splitting albums.

    Artist and album folder caps depend ONLY on `base` (never on individual track title length),
    so every track of the same album always lands in the exact same folder.
    """
    a_dir = artist_dir or "Unknown Artist"
    alb_dir = album_dir or "Singles"
    t_stem = title_stem or "Untitled"

    apply_win = IS_WINDOWS if windows_compat is None else windows_compat
    if not apply_win:
        return a_dir, alb_dir, f"{track_prefix}{t_stem}{ext}"

    base_len = len(str(base))
    # Always reserve deterministic folder caps independent of track title length
    min_file_budget = 64
    dir_budget = max(24, max_path - base_len - 3 - min_file_budget)
    a_cap = max(12, min(64, dir_budget // 2))
    b_cap = max(12, min(64, dir_budget - a_cap))

    if len(a_dir) > a_cap:
        a_dir = sanitize_filename(a_dir, max_len=a_cap, windows_compat=True)
    if len(alb_dir) > b_cap:
        alb_dir = sanitize_filename(alb_dir, max_len=b_cap, windows_compat=True)

    # Now trim ONLY the track title stem to fit the remaining path budget
    max_stem_len = max(8, max_path - base_len - 3 - len(a_dir) - len(alb_dir) - len(track_prefix) - len(ext))
    if len(t_stem) > max_stem_len:
        t_stem = sanitize_filename(t_stem, max_len=max_stem_len, windows_compat=True)

    # Final safety trim on stem only (preserves identical artist/album folders across the album)
    def _total_len(t: str) -> int:
        return base_len + 3 + len(a_dir) + len(alb_dir) + len(track_prefix) + len(t) + len(ext)

    while _total_len(t_stem) > max_path and len(t_stem) > 8:
        t_stem = t_stem[:-1].rstrip(". ")

    return a_dir, alb_dir, f"{track_prefix}{t_stem}{ext}"


class LibraryIndex:
    """Fast incremental local files index backed by SQLite."""

    def __init__(self, db_path: Path = DB_FILE) -> None:
        self._db_path = db_path
        self._lock = threading.RLock()
        self._version = 0
        self._snap_cache_key: tuple[Any, ...] | None = None
        self._snap_cache_val: dict[str, Any] | None = None
        self._init_db()

    def _invalidate_cache(self) -> None:
        self._version += 1
        self._snap_cache_key = None
        self._snap_cache_val = None

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        """Open a SQLite connection and ALWAYS close it on exit (prevents FD leaks)."""
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self._db_path), timeout=15)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA busy_timeout=15000")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute("PRAGMA temp_store=MEMORY")
            conn.execute("PRAGMA cache_size=-2000")
            yield conn
            conn.commit()
        except Exception:
            try:
                conn.rollback()
            except Exception:
                pass
            raise
        finally:
            conn.close()

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS tracks (
                    id TEXT PRIMARY KEY,
                    path TEXT UNIQUE NOT NULL,
                    filename TEXT NOT NULL,
                    folder TEXT NOT NULL,
                    ext TEXT NOT NULL,
                    spotify_compatible INTEGER NOT NULL,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    album TEXT NOT NULL,
                    album_artist TEXT NOT NULL,
                    genre TEXT NOT NULL DEFAULT '',
                    year TEXT NOT NULL DEFAULT '',
                    track_number INTEGER NOT NULL DEFAULT 0,
                    disc_number INTEGER NOT NULL DEFAULT 0,
                    comment TEXT NOT NULL DEFAULT '',
                    duration REAL NOT NULL DEFAULT 0,
                    bitrate INTEGER NOT NULL DEFAULT 0,
                    sample_rate INTEGER NOT NULL DEFAULT 0,
                    channels INTEGER NOT NULL DEFAULT 0,
                    codec TEXT NOT NULL DEFAULT '',
                    size INTEGER NOT NULL DEFAULT 0,
                    mtime_ns INTEGER NOT NULL DEFAULT 0,
                    added_at INTEGER NOT NULL DEFAULT 0,
                    has_artwork INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            conn.execute("CREATE INDEX IF NOT EXISTS idx_tracks_added_at ON tracks(added_at DESC)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_tracks_folder ON tracks(folder)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album)")
            conn.commit()

    def _upsert_track(self, conn: sqlite3.Connection, info: dict[str, Any]) -> str:
        norm_path = normalize_path(info["path"])
        norm_folder = normalize_path(info.get("folder") or str(Path(norm_path).parent))
        tid = track_id_for_path(norm_path)
        # Ensure Windows case-variant rows with the same canonical ID don't collide on UNIQUE(path)
        existing_id = conn.execute("SELECT path FROM tracks WHERE id = ?", (tid,)).fetchone()
        if existing_id and existing_id["path"] != norm_path:
            conn.execute("DELETE FROM tracks WHERE id = ?", (tid,))
        conn.execute(
            """
            INSERT INTO tracks (
                id, path, filename, folder, ext, spotify_compatible,
                title, artist, album, album_artist, genre, year,
                track_number, disc_number, comment, duration, bitrate,
                sample_rate, channels, codec, size, mtime_ns, added_at, has_artwork
            ) VALUES (
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?,
                ?, ?, ?, ?, ?, ?, ?
            )
            ON CONFLICT(path) DO UPDATE SET
                id=excluded.id,
                filename=excluded.filename,
                folder=excluded.folder,
                ext=excluded.ext,
                spotify_compatible=excluded.spotify_compatible,
                title=excluded.title,
                artist=excluded.artist,
                album=excluded.album,
                album_artist=excluded.album_artist,
                genre=excluded.genre,
                year=excluded.year,
                track_number=excluded.track_number,
                disc_number=excluded.disc_number,
                comment=excluded.comment,
                duration=excluded.duration,
                bitrate=excluded.bitrate,
                sample_rate=excluded.sample_rate,
                channels=excluded.channels,
                codec=excluded.codec,
                size=excluded.size,
                mtime_ns=excluded.mtime_ns,
                added_at=excluded.added_at,
                has_artwork=excluded.has_artwork
            """,
            (
                tid,
                norm_path,
                info["filename"],
                norm_folder,
                info["ext"],
                1 if info["spotify_compatible"] else 0,
                info["title"],
                info["artist"],
                info["album"],
                info["album_artist"],
                info["genre"],
                info["year"],
                info["track_number"],
                info["disc_number"],
                info["comment"],
                info["duration"],
                info["bitrate"],
                info["sample_rate"],
                info["channels"],
                info["codec"],
                info["size"],
                info["mtime_ns"],
                info["added_at"],
                1 if info["has_artwork"] else 0,
            ),
        )
        return tid

    def index_single_file(self, file_path: str | Path) -> dict[str, Any] | None:
        path = Path(normalize_path(file_path))
        if not path.exists() or path.suffix.lower() not in AUDIO_EXTENSIONS:
            return None
        info = probe_audio_file(path)
        with self._lock, self._connect() as conn:
            tid = self._upsert_track(conn, info)
            conn.commit()
            self._invalidate_cache()
        info["id"] = tid
        return info

    def compute_watched_fingerprint(self, watched_dirs: list[str]) -> tuple[tuple[str, int, int], ...]:
        """Lightweight (path_key, mtime_ns, size) audio file snapshot for background folder watching."""
        seen: dict[str, tuple[int, int]] = {}
        for raw_dir in watched_dirs or []:
            root = Path(normalize_path(raw_dir))
            if not root.exists() or not root.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames[:] = [
                    d for d in dirnames if not is_hidden_or_system_dir(os.path.join(dirpath, d))
                ]
                for fname in filenames:
                    if fname.startswith("."):
                        continue
                    ext = os.path.splitext(fname)[1].lower()
                    if ext not in AUDIO_EXTENSIONS:
                        continue
                    full = normalize_path(os.path.join(dirpath, fname))
                    fkey = path_key(full)
                    if fkey in seen:
                        continue
                    try:
                        st = os.stat(full)
                        seen[fkey] = (st.st_mtime_ns, st.st_size)
                    except OSError:
                        continue
        return tuple(sorted((k, v[0], v[1]) for k, v in seen.items()))

    def scan_directories(self, watched_dirs: list[str], force: bool = False) -> dict[str, int]:
        """Incrementally scan all watched directories for audio files."""
        # Map canonical path_key -> (normalized_path, mtime_ns, size) so Windows case/slash variants never duplicate rows
        discovered: dict[str, tuple[str, int, int]] = {}
        for raw_dir in watched_dirs:
            root = Path(normalize_path(raw_dir))
            if not root.exists() or not root.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(root):
                # Skip dotfiles, macOS metadata, Windows $RECYCLE.BIN / System Volume Information / HIDDEN+SYSTEM dirs
                dirnames[:] = [
                    d for d in dirnames if not is_hidden_or_system_dir(os.path.join(dirpath, d))
                ]
                for fname in filenames:
                    if fname.startswith("."):
                        continue
                    ext = os.path.splitext(fname)[1].lower()
                    if ext not in AUDIO_EXTENSIONS:
                        continue
                    full = normalize_path(os.path.join(dirpath, fname))
                    fkey = path_key(full)
                    if fkey in discovered:
                        continue
                    try:
                        st = os.stat(full)
                        discovered[fkey] = (full, st.st_mtime_ns, st.st_size)
                    except OSError:
                        continue

        added = 0
        updated = 0
        removed = 0

        with self._lock, self._connect() as conn:
            existing_by_key: dict[str, tuple[str, int, int]] = {}
            duplicate_db_paths: list[str] = []
            for row in conn.execute("SELECT path, mtime_ns, size FROM tracks"):
                ek = path_key(row["path"])
                if ek in existing_by_key:
                    duplicate_db_paths.append(row["path"])
                else:
                    existing_by_key[ek] = (row["path"], row["mtime_ns"], row["size"])

            if duplicate_db_paths:
                conn.executemany("DELETE FROM tracks WHERE path = ?", [(p,) for p in duplicate_db_paths])
                removed += len(duplicate_db_paths)

            # Remove stale entries no longer on disk or outside watched dirs
            stale_paths = [db_path for ek, (db_path, _mt, _sz) in existing_by_key.items() if ek not in discovered]
            if stale_paths:
                conn.executemany("DELETE FROM tracks WHERE path = ?", [(p,) for p in stale_paths])
                removed += len(stale_paths)

            # Probe new or modified files concurrently (~5x faster on full rescans)
            to_probe: list[tuple[str, str]] = []
            for fkey, (norm_path, mtime_ns, fsize) in discovered.items():
                ex = existing_by_key.get(fkey)
                if force or ex is None or (ex[1], ex[2]) != (mtime_ns, fsize) or ex[0] != norm_path:
                    to_probe.append((fkey, norm_path))

            if to_probe:
                def _safe_probe(item: tuple[str, str]) -> tuple[str, str, dict[str, Any] | None]:
                    fk, p = item
                    try:
                        return fk, p, probe_audio_file(p)
                    except Exception:
                        return fk, p, None

                with ThreadPoolExecutor(max_workers=6) as pool:
                    probed = list(pool.map(_safe_probe, to_probe))

                for fkey, _path_str, info in probed:
                    if not info:
                        continue
                    ex = existing_by_key.get(fkey)
                    if ex is not None and ex[0] != info["path"]:
                        conn.execute("DELETE FROM tracks WHERE path = ?", (ex[0],))
                    self._upsert_track(conn, info)
                    if fkey in existing_by_key:
                        updated += 1
                    else:
                        added += 1

            conn.commit()
            if added or updated or removed:
                self._invalidate_cache()

        return {
            "total": len(discovered),
            "added": added,
            "updated": updated,
            "removed": removed,
        }

    def warm_artwork_cache(
        self,
        max_items: int = 24,
        watched_dirs: list[str] | None = None,
        aliases: dict[str, str] | None = None,
    ) -> int:
        """Background pre-warm ONLY distinct canonical album covers & top singles missing from art-cache."""
        try:
            cfg = load_config() if (watched_dirs is None or aliases is None) else None
            w_dirs = watched_dirs if watched_dirs is not None else (cfg.get("watched_dirs") or [])
            al_map = aliases if aliases is not None else (cfg.get("artist_aliases") or {})
            snap = self.get_library_snapshot(w_dirs, aliases=al_map)

            # Collect unique canonical track IDs actually referenced by UI artwork_url (deduplicates album siblings!)
            referenced_ids: list[str] = []
            seen_ids: set[str] = set()
            for alb in snap.get("albums") or []:
                url = alb.get("artwork_url") or ""
                if url.startswith("/api/artwork/"):
                    ref_id = url[len("/api/artwork/"):].split("?", 1)[0]
                    if ref_id and ref_id not in seen_ids:
                        seen_ids.add(ref_id)
                        referenced_ids.append(ref_id)
            for t in snap.get("tracks") or []:
                if len(referenced_ids) >= max_items + len(snap.get("albums") or []):
                    break
                url = t.get("artwork_url") or ""
                if url.startswith("/api/artwork/"):
                    ref_id = url[len("/api/artwork/"):].split("?", 1)[0]
                    if ref_id and ref_id not in seen_ids:
                        seen_ids.add(ref_id)
                        referenced_ids.append(ref_id)

            if not referenced_ids:
                return 0

            tracks_by_id = {t["id"]: t for t in (snap.get("tracks") or [])}
            targets: list[dict[str, Any]] = []
            for tid in referenced_ids:
                tr = tracks_by_id.get(tid)
                if not tr:
                    continue
                cache_p = get_artwork_cache_path(tr["id"], tr["mtime_ns"])
                custom_p = get_custom_artwork_path(tr["path"])
                if (cache_p.exists() and cache_p.stat().st_size > 0) or (custom_p.exists() and custom_p.stat().st_size > 0):
                    continue
                targets.append(tr)

            if not targets:
                return 0

            def _extract(t: dict[str, Any]) -> int:
                try:
                    return 1 if extract_embedded_artwork(t["path"], t["id"], t["mtime_ns"]) else 0
                except Exception:
                    return 0

            with ThreadPoolExecutor(max_workers=2) as pool:
                return sum(pool.map(_extract, targets))
        except Exception:
            return 0

    def prune_art_cache(
        self,
        watched_dirs: list[str] | None = None,
        aliases: dict[str, str] | None = None,
        compact_oversized: bool = True,
    ) -> dict[str, int]:
        """Remove stale/orphaned/duplicate thumbnails in art-cache/ and optionally shrink legacy oversized JPEGs."""
        if not ART_CACHE_DIR.exists():
            return {"removed_files": 0, "compacted_files": 0, "reclaimed_bytes": 0, "kept_files": 0}

        cfg = load_config() if (watched_dirs is None or aliases is None) else None
        w_dirs = watched_dirs if watched_dirs is not None else (cfg.get("watched_dirs") or [])
        al_map = aliases if aliases is not None else (cfg.get("artist_aliases") or {})
        snap = self.get_library_snapshot(w_dirs, aliases=al_map)

        keep_names: set[str] = set()
        tracks_by_id = {t["id"]: t for t in (snap.get("tracks") or [])}

        # 1. Keep ONLY track cache files actually referenced by the unified UI snapshot (1 per album + singles)
        for t in snap.get("tracks") or []:
            custom_p = get_custom_artwork_path(t["path"])
            if custom_p.exists():
                keep_names.add(custom_p.name)
            url = t.get("artwork_url") or ""
            if url.startswith("/api/artwork/"):
                ref_id = url[len("/api/artwork/"):].split("?", 1)[0]
                ref_tr = tracks_by_id.get(ref_id)
                if ref_tr:
                    keep_names.add(get_artwork_cache_path(ref_tr["id"], ref_tr["mtime_ns"]).name)

        # 2. Keep active artist portrait files
        for art in snap.get("artists") or []:
            name = (art.get("name") or "").strip()
            if name and name != "Unknown Artist":
                keep_names.add(get_artist_portrait_path(name).name)

        removed_files = 0
        compacted_files = 0
        reclaimed_bytes = 0
        kept_files = 0

        for child in list(ART_CACHE_DIR.iterdir()):
            if not child.is_file():
                continue
            fname = child.name
            if fname not in keep_names or ".tmp." in fname or fname.endswith(".tmp.jpg"):
                try:
                    sz = child.stat().st_size
                    child.unlink(missing_ok=True)
                    removed_files += 1
                    reclaimed_bytes += sz
                except OSError:
                    pass
                continue

            kept_files += 1
            if compact_oversized and not fname.startswith("custom-") and fname.endswith(".jpg"):
                try:
                    sz = child.stat().st_size
                    threshold = 65_000 if fname.startswith("artist-") else 55_000
                    if sz > threshold:
                        saved = compact_jpeg_image(child)
                        if saved > 0:
                            compacted_files += 1
                            reclaimed_bytes += saved
                except OSError:
                    pass

        if compacted_files > 0:
            self._invalidate_cache()

        return {
            "removed_files": removed_files,
            "compacted_files": compacted_files,
            "reclaimed_bytes": reclaimed_bytes,
            "kept_files": kept_files,
        }

    def optimize_db(self, force_vacuum: bool = False) -> dict[str, Any]:
        """Checkpoint WAL, run SQLite query optimizer, and VACUUM when freelist fragmentation is high."""
        def _db_total_bytes() -> int:
            total = 0
            for suffix in ("", "-wal", "-shm"):
                p = Path(f"{self._db_path}{suffix}")
                try:
                    if p.exists():
                        total += p.stat().st_size
                except OSError:
                    pass
            return total

        before_bytes = _db_total_bytes()
        vacuumed = False
        with self._lock:
            self._db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self._db_path), timeout=15, isolation_level=None)
            try:
                conn.execute("PRAGMA busy_timeout=15000")
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                conn.execute("PRAGMA optimize")
                page_count = int((conn.execute("PRAGMA page_count").fetchone() or [0])[0])
                freelist_before = int((conn.execute("PRAGMA freelist_count").fetchone() or [0])[0])
                should_vacuum = force_vacuum or (
                    freelist_before >= 8 or (page_count > 0 and (freelist_before / page_count) >= 0.15)
                )
                if should_vacuum:
                    conn.execute("VACUUM")
                    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                    vacuumed = True
                page_count_after = int((conn.execute("PRAGMA page_count").fetchone() or [0])[0])
                freelist_after = int((conn.execute("PRAGMA freelist_count").fetchone() or [0])[0])
                page_size = int((conn.execute("PRAGMA page_size").fetchone() or [4096])[0])
            finally:
                conn.close()

        after_bytes = _db_total_bytes()
        return {
            "before_bytes": before_bytes,
            "after_bytes": after_bytes,
            "reclaimed_bytes": max(0, before_bytes - after_bytes),
            "vacuumed": vacuumed,
            "page_count": page_count_after,
            "freelist_count": freelist_after,
            "page_size": page_size,
        }

    def get_storage_stats(
        self,
        watched_dirs: list[str] | None = None,
        aliases: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        """Return exact disk footprint breakdown for Local Vault's database, caches, staging, and logs."""
        def _dir_stats(root: Path) -> tuple[int, int]:
            if not root.exists():
                return 0, 0
            total = 0
            count = 0
            for dirpath, _dirnames, filenames in os.walk(root):
                for fname in filenames:
                    try:
                        total += os.stat(os.path.join(dirpath, fname)).st_size
                        count += 1
                    except OSError:
                        continue
            return total, count

        db_bytes = 0
        for suffix in ("", "-wal", "-shm"):
            p = Path(f"{self._db_path}{suffix}")
            try:
                if p.exists():
                    db_bytes += p.stat().st_size
            except OSError:
                pass

        with self._lock, self._connect() as conn:
            row_count = int((conn.execute("SELECT COUNT(*) FROM tracks").fetchone() or [0])[0])
            audio_bytes = int((conn.execute("SELECT COALESCE(SUM(size), 0) FROM tracks").fetchone() or [0])[0])
            page_count = int((conn.execute("PRAGMA page_count").fetchone() or [0])[0])
            freelist_count = int((conn.execute("PRAGMA freelist_count").fetchone() or [0])[0])

        art_bytes, art_files = _dir_stats(ART_CACHE_DIR)
        staging_bytes, staging_files = _dir_stats(STAGING_DIR)
        logs_bytes, logs_files = _dir_stats(CONFIG_DIR / "logs")
        backup_bytes, _ = _dir_stats(CONFIG_DIR / "backup")
        meta_bytes = METADATA_CACHE_FILE.stat().st_size if METADATA_CACHE_FILE.exists() else 0
        config_bytes = CONFIG_FILE.stat().st_size if CONFIG_FILE.exists() else 0

        total_companion = db_bytes + art_bytes + staging_bytes + logs_bytes + meta_bytes + config_bytes + backup_bytes
        return {
            "total_companion_bytes": total_companion,
            "audio_library_bytes": audio_bytes,
            "track_count": row_count,
            "database": {
                "bytes": db_bytes,
                "page_count": page_count,
                "freelist_count": freelist_count,
                "path": str(self._db_path),
            },
            "art_cache": {"bytes": art_bytes, "files": art_files},
            "metadata_cache": {"bytes": meta_bytes},
            "staging": {"bytes": staging_bytes, "files": staging_files},
            "logs": {"bytes": logs_bytes, "files": logs_files},
            "config_bytes": config_bytes + backup_bytes,
        }

    def get_track(self, track_id: str) -> dict[str, Any] | None:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
            return self._row_to_dict(row) if row else None

    def _row_to_dict(self, row: sqlite3.Row) -> dict[str, Any]:
        d = dict(row)
        d["spotify_compatible"] = bool(d["spotify_compatible"])
        d["has_artwork"] = bool(d["has_artwork"])
        d["artwork_url"] = f"/api/artwork/{d['id']}?v={d['mtime_ns']}" if d["has_artwork"] else None
        return d

    def get_library_snapshot(self, watched_dirs: list[str], aliases: dict[str, str] | None = None) -> dict[str, Any]:
        """Return tracks + rich aggregated Albums, Artists, Folders, Duplicates, and stats (cached in memory)."""
        if aliases is None:
            aliases = load_config().get("artist_aliases") or {}

        norm_watched = [normalize_path(d) for d in watched_dirs]
        cache_key = (
            self._version,
            tuple(path_key(d) for d in norm_watched),
            tuple(sorted(aliases.items())),
        )
        with self._lock:
            if self._snap_cache_key == cache_key and self._snap_cache_val is not None:
                return self._snap_cache_val
            with self._connect() as conn:
                rows = conn.execute(
                    "SELECT * FROM tracks ORDER BY added_at DESC, album COLLATE NOCASE ASC, disc_number ASC, track_number ASC, title COLLATE NOCASE ASC"
                ).fetchall()

        tracks = [self._row_to_dict(r) for r in rows]
        for t in tracks:
            t["primary_artist"] = extract_primary_artist(
                t.get("artist", ""), t.get("album_artist", ""), aliases
            )
            t["artists"] = extract_track_artists(t.get("artist", ""), aliases)
            if not t["artists"] and t["primary_artist"] and t["primary_artist"] != "Unknown Artist":
                t["artists"] = [t["primary_artist"]]

        # Build Albums:
        # - Loose tracks ("Singles", "Single", "Unknown Album", "") are tracked in `single_track_ids`
        #   so they NEVER clutter the Albums tab or Artist pages as fake "Singles" album cards!
        # - Generic album buckets ("Live Sessions", "Demos", "Greatest Hits", "Untitled", ...) stay
        #   separated per artist so unrelated artists never collide.
        # - Named albums (e.g. "Good Ass Job", "Turbo Grafx 16", "Yandhi") unify tracks with the same
        #   normalized album name across guest/producer/reference tracks (e.g. 50 Cent, Diddy,
        #   Hudson Mohawke, S1, Twista on Kanye's "Good Ass Job · 2009"). They only split if tracks
        #   have conflicting non-empty release years AND share neither artist nor folder.
        loose_single_buckets = LOOSE_SINGLE_BUCKETS
        per_artist_album_buckets = PER_ARTIST_ALBUM_BUCKETS
        generic_album_buckets = loose_single_buckets | per_artist_album_buckets

        def _norm_album(name: str) -> str:
            return _norm_album_key(name)

        def _norm_year(y: Any) -> str:
            m = re.search(r"\b(19\d{2}|20\d{2})\b", str(y or ""))
            return m.group(1) if m else ""

        def _album_folder_key(folder: str) -> str:
            p = Path(folder or "")
            if re.match(r"^(?:disc|cd|disk)\s*\d+$", p.name.strip().lower()) and p.parent:
                return str(p.parent).lower()
            return str(p).lower()

        single_track_ids: list[str] = []
        album_buckets: list[list[dict[str, Any]]] = []
        per_artist_groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        named_by_norm: dict[str, list[dict[str, Any]]] = defaultdict(list)

        for t in tracks:
            alb_raw = (t["album"] or "").strip()
            alb_low = alb_raw.lower()
            if alb_low in loose_single_buckets:
                single_track_ids.append(t["id"])
            elif alb_low in per_artist_album_buckets:
                per_artist_groups[(alb_low, (t["primary_artist"] or "Unknown Artist").strip().lower())].append(t)
            else:
                named_by_norm[_norm_album(alb_raw) or alb_low].append(t)

        for items in per_artist_groups.values():
            album_buckets.append(items)

        # Within each normalized named album:
        # 1) If all tracks share at most one non-empty release year (e.g. all 2009 or untagged),
        #    unify into ONE album so guest/producer/reference tracks never splinter it.
        # 2) If multiple distinct years exist (e.g. unrelated 1997 vs 2021 albums with the same name),
        #    cluster by (same folder OR shared artist OR same non-empty year), attaching undated tracks
        #    without bridging unrelated years.
        for _nk, items in named_by_norm.items():
            if len(items) == 1:
                album_buckets.append(items)
                continue

            item_years = [_norm_year(it.get("year", "")) for it in items]
            distinct_years = {y for y in item_years if y}
            if len(distinct_years) <= 1:
                album_buckets.append(items)
                continue

            item_folders = [_album_folder_key(it.get("folder", "")) for it in items]
            track_art_sets: list[set[str]] = []
            for it in items:
                s = {a.lower() for a in (it.get("artists") or []) if a and a != "Unknown Artist"}
                p = (it.get("primary_artist") or "").strip().lower()
                if p and p != "unknown artist":
                    s.add(p)
                track_art_sets.append(s)

            dated_indices = [idx for idx in range(len(items)) if item_years[idx]]
            undated_indices = [idx for idx in range(len(items)) if not item_years[idx]]

            comps: list[dict[str, Any]] = []
            visited_dated: set[int] = set()
            for i in dated_indices:
                if i in visited_dated:
                    continue
                comp_idx = [i]
                comp_arts = set(track_art_sets[i])
                comp_folders = {item_folders[i]} if item_folders[i] else set()
                comp_years = {item_years[i]}
                visited_dated.add(i)
                changed = True
                while changed:
                    changed = False
                    for j in dated_indices:
                        if j in visited_dated:
                            continue
                        same_year = item_years[j] in comp_years
                        same_folder = bool(item_folders[j] and item_folders[j] in comp_folders)
                        shared_artist = bool(comp_arts and track_art_sets[j] and (comp_arts & track_art_sets[j]))
                        if same_year or same_folder or shared_artist:
                            visited_dated.add(j)
                            comp_idx.append(j)
                            comp_arts |= track_art_sets[j]
                            if item_folders[j]:
                                comp_folders.add(item_folders[j])
                            comp_years.add(item_years[j])
                            changed = True
                comps.append(
                    {
                        "indices": comp_idx,
                        "arts": comp_arts,
                        "folders": comp_folders,
                        "years": comp_years,
                    }
                )

            # Attach undated tracks via folder or shared artist (or largest bucket) without bridging unrelated years
            for u in undated_indices:
                uf = item_folders[u]
                ua = track_art_sets[u]
                best_comp = None
                best_score = -1
                for c in comps:
                    score = 0
                    if uf and uf in c["folders"]:
                        score += 10
                    if ua and (ua & c["arts"]):
                        score += 5
                    if score > best_score:
                        best_score = score
                        best_comp = c
                if best_comp is None and comps:
                    best_comp = max(comps, key=lambda c: len(c["indices"]))
                if best_comp is not None:
                    best_comp["indices"].append(u)
                    best_comp["arts"] |= ua
                    if uf:
                        best_comp["folders"].add(uf)
                else:
                    comps.append(
                        {
                            "indices": [u],
                            "arts": set(ua),
                            "folders": {uf} if uf else set(),
                            "years": set(),
                        }
                    )

            for c in comps:
                album_buckets.append([items[k] for k in c["indices"]])

        albums = []
        track_to_album_id: dict[str, str] = {}
        for items in album_buckets:
            items_sorted = sorted(
                items,
                key=lambda x: (x["disc_number"] or 1, x["track_number"] or 9999, x["title"].lower()),
            )
            first = items_sorted[0]
            alb_name_counts: dict[str, int] = defaultdict(int)
            for x in items_sorted:
                alb_name_counts[x["album"] or "Unknown Album"] += 1
            canon_album_name = sorted(alb_name_counts.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]

            art_weights: dict[str, int] = defaultdict(int)
            art_display: dict[str, str] = {}
            for x in items_sorted:
                explicit_aa = (x.get("album_artist") or "").strip()
                raw_art = (x.get("artist") or "").strip()
                if explicit_aa and explicit_aa.lower() != raw_art.lower() and "," not in explicit_aa:
                    prim = x["primary_artist"] or "Unknown Artist"
                    if prim != "Unknown Artist":
                        art_weights[prim.lower()] += 3
                        art_display.setdefault(prim.lower(), prim)
                seen_in_track: set[str] = set()
                for a in (x.get("artists") or []):
                    if a and a != "Unknown Artist" and a.lower() not in seen_in_track:
                        seen_in_track.add(a.lower())
                        art_weights[a.lower()] += 2
                        art_display.setdefault(a.lower(), a)
                p = x.get("primary_artist") or ""
                if p and p != "Unknown Artist":
                    art_weights[p.lower()] += 1
                    art_display.setdefault(p.lower(), p)

            if art_weights:
                best_ak = sorted(art_weights.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
                canon_art = art_display[best_ak]
            else:
                canon_art = first["primary_artist"] or "Unknown Artist"

            # Unified album cover: every track in a non-single album shares the album's single cover art.
            # Prefer the most recently modified cover so explicit cover edits appear immediately across all tracks.
            art_candidates = [x for x in items_sorted if x["artwork_url"]]
            artwork = (
                max(art_candidates, key=lambda x: x.get("mtime_ns") or 0)["artwork_url"]
                if art_candidates
                else None
            )
            if artwork:
                for x in items_sorted:
                    x["artwork_url"] = artwork
                    x["has_artwork"] = True
            years = [x["year"] for x in items_sorted if x["year"]]
            genres = [x["genre"] for x in items_sorted if x["genre"]]
            exts = sorted({x["ext"].upper() for x in items_sorted})
            alb_id = hashlib.sha1(f"{_norm_album(canon_album_name) or canon_album_name.lower()}::{canon_art.lower()}".encode()).hexdigest()[:14]
            for x in items_sorted:
                track_to_album_id[x["id"]] = alb_id
            albums.append(
                {
                    "id": alb_id,
                    "name": canon_album_name,
                    "artist": canon_art,
                    "year": max(years) if years else "",
                    "genre": genres[0] if genres else "",
                    "track_count": len(items_sorted),
                    "total_duration": round(sum(x["duration"] for x in items_sorted), 1),
                    "artwork_url": artwork,
                    "formats": exts,
                    "all_spotify_compatible": all(x["spotify_compatible"] for x in items_sorted),
                    "track_ids": [x["id"] for x in items_sorted],
                    "added_at": max(x["added_at"] for x in items_sorted),
                }
            )
        albums.sort(key=lambda a: (a["name"].lower(), a["artist"].lower()))

        # Detect near-duplicate album names sharing an artist (e.g. "Turbo Grafix 16" vs "Turbo Grafx 16")
        album_merge_suggestions: list[dict[str, Any]] = []
        named_albums = [a for a in albums if a["name"].strip().lower() not in generic_album_buckets]
        alb_artist_sets: dict[str, set[str]] = {}
        tracks_by_id_local = {t["id"]: t for t in tracks}
        artist_canon_lookup: dict[str, str] = {}
        for a in named_albums:
            s = set()
            if a["artist"] and a["artist"] != "Unknown Artist":
                s.add(a["artist"].lower())
                artist_canon_lookup.setdefault(a["artist"].lower(), a["artist"])
            for tid in a["track_ids"]:
                tr = tracks_by_id_local.get(tid)
                if tr:
                    for an in tr.get("artists") or []:
                        if an and an != "Unknown Artist":
                            s.add(an.lower())
                            artist_canon_lookup.setdefault(an.lower(), an)
            alb_artist_sets[a["id"]] = s

        seen_alb_pairs: set[tuple[str, str]] = set()
        for i in range(len(named_albums)):
            for j in range(i + 1, len(named_albums)):
                a1, a2 = named_albums[i], named_albums[j]
                shared = alb_artist_sets[a1["id"]] & alb_artist_sets[a2["id"]]
                if not shared:
                    continue
                n1, n2 = _norm_album(a1["name"]), _norm_album(a2["name"])
                if not n1 or not n2:
                    continue
                ratio = difflib.SequenceMatcher(None, n1, n2).ratio()
                if ratio >= 0.84:
                    pair = tuple(sorted([a1["id"], a2["id"]]))
                    if pair in seen_alb_pairs:
                        continue
                    seen_alb_pairs.add(pair)
                    ranked_pair = sorted(
                        [a1, a2],
                        key=lambda x: (x["track_count"], 1 if x["artist"].lower() in shared else 0, 1 if x["artwork_url"] else 0, 1 if x["year"] else 0, x["added_at"]),
                        reverse=True,
                    )
                    keep, merge_src = ranked_pair[0], ranked_pair[1]
                    shared_sorted = sorted(shared)
                    target_art = (
                        keep["artist"]
                        if keep["artist"].lower() in shared
                        else artist_canon_lookup.get(shared_sorted[0], keep["artist"])
                    )
                    album_merge_suggestions.append(
                        {
                            "source_album_id": merge_src["id"],
                            "source_album_name": merge_src["name"],
                            "target_album_id": keep["id"],
                            "target_album_name": keep["name"],
                            "target_artist": target_art,
                            "track_ids": sorted(set(keep["track_ids"] + merge_src["track_ids"])),
                            "artist_keys": shared_sorted,
                            "similarity": round(ratio, 2),
                        }
                    )

        # Build Artists (index each track under EVERY individual artist so collabs like
        # "Alicia Keys, Kanye West, Travis Scott" appear under all 3 artists AND in dropdowns!)
        artist_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
        artist_name_counts: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        artist_raw_variants: dict[str, set[str]] = defaultdict(set)
        for t in tracks:
            indiv = list(t.get("artists") or [])
            prim = t.get("primary_artist") or ""
            if prim and prim != "Unknown Artist" and prim.lower() not in {x.lower() for x in indiv}:
                indiv.append(prim)
            if not indiv:
                indiv = ["Unknown Artist"]

            seen_keys_for_track: set[str] = set()
            for name in indiv:
                k = name.strip().lower()
                if not k or k in seen_keys_for_track:
                    continue
                seen_keys_for_track.add(k)
                artist_groups[k].append(t)
                artist_name_counts[k][name] += 1

            # Record individual raw tag variants for Alias/Merge modal
            for field in ("artist", "album_artist"):
                raw_val = (t.get(field) or "").strip()
                if not raw_val or raw_val == "Unknown Artist":
                    continue
                for part in split_artist_parts(raw_val):
                    if not part or part == "Unknown Artist":
                        continue
                    pk = extract_primary_artist(part, "", aliases).strip().lower()
                    if pk in artist_groups:
                        artist_raw_variants[pk].add(part)

        artists = []
        for art_k, items in artist_groups.items():
            counts = artist_name_counts[art_k]
            canon_name = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
            artwork = next((x["artwork_url"] for x in items if x["artwork_url"]), None)
            portrait_url = None
            if canon_name and canon_name != "Unknown Artist":
                pfile = get_artist_portrait_path(canon_name)
                ver = str(pfile.stat().st_mtime_ns) if pfile.exists() else "auto"
                portrait_url = f"/api/artist-artwork/{quote(canon_name, safe='')}?v={ver}"
            distinct_albums = sorted({x["album"] for x in items if x["album"] and x["album"].strip().lower() not in loose_single_buckets})
            album_ids = sorted({track_to_album_id[x["id"]] for x in items if x["id"] in track_to_album_id})
            raw_variants = sorted(artist_raw_variants.get(art_k) or {canon_name})
            artists.append(
                {
                    "id": hashlib.sha1(canon_name.lower().encode()).hexdigest()[:14],
                    "name": canon_name,
                    "track_count": len(items),
                    "album_count": len(album_ids),
                    "albums": distinct_albums,
                    "album_ids": album_ids,
                    "raw_variants": raw_variants,
                    "total_duration": round(sum(x["duration"] for x in items), 1),
                    "artwork_url": artwork,
                    "portrait_url": portrait_url,
                    "track_ids": [x["id"] for x in items],
                    "added_at": max(x["added_at"] for x in items),
                }
            )
        artists.sort(key=lambda a: (-a["track_count"], a["name"].lower()))

        # Folders summary (deduplicated via path_key so Windows case variants merge cleanly)
        folder_counts: dict[str, int] = defaultdict(int)
        folder_display: dict[str, str] = {}
        for t in tracks:
            f_norm = normalize_path(t["folder"])
            f_key = path_key(f_norm)
            folder_counts[f_key] += 1
            folder_display.setdefault(f_key, f_norm)
        folders = [
            {"path": folder_display[fk], "name": Path(folder_display[fk]).name or folder_display[fk], "track_count": c}
            for fk, c in sorted(folder_counts.items(), key=lambda kv: (-kv[1], kv[0].lower()))
        ]

        # Smart duplicates & artist merge suggestions
        duplicates = detect_duplicates(tracks, aliases=aliases)
        dup_id_set = set(duplicates["duplicate_track_ids"])
        keep_id_set = {g["recommended_keep_id"] for g in duplicates["groups"]}
        for t in tracks:
            t["is_duplicate"] = t["id"] in dup_id_set
            t["is_recommended_keep"] = t["id"] in keep_id_set
        merge_suggestions = detect_artist_merge_suggestions(tracks, aliases=aliases)

        # Stats
        total_size = sum(t["size"] for t in tracks)
        total_duration = sum(t["duration"] for t in tracks)
        needs_metadata = sum(
            1
            for t in tracks
            if t["artist"] in {"", "Unknown Artist"}
            or t["album"] in {"", "Unknown Album"}
            or not t["has_artwork"]
        )
        incompatible_count = sum(1 for t in tracks if not t["spotify_compatible"])
        lossless_count = sum(1 for t in tracks if t["ext"] in {"flac", "wav", "aiff", "aif"})

        snap = {
            "tracks": tracks,
            "albums": albums,
            "single_track_ids": single_track_ids,
            "artists": artists,
            "folders": folders,
            "duplicates": duplicates,
            "artist_merge_suggestions": merge_suggestions,
            "album_merge_suggestions": album_merge_suggestions,
            "watched_dirs": norm_watched,
            "stats": {
                "track_count": len(tracks),
                "album_count": len(albums),
                "singles_count": len(single_track_ids),
                "artist_count": len(artists),
                "total_size": total_size,
                "total_duration": round(total_duration, 1),
                "needs_metadata": needs_metadata,
                "incompatible_count": incompatible_count,
                "lossless_count": lossless_count,
                "duplicate_count": len(dup_id_set),
                "redundant_duplicate_count": duplicates["redundant_count"],
                "scanned_at": int(time.time()),
            },
        }
        with self._lock:
            self._snap_cache_key = cache_key
            self._snap_cache_val = snap
        return snap

    def _find_album_sibling_rows(self, album_name: str, artist_hint: str = "") -> list[dict[str, Any]]:
        """Return all indexed tracks belonging to the same non-single album."""
        alb = (album_name or "").strip()
        if is_single_album(alb):
            return []
        alb_low = alb.lower()
        nk = _norm_album_key(alb)
        is_per_artist = alb_low in PER_ARTIST_ALBUM_BUCKETS
        aliases = load_config().get("artist_aliases") or {}
        hint_prim = extract_primary_artist(artist_hint, artist_hint, aliases).strip().lower() if artist_hint else ""

        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM tracks").fetchall()
        matched: list[dict[str, Any]] = []
        for r in rows:
            d = self._row_to_dict(r)
            r_alb = (d.get("album") or "").strip()
            if is_single_album(r_alb):
                continue
            if is_per_artist:
                if r_alb.lower() != alb_low:
                    continue
                if hint_prim and hint_prim != "unknown artist":
                    r_prim = extract_primary_artist(d.get("artist", ""), d.get("album_artist", ""), aliases).strip().lower()
                    if r_prim != hint_prim:
                        continue
                matched.append(d)
            else:
                if (_norm_album_key(r_alb) or r_alb.lower()) == (nk or alb_low):
                    matched.append(d)
        return matched

    @contextmanager
    def _album_canonical_artwork(
        self,
        album_name: str,
        exclude_track_id: str | None = None,
        artist_hint: str = "",
        prefer_majority: bool = True,
    ) -> Iterator[Path | None]:
        """Yield a full-resolution canonical cover JPEG for an existing non-single album, cleaning temp files."""
        siblings = self._find_album_sibling_rows(album_name, artist_hint=artist_hint)
        candidates = [
            t
            for t in siblings
            if t.get("has_artwork") and (not exclude_track_id or t["id"] != exclude_track_id)
        ]
        if not candidates:
            yield None
            return

        # Fast path: when we don't need majority voting (or only 1 candidate), extract only the newest cover!
        if not prefer_majority or len(candidates) == 1:
            ordered = sorted(candidates, key=lambda item: int(item.get("mtime_ns") or 0), reverse=True)
            chosen: Path | None = None
            chosen_unlink = False
            for t in ordered:
                try:
                    p, should_unlink = extract_full_artwork_temp(t["path"])
                    if p and p.exists() and p.stat().st_size > 0:
                        chosen = p
                        chosen_unlink = should_unlink
                        break
                    if p and should_unlink:
                        p.unlink(missing_ok=True)
                except Exception:
                    continue
            try:
                yield chosen
            finally:
                if chosen and chosen_unlink:
                    chosen.unlink(missing_ok=True)
            return

        extracted: list[tuple[dict[str, Any], Path, bool, str]] = []
        try:
            for t in candidates:
                try:
                    p, should_unlink = extract_full_artwork_temp(t["path"])
                    if p and p.exists() and p.stat().st_size > 0:
                        digest = hashlib.md5(p.read_bytes()).hexdigest()
                        extracted.append((t, p, should_unlink, digest))
                    elif p and should_unlink:
                        p.unlink(missing_ok=True)
                except Exception:
                    continue
            if not extracted:
                yield None
                return

            counts: dict[str, int] = defaultdict(int)
            newest_for_hash: dict[str, tuple[int, Path]] = {}
            for t, p, _u, dg in extracted:
                counts[dg] += 1
                mt = int(t.get("mtime_ns") or 0)
                if dg not in newest_for_hash or mt > newest_for_hash[dg][0]:
                    newest_for_hash[dg] = (mt, p)
            best_dg = sorted(
                counts.keys(),
                key=lambda dg: (counts[dg], newest_for_hash[dg][0]),
                reverse=True,
            )[0]
            yield newest_for_hash[best_dg][1]
        finally:
            for _t, p, should_unlink, _dg in extracted:
                if should_unlink:
                    p.unlink(missing_ok=True)

    def get_album_canonical_artwork_file(
        self,
        album_name: str,
        exclude_track_id: str | None = None,
        artist_hint: str = "",
        prefer_majority: bool = True,
    ) -> Path | None:
        """Extract and return a cached cover JPEG for an existing non-single album."""
        siblings = self._find_album_sibling_rows(album_name, artist_hint=artist_hint)
        candidates = [
            t
            for t in siblings
            if t.get("has_artwork") and (not exclude_track_id or t["id"] != exclude_track_id)
        ]
        if not candidates:
            return None
        best = max(candidates, key=lambda item: int(item.get("mtime_ns") or 0))
        return extract_embedded_artwork(best["path"], best["id"], best["mtime_ns"])

    def sync_album_artwork_on_disk(
        self,
        album_name: str,
        source_artwork_path: Path,
        exclude_track_ids: set[str] | None = None,
        artist_hint: str = "",
        only_missing: bool = False,
    ) -> int:
        """Ensure every sibling track in a non-single album has the exact same cover art on disk."""
        if is_single_album(album_name) or not source_artwork_path or not source_artwork_path.exists():
            return 0
        exclude = set(exclude_track_ids or ())
        siblings = self._find_album_sibling_rows(album_name, artist_hint=artist_hint)
        src_digest = hashlib.md5(source_artwork_path.read_bytes()).hexdigest()
        updated_rows: list[tuple[dict[str, Any], int]] = []

        for tr in siblings:
            if tr["id"] in exclude:
                continue
            if only_missing and tr.get("has_artwork"):
                continue
            # Skip rewriting tracks whose existing embedded artwork is already byte-identical
            if tr.get("has_artwork"):
                cur_art = None
                cur_unlink = False
                try:
                    cur_art, cur_unlink = extract_full_artwork_temp(tr["path"])
                    if cur_art and cur_art.exists() and hashlib.md5(cur_art.read_bytes()).hexdigest() == src_digest:
                        continue
                except Exception:
                    pass
                finally:
                    if cur_art and cur_unlink:
                        cur_art.unlink(missing_ok=True)
            try:
                old_mtime = int(tr.get("mtime_ns") or 0)
                info = write_track_metadata(tr["path"], tags={}, artwork_path=source_artwork_path)
                updated_rows.append((info, old_mtime))
            except Exception:
                continue

        if updated_rows:
            with self._lock, self._connect() as conn:
                for info, old_mtime in updated_rows:
                    tid = self._upsert_track(conn, info)
                    if old_mtime and old_mtime != info.get("mtime_ns"):
                        get_artwork_cache_path(tid, old_mtime).unlink(missing_ok=True)
                conn.commit()
                self._invalidate_cache()
        return len(updated_rows)

    def sync_all_albums_artwork(self, only_missing: bool = False) -> dict[str, Any]:
        """Unify cover art across every track of every non-single album (leaves Singles untouched)."""
        if only_missing:
            # Fast zero-ffmpeg check: if NO indexed track in a non-single album lacks embedded artwork, exit immediately!
            with self._lock, self._connect() as conn:
                missing_rows = conn.execute(
                    "SELECT id, album FROM tracks WHERE has_artwork = 0"
                ).fetchall()
            missing_ids = {r["id"] for r in missing_rows if not is_single_album(r["album"])}
            if not missing_ids:
                return {"synced_tracks": 0, "synced_albums": 0}
        else:
            missing_ids = None

        cfg = load_config()
        snap = self.get_library_snapshot(cfg.get("watched_dirs") or [], aliases=cfg.get("artist_aliases") or {})
        synced_tracks = 0
        synced_albums = 0
        for alb in snap.get("albums") or []:
            alb_name = alb.get("name") or ""
            if is_single_album(alb_name):
                continue
            if missing_ids is not None and not any(tid in missing_ids for tid in (alb.get("track_ids") or [])):
                continue
            with self._album_canonical_artwork(
                alb_name,
                artist_hint=alb.get("artist") or "",
                prefer_majority=True,
            ) as canon_art:
                if not canon_art:
                    continue
                n = self.sync_album_artwork_on_disk(
                    alb_name,
                    canon_art,
                    artist_hint=alb.get("artist") or "",
                    only_missing=only_missing,
                )
            if n > 0:
                synced_tracks += n
                synced_albums += 1
        return {"synced_tracks": synced_tracks, "synced_albums": synced_albums}

    def sync_track_to_album_artwork(self, track_id: str) -> bool:
        """If a newly added/downloaded track belongs to a non-single album with existing art, match it."""
        tr = self.get_track(track_id)
        if not tr:
            return False
        alb = (tr.get("album") or "").strip()
        if is_single_album(alb):
            return False
        art_hint = tr.get("album_artist") or tr.get("artist") or ""
        with self._album_canonical_artwork(alb, exclude_track_id=track_id, artist_hint=art_hint, prefer_majority=False) as canon_art:
            if not canon_art:
                return False
            try:
                old_mtime = int(tr.get("mtime_ns") or 0)
                updated = write_track_metadata(tr["path"], tags={}, artwork_path=canon_art)
                with self._lock, self._connect() as conn:
                    tid = self._upsert_track(conn, updated)
                    conn.commit()
                    self._invalidate_cache()
                if old_mtime and old_mtime != updated.get("mtime_ns"):
                    get_artwork_cache_path(tid, old_mtime).unlink(missing_ok=True)
                return True
            except Exception:
                return False

    def update_track(
        self,
        track_id: str,
        tags: dict[str, Any],
        artwork_url: str | None = None,
        artwork_base64: str | None = None,
        fallback_artwork_url: str | None = None,
        artwork_path: str | Path | None = None,
        propagate_album_art: bool = True,
    ) -> dict[str, Any]:
        track = self.get_track(track_id)
        if not track:
            raise FileNotFoundError("Track not found in index")

        old_mtime_ns = int(track.get("mtime_ns") or 0)
        has_explicit_art = bool((artwork_url or "").strip() or (artwork_base64 or "").strip() or artwork_path)
        old_album = (track.get("album") or "").strip()
        new_album = (tags.get("album") if "album" in tags and tags["album"] is not None else old_album).strip()
        new_art_hint = str(
            (tags.get("album_artist") if tags.get("album_artist") is not None else track.get("album_artist") or "")
            or (tags.get("artist") if tags.get("artist") is not None else track.get("artist") or "")
        ).strip()

        # When moving a track into an existing non-single album (or editing a coverless track in an album)
        # without explicit new artwork, automatically inherit that album's full-res unified cover art!
        should_inherit = (
            not has_explicit_art
            and not is_single_album(new_album)
            and (_norm_album_key(new_album) != _norm_album_key(old_album) or not track.get("has_artwork"))
        )
        if should_inherit:
            with self._album_canonical_artwork(
                new_album,
                exclude_track_id=track_id,
                artist_hint=new_art_hint,
                prefer_majority=False,
            ) as inherited_art:
                updated = write_track_metadata(
                    track["path"],
                    tags=tags,
                    artwork_url=artwork_url,
                    artwork_base64=artwork_base64,
                    fallback_artwork_url=fallback_artwork_url,
                    artwork_path=artwork_path or inherited_art,
                )
        else:
            updated = write_track_metadata(
                track["path"],
                tags=tags,
                artwork_url=artwork_url,
                artwork_base64=artwork_base64,
                fallback_artwork_url=fallback_artwork_url,
                artwork_path=artwork_path,
            )

        with self._lock, self._connect() as conn:
            tid = self._upsert_track(conn, updated)
            conn.commit()
            self._invalidate_cache()

        # Immediately evict superseded mtime thumbnail so stale art-cache files never accumulate
        if old_mtime_ns and old_mtime_ns != updated.get("mtime_ns"):
            get_artwork_cache_path(tid, old_mtime_ns).unlink(missing_ok=True)

        # When explicit new artwork is saved on any track of a non-single album, sync full-res art to all siblings!
        if propagate_album_art and has_explicit_art and not is_single_album(new_album):
            saved_row = self.get_track(tid) or updated
            new_art_file, should_unlink = extract_full_artwork_temp(saved_row["path"])
            try:
                if new_art_file and new_art_file.exists():
                    self.sync_album_artwork_on_disk(
                        new_album,
                        new_art_file,
                        exclude_track_ids={tid},
                        artist_hint=new_art_hint,
                        only_missing=False,
                    )
            finally:
                if new_art_file and should_unlink:
                    new_art_file.unlink(missing_ok=True)

        return self.get_track(tid) or updated

    def batch_update_tracks(
        self,
        track_ids: list[str],
        tags: dict[str, Any],
        artwork_url: str | None = None,
        artwork_base64: str | None = None,
        fallback_artwork_url: str | None = None,
    ) -> dict[str, Any]:
        updated_tracks = []
        errors = []
        has_explicit_art = bool((artwork_url or "").strip() or (artwork_base64 or "").strip())
        affected_albums: dict[str, tuple[str, str, str]] = {}  # norm_key -> (album_name, artist_hint, sample_tid)

        for idx, tid in enumerate(track_ids, start=1):
            try:
                per_track_tags = dict(tags)
                if tags.get("auto_track_numbers"):
                    per_track_tags["track_number"] = idx
                res = self.update_track(
                    tid,
                    tags=per_track_tags,
                    artwork_url=artwork_url,
                    artwork_base64=artwork_base64,
                    fallback_artwork_url=fallback_artwork_url,
                    propagate_album_art=False,
                )
                updated_tracks.append(res)
                alb = (res.get("album") or "").strip()
                if not is_single_album(alb):
                    affected_albums[_norm_album_key(alb) or alb.lower()] = (
                        alb,
                        res.get("album_artist") or res.get("artist") or "",
                        res["id"],
                    )
            except Exception as exc:
                errors.append({"id": tid, "error": str(exc)})

        # Propagate explicit new artwork once to any remaining sibling tracks in affected non-single albums
        if has_explicit_art and affected_albums:
            touched_ids = {t["id"] for t in updated_tracks if t.get("id")}
            for alb_name, art_hint, sample_tid in affected_albums.values():
                sample = self.get_track(sample_tid)
                if not sample:
                    continue
                art_file, should_unlink = extract_full_artwork_temp(sample["path"])
                try:
                    if art_file and art_file.exists():
                        self.sync_album_artwork_on_disk(
                            alb_name,
                            art_file,
                            exclude_track_ids=touched_ids,
                            artist_hint=art_hint,
                            only_missing=False,
                        )
                finally:
                    if art_file and should_unlink:
                        art_file.unlink(missing_ok=True)

        return {"updated": updated_tracks, "errors": errors}

    def apply_metadata_edits(self, items: list[dict[str, Any]]) -> dict[str, Any]:
        """Apply per-track tag and artwork updates from the AI/Review modal."""
        updated_tracks = []
        errors = []
        explicit_art_albums: dict[str, tuple[str, str, str]] = {}
        touched_with_art: set[str] = set()

        for entry in items:
            tid = str(entry.get("id") or "")
            if not tid:
                continue
            try:
                has_art = bool((entry.get("artwork_url") or "").strip() or (entry.get("artwork_base64") or "").strip())
                res = self.update_track(
                    tid,
                    tags=entry.get("tags") or {},
                    artwork_url=entry.get("artwork_url") or None,
                    artwork_base64=entry.get("artwork_base64") or None,
                    fallback_artwork_url=entry.get("fallback_artwork_url") or None,
                    propagate_album_art=False,
                )
                updated_tracks.append(res)
                alb = (res.get("album") or "").strip()
                if has_art and not is_single_album(alb):
                    touched_with_art.add(res["id"])
                    explicit_art_albums[_norm_album_key(alb) or alb.lower()] = (
                        alb,
                        res.get("album_artist") or res.get("artist") or "",
                        res["id"],
                    )
            except Exception as exc:
                errors.append({"id": tid, "error": str(exc)})

        for alb_name, art_hint, sample_tid in explicit_art_albums.values():
            sample = self.get_track(sample_tid)
            if not sample:
                continue
            art_file, should_unlink = extract_full_artwork_temp(sample["path"])
            try:
                if art_file and art_file.exists():
                    self.sync_album_artwork_on_disk(
                        alb_name,
                        art_file,
                        exclude_track_ids=touched_with_art,
                        artist_hint=art_hint,
                        only_missing=False,
                    )
            finally:
                if art_file and should_unlink:
                    art_file.unlink(missing_ok=True)

        return {"updated": updated_tracks, "updated_count": len(updated_tracks), "errors": errors}

    def merge_artists(
        self,
        source_artists: list[str],
        target_artist: str,
        save_alias: bool = True,
    ) -> dict[str, Any]:
        """Rewrite tags on disk to merge one or more artist names into one canonical artist."""
        target = (target_artist or "").strip()
        sources = [s.strip() for s in (source_artists or []) if s and s.strip() and s.strip().lower() != target.lower()]
        if not target or not sources:
            raise ValueError("Both source_artists and target_artist are required")

        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT * FROM tracks").fetchall()
        all_tracks = [self._row_to_dict(r) for r in rows]

        updated = 0
        errors = []
        for t in all_tracks:
            cur_artist = t.get("artist") or ""
            cur_aa = t.get("album_artist") or ""
            new_artist = replace_artist_in_string(cur_artist, sources, target)
            new_aa = replace_artist_in_string(cur_aa, sources, target)
            if new_artist != cur_artist or new_aa != cur_aa:
                try:
                    self.update_track(
                        t["id"],
                        tags={"artist": new_artist, "album_artist": new_aa},
                    )
                    updated += 1
                except Exception as exc:
                    errors.append({"id": t["id"], "error": str(exc)})

        saved_aliases = None
        if save_alias:
            cfg = load_config()
            aliases = dict(cfg.get("artist_aliases") or {})
            for s in sources:
                aliases[s.lower()] = target
            saved_aliases = save_config({"artist_aliases": aliases}).get("artist_aliases")

        return {
            "target_artist": target,
            "source_artists": sources,
            "updated_count": updated,
            "errors": errors,
            "artist_aliases": saved_aliases,
        }

    def convert_track(self, track_id: str, target_format: str, keep_original: bool = True) -> dict[str, Any]:
        track = self.get_track(track_id)
        if not track:
            raise FileNotFoundError("Track not found")
        new_path = convert_audio_file(track["path"], target_format, keep_original=keep_original)
        if not keep_original:
            with self._lock, self._connect() as conn:
                conn.execute("DELETE FROM tracks WHERE id = ?", (track_id,))
                conn.commit()
                self._invalidate_cache()
        indexed = self.index_single_file(new_path)
        return indexed or {"path": str(new_path)}

    def organize_tracks(self, base_dir: str, track_ids: list[str] | None = None) -> dict[str, Any]:
        """Organize tracks into <base_dir>/<Album Artist>/<Album>/<Track> cleanly.

        Uses the unified album grouping so multi-artist / compilation albums stay together
        in ONE album folder under the album's canonical artist, preserves WAV/AIFF custom
        cover sidecars across moves, and prunes empty directories left behind.
        """
        base = Path(base_dir).expanduser().resolve()
        base.mkdir(parents=True, exist_ok=True)
        cfg = load_config()
        aliases = cfg.get("artist_aliases") or {}
        snap = self.get_library_snapshot(cfg.get("watched_dirs") or [str(base)], aliases=aliases)

        track_to_album: dict[str, dict[str, Any]] = {}
        for alb in snap.get("albums") or []:
            for tid in alb.get("track_ids") or []:
                track_to_album[tid] = alb
        tracks_by_id = {t["id"]: t for t in (snap.get("tracks") or [])}

        with self._lock, self._connect() as conn:
            if track_ids:
                placeholders = ",".join("?" for _ in track_ids)
                rows = conn.execute(f"SELECT * FROM tracks WHERE id IN ({placeholders})", track_ids).fetchall()
            else:
                rows = conn.execute("SELECT * FROM tracks").fetchall()

        moved = 0
        skipped = 0
        errors = []
        moved_ops: list[tuple[str, Path]] = []
        touched_dirs: set[Path] = set()

        for row in rows:
            src = Path(row["path"])
            if not src.exists():
                skipped += 1
                continue

            alb = track_to_album.get(row["id"])
            if alb:
                artist_dir = sanitize_filename(alb.get("artist") or "Unknown Artist")
                album_dir = sanitize_filename(alb.get("name") or "Singles")
            else:
                t_meta = tracks_by_id.get(row["id"])
                prim = (t_meta.get("primary_artist") if t_meta else None) or extract_primary_artist(
                    row["artist"], row["album_artist"], aliases
                )
                artist_dir = sanitize_filename(prim or "Unknown Artist")
                album_dir = "Singles"

            title_stem = sanitize_filename(row["title"] or src.stem)
            track_prefix = f"{int(row['track_number']):02d} - " if row["track_number"] else ""
            ext = src.suffix.lower()
            artist_dir, album_dir, fname = _clamp_organize_path(
                base,
                artist_dir,
                album_dir,
                track_prefix,
                title_stem,
                ext,
            )

            dst_dir = base / artist_dir / album_dir
            dst_dir.mkdir(parents=True, exist_ok=True)
            dst = dst_dir / fname

            # Compare lexical desired path against actual on-disk path and check os.path.samefile
            # so case-only renames work on both NTFS and case-insensitive APFS/SMB.
            src_actual = normalize_path(src.resolve())
            dst_desired = normalize_path(dst)
            if dst_desired == src_actual:
                skipped += 1
                continue

            is_same_file = False
            if dst.exists():
                try:
                    is_same_file = os.path.samefile(src, dst)
                except OSError:
                    is_same_file = False

            if is_same_file and dst.name == Path(src_actual).name:
                # Only an existing parent directory's case differed; filename itself is already exact
                skipped += 1
                continue
            if not is_same_file and dst.exists():
                dst = dst_dir / f"{dst.stem} ({row['id'][:4]}){dst.suffix}"

            dst_existed_before = dst.exists()
            try:
                old_custom_art = get_custom_artwork_path(src)
                src_parent = src.parent.resolve()
                if is_same_file:
                    # Two-step rename ensures NTFS/APFS updates filename casing reliably
                    tmp_path = src.with_name(f".lv_case_{uuid.uuid4().hex[:8]}{src.suffix}")
                    os.replace(str(src), str(tmp_path))
                    try:
                        shutil.move(str(tmp_path), str(dst))
                    except Exception:
                        if tmp_path.exists() and not src.exists():
                            os.replace(str(tmp_path), str(src))
                        raise
                else:
                    try:
                        shutil.move(str(src), str(dst))
                    except Exception:
                        # Clean up partial/orphan target only if it did not exist prior to this move
                        if not dst_existed_before and src.exists() and dst.exists():
                            try:
                                dst.unlink(missing_ok=True)
                            except OSError:
                                pass
                        raise
                if old_custom_art.exists() and old_custom_art.stat().st_size > 0:
                    new_custom_art = get_custom_artwork_path(dst)
                    if path_key(old_custom_art) != path_key(new_custom_art):
                        shutil.move(str(old_custom_art), str(new_custom_art))
                moved_ops.append((row["id"], dst))
                touched_dirs.add(src_parent)
                moved += 1
            except Exception as exc:
                errors.append({"path": str(src), "error": str(exc)})

        if moved_ops:
            def _safe_probe_dst(op: tuple[str, Path]) -> tuple[str, dict[str, Any] | None]:
                old_id, dst_path = op
                try:
                    return old_id, probe_audio_file(dst_path)
                except Exception:
                    return old_id, None

            with ThreadPoolExecutor(max_workers=6) as pool:
                probed = list(pool.map(_safe_probe_dst, moved_ops))

            with self._lock, self._connect() as conn:
                for old_id, info in probed:
                    conn.execute("DELETE FROM tracks WHERE id = ?", (old_id,))
                    if info:
                        self._upsert_track(conn, info)
                conn.commit()
                self._invalidate_cache()

            # Prune empty directories left behind inside base_dir (including OS junk like .DS_Store, Thumbs.db, read-only desktop.ini)
            for d in sorted(touched_dirs, key=lambda p: len(p.parts), reverse=True):
                cur = d
                while cur != base and base in cur.parents:
                    try:
                        all_entries = list(cur.iterdir())
                        non_junk = [p for p in all_entries if p.name.lower() not in _PRUNABLE_JUNK_FILES]
                        if non_junk:
                            break
                        for junk in all_entries:
                            try:
                                os.chmod(junk, stat.S_IWRITE | stat.S_IREAD)
                            except OSError:
                                pass
                            junk.unlink(missing_ok=True)
                        if IS_WINDOWS:
                            try:
                                os.chmod(cur, stat.S_IWRITE | stat.S_IREAD)
                            except OSError:
                                pass
                        cur.rmdir()
                        cur = cur.parent
                    except OSError:
                        break

        return {"moved": moved, "skipped": skipped, "errors": errors}

    def delete_track(self, track_id: str) -> dict[str, Any]:
        """Safely move a track to the OS Trash / Recycle Bin and remove it from the index."""
        track = self.get_track(track_id)
        if not track:
            raise FileNotFoundError("Track not found")
        src = Path(track["path"])
        if src.exists():
            move_to_trash(src)

        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM tracks WHERE id = ?", (track_id,))
            conn.commit()
            self._invalidate_cache()
        # Immediately evict cached thumbnail & custom sidecar for the trashed track
        get_artwork_cache_path(track["id"], track.get("mtime_ns") or 0).unlink(missing_ok=True)
        get_custom_artwork_path(src).unlink(missing_ok=True)
        return {"deleted": track_id, "trashed": True}

    def reveal_in_finder(self, track_id: str) -> bool:
        track = self.get_track(track_id)
        if not track:
            return False
        path = Path(track["path"])
        if not path.exists():
            return False
        return reveal_in_file_manager(path)

    def get_artwork_file(self, track_id: str) -> Path | None:
        track = self.get_track(track_id)
        if not track:
            return None
        return extract_embedded_artwork(track["path"], track["id"], track["mtime_ns"])

    def merge_albums(
        self,
        track_ids: list[str],
        target_album: str,
        target_artist: str = "",
    ) -> dict[str, Any]:
        """Unify tracks from split/typo albums into one album name + canonical album artist."""
        alb = (target_album or "").strip()
        if not alb:
            raise ValueError("Target album name is required")
        art = (target_artist or "").strip()
        updated = []
        errors = []
        for tid in track_ids:
            try:
                tags: dict[str, Any] = {"album": alb}
                if art and art != "Unknown Artist":
                    tags["album_artist"] = art
                res = self.update_track(tid, tags=tags, propagate_album_art=False)
                updated.append(res)
            except Exception as exc:
                errors.append({"id": tid, "error": str(exc)})
        if not is_single_album(alb):
            with self._album_canonical_artwork(alb, artist_hint=art, prefer_majority=True) as canon_art:
                if canon_art:
                    self.sync_album_artwork_on_disk(alb, canon_art, artist_hint=art, only_missing=False)
        self._invalidate_cache()
        return {"updated_count": len(updated), "errors": errors, "target_album": alb, "target_artist": art}

    def commit_staged_import(
        self,
        batch_id: str,
        items: list[dict[str, Any]],
        format_choice: str = "keep_original",
        cfg: dict[str, Any] | None = None,
        auto_ai_tag: bool = False,
        ai_tagger: Any = None,
    ) -> dict[str, Any]:
        """Commit staged dropped audio files into download_dir, tagging/converting & indexing them."""
        if cfg is None:
            cfg = load_config()
        aliases = cfg.get("artist_aliases") or {}
        raw_dl_dir = str(cfg.get("download_dir") or "").strip()
        base_dir = Path(normalize_path(raw_dl_dir)) if raw_dl_dir else Path(normalize_path(DEFAULT_DOWNLOAD_DIR))
        base_dir.mkdir(parents=True, exist_ok=True)
        organize = bool(cfg.get("organize_by_artist_album", True))

        # Look up existing unified album -> canonical artist so drops into existing albums stay unified
        def _norm_alb(name: str) -> str:
            return re.sub(r"[^a-z0-9]+", "", (name or "").lower())

        loose_singles = {"", "unknown album", "singles", "single"}
        existing_album_artist: dict[str, tuple[str, str]] = {}
        if organize:
            snap = self.get_library_snapshot(cfg.get("watched_dirs") or [str(base_dir)], aliases=aliases)
            for alb in snap.get("albums") or []:
                nk = _norm_alb(alb.get("name") or "")
                if nk:
                    existing_album_artist.setdefault(nk, (alb["name"], alb["artist"]))

        # Pre-load staged entries
        raw_loaded: list[tuple[dict[str, Any], dict[str, Any], dict[str, Any]]] = []
        for req in items or []:
            sid = str(req.get("stage_id") or "").strip()
            if not sid:
                continue
            meta = load_staged_item(batch_id, sid)
            if not meta:
                continue
            probed = meta.get("probed") or {}
            raw_loaded.append((dict(req), meta, probed))

        # Optional server-side AI tagging fallback if user clicked Import before frontend AI completed
        if auto_ai_tag and ai_tagger and raw_loaded:
            try:
                ai_map = ai_tagger(raw_loaded, cfg) or {}
                for req, meta, probed in raw_loaded:
                    sid = str(meta.get("stage_id") or "")
                    ai_hit = ai_map.get(sid)
                    if not isinstance(ai_hit, dict):
                        continue
                    req_tags = dict(req.get("tags") or {})
                    ai_tags = ai_hit.get("tags") or {}
                    for k in ("title", "artist", "album", "album_artist", "year", "genre"):
                        if not str(req_tags.get(k) or "").strip() and str(ai_tags.get(k) or "").strip():
                            req_tags[k] = str(ai_tags[k]).strip()
                    req["tags"] = req_tags
                    has_explicit = bool((req.get("artwork_url") or "").strip() or (req.get("artwork_base64") or "").strip())
                    if not has_explicit and ai_hit.get("artwork_url") and not probed.get("has_artwork"):
                        req["artwork_url"] = ai_hit["artwork_url"]
                        if ai_hit.get("fallback_artwork_url"):
                            req["fallback_artwork_url"] = ai_hit["fallback_artwork_url"]
            except Exception as ai_exc:
                safe_log(f"[LocalVault] Staged import AI tag skipped: {ai_exc}")

        # Compute dominant artist per new album within this batch
        loaded_entries: list[tuple[dict[str, Any], dict[str, Any], dict[str, Any]]] = []
        batch_alb_weights: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        batch_alb_display: dict[str, str] = {}
        for req, meta, probed in raw_loaded:
            tags = dict(req.get("tags") or {})
            eff_alb = (tags.get("album") if tags.get("album") is not None else probed.get("album") or "").strip()
            eff_art = (tags.get("artist") if tags.get("artist") is not None else probed.get("artist") or "").strip()
            eff_aa = (tags.get("album_artist") if tags.get("album_artist") is not None else probed.get("album_artist") or "").strip()
            prim = extract_primary_artist(eff_art, eff_aa, aliases)
            nk = _norm_alb(eff_alb)
            if nk and eff_alb.lower() not in loose_singles and prim and prim != "Unknown Artist":
                batch_alb_weights[nk][prim] += 1
                batch_alb_display.setdefault(nk, eff_alb)
            loaded_entries.append((req, meta, probed))

        imported_paths: list[Path] = []
        errors: list[dict[str, str]] = []

        try:
            for req, meta, probed in loaded_entries:
                saved_path = Path(meta["saved_path"])
                tags = dict(req.get("tags") or {})
                eff_alb = (tags.get("album") if tags.get("album") is not None else probed.get("album") or "").strip()
                eff_art = (tags.get("artist") if tags.get("artist") is not None else probed.get("artist") or "").strip()
                eff_aa = (tags.get("album_artist") if tags.get("album_artist") is not None else probed.get("album_artist") or "").strip()
                prim = extract_primary_artist(eff_art, eff_aa, aliases) or "Unknown Artist"

                if organize:
                    nk = _norm_alb(eff_alb)
                    if eff_alb.lower() in loose_singles:
                        dest_dir = base_dir / sanitize_filename(prim) / "Singles"
                    elif nk in existing_album_artist:
                        canon_alb, canon_art = existing_album_artist[nk]
                        dest_dir = base_dir / sanitize_filename(canon_art or prim) / sanitize_filename(canon_alb)
                    else:
                        if nk in batch_alb_weights and batch_alb_weights[nk]:
                            dom_art = sorted(batch_alb_weights[nk].items(), key=lambda kv: (-kv[1], kv[0]))[0][0]
                        else:
                            dom_art = prim
                        dest_dir = base_dir / sanitize_filename(dom_art or prim) / sanitize_filename(eff_alb)
                else:
                    dest_dir = base_dir

                has_req_art = bool((req.get("artwork_url") or "").strip() or (req.get("artwork_base64") or "").strip())
                try:
                    if not has_req_art and not is_single_album(eff_alb):
                        with self._album_canonical_artwork(
                            eff_alb,
                            artist_hint=prim,
                            prefer_majority=False,
                        ) as inherited_album_art:
                            created = import_staged_file(
                                saved_path=saved_path,
                                orig_probed=probed,
                                dest_dir=dest_dir,
                                format_choice=format_choice,
                                tags=tags,
                                artwork_url=req.get("artwork_url") or None,
                                artwork_base64=req.get("artwork_base64") or None,
                                fallback_artwork_url=req.get("fallback_artwork_url") or None,
                                artwork_path=inherited_album_art,
                            )
                    else:
                        created = import_staged_file(
                            saved_path=saved_path,
                            orig_probed=probed,
                            dest_dir=dest_dir,
                            format_choice=format_choice,
                            tags=tags,
                            artwork_url=req.get("artwork_url") or None,
                            artwork_base64=req.get("artwork_base64") or None,
                            fallback_artwork_url=req.get("fallback_artwork_url") or None,
                            artwork_path=None,
                        )
                    imported_paths.extend(created)
                except Exception as exc:
                    errors.append({"stage_id": meta.get("stage_id", ""), "filename": meta.get("original_filename", ""), "error": str(exc)})
        finally:
            delete_staging_batch(batch_id)

        indexed_tracks: list[dict[str, Any]] = []
        if imported_paths:
            with self._lock, self._connect() as conn:
                for p in imported_paths:
                    try:
                        info = probe_audio_file(p)
                        tid = self._upsert_track(conn, info)
                        info["id"] = tid
                        indexed_tracks.append(info)
                    except Exception as exc:
                        errors.append({"path": str(p), "error": str(exc)})
                conn.commit()
                self._invalidate_cache()

            # Unify album covers for any non-single albums touched by this import
            touched_albs: dict[str, tuple[str, str, bool, str]] = {}
            any_explicit_art = any(
                bool((req.get("artwork_url") or "").strip() or (req.get("artwork_base64") or "").strip())
                for req, _, _ in loaded_entries
            )
            for tr in indexed_tracks:
                alb = (tr.get("album") or "").strip()
                if is_single_album(alb):
                    continue
                nk = _norm_album_key(alb) or alb.lower()
                if nk not in touched_albs or tr.get("has_artwork"):
                    touched_albs[nk] = (alb, tr.get("album_artist") or tr.get("artist") or "", any_explicit_art, tr["id"])
            for alb_name, art_hint, explicit_art, sample_tid in touched_albs.values():
                if explicit_art:
                    sample = self.get_track(sample_tid)
                    if sample:
                        src_art, should_unlink = extract_full_artwork_temp(sample["path"])
                        try:
                            if src_art and src_art.exists():
                                self.sync_album_artwork_on_disk(alb_name, src_art, artist_hint=art_hint, only_missing=False)
                                continue
                        finally:
                            if src_art and should_unlink:
                                src_art.unlink(missing_ok=True)
                with self._album_canonical_artwork(alb_name, artist_hint=art_hint, prefer_majority=True) as src_art:
                    if src_art:
                        self.sync_album_artwork_on_disk(alb_name, src_art, artist_hint=art_hint, only_missing=False)

        return {
            "imported": indexed_tracks,
            "imported_count": len(indexed_tracks),
            "errors": errors,
        }
