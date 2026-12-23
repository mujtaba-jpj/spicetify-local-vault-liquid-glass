#!/usr/bin/env python3
"""Spicetify Local Vault Companion HTTP Server (zero third-party dependencies)."""

from __future__ import annotations

import json
import mimetypes
import os
import re
import signal
import subprocess
import sys
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

# Ensure sibling modules import cleanly regardless of CWD
sys.path.insert(0, str(Path(__file__).resolve().parent))

from config import load_config, save_config
from library_index import LibraryIndex
from media_engine import (
    DownloadManager,
    delete_staging_batch,
    detect_tool_versions,
    get_artist_portrait_path,
    get_staged_artwork,
    probe_url,
    save_artist_portrait,
    stage_uploaded_audio,
)
from metadata_ai import (
    analyze_tracks,
    resolve_active_provider,
    search_artist_portraits,
    search_ranked_artwork,
    test_ai_connection,
)

INDEX = LibraryIndex()


def _on_download_complete(file_path: str) -> None:
    try:
        info = INDEX.index_single_file(file_path)
        if info and info.get("id"):
            INDEX.sync_track_to_album_artwork(info["id"])
    except Exception as exc:
        print(f"[LocalVault] Failed to index downloaded file {file_path}: {exc}", flush=True)


DOWNLOADS = DownloadManager(on_complete=_on_download_complete, max_workers=2)
TOOL_VERSIONS = detect_tool_versions()
PLAYBACK_LOGS: list[dict[str, Any]] = []
_LOG_LOCK = threading.Lock()


def pick_macos_folder(prompt: str = "Choose Spotify Local Files folder") -> str | None:
    """Open a native macOS folder picker dialog via osascript."""
    script = f'POSIX path of (choose folder with prompt "{prompt}")'
    try:
        proc = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=120)
        if proc.returncode == 0 and proc.stdout.strip():
            return proc.stdout.strip().rstrip("/")
    except Exception:
        pass
    return None


class LocalVaultHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 30

    def log_message(self, fmt: str, *args: Any) -> None:
        # Compact structured logging (lock avoids buffered stdout contention across threads)
        with _LOG_LOCK:
            try:
                sys.stdout.write(f"[LocalVault] {self.command} {self.path} -> {fmt % args}\n")
                sys.stdout.flush()
            except Exception:
                pass

    def log_error(self, fmt: str, *args: Any) -> None:
        # Quietly close idle HTTP/1.1 keep-alive connections without log spam
        if args and isinstance(args[0], TimeoutError):
            return
        if "Request timed out" in fmt:
            return
        self.log_message(fmt, *args)

    def _cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
        self.send_header(
            "Access-Control-Allow-Headers",
            "Content-Type, Authorization, X-Requested-With, X-Filename, X-Batch-Id, X-Relative-Path",
        )
        # Crucial for Chromium/Spotify CEF Private Network Access
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send_json(self, data: Any, status: int = HTTPStatus.OK) -> None:
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(raw)

    def _send_error_json(self, message: str, status: int = HTTPStatus.BAD_REQUEST) -> None:
        self._send_json({"ok": False, "error": message}, status=status)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > 25 * 1024 * 1024:
            raise ValueError("Payload too large (max 25MB)")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self._cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)

        try:
            if path == "/api/health":
                cfg = load_config()
                self._send_json(
                    {
                        "ok": True,
                        "service": "spicetify-local-vault",
                        "version": "1.0.0",
                        "tools": TOOL_VERSIONS,
                        "download_dir": cfg["download_dir"],
                        "watched_dirs": cfg["watched_dirs"],
                    }
                )
                return

            if path == "/api/config":
                self._send_json({"ok": True, "config": load_config()})
                return

            if path == "/api/ai/status":
                cfg = load_config()
                self._send_json({"ok": True, "status": resolve_active_provider(cfg)})
                return

            if path == "/api/aliases":
                cfg = load_config()
                self._send_json({"ok": True, "artist_aliases": cfg.get("artist_aliases") or {}})
                return

            if path == "/api/debug/playback":
                self._send_json({"ok": True, "events": PLAYBACK_LOGS[-30:]})
                return

            if path == "/api/artwork/search":
                q = (query.get("q", [""])[0] or "").strip()
                title = (query.get("title", [""])[0] or "").strip()
                artist = (query.get("artist", [""])[0] or "").strip()
                album = (query.get("album", [""])[0] or "").strip()
                release_type = (query.get("release_type", ["unreleased"])[0] or "unreleased").strip().lower()
                manual = query.get("manual", ["0"])[0] == "1"
                limit = min(12, max(1, int(query.get("limit", ["8"])[0] or 8)))
                items = (
                    search_ranked_artwork(
                        title=title,
                        artist=artist,
                        album=album,
                        queries=[q] if q else None,
                        release_type=release_type,
                        limit=limit,
                        manual=manual,
                    )
                    if (q or title or album)
                    else []
                )
                self._send_json({"ok": True, "results": items})
                return

            if path == "/api/artists/portrait-search":
                name = (query.get("name", [""])[0] or "").strip()
                q = (query.get("q", [""])[0] or "").strip()
                limit = min(10, max(1, int(query.get("limit", ["6"])[0] or 6)))
                items = search_artist_portraits(name, query_override=q, limit=limit, include_web=True) if (name or q) else []
                self._send_json({"ok": True, "results": items})
                return

            if path.startswith("/api/artist-artwork/"):
                artist_name = unquote(path[len("/api/artist-artwork/"):]).strip()
                if not artist_name or artist_name.lower() == "unknown artist":
                    self.send_response(HTTPStatus.NOT_FOUND)
                    self._cors_headers()
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                pfile = get_artist_portrait_path(artist_name)
                if not pfile.exists() or pfile.stat().st_size == 0:
                    cands = search_artist_portraits(artist_name, limit=3, include_web=False)
                    for c in cands:
                        saved = save_artist_portrait(
                            artist_name,
                            artwork_url=c.get("url"),
                            fallback_artwork_url=c.get("thumb"),
                            reject_blank=True,
                        )
                        if saved and saved.exists():
                            pfile = saved
                            INDEX._invalidate_cache()
                            break
                if not pfile.exists() or pfile.stat().st_size == 0:
                    self.send_response(HTTPStatus.NOT_FOUND)
                    self._cors_headers()
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                st_p = pfile.stat()
                etag = f'"artist-{pfile.name}-{st_p.st_mtime_ns}"'
                if self.headers.get("If-None-Match") == etag:
                    self.send_response(HTTPStatus.NOT_MODIFIED)
                    self._cors_headers()
                    self.send_header("ETag", etag)
                    self.send_header("Cache-Control", "public, max-age=604800")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                data = pfile.read_bytes()
                self.send_response(HTTPStatus.OK)
                self._cors_headers()
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "public, max-age=604800")
                self.end_headers()
                self.wfile.write(data)
                return

            if path == "/api/downloads":
                self._send_json({"ok": True, "jobs": DOWNLOADS.list_jobs()})
                return

            if path == "/api/library":
                cfg = load_config()
                if query.get("scan", ["0"])[0] == "1":
                    INDEX.scan_directories(cfg["watched_dirs"], force=False)
                snap = INDEX.get_library_snapshot(cfg["watched_dirs"], aliases=cfg.get("artist_aliases"))
                self._send_json({"ok": True, **snap})
                return

            if path.startswith("/api/import/artwork/"):
                rest = path[len("/api/import/artwork/"):]
                parts = rest.split("/", 1)
                if len(parts) != 2:
                    self._send_error_json("Invalid artwork path", HTTPStatus.NOT_FOUND)
                    return
                art_path = get_staged_artwork(unquote(parts[0]), unquote(parts[1]))
                if not art_path or not art_path.exists():
                    self.send_response(HTTPStatus.NOT_FOUND)
                    self._cors_headers()
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                data = art_path.read_bytes()
                self.send_response(HTTPStatus.OK)
                self._cors_headers()
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(data)
                return

            if path.startswith("/api/artwork/"):
                track_id = unquote(path[len("/api/artwork/"):])
                track = INDEX.get_track(track_id)
                etag = f'"{track_id}-{track["mtime_ns"]}"' if track else None
                if etag and self.headers.get("If-None-Match") == etag:
                    self.send_response(HTTPStatus.NOT_MODIFIED)
                    self._cors_headers()
                    self.send_header("ETag", etag)
                    self.send_header("Cache-Control", "public, max-age=604800, immutable")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                art_path = INDEX.get_artwork_file(track_id)
                if not art_path or not art_path.exists():
                    self.send_response(HTTPStatus.NOT_FOUND)
                    self._cors_headers()
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                data = art_path.read_bytes()
                ctype = mimetypes.guess_type(str(art_path))[0] or "image/jpeg"
                self.send_response(HTTPStatus.OK)
                self._cors_headers()
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                if etag:
                    self.send_header("ETag", etag)
                self.send_header("Cache-Control", "public, max-age=604800, immutable")
                self.end_headers()
                self.wfile.write(data)
                return

            if path.startswith("/api/stream/"):
                track_id = unquote(path[len("/api/stream/"):])
                self._serve_audio_stream(track_id)
                return

            self._send_error_json("Not found", HTTPStatus.NOT_FOUND)
        except Exception as exc:
            self._send_error_json(str(exc), HTTPStatus.INTERNAL_SERVER_ERROR)

    def _serve_audio_stream(self, track_id: str) -> None:
        track = INDEX.get_track(track_id)
        if not track:
            self._send_error_json("Track not found", HTTPStatus.NOT_FOUND)
            return
        file_path = Path(track["path"])
        if not file_path.exists():
            self._send_error_json("Audio file missing on disk", HTTPStatus.NOT_FOUND)
            return

        file_size = file_path.stat().st_size
        ctype = mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"
        if file_path.suffix.lower() == ".m4a":
            ctype = "audio/mp4"
        elif file_path.suffix.lower() == ".flac":
            ctype = "audio/flac"
        elif file_path.suffix.lower() == ".opus":
            ctype = "audio/ogg"

        range_header = self.headers.get("Range")
        start = 0
        end = file_size - 1
        status = HTTPStatus.OK

        if range_header:
            match = re.match(r"bytes=(\d*)-(\d*)", range_header)
            if match:
                if match.group(1):
                    start = int(match.group(1))
                if match.group(2):
                    end = min(int(match.group(2)), file_size - 1)
                if start >= file_size:
                    self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                    self._cors_headers()
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = HTTPStatus.PARTIAL_CONTENT

        length = end - start + 1
        self.send_response(status)
        self._cors_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if status == HTTPStatus.PARTIAL_CONTENT:
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
        self.end_headers()

        try:
            with file_path.open("rb") as fh:
                fh.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fh.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)

        try:
            # Raw binary audio upload endpoint (must run before JSON body parsing)
            if path == "/api/import/stage":
                length = int(self.headers.get("Content-Length") or 0)
                filename = unquote(
                    query.get("filename", [""])[0] or self.headers.get("X-Filename") or ""
                ).strip()
                batch_id = unquote(
                    query.get("batch_id", [""])[0] or self.headers.get("X-Batch-Id") or ""
                ).strip() or None
                rel_path = unquote(
                    query.get("rel_path", [""])[0] or self.headers.get("X-Relative-Path") or ""
                ).strip()
                item = stage_uploaded_audio(
                    raw_stream=self.rfile,
                    content_length=length,
                    filename=filename,
                    batch_id=batch_id,
                    rel_path=rel_path,
                )
                self._send_json({"ok": True, "batch_id": item["batch_id"], "item": item})
                return

            body = self._read_json_body()

            if path == "/api/import/commit":
                cfg = load_config()
                batch_id = str(body.get("batch_id") or "").strip()
                items = body.get("items") or []
                format_choice = str(body.get("format_choice") or "keep_original").strip()
                if not batch_id or not isinstance(items, list) or not items:
                    raise ValueError("batch_id and at least one staged item are required")
                res = INDEX.commit_staged_import(
                    batch_id=batch_id,
                    items=items,
                    format_choice=format_choice,
                    cfg=cfg,
                )
                self._send_json({"ok": True, **res})
                return

            if path == "/api/config":
                updated = save_config(body)
                INDEX.scan_directories(updated["watched_dirs"], force=False)
                self._send_json({"ok": True, "config": updated})
                return

            if path == "/api/pick-folder":
                folder = pick_macos_folder(body.get("prompt") or "Choose Spotify Local Files folder")
                self._send_json({"ok": True, "path": folder})
                return

            if path == "/api/probe":
                cfg = load_config()
                url = body.get("url", "")
                result = probe_url(url, clean_titles=bool(cfg.get("clean_titles", True)))
                self._send_json({"ok": True, "probe": result})
                return

            if path == "/api/download":
                cfg = load_config()
                items = body.get("items")
                if isinstance(items, list) and items:
                    jobs = [DOWNLOADS.enqueue(item, cfg).to_dict() for item in items]
                    self._send_json({"ok": True, "jobs": jobs})
                else:
                    job = DOWNLOADS.enqueue(body, cfg).to_dict()
                    self._send_json({"ok": True, "job": job, "jobs": [job]})
                return

            if path.startswith("/api/downloads/") and path.endswith("/cancel"):
                job_id = unquote(path[len("/api/downloads/") : -len("/cancel")])
                ok = DOWNLOADS.cancel(job_id)
                self._send_json({"ok": ok})
                return

            if path.startswith("/api/downloads/") and path.endswith("/retry"):
                job_id = unquote(path[len("/api/downloads/") : -len("/retry")])
                cfg = load_config()
                job = DOWNLOADS.retry(job_id, cfg)
                self._send_json({"ok": True, "job": job.to_dict()})
                return

            if path == "/api/library/scan":
                cfg = load_config()
                force = bool(body.get("force", False))
                summary = INDEX.scan_directories(cfg["watched_dirs"], force=force)
                snap = INDEX.get_library_snapshot(cfg["watched_dirs"], aliases=cfg.get("artist_aliases"))
                self._send_json({"ok": True, "scan": summary, **snap})
                return

            if path == "/api/tracks/batch-edit":
                track_ids = body.get("track_ids") or []
                tags = body.get("tags") or {}
                res = INDEX.batch_update_tracks(
                    track_ids,
                    tags=tags,
                    artwork_url=body.get("artwork_url"),
                    artwork_base64=body.get("artwork_base64"),
                    fallback_artwork_url=body.get("fallback_artwork_url"),
                )
                self._send_json({"ok": True, **res})
                return

            if path == "/api/tracks/organize":
                cfg = load_config()
                base_dir = body.get("base_dir") or cfg["download_dir"]
                track_ids = body.get("track_ids")
                res = INDEX.organize_tracks(base_dir, track_ids=track_ids)
                self._send_json({"ok": True, **res})
                return

            if path == "/api/ai/test":
                cfg = load_config()
                # Allow testing unsaved settings from the modal
                test_cfg = dict(cfg)
                for k in ("ai_provider", "ai_api_key", "ai_model", "ollama_url"):
                    if k in body:
                        test_cfg[k] = body[k]
                res = test_ai_connection(test_cfg)
                self._send_json(res)
                return

            if path == "/api/metadata/analyze":
                cfg = load_config()
                snap = INDEX.get_library_snapshot(cfg["watched_dirs"], aliases=cfg.get("artist_aliases"))
                all_tracks = snap["tracks"]
                req_ids = body.get("track_ids")
                mode = (body.get("mode") or "selected").lower()
                if isinstance(req_ids, list) and req_ids:
                    id_set = set(req_ids)
                    targets = [t for t in all_tracks if t["id"] in id_set]
                elif mode == "needs_meta":
                    targets = [
                        t
                        for t in all_tracks
                        if t["artist"] in {"", "Unknown Artist"}
                        or t["album"] in {"", "Unknown Album"}
                        or not t["has_artwork"]
                    ]
                elif mode == "all":
                    targets = list(all_tracks)
                else:
                    targets = []

                res = analyze_tracks(
                    target_tracks=targets,
                    all_tracks=all_tracks,
                    cfg=cfg,
                    use_ai=bool(body.get("use_ai", True)),
                    use_music_db=bool(body.get("use_music_db", True)),
                    fetch_artwork=body.get("fetch_artwork"),
                    user_hint=str(body.get("user_hint") or ""),
                    track_hints=body.get("track_hints") if isinstance(body.get("track_hints"), dict) else None,
                )
                self._send_json({"ok": True, **res})
                return

            if path == "/api/metadata/apply":
                items = body.get("items") or []
                res = INDEX.apply_metadata_edits(items)
                new_aliases = body.get("save_aliases") or []
                if isinstance(new_aliases, list) and new_aliases:
                    cfg = load_config()
                    aliases = dict(cfg.get("artist_aliases") or {})
                    for al in new_aliases:
                        a_from = str(al.get("alias") or "").strip().lower()
                        a_to = str(al.get("canonical") or "").strip()
                        if a_from and a_to:
                            aliases[a_from] = a_to
                    save_config({"artist_aliases": aliases})
                self._send_json({"ok": True, **res})
                return

            if path == "/api/artists/merge":
                sources = body.get("source_artists") or []
                target = body.get("target_artist") or ""
                save_alias = bool(body.get("save_alias", True))
                res = INDEX.merge_artists(sources, target, save_alias=save_alias)
                self._send_json({"ok": True, **res})
                return

            if path == "/api/artists/portrait":
                artist_name = (body.get("artist") or "").strip()
                if not artist_name:
                    raise ValueError("artist name is required")
                saved = save_artist_portrait(
                    artist_name,
                    artwork_url=body.get("artwork_url"),
                    artwork_base64=body.get("artwork_base64"),
                    fallback_artwork_url=body.get("fallback_artwork_url"),
                )
                if not saved:
                    raise RuntimeError("Could not download or decode artist portrait image")
                INDEX._invalidate_cache()
                self._send_json({"ok": True, "artist": artist_name})
                return

            if path == "/api/albums/merge":
                track_ids = body.get("track_ids") or []
                target_album = body.get("target_album") or ""
                target_artist = body.get("target_artist") or ""
                res = INDEX.merge_albums(track_ids, target_album=target_album, target_artist=target_artist)
                self._send_json({"ok": True, **res})
                return

            if path == "/api/aliases":
                aliases = body.get("artist_aliases")
                if not isinstance(aliases, dict):
                    raise ValueError("artist_aliases dict required")
                updated = save_config({"artist_aliases": aliases})
                self._send_json({"ok": True, "artist_aliases": updated.get("artist_aliases") or {}})
                return

            if path == "/api/debug/playback":
                PLAYBACK_LOGS.append(body)
                if len(PLAYBACK_LOGS) > 60:
                    del PLAYBACK_LOGS[:-60]
                self._send_json({"ok": True})
                return

            if path.startswith("/api/tracks/") and path.endswith("/convert"):
                track_id = unquote(path[len("/api/tracks/") : -len("/convert")])
                target_fmt = body.get("format") or "m4a"
                keep_orig = bool(body.get("keep_original", True))
                res = INDEX.convert_track(track_id, target_fmt, keep_original=keep_orig)
                self._send_json({"ok": True, "track": res})
                return

            if path.startswith("/api/tracks/") and path.endswith("/reveal"):
                track_id = unquote(path[len("/api/tracks/") : -len("/reveal")])
                ok = INDEX.reveal_in_finder(track_id)
                self._send_json({"ok": ok})
                return

            self._send_error_json("Not found", HTTPStatus.NOT_FOUND)
        except Exception as exc:
            self._send_error_json(str(exc), HTTPStatus.BAD_REQUEST)

    def do_PATCH(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        try:
            body = self._read_json_body()
            if path.startswith("/api/tracks/"):
                track_id = unquote(path[len("/api/tracks/"):])
                tags = body.get("tags") if "tags" in body else body
                updated = INDEX.update_track(
                    track_id,
                    tags=tags,
                    artwork_url=body.get("artwork_url"),
                    artwork_base64=body.get("artwork_base64"),
                    fallback_artwork_url=body.get("fallback_artwork_url"),
                )
                self._send_json({"ok": True, "track": updated})
                return
            self._send_error_json("Not found", HTTPStatus.NOT_FOUND)
        except Exception as exc:
            self._send_error_json(str(exc), HTTPStatus.BAD_REQUEST)

    def do_DELETE(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        try:
            if path.startswith("/api/import/stage/"):
                batch_id = unquote(path[len("/api/import/stage/"):]).strip()
                ok = delete_staging_batch(batch_id)
                self._send_json({"ok": ok})
                return

            if path.startswith("/api/downloads/"):
                job_id = unquote(path[len("/api/downloads/"):])
                ok = DOWNLOADS.remove(job_id)
                self._send_json({"ok": ok})
                return

            if path.startswith("/api/tracks/"):
                track_id = unquote(path[len("/api/tracks/"):])
                res = INDEX.delete_track(track_id)
                self._send_json({"ok": True, **res})
                return

            self._send_error_json("Not found", HTTPStatus.NOT_FOUND)
        except Exception as exc:
            self._send_error_json(str(exc), HTTPStatus.BAD_REQUEST)


class QuietThreadingHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc_type = sys.exc_info()[0]
        if exc_type in (ConnectionResetError, BrokenPipeError, ConnectionAbortedError, TimeoutError):
            return
        super().handle_error(request, client_address)


def main() -> None:
    cfg = load_config()
    host = os.environ.get("LOCAL_VAULT_HOST", cfg.get("host", "127.0.0.1"))
    port = int(os.environ.get("LOCAL_VAULT_PORT", cfg.get("port", 48721)))

    # Initial background scan + artwork cache pre-warm so server starts instantaneously
    def _initial_scan() -> None:
        try:
            stats = INDEX.scan_directories(cfg["watched_dirs"], force=False)
            print(f"[LocalVault] Initial scan complete: {stats}", flush=True)
            art_sync = INDEX.sync_all_albums_artwork(only_missing=True)
            if art_sync.get("synced_tracks"):
                print(f"[LocalVault] Synced missing album artwork: {art_sync}", flush=True)
            INDEX.warm_artwork_cache(max_items=80)
        except Exception as exc:
            print(f"[LocalVault] Initial scan error: {exc}", flush=True)

    threading.Thread(target=_initial_scan, daemon=True).start()

    server = QuietThreadingHTTPServer((host, port), LocalVaultHandler)
    print(f"[LocalVault] Companion listening on http://{host}:{port}", flush=True)
    print(f"[LocalVault] Download dir: {cfg['download_dir']}", flush=True)
    print(f"[LocalVault] Tools: {TOOL_VERSIONS}", flush=True)

    def _shutdown(_sig: int, _frame: Any) -> None:
        # Never write to stdout inside a signal handler (avoids _enter_buffered_busy fatal error)
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    try:
        server.serve_forever()
    finally:
        server.server_close()
        with _LOG_LOCK:
            try:
                sys.stdout.write("[LocalVault] Shutdown complete.\n")
                sys.stdout.flush()
            except Exception:
                pass


if __name__ == "__main__":
    main()
