"""Unit tests for YouTube cookies, Windows cp1252/UTF-8 error decoding, and cross-platform link resolution."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

COMPANION_DIR = Path(__file__).resolve().parent.parent / "local-vault-companion"
if str(COMPANION_DIR) not in sys.path:
    sys.path.insert(0, str(COMPANION_DIR))

import config  # noqa: E402
import library_index  # noqa: E402
import link_resolver  # noqa: E402
import media_engine  # noqa: E402
import platform_utils  # noqa: E402


class TestCookiesAndDecoding(unittest.TestCase):
    def test_decode_process_bytes_utf8_and_cp1252(self) -> None:
        # Strict UTF-8 curly apostrophe
        self.assertEqual(
            platform_utils.decode_process_bytes("Sign in to confirm you’re not a bot".encode("utf-8")),
            "Sign in to confirm you’re not a bot",
        )
        # Windows cp1252 curly apostrophe (0x92) that previously became U+FFFD replacement diamond
        cp1252_bytes = b"ERROR: [youtube] abc123: Sign in to confirm you\x92re not a bot."
        with mock.patch("locale.getpreferredencoding", return_value="cp1252"):
            decoded = platform_utils.decode_process_bytes(cp1252_bytes)
        self.assertNotIn("\ufffd", decoded)
        self.assertIn("you’re not a bot", decoded)

    def test_build_yt_dlp_cookie_args(self) -> None:
        self.assertEqual(media_engine.build_yt_dlp_cookie_args(None), [])
        self.assertEqual(media_engine.build_yt_dlp_cookie_args({"yt_cookies_mode": "none"}), [])
        self.assertEqual(
            media_engine.build_yt_dlp_cookie_args({"yt_cookies_mode": "browser", "yt_cookies_browser": "firefox"}),
            ["--cookies-from-browser", "firefox"],
        )
        self.assertEqual(
            media_engine.build_yt_dlp_cookie_args({"yt_cookies_mode": "browser", "yt_cookies_browser": "firefox:default-release"}),
            ["--cookies-from-browser", "firefox:default-release"],
        )
        # Reject unsafe/injected browser names
        self.assertEqual(
            media_engine.build_yt_dlp_cookie_args({"yt_cookies_mode": "browser", "yt_cookies_browser": "firefox; rm -rf /"}),
            [],
        )

        with tempfile.TemporaryDirectory() as tmp:
            cookie_file = Path(tmp) / "cookies.txt"
            cookie_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
            args = media_engine.build_yt_dlp_cookie_args(
                {"yt_cookies_mode": "file", "yt_cookies_file": str(cookie_file)}
            )
            self.assertEqual(args, ["--cookies", platform_utils.normalize_path(cookie_file)])

            # Missing file returns empty list
            missing = Path(tmp) / "missing.txt"
            self.assertEqual(
                media_engine.build_yt_dlp_cookie_args({"yt_cookies_mode": "file", "yt_cookies_file": str(missing)}),
                [],
            )

    def test_friendly_yt_dlp_error_messages(self) -> None:
        bot_err = (
            "ERROR: [youtube] BPvDIF0raWI: Sign in to confirm you’re not a bot. "
            "Use --cookies-from-browser or --cookies for the authentication."
        )
        msg_no_cookies = media_engine.friendly_yt_dlp_error(bot_err, cookies_configured=False)
        self.assertIn("Settings", msg_no_cookies)
        self.assertIn("Firefox", msg_no_cookies)
        self.assertNotIn("github.com/yt-dlp", msg_no_cookies)

        msg_with_cookies = media_engine.friendly_yt_dlp_error(bot_err, cookies_configured=True)
        self.assertIn("Refresh", msg_with_cookies)

        lock_err = "ERROR: Could not copy Chrome cookie database. See https://github.com/yt-dlp/yt-dlp/issues/7271"
        msg_lock = media_engine.friendly_yt_dlp_error(lock_err, cookies_configured=True)
        self.assertIn("Chrome/Edge lock cookies", msg_lock)
        self.assertIn("Firefox", msg_lock)

    def test_config_sanitizes_cookie_fields(self) -> None:
        cfg = {"yt_cookies_mode": "INVALID", "yt_cookies_browser": " firefox ", "yt_cookies_file": ""}
        config._sanitize_cookie_settings(cfg)
        self.assertEqual(cfg["yt_cookies_mode"], "none")
        self.assertEqual(cfg["yt_cookies_browser"], "firefox")
        self.assertEqual(cfg["yt_cookies_file"], "")


class TestLinkResolver(unittest.TestCase):
    def test_detect_streaming_service(self) -> None:
        cases = [
            ("https://open.qobuz.com/track/19512574", "qobuz"),
            ("https://play.qobuz.com/album/0724384960650", "qobuz"),
            ("https://www.qobuz.com/us-en/album/discovery-daft-punk/0724384960650", "qobuz"),
            ("https://tidal.com/browse/track/251380837", "tidal"),
            ("https://listen.tidal.com/album/251380836", "tidal"),
            ("https://music.apple.com/us/album/discovery/697194953?i=697195787", "apple_music"),
            ("https://www.deezer.com/track/3135556", "deezer"),
            ("https://deezer.page.link/abc123", "deezer"),
            ("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT", "spotify"),
            ("https://music.amazon.com/albums/B0DZTQLXGX?trackAsin=B0DZTSF3YS", "amazon_music"),
            ("https://song.link/s/4cOdK2wGLETKBW3PvgPWqT", "songlink"),
            ("https://youtu.be/BPvDIF0raWI", None),
            ("https://soundcloud.com/daftpunk/one-more-time", None),
            ("https://artist.bandcamp.com/album/test", None),
        ]
        for url, expected in cases:
            self.assertEqual(link_resolver.detect_streaming_service(url), expected, url)

    def test_match_uri_roundtrip(self) -> None:
        uri = link_resolver.build_match_uri("One More Time", "Daft Punk", duration=320.5, service="qobuz")
        self.assertTrue(link_resolver.is_match_uri(uri))
        parsed = link_resolver.parse_match_uri(uri)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(parsed["title"], "One More Time")
        self.assertEqual(parsed["artist"], "Daft Punk")
        self.assertAlmostEqual(parsed["duration"], 320.5)
        self.assertEqual(parsed["service"], "qobuz")

    def test_score_audio_candidate_prefers_official_full_track_over_preview_and_remix(self) -> None:
        preview = {
            "title": "One More Time",
            "uploader": "Daft Punk",
            "duration": 30.0,
        }
        remix = {
            "title": "Daft Punk - One More Time (Slowed + Reverb Remix)",
            "uploader": "RandomChannel",
            "duration": 322.0,
        }
        official = {
            "title": "Daft Punk - One More Time (Official Audio)",
            "uploader": "Daft Punk - Topic",
            "duration": 321.0,
        }
        s_preview = link_resolver.score_audio_candidate(
            preview, title="One More Time", artist="Daft Punk", expected_duration=320.0, provider="soundcloud"
        )
        s_remix = link_resolver.score_audio_candidate(
            remix, title="One More Time", artist="Daft Punk", expected_duration=320.0, provider="youtube"
        )
        s_official = link_resolver.score_audio_candidate(
            official, title="One More Time", artist="Daft Punk", expected_duration=320.0, provider="youtube"
        )
        self.assertGreater(s_official, s_remix)
        self.assertGreater(s_official, s_preview)
        self.assertLess(s_preview, 0)

    def test_qobuz_and_tidal_og_title_parsers(self) -> None:
        self.assertEqual(
            link_resolver._parse_qobuz_og_title("Dreams (2001 Remaster) by Fleetwood Mac is on Qobuz.com"),
            ("Dreams (2001 Remaster)", "Fleetwood Mac"),
        )
        self.assertEqual(
            link_resolver._parse_tidal_og_title("Beyoncé - I'M THAT GIRL"),
            ("I'M THAT GIRL", "Beyoncé"),
        )

    def test_probe_url_streaming_track_preserves_catalog_metadata_and_falls_back_to_soundcloud(self) -> None:
        resolved_stub = {
            "kind": "track",
            "service": "qobuz",
            "service_label": "Qobuz",
            "source_url": "https://open.qobuz.com/track/19512574",
            "title": "Dreams (2001 Remaster)",
            "artist": "Fleetwood Mac",
            "album": "Rumours",
            "album_artist": "Fleetwood Mac",
            "year": "1977",
            "genre": "Rock",
            "duration": 257.0,
            "track_number": 2,
            "thumbnail": "https://static.qobuz.com/images/covers/32/10/0603497941032_max.jpg",
            "fallback_artwork_url": "https://static.qobuz.com/images/covers/32/10/0603497941032_600.jpg",
        }

        def fake_search(spec: str, _cookies: list[str] | None = None) -> list[dict]:
            if spec.startswith("ytsearch"):
                return [
                    {
                        "title": "Fleetwood Mac - Dreams (Official Audio)",
                        "uploader": "Fleetwood Mac - Topic",
                        "duration": 257,
                        "url": "https://www.youtube.com/watch?v=test123",
                    }
                ]
            return [
                {
                    "title": "Dreams (2001 Remaster)",
                    "uploader": "Fleetwood Mac",
                    "duration": 257,
                    "webpage_url": "https://soundcloud.com/fleetwoodmac/dreams-drm",
                },
                {
                    "title": "Dreams (2001 Remaster)",
                    "uploader": "Fleetwood Mac",
                    "duration": 256,
                    "webpage_url": "https://soundcloud.com/fleetwoodmac/dreams",
                },
            ]

        def fake_run_json(url: str, **_kwargs):
            if "youtube.com" in url:
                raise RuntimeError("YouTube requested sign-in verification (anti-bot check).")
            if "dreams-drm" in url:
                raise RuntimeError("ERROR: [soundcloud] 1027741267: This video is DRM protected")
            return {
                "webpage_url": url,
                "duration": 257,
                "formats": [
                    {"format_id": "hls_aac", "ext": "m4a", "acodec": "mp4a.40.2", "vcodec": "none", "abr": 256, "asr": 44100}
                ],
            }

        with mock.patch.object(media_engine, "resolve_streaming_link", return_value=resolved_stub), mock.patch.object(
            media_engine, "_yt_dlp_search_entries", side_effect=fake_search
        ), mock.patch.object(media_engine, "_run_yt_dlp_json", side_effect=fake_run_json):
            probe = media_engine.probe_url("https://open.qobuz.com/track/19512574", cfg={"yt_cookies_mode": "none"})

        self.assertEqual(probe["kind"], "track")
        self.assertEqual(probe["matched_from"], "Qobuz")
        self.assertEqual(probe["matched_via"], "SoundCloud")
        self.assertEqual(probe["url"], "https://soundcloud.com/fleetwoodmac/dreams")
        self.assertEqual(probe["title"], "Dreams (2001 Remaster)")
        self.assertEqual(probe["artist"], "Fleetwood Mac")
        self.assertEqual(probe["album"], "Rumours")
        self.assertEqual(probe["year"], "1977")
        self.assertTrue(probe["catalog_verified"])

    def test_probe_url_passes_browser_cookies_to_yt_dlp(self) -> None:
        captured_cmds: list[list[str]] = []

        class FakeProc:
            returncode = 0
            stdout = json.dumps(
                {
                    "webpage_url": "https://www.youtube.com/watch?v=abc123",
                    "extractor_key": "Youtube",
                    "title": "Artist - Song",
                    "uploader": "Artist",
                    "duration": 200,
                    "formats": [{"format_id": "140", "ext": "m4a", "acodec": "mp4a.40.2", "vcodec": "none", "abr": 128}],
                }
            ).encode("utf-8")
            stderr = b""

        def fake_run_cmd(cmd, **_kwargs):
            captured_cmds.append(list(cmd))
            return FakeProc()

        with mock.patch.object(media_engine, "run_cmd", side_effect=fake_run_cmd):
            res = media_engine.probe_url(
                "https://youtu.be/abc123",
                cfg={"yt_cookies_mode": "browser", "yt_cookies_browser": "firefox"},
            )

        self.assertEqual(res["title"], "Song")
        self.assertEqual(res["artist"], "Artist")
        self.assertTrue(any("--cookies-from-browser" in c and "firefox" in c for c in captured_cmds))

    def test_preview_audio_path_passthrough_for_cef_native_formats(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            mp3_file = Path(tmp) / "track.mp3"
            mp3_file.write_bytes(b"ID3test")
            out = media_engine.get_preview_audio_path(mp3_file, "tid1", 12345)
            self.assertEqual(out, mp3_file)

    def test_watched_fingerprint_deduplicates_nested_dirs_and_detects_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "Music"
            sub = root / "Spotify Local"
            album = root / "Kanye West" / "Yandhi"
            sub.mkdir(parents=True)
            album.mkdir(parents=True)
            (sub / "01 - Novacane.m4a").write_bytes(b"m4a-data")
            (album / "01 The Storm.mp3").write_bytes(b"mp3-data")
            (album / "cover.jpg").write_bytes(b"not-audio")

            idx = library_index.LibraryIndex(db_path=Path(tmp) / "test.db")
            fp1 = idx.compute_watched_fingerprint([str(sub), str(root)])
            self.assertEqual(len(fp1), 2)

            # Adding a new audio file changes fingerprint immediately
            (album / "02 New Body.mp3").write_bytes(b"mp3-data-2")
            fp2 = idx.compute_watched_fingerprint([str(sub), str(root)])
            self.assertEqual(len(fp2), 3)
            self.assertNotEqual(fp1, fp2)

    def test_windows_tk_python_prefers_console_sibling_for_pythonw(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            py = Path(tmp) / "python.exe"
            pyw = Path(tmp) / "pythonw.exe"
            py.write_bytes(b"")
            pyw.write_bytes(b"")
            with mock.patch.object(platform_utils.sys, "executable", str(pyw)):
                self.assertEqual(platform_utils._windows_tk_python(), str(py))


if __name__ == "__main__":
    unittest.main()
