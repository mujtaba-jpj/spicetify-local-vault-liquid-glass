"""Automated storage, caching, database, and HTTP API tests for Local Vault Companion.

Runs completely isolated inside temporary directories so the user's live
~/.config/spicetify-local-vault/ state and music library are never touched.
"""

from __future__ import annotations

import base64
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

COMPANION_DIR = Path(__file__).resolve().parent.parent / "local-vault-companion"
sys.path.insert(0, str(COMPANION_DIR))

import config as lv_config  # noqa: E402
import library_index as lv_index  # noqa: E402
import media_engine as lv_media  # noqa: E402
import metadata_ai as lv_ai  # noqa: E402
import platform_utils as lv_platform  # noqa: E402
import server as lv_server  # noqa: E402

HAS_FFMPEG = bool(lv_platform.resolve_tool("ffmpeg") and lv_platform.resolve_tool("ffprobe"))
FFMPEG_SKIP_REASON = "Requires ffmpeg and ffprobe installed on PATH or standard package manager directories"


def _make_jpeg(path: Path, width: int = 1000, height: int = 1000, solid_black: bool = False) -> Path:
    src = f"color=c=black:s={width}x{height}" if solid_black else f"testsrc2=size={width}x{height}:duration=1"
    cmd = [
        lv_media.FFMPEG_BIN,
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        src,
        "-frames:v",
        "1",
        "-q:v",
        "2",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
    assert proc.returncode == 0 and path.exists(), f"ffmpeg image gen failed: {proc.stderr}"
    return path


def _make_audio(
    path: Path,
    *,
    title: str = "Track",
    artist: str = "Test Artist",
    album: str = "Test Album",
    cover_jpeg: Path | None = None,
) -> Path:
    ext = path.suffix.lower()
    cmd = [
        lv_media.FFMPEG_BIN,
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1",
    ]
    if cover_jpeg is not None and ext in {".m4a", ".mp3"}:
        cmd += ["-i", str(cover_jpeg), "-map", "0:a", "-map", "1:v", "-c:v", "mjpeg", "-disposition:v:0", "attached_pic"]
    else:
        cmd += ["-map", "0:a"]
    if ext == ".m4a":
        cmd += ["-c:a", "aac", "-b:a", "128k"]
    elif ext == ".mp3":
        cmd += ["-c:a", "libmp3lame", "-b:a", "128k", "-id3v2_version", "3"]
    elif ext == ".wav":
        cmd += ["-c:a", "pcm_s16le"]
    cmd += [
        "-metadata", f"title={title}",
        "-metadata", f"artist={artist}",
        "-metadata", f"album={album}",
        "-metadata", f"album_artist={artist}",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20)
    assert proc.returncode == 0 and path.exists(), f"ffmpeg audio gen failed: {proc.stderr}"
    return path


def _probe_image_dims(path: Path) -> tuple[int, int]:
    cmd = [
        lv_media.FFPROBE_BIN,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height",
        "-of",
        "csv=p=0:s=x",
        str(path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
    assert proc.returncode == 0, f"ffprobe failed: {proc.stderr}"
    w_str, h_str = proc.stdout.strip().splitlines()[0].split("x")
    return int(w_str), int(h_str)


class IsolatedVaultTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="lv_test_")
        self.root = Path(self.tmp.name)
        self.cfg_dir = self.root / "cfg"
        self.art_dir = self.cfg_dir / "art-cache"
        self.staging_dir = self.cfg_dir / "staging"
        self.logs_dir = self.cfg_dir / "logs"
        self.db_file = self.cfg_dir / "library.db"
        self.cfg_file = self.cfg_dir / "config.json"
        self.meta_cache_file = self.cfg_dir / "metadata-cache.json"
        self.music_dir = self.root / "music"
        for d in (self.cfg_dir, self.art_dir, self.staging_dir, self.logs_dir, self.music_dir):
            d.mkdir(parents=True, exist_ok=True)

        self.test_cfg = {
            "download_dir": str(self.music_dir),
            "watched_dirs": [str(self.music_dir)],
            "default_format": "best_spotify",
            "artist_aliases": {},
            "organize_by_artist_album": True,
            "embed_artwork": True,
            "embed_metadata": True,
            "clean_titles": True,
            "auto_fetch_artwork": False,
        }
        self.cfg_file.write_text(json.dumps(self.test_cfg), encoding="utf-8")

        self.patchers = [
            mock.patch.object(lv_config, "CONFIG_DIR", self.cfg_dir),
            mock.patch.object(lv_config, "CONFIG_FILE", self.cfg_file),
            mock.patch.object(lv_config, "ART_CACHE_DIR", self.art_dir),
            mock.patch.object(lv_config, "DB_FILE", self.db_file),
            mock.patch.object(lv_media, "CONFIG_DIR", self.cfg_dir),
            mock.patch.object(lv_media, "ART_CACHE_DIR", self.art_dir),
            mock.patch.object(lv_media, "STAGING_DIR", self.staging_dir),
            mock.patch.object(lv_index, "CONFIG_DIR", self.cfg_dir),
            mock.patch.object(lv_index, "CONFIG_FILE", self.cfg_file),
            mock.patch.object(lv_index, "ART_CACHE_DIR", self.art_dir),
            mock.patch.object(lv_index, "STAGING_DIR", self.staging_dir),
            mock.patch.object(lv_index, "DB_FILE", self.db_file),
            mock.patch.object(lv_index, "METADATA_CACHE_FILE", self.meta_cache_file),
            mock.patch.object(lv_ai, "CONFIG_DIR", self.cfg_dir),
            mock.patch.object(lv_ai, "METADATA_CACHE_FILE", self.meta_cache_file),
            mock.patch.object(lv_server, "CONFIG_DIR", self.cfg_dir),
            mock.patch.object(lv_server, "LOGS_DIR", self.logs_dir),
            mock.patch.object(lv_index, "load_config", return_value=self.test_cfg),
            mock.patch.object(lv_server, "load_config", return_value=self.test_cfg),
        ]
        for p in self.patchers:
            p.start()

        # Reset metadata_ai global cache state cleanly for each test
        with lv_ai._CACHE_LOCK:
            if lv_ai._CACHE_FLUSH_TIMER is not None:
                lv_ai._CACHE_FLUSH_TIMER.cancel()
                lv_ai._CACHE_FLUSH_TIMER = None
            lv_ai._DISK_CACHE.clear()
            lv_ai._DISK_CACHE_LOADED = False

        self.index = lv_index.LibraryIndex(db_path=self.db_file)

    def tearDown(self) -> None:
        with lv_ai._CACHE_LOCK:
            if lv_ai._CACHE_FLUSH_TIMER is not None:
                lv_ai._CACHE_FLUSH_TIMER.cancel()
                lv_ai._CACHE_FLUSH_TIMER = None
            lv_ai._DISK_CACHE.clear()
            lv_ai._DISK_CACHE_LOADED = False
        for p in reversed(self.patchers):
            p.stop()
        self.tmp.cleanup()

    def test_sqlite_pragmas_and_zero_fd_leaks(self) -> None:
        with self.index._connect() as conn:
            jm = conn.execute("PRAGMA journal_mode").fetchone()[0]
            cs = conn.execute("PRAGMA cache_size").fetchone()[0]
            ts = conn.execute("PRAGMA temp_store").fetchone()[0]
        self.assertEqual(jm.lower(), "wal")
        self.assertEqual(cs, -2000)
        self.assertEqual(ts, 2)  # MEMORY

        # Run 60 queries and ensure zero leaked file descriptors pointing to library.db
        for _ in range(60):
            self.index.get_track("nonexistent")
        fd_dir = Path("/dev/fd")
        if fd_dir.exists():
            db_name = str(self.db_file)
            open_db_fds = 0
            for fd_entry in fd_dir.iterdir():
                try:
                    target = os.readlink(fd_entry)
                    if db_name in target:
                        open_db_fds += 1
                except OSError:
                    continue
            self.assertEqual(open_db_fds, 0, f"Leaked {open_db_fds} open FDs to {db_name}")

    def test_optimize_db_wal_checkpoint_and_vacuum(self) -> None:
        with self.index._connect() as conn:
            for i in range(120):
                p = str(self.music_dir / f"track_{i:03d}.m4a")
                info = {
                    "path": p,
                    "filename": f"track_{i:03d}.m4a",
                    "folder": str(self.music_dir),
                    "ext": "m4a",
                    "spotify_compatible": True,
                    "title": f"Track {i} " + ("x" * 120),
                    "artist": "Artist A",
                    "album": "Big Album",
                    "album_artist": "Artist A",
                    "genre": "Hip-Hop",
                    "year": "2024",
                    "track_number": i + 1,
                    "disc_number": 1,
                    "comment": "comment " * 30,
                    "duration": 180.0,
                    "bitrate": 256,
                    "sample_rate": 44100,
                    "channels": 2,
                    "codec": "AAC",
                    "size": 4_000_000,
                    "mtime_ns": 1000 + i,
                    "added_at": 1700000000 + i,
                    "has_artwork": False,
                }
                self.index._upsert_track(conn, info)
            conn.commit()
            conn.execute("DELETE FROM tracks WHERE track_number > 10")
            conn.commit()

        res = self.index.optimize_db(force_vacuum=False)
        self.assertTrue(res["vacuumed"], "Expected VACUUM to trigger after bulk deletes")
        self.assertEqual(res["freelist_count"], 0)
        self.assertLessEqual(res["after_bytes"], res["before_bytes"])
        wal_path = Path(f"{self.db_file}-wal")
        self.assertTrue(not wal_path.exists() or wal_path.stat().st_size == 0)

    @unittest.skipUnless(HAS_FFMPEG, FFMPEG_SKIP_REASON)
    def test_thumbnail_compact_while_audio_keeps_full_res_and_evicts_old_mtime(self) -> None:
        cover_hi = _make_jpeg(self.root / "cover_1000.jpg", width=1000, height=1000, solid_black=False)
        t1_path = _make_audio(self.music_dir / "01.m4a", title="One", artist="Ye", album="Yandhi")
        t2_path = _make_audio(self.music_dir / "02.m4a", title="Two", artist="Ye", album="Yandhi")
        t3_wav = _make_audio(self.music_dir / "03.wav", title="Three", artist="Ye", album="Yandhi")

        scan = self.index.scan_directories([str(self.music_dir)])
        self.assertEqual(scan["added"], 3)

        t1_id = lv_index.track_id_for_path(str(t1_path))
        t2_id = lv_index.track_id_for_path(str(t2_path))
        t3_id = lv_index.track_id_for_path(str(t3_wav))

        # Apply high-res cover to Track 1 -> should propagate full-res to M4A sibling & WAV sibling
        updated_t1 = self.index.update_track(t1_id, tags={}, artwork_path=cover_hi)
        self.assertTrue(updated_t1["has_artwork"])

        # Verify sibling M4A & WAV received full-res (>400px) embedded artwork on disk
        t2_w, t2_h = _probe_image_dims(t2_path)
        t3_w, t3_h = _probe_image_dims(t3_wav)
        self.assertEqual((t2_w, t2_h), (1000, 1000))
        self.assertEqual((t3_w, t3_h), (1000, 1000))

        # Verify UI thumbnail extracted to art-cache is compact <= 400px and much smaller than 1000px source
        thumb = lv_media.extract_embedded_artwork(t1_path, t1_id, updated_t1["mtime_ns"])
        self.assertIsNotNone(thumb)
        tw, th = _probe_image_dims(thumb)
        self.assertLessEqual(tw, lv_media.ART_THUMB_MAX_PX)
        self.assertLessEqual(th, lv_media.ART_THUMB_MAX_PX)
        self.assertLess(thumb.stat().st_size, cover_hi.stat().st_size)

        # Now edit Track 1 metadata -> old mtime thumbnail must be immediately evicted!
        old_thumb_path = thumb
        time.sleep(0.02)
        self.index.update_track(t1_id, tags={"genre": "Hip-Hop"})
        self.assertFalse(old_thumb_path.exists(), "Old mtime thumbnail was not evicted after update_track")

    @unittest.skipUnless(HAS_FFMPEG, FFMPEG_SKIP_REASON)
    def test_prune_art_cache_removes_orphans_siblings_and_compacts_portraits(self) -> None:
        cover = _make_jpeg(self.root / "cover.jpg", width=800, height=800)
        t1 = _make_audio(self.music_dir / "a1.m4a", title="A1", artist="Frank Ocean", album="Blonde", cover_jpeg=cover)
        t2 = _make_audio(self.music_dir / "a2.m4a", title="A2", artist="Frank Ocean", album="Blonde", cover_jpeg=cover)
        s1 = _make_audio(self.music_dir / "s1.m4a", title="Solo", artist="Frank Ocean", album="Single", cover_jpeg=cover)
        self.index.scan_directories([str(self.music_dir)])

        snap = self.index.get_library_snapshot([str(self.music_dir)], aliases={})
        t_rows = {t["id"]: t for t in snap["tracks"]}
        t1_id = lv_index.track_id_for_path(str(t1))
        t2_id = lv_index.track_id_for_path(str(t2))
        s1_id = lv_index.track_id_for_path(str(s1))

        # Extract thumbnails for BOTH album siblings + single (simulating redundant per-track extraction)
        for tid in (t1_id, t2_id, s1_id):
            tr = t_rows[tid]
            lv_media.extract_embedded_artwork(tr["path"], tid, tr["mtime_ns"])

        # Add orphaned stale thumbnails, orphaned artist portrait, and tmp file
        orphan_track = self.art_dir / "deadbeef0123456789ab.jpg"
        orphan_track.write_bytes(b"x" * 12000)
        orphan_artist = lv_media.get_artist_portrait_path("Deleted Ghost Artist")
        orphan_artist.write_bytes(b"y" * 15000)
        stray_tmp = self.art_dir / "abc.tmp.jpg"
        stray_tmp.write_bytes(b"z" * 4000)

        # Add an oversized legacy 1000x1000 portrait for active artist "Frank Ocean"
        active_portrait = lv_media.get_artist_portrait_path("Frank Ocean")
        _make_jpeg(active_portrait, width=1000, height=1000)
        portrait_before = active_portrait.stat().st_size
        self.assertGreater(portrait_before, 65_000)

        res = self.index.prune_art_cache([str(self.music_dir)], aliases={}, compact_oversized=True)
        # Expect: orphan_track + orphan_artist + stray_tmp + 1 duplicate album sibling removed = 4 files
        self.assertEqual(res["removed_files"], 4)
        self.assertGreaterEqual(res["compacted_files"], 1)
        self.assertGreater(res["reclaimed_bytes"], 30_000)

        self.assertFalse(orphan_track.exists())
        self.assertFalse(orphan_artist.exists())
        self.assertFalse(stray_tmp.exists())
        self.assertTrue(active_portrait.exists())
        self.assertLess(active_portrait.stat().st_size, portrait_before)
        pw, ph = _probe_image_dims(active_portrait)
        self.assertLessEqual(pw, lv_media.ART_THUMB_MAX_PX)
        self.assertLessEqual(ph, lv_media.ART_THUMB_MAX_PX)

        # Exactly 1 canonical album cover + 1 single cover + 1 active artist portrait = 3 files kept
        remaining = [p.name for p in self.art_dir.iterdir() if p.is_file()]
        self.assertEqual(len(remaining), 3)

        # Running prune_art_cache a second time must be 100% idempotent (0 re-encodes, 0 removals)
        res2 = self.index.prune_art_cache([str(self.music_dir)], aliases={}, compact_oversized=True)
        self.assertEqual(res2["removed_files"], 0)
        self.assertEqual(res2["compacted_files"], 0)

    @unittest.skipUnless(HAS_FFMPEG, FFMPEG_SKIP_REASON)
    def test_sync_all_albums_only_missing_skips_ffmpeg_when_all_present(self) -> None:
        cover = _make_jpeg(self.root / "c.jpg", width=400, height=400)
        _make_audio(self.music_dir / "m1.m4a", title="M1", artist="Kanye", album="Graduation", cover_jpeg=cover)
        _make_audio(self.music_dir / "m2.m4a", title="M2", artist="Kanye", album="Graduation", cover_jpeg=cover)
        self.index.scan_directories([str(self.music_dir)])

        with mock.patch.object(lv_index, "extract_full_artwork_temp", side_effect=AssertionError("Should not run ffmpeg!")):
            res = self.index.sync_all_albums_artwork(only_missing=True)
        self.assertEqual(res, {"synced_tracks": 0, "synced_albums": 0})

    @unittest.skipUnless(HAS_FFMPEG, FFMPEG_SKIP_REASON)
    def test_save_artist_portrait_rejects_blank_and_compacts_real(self) -> None:
        black_img = _make_jpeg(self.root / "black.jpg", width=600, height=600, solid_black=True)
        real_img = _make_jpeg(self.root / "real.jpg", width=1000, height=1000, solid_black=False)

        black_b64 = base64.b64encode(black_img.read_bytes()).decode("ascii")
        real_b64 = base64.b64encode(real_img.read_bytes()).decode("ascii")

        rejected = lv_media.save_artist_portrait("Donda Blank", artwork_base64=black_b64, reject_blank=True)
        self.assertIsNone(rejected, "Solid-black placeholder portrait should be rejected")

        saved = lv_media.save_artist_portrait("Real Artist", artwork_base64=real_b64, reject_blank=True)
        self.assertIsNotNone(saved)
        self.assertTrue(saved.exists())
        w, h = _probe_image_dims(saved)
        self.assertLessEqual(w, lv_media.ART_THUMB_MAX_PX)
        self.assertLessEqual(h, lv_media.ART_THUMB_MAX_PX)

    def test_cleanup_stale_staging_ttl_and_manual_clear(self) -> None:
        old_batch = self.staging_dir / "oldbatch1234" / "item1"
        new_batch = self.staging_dir / "newbatch5678" / "item2"
        old_batch.mkdir(parents=True)
        new_batch.mkdir(parents=True)
        old_f = old_batch / "song.wav"
        new_f = new_batch / "song2.wav"
        old_f.write_bytes(b"A" * 50_000)
        new_f.write_bytes(b"B" * 30_000)

        two_hours_ago = time.time() - 7200
        for p in (old_f, old_batch, old_batch.parent):
            os.utime(p, (two_hours_ago, two_hours_ago))

        r1 = lv_media.cleanup_stale_staging(max_age_seconds=3600)
        self.assertEqual(r1["removed_batches"], 1)
        self.assertEqual(r1["reclaimed_bytes"], 50_000)
        self.assertFalse(old_batch.parent.exists())
        self.assertTrue(new_batch.parent.exists())

        r2 = lv_media.cleanup_stale_staging(max_age_seconds=0)
        self.assertEqual(r2["removed_batches"], 1)
        self.assertEqual(r2["reclaimed_bytes"], 30_000)
        self.assertFalse(new_batch.parent.exists())

    def test_metadata_cache_pruning_compact_json_and_clear(self) -> None:
        now = time.time()
        seed = {
            "expired_1": {"ts": now - (lv_ai.CACHE_TTL_SEC + 100), "val": {"a": 1}},
            "fresh_1": {"ts": now - 60, "val": {"artist": "Frank Ocean", "album": "Endless"}},
        }
        # Write pretty-printed bloated JSON first
        self.meta_cache_file.write_text(json.dumps(seed, indent=4), encoding="utf-8")

        res = lv_ai.prune_metadata_cache(clear_all=False)
        self.assertEqual(res["entries_after"], 1)
        raw_text = self.meta_cache_file.read_text(encoding="utf-8")
        self.assertNotIn(": ", raw_text, "Expected compact JSON without extra spaces")
        self.assertIn("fresh_1", raw_text)
        self.assertNotIn("expired_1", raw_text)

        cleared = lv_ai.prune_metadata_cache(clear_all=True)
        self.assertEqual(cleared["entries_after"], 0)
        self.assertFalse(self.meta_cache_file.exists())

    def test_download_manager_bounds_finished_jobs(self) -> None:
        dm = lv_media.DownloadManager(max_workers=1)
        with dm._lock:
            for i in range(45):
                jid = f"done-{i:03d}"
                dm._jobs[jid] = lv_media.DownloadJob(
                    id=jid,
                    url=f"https://example.com/{i}",
                    format_choice="m4a",
                    title=f"Done {i}",
                    artist="A",
                    album="B",
                    status="completed",
                )
                dm._order.append(jid)
            for j in range(2):
                jid = f"active-{j}"
                dm._jobs[jid] = lv_media.DownloadJob(
                    id=jid,
                    url=f"https://example.com/a/{j}",
                    format_choice="m4a",
                    title=f"Active {j}",
                    artist="A",
                    album="B",
                    status="downloading",
                )
                dm._order.append(jid)
            dm._prune_finished_jobs_locked()

        jobs = dm.list_jobs()
        active = [j for j in jobs if j["status"] == "downloading"]
        finished = [j for j in jobs if j["status"] == "completed"]
        self.assertEqual(len(active), 2)
        self.assertEqual(len(finished), lv_media.MAX_FINISHED_DOWNLOAD_JOBS)

    def test_rotate_log_files_preserves_inode(self) -> None:
        log_path = self.logs_dir / "local-vault.stdout.log"
        lines = [f"[LocalVault] line {i:05d} padding payload\n" for i in range(6000)]
        log_path.write_text("".join(lines), encoding="utf-8")
        before_ino = log_path.stat().st_ino
        before_sz = log_path.stat().st_size
        self.assertGreater(before_sz, 131_072)

        res = lv_server.rotate_log_files(max_bytes=65_536, keep_bytes=16_384)
        self.assertEqual(res["trimmed_files"], 1)
        self.assertGreater(res["reclaimed_bytes"], 100_000)
        self.assertEqual(log_path.stat().st_ino, before_ino, "Inode must stay identical for LaunchAgent")
        self.assertLessEqual(log_path.stat().st_size, 16_384)
        self.assertTrue(log_path.read_text(encoding="utf-8").endswith("line 05999 padding payload\n"))

    @unittest.skipUnless(HAS_FFMPEG, FFMPEG_SKIP_REASON)
    def test_http_api_storage_cleanup_etag_and_log_suppression(self) -> None:
        cover = _make_jpeg(self.root / "api_cover.jpg", width=600, height=600)
        tr_path = _make_audio(self.music_dir / "api.m4a", title="API Song", artist="Kanye", album="Single", cover_jpeg=cover)
        self.index.scan_directories([str(self.music_dir)])
        tid = lv_index.track_id_for_path(str(tr_path))

        # Seed orphaned staging & art-cache file
        stale = self.staging_dir / "orphan_api_batch"
        stale.mkdir(parents=True)
        (stale / "tmp.bin").write_bytes(b"0" * 40_000)
        (self.art_dir / "orphan99999999999999.jpg").write_bytes(b"1" * 20_000)

        captured_stdout = io.StringIO()
        with mock.patch.object(lv_server, "INDEX", self.index), mock.patch.object(sys, "stdout", captured_stdout):
            httpd = lv_server.QuietThreadingHTTPServer(("127.0.0.1", 0), lv_server.LocalVaultHandler)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            try:
                base = f"http://127.0.0.1:{port}"

                # 1. GET /api/storage
                with urllib.request.urlopen(f"{base}/api/storage", timeout=5) as r:
                    self.assertEqual(r.status, 200)
                    st_data = json.loads(r.read().decode("utf-8"))
                self.assertTrue(st_data["ok"])
                self.assertEqual(st_data["storage"]["track_count"], 1)
                self.assertGreaterEqual(st_data["storage"]["staging"]["bytes"], 40_000)

                # 2. GET /api/artwork/<id> -> 200 + ETag -> 304 on re-request
                with urllib.request.urlopen(f"{base}/api/artwork/{tid}", timeout=5) as r:
                    self.assertEqual(r.status, 200)
                    etag = r.headers.get("ETag")
                    self.assertTrue(etag)
                    body_len = len(r.read())
                    self.assertGreater(body_len, 1000)

                req_304 = urllib.request.Request(f"{base}/api/artwork/{tid}", headers={"If-None-Match": etag})
                with self.assertRaises(urllib.error.HTTPError) as ctx304:
                    urllib.request.urlopen(req_304, timeout=5)
                self.assertEqual(ctx304.exception.code, 304)
                ctx304.exception.close()

                # 3. Verify routine 200/304 GETs were NOT spammed to stdout
                self.assertNotIn("/api/storage", captured_stdout.getvalue())
                self.assertNotIn(f"/api/artwork/{tid}", captured_stdout.getvalue())

                # 4. Verify 404 GET IS logged
                with self.assertRaises(urllib.error.HTTPError) as ctx404:
                    urllib.request.urlopen(f"{base}/api/does-not-exist", timeout=5)
                self.assertEqual(ctx404.exception.code, 404)
                ctx404.exception.close()
                self.assertIn("/api/does-not-exist", captured_stdout.getvalue())

                # 5. POST /api/maintenance/cleanup reclaims both orphaned staging and art file
                req_clean = urllib.request.Request(
                    f"{base}/api/maintenance/cleanup",
                    data=b"{}",
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with urllib.request.urlopen(req_clean, timeout=10) as r:
                    self.assertEqual(r.status, 200)
                    clean_data = json.loads(r.read().decode("utf-8"))
                self.assertTrue(clean_data["ok"])
                self.assertGreaterEqual(clean_data["reclaimed_bytes"], 60_000)
                self.assertEqual(clean_data["storage"]["staging"]["bytes"], 0)
            finally:
                httpd.shutdown()
                httpd.server_close()
                t.join(timeout=3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
