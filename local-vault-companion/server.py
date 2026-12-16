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
from media_engine import DownloadManager, detect_tool_versions, probe_url

INDEX = LibraryIndex()


def _on_download_complete(file_path: str) -> None:
    try:
        INDEX.index_single_file(file_path)
    except Exception as exc:
        print(f"[LocalVault] Failed to index downloaded file {file_path}: {exc}", flush=True)


DOWNLOADS = DownloadManager(on_complete=_on_download_complete, max_workers=2)
TOOL_VERSIONS = detect_tool_versions()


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

    def log_message(self, fmt: str, *args: Any) -> None:
        # Compact structured logging
        sys.stdout.write(f"[LocalVault] {self.command} {self.path} -> {fmt % args}\n")
        sys.stdout.flush()

    def _cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With")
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

            if path == "/api/downloads":
                self._send_json({"ok": True, "jobs": DOWNLOADS.list_jobs()})
                return

            if path == "/api/library":
                cfg = load_config()
                if query.get("scan", ["0"])[0] == "1":
                    INDEX.scan_directories(cfg["watched_dirs"], force=False)
                snap = INDEX.get_library_snapshot(cfg["watched_dirs"])
                self._send_json({"ok": True, **snap})
                return

            if path.startswith("/api/artwork/"):
                track_id = unquote(path[len("/api/artwork/"):])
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
                self.send_header("Cache-Control", "public, max-age=86400")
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

        try:
            body = self._read_json_body()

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

            if path == "/api/library/scan":
                cfg = load_config()
                force = bool(body.get("force", False))
                summary = INDEX.scan_directories(cfg["watched_dirs"], force=force)
                snap = INDEX.get_library_snapshot(cfg["watched_dirs"])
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


def main() -> None:
    cfg = load_config()
    host = os.environ.get("LOCAL_VAULT_HOST", cfg.get("host", "127.0.0.1"))
    port = int(os.environ.get("LOCAL_VAULT_PORT", cfg.get("port", 48721)))

    # Initial background scan so server starts instantaneously
    def _initial_scan() -> None:
        try:
            stats = INDEX.scan_directories(cfg["watched_dirs"], force=False)
            print(f"[LocalVault] Initial scan complete: {stats}", flush=True)
        except Exception as exc:
            print(f"[LocalVault] Initial scan error: {exc}", flush=True)

    threading.Thread(target=_initial_scan, daemon=True).start()

    server = ThreadingHTTPServer((host, port), LocalVaultHandler)
    print(f"[LocalVault] Companion listening on http://{host}:{port}", flush=True)
    print(f"[LocalVault] Download dir: {cfg['download_dir']}", flush=True)
    print(f"[LocalVault] Tools: {TOOL_VERSIONS}", flush=True)

    def _shutdown(_sig: int, _frame: Any) -> None:
        print("\n[LocalVault] Shutting down…", flush=True)
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)

    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
