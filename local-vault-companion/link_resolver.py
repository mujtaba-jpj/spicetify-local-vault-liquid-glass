"""Cross-platform streaming link resolver (Qobuz, Tidal, Apple Music, Deezer, Spotify, Amazon Music).

Zero third-party dependencies (Python stdlib only). Resolves public catalog metadata
and high-resolution artwork from streaming share links, then matches the audio stream
on yt-dlp-supported sources (YouTube Music / YouTube / SoundCloud / Bandcamp).
"""

from __future__ import annotations

import html as _html
import json
import re
import ssl
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
PREVIEW_BOT_UA = "facebookexternalhit/1.1"
API_UA = "SpicetifyLocalVault/1.2 (https://github.com/mujtaba-jpj/spicetify-local-vault-liquid-glass)"

SERVICE_LABELS: dict[str, str] = {
    "qobuz": "Qobuz",
    "tidal": "Tidal",
    "apple_music": "Apple Music",
    "deezer": "Deezer",
    "spotify": "Spotify",
    "amazon_music": "Amazon Music",
    "songlink": "Songlink",
}

_UNWANTED_MODIFIERS = (
    "live",
    "remix",
    "cover",
    "karaoke",
    "instrumental",
    "slowed",
    "reverb",
    "nightcore",
    "8d",
    "sped up",
    "reaction",
    "tutorial",
    "acoustic",
    "mashup",
    "parody",
    "concert",
    "fancam",
)

_MATCH_URI_PREFIX = "lvmatch://track"


def detect_streaming_service(url: str) -> str | None:
    """Identify whether a URL belongs to a catalog streaming service that needs metadata+match resolution."""
    raw = (url or "").strip()
    if not raw or not raw.lower().startswith(("http://", "https://")):
        return None
    try:
        host = (urllib.parse.urlparse(raw).hostname or "").lower()
    except Exception:
        return None
    if not host:
        return None

    if host == "qobuz.com" or host.endswith(".qobuz.com"):
        return "qobuz"
    if host == "tidal.com" or host.endswith(".tidal.com"):
        return "tidal"
    if host in {"music.apple.com", "itunes.apple.com", "geo.music.apple.com"}:
        return "apple_music"
    if host == "deezer.com" or host.endswith(".deezer.com") or host == "deezer.page.link":
        return "deezer"
    if host == "open.spotify.com" or host == "play.spotify.com":
        return "spotify"
    if host.startswith("music.amazon."):
        return "amazon_music"
    if host in {"song.link", "album.link", "odesli.co", "artist.link"}:
        return "songlink"
    return None


def is_match_uri(url: str) -> bool:
    return (url or "").strip().lower().startswith(_MATCH_URI_PREFIX)


def build_match_uri(
    title: str,
    artist: str,
    *,
    duration: float = 0.0,
    service: str = "",
) -> str:
    """Build a deferred audio-matching URI for album/playlist tracks resolved from streaming links."""
    params: dict[str, str] = {
        "title": (title or "").strip(),
        "artist": (artist or "").strip(),
    }
    if duration and float(duration) > 0:
        params["duration"] = str(round(float(duration), 1))
    if service:
        params["service"] = service
    return f"{_MATCH_URI_PREFIX}?{urllib.parse.urlencode(params)}"


def parse_match_uri(url: str) -> dict[str, Any] | None:
    if not is_match_uri(url):
        return None
    parsed = urllib.parse.urlparse(url.strip())
    qs = urllib.parse.parse_qs(parsed.query)
    title = (qs.get("title", [""])[0] or "").strip()
    artist = (qs.get("artist", [""])[0] or "").strip()
    try:
        duration = float(qs.get("duration", ["0"])[0] or 0)
    except ValueError:
        duration = 0.0
    service = (qs.get("service", [""])[0] or "").strip()
    if not title and not artist:
        return None
    return {
        "title": title,
        "artist": artist,
        "duration": duration,
        "service": service,
    }


def _ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.options |= getattr(ssl, "OP_IGNORE_UNEXPECTED_EOF", 0)
    return ctx


def _http_get_text(
    url: str,
    *,
    user_agent: str = BROWSER_UA,
    timeout: float = 12.0,
    max_bytes: int = 512_000,
) -> tuple[str, str]:
    """Fetch URL and return (text, final_url)."""
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": user_agent,
            "Accept-Language": "en-US,en;q=0.9",
            "Connection": "close",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout, context=_ssl_context()) as resp:
        final_url = resp.geturl() or url
        raw = resp.read(max_bytes)
    return raw.decode("utf-8", errors="replace"), final_url


def _http_get_json(url: str, *, user_agent: str = API_UA, timeout: float = 10.0) -> dict[str, Any]:
    text, _ = _http_get_text(url, user_agent=user_agent, timeout=timeout, max_bytes=1_048_576)
    data = json.loads(text)
    return data if isinstance(data, dict) else {}


def _parse_meta_tags(html_text: str) -> dict[str, list[str]]:
    """Extract HTML <meta> property/name -> content values cleanly."""
    out: dict[str, list[str]] = {}
    for tag in re.findall(r"<meta\b[^>]*>", html_text or "", flags=re.IGNORECASE):
        key_m = re.search(r'(?:property|name)\s*=\s*["\']([^"\']+)["\']', tag, flags=re.IGNORECASE)
        val_m = re.search(r'content\s*=\s*["\']([^"\']*)["\']', tag, flags=re.IGNORECASE)
        if not key_m or not val_m:
            continue
        key = key_m.group(1).strip().lower()
        val = _html.unescape(val_m.group(1)).strip()
        if key and val:
            out.setdefault(key, []).append(val)
    return out


def _first_meta(metas: dict[str, list[str]], *keys: str) -> str:
    for k in keys:
        vals = metas.get(k.lower())
        if vals:
            return vals[0]
    return ""


def _upgrade_qobuz_artwork(url: str) -> tuple[str, str]:
    raw = (url or "").strip()
    if not raw:
        return "", ""
    hi = re.sub(r"_(?:50|150|230|300)\.jpg(\?.*)?$", r"_600.jpg\1", raw)
    max_art = re.sub(r"_(?:50|150|230|300|600)\.jpg(\?.*)?$", r"_max.jpg\1", raw)
    return max_art, hi if hi != max_art else raw


def _upgrade_tidal_artwork(url: str) -> tuple[str, str]:
    raw = (url or "").strip()
    if not raw:
        return "", ""
    hi = re.sub(r"/\d+x\d+\.jpg(\?.*)?$", r"/1280x1280.jpg\1", raw)
    return hi, raw if hi != raw else ""


def _upgrade_itunes_artwork(url: str) -> tuple[str, str]:
    raw = (url or "").strip()
    if not raw:
        return "", ""
    hi = re.sub(r"/\d+x\d+bb(\.[a-z]+)$", r"/1200x1200bb\1", raw)
    fb = re.sub(r"/\d+x\d+bb(\.[a-z]+)$", r"/600x600bb\1", raw)
    return hi, fb if fb != hi else raw


def _extract_year(raw: str | None) -> str:
    m = re.search(r"(\d{4})", str(raw or ""))
    return m.group(1) if m else ""


def _norm_tokens(text: str) -> set[str]:
    clean = re.sub(r"[^\w\s]", " ", (text or "").lower())
    return {t for t in clean.split() if len(t) >= 2 and t not in {"the", "and", "feat", "ft", "official", "audio", "video"}}


# ---------------------------------------------------------------------------
# Public Catalog Helpers (Deezer & iTunes Lookup / Search)
# ---------------------------------------------------------------------------

def _deezer_album_to_resolved(data: dict[str, Any], source_url: str, service: str) -> dict[str, Any]:
    album_title = (data.get("title") or "Album").strip()
    artist = ((data.get("artist") or {}).get("name") or "Unknown Artist").strip()
    year = _extract_year(data.get("release_date"))
    genres = [g.get("name") for g in ((data.get("genres") or {}).get("data") or []) if g.get("name")]
    genre = genres[0] if genres else ""
    cover = data.get("cover_xl") or data.get("cover_big") or data.get("cover_medium") or ""
    cover_fb = data.get("cover_big") or data.get("cover_medium") or ""
    tracks_raw = (data.get("tracks") or {}).get("data") or []
    entries = []
    for idx, tr in enumerate(tracks_raw, start=1):
        tr_artist = ((tr.get("artist") or {}).get("name") or artist).strip()
        tr_title = (tr.get("title") or "Untitled").strip()
        dur = float(tr.get("duration") or 0)
        entries.append(
            {
                "index": idx,
                "url": build_match_uri(tr_title, tr_artist, duration=dur, service=service),
                "title": tr_title,
                "artist": tr_artist,
                "album": album_title,
                "duration": dur,
                "thumbnail": cover,
                "fallback_artwork_url": cover_fb,
            }
        )
    return {
        "kind": "playlist",
        "service": service,
        "service_label": SERVICE_LABELS.get(service, service.title()),
        "source_url": source_url,
        "title": album_title,
        "artist": artist,
        "album": album_title,
        "album_artist": artist,
        "year": year,
        "genre": genre,
        "thumbnail": cover,
        "fallback_artwork_url": cover_fb,
        "entries": entries,
    }


def _deezer_track_to_resolved(data: dict[str, Any], source_url: str, service: str) -> dict[str, Any]:
    title = (data.get("title") or "Untitled").strip()
    contributors = [c.get("name").strip() for c in (data.get("contributors") or []) if c.get("name")]
    primary_artist = ((data.get("artist") or {}).get("name") or "").strip()
    artist = ", ".join(dict.fromkeys(contributors)) if contributors else (primary_artist or "Unknown Artist")
    alb_obj = data.get("album") or {}
    album = (alb_obj.get("title") or "Single").strip()
    year = _extract_year(data.get("release_date") or alb_obj.get("release_date"))
    cover = alb_obj.get("cover_xl") or alb_obj.get("cover_big") or alb_obj.get("cover_medium") or ""
    cover_fb = alb_obj.get("cover_big") or alb_obj.get("cover_medium") or ""
    return {
        "kind": "track",
        "service": service,
        "service_label": SERVICE_LABELS.get(service, service.title()),
        "source_url": source_url,
        "title": title,
        "artist": artist,
        "album": album,
        "album_artist": primary_artist or artist,
        "year": year,
        "genre": "",
        "duration": float(data.get("duration") or 0),
        "track_number": int(data.get("track_position") or 0),
        "thumbnail": cover,
        "fallback_artwork_url": cover_fb,
    }


def _lookup_album_by_upc(upc: str, source_url: str, service: str) -> dict[str, Any] | None:
    clean_upc = re.sub(r"\D+", "", upc or "")
    if len(clean_upc) < 11:
        return None
    # Try Deezer UPC lookup (try both exact and leading-zero-trimmed 12-digit form)
    candidates = [clean_upc]
    if clean_upc.startswith("0") and len(clean_upc) == 13:
        candidates.append(clean_upc[1:])
    for code in candidates:
        try:
            data = _http_get_json(f"https://api.deezer.com/album/upc:{code}", timeout=8.0)
            if data and data.get("id") and not data.get("error"):
                tracks = (data.get("tracks") or {}).get("data") or []
                if tracks:
                    return _deezer_album_to_resolved(data, source_url, service)
        except Exception:
            continue

    # Fallback: iTunes UPC lookup
    for code in candidates:
        try:
            res = _http_get_json(
                f"https://itunes.apple.com/lookup?upc={urllib.parse.quote(code)}&entity=song",
                timeout=8.0,
            )
            parsed = _itunes_results_to_album(res.get("results") or [], source_url, service)
            if parsed:
                return parsed
        except Exception:
            continue
    return None


def _itunes_results_to_album(results: list[dict[str, Any]], source_url: str, service: str) -> dict[str, Any] | None:
    if not results:
        return None
    coll = next((r for r in results if r.get("wrapperType") == "collection"), results[0])
    tracks = [r for r in results if r.get("wrapperType") == "track" and r.get("kind") in {"song", None}]
    if not tracks:
        return None
    album_title = (coll.get("collectionName") or tracks[0].get("collectionName") or "Album").strip()
    album_artist = (coll.get("artistName") or tracks[0].get("artistName") or "Unknown Artist").strip()
    year = _extract_year(coll.get("releaseDate") or tracks[0].get("releaseDate"))
    genre = (coll.get("primaryGenreName") or tracks[0].get("primaryGenreName") or "").strip()
    art, art_fb = _upgrade_itunes_artwork(coll.get("artworkUrl100") or tracks[0].get("artworkUrl100") or "")

    tracks.sort(key=lambda r: (int(r.get("discNumber") or 1), int(r.get("trackNumber") or 0)))
    entries = []
    for idx, tr in enumerate(tracks, start=1):
        tr_title = (tr.get("trackName") or "Untitled").strip()
        tr_artist = (tr.get("artistName") or album_artist).strip()
        dur = round(float(tr.get("trackTimeMillis") or 0) / 1000.0, 2)
        entries.append(
            {
                "index": idx,
                "url": build_match_uri(tr_title, tr_artist, duration=dur, service=service),
                "title": tr_title,
                "artist": tr_artist,
                "album": album_title,
                "duration": dur,
                "thumbnail": art,
                "fallback_artwork_url": art_fb,
            }
        )
    return {
        "kind": "playlist",
        "service": service,
        "service_label": SERVICE_LABELS.get(service, service.title()),
        "source_url": source_url,
        "title": album_title,
        "artist": album_artist,
        "album": album_title,
        "album_artist": album_artist,
        "year": year,
        "genre": genre,
        "thumbnail": art,
        "fallback_artwork_url": art_fb,
        "entries": entries,
    }


def _search_catalog_album(artist: str, album: str, source_url: str, service: str) -> dict[str, Any] | None:
    """Find an album's full tracklist via Deezer or iTunes search when we only have artist + album title."""
    q = f"{artist} {album}".strip()
    if not q:
        return None
    target_alb = _norm_tokens(album)
    target_art = _norm_tokens(artist)

    try:
        dz = _http_get_json(
            f"https://api.deezer.com/search/album?q={urllib.parse.quote(q)}&limit=5",
            timeout=8.0,
        )
        for cand in dz.get("data") or []:
            c_alb = _norm_tokens(cand.get("title") or "")
            c_art = _norm_tokens((cand.get("artist") or {}).get("name") or "")
            if (not target_alb or target_alb & c_alb) and (not target_art or target_art & c_art):
                full = _http_get_json(f"https://api.deezer.com/album/{cand['id']}", timeout=8.0)
                if full and (full.get("tracks") or {}).get("data"):
                    return _deezer_album_to_resolved(full, source_url, service)
    except Exception:
        pass

    try:
        it = _http_get_json(
            f"https://itunes.apple.com/search?term={urllib.parse.quote(q)}&entity=album&limit=5",
            timeout=8.0,
        )
        for cand in it.get("results") or []:
            cid = cand.get("collectionId")
            c_alb = _norm_tokens(cand.get("collectionName") or "")
            c_art = _norm_tokens(cand.get("artistName") or "")
            if cid and (not target_alb or target_alb & c_alb) and (not target_art or target_art & c_art):
                full = _http_get_json(f"https://itunes.apple.com/lookup?id={cid}&entity=song", timeout=8.0)
                parsed = _itunes_results_to_album(full.get("results") or [], source_url, service)
                if parsed:
                    return parsed
    except Exception:
        pass
    return None


def _enrich_track_from_catalog(meta: dict[str, Any]) -> dict[str, Any]:
    """Fill missing duration/album/year/genre/artwork for a resolved single track via Deezer/iTunes."""
    title = (meta.get("title") or "").strip()
    artist = (meta.get("artist") or "").strip()
    if not title or (meta.get("duration") and meta.get("album") not in {"", "Single", "Singles"} and meta.get("thumbnail")):
        return meta

    q = f"{artist} {title}".strip()
    target_t = _norm_tokens(title)
    target_a = _norm_tokens(artist)
    try:
        dz = _http_get_json(
            f"https://api.deezer.com/search/track?q={urllib.parse.quote(q)}&limit=5",
            timeout=7.0,
        )
        for cand in dz.get("data") or []:
            ct = _norm_tokens(cand.get("title") or "")
            ca = _norm_tokens((cand.get("artist") or {}).get("name") or "")
            if target_t and not (target_t & ct):
                continue
            if target_a and not (target_a & ca):
                continue
            if not meta.get("duration") and cand.get("duration"):
                meta["duration"] = float(cand["duration"])
            alb = (cand.get("album") or {}).get("title") or ""
            if alb and meta.get("album") in {"", "Single", "Singles"}:
                meta["album"] = alb
            if not meta.get("thumbnail"):
                cov = (cand.get("album") or {}).get("cover_xl") or (cand.get("album") or {}).get("cover_big") or ""
                if cov:
                    meta["thumbnail"] = cov
            break
    except Exception:
        pass
    return meta


# ---------------------------------------------------------------------------
# Per-Service Metadata Resolvers
# ---------------------------------------------------------------------------

def _fetch_songlink_data(url: str) -> dict[str, Any] | None:
    """Fetch Songlink/Odesli SSR __NEXT_DATA__ for cross-platform entity metadata & links."""
    try:
        html_text, _ = _http_get_text(f"https://song.link/{url}", user_agent=BROWSER_UA, timeout=12.0, max_bytes=700_000)
    except Exception:
        return None
    m = re.search(r'<script[^>]+id=["\']__NEXT_DATA__["\'][^>]*>(.*?)</script>', html_text, flags=re.S | re.I)
    if not m:
        return None
    try:
        data = json.loads(m.group(1))
    except json.JSONDecodeError:
        return None
    page_data = ((data.get("props") or {}).get("pageProps") or {}).get("pageData") or {}
    entity = page_data.get("entityData") or {}
    if not entity:
        return None

    platform_links: dict[str, str] = {}
    for sec in page_data.get("sections") or []:
        for link in sec.get("links") or []:
            plat = link.get("platform")
            lurl = link.get("url")
            if plat and lurl and str(lurl).startswith("http"):
                platform_links[plat] = str(lurl)

    return {
        "title": (entity.get("title") or "").strip(),
        "artist": (entity.get("artistName") or "").strip(),
        "type": (entity.get("type") or "song").strip().lower(),
        "thumbnail": (entity.get("thumbnailUrl") or "").strip(),
        "links": platform_links,
    }


def _resolve_deezer(url: str) -> dict[str, Any]:
    target = url
    parsed = urllib.parse.urlparse(target)
    if (parsed.hostname or "").lower() in {"deezer.page.link", "link.deezer.com"}:
        _, target = _http_get_text(target, user_agent=BROWSER_UA, timeout=10.0, max_bytes=4096)

    m = re.search(r"/(track|album|playlist)/(\d+)", urllib.parse.urlparse(target).path, flags=re.I)
    if not m:
        raise RuntimeError("Could not recognize Deezer track, album, or playlist ID in URL")
    kind, item_id = m.group(1).lower(), m.group(2)
    data = _http_get_json(f"https://api.deezer.com/{kind}/{item_id}", timeout=10.0)
    if not data or data.get("error"):
        err_msg = (data.get("error") or {}).get("message") if isinstance(data.get("error"), dict) else "Deezer item not found"
        raise RuntimeError(f"Deezer lookup failed: {err_msg}")

    if kind == "track":
        return _deezer_track_to_resolved(data, url, "deezer")
    if kind == "album":
        return _deezer_album_to_resolved(data, url, "deezer")

    # Playlist
    pl_title = (data.get("title") or "Deezer Playlist").strip()
    creator = ((data.get("creator") or {}).get("name") or "Various Artists").strip()
    cover = data.get("picture_xl") or data.get("picture_big") or data.get("picture_medium") or ""
    tracks_raw = (data.get("tracks") or {}).get("data") or []
    entries = []
    for idx, tr in enumerate(tracks_raw, start=1):
        tr_artist = ((tr.get("artist") or {}).get("name") or "Unknown Artist").strip()
        tr_title = (tr.get("title") or "Untitled").strip()
        dur = float(tr.get("duration") or 0)
        tr_cov = (tr.get("album") or {}).get("cover_xl") or cover
        entries.append(
            {
                "index": idx,
                "url": build_match_uri(tr_title, tr_artist, duration=dur, service="deezer"),
                "title": tr_title,
                "artist": tr_artist,
                "album": (tr.get("album") or {}).get("title") or pl_title,
                "duration": dur,
                "thumbnail": tr_cov,
            }
        )
    return {
        "kind": "playlist",
        "service": "deezer",
        "service_label": "Deezer",
        "source_url": url,
        "title": pl_title,
        "artist": creator,
        "album": pl_title,
        "album_artist": creator,
        "year": "",
        "genre": "",
        "thumbnail": cover,
        "fallback_artwork_url": cover,
        "entries": entries,
    }


def _resolve_apple_music(url: str) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(url)
    qs = urllib.parse.parse_qs(parsed.query)
    path_parts = [p for p in parsed.path.split("/") if p]
    country = path_parts[0].lower() if path_parts and re.fullmatch(r"[a-z]{2}", path_parts[0], re.I) else "us"

    track_id = (qs.get("i", [""])[0] or "").strip()
    if not track_id:
        m_song = re.search(r"/song/(?:[^/]+/)?(\d+)", parsed.path, flags=re.I)
        if m_song:
            track_id = m_song.group(1)

    if track_id and track_id.isdigit():
        res = _http_get_json(f"https://itunes.apple.com/lookup?id={track_id}&country={country}", timeout=10.0)
        items = [r for r in (res.get("results") or []) if r.get("wrapperType") == "track"]
        if not items and country != "us":
            res = _http_get_json(f"https://itunes.apple.com/lookup?id={track_id}", timeout=10.0)
            items = [r for r in (res.get("results") or []) if r.get("wrapperType") == "track"]
        if items:
            tr = items[0]
            art, art_fb = _upgrade_itunes_artwork(tr.get("artworkUrl100") or "")
            return {
                "kind": "track",
                "service": "apple_music",
                "service_label": "Apple Music",
                "source_url": url,
                "title": (tr.get("trackName") or "Untitled").strip(),
                "artist": (tr.get("artistName") or "Unknown Artist").strip(),
                "album": (tr.get("collectionName") or "Single").strip(),
                "album_artist": (tr.get("artistName") or "Unknown Artist").strip(),
                "year": _extract_year(tr.get("releaseDate")),
                "genre": (tr.get("primaryGenreName") or "").strip(),
                "duration": round(float(tr.get("trackTimeMillis") or 0) / 1000.0, 2),
                "track_number": int(tr.get("trackNumber") or 0),
                "thumbnail": art,
                "fallback_artwork_url": art_fb,
            }

    m_alb = re.search(r"/album/(?:[^/]+/)?(?:id)?(\d+)", parsed.path, flags=re.I)
    if m_alb:
        alb_id = m_alb.group(1)
        res = _http_get_json(f"https://itunes.apple.com/lookup?id={alb_id}&entity=song&country={country}", timeout=10.0)
        parsed_alb = _itunes_results_to_album(res.get("results") or [], url, "apple_music")
        if not parsed_alb and country != "us":
            res = _http_get_json(f"https://itunes.apple.com/lookup?id={alb_id}&entity=song", timeout=10.0)
            parsed_alb = _itunes_results_to_album(res.get("results") or [], url, "apple_music")
        if parsed_alb:
            return parsed_alb

    # Fallback: Songlink / page OpenGraph
    sl = _fetch_songlink_data(url)
    if sl and sl.get("title"):
        return _songlink_to_resolved(sl, url, "apple_music")
    raise RuntimeError("Could not resolve Apple Music track or album metadata from URL")


def _parse_qobuz_og_title(raw: str) -> tuple[str, str]:
    cleaned = re.sub(r"\s+is\s+on\s+Qobuz(?:\.com)?\s*$", "", raw or "", flags=re.I).strip()
    cleaned = re.sub(r"\s*\|\s*Qobuz\s*$", "", cleaned, flags=re.I).strip()
    m = re.match(r"^(.+?)\s+by\s+(.+)$", cleaned, flags=re.I)
    if m:
        return m.group(1).strip(), m.group(2).strip()
    return cleaned, "Unknown Artist"


def _resolve_qobuz(url: str) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(url)
    path = parsed.path.rstrip("/")
    m_track = re.search(r"/track/(?:[^/]+/)?([a-zA-Z0-9]+)$", path, flags=re.I)
    m_album = re.search(r"/album/(?:[^/]+/)?([a-zA-Z0-9]+)$", path, flags=re.I)
    if not m_track and not m_album:
        raise RuntimeError("Could not recognize Qobuz track or album ID in URL")

    kind = "track" if m_track else "album"
    item_id = (m_track or m_album).group(1)  # type: ignore[union-attr]
    open_url = f"https://open.qobuz.com/{kind}/{item_id}"

    metas: dict[str, list[str]] = {}
    try:
        html_text, _ = _http_get_text(open_url, user_agent=PREVIEW_BOT_UA, timeout=10.0, max_bytes=128_000)
        metas = _parse_meta_tags(html_text)
    except Exception:
        metas = {}

    og_title = _first_meta(metas, "og:title")
    title, artist = _parse_qobuz_og_title(og_title) if og_title else ("", "")
    og_img = _first_meta(metas, "og:image")
    art, art_fb = _upgrade_qobuz_artwork(og_img)
    year = _extract_year(_first_meta(metas, "music:release_date"))

    if kind == "album":
        # Qobuz album IDs are very often 13-digit UPCs — resolve full tracklist directly!
        alb_resolved = _lookup_album_by_upc(item_id, url, "qobuz")
        if not alb_resolved and title and artist:
            alb_resolved = _search_catalog_album(artist, title, url, "qobuz")
        if alb_resolved:
            if title:
                alb_resolved["title"] = title
                alb_resolved["album"] = title
            if artist and artist != "Unknown Artist":
                alb_resolved["artist"] = artist
                alb_resolved["album_artist"] = artist
            if year:
                alb_resolved["year"] = year
            if art:
                alb_resolved["thumbnail"] = art
                alb_resolved["fallback_artwork_url"] = art_fb or alb_resolved.get("fallback_artwork_url", "")
            return alb_resolved
        raise RuntimeError("Could not load tracklist for this Qobuz album URL")

    # Single track
    if not title:
        raise RuntimeError("Could not read metadata for this Qobuz track URL")

    album_name = "Single"
    genre = ""
    duration = 0.0
    track_number = 0
    music_album_url = _first_meta(metas, "music:album")
    alb_id_m = re.search(r"/album/([a-zA-Z0-9]+)", music_album_url)
    if alb_id_m:
        alb_info = _lookup_album_by_upc(alb_id_m.group(1), url, "qobuz")
        if alb_info:
            album_name = alb_info.get("album") or album_name
            genre = alb_info.get("genre") or genre
            t_tokens = _norm_tokens(title)
            for idx, entry in enumerate(alb_info.get("entries") or [], start=1):
                if t_tokens and (t_tokens <= _norm_tokens(entry.get("title") or "") or _norm_tokens(entry.get("title") or "") <= t_tokens):
                    duration = float(entry.get("duration") or 0)
                    track_number = idx
                    break

    resolved: dict[str, Any] = {
        "kind": "track",
        "service": "qobuz",
        "service_label": "Qobuz",
        "source_url": url,
        "title": title,
        "artist": artist or "Unknown Artist",
        "album": album_name,
        "album_artist": artist or "Unknown Artist",
        "year": year,
        "genre": genre,
        "duration": duration,
        "track_number": track_number,
        "thumbnail": art,
        "fallback_artwork_url": art_fb,
    }
    return _enrich_track_from_catalog(resolved)


def _parse_tidal_og_title(raw: str) -> tuple[str, str]:
    cleaned = re.sub(r"\s+on\s+TIDAL\s*$", "", raw or "", flags=re.I).strip()
    m = re.match(r"^(.+?)\s+[-–—]\s+(.+)$", cleaned)
    if m:
        return m.group(2).strip(), m.group(1).strip()
    m_by = re.match(r"^(.+?)\s+by\s+(.+)$", cleaned, flags=re.I)
    if m_by:
        return m_by.group(1).strip(), m_by.group(2).strip()
    return cleaned, "Unknown Artist"


def _resolve_tidal(url: str) -> dict[str, Any]:
    parsed = urllib.parse.urlparse(url)
    m = re.search(r"/(?:browse/)?(track|album)/(\d+)", parsed.path, flags=re.I)
    if not m:
        sl = _fetch_songlink_data(url)
        if sl and sl.get("title"):
            return _songlink_to_resolved(sl, url, "tidal")
        raise RuntimeError("Could not recognize Tidal track or album ID in URL")

    kind, item_id = m.group(1).lower(), m.group(2)
    browse_url = f"https://tidal.com/browse/{kind}/{item_id}"

    # Gather public OpenGraph tags from Tidal + cross-platform links from Songlink
    og_title = ""
    og_img = ""
    try:
        html_text, _ = _http_get_text(browse_url, user_agent=BROWSER_UA, timeout=10.0, max_bytes=128_000)
        metas = _parse_meta_tags(html_text)
        og_title = _first_meta(metas, "og:title")
        og_img = _first_meta(metas, "og:image")
    except Exception:
        pass

    sl = _fetch_songlink_data(browse_url)
    title, artist = _parse_tidal_og_title(og_title) if og_title else ("", "")
    if sl:
        if not title and sl.get("title"):
            title = sl["title"]
        if (not artist or artist == "Unknown Artist") and sl.get("artist"):
            artist = sl["artist"]
    art, art_fb = _upgrade_tidal_artwork(og_img or (sl.get("thumbnail") if sl else "") or "")
    direct_links = (sl or {}).get("links") or {}

    if kind == "album":
        alb_resolved: dict[str, Any] | None = None
        dz_url = direct_links.get("deezer")
        if dz_url and "/album/" in dz_url:
            try:
                alb_resolved = _resolve_deezer(dz_url)
                alb_resolved["service"] = "tidal"
                alb_resolved["service_label"] = "Tidal"
                alb_resolved["source_url"] = url
            except Exception:
                alb_resolved = None
        if not alb_resolved and title and artist:
            alb_resolved = _search_catalog_album(artist, title, url, "tidal")
        if alb_resolved:
            if title:
                alb_resolved["title"] = title
                alb_resolved["album"] = title
            if artist and artist != "Unknown Artist":
                alb_resolved["artist"] = artist
                alb_resolved["album_artist"] = artist
            if art:
                alb_resolved["thumbnail"] = art
                alb_resolved["fallback_artwork_url"] = art_fb or alb_resolved.get("fallback_artwork_url", "")
            return alb_resolved
        raise RuntimeError("Could not load tracklist for this Tidal album URL")

    if not title:
        raise RuntimeError("Could not read metadata for this Tidal track URL")

    resolved: dict[str, Any] = {
        "kind": "track",
        "service": "tidal",
        "service_label": "Tidal",
        "source_url": url,
        "title": title,
        "artist": artist or "Unknown Artist",
        "album": "Single",
        "album_artist": artist or "Unknown Artist",
        "year": "",
        "genre": "",
        "duration": 0.0,
        "track_number": 0,
        "thumbnail": art,
        "fallback_artwork_url": art_fb,
        "direct_links": direct_links,
    }
    dz_url = direct_links.get("deezer")
    if dz_url and "/track/" in dz_url:
        try:
            dz_info = _resolve_deezer(dz_url)
            resolved["album"] = dz_info.get("album") or resolved["album"]
            resolved["year"] = dz_info.get("year") or resolved["year"]
            resolved["duration"] = dz_info.get("duration") or resolved["duration"]
            resolved["track_number"] = dz_info.get("track_number") or resolved["track_number"]
            if not resolved["thumbnail"] and dz_info.get("thumbnail"):
                resolved["thumbnail"] = dz_info["thumbnail"]
        except Exception:
            pass
    return _enrich_track_from_catalog(resolved)


def _songlink_to_resolved(sl: dict[str, Any], url: str, service: str) -> dict[str, Any]:
    title = sl.get("title") or "Untitled"
    artist = sl.get("artist") or "Unknown Artist"
    thumb = sl.get("thumbnail") or ""
    links = sl.get("links") or {}
    is_album = sl.get("type") == "album"

    if is_album:
        alb_resolved: dict[str, Any] | None = None
        dz_url = links.get("deezer")
        if dz_url and "/album/" in dz_url:
            try:
                alb_resolved = _resolve_deezer(dz_url)
                alb_resolved["service"] = service
                alb_resolved["service_label"] = SERVICE_LABELS.get(service, service.title())
                alb_resolved["source_url"] = url
            except Exception:
                alb_resolved = None
        if not alb_resolved:
            alb_resolved = _search_catalog_album(artist, title, url, service)
        if alb_resolved:
            if thumb and not alb_resolved.get("thumbnail"):
                alb_resolved["thumbnail"] = thumb
            return alb_resolved
        raise RuntimeError(f"Could not load tracklist for this {SERVICE_LABELS.get(service, service)} album URL")

    resolved: dict[str, Any] = {
        "kind": "track",
        "service": service,
        "service_label": SERVICE_LABELS.get(service, service.title()),
        "source_url": url,
        "title": title,
        "artist": artist,
        "album": "Single",
        "album_artist": artist,
        "year": "",
        "genre": "",
        "duration": 0.0,
        "track_number": 0,
        "thumbnail": thumb,
        "fallback_artwork_url": thumb,
        "direct_links": links,
    }
    dz_url = links.get("deezer")
    if dz_url and "/track/" in dz_url:
        try:
            dz_info = _resolve_deezer(dz_url)
            resolved["album"] = dz_info.get("album") or resolved["album"]
            resolved["year"] = dz_info.get("year") or resolved["year"]
            resolved["duration"] = dz_info.get("duration") or resolved["duration"]
            resolved["track_number"] = dz_info.get("track_number") or resolved["track_number"]
            if not resolved["thumbnail"] and dz_info.get("thumbnail"):
                resolved["thumbnail"] = dz_info["thumbnail"]
        except Exception:
            pass
    return _enrich_track_from_catalog(resolved)


def _resolve_spotify(url: str) -> dict[str, Any]:
    sl = _fetch_songlink_data(url)
    if sl and sl.get("title"):
        return _songlink_to_resolved(sl, url, "spotify")

    # Fallback: Spotify OpenGraph tags
    html_text, _ = _http_get_text(url, user_agent=PREVIEW_BOT_UA, timeout=10.0, max_bytes=128_000)
    metas = _parse_meta_tags(html_text)
    og_type = _first_meta(metas, "og:type").lower()
    og_title = _first_meta(metas, "og:title")
    og_desc = _first_meta(metas, "og:description")
    og_img = _first_meta(metas, "og:image")
    if not og_title:
        raise RuntimeError("Could not read metadata from Spotify URL")

    if og_type == "music.album" or "/album/" in url:
        # e.g. "Listen to Discovery - Album by Daft Punk | Spotify"
        m = re.match(r"^(?:Listen to\s+)?(.+?)\s*-\s*Album by\s+(.+?)(?:\s*\|\s*Spotify)?$", og_title, flags=re.I)
        alb_title = m.group(1).strip() if m else og_title
        artist = m.group(2).strip() if m else (og_desc.split("·")[0].strip() if "·" in og_desc else "Unknown Artist")
        alb = _search_catalog_album(artist, alb_title, url, "spotify")
        if alb:
            return alb
        raise RuntimeError("Could not load tracklist for this Spotify album URL")

    parts = [p.strip() for p in og_desc.split("·") if p.strip()]
    artist = parts[0] if parts else "Unknown Artist"
    album = parts[1] if len(parts) >= 3 and parts[1].lower() not in {"song", "single"} else "Single"
    year = _extract_year(og_desc)
    return _enrich_track_from_catalog(
        {
            "kind": "track",
            "service": "spotify",
            "service_label": "Spotify",
            "source_url": url,
            "title": og_title,
            "artist": artist,
            "album": album,
            "album_artist": artist,
            "year": year,
            "genre": "",
            "duration": 0.0,
            "track_number": 0,
            "thumbnail": og_img,
            "fallback_artwork_url": og_img,
        }
    )


def resolve_streaming_link(url: str) -> dict[str, Any]:
    """Resolve public track or album metadata for a supported streaming service link."""
    service = detect_streaming_service(url)
    if not service:
        raise ValueError("Unsupported streaming link")
    if service == "deezer":
        return _resolve_deezer(url)
    if service == "apple_music":
        return _resolve_apple_music(url)
    if service == "qobuz":
        return _resolve_qobuz(url)
    if service == "tidal":
        return _resolve_tidal(url)
    if service == "spotify":
        return _resolve_spotify(url)

    sl = _fetch_songlink_data(url)
    if sl and sl.get("title"):
        return _songlink_to_resolved(sl, url, service)
    raise RuntimeError(f"Could not resolve metadata for this {SERVICE_LABELS.get(service, service)} link")


# ---------------------------------------------------------------------------
# Smart Duration-Aware Audio Stream Matcher (YouTube / SoundCloud / Bandcamp)
# ---------------------------------------------------------------------------

def score_audio_candidate(
    candidate: dict[str, Any],
    *,
    title: str,
    artist: str,
    expected_duration: float = 0.0,
    provider: str = "youtube",
) -> float:
    """Score a yt-dlp search candidate for accuracy, preferring official full-length audio."""
    c_title = (candidate.get("title") or "").strip()
    c_uploader = (candidate.get("uploader") or candidate.get("channel") or "").strip()
    c_dur = float(candidate.get("duration") or 0)
    low_title = c_title.lower()
    low_orig = (title or "").lower()
    low_uploader = c_uploader.lower()

    score = 0.0

    # Strongly penalize SoundCloud Go+ 30-second previews or empty clips when full track expected
    if expected_duration >= 60 and 0 < c_dur <= 35:
        score -= 120.0
    elif expected_duration > 0 and c_dur > 0:
        diff = abs(c_dur - expected_duration)
        if diff <= 4:
            score += 42.0
        elif diff <= 10:
            score += 28.0
        elif diff <= 25:
            score += 12.0
        elif diff > 60:
            score -= 30.0

    # Title token overlap
    want_t = _norm_tokens(title)
    got_t = _norm_tokens(c_title)
    if want_t and got_t:
        overlap = len(want_t & got_t) / max(1, len(want_t))
        score += overlap * 32.0

    # Artist match in channel/uploader or title
    want_a = _norm_tokens(artist)
    got_a = _norm_tokens(f"{c_uploader} {c_title}")
    if want_a and got_a:
        overlap_a = len(want_a & got_a) / max(1, len(want_a))
        score += overlap_a * 22.0

    # Prefer official audio & YouTube Music Topic uploads over videos/covers
    if "- topic" in low_uploader or "official audio" in low_title:
        score += 16.0
    elif "official" in low_title and "video" not in low_title:
        score += 8.0
    elif "vevo" in low_uploader:
        score += 6.0

    # Penalize unwanted variants (live, remix, slowed, cover, etc.) unless present in source title
    for mod in _UNWANTED_MODIFIERS:
        if re.search(rf"\b{re.escape(mod)}\b", low_title) and not re.search(rf"\b{re.escape(mod)}\b", low_orig):
            score -= 26.0

    if provider == "youtube":
        score += 3.0  # slight preference when tied for reliable high-bitrate AAC/Opus

    return score


def find_audio_matches(
    title: str,
    artist: str,
    *,
    duration: float = 0.0,
    direct_links: dict[str, str] | None = None,
    search_fn: Callable[[str], list[dict[str, Any]]] | None = None,
    limit: int = 4,
    providers: tuple[str, ...] = ("youtube", "soundcloud"),
) -> list[dict[str, str]]:
    """Return ranked playable yt-dlp stream candidates (YouTube / SoundCloud / Bandcamp)."""
    out: list[dict[str, str]] = []
    seen_urls: set[str] = set()

    def _push(url: str, provider: str, matched_title: str) -> None:
        u = (url or "").strip()
        if not u or u in seen_urls or not u.startswith(("http://", "https://")):
            return
        seen_urls.add(u)
        out.append({"url": u, "provider": provider, "matched_title": (matched_title or title).strip()})

    links = direct_links or {}
    for key, label, pkey in (
        ("youtubeMusic", "YouTube Music", "youtube"),
        ("youtube", "YouTube", "youtube"),
        ("bandcamp", "Bandcamp", "bandcamp"),
        ("soundcloud", "SoundCloud", "soundcloud"),
    ):
        if pkey in providers or pkey == "bandcamp":
            cand_url = (links.get(key) or "").strip()
            if cand_url.startswith(("http://", "https://")):
                _push(cand_url, label, title)

    if search_fn is None or len(out) >= limit:
        return out[:limit]

    clean_artist = "" if (artist or "").strip().lower() in {"unknown artist", "various artists"} else (artist or "").strip()
    query_core = f"{clean_artist} - {title}".strip(" -") if clean_artist else (title or "").strip()
    if not query_core:
        return out[:limit]

    provider_specs = {
        "youtube": ("YouTube", f"ytsearch5:{query_core} official audio"),
        "soundcloud": ("SoundCloud", f"scsearch5:{query_core}"),
    }

    scored: list[tuple[float, dict[str, str]]] = []
    for pkey in providers:
        if pkey not in provider_specs:
            continue
        provider_label, search_spec = provider_specs[pkey]
        try:
            entries = search_fn(search_spec) or []
        except Exception:
            entries = []
        per_provider: list[tuple[float, dict[str, str]]] = []
        for entry in entries:
            cand_url = (entry.get("webpage_url") or entry.get("url") or "").strip()
            if not cand_url and entry.get("id") and pkey == "youtube":
                cand_url = f"https://www.youtube.com/watch?v={entry['id']}"
            if not cand_url or not cand_url.startswith(("http://", "https://")):
                continue
            sc = score_audio_candidate(
                entry,
                title=title,
                artist=clean_artist,
                expected_duration=duration,
                provider=pkey,
            )
            if sc > -20.0:
                per_provider.append(
                    (
                        sc,
                        {
                            "url": cand_url,
                            "provider": provider_label,
                            "matched_title": (entry.get("title") or title).strip(),
                        },
                    )
                )
        per_provider.sort(key=lambda pair: pair[0], reverse=True)
        # Keep top 2 candidates per provider so a DRM/unavailable #1 can cleanly fail over to #2
        scored.extend(per_provider[:2])
        # If YouTube already returned strong matches and caller only wants 1 provider pass, stop early
        if pkey == "youtube" and per_provider and per_provider[0][0] >= 45.0 and len(providers) == 1:
            break

    scored.sort(key=lambda pair: pair[0], reverse=True)
    for _sc, item in scored:
        _push(item["url"], item["provider"], item["matched_title"])
        if len(out) >= limit:
            break

    return out[:limit]


def find_audio_match(
    title: str,
    artist: str,
    *,
    duration: float = 0.0,
    direct_links: dict[str, str] | None = None,
    search_fn: Callable[[str], list[dict[str, Any]]] | None = None,
) -> dict[str, str] | None:
    """Find the single best playable yt-dlp stream URL (YouTube Music / YouTube / SoundCloud / Bandcamp)."""
    # Try YouTube first; only query SoundCloud if YouTube yields no strong match
    yt_matches = find_audio_matches(
        title,
        artist,
        duration=duration,
        direct_links=direct_links,
        search_fn=search_fn,
        limit=1,
        providers=("youtube",),
    )
    if yt_matches:
        return yt_matches[0]
    sc_matches = find_audio_matches(
        title,
        artist,
        duration=duration,
        direct_links=direct_links,
        search_fn=search_fn,
        limit=1,
        providers=("soundcloud",),
    )
    return sc_matches[0] if sc_matches else None
