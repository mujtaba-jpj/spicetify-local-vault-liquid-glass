"""SQLite-cached local audio library indexer & organizer."""

from __future__ import annotations

import hashlib
import os
import shutil
import sqlite3
import subprocess
import threading
import time
from collections import defaultdict
from pathlib import Path
from typing import Any

from config import AUDIO_EXTENSIONS, DB_FILE, SPOTIFY_NATIVE_EXTENSIONS
from media_engine import (
    convert_audio_file,
    extract_embedded_artwork,
    probe_audio_file,
    sanitize_filename,
    write_track_metadata,
)


def track_id_for_path(path: str) -> str:
    return hashlib.sha1(path.encode("utf-8")).hexdigest()[:16]


class LibraryIndex:
    """Fast incremental local files index backed by SQLite."""

    def __init__(self, db_path: Path = DB_FILE) -> None:
        self._db_path = db_path
        self._lock = threading.RLock()
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self._db_path), timeout=15)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._lock, self._connect() as conn:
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
            conn.commit()

    def _upsert_track(self, conn: sqlite3.Connection, info: dict[str, Any]) -> str:
        tid = track_id_for_path(info["path"])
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
                info["path"],
                info["filename"],
                info["folder"],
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
        path = Path(file_path).expanduser()
        if not path.exists() or path.suffix.lower() not in AUDIO_EXTENSIONS:
            return None
        info = probe_audio_file(path)
        with self._lock, self._connect() as conn:
            tid = self._upsert_track(conn, info)
            conn.commit()
        info["id"] = tid
        return info

    def scan_directories(self, watched_dirs: list[str], force: bool = False) -> dict[str, int]:
        """Incrementally scan all watched directories for audio files."""
        discovered: dict[str, tuple[int, int]] = {}
        for raw_dir in watched_dirs:
            root = Path(raw_dir).expanduser()
            if not root.exists() or not root.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(root):
                # Skip hidden / macOS metadata directories
                dirnames[:] = [d for d in dirnames if not d.startswith(".") and d != "__MACOSX"]
                for fname in filenames:
                    if fname.startswith("."):
                        continue
                    ext = os.path.splitext(fname)[1].lower()
                    if ext not in AUDIO_EXTENSIONS:
                        continue
                    full = os.path.join(dirpath, fname)
                    try:
                        st = os.stat(full)
                        discovered[full] = (st.st_mtime_ns, st.st_size)
                    except OSError:
                        continue

        added = 0
        updated = 0
        removed = 0

        with self._lock, self._connect() as conn:
            existing = {
                row["path"]: (row["mtime_ns"], row["size"])
                for row in conn.execute("SELECT path, mtime_ns, size FROM tracks")
            }

            # Remove stale entries no longer on disk or outside watched dirs
            stale = [p for p in existing if p not in discovered]
            if stale:
                conn.executemany("DELETE FROM tracks WHERE path = ?", [(p,) for p in stale])
                removed = len(stale)

            # Probe new or modified files
            to_probe = []
            for path_str, sig in discovered.items():
                if force or path_str not in existing or existing[path_str] != sig:
                    to_probe.append(path_str)

            for path_str in to_probe:
                try:
                    info = probe_audio_file(path_str)
                    self._upsert_track(conn, info)
                    if path_str in existing:
                        updated += 1
                    else:
                        added += 1
                except Exception:
                    continue

            conn.commit()

        return {
            "total": len(discovered),
            "added": added,
            "updated": updated,
            "removed": removed,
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

    def get_library_snapshot(self, watched_dirs: list[str]) -> dict[str, Any]:
        """Return tracks + rich aggregated Albums, Artists, Folders, and library stats."""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM tracks ORDER BY added_at DESC, album COLLATE NOCASE ASC, disc_number ASC, track_number ASC, title COLLATE NOCASE ASC"
            ).fetchall()

        tracks = [self._row_to_dict(r) for r in rows]

        # Build Albums
        album_groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        for t in tracks:
            key = ((t["album"] or "Unknown Album").strip().lower(), (t["album_artist"] or t["artist"] or "Unknown Artist").strip().lower())
            album_groups[key].append(t)

        albums = []
        for (_alb_k, _art_k), items in album_groups.items():
            items_sorted = sorted(
                items,
                key=lambda x: (x["disc_number"] or 1, x["track_number"] or 9999, x["title"].lower()),
            )
            first = items_sorted[0]
            artwork = next((x["artwork_url"] for x in items_sorted if x["artwork_url"]), None)
            years = [x["year"] for x in items_sorted if x["year"]]
            genres = [x["genre"] for x in items_sorted if x["genre"]]
            exts = sorted({x["ext"].upper() for x in items_sorted})
            albums.append(
                {
                    "id": hashlib.sha1(f"{first['album']}::{first['album_artist']}".lower().encode()).hexdigest()[:14],
                    "name": first["album"] or "Unknown Album",
                    "artist": first["album_artist"] or first["artist"] or "Unknown Artist",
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

        # Build Artists
        artist_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for t in tracks:
            key = (t["artist"] or "Unknown Artist").strip().lower()
            artist_groups[key].append(t)

        artists = []
        for _art_k, items in artist_groups.items():
            first = items[0]
            artwork = next((x["artwork_url"] for x in items if x["artwork_url"]), None)
            distinct_albums = sorted({x["album"] for x in items if x["album"]})
            artists.append(
                {
                    "id": hashlib.sha1((first["artist"] or "Unknown Artist").lower().encode()).hexdigest()[:14],
                    "name": first["artist"] or "Unknown Artist",
                    "track_count": len(items),
                    "album_count": len(distinct_albums),
                    "albums": distinct_albums,
                    "total_duration": round(sum(x["duration"] for x in items), 1),
                    "artwork_url": artwork,
                    "track_ids": [x["id"] for x in items],
                }
            )
        artists.sort(key=lambda a: (-a["track_count"], a["name"].lower()))

        # Folders summary
        folder_counts: dict[str, int] = defaultdict(int)
        for t in tracks:
            folder_counts[t["folder"]] += 1
        folders = [
            {"path": p, "name": Path(p).name or p, "track_count": c}
            for p, c in sorted(folder_counts.items(), key=lambda kv: (-kv[1], kv[0].lower()))
        ]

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

        return {
            "tracks": tracks,
            "albums": albums,
            "artists": artists,
            "folders": folders,
            "watched_dirs": watched_dirs,
            "stats": {
                "track_count": len(tracks),
                "album_count": len(albums),
                "artist_count": len(artists),
                "total_size": total_size,
                "total_duration": round(total_duration, 1),
                "needs_metadata": needs_metadata,
                "incompatible_count": incompatible_count,
                "lossless_count": lossless_count,
                "scanned_at": int(time.time()),
            },
        }

    def update_track(
        self,
        track_id: str,
        tags: dict[str, Any],
        artwork_url: str | None = None,
        artwork_base64: str | None = None,
    ) -> dict[str, Any]:
        track = self.get_track(track_id)
        if not track:
            raise FileNotFoundError("Track not found in index")
        updated = write_track_metadata(
            track["path"],
            tags=tags,
            artwork_url=artwork_url,
            artwork_base64=artwork_base64,
        )
        with self._lock, self._connect() as conn:
            tid = self._upsert_track(conn, updated)
            conn.commit()
        return self.get_track(tid) or updated

    def batch_update_tracks(
        self,
        track_ids: list[str],
        tags: dict[str, Any],
        artwork_url: str | None = None,
        artwork_base64: str | None = None,
    ) -> dict[str, Any]:
        updated_tracks = []
        errors = []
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
                )
                updated_tracks.append(res)
            except Exception as exc:
                errors.append({"id": tid, "error": str(exc)})
        return {"updated": updated_tracks, "errors": errors}

    def convert_track(self, track_id: str, target_format: str, keep_original: bool = True) -> dict[str, Any]:
        track = self.get_track(track_id)
        if not track:
            raise FileNotFoundError("Track not found")
        new_path = convert_audio_file(track["path"], target_format, keep_original=keep_original)
        if not keep_original:
            with self._lock, self._connect() as conn:
                conn.execute("DELETE FROM tracks WHERE id = ?", (track_id,))
                conn.commit()
        indexed = self.index_single_file(new_path)
        return indexed or {"path": str(new_path)}

    def organize_tracks(self, base_dir: str, track_ids: list[str] | None = None) -> dict[str, Any]:
        """Organize tracks into <base_dir>/<Artist>/<Album>/<Track>."""
        base = Path(base_dir).expanduser()
        base.mkdir(parents=True, exist_ok=True)
        with self._lock, self._connect() as conn:
            if track_ids:
                placeholders = ",".join("?" for _ in track_ids)
                rows = conn.execute(f"SELECT * FROM tracks WHERE id IN ({placeholders})", track_ids).fetchall()
            else:
                rows = conn.execute("SELECT * FROM tracks").fetchall()

        moved = 0
        skipped = 0
        errors = []

        for row in rows:
            src = Path(row["path"])
            if not src.exists():
                skipped += 1
                continue
            artist_dir = sanitize_filename(row["album_artist"] or row["artist"] or "Unknown Artist")
            album_dir = sanitize_filename(row["album"] or "Singles")
            title_stem = sanitize_filename(row["title"] or src.stem)
            if row["track_number"]:
                fname = f"{int(row['track_number']):02d} - {title_stem}{src.suffix.lower()}"
            else:
                fname = f"{title_stem}{src.suffix.lower()}"

            dst_dir = base / artist_dir / album_dir
            dst_dir.mkdir(parents=True, exist_ok=True)
            dst = dst_dir / fname

            if dst.resolve() == src.resolve():
                skipped += 1
                continue
            if dst.exists():
                dst = dst_dir / f"{dst.stem} ({row['id'][:4]}){dst.suffix}"

            try:
                shutil.move(str(src), str(dst))
                with self._lock, self._connect() as conn:
                    conn.execute("DELETE FROM tracks WHERE id = ?", (row["id"],))
                    conn.commit()
                self.index_single_file(dst)
                moved += 1
            except Exception as exc:
                errors.append({"path": str(src), "error": str(exc)})

        return {"moved": moved, "skipped": skipped, "errors": errors}

    def delete_track(self, track_id: str) -> dict[str, Any]:
        """Safely move a track to macOS Trash and remove it from the index."""
        track = self.get_track(track_id)
        if not track:
            raise FileNotFoundError("Track not found")
        src = Path(track["path"])
        if src.exists():
            # Move to macOS Trash cleanly via ~/.Trash
            trash_dir = Path.home() / ".Trash"
            trash_dir.mkdir(exist_ok=True)
            dst = trash_dir / src.name
            counter = 2
            while dst.exists():
                dst = trash_dir / f"{src.stem} ({counter}){src.suffix}"
                counter += 1
            shutil.move(str(src), str(dst))

        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM tracks WHERE id = ?", (track_id,))
            conn.commit()
        return {"deleted": track_id, "trashed": True}

    def reveal_in_finder(self, track_id: str) -> bool:
        track = self.get_track(track_id)
        if not track:
            return False
        path = Path(track["path"])
        if not path.exists():
            return False
        subprocess.Popen(["open", "-R", str(path)])
        return True

    def get_artwork_file(self, track_id: str) -> Path | None:
        track = self.get_track(track_id)
        if not track:
            return None
        return extract_embedded_artwork(track["path"], track["id"], track["mtime_ns"])
