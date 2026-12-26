"""Hybrid AI + MusicBrainz + iTunes metadata normalization, alias resolution, and duplicate detection.

Zero third-party dependencies (Python stdlib only). Supports:
- Free cloud open-source/free-tier APIs: Groq (Llama 3.3 70B), OpenRouter (:free), Google Gemini
- Local open-source LLMs via Ollama (100% private, zero API key)
- Zero-key MusicBrainz artist alias resolution & iTunes Search high-res artwork + metadata
"""

from __future__ import annotations

import difflib
import hashlib
import html as _html
import json
import os
import re
import ssl
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from config import CONFIG_DIR

USER_AGENT = "SpicetifyLocalVault/1.2 (https://github.com/mujtaba-jpj/spicetify-local-vault-liquid-glass)"
METADATA_CACHE_FILE = CONFIG_DIR / "metadata-cache.json"
CACHE_TTL_SEC = 7 * 24 * 3600  # 7 days
MAX_DISK_CACHE_ENTRIES = 600

GENERIC_ARTISTS = {
    "",
    "unknown artist",
    "unknown",
    "various artists",
    "various",
    "va",
    "compilation",
}

GENERIC_ALBUMS = {
    "",
    "unknown album",
    "unknown",
    "music",
    "downloads",
    "spotify local files",
}

# Artist names that naturally contain commas and shouldn't be split at the comma
COMMA_ARTIST_EXCEPTIONS = {
    "tyler, the creator",
    "earth, wind & fire",
    "earth, wind and fire",
    "crosby, stills & nash",
    "crosby, stills, nash & young",
    "emerson, lake & palmer",
    "peter, paul and mary",
    "peter, bjorn and john",
    "black country, new road",
    "danny brown, jpegmafia",
}

# Thread-safe persistent metadata/artwork cache + per-provider rate-limit guard
_CACHE_LOCK = threading.RLock()
_ITUNES_CACHE: dict[str, list[dict[str, Any]]] = {}
_GENIUS_CACHE: dict[str, list[dict[str, Any]]] = {}
_DEEZER_CACHE: dict[str, list[dict[str, Any]]] = {}
_CAA_CACHE: dict[str, list[dict[str, Any]]] = {}
_WEB_ART_CACHE: dict[str, list[dict[str, Any]]] = {}
_ARTIST_PORTRAIT_CACHE: dict[str, list[dict[str, Any]]] = {}
_MB_ALIAS_CACHE: dict[str, str | None] = {}
_AI_RESPONSE_CACHE: dict[str, dict[str, Any]] = {}
_GEMINI_MODELS_CACHE: list[str] = []
_DISK_CACHE: dict[str, dict[str, Any]] = {}
_DISK_CACHE_LOADED = False
_CACHE_FLUSH_TIMER: threading.Timer | None = None
_CACHE_HITS = 0
_LAST_MB_CALL = 0.0

# Conservative free-tier RPM budgets so we stay comfortably inside provider quotas
PROVIDER_RPM_LIMITS: dict[str, int] = {
    "gemini": 12,      # AI Studio free tier ~15 RPM
    "groq": 24,        # Groq free tier ~30 RPM
    "openrouter": 16,  # OpenRouter :free ~20 RPM
    "ollama": 120,     # Local machine
    "genius": 24,
    "itunes": 20,
    "deezer": 30,
    "web": 24,
    "musicbrainz": 1,
}


class _RateLimiter:
    """Sliding-window RPM pacer + 429 Retry-After cooldown tracker per provider."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._calls: dict[str, deque[float]] = defaultdict(deque)
        self._cooldown_until: dict[str, float] = {}

    def _prune(self, key: str, now: float) -> deque[float]:
        dq = self._calls[key]
        cutoff = now - 60.0
        while dq and dq[0] < cutoff:
            dq.popleft()
        return dq

    def acquire(self, key: str, max_wait: float = 8.0) -> tuple[bool, float]:
        """Pace a call within provider RPM. Returns (allowed, wait_or_cooldown_sec)."""
        limit = PROVIDER_RPM_LIMITS.get(key, 30)
        deadline = time.monotonic() + max_wait
        while True:
            with self._lock:
                now = time.monotonic()
                cd = self._cooldown_until.get(key, 0.0)
                if cd > now:
                    rem = cd - now
                    if now + rem > deadline:
                        return False, round(rem, 1)
                    sleep_for = rem
                else:
                    dq = self._prune(key, now)
                    if len(dq) < limit:
                        dq.append(now)
                        return True, 0.0
                    sleep_for = max(0.15, (dq[0] + 60.05) - now)
                    if now + sleep_for > deadline:
                        return False, round(sleep_for, 1)
            time.sleep(min(sleep_for, 1.5))

    def mark_rate_limited(self, key: str, retry_after: float | None = None) -> None:
        with self._lock:
            wait = float(retry_after) if (retry_after and retry_after > 0) else 15.0
            wait = min(max(wait, 4.0), 90.0)
            self._cooldown_until[key] = max(self._cooldown_until.get(key, 0.0), time.monotonic() + wait)

    def status(self, key: str) -> dict[str, Any]:
        with self._lock:
            now = time.monotonic()
            dq = self._prune(key, now)
            cd = max(0.0, self._cooldown_until.get(key, 0.0) - now)
            return {
                "used_rpm": len(dq),
                "max_rpm": PROVIDER_RPM_LIMITS.get(key, 30),
                "cooldown_sec": round(cd, 1),
                "cache_hits": _CACHE_HITS,
            }


_RATE_LIMITER = _RateLimiter()


def _load_disk_cache() -> None:
    global _DISK_CACHE_LOADED, _DISK_CACHE
    with _CACHE_LOCK:
        if _DISK_CACHE_LOADED:
            return
        _DISK_CACHE_LOADED = True
        if not METADATA_CACHE_FILE.exists():
            return
        try:
            raw = json.loads(METADATA_CACHE_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                now = time.time()
                _DISK_CACHE = {
                    k: v
                    for k, v in raw.items()
                    if isinstance(v, dict) and (now - float(v.get("ts", 0))) < CACHE_TTL_SEC
                }
        except Exception:
            _DISK_CACHE = {}


def _save_disk_cache() -> None:
    global _CACHE_FLUSH_TIMER
    with _CACHE_LOCK:
        _CACHE_FLUSH_TIMER = None
        try:
            CONFIG_DIR.mkdir(parents=True, exist_ok=True)
            now = time.time()
            # Drop expired entries before writing
            expired_keys = [
                k for k, v in _DISK_CACHE.items()
                if not isinstance(v, dict) or (now - float(v.get("ts", 0))) >= CACHE_TTL_SEC
            ]
            for k in expired_keys:
                _DISK_CACHE.pop(k, None)
            if len(_DISK_CACHE) > MAX_DISK_CACHE_ENTRIES:
                # Keep newest entries
                newest = sorted(_DISK_CACHE.items(), key=lambda kv: float(kv[1].get("ts", 0)), reverse=True)
                _DISK_CACHE.clear()
                _DISK_CACHE.update(newest[:MAX_DISK_CACHE_ENTRIES])
            fd, tmp = tempfile.mkstemp(dir=str(CONFIG_DIR), prefix=".mcache.", suffix=".tmp")
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps(_DISK_CACHE, ensure_ascii=False, separators=(",", ":")))
                os.replace(tmp, METADATA_CACHE_FILE)
            finally:
                if os.path.exists(tmp):
                    try:
                        os.unlink(tmp)
                    except OSError:
                        pass
        except Exception:
            pass


def _schedule_disk_cache_flush(delay: float = 1.2) -> None:
    global _CACHE_FLUSH_TIMER
    with _CACHE_LOCK:
        if _CACHE_FLUSH_TIMER is not None:
            return
        timer = threading.Timer(delay, _save_disk_cache)
        timer.daemon = True
        _CACHE_FLUSH_TIMER = timer
        timer.start()


def prune_metadata_cache(clear_all: bool = False, release_memory: bool = False) -> dict[str, Any]:
    """Prune expired/excess metadata cache entries (or clear everything) and rewrite compactly."""
    global _DISK_CACHE_LOADED, _CACHE_FLUSH_TIMER
    before_bytes = METADATA_CACHE_FILE.stat().st_size if METADATA_CACHE_FILE.exists() else 0
    was_loaded = _DISK_CACHE_LOADED
    _load_disk_cache()
    with _CACHE_LOCK:
        if _CACHE_FLUSH_TIMER is not None:
            _CACHE_FLUSH_TIMER.cancel()
            _CACHE_FLUSH_TIMER = None
        before_entries = len(_DISK_CACHE)
        if clear_all:
            _DISK_CACHE.clear()
            _ITUNES_CACHE.clear()
            _GENIUS_CACHE.clear()
            _DEEZER_CACHE.clear()
            _CAA_CACHE.clear()
            _WEB_ART_CACHE.clear()
            _ARTIST_PORTRAIT_CACHE.clear()
            _MB_ALIAS_CACHE.clear()
            _AI_RESPONSE_CACHE.clear()
            _DISK_CACHE_LOADED = False
            try:
                METADATA_CACHE_FILE.unlink(missing_ok=True)
            except OSError:
                pass
            after_bytes = METADATA_CACHE_FILE.stat().st_size if METADATA_CACHE_FILE.exists() else 0
            return {
                "entries_before": before_entries,
                "entries_after": 0,
                "reclaimed_bytes": max(0, before_bytes - after_bytes),
            }
        _save_disk_cache()
        after_entries = len(_DISK_CACHE)
        if release_memory and not was_loaded:
            _DISK_CACHE.clear()
            _DISK_CACHE_LOADED = False
    after_bytes = METADATA_CACHE_FILE.stat().st_size if METADATA_CACHE_FILE.exists() else 0
    return {
        "entries_before": before_entries,
        "entries_after": after_entries,
        "reclaimed_bytes": max(0, before_bytes - after_bytes),
    }


def _cache_get(key: str) -> tuple[bool, Any]:
    global _CACHE_HITS
    _load_disk_cache()
    with _CACHE_LOCK:
        entry = _DISK_CACHE.get(key)
        if not entry:
            return False, None
        if (time.time() - float(entry.get("ts", 0))) >= CACHE_TTL_SEC:
            _DISK_CACHE.pop(key, None)
            return False, None
        _CACHE_HITS += 1
        return True, entry.get("val")


def _record_ram_cache_hit() -> None:
    global _CACHE_HITS
    with _CACHE_LOCK:
        _CACHE_HITS += 1


def _cache_set(key: str, val: Any, flush_async: bool = False) -> None:
    _load_disk_cache()
    with _CACHE_LOCK:
        _DISK_CACHE[key] = {"ts": time.time(), "val": val}
    if flush_async:
        _schedule_disk_cache_flush()


def _parse_retry_after(exc: urllib.error.HTTPError) -> float | None:
    try:
        ra = exc.headers.get("Retry-After") if exc.headers else None
        if ra and ra.strip().isdigit():
            return float(ra.strip())
    except Exception:
        pass
    return None

PROVIDER_DEFAULTS = {
    "groq": {
        "label": "Groq (Llama 3.3 70B · Free Tier)",
        "url": "https://api.groq.com/openai/v1/chat/completions",
        "model": "llama-3.3-70b-versatile",
    },
    "openrouter": {
        "label": "OpenRouter (Free Open-Source Models)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "meta-llama/llama-3.3-70b-instruct:free",
    },
    "gemini": {
        "label": "Google Gemini (AI Studio Free Tier)",
        "model": "gemini-3.5-flash-lite",
    },
    "ollama": {
        "label": "Ollama (Local Open-Source on Mac)",
        "model": "qwen2.5:7b",
    },
}


# ---------------------------------------------------------------------------
# Canonical Artist Normalization & Alias Helpers
# ---------------------------------------------------------------------------

def _norm_key(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (text or "").lower()).strip()


def apply_artist_alias(name: str, aliases: dict[str, str] | None = None) -> str:
    cleaned = re.sub(r"\s+", " ", (name or "").strip())
    if not cleaned:
        return ""
    if aliases:
        hit = aliases.get(cleaned.lower())
        if hit:
            return hit.strip()
        # Also match stripped punctuation/spaces (e.g. "A$AP Rocky" vs "ASAP Rocky")
        nk = _norm_key(cleaned)
        for ak, av in aliases.items():
            if _norm_key(ak) == nk:
                return av.strip()
    return cleaned


def split_artist_parts(raw: str) -> list[str]:
    """Split a combined artist string like 'Kanye West, 070 Shake' into ordered parts."""
    text = re.sub(r"\s+", " ", (raw or "").strip())
    if not text:
        return []
    if text.lower() in COMMA_ARTIST_EXCEPTIONS:
        return [text]
    # Preserve known comma-artists inside larger strings via sentinel
    sentinel_map: dict[str, str] = {}
    working = text
    for idx, exc in enumerate(COMMA_ARTIST_EXCEPTIONS):
        pat = re.compile(re.escape(exc), re.IGNORECASE)
        if pat.search(working):
            token = f"__LVART{idx}__"
            m = pat.search(working)
            if m:
                sentinel_map[token] = m.group(0)
                working = pat.sub(token, working)

    # Split on feat/ft/featuring/comma/semicolon/slash/x
    parts = re.split(
        r"\s*(?:,|;|/|(?:\b(?:feat\.?|ft\.?|featuring|with)\b))\s*",
        working,
        flags=re.IGNORECASE,
    )
    out: list[str] = []
    for p in parts:
        p = p.strip(" ()[]-")
        for token, orig in sentinel_map.items():
            p = p.replace(token, orig)
        if p:
            out.append(p)
    return out or [text]


def extract_primary_artist(
    artist: str,
    album_artist: str = "",
    aliases: dict[str, str] | None = None,
) -> str:
    """Resolve one canonical primary artist for consistent Artist tab grouping."""
    aa = re.sub(r"\s+", " ", (album_artist or "").strip())
    ar = re.sub(r"\s+", " ", (artist or "").strip())

    # Prefer album_artist when it is meaningful and not generic
    candidate = ""
    if aa and aa.lower() not in GENERIC_ARTISTS:
        # Even if album_artist has multiple artists, take the first unless it's an exception
        parts = split_artist_parts(aa)
        candidate = parts[0] if parts else aa
    elif ar and ar.lower() not in GENERIC_ARTISTS:
        parts = split_artist_parts(ar)
        candidate = parts[0] if parts else ar
    else:
        return "Unknown Artist"

    resolved = apply_artist_alias(candidate, aliases)
    return resolved or "Unknown Artist"


def extract_track_artists(
    artist: str,
    aliases: dict[str, str] | None = None,
) -> list[str]:
    """Return every individual canonical artist on a track in order (deduplicated)."""
    ar = re.sub(r"\s+", " ", (artist or "").strip())
    if not ar or ar.lower() in GENERIC_ARTISTS:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for part in split_artist_parts(ar):
        cleaned = apply_artist_alias(part, aliases)
        if not cleaned or cleaned.lower() in GENERIC_ARTISTS:
            continue
        lk = cleaned.lower()
        if lk not in seen:
            seen.add(lk)
            out.append(cleaned)
    return out


def replace_artist_in_string(
    raw_artist: str,
    source_artists: list[str],
    target_artist: str,
) -> str:
    """Replace any matching source artist inside a single or featured artist tag."""
    if not raw_artist:
        return target_artist
    src_lowers = {s.strip().lower() for s in source_artists if s and s.strip()}
    src_norms = {_norm_key(s) for s in src_lowers if _norm_key(s)}

    if raw_artist.strip().lower() in src_lowers or _norm_key(raw_artist) in src_norms:
        return target_artist

    parts = split_artist_parts(raw_artist)
    replaced_any = False
    new_parts: list[str] = []
    seen_lower: set[str] = set()
    for p in parts:
        pl = p.strip().lower()
        pn = _norm_key(p)
        if pl in src_lowers or pn in src_norms:
            val = target_artist
            replaced_any = True
        else:
            val = p
        vl = val.lower()
        if vl not in seen_lower:
            seen_lower.add(vl)
            new_parts.append(val)

    return ", ".join(new_parts) if replaced_any else raw_artist


# ---------------------------------------------------------------------------
# Smart Duplicate Detection
# ---------------------------------------------------------------------------

_COPY_SUFFIX_RE = re.compile(
    r"\s*(?:[\(\[](?:\d+|copy|m4a|mp3|wav|flac|[a-f0-9]{4,6})[\)\]])$",
    re.IGNORECASE,
)


def _dup_title_key(title: str) -> str:
    s = (title or "").strip().lower()
    # Strip trailing copy markers like "(1)", "(ee44)", "(M4A)"
    for _ in range(2):
        s2 = _COPY_SUFFIX_RE.sub("", s).strip()
        if s2 == s:
            break
        s = s2
    return re.sub(r"[^a-z0-9]+", "", s)


def detect_duplicates(
    tracks: list[dict[str, Any]],
    aliases: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Group probable duplicate files (same song & ~same duration) and mark recommended keeper."""
    buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for t in tracks:
        tk = _dup_title_key(t.get("title") or Path(t.get("filename", "")).stem)
        if not tk or len(tk) < 2:
            continue
        buckets[tk].append(t)

    groups: list[dict[str, Any]] = []
    dup_ids: set[str] = set()
    redundant_count = 0

    for tk, candidates in buckets.items():
        if len(candidates) < 2:
            continue
        # Cluster within this title bucket by compatible artist + duration within 4s
        visited = [False] * len(candidates)
        for i, base in enumerate(candidates):
            if visited[i]:
                continue
            cluster = [base]
            visited[i] = True
            base_dur = float(base.get("duration") or 0)
            base_art = extract_primary_artist(base.get("artist", ""), base.get("album_artist", ""), aliases).lower()
            for j in range(i + 1, len(candidates)):
                if visited[j]:
                    continue
                other = candidates[j]
                other_dur = float(other.get("duration") or 0)
                if base_dur > 0 and other_dur > 0 and abs(base_dur - other_dur) > 4.0:
                    continue
                other_art = extract_primary_artist(other.get("artist", ""), other.get("album_artist", ""), aliases).lower()
                if (
                    base_art == other_art
                    or base_art in GENERIC_ARTISTS
                    or other_art in GENERIC_ARTISTS
                ):
                    visited[j] = True
                    cluster.append(other)

            if len(cluster) >= 2:
                def keep_score(item: dict[str, Any]) -> tuple[int, int, int, int, int]:
                    has_art = 1 if item.get("has_artwork") else 0
                    good_meta = (
                        (0 if (item.get("artist") or "").lower() in GENERIC_ARTISTS else 1)
                        + (0 if (item.get("album") or "").lower() in GENERIC_ALBUMS else 1)
                    )
                    sp_compat = 1 if item.get("spotify_compatible") else 0
                    clean_name = 0 if _COPY_SUFFIX_RE.search(Path(item.get("filename", "")).stem) else 1
                    bitrate = int(item.get("bitrate") or 0)
                    return (sp_compat, has_art, good_meta, clean_name, bitrate)

                ranked = sorted(cluster, key=keep_score, reverse=True)
                keep_id = ranked[0]["id"]
                ids = [x["id"] for x in ranked]
                dup_ids.update(ids)
                redundant_count += len(ids) - 1
                groups.append(
                    {
                        "key": tk,
                        "title": ranked[0].get("title") or ranked[0].get("filename"),
                        "artist": extract_primary_artist(
                            ranked[0].get("artist", ""), ranked[0].get("album_artist", ""), aliases
                        ),
                        "recommended_keep_id": keep_id,
                        "track_ids": ids,
                        "count": len(ids),
                    }
                )

    groups.sort(key=lambda g: (-g["count"], (g["title"] or "").lower()))
    return {
        "groups": groups,
        "duplicate_track_ids": sorted(dup_ids),
        "redundant_count": redundant_count,
    }


def detect_artist_merge_suggestions(
    tracks: list[dict[str, Any]],
    aliases: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Suggest artist merges for raw aliases, casing mismatches, or near-duplicates on disk."""
    raw_counts: dict[str, int] = defaultdict(int)
    for t in tracks:
        for field in ("artist", "album_artist"):
            val = (t.get(field) or "").strip()
            if val and val.lower() not in GENERIC_ARTISTS:
                for p in split_artist_parts(val):
                    raw_counts[p] += 1

    suggestions: list[dict[str, Any]] = []
    seen_pairs: set[tuple[str, str]] = set()

    # 1. Alias rules that still exist as raw tags on disk
    if aliases:
        for raw_name, count in raw_counts.items():
            canonical = apply_artist_alias(raw_name, aliases)
            if canonical and canonical != raw_name:
                pair = (raw_name.lower(), canonical.lower())
                if pair not in seen_pairs:
                    seen_pairs.add(pair)
                    suggestions.append(
                        {
                            "source": raw_name,
                            "target": canonical,
                            "reason": "Known alias",
                            "track_hits": count,
                        }
                    )

    # 2. Case / punctuation near-duplicates (e.g. "kanye west" vs "Kanye West", "ASAP Rocky" vs "A$AP Rocky")
    by_norm: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for raw_name, count in raw_counts.items():
        nk = _norm_key(raw_name)
        if nk:
            by_norm[nk].append((raw_name, count))

    for _nk, variants in by_norm.items():
        if len(variants) < 2:
            continue
        # Pick the most common (or properly capitalized) variant as target
        variants.sort(key=lambda kv: (-kv[1], kv[0].islower(), kv[0]))
        target = variants[0][0]
        for src, cnt in variants[1:]:
            pair = (src.lower(), target.lower())
            if pair not in seen_pairs:
                seen_pairs.add(pair)
                suggestions.append(
                    {
                        "source": src,
                        "target": target,
                        "reason": "Spelling / casing variant",
                        "track_hits": cnt,
                    }
                )

    suggestions.sort(key=lambda s: (-s["track_hits"], s["source"].lower()))
    return suggestions


# ---------------------------------------------------------------------------
# Free Zero-Key Lookups: iTunes Search & MusicBrainz
# ---------------------------------------------------------------------------

def _build_ssl_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    ctx.options |= getattr(ssl, "OP_IGNORE_UNEXPECTED_EOF", 0)
    return ctx


def _http_json(
    url: str,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    payload: dict[str, Any] | None = None,
    timeout: float = 20.0,
    retries: int = 2,
    rate_key: str | None = None,
) -> Any:
    if rate_key:
        allowed, wait_sec = _RATE_LIMITER.acquire(rate_key, max_wait=8.0)
        if not allowed:
            raise RuntimeError(f"Rate limit cooldown for {rate_key} ({wait_sec}s remaining)")

    hdrs = {
        "User-Agent": USER_AGENT,
        "Accept": "application/json",
        "Connection": "close",
    }
    if headers:
        hdrs.update(headers)
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")

    ctx = _build_ssl_context() if url.startswith("https://") else None
    last_exc: Exception | None = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
            with urllib.request.urlopen(req, timeout=timeout, context=ctx) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw)
        except urllib.error.HTTPError as exc:
            if exc.code == 429:
                ra = _parse_retry_after(exc)
                if rate_key:
                    _RATE_LIMITER.mark_rate_limited(rate_key, ra)
                if attempt < retries and (ra is None or ra <= 6.0):
                    time.sleep(ra if ra else (1.2 * (attempt + 1)))
                    continue
            elif exc.code in (500, 502, 503, 504) and attempt < retries:
                time.sleep(0.9 * (attempt + 1))
                continue
            raise
        except (urllib.error.URLError, ssl.SSLError, ConnectionError, TimeoutError, OSError) as exc:
            last_exc = exc
            if attempt < retries:
                time.sleep(0.35 * (attempt + 1))
                if url.startswith("https://"):
                    ctx = _build_ssl_context()
                continue
            raise
    if last_exc:
        raise last_exc
    raise RuntimeError("Request failed")


def _hi_res_itunes_art(url: str) -> str:
    if not url:
        return ""
    return re.sub(r"/\d+x\d+bb\.", "/1000x1000bb.", url)


def _parse_genius_dims(url: str) -> tuple[int, int]:
    m = re.search(r"\.(\d+)x(\d+)x\d+\.", url or "")
    if m:
        return int(m.group(1)), int(m.group(2))
    return 0, 0


def search_genius_artwork(query: str, limit: int = 6) -> list[dict[str, Any]]:
    """Search Genius public API for album & unreleased leak/mixtape cover art (zero API key)."""
    q = re.sub(r"\s+", " ", (query or "").strip())
    if not q:
        return []
    cache_key = f"gen:{q.lower()}:{limit}"
    if cache_key in _GENIUS_CACHE:
        _record_ram_cache_hit()
        return _GENIUS_CACHE[cache_key]
    hit, cached = _cache_get(cache_key)
    if hit and isinstance(cached, list):
        _GENIUS_CACHE[cache_key] = cached
        return cached

    results: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    try:
        url = "https://genius.com/api/search/multi?" + urllib.parse.urlencode({"q": q, "per_page": 5})
        data = _http_json(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            },
            timeout=5.0,
            retries=1,
            rate_key="genius",
        )
        sections = (data.get("response") or {}).get("sections") or []
        # Prefer album & top_hit sections first, then song
        sec_order = {"album": 0, "top_hit": 1, "song": 2}
        sections = sorted(
            [s for s in sections if s.get("type") in sec_order],
            key=lambda s: sec_order.get(s.get("type"), 9),
        )
        for sec in sections:
            sec_type = sec.get("type")
            for hit in sec.get("hits") or []:
                res = hit.get("result") or {}
                hit_type = hit.get("type") or sec_type
                if hit_type not in ("album", "song"):
                    continue
                img = res.get("cover_art_url") or res.get("song_art_image_url") or ""
                if not img or "default_cover" in img or "default_avatar" in img or img in seen_urls:
                    continue
                w, h = _parse_genius_dims(img)
                # Filter out tiny thumbnails or non-square banner/magazine photos
                if w and h:
                    if min(w, h) < 250:
                        continue
                    ratio = w / float(h)
                    if ratio < 0.82 or ratio > 1.22:
                        continue
                seen_urls.add(img)
                art_name = (res.get("artist") or {}).get("name") or res.get("artist_names") or ""
                title_name = res.get("name") or res.get("title") or ""
                album_name = title_name if hit_type == "album" else ((res.get("album") or {}).get("name") or "")
                low_meta = f"{art_name} {title_name} {album_name}".lower()
                if any(
                    bad in low_meta
                    for bad in (
                        "genius türkçe",
                        "genius brasil",
                        "genius russian",
                        "genius español",
                        "genius deutsch",
                        "genius français",
                        "genius tradu",
                        "genius translations",
                        "türkçe çeviri",
                        "tradução em português",
                        "русский перевод",
                    )
                ):
                    continue
                rel_year = ""
                rc = res.get("release_date_components") or {}
                if isinstance(rc, dict) and rc.get("year"):
                    rel_year = str(rc["year"])
                results.append(
                    {
                        "url": img,
                        "thumb": res.get("cover_art_thumbnail_url") or res.get("song_art_image_thumbnail_url") or img,
                        "title": title_name.replace("\xa0", " ").strip(),
                        "album": album_name.replace("\xa0", " ").strip(),
                        "artist": art_name.replace("\xa0", " ").strip(),
                        "year": rel_year,
                        "genre": "",
                        "source": "Genius",
                        "kind": hit_type,
                        "resolution": f"{w}×{h}" if w and h else "",
                    }
                )
                if len(results) >= limit:
                    break
            if len(results) >= limit:
                break
    except Exception:
        pass

    _GENIUS_CACHE[cache_key] = results
    _cache_set(cache_key, results, flush_async=True)
    return results


def search_deezer_artwork(query: str, limit: int = 5) -> list[dict[str, Any]]:
    """Search Deezer public album API for 1000x1000 official cover art (zero API key)."""
    q = re.sub(r"\s+", " ", (query or "").strip())
    if not q:
        return []
    cache_key = f"dz:{q.lower()}:{limit}"
    if cache_key in _DEEZER_CACHE:
        _record_ram_cache_hit()
        return _DEEZER_CACHE[cache_key]
    hit, cached = _cache_get(cache_key)
    if hit and isinstance(cached, list):
        _DEEZER_CACHE[cache_key] = cached
        return cached

    results: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    try:
        url = "https://api.deezer.com/search/album?" + urllib.parse.urlencode({"q": q, "limit": limit})
        data = _http_json(url, timeout=4.5, retries=1, rate_key="deezer")
        for item in data.get("data") or []:
            art = item.get("cover_xl") or item.get("cover_big") or ""
            if not art or art in seen_urls:
                continue
            seen_urls.add(art)
            results.append(
                {
                    "url": art,
                    "thumb": item.get("cover_medium") or art,
                    "title": item.get("title") or "",
                    "album": item.get("title") or "",
                    "artist": (item.get("artist") or {}).get("name") or "",
                    "year": "",
                    "genre": "",
                    "source": "Deezer",
                    "kind": "album",
                    "resolution": "1000×1000",
                }
            )
    except Exception:
        pass

    _DEEZER_CACHE[cache_key] = results
    _cache_set(cache_key, results, flush_async=True)
    return results


def search_caa_artwork(album: str, artist: str = "", limit: int = 2) -> list[dict[str, Any]]:
    """Search MusicBrainz release-groups + CoverArtArchive (great for mixtapes & bootlegs)."""
    alb = (album or "").strip()
    art = (artist or "").strip()
    if not alb or alb.lower() in GENERIC_ALBUMS:
        return []
    cache_key = f"caa:{art.lower()}::{alb.lower()}"
    if cache_key in _CAA_CACHE:
        return _CAA_CACHE[cache_key]

    results: list[dict[str, Any]] = []
    try:
        q = f'releasegroup:"{alb}"'
        if art and art.lower() not in GENERIC_ARTISTS:
            q += f' AND artist:"{art}"'
        url = "https://musicbrainz.org/ws/2/release-group/?" + urllib.parse.urlencode({"query": q, "fmt": "json", "limit": 3})
        data = _http_json(url, timeout=3.5, retries=0)
        for rg in (data.get("release-groups") or [])[:limit]:
            mbid = rg.get("id")
            if not mbid or int(rg.get("score") or 0) < 80:
                continue
            caa_url = f"https://coverartarchive.org/release-group/{mbid}/front-500"
            try:
                req = urllib.request.Request(caa_url, method="HEAD", headers={"User-Agent": USER_AGENT, "Connection": "close"})
                with urllib.request.urlopen(req, timeout=3.5, context=_build_ssl_context()) as resp:
                    if resp.status not in (200, 302, 307):
                        continue
            except Exception:
                continue
            rg_art = ""
            credits = rg.get("artist-credit") or []
            if credits and isinstance(credits[0], dict):
                rg_art = credits[0].get("name") or (credits[0].get("artist") or {}).get("name") or ""
            results.append(
                {
                    "url": f"https://coverartarchive.org/release-group/{mbid}/front-1200",
                    "thumb": caa_url,
                    "title": rg.get("title") or alb,
                    "album": rg.get("title") or alb,
                    "artist": rg_art or art,
                    "year": str(rg.get("first-release-date") or "")[:4],
                    "genre": "",
                    "source": "CoverArtArchive",
                    "kind": "album",
                    "resolution": "1200×1200",
                }
            )
    except Exception:
        pass

    _CAA_CACHE[cache_key] = results
    return results


def search_itunes_artwork(query: str, limit: int = 8) -> list[dict[str, Any]]:
    """Search iTunes for crisp square album/track cover art (100% free, zero API key)."""
    q = re.sub(r"\s+", " ", (query or "").strip())
    if not q:
        return []
    cache_key = f"art:{q.lower()}:{limit}"
    if cache_key in _ITUNES_CACHE:
        _record_ram_cache_hit()
        return _ITUNES_CACHE[cache_key]
    hit, cached = _cache_get(cache_key)
    if hit and isinstance(cached, list):
        _ITUNES_CACHE[cache_key] = cached
        return cached

    results: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    for entity in ("album", "song"):
        try:
            url = (
                "https://itunes.apple.com/search?"
                + urllib.parse.urlencode({"term": q, "media": "music", "entity": entity, "limit": limit})
            )
            data = _http_json(url, timeout=4.0, retries=1, rate_key="itunes")
            for item in data.get("results") or []:
                art = _hi_res_itunes_art(item.get("artworkUrl100") or item.get("artworkUrl60") or "")
                if not art or art in seen_urls:
                    continue
                seen_urls.add(art)
                rel = str(item.get("releaseDate") or "")[:4]
                results.append(
                    {
                        "url": art,
                        "thumb": item.get("artworkUrl100") or art,
                        "title": item.get("trackName") or item.get("collectionName") or "",
                        "album": item.get("collectionName") or "",
                        "artist": item.get("artistName") or "",
                        "year": rel if rel.isdigit() else "",
                        "genre": item.get("primaryGenreName") or "",
                        "source": "iTunes",
                        "kind": entity,
                        "resolution": "1000×1000",
                    }
                )
                if len(results) >= limit:
                    break
        except Exception:
            continue
        if len(results) >= limit:
            break

    _ITUNES_CACHE[cache_key] = results
    _cache_set(cache_key, results, flush_async=True)
    return results


_BLOCKED_WEB_ART_DOMAINS = (
    "shutterstock.com",
    "gettyimages.",
    "alamy.com",
    "istockphoto.com",
    "dreamstime.com",
    "123rf.com",
    "vecteezy.com",
    "depositphotos.com",
    "etsy.com",
    "redbubble.com",
    "ebay.",
    "mercari.com",
    "poshmark.com",
    "teepublic.com",
    "spreadshirt.",
    "walmart.com",
    "stock.adobe.com",
    "freepik.com",
)

_TRUSTED_WEB_ART_DOMAINS = (
    "albumoftheyear.org",
    "images.genius.com",
    "t2.genius.com",
    "coverartarchive.org",
    "i.discogs.com",
    "i.redd.it",
    "preview.redd.it",
    "i.pinimg.com",
    "m.media-amazon.com",
    "upload.wikimedia.org",
    "archive.org",
    "lastfm.freetls.fastly.net",
    "is1-ssl.mzstatic.com",
    "e-cdns-images.dzcdn.net",
    "i.scdn.co",
)


def search_web_artwork(query: str, limit: int = 8) -> list[dict[str, Any]]:
    """Search square web images (Bing Images) for official & unreleased album covers (zero API key)."""
    q = re.sub(r"\s+", " ", (query or "").strip())
    if not q:
        return []
    cache_key = f"webart:{q.lower()}:{limit}"
    if cache_key in _WEB_ART_CACHE:
        _record_ram_cache_hit()
        return _WEB_ART_CACHE[cache_key]
    hit, cached = _cache_get(cache_key)
    if hit and isinstance(cached, list):
        _WEB_ART_CACHE[cache_key] = cached
        return cached

    results: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    try:
        allowed, _wait = _RATE_LIMITER.acquire("web", max_wait=4.0)
        if not allowed:
            return []
        url = "https://www.bing.com/images/async?" + urllib.parse.urlencode(
            {
                "q": q,
                "first": 0,
                "count": max(10, limit * 2),
                "qft": "+filterui:aspect-square",
            }
        )
        req = urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "Accept": "text/html,application/xhtml+xml",
                "Accept-Language": "en-US,en;q=0.9",
                "Connection": "close",
            },
        )
        ctx = _build_ssl_context()
        with urllib.request.urlopen(req, timeout=6.0, context=ctx) as resp:
            page = resp.read().decode("utf-8", errors="replace")

        for raw_m in re.findall(r'm="(\{[^"]*&quot;murl&quot;[^"]*\})"', page):
            try:
                obj = json.loads(_html.unescape(raw_m))
            except Exception:
                continue
            murl = (obj.get("murl") or "").strip()
            turl = (obj.get("turl") or "").strip()
            title_txt = re.sub(r"\s+", " ", (obj.get("t") or "").strip())
            if not murl or not murl.startswith(("http://", "https://")) or murl in seen_urls:
                continue
            low_u = murl.lower()
            if any(bad in low_u for bad in _BLOCKED_WEB_ART_DOMAINS):
                continue
            if any(ext in low_u.split("?")[0] for ext in (".svg", ".gif", ".ico")):
                continue
            seen_urls.add(murl)
            trusted = any(dom in low_u for dom in _TRUSTED_WEB_ART_DOMAINS)
            # Clean title for display
            clean_lbl = re.split(r"\s*[\|\u2022]\s*|\s*:\s*r/", title_txt)[0].strip() or title_txt or q
            if len(clean_lbl) > 64:
                clean_lbl = clean_lbl[:61].rstrip() + "…"
            results.append(
                {
                    "url": murl,
                    "thumb": turl or murl,
                    "title": title_txt,
                    "album": clean_lbl,
                    "artist": "",
                    "year": "",
                    "genre": "",
                    "source": "Web",
                    "kind": "album",
                    "resolution": "Square",
                    "trusted_domain": trusted,
                }
            )
            if len(results) >= limit:
                break
    except Exception:
        pass

    _WEB_ART_CACHE[cache_key] = results
    _cache_set(cache_key, results, flush_async=True)
    return results


def _score_artwork_candidate(
    cand: dict[str, Any],
    *,
    target_title: str,
    target_artist: str,
    target_album: str,
    release_type: str = "official",
    manual_query: str = "",
) -> tuple[int, str]:
    """Score a cover-art candidate 0..100 and reject wrong-album mismatches (e.g. 'ye' for 'Yandhi')."""
    c_alb = (cand.get("album") or "").strip()
    c_title = (cand.get("title") or "").strip()
    c_art = (cand.get("artist") or "").strip()
    source = cand.get("source") or ""
    kind = cand.get("kind") or ""

    t_alb = target_album if (target_album or "").strip().lower() not in GENERIC_ALBUMS and (target_album or "").strip().lower() not in {"singles", "live sessions"} else ""
    t_art = target_artist if (target_artist or "").strip().lower() not in GENERIC_ARTISTS else ""
    t_title = re.sub(r"[\(\[].*?[\)\]]", "", target_title or "").strip()
    mq = re.sub(r"\s+", " ", (manual_query or "").strip())

    n_talb = _norm_key(t_alb)
    n_tart = _norm_key(t_art)
    n_ttitle = _norm_key(t_title)
    n_mq = _norm_key(mq)

    n_calb = _norm_key(c_alb)
    n_ctitle = _norm_key(c_title)
    n_cart = _norm_key(c_art)
    n_hay = _norm_key(f"{c_art} {c_alb} {c_title}")

    # Filter junk / karaoke / compilation / merch covers
    hay = f"{c_art} {c_alb} {c_title}".lower()
    if any(j in hay for j in ("karaoke", "kidz bop", "glee cast", "lullaby", "piano tribute", "projects i've listened", "extended bio", "magazine", "t-shirt", "hoodie", "poster print", "wallpaper 4k")):
        return 0, "Filtered non-release"

    # Dedicated scoring for Web Square Image candidates (title carries both artist + album)
    if source == "Web":
        score = 38.0
        reasons: list[str] = []
        tokens_q = [tok for tok in re.findall(r"[a-z0-9]+", (mq or t_alb or t_title).lower()) if len(tok) >= 2 and tok not in {"album", "cover", "art", "artwork", "the", "and"}]
        hay_words = set(re.findall(r"[a-z0-9]+", hay))
        matched_q = sum(1 for tok in tokens_q if tok in hay_words or tok in n_hay)
        q_ratio = (matched_q / len(tokens_q)) if tokens_q else 0.0

        alb_hit = bool(n_talb and len(n_talb) >= 4 and n_talb in n_hay)
        mq_hit = bool(n_mq and len(n_mq) >= 4 and n_mq in n_hay)
        art_hit = bool(n_tart and (n_tart in n_hay or any(tok in hay_words for tok in re.findall(r"[a-z0-9]+", t_art.lower()) if len(tok) >= 4)))

        if alb_hit or mq_hit or q_ratio >= 0.85:
            score += 32.0
            reasons.append("Web cover match")
        elif q_ratio >= 0.5:
            score += 18.0
            reasons.append("Partial cover match")
        else:
            score -= 12.0

        if n_tart:
            if art_hit:
                score += 18.0
            else:
                score -= 10.0

        if any(w in hay for w in ("album cover", "cover art", "freshalbumart", "album of the year", "discogs", "musicbrainz", "genius", "vinyl", "tracklist", "unofficial")):
            score += 6.0
        if cand.get("trusted_domain"):
            score += 6.0

        final_score = max(0, min(98, int(round(score))))
        reason_str = " · ".join([r for r in [reasons[0] if reasons else "Web Image", "Square"] if r])
        return final_score, reason_str

    art_sim = 0.0
    if n_tart and n_cart:
        if n_tart in n_cart or n_cart in n_tart:
            art_sim = 1.0
        else:
            art_sim = difflib.SequenceMatcher(None, n_tart, n_cart).ratio()

    alb_sim = 0.0
    target_alb_or_mq = n_mq if (n_mq and (not n_talb or n_mq != n_talb)) else n_talb
    if target_alb_or_mq:
        cand_alb_str = n_calb or n_ctitle
        if cand_alb_str:
            if target_alb_or_mq == cand_alb_str or (len(target_alb_or_mq) >= 4 and (target_alb_or_mq in cand_alb_str or cand_alb_str in target_alb_or_mq)):
                alb_sim = 1.0
            else:
                alb_sim = difflib.SequenceMatcher(None, target_alb_or_mq, cand_alb_str).ratio()
    if n_talb and n_calb:
        if n_talb == n_calb or (len(n_talb) >= 4 and (n_talb in n_calb or n_calb in n_talb)):
            alb_sim = max(alb_sim, 1.0)
        else:
            alb_sim = max(alb_sim, difflib.SequenceMatcher(None, n_talb, n_calb).ratio())

    title_sim = 0.0
    if n_ttitle and n_ctitle:
        if n_ttitle == n_ctitle or (len(n_ttitle) >= 5 and (n_ttitle in n_ctitle or n_ctitle in n_ttitle)):
            title_sim = 1.0
        else:
            title_sim = difflib.SequenceMatcher(None, n_ttitle, n_ctitle).ratio()

    score = 20.0
    reasons: list[str] = []

    if n_talb or n_mq:
        if alb_sim >= 0.82:
            score += 48.0
            reasons.append("Exact album match")
        elif alb_sim >= 0.55:
            score += 24.0
            reasons.append("Partial album match")
        elif title_sim >= 0.82:
            # Genius song page for the exact track (e.g. "Law of Attraction" carries the Yandhi cover!)
            score += 40.0
            reasons.append("Exact track art")
        else:
            # CRITICAL GUARD: candidate is for a DIFFERENT album (e.g. 'ye' when target is 'Yandhi')!
            score -= 42.0
            reasons.append("Different album")
    else:
        if title_sim >= 0.82:
            score += 44.0
            reasons.append("Exact track match")
        elif title_sim >= 0.55:
            score += 22.0
            reasons.append("Similar title")

    if n_tart:
        if art_sim >= 0.80:
            score += 24.0
        elif art_sim >= 0.50:
            score += 10.0
        else:
            score -= 34.0
            reasons.append("Artist mismatch")

    is_unreleased = release_type in ("unreleased", "leak", "mixtape", "bootleg", "demo", "live")
    if is_unreleased:
        if source in ("Genius", "CoverArtArchive"):
            score += 10.0 if art_sim >= 0.5 or not n_tart else 0.0
        elif source in ("iTunes", "Deezer") and alb_sim < 0.82:
            score -= 18.0
    else:
        if source in ("iTunes", "Deezer") and (alb_sim >= 0.82 or title_sim >= 0.82):
            score += 8.0

    if kind == "album" and alb_sim >= 0.82:
        score += 4.0

    final_score = max(0, min(100, int(round(score))))
    res_tag = cand.get("resolution") or ""
    reason_str = " · ".join([r for r in [reasons[0] if reasons else source, res_tag] if r])
    return final_score, reason_str


def search_ranked_artwork(
    *,
    title: str = "",
    artist: str = "",
    album: str = "",
    queries: list[str] | None = None,
    release_type: str = "official",
    limit: int = 6,
    manual: bool = False,
) -> list[dict[str, Any]]:
    """Search Genius, Web Square Images, iTunes, Deezer, and CoverArtArchive in parallel and return ranked candidates."""
    t_art = artist if (artist or "").strip().lower() not in GENERIC_ARTISTS else ""
    t_alb = album if (album or "").strip().lower() not in GENERIC_ALBUMS and (album or "").strip().lower() not in {"singles", "live sessions"} else ""
    clean_title = re.sub(r"[\(\[].*?[\)\]]", "", title or "").strip()

    q_list: list[str] = []
    manual_q = ""
    for raw_q in (queries or []):
        rq = re.sub(r"\s+", " ", str(raw_q or "").strip())
        if rq and rq.lower() not in {x.lower() for x in q_list}:
            q_list.append(rq)
            if manual and not manual_q:
                manual_q = rq

    if t_art and t_alb:
        cand_q = f"{t_art} {t_alb}"
        if cand_q.lower() not in {x.lower() for x in q_list}:
            q_list.append(cand_q)
    if t_art and clean_title:
        cand_q = f"{t_art} {clean_title}"
        if cand_q.lower() not in {x.lower() for x in q_list}:
            q_list.append(cand_q)
    if not q_list and (t_alb or clean_title):
        q_list.append(t_alb or clean_title)

    if not q_list:
        return []

    primary_q = q_list[0]
    secondary_q = q_list[1] if len(q_list) > 1 else ""
    is_unreleased = release_type in ("unreleased", "leak", "mixtape", "bootleg", "demo", "live")

    # Build targeted web cover query (includes artist if user only typed album name like "Turbo Grafx")
    def _make_web_q(base: str, include_artist: bool = True) -> str:
        b = base.strip()
        if include_artist and t_art and _norm_key(t_art) not in _norm_key(b):
            b = f"{t_art} {b}"
        if "cover" not in b.lower() and "art" not in b.lower():
            b = f"{b} album cover"
        return b

    web_q_primary = _make_web_q(primary_q, include_artist=True)
    web_q_plain = _make_web_q(primary_q, include_artist=False)

    raw_candidates: list[dict[str, Any]] = []
    if manual:
        # User explicitly clicked Find Art: query Web Square Images + Genius + iTunes in parallel for instant broad coverage
        tasks = [
            lambda: search_web_artwork(web_q_primary, limit=6),
            lambda: search_genius_artwork(primary_q, limit=5),
            lambda: search_itunes_artwork(primary_q, limit=4),
        ]
        if web_q_plain.lower() != web_q_primary.lower():
            tasks.append(lambda: search_web_artwork(web_q_plain, limit=4))
        elif secondary_q:
            tasks.append(lambda: search_genius_artwork(secondary_q, limit=4))
        with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
            for fut in [pool.submit(fn) for fn in tasks]:
                try:
                    raw_candidates.extend(fut.result(timeout=6.5) or [])
                except Exception:
                    continue
    elif is_unreleased:
        first_tasks = [
            lambda: search_genius_artwork(primary_q, limit=5),
            lambda: search_web_artwork(web_q_primary, limit=5),
        ]
        if secondary_q:
            first_tasks.append(lambda: search_genius_artwork(secondary_q, limit=4))
        with ThreadPoolExecutor(max_workers=len(first_tasks)) as pool:
            for fut in [pool.submit(fn) for fn in first_tasks]:
                try:
                    raw_candidates.extend(fut.result(timeout=6.5) or [])
                except Exception:
                    continue
        strong_hits = sum(
            1
            for c in raw_candidates
            if _score_artwork_candidate(c, target_title=title, target_artist=artist, target_album=album, release_type=release_type)[0] >= 80
        )
        if strong_hits < 2:
            extra_tasks = [lambda: search_itunes_artwork(primary_q, limit=3)]
            if t_alb:
                extra_tasks.append(lambda: search_caa_artwork(t_alb, t_art, limit=2))
            with ThreadPoolExecutor(max_workers=len(extra_tasks)) as pool:
                for fut in [pool.submit(fn) for fn in extra_tasks]:
                    try:
                        raw_candidates.extend(fut.result(timeout=5.5) or [])
                    except Exception:
                        continue
    else:
        first_tasks = [
            lambda: search_itunes_artwork(primary_q, limit=4),
            lambda: search_deezer_artwork(primary_q, limit=3),
            lambda: search_genius_artwork(primary_q, limit=4),
        ]
        with ThreadPoolExecutor(max_workers=len(first_tasks)) as pool:
            for fut in [pool.submit(fn) for fn in first_tasks]:
                try:
                    raw_candidates.extend(fut.result(timeout=6.0) or [])
                except Exception:
                    continue
        strong_hits = sum(
            1
            for c in raw_candidates
            if _score_artwork_candidate(c, target_title=title, target_artist=artist, target_album=album, release_type=release_type)[0] >= 80
        )
        if strong_hits < 2:
            try:
                raw_candidates.extend(search_web_artwork(web_q_primary, limit=5))
            except Exception:
                pass

    # Deduplicate by URL and score every candidate
    by_url: dict[str, dict[str, Any]] = {}
    for cand in raw_candidates:
        u = cand.get("url") or ""
        if not u:
            continue
        sc, reason = _score_artwork_candidate(
            cand,
            target_title=title,
            target_artist=artist,
            target_album=album,
            release_type=release_type,
            manual_query=manual_q,
        )
        if sc <= 15:
            continue
        label_main = cand.get("album") or cand.get("title") or "Cover Art"
        label_art = cand.get("artist") or ""
        entry = {
            **cand,
            "label": f"{label_main} — {label_art}" if label_art else label_main,
            "score": sc,
            "match_reason": reason,
        }
        if u not in by_url or sc > by_url[u]["score"]:
            by_url[u] = entry

    ranked = sorted(by_url.values(), key=lambda x: (-x["score"], x.get("source") not in ("Genius", "iTunes", "Web")))
    for idx, item in enumerate(ranked[:limit], start=1):
        item["rank"] = idx
    return ranked[:limit]


def search_artist_portraits(artist_name: str, query_override: str = "", limit: int = 6, include_web: bool = False) -> list[dict[str, Any]]:
    """Fetch crisp square artist portraits from Deezer (exact match), Genius, and optional Web search."""
    name = re.sub(r"\s+", " ", (artist_name or "").strip())
    q = re.sub(r"\s+", " ", (query_override or name).strip())
    if not q or q.lower() in GENERIC_ARTISTS:
        return []

    cache_key = f"artistpic:{name.lower()}:{q.lower()}:{int(include_web)}:{limit}"
    if cache_key in _ARTIST_PORTRAIT_CACHE:
        _record_ram_cache_hit()
        return _ARTIST_PORTRAIT_CACHE[cache_key]
    hit, cached = _cache_get(cache_key)
    if hit and isinstance(cached, list):
        _ARTIST_PORTRAIT_CACHE[cache_key] = cached
        return cached

    n_target = _norm_key(name or q)

    def _fetch_deezer() -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        try:
            for dq in (f'artist:"{q}"', q):
                url = "https://api.deezer.com/search/artist?" + urllib.parse.urlencode({"q": dq, "limit": 20})
                data = _http_json(url, timeout=4.5, retries=1, rate_key="deezer")
                hits = data.get("data") or []
                exact = [x for x in hits if _norm_key(x.get("name") or "") == n_target]
                exact.sort(key=lambda x: -(int(x.get("nb_fan") or 0)))
                for item in exact[:2]:
                    pic = item.get("picture_xl") or item.get("picture_big") or item.get("picture_medium") or ""
                    if not pic or "default" in pic.lower():
                        continue
                    out.append(
                        {
                            "url": pic,
                            "thumb": item.get("picture_medium") or pic,
                            "label": item.get("name") or name,
                            "source": "Deezer",
                            "score": 98,
                            "resolution": "1000×1000",
                        }
                    )
                if out:
                    break
        except Exception:
            pass
        return out

    def _fetch_genius() -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        try:
            url = "https://genius.com/api/search/artist?" + urllib.parse.urlencode({"q": q, "per_page": 5})
            data = _http_json(
                url,
                headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"},
                timeout=5.0,
                retries=1,
                rate_key="genius",
            )
            sections = (data.get("response") or {}).get("sections") or []
            hits = sections[0].get("hits") if sections else []
            for h in hits or []:
                res = h.get("result") or {}
                rname = (res.get("name") or "").strip()
                img = (res.get("image_url") or "").strip()
                if not img or "default_avatar" in img.lower():
                    continue
                is_exact = _norm_key(rname) == n_target
                if not is_exact and not query_override:
                    continue
                out.append(
                    {
                        "url": img,
                        "thumb": img,
                        "label": rname or name,
                        "source": "Genius",
                        "score": 94 if is_exact else 76,
                        "resolution": "High-Res",
                    }
                )
        except Exception:
            pass
        return out

    def _fetch_web() -> list[dict[str, Any]]:
        wq = q if any(w in q.lower() for w in ("portrait", "photo", "artist", "rapper", "singer", "band")) else f"{q} musician artist portrait photo"
        raw = search_web_artwork(wq, limit=max(4, limit))
        out: list[dict[str, Any]] = []
        for idx, item in enumerate(raw):
            out.append(
                {
                    "url": item["url"],
                    "thumb": item.get("thumb") or item["url"],
                    "label": item.get("album") or name,
                    "source": "Web",
                    "score": max(65, 86 - idx * 3),
                    "resolution": "Square",
                }
            )
        return out

    tasks = [_fetch_deezer, _fetch_genius]
    if include_web:
        tasks.append(_fetch_web)

    raw_all: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
        for fut in [pool.submit(fn) for fn in tasks]:
            try:
                raw_all.extend(fut.result(timeout=6.0) or [])
            except Exception:
                continue

    if not raw_all and not include_web:
        raw_all.extend(_fetch_web()[:3])

    by_url: dict[str, dict[str, Any]] = {}
    for c in raw_all:
        u = c.get("url") or ""
        if not u:
            continue
        if u not in by_url or c["score"] > by_url[u]["score"]:
            by_url[u] = c

    ranked = sorted(by_url.values(), key=lambda x: (-x["score"], x.get("source") != "Deezer"))[:limit]
    for i, item in enumerate(ranked, start=1):
        item["rank"] = i

    _ARTIST_PORTRAIT_CACHE[cache_key] = ranked
    _cache_set(cache_key, ranked, flush_async=True)
    return ranked


_JUNK_ITUNES_ARTISTS = (
    "glee cast",
    "kidz bop",
    "karaoke",
    "tribute",
    "lullaby",
    "vitamin string quartet",
    "piano",
    "8-bit",
    "instrumental",
    "cover",
    "soundtrack",
    "original tv movie",
    "original motion picture",
)


def lookup_itunes_track(
    title: str,
    artist: str = "",
    album: str = "",
    known_artists_lower: dict[str, str] | None = None,
) -> dict[str, Any] | None:
    """Best-effort official track lookup via iTunes Search API (guarded against ambiguous false positives)."""
    raw_title = (title or "").strip()
    clean_title = re.sub(r"[\(\[].*?[\)\]]", "", raw_title).strip()
    has_artist = artist.lower() not in GENERIC_ARTISTS

    # Extract featured artist if mentioned in title, e.g. "(feat. Bon Iver)" or "ft. Charlie Wilson"
    feat_match = re.search(r"(?:\bfeat\.?|\bft\.?|\bfeaturing)\s+([^\)\]\-–—]+)", raw_title, re.IGNORECASE)
    feat_hint = feat_match.group(1).strip() if feat_match else ""

    # Never guess from a tiny ambiguous title alone when artist is completely unknown (avoids Glee/Disney false matches)
    if not has_artist and not feat_hint:
        words = [w for w in re.split(r"\s+", clean_title) if w]
        if len(clean_title) < 12 or len(words) <= 2:
            # Allow only if we check whether one of the user's own library artists matches it below
            pass

    parts = [p for p in [artist if has_artist else "", clean_title, feat_hint if not has_artist else ""] if p]
    if not parts:
        return None
    term = " ".join(parts)[:120]
    cache_key = f"trk:{term.lower()}"
    if cache_key not in _ITUNES_CACHE:
        try:
            url = (
                "https://itunes.apple.com/search?"
                + urllib.parse.urlencode({"term": term, "media": "music", "entity": "song", "limit": 8})
            )
            data = _http_json(url, timeout=4.0)
            _ITUNES_CACHE[cache_key] = data.get("results") or []
        except Exception:
            _ITUNES_CACHE[cache_key] = []

    items = _ITUNES_CACHE.get(cache_key) or []
    if not items:
        return None

    target_title_norm = _norm_key(clean_title)
    target_artist_norm = _norm_key(artist) if has_artist else ""
    ambiguous_no_artist = (not has_artist) and (not feat_hint) and (len(clean_title) < 14 or len(clean_title.split()) <= 3)

    best = None
    best_score = 0.0
    for it in items:
        t_name = it.get("trackName") or ""
        a_name = it.get("artistName") or ""
        alb_name = it.get("collectionName") or ""
        hay = f"{a_name} {alb_name}".lower()
        if any(junk in hay for junk in _JUNK_ITUNES_ARTISTS):
            continue

        t_sim = difflib.SequenceMatcher(None, target_title_norm, _norm_key(t_name)).ratio()
        if has_artist:
            a_sim = difflib.SequenceMatcher(None, target_artist_norm, _norm_key(a_name)).ratio()
            score = t_sim * 0.60 + a_sim * 0.40
        else:
            # When artist is unknown, require the artist to already be in the user's library (or match feat_hint)
            # so unreleased leaks like "Law Of Attraction [V6]" never match random unrelated artists on iTunes.
            in_library = bool(known_artists_lower and a_name.lower() in known_artists_lower)
            if not in_library:
                if not feat_hint or _norm_key(feat_hint) not in _norm_key(f"{t_name} {a_name}"):
                    continue
            score = t_sim * (0.95 if in_library else 0.85)

        if score > best_score:
            best_score = score
            best = it

    threshold = 0.75 if has_artist else 0.84
    if not best or best_score < threshold:
        return None

    rel = str(best.get("releaseDate") or "")[:4]
    return {
        "title": best.get("trackName") or "",
        "artist": best.get("artistName") or "",
        "album": best.get("collectionName") or "",
        "year": rel if rel.isdigit() else "",
        "genre": best.get("primaryGenreName") or "",
        "artwork_url": _hi_res_itunes_art(best.get("artworkUrl100") or ""),
        "score": round(best_score, 2),
    }


def lookup_musicbrainz_canonical_artist(artist_name: str) -> str | None:
    """Resolve official artist aliases via MusicBrainz (e.g., 'Lonny Breaux' -> 'Frank Ocean')."""
    global _LAST_MB_CALL
    key = (artist_name or "").strip().lower()
    if not key or key in GENERIC_ARTISTS:
        return None
    if key in _MB_ALIAS_CACHE:
        return _MB_ALIAS_CACHE[key]

    # Respect MusicBrainz 1 req/sec etiquette
    wait = 1.05 - (time.monotonic() - _LAST_MB_CALL)
    if wait > 0:
        time.sleep(min(wait, 1.05))
    _LAST_MB_CALL = time.monotonic()

    try:
        q = f'alias:"{artist_name}" OR artist:"{artist_name}"'
        url = "https://musicbrainz.org/ws/2/artist/?" + urllib.parse.urlencode(
            {"query": q, "fmt": "json", "limit": 3}
        )
        data = _http_json(url, timeout=3.0)
        for art in data.get("artists") or []:
            score = int(art.get("score") or 0)
            canon = (art.get("name") or "").strip()
            if score < 90 or not canon:
                continue
            alias_names = {a.get("name", "").strip().lower() for a in (art.get("aliases") or [])}
            if key == canon.lower() or key in alias_names:
                _MB_ALIAS_CACHE[key] = canon
                return canon
    except Exception:
        return "__MB_TIMEOUT__"

    _MB_ALIAS_CACHE[key] = None
    return None


# ---------------------------------------------------------------------------
# AI Provider Detection, Connection Test & Batch Inference
# ---------------------------------------------------------------------------

def detect_ollama_models(ollama_url: str = "http://127.0.0.1:11434") -> list[str]:
    base = (ollama_url or "http://127.0.0.1:11434").rstrip("/")
    try:
        data = _http_json(f"{base}/api/tags", timeout=2.5)
        models = [m.get("name") for m in (data.get("models") or []) if m.get("name")]
        return models
    except Exception:
        return []


def infer_provider_from_key(api_key: str) -> str:
    k = (api_key or "").strip()
    if k.startswith("gsk_"):
        return "groq"
    if k.startswith("sk-or-"):
        return "openrouter"
    if k.startswith("AIza"):
        return "gemini"
    return "groq"


def resolve_active_provider(cfg: dict[str, Any]) -> dict[str, Any]:
    """Determine which AI backend will actually run given config + local Ollama availability."""
    pref = (cfg.get("ai_provider") or "auto").strip().lower()
    api_key = (cfg.get("ai_api_key") or "").strip()
    model = (cfg.get("ai_model") or "").strip()
    ollama_url = (cfg.get("ollama_url") or "http://127.0.0.1:11434").strip()
    ollama_models = detect_ollama_models(ollama_url) if pref in {"auto", "ollama", ""} else []

    def pick_ollama_model() -> str:
        if model:
            return model
        # Prefer larger instruction models if installed
        preferred_prefixes = ("qwen2.5", "qwen3", "llama3.3", "llama3.1", "llama3.2", "gemma3", "gemma2", "mistral")
        for pref_name in preferred_prefixes:
            for m in ollama_models:
                if m.lower().startswith(pref_name):
                    return m
        return ollama_models[0] if ollama_models else PROVIDER_DEFAULTS["ollama"]["model"]

    resolved = pref
    if pref == "auto":
        if api_key:
            resolved = infer_provider_from_key(api_key)
        elif ollama_models:
            resolved = "ollama"
        else:
            resolved = "none"

    ready = False
    active_model = model
    detail = ""

    if resolved == "ollama":
        active_model = pick_ollama_model()
        ready = len(ollama_models) > 0
        detail = (
            f"Local Ollama ready ({active_model})"
            if ready
            else "Ollama not running or no models installed (run: ollama pull qwen2.5:7b)"
        )
    elif resolved in {"groq", "openrouter", "gemini"}:
        active_model = model or PROVIDER_DEFAULTS[resolved]["model"]
        ready = bool(api_key)
        detail = (
            f"{PROVIDER_DEFAULTS[resolved]['label']} ({active_model})"
            if ready
            else f"Add a free {resolved.title()} API key in Settings to enable AI tagging"
        )
    else:
        active_model = ""
        ready = False
        detail = "MusicBrainz + iTunes + local heuristics (add a free Groq/Gemini/OpenRouter key or start Ollama for AI)"

    rl = _RATE_LIMITER.status(resolved) if resolved in PROVIDER_RPM_LIMITS else None
    if rl and ready:
        if rl["cooldown_sec"] > 0:
            detail += f" · Cooling down {rl['cooldown_sec']}s"
        else:
            detail += f" · {rl['used_rpm']}/{rl['max_rpm']} req/min"

    return {
        "configured_provider": pref,
        "active_provider": resolved,
        "ready": ready,
        "model": active_model,
        "has_api_key": bool(api_key),
        "ollama_running": len(ollama_models) > 0,
        "ollama_models": ollama_models,
        "rate_limit": rl,
        "detail": detail,
    }


def _extract_json_object(text: str) -> dict[str, Any]:
    raw = (text or "").strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw)
        raw = re.sub(r"\s*```$", "", raw)
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    # Fallback: find outermost {...}
    start = raw.find("{")
    end = raw.rfind("}")
    if start != -1 and end > start:
        parsed = json.loads(raw[start : end + 1])
        if isinstance(parsed, dict):
            return parsed
    raise ValueError("AI response did not contain valid JSON")


def _call_llm_json(
    provider: str,
    model: str,
    api_key: str,
    ollama_url: str,
    system_prompt: str,
    user_payload: dict[str, Any],
    timeout: float = 55.0,
) -> dict[str, Any]:
    user_text = json.dumps(user_payload, ensure_ascii=False)

    if provider == "ollama":
        base = (ollama_url or "http://127.0.0.1:11434").rstrip("/")
        resp = _http_json(
            f"{base}/api/chat",
            method="POST",
            payload={
                "model": model,
                "stream": False,
                "format": "json",
                "options": {"temperature": 0.1},
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_text},
                ],
            },
            timeout=timeout,
        )
        content = (resp.get("message") or {}).get("content") or ""
        return _extract_json_object(content)

    if provider == "gemini":
        def _try_gemini(model_name: str) -> dict[str, Any]:
            clean_m = model_name.removeprefix("models/")
            url = (
                f"https://generativelanguage.googleapis.com/v1beta/models/"
                f"{urllib.parse.quote(clean_m, safe='')}:generateContent?key={urllib.parse.quote(api_key, safe='')}"
            )
            resp = _http_json(
                url,
                method="POST",
                payload={
                    "systemInstruction": {"parts": [{"text": system_prompt}]},
                    "contents": [{"role": "user", "parts": [{"text": user_text}]}],
                    "generationConfig": {
                        "temperature": 0.1,
                        "responseMimeType": "application/json",
                    },
                },
                timeout=timeout,
                rate_key="gemini",
            )
            candidates = resp.get("candidates") or []
            parts = ((candidates[0].get("content") or {}).get("parts") or []) if candidates else []
            content = "".join(p.get("text", "") for p in parts)
            return _extract_json_object(content)

        try:
            return _try_gemini(model)
        except urllib.error.HTTPError as exc:
            if exc.code not in (404, 429, 500, 502, 503, 504):
                raise
            # Auto-discover alternate available Gemini Flash models if primary is retired (404) or overloaded (503/429)
            global _GEMINI_MODELS_CACHE
            try:
                if not _GEMINI_MODELS_CACHE:
                    list_url = f"https://generativelanguage.googleapis.com/v1beta/models?key={urllib.parse.quote(api_key, safe='')}"
                    models_resp = _http_json(list_url, timeout=10.0, retries=1)
                    flash_candidates = [
                        (m.get("name") or "").removeprefix("models/")
                        for m in (models_resp.get("models") or [])
                        if "generateContent" in (m.get("supportedGenerationMethods") or [])
                        and "flash" in (m.get("name") or "").lower()
                        and "tts" not in (m.get("name") or "").lower()
                        and "image" not in (m.get("name") or "").lower()
                    ]
                    flash_candidates.sort(key=lambda n: (n, "preview" not in n), reverse=True)
                    _GEMINI_MODELS_CACHE = flash_candidates

                cur_clean = model.removeprefix("models/")
                for fallback_model in _GEMINI_MODELS_CACHE[:4]:
                    if fallback_model == cur_clean:
                        continue
                    try:
                        return _try_gemini(fallback_model)
                    except urllib.error.HTTPError as e2:
                        if e2.code in (404, 429, 500, 502, 503, 504):
                            continue
                        raise
            except Exception:
                pass
            raise

    if provider in {"groq", "openrouter"}:
        url = PROVIDER_DEFAULTS[provider]["url"]
        headers = {"Authorization": f"Bearer {api_key}"}
        if provider == "openrouter":
            headers["HTTP-Referer"] = "https://local-vault.spicetify.app"
            headers["X-Title"] = "Spicetify Local Vault"
        body: dict[str, Any] = {
            "model": model,
            "temperature": 0.1,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_text},
            ],
        }
        if provider == "groq":
            body["response_format"] = {"type": "json_object"}
        resp = _http_json(url, method="POST", headers=headers, payload=body, timeout=timeout, rate_key=provider)
        choices = resp.get("choices") or []
        content = ((choices[0].get("message") or {}).get("content") or "") if choices else ""
        return _extract_json_object(content)

    raise ValueError(f"Unsupported AI provider: {provider}")


def test_ai_connection(cfg: dict[str, Any]) -> dict[str, Any]:
    status = resolve_active_provider(cfg)
    if not status["ready"]:
        return {"ok": False, "error": status["detail"], "status": status}
    try:
        res = _call_llm_json(
            provider=status["active_provider"],
            model=status["model"],
            api_key=cfg.get("ai_api_key", ""),
            ollama_url=cfg.get("ollama_url", "http://127.0.0.1:11434"),
            system_prompt='Respond with compact JSON: {"ok": true, "artist": "Frank Ocean"}',
            user_payload={"alias_test": "Lonny Breaux"},
            timeout=20.0,
        )
        return {
            "ok": True,
            "provider": status["active_provider"],
            "model": status["model"],
            "sample": res,
            "status": status,
        }
    except urllib.error.HTTPError as exc:
        err_body = ""
        try:
            err_body = exc.read().decode("utf-8", errors="ignore")[:240]
        except Exception:
            pass
        return {"ok": False, "error": f"HTTP {exc.code}: {err_body or exc.reason}", "status": status}
    except Exception as exc:
        return {"ok": False, "error": str(exc), "status": status}


# ---------------------------------------------------------------------------
# Hybrid Metadata Analysis Pipeline (Never mutates files; returns preview diffs)
# ---------------------------------------------------------------------------

AI_SYSTEM_PROMPT = """You are an expert music librarian specializing in official releases, unreleased leaks, demos, mixtapes, and live radio/TV performances.
You normalize metadata for a user's local Spotify library so artists and albums stay completely consistent.

STRICT RULES:
1. Return ONLY valid JSON matching this schema:
{
  "tracks": [
    {
      "id": "<exact track id>",
      "title": "<best-ranked clean title>",
      "artist": "<full track artist(s), e.g. 'Kanye West, 070 Shake'>",
      "album": "<best-ranked album/mixtape/era name or 'Singles' if standalone>",
      "album_artist": "<SINGLE canonical primary artist for library grouping, e.g. 'Kanye West'>",
      "year": "<4-digit year or empty string if unsure>",
      "genre": "<concise genre or empty string>",
      "release_type": "official" | "unreleased" | "mixtape" | "live" | "remix" | "single",
      "artwork_queries": ["<best exact cover search e.g. 'Kanye West Yandhi'>", "<fallback exact song search e.g. 'Kanye West Law of Attraction'>"],
      "confidence": "high" | "medium" | "low",
      "reason": "<brief 4-12 word explanation of what you fixed>",
      "candidates": [
        {
          "rank": 1,
          "label": "<short label e.g. 'Yandhi (2018 · Unreleased)'>",
          "title": "<title>",
          "artist": "<artist>",
          "album": "<album>",
          "album_artist": "<single primary artist>",
          "year": "<year>",
          "genre": "<genre>",
          "release_type": "official" | "unreleased" | "mixtape" | "live" | "remix" | "single",
          "artwork_query": "<exact cover query for this interpretation>",
          "confidence": "high" | "medium" | "low",
          "reason": "<why this interpretation fits>"
        }
      ]
    }
  ],
  "suggested_aliases": [
    { "alias": "<alternate artist name>", "canonical": "<main canonical artist name>" }
  ]
}
2. USER HINTS ARE HIGH PRIORITY: If `user_hint` or a track's `hint` is provided, trust and follow it closely to guide artist, era/album, and cover art queries.
3. CONSISTENCY IS TOP PRIORITY: Reuse exact spellings from `canonical_artists` and `canonical_albums` whenever a track belongs to that artist or album.
4. RESOLVE ALIASES: Map alter-egos / former names to the primary canonical artist (e.g. 'Lonny Breaux' -> 'Frank Ocean', 'Ye' / 'Yeezy' -> 'Kanye West', 'Sir Cartier' -> 'Playboi Carti'). NEVER invert or contradict an existing `artist_aliases` entry (for example, if `artist_aliases` maps `'ye' -> 'Kanye West'`, ALWAYS use `'Kanye West'` and NEVER suggest `'Kanye West' -> 'Ye'`). Include only non-conflicting newly discovered aliases in `suggested_aliases`.
5. RANKED CANDIDATES: Provide 1 to 3 ranked options in `candidates` (Rank 1 MUST match the top-level fields). Whenever a track has multiple plausible eras/albums (e.g. a leak that moved from 'Yandhi' to 'Jesus Is King' or 'Donda', or an ambiguous live/demo track), include the top 2–3 plausible ranked choices so the user can pick!
6. ACCURATE ARTWORK QUERIES: For unreleased leaks/mixtapes (e.g. Yandhi, Turbo Grafx 16, LOVE EVERYONE, Nostalgia Ultra, The Lonny Breaux Collection), set `release_type` to "unreleased" or "mixtape" and put the EXACT leak/mixtape name in `artwork_queries` (NEVER substitute a different official album like 'ye' for a 'Yandhi' track!).
7. SWAPPED TAGS & VERSION TAGS: Fix swapped title/artist tags. When `preserve_version_tags` is true, KEEP meaningful version/leak/live qualifiers like '[V3]', '(Live from ...)', '(Remix)', '(Demo)'.
8. PRIMARY ARTIST GROUPING: `album_artist` MUST always be the single main canonical artist (e.g. 'Kanye West', NOT 'Kanye West, 070 Shake'), while `artist` may keep featured collaborators."""


def _heuristic_suggest(
    track: dict[str, Any],
    known_artists_lower: dict[str, str],
    aliases: dict[str, str],
) -> tuple[dict[str, str], list[str]]:
    """Fast deterministic cleanup before calling MusicBrainz/iTunes/AI."""
    title = (track.get("title") or "").strip()
    artist = (track.get("artist") or "").strip()
    album = (track.get("album") or "").strip()
    album_artist = (track.get("album_artist") or "").strip()
    year = (track.get("year") or "").strip()
    genre = (track.get("genre") or "").strip()
    reasons: list[str] = []

    # 1. If artist is Unknown but album_artist is known
    if artist.lower() in GENERIC_ARTISTS and album_artist.lower() not in GENERIC_ARTISTS:
        artist = album_artist
        reasons.append("filled artist from album artist")

    # 2. Detect swapped Title <-> Artist (e.g. Title = "Kanye West", Artist = "After You")
    title_l = title.lower()
    artist_l = artist.lower()
    if (
        title_l in known_artists_lower or title_l in aliases
    ) and artist_l not in known_artists_lower and artist_l not in aliases and artist_l not in GENERIC_ARTISTS:
        canon_art = apply_artist_alias(known_artists_lower.get(title_l, title), aliases)
        title, artist = artist, canon_art
        album_artist = canon_art
        reasons.append("swapped inverted title & artist")

    # 3. Extract artist from filename "Artist - Title" if artist still unknown
    if artist.lower() in GENERIC_ARTISTS:
        stem = Path(track.get("filename") or "").stem
        m = re.match(r"^(?:\d{1,2}\s*[-.]\s*)?(.+?)\s+[-–—]\s+(.+)$", stem)
        if m and len(m.group(1).strip()) <= 50:
            cand_art = apply_artist_alias(m.group(1).strip(), aliases)
            if cand_art.lower() not in GENERIC_ARTISTS:
                artist = cand_art
                if title == stem:
                    title = m.group(2).strip()
                reasons.append("extracted artist from filename")

    # 4. Check parent folder name against known artists if still unknown
    if artist.lower() in GENERIC_ARTISTS:
        folder_name = Path(track.get("folder") or "").name.strip()
        fl = folder_name.lower()
        if fl in known_artists_lower or fl in aliases:
            artist = apply_artist_alias(known_artists_lower.get(fl, folder_name), aliases)
            reasons.append("matched artist from folder name")

    # 5. Apply alias normalization on artist parts & album_artist
    if artist and artist.lower() not in GENERIC_ARTISTS:
        parts = split_artist_parts(artist)
        norm_parts: list[str] = []
        changed_alias = False
        for p in parts:
            np = apply_artist_alias(p, aliases)
            # Match canonical casing from existing library
            if np.lower() in known_artists_lower:
                np = known_artists_lower[np.lower()]
            if np != p:
                changed_alias = True
            if np.lower() not in {x.lower() for x in norm_parts}:
                norm_parts.append(np)
        if changed_alias:
            artist = ", ".join(norm_parts)
            reasons.append("normalized artist alias/casing")

    # 6. Canonical primary album_artist
    primary = extract_primary_artist(artist, album_artist, aliases)
    if primary != "Unknown Artist":
        if primary.lower() in known_artists_lower:
            primary = known_artists_lower[primary.lower()]
        if album_artist != primary:
            album_artist = primary
            reasons.append("aligned primary album artist")

    return (
        {
            "title": title,
            "artist": artist or "Unknown Artist",
            "album": album or "Unknown Album",
            "album_artist": album_artist or primary or "Unknown Artist",
            "year": year,
            "genre": genre,
        },
        reasons,
    )


def _infer_release_type(track: dict[str, Any], sug: dict[str, str], hint: str = "") -> str:
    hay = f"{track.get('filename', '')} {sug.get('title', '')} {sug.get('album', '')} {hint}".lower()
    if any(k in hay for k in ("yandhi", "turbo grafx", "turbo grafix", "love everyone", "good ass job", "so help me god", "swish", "lonny breaux", "unreleased", "leak", "[v", "best version", "best of", "demo", "ref ", "reference")):
        return "unreleased"
    if any(k in hay for k in ("nostalgia, ultra", "nostalgia ultra", "endless", "mixtape", "bootleg")):
        return "mixtape"
    if any(k in hay for k in ("live from", "late show", "snl", "grammy", "coachella", "live at", "(live")):
        return "live"
    return "official"


def _normalize_candidate(
    raw: dict[str, Any],
    base_sug: dict[str, str],
    aliases: dict[str, str],
    rank: int,
) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for field in ("title", "artist", "album", "album_artist", "year", "genre"):
        val = str(raw.get(field) or "").strip()
        if not val:
            val = base_sug.get(field, "")
        if field in ("artist", "album_artist") and val:
            val = apply_artist_alias(val, aliases)
        out[field] = val
    out["album_artist"] = extract_primary_artist(out.get("artist", ""), out.get("album_artist", ""), aliases)
    out["rank"] = int(raw.get("rank") or rank)
    out["release_type"] = str(raw.get("release_type") or "").strip().lower() or "official"
    out["artwork_query"] = str(raw.get("artwork_query") or "").strip()
    out["confidence"] = raw.get("confidence") if raw.get("confidence") in ("high", "medium", "low") else "medium"
    out["reason"] = str(raw.get("reason") or "").strip()
    alb_lbl = out["album"] if out["album"] and out["album"] != "Unknown Album" else out["artist"]
    yr_lbl = f" ({out['year']})" if out["year"] else ""
    out["label"] = str(raw.get("label") or f"{alb_lbl}{yr_lbl}").strip()
    return out


def analyze_tracks(
    target_tracks: list[dict[str, Any]],
    all_tracks: list[dict[str, Any]],
    cfg: dict[str, Any],
    *,
    use_ai: bool = True,
    use_music_db: bool = True,
    fetch_artwork: bool | None = None,
    user_hint: str = "",
    track_hints: dict[str, str] | None = None,
    always_fetch_artwork: bool = False,
    treat_single_as_unknown: bool = False,
) -> dict[str, Any]:
    """Analyze tracks and return reviewable ranked diffs + ranked artwork candidates (zero disk writes)."""
    aliases: dict[str, str] = dict(cfg.get("artist_aliases") or {})
    preserve_version_tags = bool(cfg.get("preserve_version_tags", True))
    want_art = bool(cfg.get("auto_fetch_artwork", True)) if fetch_artwork is None else bool(fetch_artwork)
    clean_user_hint = (user_hint or "").strip()
    clean_track_hints = {str(k): str(v).strip() for k, v in (track_hints or {}).items() if str(v or "").strip()}

    # Build canonical library vocabulary from all_tracks
    artist_freq: dict[str, int] = defaultdict(int)
    album_freq: dict[str, int] = defaultdict(int)
    for t in all_tracks:
        pa = extract_primary_artist(t.get("artist", ""), t.get("album_artist", ""), aliases)
        if pa.lower() not in GENERIC_ARTISTS:
            artist_freq[pa] += 1
        alb = (t.get("album") or "").strip()
        if alb.lower() not in GENERIC_ALBUMS:
            album_freq[alb] += 1

    canonical_artists = [a for a, _ in sorted(artist_freq.items(), key=lambda kv: (-kv[1], kv[0].lower()))]
    canonical_albums = [a for a, _ in sorted(album_freq.items(), key=lambda kv: (-kv[1], kv[0].lower()))]
    known_artists_lower = {a.lower(): a for a in canonical_artists}

    # Step 1: Deterministic heuristics on every target track
    proposals: dict[str, dict[str, Any]] = {}
    for t in target_tracks:
        sug, reasons = _heuristic_suggest(t, known_artists_lower, aliases)
        if treat_single_as_unknown and (sug.get("album") or "").strip().lower() in {"single", "singles"}:
            sug["album"] = "Unknown Album"
        t_hint = clean_track_hints.get(t["id"], "")
        combined_hint = " ".join(p for p in (clean_user_hint, t_hint) if p).strip()
        proposals[t["id"]] = {
            "track": t,
            "suggested": sug,
            "reasons": reasons,
            "confidence": "high" if reasons else "low",
            "source": "rules",
            "release_type": _infer_release_type(t, sug, combined_hint),
            "artwork_queries": [],
            "artwork_candidates": [],
            "suggested_artwork_url": None,
            "candidates": [],
            "hint": combined_hint,
        }

    # Step 2: Optional AI batch pass
    ai_status = resolve_active_provider(cfg)
    ai_used = False
    ai_error: str | None = None
    suggested_aliases: list[dict[str, str]] = []

    if use_ai and ai_status["ready"] and target_tracks:
        chunk_size = 16
        for start in range(0, len(target_tracks), chunk_size):
            chunk = target_tracks[start : start + chunk_size]
            payload: dict[str, Any] = {
                "preserve_version_tags": preserve_version_tags,
                "canonical_artists": canonical_artists[:80],
                "canonical_albums": canonical_albums[:80],
                "artist_aliases": aliases,
                "tracks": [
                    {
                        "id": t["id"],
                        "filename": t.get("filename", ""),
                        "folder": Path(t.get("folder") or "").name,
                        "title": proposals[t["id"]]["suggested"]["title"],
                        "artist": proposals[t["id"]]["suggested"]["artist"],
                        "album": proposals[t["id"]]["suggested"]["album"],
                        "album_artist": proposals[t["id"]]["suggested"]["album_artist"],
                        "year": proposals[t["id"]]["suggested"]["year"],
                        "genre": proposals[t["id"]]["suggested"]["genre"],
                        "duration_sec": round(float(t.get("duration") or 0)),
                        "has_artwork": bool(t.get("has_artwork")),
                        **({"hint": clean_track_hints[t["id"]]} if t["id"] in clean_track_hints else {}),
                    }
                    for t in chunk
                ],
            }
            if clean_user_hint:
                payload["user_hint"] = clean_user_hint

            # Disk/memory cache per chunk fingerprint so re-opening doesn't waste RPM quota
            fp_src = json.dumps(
                {"p": ai_status["active_provider"], "m": ai_status["model"], "hint": clean_user_hint, "tracks": payload["tracks"]},
                sort_keys=True,
                ensure_ascii=False,
            )
            ai_cache_key = "ai:" + hashlib.sha1(fp_src.encode("utf-8")).hexdigest()[:24]

            try:
                hit, cached_resp = _cache_get(ai_cache_key)
                if hit and isinstance(cached_resp, dict):
                    ai_resp = cached_resp
                else:
                    if start > 0:
                        time.sleep(0.8)
                    ai_resp = _call_llm_json(
                        provider=ai_status["active_provider"],
                        model=ai_status["model"],
                        api_key=cfg.get("ai_api_key", ""),
                        ollama_url=cfg.get("ollama_url", "http://127.0.0.1:11434"),
                        system_prompt=AI_SYSTEM_PROMPT,
                        user_payload=payload,
                    )
                    _cache_set(ai_cache_key, ai_resp)
                ai_used = True
                for item in ai_resp.get("tracks") or []:
                    tid = str(item.get("id") or "")
                    if tid not in proposals:
                        continue
                    prop = proposals[tid]
                    sug = prop["suggested"]
                    for field in ("title", "artist", "album", "album_artist", "year", "genre"):
                        val = str(item.get(field) or "").strip()
                        if val:
                            if field in ("artist", "album_artist"):
                                val = apply_artist_alias(val, aliases)
                            sug[field] = val
                    sug["album_artist"] = extract_primary_artist(
                        sug.get("artist", ""), sug.get("album_artist", ""), aliases
                    )
                    if item.get("reason"):
                        prop["reasons"] = [str(item["reason"]).strip()]
                    if item.get("confidence") in ("high", "medium", "low"):
                        prop["confidence"] = item["confidence"]
                    prop["source"] = f"ai:{ai_status['active_provider']}"

                    rel_t = str(item.get("release_type") or "").strip().lower()
                    if rel_t in ("official", "unreleased", "mixtape", "live", "remix", "single"):
                        prop["release_type"] = rel_t
                    else:
                        prop["release_type"] = _infer_release_type(prop["track"], sug, prop["hint"])

                    # Collect ranked artwork queries
                    aq_list: list[str] = []
                    raw_aqs = item.get("artwork_queries")
                    if isinstance(raw_aqs, list):
                        for q in raw_aqs:
                            qs = str(q or "").strip()
                            if qs and qs not in aq_list:
                                aq_list.append(qs)
                    single_aq = str(item.get("artwork_query") or "").strip()
                    if single_aq and single_aq not in aq_list:
                        aq_list.append(single_aq)
                    prop["artwork_queries"] = aq_list

                    # Parse ranked metadata candidates (1..3)
                    raw_cands = item.get("candidates")
                    norm_cands: list[dict[str, Any]] = []
                    if isinstance(raw_cands, list):
                        for idx_c, rc in enumerate(raw_cands[:3], start=1):
                            if isinstance(rc, dict):
                                norm_cands.append(_normalize_candidate(rc, sug, aliases, idx_c))
                    if not norm_cands:
                        norm_cands.append(
                            _normalize_candidate(
                                {
                                    **sug,
                                    "rank": 1,
                                    "release_type": prop["release_type"],
                                    "artwork_query": aq_list[0] if aq_list else "",
                                    "confidence": prop["confidence"],
                                    "reason": prop["reasons"][0] if prop["reasons"] else "",
                                },
                                sug,
                                aliases,
                                1,
                            )
                        )
                    else:
                        # Ensure Rank 1 aligns with top-level suggested
                        norm_cands[0]["rank"] = 1
                    prop["candidates"] = norm_cands

                canon_targets_lower = {v.lower() for v in aliases.values()}
                for al in ai_resp.get("suggested_aliases") or []:
                    a_from = str(al.get("alias") or "").strip()
                    a_to = str(al.get("canonical") or "").strip()
                    if not a_from or not a_to or a_from.lower() == a_to.lower():
                        continue
                    # Never suggest inverting an existing canonical artist or creating a cycle
                    if a_from.lower() in canon_targets_lower or a_to.lower() in aliases:
                        continue
                    if not any(x["alias"].lower() == a_from.lower() for x in suggested_aliases):
                        suggested_aliases.append({"alias": a_from, "canonical": a_to})
            except Exception as exc:
                ai_error = str(exc)
                break

    # Step 3: Free zero-key MusicBrainz alias + concurrent Multi-Source Ranked Artwork (Genius + iTunes + Deezer + CAA)
    if use_music_db or want_art:
        if use_music_db and not ai_used:
            unique_artists: list[str] = []
            for prop in proposals.values():
                sug = prop["suggested"]
                prim = extract_primary_artist(sug["artist"], sug["album_artist"], aliases)
                if prim.lower() not in GENERIC_ARTISTS and prim.lower() not in aliases and prim not in unique_artists:
                    unique_artists.append(prim)
            mb_resolved: dict[str, str] = {}
            for prim in unique_artists[:3]:
                mb_canon = lookup_musicbrainz_canonical_artist(prim)
                if mb_canon == "__MB_TIMEOUT__":
                    break
                if mb_canon and mb_canon.lower() != prim.lower():
                    mb_resolved[prim.lower()] = mb_canon
                    if not any(x["alias"].lower() == prim.lower() for x in suggested_aliases):
                        suggested_aliases.append({"alias": prim, "canonical": mb_canon})
            if mb_resolved:
                for prop in proposals.values():
                    sug = prop["suggested"]
                    prim = extract_primary_artist(sug["artist"], sug["album_artist"], aliases)
                    mb_canon = mb_resolved.get(prim.lower())
                    if mb_canon:
                        sug["artist"] = replace_artist_in_string(sug["artist"], [prim], mb_canon)
                        sug["album_artist"] = mb_canon
                        prop["reasons"].append(f"MusicBrainz alias -> {mb_canon}")
                        prop["confidence"] = "high"

        # Batch-dedupe identical album artwork queries (e.g., 10 tracks from Yandhi -> 1 search, not 10!)
        batch_art_memo: dict[tuple[str, str, str, str], list[dict[str, Any]]] = {}
        batch_art_lock = threading.Lock()

        def _enrich_one(prop: dict[str, Any]) -> None:
            t = prop["track"]
            sug = prop["suggested"]
            needs_meta = (
                sug["artist"].lower() in GENERIC_ARTISTS
                or sug["album"].lower() in GENERIC_ALBUMS
                or not sug["year"]
                or not sug["genre"]
            )
            if use_music_db and needs_meta and not ai_used:
                it_hit = lookup_itunes_track(
                    sug["title"], sug["artist"], sug["album"], known_artists_lower=known_artists_lower
                )
                if it_hit:
                    if sug["artist"].lower() in GENERIC_ARTISTS and it_hit["artist"]:
                        sug["artist"] = apply_artist_alias(it_hit["artist"], aliases)
                        sug["album_artist"] = extract_primary_artist(sug["artist"], "", aliases)
                        prop["reasons"].append("matched artist via iTunes")
                    if sug["album"].lower() in GENERIC_ALBUMS and it_hit["album"]:
                        sug["album"] = it_hit["album"]
                        prop["reasons"].append("matched album via iTunes")
                    if not sug["year"] and it_hit["year"]:
                        sug["year"] = it_hit["year"]
                    if not sug["genre"] and it_hit["genre"]:
                        sug["genre"] = it_hit["genre"]
                    if prop["source"] == "rules":
                        prop["source"] = "itunes"
                        prop["confidence"] = "high" if it_hit["score"] >= 0.85 else "medium"

            if want_art and (always_fetch_artwork or not t.get("has_artwork") or bool(prop["hint"])):
                queries = list(prop["artwork_queries"])
                if prop["hint"] and len(prop["hint"]) <= 80 and not queries:
                    queries.append(prop["hint"])
                art_artist = sug["album_artist"] if sug["album_artist"].lower() not in GENERIC_ARTISTS else sug["artist"]
                art_album = sug["album"]
                # Dedupe key when album is concrete (non-generic)
                use_album_key = art_album.strip().lower() not in GENERIC_ALBUMS and art_album.strip().lower() not in {"singles", "live sessions"}
                dedupe_key = (
                    art_artist.strip().lower(),
                    art_album.strip().lower() if use_album_key else sug["title"].strip().lower(),
                    prop["release_type"],
                    (queries[0].lower() if queries else ""),
                )
                with batch_art_lock:
                    cached_batch = batch_art_memo.get(dedupe_key)
                if cached_batch is not None:
                    art_cands = cached_batch
                else:
                    art_cands = search_ranked_artwork(
                        title=sug["title"],
                        artist=art_artist,
                        album=art_album,
                        queries=queries,
                        release_type=prop["release_type"],
                        limit=6,
                    )
                    with batch_art_lock:
                        batch_art_memo[dedupe_key] = art_cands
                prop["artwork_candidates"] = art_cands
                if art_cands and art_cands[0]["score"] >= 60:
                    prop["suggested_artwork_url"] = art_cands[0]["url"]

        enrich_targets = list(proposals.values())[:25]
        if enrich_targets:
            with ThreadPoolExecutor(max_workers=5) as pool:
                list(pool.map(_enrich_one, enrich_targets))

        # Persist newly cached lookups asynchronously
        threading.Thread(target=_save_disk_cache, daemon=True).start()

    # Step 4: Build clean diff items
    results: list[dict[str, Any]] = []
    for t in target_tracks:
        prop = proposals[t["id"]]
        sug = prop["suggested"]
        current = {
            "title": t.get("title") or "",
            "artist": t.get("artist") or "",
            "album": t.get("album") or "",
            "album_artist": t.get("album_artist") or "",
            "year": t.get("year") or "",
            "genre": t.get("genre") or "",
        }
        changed_fields = [
            f for f in ("title", "artist", "album", "album_artist", "year", "genre")
            if (sug.get(f) or "").strip() != (current.get(f) or "").strip()
        ]
        if prop["suggested_artwork_url"] and (always_fetch_artwork or not t.get("has_artwork") or bool(prop["hint"])):
            changed_fields.append("artwork")

        cands = prop["candidates"] or [
            _normalize_candidate(
                {
                    **sug,
                    "rank": 1,
                    "release_type": prop["release_type"],
                    "confidence": prop["confidence"],
                    "reason": "; ".join(dict.fromkeys(prop["reasons"])),
                },
                sug,
                aliases,
                1,
            )
        ]

        results.append(
            {
                "id": t["id"],
                "filename": t.get("filename", ""),
                "current": current,
                "suggested": sug,
                "candidates": cands,
                "release_type": prop["release_type"],
                "current_artwork_url": t.get("artwork_url"),
                "suggested_artwork_url": prop["suggested_artwork_url"],
                "artwork_candidates": prop["artwork_candidates"],
                "changed_fields": changed_fields,
                "has_changes": len(changed_fields) > 0 or len(prop["artwork_candidates"]) > 0 or len(cands) > 1,
                "reason": "; ".join(dict.fromkeys(prop["reasons"])) or ("Artwork options found" if prop["artwork_candidates"] else "Already consistent"),
                "confidence": prop["confidence"],
                "source": prop["source"],
            }
        )

    return {
        "results": results,
        "changed_count": sum(1 for r in results if r["has_changes"]),
        "suggested_aliases": suggested_aliases,
        "ai_used": ai_used,
        "ai_provider": ai_status["active_provider"],
        "ai_model": ai_status["model"],
        "ai_error": ai_error,
        "ai_status": ai_status,
    }
