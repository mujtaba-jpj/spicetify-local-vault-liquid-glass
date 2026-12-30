"""Cross-platform OS compatibility unit tests for Local Vault Companion (PR 1).

Runs completely isolated in temporary directories without requiring ffmpeg/ffprobe
or modifying user config/library files.
"""

from __future__ import annotations

import ast
import ctypes
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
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


class TestPlatformUtils(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="lv_plat_")
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_zero_third_party_imports_in_companion(self) -> None:
        stdlib_names = set(getattr(sys, "stdlib_module_names", set()))
        local_modules = {p.stem for p in COMPANION_DIR.glob("*.py")}
        allowed = stdlib_names | local_modules | {"__future__"}
        for py_file in sorted(COMPANION_DIR.glob("*.py")):
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        top = alias.name.split(".", 1)[0]
                        self.assertIn(top, allowed, f"Third-party import {top!r} in {py_file.name}")
                elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                    top = node.module.split(".", 1)[0]
                    self.assertIn(top, allowed, f"Third-party import {top!r} in {py_file.name}")

    def test_path_normalization_and_id_stability(self) -> None:
        song = self.root / "My Artist" / "Track.mp3"
        song.parent.mkdir(parents=True, exist_ok=True)
        song.write_bytes(b"fake")

        if sys.platform == "win32":
            p_upper = str(song)
            p_lower = p_upper.lower()
            p_slash = p_upper.replace("\\", "/")
            self.assertEqual(lv_index.track_id_for_path(p_upper), lv_index.track_id_for_path(p_lower))
            self.assertEqual(lv_index.track_id_for_path(p_upper), lv_index.track_id_for_path(p_slash))
            self.assertEqual(
                lv_media.get_custom_artwork_path(p_upper),
                lv_media.get_custom_artwork_path(p_lower),
            )
            self.assertEqual(
                lv_media.get_custom_artwork_path(p_upper),
                lv_media.get_custom_artwork_path(p_slash),
            )
            norm = lv_platform.normalize_path(p_lower)
            self.assertTrue(norm[0].isupper() and norm[1] == ":")
        else:
            # POSIX preserves exact path hash
            self.assertEqual(
                lv_index.track_id_for_path(str(song)),
                lv_index.track_id_for_path(lv_platform.normalize_path(song)),
            )

    def test_sanitize_filename_windows_reserved_and_trailing_chars(self) -> None:
        for reserved in ("CON", "prn", "AUX", "nul", "COM1", "com9", "LPT1", "lpt9"):
            cleaned = lv_media.sanitize_filename(reserved, windows_compat=True)
            self.assertTrue(cleaned.startswith("_"), f"Reserved name {reserved} should be prefixed: got {cleaned!r}")
            cleaned_ext = lv_media.sanitize_filename(f"{reserved}.mp3", windows_compat=True)
            self.assertTrue(cleaned_ext.startswith("_"), f"Reserved name with ext {reserved}.mp3 -> {cleaned_ext!r}")

        # macOS/Linux libraries should not have ordinary titles like "Con" renamed
        self.assertEqual(lv_media.sanitize_filename("Con", windows_compat=False), "Con")
        self.assertEqual(lv_media.sanitize_filename("Track Name...   "), "Track Name")
        self.assertEqual(lv_media.sanitize_filename("   ...  "), "Untitled")
        self.assertEqual(lv_media.sanitize_filename("A:B*C?D<E>F|G"), "ABCDEFG")

    def test_clamp_organize_path_max_path_headroom_and_album_consistency(self) -> None:
        base = self.root / ("nested_" * 10)
        artist = "Ludwig van Beethoven & Berliner Philharmoniker"
        album = "Symphony No. 9 in D Minor Op. 125 Choral - Herbert von Karajan (1963 Remastered Edition)"
        a1, b1, f1 = lv_index._clamp_organize_path(
            base,
            artist_dir=artist,
            album_dir=album,
            track_prefix="01 - ",
            title_stem="Intro",
            ext=".flac",
            max_path=240,
            windows_compat=True,
        )
        a2, b2, f2 = lv_index._clamp_organize_path(
            base,
            artist_dir=artist,
            album_dir=album,
            track_prefix="02 - ",
            title_stem="IV. Presto - Allegro assai - Ode an die Freude (Live in Berlin Philharmonic Hall Remaster)" * 2,
            ext=".flac",
            max_path=240,
            windows_compat=True,
        )
        # Every track on the same album MUST land in the exact same artist/album directory
        self.assertEqual((a1, b1), (a2, b2))
        self.assertLessEqual(len(str(base / a1 / b1 / f1)), 240)
        self.assertLessEqual(len(str(base / a2 / b2 / f2)), 240)
        self.assertTrue(f2.startswith("02 - "))
        self.assertTrue(f2.endswith(".flac"))

        # Non-Windows leaves long album folder names unclamped
        a_posix, b_posix, _ = lv_index._clamp_organize_path(
            base,
            artist_dir=artist,
            album_dir=album,
            track_prefix="01 - ",
            title_stem="Intro",
            ext=".flac",
            max_path=240,
            windows_compat=False,
        )
        self.assertEqual(b_posix, album)

    def test_windows_recycle_bin_refuses_unc_and_non_fixed_drives(self) -> None:
        if sys.platform != "win32":
            return
        self.assertFalse(lv_platform._windows_drive_has_recycle_bin(r"\\nas-server\music\song.mp3"))
        with mock.patch.object(lv_platform, "_windows_drive_has_recycle_bin", return_value=False):
            dummy = self.root / "network_song.mp3"
            dummy.write_bytes(b"data")
            with self.assertRaises(OSError):
                lv_platform._move_to_trash_windows(dummy)
            self.assertTrue(dummy.exists(), "File must not be permanently deleted when Recycle Bin is unavailable")

    def test_spotify_prefs_parsing_windows_macos_linux_and_store(self) -> None:
        d1 = self.root / "MusicOne"
        d2 = self.root / "MusicTwo"
        d1.mkdir()
        d2.mkdir()

        # Escaped backslashes, forward slashes, duplicate case variant
        d1_esc = str(d1).replace("\\", "\\\\")
        d2_fwd = str(d2).replace("\\", "/")
        prefs_text = (
            f'local-files.sources="{d1_esc}, {d2_fwd}, {d1_esc.lower()}"\n'
            'local-files.path="relative/should/be/ignored"\n'
        )
        parsed = lv_config.parse_spotify_prefs_local_dirs(prefs_text, check_exists=True)
        self.assertEqual(len(parsed), 2)

        # Synthetic non-existence check for Windows, unescaped UNC, escaped UNC, and POSIX paths
        raw_prefs = (
            'local-files.sources="C:\\\\Users\\\\Alice\\\\Music\\\\Local, D:/Beats, \\\\nas\\music, /Users/bob/Music, relative/bad"\n'
        )
        parsed_raw = lv_config.parse_spotify_prefs_local_dirs(raw_prefs, check_exists=False)
        self.assertEqual(len(parsed_raw), 4)
        self.assertTrue(any("Alice" in p for p in parsed_raw))
        self.assertTrue(any("Beats" in p for p in parsed_raw))
        self.assertTrue(any("nas" in p.lower() for p in parsed_raw))
        self.assertTrue(any("bob" in p for p in parsed_raw))

        # Windows Classic + Microsoft Store prefs discovery
        fake_appdata = self.root / "AppData" / "Roaming"
        fake_local = self.root / "AppData" / "Local"
        classic_prefs = fake_appdata / "Spotify" / "Users" / "alice-user" / "prefs"
        store_prefs = (
            fake_local
            / "Packages"
            / "SpotifyAB.SpotifyMusic_zpdnekdrzrea0"
            / "LocalState"
            / "Spotify"
            / "Users"
            / "store-user"
            / "prefs"
        )
        classic_prefs.parent.mkdir(parents=True)
        store_prefs.parent.mkdir(parents=True)
        classic_prefs.write_text(f'local-files.sources="{d1_esc}"\n', encoding="utf-8")
        store_prefs.write_text(f'local-files.sources="{d2_fwd}"\n', encoding="utf-8")

        with mock.patch.object(lv_config.sys, "platform", "win32"), mock.patch.dict(
            os.environ,
            {"APPDATA": str(fake_appdata), "LOCALAPPDATA": str(fake_local)},
            clear=False,
        ):
            prefs_files = lv_config._candidate_spotify_prefs_files()
            self.assertIn(classic_prefs, prefs_files)
            self.assertIn(store_prefs, prefs_files)

        # Linux native, Flatpak, and Snap prefs discovery
        fake_home = self.root / "linux_home"
        lnx_native = fake_home / ".config" / "spotify" / "Users" / "u1" / "prefs"
        lnx_flatpak = fake_home / ".var" / "app" / "com.spotify.Client" / "config" / "spotify" / "Users" / "u2" / "prefs"
        lnx_snap = fake_home / "snap" / "spotify" / "common" / ".config" / "spotify" / "Users" / "u3" / "prefs"
        for pf in (lnx_native, lnx_flatpak, lnx_snap):
            pf.parent.mkdir(parents=True)
            pf.write_text("", encoding="utf-8")

        with mock.patch.object(lv_config.sys, "platform", "linux"), mock.patch.object(
            lv_config.Path, "home", return_value=fake_home
        ), mock.patch.dict(os.environ, {"XDG_CONFIG_HOME": ""}, clear=False):
            lnx_files = lv_config._candidate_spotify_prefs_files()
            self.assertIn(lnx_native, lnx_files)
            self.assertIn(lnx_flatpak, lnx_files)
            self.assertIn(lnx_snap, lnx_files)

    def test_dynamic_tool_resolution_and_subprocess_defaults(self) -> None:
        fake_links = self.root / "WinGet" / "Links"
        fake_links.mkdir(parents=True)
        exe_name = "yt-dlp.exe" if sys.platform == "win32" else "yt-dlp"
        fake_bin = fake_links / exe_name
        fake_bin.write_bytes(b"binary")

        with mock.patch.object(lv_platform.shutil, "which", return_value=None):
            resolved = lv_platform.resolve_tool("yt-dlp", extra_dirs=[fake_links])
            self.assertEqual(resolved, lv_platform.normalize_path(fake_bin))
            missing = lv_platform.resolve_tool("definitely_missing_tool_xyz", extra_dirs=[fake_links])
            self.assertIsNone(missing)

        # Verify subprocess defaults enforce UTF-8 on text=True and CREATE_NO_WINDOW on Windows
        text_opts = lv_platform._apply_subprocess_defaults({"text": True})
        self.assertEqual(text_opts["encoding"], "utf-8")
        self.assertEqual(text_opts["errors"], "replace")
        bin_opts = lv_platform._apply_subprocess_defaults({"capture_output": True})
        self.assertNotIn("encoding", bin_opts)
        if sys.platform == "win32":
            self.assertTrue(text_opts["creationflags"] & subprocess.CREATE_NO_WINDOW)
            self.assertTrue(bin_opts["creationflags"] & subprocess.CREATE_NO_WINDOW)

    def test_headless_stdio_unicode_logging_and_rotation(self) -> None:
        logs_dir = self.root / "logs"
        orig_stdout, orig_stderr = sys.stdout, sys.stderr
        try:
            sys.stdout = None  # type: ignore[assignment]
            sys.stderr = None  # type: ignore[assignment]

            lv_platform.setup_stdio_logging(default_log_dir=logs_dir)
            self.assertIsNotNone(sys.stdout)
            self.assertIsNotNone(sys.stderr)

            stdout_log = logs_dir / "local-vault.stdout.log"
            # Write > 64KB of Unicode log lines (including Japanese, accents, emoji)
            for i in range(1800):
                lv_platform.safe_log(f"[LocalVault] 🎵 Track #{i:04d} — Café 東京")

            self.assertGreater(stdout_log.stat().st_size, 65_536)
            with mock.patch.object(lv_server, "LOGS_DIR", logs_dir):
                res = lv_server.rotate_log_files(max_bytes=32_768, keep_bytes=8_192)
            self.assertEqual(res["trimmed_files"], 1)
            self.assertGreater(res["reclaimed_bytes"], 20_000)

            # Verify subsequent writes succeed without NUL bytes or PermissionError
            lv_platform.safe_log("[LocalVault] post-rotation-marker ✨")
            raw_bytes = stdout_log.read_bytes()
            self.assertNotIn(b"\x00", raw_bytes)
            text = raw_bytes.decode("utf-8")
            self.assertIn("post-rotation-marker ✨", text)
        finally:
            lv_platform.close_managed_logs()
            sys.stdout = orig_stdout
            sys.stderr = orig_stderr

    def test_hidden_and_system_dir_filtering(self) -> None:
        music = self.root / "music"
        music.mkdir()
        for skip_name in (".git", "__MACOSX", "$RECYCLE.BIN", "System Volume Information"):
            d = music / skip_name
            d.mkdir()
            self.assertTrue(lv_platform.is_hidden_or_system_dir(d), f"Expected {skip_name} to be skipped")

        normal = music / "NormalAlbum"
        normal.mkdir()
        self.assertFalse(lv_platform.is_hidden_or_system_dir(normal))

        if sys.platform == "win32":
            hidden_dir = music / "WinHiddenFolder"
            hidden_dir.mkdir()
            FILE_ATTRIBUTE_HIDDEN = 0x02
            ok = ctypes.windll.kernel32.SetFileAttributesW(str(hidden_dir), FILE_ATTRIBUTE_HIDDEN)
            self.assertNotEqual(ok, 0)
            self.assertTrue(lv_platform.is_hidden_or_system_dir(hidden_dir))

    def test_empty_download_dir_fallback_in_commit_staged_import(self) -> None:
        cfg_dir = self.root / "cfg"
        cfg_dir.mkdir()
        db_file = cfg_dir / "library.db"
        fallback_dl = self.root / "DefaultMusic"
        staging_dir = cfg_dir / "staging"
        staging_dir.mkdir()

        index = lv_index.LibraryIndex(db_path=db_file)
        orig_cwd = os.getcwd()
        try:
            with mock.patch.object(lv_index, "DEFAULT_DOWNLOAD_DIR", fallback_dl), mock.patch.object(
                lv_media, "STAGING_DIR", staging_dir
            ):
                res = index.commit_staged_import(
                    batch_id="batch1234",
                    items=[],
                    cfg={"download_dir": "", "watched_dirs": [], "artist_aliases": {}},
                )
            self.assertEqual(res["imported_count"], 0)
            self.assertTrue(fallback_dl.is_dir(), "Expected fallback DEFAULT_DOWNLOAD_DIR to be created")
            self.assertEqual(os.getcwd(), orig_cwd)
        finally:
            pass

    def test_organize_case_only_rename_and_junk_pruning(self) -> None:
        cfg_dir = self.root / "cfg_org"
        cfg_dir.mkdir()
        db_file = cfg_dir / "library.db"
        base = self.root / "LibraryBase"
        old_dir = base / "test artist" / "test album"
        old_dir.mkdir(parents=True)

        src_file = old_dir / "01 - my song.mp3"
        src_file.write_bytes(b"ID3dummydata")
        # Seed Windows junk files in a separate folder that becomes empty after move
        empty_src_dir = base / "TempDrop"
        empty_src_dir.mkdir()
        moved_file = empty_src_dir / "other.mp3"
        moved_file.write_bytes(b"ID3dummydata2")
        (empty_src_dir / "Thumbs.db").write_bytes(b"thumbs")
        (empty_src_dir / ".DS_Store").write_bytes(b"ds")
        desktop_ini = empty_src_dir / "desktop.ini"
        desktop_ini.write_text("[.ShellClassInfo]\n", encoding="utf-8")
        os.chmod(desktop_ini, stat.S_IREAD)

        index = lv_index.LibraryIndex(db_path=db_file)
        fake_cfg = {
            "download_dir": str(base),
            "watched_dirs": [str(base)],
            "artist_aliases": {},
        }

        def _fake_probe(p: str | Path) -> dict[str, object]:
            pp = Path(lv_platform.normalize_path(p))
            st = pp.stat()
            is_first = "song" in pp.name.lower()
            return {
                "path": str(pp),
                "filename": pp.name,
                "folder": str(pp.parent),
                "ext": "mp3",
                "spotify_compatible": True,
                "title": "My Song" if is_first else "Other Track",
                "artist": "Test Artist",
                "album": "Test Album",
                "album_artist": "Test Artist",
                "genre": "",
                "year": "",
                "track_number": 1 if is_first else 2,
                "disc_number": 0,
                "comment": "",
                "duration": 10.0,
                "bitrate": 320,
                "sample_rate": 44100,
                "channels": 2,
                "codec": "MP3",
                "size": st.st_size,
                "mtime_ns": st.st_mtime_ns,
                "added_at": int(st.st_mtime),
                "has_artwork": False,
            }

        with mock.patch.object(lv_index, "load_config", return_value=fake_cfg), mock.patch.object(
            lv_index, "probe_audio_file", side_effect=_fake_probe
        ), mock.patch.object(lv_media, "ART_CACHE_DIR", cfg_dir / "art"):
            index.index_single_file(src_file)
            index.index_single_file(moved_file)
            res = index.organize_tracks(str(base))

        self.assertEqual(res["errors"], [])
        self.assertEqual(res["moved"], 2)
        self.assertFalse(empty_src_dir.exists(), "Expected empty folder with read-only desktop.ini & Thumbs.db to be pruned")
        # Verify case-only rename did NOT produce a collision suffix like "(abcd)"
        expected_dir = base / "Test Artist" / "Test Album"
        names = [p.name for p in expected_dir.iterdir()]
        self.assertIn("01 - My Song.mp3", names)
        self.assertIn("02 - Other Track.mp3", names)

    def test_ollama_label_is_cross_platform(self) -> None:
        label = lv_ai.PROVIDER_DEFAULTS["ollama"]["label"]
        self.assertNotIn("Mac", label)

    def test_health_endpoint_includes_platform(self) -> None:
        cfg_dir = self.root / "cfg_http"
        cfg_dir.mkdir()
        music_dir = self.root / "music_http"
        music_dir.mkdir()
        db_file = cfg_dir / "library.db"
        fake_cfg = {
            "download_dir": str(music_dir),
            "watched_dirs": [str(music_dir)],
            "artist_aliases": {},
        }
        index = lv_index.LibraryIndex(db_path=db_file)
        with mock.patch.object(lv_server, "INDEX", index), mock.patch.object(
            lv_server, "load_config", return_value=fake_cfg
        ):
            httpd = lv_server.QuietThreadingHTTPServer(("127.0.0.1", 0), lv_server.LocalVaultHandler)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    data = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(data["ok"])
                self.assertEqual(data["platform"], sys.platform)

                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/library", timeout=5) as resp:
                    self.assertEqual(resp.status, 200)
                    lib = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(lib["ok"])
            finally:
                httpd.shutdown()
                httpd.server_close()
                t.join(timeout=3)


if __name__ == "__main__":
    unittest.main(verbosity=2)
