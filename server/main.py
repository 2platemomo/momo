"""MOMO self-hosted backend API (powers iOS app & optional Web/Android remote mode).

Security features:
- Strict URL validation + DNS SSRF protection (blocks private/loopback/metadata IPs)
- Constant-time optional Bearer API key auth (MOMO_API_KEY)
- Subprocess argument arrays only (never shell=True) + `--` before target URL
- Strict allowlists for container, formatId, and subtitleLang
- Path-traversal guards and automatic job TTL cleanup
- Response size caps on RSS feed proxy
"""

from __future__ import annotations

import asyncio
import sys
import importlib.metadata
import importlib.util
import hashlib
import hmac
import ipaddress
import json
import os
import re
import shutil
import socket
import stat
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal
from media_pipeline import detected_container, validate_output
from network_guard import PublicHTTPHandler, PublicHTTPSHandler, resolve_public
from diagnostics import classify_error
from transfer_metrics import TransferMeter, format_rate
from guardian import guardian, router as guardian_router
import public_cache
from request_limits import BodyLimitMiddleware

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

VIDEO_CONTAINERS = {"mp4"}
AUDIO_CONTAINERS = {"mp3"}
FORMAT_ID_RE = re.compile(r"^(?:best|bestaudio|height:\d{3,4}|id:[a-zA-Z0-9._-]+)$")
SUBTITLE_LANG_RE = re.compile(r"^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?(?:,[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?)*$")
JOB_ID_RE = re.compile(r"^[a-f0-9-]{36}$")

WORK_ROOT = Path(os.environ.get("MOMO_WORK_DIR", "/tmp/momo-jobs")).absolute()
API_KEY = os.environ.get("MOMO_API_KEY", "").strip()
TOKEN_SECRET = hashlib.sha256(b"momo-file-token:" + (API_KEY or uuid.uuid4().hex).encode("utf-8")).digest()
FILE_TOKEN_TTL_SECONDS = 900
JOB_TTL_SECONDS = max(60, int(os.environ.get("MOMO_JOB_TTL_SECONDS", "1800")))
MAX_JOB_BYTES = max(1, int(os.environ.get("MOMO_MAX_JOB_BYTES", str(2 * 1024**3))))
MAX_TOTAL_BYTES = max(MAX_JOB_BYTES, int(os.environ.get("MOMO_MAX_TOTAL_BYTES", str(4 * 1024**3))))
MIN_FREE_BYTES = max(0, int(os.environ.get("MOMO_MIN_FREE_BYTES", str(128 * 1024**2))))
MAX_CONCURRENT_JOBS = max(1, min(6, int(os.environ.get("MOMO_MAX_JOBS", "2"))))
MAX_FEED_BYTES = 2 * 1024 * 1024
ALLOW_PRIVATE_HOSTS = os.environ.get("MOMO_ALLOW_PRIVATE_HOSTS", "false").lower() == "true"
INFO_CACHE_TTL_SECONDS = 300
INFO_CACHE_MAX = 50
INFO_CACHE_MAX_ENTRY_BYTES = 12_000_000
INFO_CACHE_MAX_BYTES = 32_000_000
RATE_LIMIT_PER_MIN = max(0, int(os.environ.get("MOMO_RATE_LIMIT_PER_MIN", "30")))
RATE_MAX_CLIENTS = 1024
GLOBAL_RATE_LIMIT_PER_MIN = max(1, int(os.environ.get("MOMO_GLOBAL_RATE_LIMIT_PER_MIN", "300")))
DNS_TIMEOUT_SECONDS = 5
_dns_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="momo-dns")
_dns_capacity = threading.BoundedSemaphore(4)
TRUST_PROXY_HEADERS = os.environ.get("MOMO_TRUST_PROXY_HEADERS", "false").lower() == "true"

# The job root must be private and owned by the service account.
if WORK_ROOT.is_symlink():
    raise RuntimeError("MOMO work directory must not be a symlink.")
WORK_ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
root_stat = WORK_ROOT.lstat()
if not stat.S_ISDIR(root_stat.st_mode):
    raise RuntimeError("MOMO work directory must be a directory.")
if hasattr(os, "getuid"):
    if root_stat.st_uid != os.getuid():
        raise RuntimeError("MOMO work directory must be owned by the service account.")
    WORK_ROOT.chmod(0o700)
WORK_ROOT = WORK_ROOT.resolve()


def _is_blocked_ip(ip_str: str) -> bool:
    ip = ipaddress.ip_address(ip_str)
    return (
        not ip.is_global
        or ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def validate_safe_url(raw: str, *, check_dns: bool = True) -> str:
    trimmed = (raw or "").strip()
    if not trimmed:
        raise ValueError("URL is required.")
    if len(trimmed) > 2048:
        raise ValueError("URL is too long.")
    if trimmed.startswith("-") or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in trimmed):
        raise ValueError("URL contains invalid characters.")

    parsed = urllib.parse.urlparse(trimmed)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("Only http:// and https:// URLs are allowed.")
    if parsed.username or parsed.password:
        raise ValueError("URLs with embedded credentials are not allowed.")
    host = parsed.hostname
    if not host:
        raise ValueError("URL must include a valid hostname.")

    if not ALLOW_PRIVATE_HOSTS:
        lowered = host.lower()
        if lowered in ("localhost", "ip6-localhost"):
            raise ValueError("Local or private network URLs are blocked.")
        try:
            if _is_blocked_ip(lowered):
                raise ValueError("Private or reserved IP addresses are blocked.")
        except ValueError as err:
            if "blocked" in str(err):
                raise
            # Hostname is not a literal IP â€” resolve when requested.
            if check_dns:
                try:
                    infos = resolve_public(host, None, type=socket.SOCK_STREAM)
                except OSError:
                    raise ValueError("Could not resolve host.") from None
                if not any(not _is_blocked_ip(info[4][0]) for info in infos):
                    raise ValueError("URL resolves to a blocked private network address.")

    return urllib.parse.urlunparse(parsed)


async def _validate_with_dns(url: str) -> str:
    # OS DNS calls cannot be interrupted. Hold the permit until the worker exits.
    capacity = _dns_capacity
    if not capacity.acquire(blocking=False):
        raise HTTPException(503, "DNS validation is busy. Retry shortly.")
    try:
        future = _dns_pool.submit(validate_safe_url, url)
    except RuntimeError:
        capacity.release()
        raise HTTPException(503, "DNS validation is unavailable.") from None
    future.add_done_callback(lambda _: capacity.release())
    try:
        return await asyncio.wait_for(asyncio.wrap_future(future), DNS_TIMEOUT_SECONDS)
    except TimeoutError:
        raise HTTPException(504, "Source DNS lookup timed out. Try again later.") from None


def sanitize_container(kind: str, raw: str) -> str:
    value = (raw or "").strip().lower()
    if kind == "audio":
        if value not in AUDIO_CONTAINERS:
            raise ValueError("Unsupported audio container.")
        return value
    if value not in VIDEO_CONTAINERS:
        raise ValueError("Unsupported video container.")
    return value


def sanitize_format_id(kind: str, raw: str) -> str:
    if kind == "audio":
        return "bestaudio"
    value = (raw or "").strip()
    if not FORMAT_ID_RE.match(value):
        return "bestaudio" if kind == "audio" else "best"
    return value


def sanitize_subtitle_lang(raw: str | None) -> str:
    value = (raw or "en").strip()
    return value if SUBTITLE_LANG_RE.match(value) else "en"


def build_video_selector(format_id: str) -> str:
    if format_id == "best":
        return "bestvideo*+bestaudio/best"
    if format_id.startswith("height:"):
        h = int(format_id.split(":", 1)[1])
        return f"bestvideo*[height<={h}]+bestaudio/best[height<={h}]/bestvideo*+bestaudio/best"
    if format_id.startswith("id:"):
        fid = format_id.split(":", 1)[1]
        return f"{fid}+bestaudio/{fid}/best"
    return "bestvideo*+bestaudio/best"


def _webm_needs_conversion(info: dict, format_id: str) -> bool:
    """Use a compatible MP4 encoder when the selected source is WebM-only."""
    formats = info.get("formats") or []
    video = [f for f in formats if isinstance(f, dict) and not f.get("has_drm")
             and f.get("vcodec") != "none" and f.get("ext") not in {"mp3", "m4a", "aac", "ogg", "opus"}]
    if format_id.startswith("id:"):
        video = [f for f in video if str(f.get("format_id")) == format_id[3:]]
    return bool(video) and all(str(f.get("ext", "")).lower() == "webm" for f in video)


def _is_likely_playlist(url: str) -> bool:
    parsed = urllib.parse.urlsplit(url)
    path = parsed.path.lower()
    if _is_youtube_host(url):
        if parsed.hostname == 'youtu.be' or path.startswith(('/shorts/', '/live/', '/embed/')) or (
            path == '/watch' and urllib.parse.parse_qs(parsed.query).get('v')
        ):
            return False
    return 'list' in urllib.parse.parse_qs(parsed.query) or path.startswith(('/playlist', '/channel/', '/@'))


def normalize_url(url: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    host = parsed.hostname or ''
    if host not in {'www.instagram.com','instagram.com','www.facebook.com','facebook.com',
                    'm.facebook.com','youtu.be','www.youtube.com','youtube.com'}:
        return url
    parts = parsed.query.split('&')
    tracking = {'utm_source','utm_medium','utm_campaign','fbclid','igsh','igshid','si'}
    if any(part.partition('=')[0] not in tracking | {'v','list','t','index'} for part in parts):
        return url
    query = '&'.join(part for part in parts if part.partition('=')[0] not in tracking)
    return parsed._replace(query=query).geturl()


def _is_youtube_host(url: str) -> bool:
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host == "youtu.be" or host == "youtube.com" or host.endswith(".youtube.com")


def _youtube_fast_usable(data: dict[str, object]) -> bool:
    if data.get("is_live"):
        return False
    formats = data.get("formats")
    if not isinstance(formats, list):
        return False
    has_hd_video = False
    has_audio = False
    for fmt in formats:
        if not isinstance(fmt, dict) or fmt.get("has_drm"):
            continue
        url = fmt.get("url")
        if not isinstance(url, str) or not url.startswith("https://"):
            continue
        vcodec = fmt.get("vcodec") or "none"
        acodec = fmt.get("acodec") or "none"
        height = fmt.get("height") or 0
        if vcodec != "none" and isinstance(height, (int, float)) and height >= 720:
            has_hd_video = True
        if acodec != "none":
            has_audio = True
    return has_hd_video and has_audio


def _friendly_inspect_error(stderr: str) -> str:
    return classify_error(stderr)[1]


def _guardian_failure(error: Exception | str) -> str:
    # Only fixed categories leave this function, never the supplied error text.
    if isinstance(error, HTTPException):
        if error.status_code == 429:
            return "rate_limited"
        if error.status_code == 504:
            return "timeout"
        if error.status_code in (502, 503):
            return "unavailable"
        error = str(error.detail)
    code = classify_error(str(error or ""))[0]
    return {"network_timeout": "timeout", "dns_failure": "network", "rate_limited": "rate_limited",
            "protected": "restricted", "access_required": "restricted", "access_denied": "restricted",
            "unsafe_destination": "restricted", "unsupported": "unsupported", "invalid_media": "unsupported",
            "not_found": "unavailable"}.get(code, "failed")


def safe_job_dir(job_id: str) -> Path:
    if not JOB_ID_RE.match(job_id):
        raise ValueError("Invalid job id.")
    candidate = (WORK_ROOT / job_id).resolve()
    if not candidate.is_relative_to(WORK_ROOT):
        raise ValueError("Invalid job directory.")
    return candidate


def create_file_token(job_id: str, expires_at: int | None = None) -> str:
    exp = int(expires_at if expires_at is not None else time.time() + FILE_TOKEN_TTL_SECONDS)
    sig = hmac.new(TOKEN_SECRET, f"{job_id}:{exp}".encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{exp}.{sig}"


def verify_file_token(job_id: str, token: str | None) -> bool:
    if not token or "." not in token:
        return False
    exp_str, sig = token.split(".", 1)
    if not exp_str.isdigit():
        return False
    exp = int(exp_str)
    if exp < int(time.time()):
        return False
    expected = hmac.new(TOKEN_SECRET, f"{job_id}:{exp}".encode("utf-8"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig, expected)


def verify_auth(authorization: str | None = Header(default=None)) -> None:
    if not API_KEY:
        return
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing bearer token.")
    token = authorization[7:].strip()
    if not hmac.compare_digest(token, API_KEY):
        raise HTTPException(status_code=401, detail="Invalid API key.")


def parse_progress_line(line: str) -> dict[str, object] | None:
    text = line.strip()
    if not text.startswith("MOMO|"):
        return None
    parts = text[5:].split("|")
    if len(parts) < 6:
        return None
    try:
        pct = float(parts[0].strip().rstrip("%"))
    except ValueError:
        return None

    def clean(val: str) -> str | None:
        v = val.strip()
        return None if not v or v in ("NA", "Unknown", "None") else v

    def to_int(val: str) -> int | None:
        try:
            return int(val.strip())
        except ValueError:
            return None

    dl = to_int(parts[3])
    tot = to_int(parts[4]) or to_int(parts[5])
    return {
        "progress": max(0.0, min(100.0, pct)),
        "speed": clean(parts[1]),
        "eta": clean(parts[2]),
        "downloadedBytes": dl,
        "totalBytes": tot,
    }


@dataclass
class Job:
    id: str
    url: str
    cache_key: str = ""
    request_key: str = ""
    needs_reinspect: bool = False
    stream_url: str | None = None
    stream_headers: dict[str, str] = field(default_factory=dict)
    stream_size: int | None = None
    stream_ext: str | None = None
    stream_title: str = "media"
    stream_started: bool = False
    stream_response: object | None = None
    file_response: object | None = None
    file_delivery_active: bool = False
    file_delivered: bool = False
    delivery_ranges: list[tuple[int, int]] = field(default_factory=list)
    delivery_lock: threading.Lock = field(default_factory=threading.Lock)
    status: str = "queued"
    progress: float = 0.0
    speed: str | None = None
    eta: str | None = None
    downloaded_bytes: int | None = None
    total_bytes: int | None = None
    error: str | None = None
    file_path: Path | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float = field(default_factory=time.monotonic)
    queue_ack_ms: float | None = None
    queue_wait_ms: float | None = None
    metadata_ms: float | None = None
    download_started_at: float | None = None
    first_byte_at: float | None = None
    transfer_started_at: float | None = None
    last_byte_at: float | None = None
    source_bytes: int = 0
    measured_bytes: int = 0
    processing_at: float | None = None
    finished_at: float | None = None
    proc: asyncio.subprocess.Process | None = None


class InspectRequest(BaseModel):
    session: str = Field(default="", max_length=64)
    url: str = Field(min_length=1, max_length=2048)


class DownloadRequestBody(BaseModel):
    session: str = Field(default="", max_length=64)
    url: str = Field(min_length=1, max_length=2048)
    title: str = Field(default="", max_length=300)
    kind: Literal["video", "audio"] = "video"
    formatId: str = Field(default="best", max_length=64)
    container: str = Field(default="mp4", max_length=16)
    embedThumbnail: bool = True
    embedMetadata: bool = True
    embedSubtitles: bool = False
    subtitleLang: str = Field(default="en", max_length=32)
    concurrentFragments: int = Field(default=4, ge=1, le=16)


def _direct_stream_candidate(
    info: dict[str, object], body: DownloadRequestBody, container: str, format_id: str
) -> tuple[str, dict[str, str], int | None] | None:
    """Return only a single progressive source that needs no server-side processing."""
    if (body.embedMetadata or body.embedThumbnail or body.embedSubtitles or info.get("is_live")
            or info.get("has_drm") or info.get("_type", "video") != "video"):
        return None
    formats = info.get("formats")
    if not isinstance(formats, list):
        return None
    candidates = []
    for fmt in formats:
        if not isinstance(fmt, dict) or fmt.get("has_drm") or fmt.get("fragments"):
            continue
        if str(fmt.get("ext", "")).lower() != container:
            continue
        raw_url = fmt.get("url")
        if not isinstance(raw_url, str) or urllib.parse.urlsplit(raw_url).scheme.lower() not in {"http", "https"}:
            continue
        if str(fmt.get("protocol", "")).lower() not in {"", "http", "https"}:
            continue
        if body.kind == "video" and (fmt.get("vcodec") == "none" or fmt.get("acodec") == "none"):
            continue
        if body.kind == "audio" and fmt.get("acodec") == "none":
            continue
        try:
            safe_url = validate_safe_url(raw_url, check_dns=False)
        except ValueError:
            continue
        merged_headers: dict[str, str] = {}
        safe_header_names = {"user-agent", "referer", "accept", "accept-language"}
        invalid_headers = False
        for source in (info.get("http_headers") or {}, fmt.get("http_headers") or {}):
            if not isinstance(source, dict):
                continue
            for key, value in source.items():
                lowered = str(key).lower()
                if lowered in {"authorization", "cookie", "proxy-authorization"}:
                    invalid_headers = True
                    break
                if lowered in safe_header_names and isinstance(value, str) and "\r" not in value and "\n" not in value:
                    if lowered == "referer":
                        try:
                            validate_safe_url(value, check_dns=False)
                        except ValueError:
                            invalid_headers = True
                            break
                    merged_headers[str(key)] = value[:2048]
            if invalid_headers:
                break
        if invalid_headers:
            continue
        size = fmt.get("filesize")
        size = size if isinstance(size, int) and not isinstance(size, bool) and size > 0 else None
        if size is not None and size > MAX_JOB_BYTES:
            continue
        candidates.append((fmt, safe_url, merged_headers, size))

    if not candidates:
        return None
    if format_id.startswith("id:"):
        selected = next((item for item in candidates if str(item[0].get("format_id", "")) == format_id[3:]), None)
        if selected is None:
            return None
    elif format_id.startswith("height:"):
        limit = int(format_id.split(":", 1)[1])
        bounded = [item for item in candidates if isinstance(item[0].get("height"), int) and item[0]["height"] <= limit]
        if not bounded:
            return None
        selected = max(bounded, key=lambda item: (int(item[0].get("height") or 0), float(item[0].get("tbr") or 0)))
    else:
        selected = max(candidates, key=lambda item: (int(item[0].get("height") or 0), float(item[0].get("tbr") or 0), item[3] or 0))
    return selected[1], selected[2], selected[3]


app = FastAPI(title="MOMO Backend API", version="2.0.0")
app.include_router(guardian_router)
app.add_middleware(BodyLimitMiddleware)
allowed_origins = [o.strip() for o in os.environ.get("MOMO_ALLOWED_ORIGINS", "http://127.0.0.1:5174,http://localhost:5174").split(",") if o.strip()]
allowed_origin_regex = os.environ.get("MOMO_ALLOWED_ORIGIN_REGEX", "").strip() or None
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_origin_regex=allowed_origin_regex,
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["Authorization", "Content-Type"],
    max_age=600,
)


@app.middleware("http")
async def response_security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Cache-Control"] = "no-store"
    return response

jobs: dict[str, Job] = {}
semaphore = asyncio.Semaphore(MAX_CONCURRENT_JOBS)
_inspect_cache: dict[str, tuple[float, bytes]] = {}
# Store only session-bound inspection timestamps when playable metadata contains
# credentials and therefore cannot safely enter the normal cache.
_uncached_inspections: dict[str, float] = {}
_pending_inspections: dict[str, asyncio.Task[dict[str, object]]] = {}
_inspection_waiters: dict[str, int] = {}
_rate_buckets: dict[str, deque[float]] = {}
_global_rate_bucket: deque[float] = deque()
_rate_lock = threading.Lock()
_janitor_task = None


@app.middleware("http")
async def _security_headers(request: Request, call_next):
    start = time.monotonic()
    response = await call_next(request)
    response.headers["Server-Timing"] = getattr(request.state,"timing","api") + f", total;dur={(time.monotonic()-start)*1000:.1f}"
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    if request.url.path.endswith("/file"):
        response.headers["Cache-Control"] = "private, no-store"
    if request.url.path == "/health" or (
        request.url.path.startswith("/api/") and not request.url.path.endswith("/file")
    ):
        response.headers.setdefault("Cache-Control", "no-store")
    return response


def _client_ip(request: Request) -> str:
    # The trusted ingress must append the actual peer to the forwarding chain.
    if TRUST_PROXY_HEADERS:
        values = request.headers.getlist("x-forwarded-for")
        forwarded = ",".join(values)
        if forwarded and len(forwarded) <= 2048:
            candidate = forwarded.rsplit(",", 1)[-1].strip()
            try:
                return str(ipaddress.ip_address(candidate))
            except ValueError:
                pass
    return request.client.host if request.client else "unknown"


def _check_rate_limit(client_key: str, *, now: float | None = None) -> bool:
    if RATE_LIMIT_PER_MIN <= 0:
        return True
    ts = now if now is not None else time.monotonic()
    window_start = ts - 60.0
    with _rate_lock:
        while _global_rate_bucket and _global_rate_bucket[0] <= window_start:
            _global_rate_bucket.popleft()
        if len(_global_rate_bucket) >= GLOBAL_RATE_LIMIT_PER_MIN:
            return False
        if len(_rate_buckets) >= RATE_MAX_CLIENTS and client_key not in _rate_buckets:
            stale = [k for k, q in _rate_buckets.items() if not q or q[-1] <= window_start]
            for k in stale:
                _rate_buckets.pop(k, None)
            if len(_rate_buckets) >= RATE_MAX_CLIENTS:
                # Reject new identities until space is available.
                return False
        bucket = _rate_buckets.setdefault(client_key, deque())
        while bucket and bucket[0] <= window_start:
            bucket.popleft()
        if len(bucket) >= RATE_LIMIT_PER_MIN:
            return False
        bucket.append(ts)
        _global_rate_bucket.append(ts)
        return True


def _contains_credentials(data: dict) -> bool:
    pending = [data]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            if any(str(key).lower() in {"authorization", "proxy-authorization", "cookie", "cookies", "password"}
                   for key in item):
                return True
            pending.extend(value for value in item.values() if isinstance(value, (dict, list)))
        elif isinstance(item, list):
            pending.extend(value for value in item if isinstance(value, (dict, list)))
    return False


def _remember_inspect(url: str, data: dict[str, object], *, now: float | None = None) -> None:
    formats = data.get("formats")
    if (
        not isinstance(formats, list)
        or not formats
        or data.get("is_live")
        or data.get("_type", "video") != "video"
        or _contains_credentials(data)
    ):
        return
    ts = now if now is not None else time.monotonic()
    ttl = INFO_CACHE_TTL_SECONDS
    for fmt in formats:
        if not isinstance(fmt, dict):
            continue
        url_value = fmt.get("url")
        if not isinstance(url_value, str):
            continue
        try:
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(url_value).query)
        except ValueError:
            continue
        for name in ("expire", "expires", "exp"):
            value = (query.get(name) or [""])[0]
            if value.isdigit() and int(value) > 1_000_000_000:
                ttl = min(ttl, int(value) - int(time.time()) - 30)
    if ttl <= 0:
        return
    ts -= INFO_CACHE_TTL_SECONDS - ttl
    expired = [k for k, (at, _) in _inspect_cache.items() if ts - at > INFO_CACHE_TTL_SECONDS]
    for k in expired:
        _inspect_cache.pop(k, None)
    serialized = json.dumps(data, separators=(",", ":"))
    if len(serialized) > INFO_CACHE_MAX_ENTRY_BYTES:
        return
    # Caption URLs can make a single video exceed 10 MB. Keep the full data
    # for downloads while bounding memory used by cached entries.
    raw = zlib.compress(serialized.encode("utf-8"), level=1)
    _inspect_cache.pop(url, None)
    while _inspect_cache and (
        len(_inspect_cache) >= INFO_CACHE_MAX
        or sum(len(value) for _, value in _inspect_cache.values()) + len(raw) > INFO_CACHE_MAX_BYTES
    ):
        oldest = min(_inspect_cache.items(), key=lambda item: item[1][0])[0]
        _inspect_cache.pop(oldest, None)
    _inspect_cache[url] = (ts, raw)
    canonical = data.get("webpage_url")
    if (isinstance(canonical, str) and canonical != url and _is_youtube_host(url)
        and _is_youtube_host(canonical) and not urllib.parse.urlsplit(url).query
        and len(_inspect_cache) < INFO_CACHE_MAX
        and sum(len(value) for _, value in _inspect_cache.values()) + len(raw) <= INFO_CACHE_MAX_BYTES):
        try:
            safe_canonical = validate_safe_url(canonical, check_dns=False)
            _inspect_cache[safe_canonical] = (ts, raw)
        except ValueError:
            pass


def _read_inspect_cache(url: str, *, now: float | None = None) -> str | None:
    hit = _inspect_cache.get(url)
    if not hit:
        return None
    at, raw = hit
    ts = now if now is not None else time.monotonic()
    if ts - at > INFO_CACHE_TTL_SECONDS:
        _inspect_cache.pop(url, None)
        return None
    return zlib.decompress(raw).decode("utf-8")


def _has_fresh_inspection(key: str) -> bool:
    hit = _inspect_cache.get(key)
    return bool(hit and time.monotonic() - hit[0] <= INFO_CACHE_TTL_SECONDS)


def _remember_uncached_inspection(key: str, data: dict[str, object]) -> None:
    formats = data.get("formats")
    if (len(key) != 64 or data.get("_type", "video") != "video" or data.get("is_live")
            or data.get("has_drm") or not isinstance(formats, list) or not formats):
        return
    now = time.monotonic()
    for old_key, at in list(_uncached_inspections.items()):
        if now - at > INFO_CACHE_TTL_SECONDS:
            _uncached_inspections.pop(old_key, None)
    if key not in _uncached_inspections and len(_uncached_inspections) >= INFO_CACHE_MAX:
        oldest = min(_uncached_inspections, key=_uncached_inspections.get)
        _uncached_inspections.pop(oldest, None)
    _uncached_inspections[key] = now


def _has_recent_uncached_inspection(key: str) -> bool:
    at = _uncached_inspections.get(key)
    if at is None:
        return False
    if time.monotonic() - at > INFO_CACHE_TTL_SECONDS:
        _uncached_inspections.pop(key, None)
        return False
    return True


def _write_private_temp_info(work_dir: Path, raw_json: str) -> Path | None:
    path = work_dir / f".momo-info-{uuid.uuid4().hex}.info.json"
    try:
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(raw_json)
        return path
    except OSError:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        return None


def cleanup_expired_jobs() -> None:
    now = time.time()
    expired = [jid for jid, j in jobs.items() if j.status in ("completed", "failed", "cancelled")
               and not j.file_delivery_active and j.stream_response is None and now - j.created_at > JOB_TTL_SECONDS]
    for jid in expired:
        jobs.pop(jid, None)
        try:
            d = safe_job_dir(jid)
            shutil.rmtree(d, ignore_errors=True)
        except ValueError:
            pass


def _directory_bytes(path: Path) -> int:
    total = 0
    for root, dirs, files in os.walk(path, followlinks=False):
        for name in files:
            item = Path(root) / name
            try:
                if not item.is_symlink():
                    total += item.stat().st_size
            except OSError:
                pass
    return total


def _remove_stale_orphans() -> None:
    cutoff = time.time() - JOB_TTL_SECONDS
    for path in WORK_ROOT.iterdir():
        try:
            if (JOB_ID_RE.fullmatch(path.name) and path.name not in jobs and not path.is_symlink()
                    and path.is_dir() and path.stat().st_mtime < cutoff):
                shutil.rmtree(path, ignore_errors=True)
        except OSError:
            pass


async def _storage_janitor():
    last_cache_purge = 0.0
    while True:
        await asyncio.sleep(5)
        if time.monotonic() - last_cache_purge >= 60:
            await asyncio.to_thread(public_cache.purge, WORK_ROOT / "public-metadata.sqlite3")
            last_cache_purge = time.monotonic()
        cleanup_expired_jobs()
        await asyncio.to_thread(_remove_stale_orphans)
        sizes = await asyncio.to_thread(
            lambda: {jid: _directory_bytes(safe_job_dir(jid)) for jid in list(jobs)}
        )
        total = await asyncio.to_thread(_directory_bytes, WORK_ROOT)
        try:
            free = shutil.disk_usage(WORK_ROOT).free
        except OSError:
            continue
        active = [job for job in jobs.values() if job.status in {"downloading", "merging", "validating", "fetching"}]
        for job in sorted(active, key=lambda item: sizes.get(item.id, 0), reverse=True):
            if job.stream_url and not job.stream_started and time.monotonic() - job.started_at > 300:
                job.status = "failed"
                job.error = "Browser stream was not started in time. Retry the download."
                job.finished_at = time.monotonic()
                guardian.record("download", "failed", (job.finished_at - job.started_at) * 1000)
                continue
            size = sizes.get(job.id, 0)
            if size > MAX_JOB_BYTES or total > MAX_TOTAL_BYTES or free < MIN_FREE_BYTES:
                job.status = "cancelled"
                job.error = "Temporary storage limit reached. Free space or increase the configured limit."
                if job.proc:
                    _terminate_process(job.proc)
                total -= size
                free += size


_engine_meta: dict[str, object] = {
    "ytDlpVersion": None,
    "ffmpegAvailable": bool(shutil.which("ffmpeg")),
    "aria2cAvailable": bool(shutil.which("aria2c")),
}


_MAX_INSPECT_WORKERS = 3
_slots = asyncio.Semaphore(_MAX_INSPECT_WORKERS)
_host_slots: dict[str, list] = {}
_idle = []
_timings = {}


@asynccontextmanager
async def _inspection_slot(url: str):
    # Limit one origin's concurrent extractor processes without blocking other origins.
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    entry = _host_slots.setdefault(host, [asyncio.Semaphore(2), 0])
    entry[1] += 1
    host_acquired = global_acquired = False
    try:
        try:
            async with asyncio.timeout(3):
                await entry[0].acquire()
                host_acquired = True
                await _slots.acquire()
                global_acquired = True
        except TimeoutError:
            raise HTTPException(503, "Inspection busy. Retry shortly.") from None
        yield
    finally:
        if global_acquired:
            _slots.release()
        if host_acquired:
            entry[0].release()
        entry[1] -= 1
        if not entry[1]:
            _host_slots.pop(host, None)

def _worker_command():
    return [sys.executable, '-P', '-u', str(Path(__file__).with_name('inspect_worker.py'))]


async def _spawn_worker():
    return await asyncio.create_subprocess_exec(
        *_worker_command(),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        limit=13_000_000,
    )


@app.on_event("startup")
async def _on_startup():
    global _janitor_task
    await asyncio.to_thread(public_cache.purge, WORK_ROOT / "public-metadata.sqlite3")
    _janitor_task = asyncio.create_task(_storage_janitor())
    try:
        _engine_meta["ytDlpVersion"] = importlib.metadata.version("yt-dlp")
    except importlib.metadata.PackageNotFoundError:
        return
    # Pre-warm one isolated metadata worker so the first inspect skips Python/yt-dlp import latency.
    try:
        _idle.append(await _spawn_worker())
    except OSError:
        pass


@app.on_event("shutdown")
async def _shutdown():
    if _janitor_task:
        _janitor_task.cancel()
        try:
            await _janitor_task
        except asyncio.CancelledError:
            pass
    while _idle:
        proc = _idle.pop()
        if proc.returncode is None:
            proc.kill()
        await proc.wait()


@app.get("/ready", include_in_schema=False)
def ready() -> Response:
    # Hosting probes need only a readiness bit. Detailed health remains authenticated.
    available = (WORK_ROOT.is_dir() and os.access(WORK_ROOT, os.W_OK) and
                 bool(shutil.which("ffmpeg") and shutil.which("ffprobe")) and
                 importlib.util.find_spec("yt_dlp") is not None)
    return Response(status_code=204 if available else 503)


@app.get("/health")
def health(_: None = Depends(verify_auth)) -> dict[str, object]:
    cleanup_expired_jobs()
    return {"status": "ok" if _engine_meta["ytDlpVersion"] else "missing_yt_dlp", "version": "2.0.0",
            "commit": os.getenv("RENDER_GIT_COMMIT", "")[:12], **_engine_meta}


async def _execute_inspect(safe_url: str, cache_key: str) -> dict[str, object]:
    started = time.monotonic()
    async with _inspection_slot(safe_url):
        try:
            await _validate_with_dns(safe_url)
        except ValueError as err:
            raise HTTPException(400, str(err)) from None
        return await _execute_inspect_in_slot(safe_url, cache_key, started)


async def _execute_inspect_in_slot(safe_url: str, cache_key: str, started: float) -> dict[str, object]:
    playlist = _is_likely_playlist(safe_url)
    proc = None
    try:
        queued = time.monotonic()
        while _idle and _idle[-1].returncode is not None:
            _idle.pop()
        proc = _idle.pop() if _idle else await _spawn_worker()
        proc.stdin.write(json.dumps([safe_url, playlist]).encode()+b"\n")
        await proc.stdin.drain()
        line = await asyncio.wait_for(proc.stdout.readline(), timeout=50 if _is_youtube_host(safe_url) and not playlist else 40 if playlist else 35)
        result = json.loads(line)
        if len(_idle) < _MAX_INSPECT_WORKERS:
            _idle.append(proc)
            proc = None
        if "error" in result:
            raise HTTPException(400, _friendly_inspect_error(result["error"]))
        data = normalize_single_format(result["data"])
        if not playlist and len(cache_key)==64:
            _remember_inspect(cache_key, data)
        if len(_timings) >= 64:
            _timings.clear()
        _timings[cache_key] = f"queue;dur={(queued-started)*1000:.1f}, init;dur={result['init']}, source;dur={result['source']}"
        return data
    except asyncio.TimeoutError:
        raise HTTPException(504, "Source timed out. Try again later.") from None
    except (OSError, ValueError):
        raise HTTPException(502, "Metadata worker unavailable. Retry shortly.") from None
    finally:
        if proc is not None and proc.returncode is None:
            proc.kill()
            await proc.wait()


def normalize_single_format(data: dict[str, object]) -> dict[str, object]:
    # Some direct-file extractors return a single URL without a formats list.
    if (not data.get("formats") and data.get("_type", "video") == "video"
            and isinstance(data.get("url"), str) and isinstance(data.get("ext"), str)):
        fields = ("url", "ext", "protocol", "format_id", "http_headers", "vcodec", "acodec",
                  "height", "width", "fps", "abr", "filesize", "filesize_approx")
        fmt = {key: data[key] for key in fields if key in data}
        fmt.setdefault("format_id", str(data["ext"]))
        return {**data, "formats": [fmt]}
    return data


def public_metadata(data):
    fields = ("id","title","webpage_url","extractor","extractor_key","duration","thumbnail",
              "uploader","channel","view_count","_type","is_live")
    result = {k:data[k] for k in fields if k in data}
    for key, allowed in (("formats", ("format_id","ext","height","fps","abr","filesize","filesize_approx",
                                      "vcodec","acodec","format_note")),
                         ("entries", ("id","url","title","webpage_url","duration"))):
        result[key] = [{k:item[k] for k in allowed if k in item}
                       for item in (data.get(key) or []) if isinstance(item,dict)]
    for key in ("subtitles","automatic_captions"):
        result[key] = {lang:[] for lang in data.get(key) or {}}
    return {"json":result}


def _cache_key(session: str, url: str) -> str:
    # Legacy clients without a session cannot safely reuse private metadata.
    if not session:
        return uuid.uuid4().hex
    return hmac.new(TOKEN_SECRET, (session + "\0" + url).encode(), hashlib.sha256).hexdigest()


def _download_request_key(body: DownloadRequestBody, url: str, container: str, format_id: str, subtitle_lang: str) -> str:
    if not body.session:
        return ""
    fields = (body.session, url, body.title, body.kind, container, format_id, body.embedThumbnail,
              body.embedMetadata, body.embedSubtitles, subtitle_lang, body.concurrentFragments)
    return hmac.new(TOKEN_SECRET, b"momo-download:" + json.dumps(fields, separators=(",", ":")).encode(),
                    hashlib.sha256).hexdigest()


def _active_duplicate(request_key: str) -> Job | None:
    if not request_key:
        return None
    return next((job for job in jobs.values() if job.request_key == request_key and
                 job.status in {"queued", "fetching", "downloading", "merging", "validating"}), None)


async def _shared_inspect(url: str, key: str) -> dict[str, object]:
    cached = _read_inspect_cache(key)
    if cached:
        return json.loads(cached)
    task = _pending_inspections.get(key)
    if task is None:
        if len(_pending_inspections) >= 8:
            raise HTTPException(503, "Inspection busy. Retry shortly.")
        task = asyncio.create_task(_execute_inspect(url, key))
        _pending_inspections[key] = task

        def clear(done: asyncio.Task[dict[str, object]]) -> None:
            if _pending_inspections.get(key) is done:
                _pending_inspections.pop(key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(clear)
    _inspection_waiters[key] = _inspection_waiters.get(key, 0) + 1
    try:
        return await asyncio.shield(task)
    finally:
        remaining = _inspection_waiters[key] - 1
        if remaining:
            _inspection_waiters[key] = remaining
        else:
            _inspection_waiters.pop(key, None)
            if not task.done() and _pending_inspections.get(key) is task:
                _pending_inspections.pop(key, None)
                task.cancel()


async def _inspect_until_disconnect(request: Request, url: str, key: str) -> dict[str, object]:
    task = asyncio.create_task(_shared_inspect(url, key))
    try:
        while not task.done():
            done, _ = await asyncio.wait({task}, timeout=0.25)
            if done:
                break
            if await request.is_disconnected():
                raise HTTPException(499, "Inspection cancelled.")
        return await task
    finally:
        if not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass


@app.post("/api/inspect")
async def inspect_media(
    body: InspectRequest,
    request: Request,
    _: None = Depends(verify_auth),
) -> dict[str, object]:
    started = time.monotonic()
    outcome = "failed"
    try:
        result = await _inspect_media(body, request)
        outcome = "success"
        return result
    except asyncio.CancelledError:
        outcome = "cancelled"
        raise
    except Exception as error:
        outcome = _guardian_failure(error)
        raise
    finally:
        timing = getattr(request.state, "timing", "")
        cache = "hit" if "cache;desc=hit" in timing else "miss"
        guardian.record("inspect", outcome, (time.monotonic() - started) * 1000, cache)


async def _inspect_media(body: InspectRequest, request: Request) -> dict[str, object]:
    if not _check_rate_limit(_client_ip(request)):
        raise HTTPException(status_code=429, detail="Too many requests. Please wait a moment.")
    try:
        # Syntax and literal IPs are checked here. A cache miss resolves DNS once
        # inside the shared inspection, while each actual connection is guarded.
        safe_url = normalize_url(validate_safe_url(body.url, check_dns=False))
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from None

    cache_key = _cache_key(body.session, safe_url)
    cached = _read_inspect_cache(cache_key)
    if cached:
        request.state.timing = "cache;desc=hit"
        return public_metadata(json.loads(cached))

    # Display-only disk entries do not contain playable URLs. Inspection must
    # populate the session's full metadata before offering a download.
    data = await _inspect_until_disconnect(request, safe_url, cache_key)
    if not _has_fresh_inspection(cache_key):
        _remember_uncached_inspection(cache_key, data)
    request.state.timing = _timings.pop(cache_key, "shared")
    return public_metadata(data)


def _terminate_process(proc: asyncio.subprocess.Process) -> None:
    if proc.returncode is None:
        try:
            proc.terminate()
        except (ProcessLookupError, PermissionError):
            pass  # The process may have exited between the check and the signal.


async def _reap_cancelled_process(proc: asyncio.subprocess.Process) -> None:
    _terminate_process(proc)
    try:
        await asyncio.wait_for(proc.communicate(), timeout=3)
    except TimeoutError:
        if proc.returncode is None:
            try:
                proc.kill()
            except (ProcessLookupError, PermissionError):
                pass
        await asyncio.wait_for(proc.communicate(), timeout=3)


async def _exec_download_attempt(
    job: Job,
    work_dir: Path,
    yt_dlp: str,
    req: DownloadRequestBody,
    container: str,
    format_id: str,
    subtitle_lang: str,
    info_json_path: Path | None,
) -> tuple[int, Path | None, str]:
    args = [sys.executable, "-P", str(Path(__file__).with_name("guarded_downloader.py"))]
    if info_json_path is not None:
        args += ["--load-info-json", str(info_json_path)]
    args += [
        "--newline",
        "--no-quiet",
        "--progress",
        "--no-warnings",
        "--no-playlist",
        "--ignore-config",
        "--proxy", "",
        "--downloader", "native",
        "--downloader-args", "ffmpeg_i:-protocol_whitelist file,crypto,data",
        "--postprocessor-args", "ffmpeg_i:-protocol_whitelist file,crypto,data",
        "--abort-on-unavailable-fragments",
        "--continue",
        "--socket-timeout",
        "20",
        "--max-filesize", str(MAX_JOB_BYTES),
        "--buffer-size",
        "1M",
        "--http-chunk-size",
        "10M",
        "--restrict-filenames",
        "--concurrent-fragments",
        str(req.concurrentFragments),
        "--retries",
        "3",
        "--fragment-retries",
        "3",
        "--progress-template",
        "download:MOMO|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s",
        "--print",
        "after_move:MOMO_FILE|%(filepath)s",
        "-o",
        str(work_dir / "%(title).120s [%(id)s].%(ext)s"),
    ]

    if shutil.which("node"):
        args += ["--js-runtimes", "node"]
    elif shutil.which("deno"):
        args += ["--js-runtimes", "deno"]

    if req.kind == "audio":
        args += ["-f", "bestaudio/best", "-x", "--audio-format", "mp3", "--audio-quality", "320K"]
    else:
        source_info = {}
        if info_json_path is not None:
            try:
                source_info = json.loads(info_json_path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                pass
        if container == "mp4" and _webm_needs_conversion(source_info, format_id):
            # Matroska accepts the source codecs during merging. Convert locally to
            # H.264/AAC for a broadly compatible MP4 only when WebM is selected.
            args += ["-f", build_video_selector(format_id), "--merge-output-format", "mkv",
                     "--recode-video", "mp4", "--postprocessor-args",
                     "VideoConvertor+ffmpeg_o:-c:v libx264 -preset veryfast -crf 23 -threads 2 -c:a aac -b:a 192k"]
        else:
            args += ["-f", build_video_selector(format_id), "--merge-output-format", container,
                     "--remux-video", container]

    if req.embedMetadata:
        args.append("--embed-metadata")
    if req.embedThumbnail and container in {"mp4", "mkv", "mp3", "m4a", "flac", "opus"}:
        args.append("--embed-thumbnail")
    if req.embedSubtitles and req.kind == "video":
        args += ["--write-auto-subs", "--write-subs", "--sub-langs", subtitle_lang, "--embed-subs"]

    if info_json_path is None:
        args += ["--", job.url]

    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    job.proc = proc
    # Cancellation may arrive while create_subprocess_exec is still awaiting.
    if job.status == "cancelled":
        try:
            await _reap_cancelled_process(proc)
        finally:
            job.proc = None
        return -1, None, "Download cancelled."
    final_file: Path | None = None
    last_err = ""

    if proc.stdout is None or proc.stderr is None:
        await _reap_cancelled_process(proc)
        job.proc = None
        return -1, None, "Download process streams unavailable."

    async def read_err() -> None:
        nonlocal last_err
        async for raw in proc.stderr:
            line = raw.decode("utf-8", errors="ignore").strip()
            if line:
                last_err = line

    err_task = asyncio.create_task(read_err())
    meter = TransferMeter()
    async for raw in proc.stdout:
        if job.status == "cancelled":
            continue
        line = raw.decode("utf-8", errors="ignore").strip()
        if line.startswith("MOMO_FILE|"):
            candidate = Path(line.split("|", 1)[1].strip()).resolve()
            if candidate.is_relative_to(work_dir) and candidate.is_file() and candidate.stat().st_size > 0:
                final_file = candidate
            continue
        parsed = parse_progress_line(line)
        if parsed:
            job.progress = min(99.0, float(parsed["progress"]))
            now = time.monotonic()
            rate = meter.observe(parsed["downloadedBytes"], now)
            job.last_byte_at = meter.last_at
            job.transfer_started_at = meter.first_at
            job.source_bytes = meter.transferred
            job.measured_bytes = meter.transferred - (meter.first_count or 0)
            if meter.first_at is not None and job.first_byte_at is None:
                job.first_byte_at = meter.first_at
            job.speed = format_rate(rate)
            job.eta = parsed["eta"]  # type: ignore[assignment]
            job.downloaded_bytes = parsed["downloadedBytes"]  # type: ignore[assignment]
            job.total_bytes = parsed["totalBytes"]  # type: ignore[assignment]
        elif any(marker in line for marker in ("[Merger]", "[ExtractAudio]", "[EmbedThumbnail]", "[VideoRemuxer]", "[VideoConvertor]", "[Metadata]", "[EmbedSubtitle]")):
            job.status = "merging"
            job.processing_at = job.processing_at or time.monotonic()
            job.speed = job.eta = None

    rc = await proc.wait()
    await err_task
    job.proc = None

    if rc == 0 and final_file is None:
        files = [
            p for p in work_dir.iterdir()
            if p.is_file()
            and p.stat().st_size > 0
            and p.suffix.lower() == "." + container
            and not p.name.startswith(".momo-info-")
            and not p.name.endswith((".part", ".ytdl", ".temp"))
        ]
        if files:
            final_file = max(files, key=lambda p: p.stat().st_size).resolve()
    return rc, final_file, last_err


async def _run_job(job: Job, req: DownloadRequestBody, container: str, format_id: str, subtitle_lang: str) -> None:
    try:
        await _run_job_inner(job, req, container, format_id, subtitle_lang)
    except Exception as exc:
        if job.status == "cancelled":
            shutil.rmtree(safe_job_dir(job.id), ignore_errors=True)
            return
        job.status = "failed"
        job.speed = job.eta = None
        job.error = str(exc.detail) if isinstance(exc, HTTPException) else "The download could not be processed. Please retry."
        shutil.rmtree(safe_job_dir(job.id), ignore_errors=True)
    finally:
        job.finished_at = time.monotonic()
        outcome = ("success" if job.status == "completed" else "cancelled" if job.status == "cancelled"
                   else _guardian_failure(job.error or ""))
        guardian.record("download", outcome, (job.finished_at - job.started_at) * 1000)


async def _run_job_inner(job: Job, req: DownloadRequestBody, container: str, format_id: str, subtitle_lang: str) -> None:
    async with semaphore:
        if job.status == "cancelled":
            return
        job.queue_wait_ms = (time.monotonic() - job.started_at) * 1000
        job.status = "fetching" if not req.session or job.needs_reinspect else "queued"
        work_dir = safe_job_dir(job.id)
        def prepare_directory():
            work_dir.mkdir(parents=True, exist_ok=True)
            return shutil.which("yt-dlp")
        yt_dlp = await asyncio.to_thread(prepare_directory)
        if job.status == "cancelled":
            await asyncio.to_thread(shutil.rmtree, work_dir, ignore_errors=True)
            return
        if not yt_dlp:
            job.status = "failed"
            job.error = "yt-dlp is not installed on this server."
            await asyncio.to_thread(shutil.rmtree, work_dir, ignore_errors=True)
            return

        metadata_started = time.monotonic()
        cached_raw = _read_inspect_cache(job.cache_key)
        used_cached = cached_raw is not None
        if cached_raw is None:
            if req.session and not job.needs_reinspect:
                job.status = "failed"
                job.error = "Inspection expired. Inspect again to refresh the source link."
                shutil.rmtree(work_dir, ignore_errors=True)
                return
            data = await _shared_inspect(job.url, job.cache_key)
            cached_raw = json.dumps(data, separators=(",", ":"))
        job.metadata_ms = (time.monotonic() - metadata_started) * 1000
        if job.status == "cancelled":
            shutil.rmtree(work_dir, ignore_errors=True)
            return
        info_path = await asyncio.to_thread(_write_private_temp_info, work_dir, cached_raw)
        if info_path is None:
            raise OSError("Could not create private metadata file")
        if job.status == "cancelled":
            info_path.unlink(missing_ok=True)
            await asyncio.to_thread(shutil.rmtree, work_dir, ignore_errors=True)
            return
        job.status = "downloading"
        job.download_started_at = time.monotonic()
        try:
            rc, final_file, last_err = await _exec_download_attempt(
                job, work_dir, yt_dlp, req, container, format_id, subtitle_lang, info_path
            )
        finally:
            if info_path is not None:
                info_path.unlink(missing_ok=True)

        if job.status == "cancelled":
            shutil.rmtree(work_dir, ignore_errors=True)
            return

        validation_error = ""
        async def check_result(rc, path):
            nonlocal validation_error
            if rc != 0 or not path or not path.is_relative_to(work_dir):
                return rc, path
            job.status = "validating"
            job.processing_at = job.processing_at or time.monotonic()
            job.speed = job.eta = None
            ok, validation_error = await asyncio.to_thread(validate_output, path, container, req.kind)
            return (rc, path) if ok else (1, None)

        rc, final_file = await check_result(rc, final_file)

        # A failed cached transfer is never silently re-extracted.
        if (rc != 0 or final_file is None) and used_cached:
            _inspect_cache.pop(job.cache_key, None)
            if any(marker in (last_err or "").lower() for marker in
                   ("403", "404", "410", "cached source", "expired")):
                validation_error = "Source link may have expired. Inspect again to refresh it."

        if job.status == "cancelled":
            shutil.rmtree(work_dir, ignore_errors=True)
            return
        if rc == 0 and final_file and final_file.is_relative_to(work_dir):
            size = final_file.stat().st_size
            job.file_path = final_file
            job.status = "completed"
            job.progress = 100.0
            job.speed = None
            job.eta = None
            job.downloaded_bytes = size
            job.total_bytes = size
            return

        job.status = "failed"
        job.speed = None
        job.eta = None
        job.error = validation_error or (_friendly_inspect_error(last_err) if last_err else "Download failed.")
        shutil.rmtree(work_dir, ignore_errors=True)


@app.post("/api/downloads")
async def create_download(
    body: DownloadRequestBody,
    request: Request,
    _: None = Depends(verify_auth),
) -> dict[str, str]:
    started = time.monotonic()
    if not _check_rate_limit(_client_ip(request)):
        raise HTTPException(status_code=429, detail="Too many requests. Please wait a moment.")
    cleanup_expired_jobs()
    try:
        safe_url = normalize_url(validate_safe_url(body.url, check_dns=False))
        cache_key = _cache_key(body.session, safe_url)
        container = sanitize_container(body.kind, body.container)
        format_id = sanitize_format_id(body.kind, body.formatId)
        subtitle_lang = sanitize_subtitle_lang(body.subtitleLang)
        request_key = _download_request_key(body, safe_url, container, format_id, subtitle_lang)
        duplicate = _active_duplicate(request_key)
        if duplicate:
            return {"id": duplicate.id}
        # Credential-bearing metadata is not retained. A recent session-bound
        # inspection permits one bounded fresh extraction when the job starts.
        fresh = _has_fresh_inspection(cache_key)
        needs_reinspect = bool(body.session and not fresh and _has_recent_uncached_inspection(cache_key))
        if not fresh:
            if body.session and not needs_reinspect:
                raise HTTPException(409, "Inspection expired. Inspect again to refresh the source link.")
            if not body.session:
                await _validate_with_dns(safe_url)
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from None

    # Another request may have created the job while DNS validation was awaiting.
    duplicate = _active_duplicate(request_key)
    if duplicate:
        return {"id": duplicate.id}
    direct_source = None
    if fresh:
        try:
            cached_raw = _read_inspect_cache(cache_key)
            if cached_raw:
                direct_source = _direct_stream_candidate(json.loads(cached_raw), body, container, format_id)
        except (ValueError, TypeError, json.JSONDecodeError):
            direct_source = None
    if direct_source is None:
        try:
            if shutil.disk_usage(WORK_ROOT).free < MIN_FREE_BYTES:
                raise HTTPException(503, "Temporary storage is low. Retry later.")
        except OSError:
            raise HTTPException(503, "Temporary storage is unavailable.") from None
    if sum(j.status in {"queued","fetching","downloading","merging","validating"} for j in jobs.values()) >= MAX_CONCURRENT_JOBS * 3:
        raise HTTPException(503, "Download queue full. Retry shortly.")
    job_id = str(uuid.uuid4())
    job = Job(id=job_id, url=safe_url, cache_key=cache_key, request_key=request_key,
              needs_reinspect=needs_reinspect)
    if direct_source is not None:
        job.stream_url, job.stream_headers, job.stream_size = direct_source
        job.stream_ext = container
        job.stream_title = body.title
        job.status = "downloading"
        job.total_bytes = direct_source[2]
        job.download_started_at = time.monotonic()
    jobs[job_id] = job
    if direct_source is None:
        asyncio.create_task(_run_job(job, body, container, format_id, subtitle_lang))
    job.queue_ack_ms = (time.monotonic() - started) * 1000
    return {"id": job_id}


@app.get("/api/downloads/{job_id}")
def get_download_status(job_id: str, _: None = Depends(verify_auth)) -> dict[str, object]:
    if not JOB_ID_RE.match(job_id) or job_id not in jobs:
        raise HTTPException(status_code=404, detail="Job not found.")
    job = jobs[job_id]
    file_ready = bool(job.status == "completed" and job.file_path and job.file_path.is_file())
    stream_ready = bool(job.stream_url and job.status == "downloading")
    return {
        "id": job.id,
        "status": job.status,
        "progress": round(job.progress, 1),
        "speed": job.speed,
        "eta": job.eta,
        "downloadedBytes": job.downloaded_bytes,
        "totalBytes": job.total_bytes,
        "timings": {
            "queueAckMs": round(job.queue_ack_ms) if job.queue_ack_ms is not None else None,
            "queueWaitMs": round(job.queue_wait_ms) if job.queue_wait_ms is not None else None,
            "metadataMs": round(job.metadata_ms) if job.metadata_ms is not None else None,
            "firstByteMs": round((job.first_byte_at - job.started_at) * 1000) if job.first_byte_at else None,
            "sourceStartMs": round((job.first_byte_at - job.download_started_at) * 1000) if job.first_byte_at and job.download_started_at else None,
            "measuredBytes": job.measured_bytes,
            "sourceTransferMs": round((job.last_byte_at - job.first_byte_at) * 1000) if job.first_byte_at and job.last_byte_at and job.last_byte_at > job.first_byte_at else None,
            "sourceBytes": job.source_bytes,
            "processingMs": round(((job.finished_at or time.monotonic()) - job.processing_at) * 1000) if job.processing_at else None,
            "totalMs": round(((job.finished_at or time.monotonic()) - job.started_at) * 1000),
        },
        "error": job.error,
        "fileReady": file_ready,
        "streamReady": stream_ready,
        "fileDelivered": job.file_delivered,
        "downloadToken": create_file_token(job.id) if ((file_ready or stream_ready) and API_KEY) else None,
    }


def _open_public_media(url: str, headers: dict[str, str]):
    safe_url = validate_safe_url(url)
    request_headers = {"Accept-Encoding": "identity", **headers}
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}), PublicHTTPHandler(), PublicHTTPSHandler(), _SafeRedirectHandler()
    )
    return opener.open(urllib.request.Request(safe_url, headers=request_headers), timeout=20)


def _download_disposition(title: str, extension: str) -> str:
    stem = re.sub(r"[\x00-\x1f\x7f/\\:*?\"<>|]+", "_", title).strip(" .")[:180] or "media"
    filename = f"{stem}.{extension}"
    fallback = filename.encode("ascii", errors="ignore").decode("ascii").replace('"', "_") or f"media.{extension}"
    encoded = urllib.parse.quote(filename, safe="")
    return f'attachment; filename="{fallback}"; filename*=UTF-8\'\'{encoded}'


def _record_delivered_range(job: Job, start: int, end: int, total: int) -> None:
    ranges = sorted([*job.delivery_ranges, (start, end)])
    merged: list[tuple[int, int]] = []
    for left, right in ranges:
        if merged and left <= merged[-1][1] + 1:
            merged[-1] = (merged[-1][0], max(merged[-1][1], right))
        else:
            merged.append((left, right))
    job.delivery_ranges = merged
    if merged and merged[0][0] == 0 and merged[0][1] >= total - 1 and job.status == "completed":
        try:
            work_dir = safe_job_dir(job.id)
        except ValueError:
            return
        job.file_path = None
        job.file_delivered = True
        shutil.rmtree(work_dir, ignore_errors=True)


async def _stored_file_body(job: Job, handle, start: int, end: int, total: int):
    remaining = end - start + 1
    sent = 0
    delivered = False
    try:
        while sent < remaining:
            chunk = await asyncio.to_thread(handle.read, min(256 * 1024, remaining - sent))
            if not chunk:
                raise ValueError("The stored file ended before its declared size.")
            sent += len(chunk)
            yield chunk
        delivered = True
    finally:
        await asyncio.to_thread(handle.close)
        job.file_response = None
        if delivered:
            _record_delivered_range(job, start, end, total)
        with job.delivery_lock:
            job.file_delivery_active = False


async def _direct_stream_body(job: Job, response, prefix: bytes, total: int, release_slot):
    count = len(prefix)
    meter = TransferMeter()
    succeeded = False
    try:
        if job.status == "cancelled":
            return
        if prefix:
            now = time.monotonic()
            job.first_byte_at = now
            job.downloaded_bytes = count
            job.source_bytes = count
            job.last_byte_at = now
            job.progress = min(99.0, count * 100 / total)
            meter.observe(count, now)
            yield prefix
        while job.status != "cancelled":
            chunk = await asyncio.to_thread(response.read, 256 * 1024)
            if not chunk:
                break
            if count + len(chunk) > total or count + len(chunk) > MAX_JOB_BYTES:
                raise ValueError("Source exceeded its verified file size.")
            count += len(chunk)
            now = time.monotonic()
            rate = meter.observe(count, now)
            job.last_byte_at = now
            job.downloaded_bytes = count
            job.source_bytes = count
            job.measured_bytes = max(0, count - len(prefix))
            job.speed = format_rate(rate)
            job.progress = min(99.0, count * 100 / total)
            if rate is not None and rate > 0:
                job.eta = f"{max(0, round((total - count) / rate))}s"
            yield chunk
        if job.status == "cancelled":
            return
        if count != total:
            raise ValueError("Transfer ended before the verified file size was received.")
        job.status = "completed"
        job.progress = 100.0
        job.downloaded_bytes = total
        job.total_bytes = total
        job.file_delivered = True
        job.speed = job.eta = None
        succeeded = True
    except Exception as exc:
        if job.status != "cancelled":
            job.status = "failed"
            job.error = str(exc)[:256]
            job.speed = job.eta = None
        raise
    finally:
        await asyncio.to_thread(response.close)
        release_slot()
        job.stream_response = None
        if job.status not in {"completed", "cancelled", "failed"}:
            job.status = "failed"
            job.error = "Transfer ended before completion."
        job.finished_at = time.monotonic()
        outcome = "success" if succeeded else "cancelled" if job.status == "cancelled" else _guardian_failure(job.error or "Transfer interrupted.")
        guardian.record("download", outcome, (job.finished_at - job.started_at) * 1000)


@app.get("/api/downloads/{job_id}/stream")
@app.get("/api/downloads/{job_id}/file")
async def download_job_file(
    job_id: str,
    request: Request,
    token: str | None = Query(default=None),
    authorization: str | None = Header(default=None),
) -> Response:
    if API_KEY:
        bearer_ok = bool(
            authorization
            and authorization.startswith("Bearer ")
            and hmac.compare_digest(authorization[7:].strip(), API_KEY)
        )
        if not (bearer_ok or verify_file_token(job_id, token)):
            raise HTTPException(status_code=401, detail="Invalid or expired download token.")
    if not JOB_ID_RE.match(job_id) or job_id not in jobs:
        raise HTTPException(status_code=404, detail="Job not found.")
    job = jobs[job_id]
    if job.stream_url:
        if job.status != "downloading":
            raise HTTPException(status_code=404, detail="Stream is not available.")
        if request.headers.get("range"):
            raise HTTPException(status_code=416, detail="Range requests are not available for this stream.")
        if job.stream_started:
            raise HTTPException(status_code=409, detail="The stream has already started.")
        job.stream_started = True
        upstream = None
        acquired = False
        slot_released = False
        def release_slot():
            nonlocal slot_released
            if acquired and not slot_released:
                slot_released = True
                semaphore.release()
        def finalize_stream():
            release_slot()
            if job.status == "downloading":
                job.status = "failed"
                job.error = "Browser transfer ended before completion."
                job.finished_at = time.monotonic()
                guardian.record("download", _guardian_failure(job.error), (job.finished_at - job.started_at) * 1000)
        try:
            await asyncio.wait_for(semaphore.acquire(), timeout=5)
            acquired = True
            upstream = await asyncio.to_thread(_open_public_media, job.stream_url, job.stream_headers)
            if upstream.status != 200:
                raise ValueError("The source did not return a complete media response.")
            if upstream.headers.get("Content-Encoding", "identity").lower() != "identity":
                raise ValueError("The source returned an encoded media response.")
            length = int(upstream.headers.get("Content-Length", "0"))
            media_type = upstream.headers.get_content_type().lower()
            expected_type = "audio/mpeg" if job.stream_ext == "mp3" else "video/mp4"
            if length <= 0 or length > MAX_JOB_BYTES or (job.stream_size is not None and length != job.stream_size):
                raise ValueError("The source returned an invalid file size.")
            if media_type not in {expected_type, "application/octet-stream"}:
                raise ValueError("The source did not return the requested media type.")
            prefix = await asyncio.to_thread(upstream.read, min(4096, length))
            if detected_container(prefix) != job.stream_ext:
                raise ValueError("The source did not return the requested media format.")
            if job.stream_size is None:
                job.stream_size = length
            job.total_bytes = length
            job.stream_response = upstream
            suffix = job.stream_ext or "mp4"
            headers = {
                "Content-Length": str(length),
                "Content-Disposition": _download_disposition(job.stream_title, suffix),
                "Cache-Control": "no-store",
                "Accept-Ranges": "none",
                "X-Content-Type-Options": "nosniff",
            }
            return StreamingResponse(
                _direct_stream_body(job, upstream, prefix, length, release_slot), media_type=media_type, headers=headers,
                background=BackgroundTask(finalize_stream),
            )
        except (OSError, ValueError, TypeError, asyncio.TimeoutError) as exc:
            release_slot()
            if upstream is not None:
                await asyncio.to_thread(upstream.close)
            job.status = "failed"
            job.error = str(exc)[:256]
            job.finished_at = time.monotonic()
            guardian.record("download", _guardian_failure(job.error), (job.finished_at - job.started_at) * 1000)
            raise HTTPException(status_code=502, detail="The source stream could not be verified.") from None
    if job.status != "completed" or not job.file_path or not job.file_path.is_file():
        raise HTTPException(status_code=404, detail="File not ready.")
    work_dir = safe_job_dir(job_id)
    resolved = job.file_path.resolve()
    if not resolved.is_relative_to(work_dir):
        raise HTTPException(status_code=403, detail="Invalid file path.")
    with job.delivery_lock:
        if job.file_delivery_active:
            raise HTTPException(status_code=409, detail="The file is already being delivered.")
        job.file_delivery_active = True
    total = resolved.stat().st_size
    if total <= 0 or total > MAX_JOB_BYTES:
        with job.delivery_lock:
            job.file_delivery_active = False
        raise HTTPException(status_code=404 if total <= 0 else 413,
                            detail="File is empty." if total <= 0 else "File exceeds the configured job size limit.")
    start, end, status_code = 0, total - 1, 200
    range_header = request.headers.get("range")
    if range_header:
        match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip()) if len(range_header) <= 128 else None
        if not match or not any(match.groups()):
            with job.delivery_lock:
                job.file_delivery_active = False
            raise HTTPException(status_code=416, detail="Invalid byte range.", headers={"Content-Range": f"bytes */{total}"})
        left, right = match.groups()
        if not left:
            suffix = int(right)
            start = max(0, total - suffix) if suffix > 0 else total
            end = total - 1
        else:
            start = int(left)
            end = min(int(right), total - 1) if right else total - 1
        if start >= total or end < start:
            with job.delivery_lock:
                job.file_delivery_active = False
            raise HTTPException(status_code=416, detail="Byte range is not satisfiable.", headers={"Content-Range": f"bytes */{total}"})
        status_code = 206
    try:
        handle = await asyncio.to_thread(resolved.open, "rb")
        await asyncio.to_thread(handle.seek, start)
    except OSError:
        with job.delivery_lock:
            job.file_delivery_active = False
        raise HTTPException(status_code=404, detail="File is no longer available.") from None
    job.file_response = handle
    media_type = {
        ".mp4":"video/mp4", ".webm":"video/webm", ".mkv":"video/x-matroska",
        ".mp3":"audio/mpeg", ".m4a":"audio/mp4", ".opus":"audio/ogg",
        ".wav":"audio/wav", ".flac":"audio/flac"
    }.get(resolved.suffix.lower(), "application/octet-stream")
    headers = {
        "Content-Length": str(end - start + 1),
        "Content-Disposition": _download_disposition(resolved.stem, resolved.suffix.lstrip(".").lower()),
        "Cache-Control": "no-store",
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
    }
    if status_code == 206:
        headers["Content-Range"] = f"bytes {start}-{end}/{total}"
    def finalize_file_delivery():
        if job.file_response is handle:
            handle.close()
            job.file_response = None
        with job.delivery_lock:
            job.file_delivery_active = False
    return StreamingResponse(_stored_file_body(job, handle, start, end, total), media_type=media_type,
                             status_code=status_code, headers=headers,
                             background=BackgroundTask(finalize_file_delivery))


@app.delete("/api/downloads/{job_id}")
async def cancel_download(job_id: str, _: None = Depends(verify_auth)) -> dict[str, bool]:
    if not JOB_ID_RE.match(job_id) or job_id not in jobs:
        raise HTTPException(status_code=404, detail="Job not found.")
    job = jobs[job_id]
    job.status = "cancelled"
    if job.proc:
        _terminate_process(job.proc)
    if job.stream_response is not None:
        await asyncio.to_thread(job.stream_response.close)
    if job.file_response is not None:
        await asyncio.to_thread(job.file_response.close)
    try:
        await asyncio.to_thread(shutil.rmtree, safe_job_dir(job_id), ignore_errors=True)
    except ValueError:
        pass
    return {"cancelled": True}


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        validate_safe_url(resolved)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


@app.get("/api/feed")
def fetch_feed(request: Request, url: str = Query(..., min_length=1, max_length=2048), _: None = Depends(verify_auth)) -> dict[str, str]:
    if not _check_rate_limit(_client_ip(request)):
        raise HTTPException(status_code=429, detail="Too many requests. Please wait a moment.")
    try:
        safe_url = validate_safe_url(url)
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from None

    handlers = [_SafeRedirectHandler(), urllib.request.ProxyHandler({})]
    if not ALLOW_PRIVATE_HOSTS:
        handlers.extend([PublicHTTPHandler(), PublicHTTPSHandler()])
    opener = urllib.request.build_opener(*handlers)
    req = urllib.request.Request(safe_url, headers={"User-Agent": "MOMO/2.0.0 (+https://github.com/2platemomo/momo)"})
    try:
        with opener.open(req, timeout=15) as resp:
            data = resp.read(MAX_FEED_BYTES + 1)
            if len(data) > MAX_FEED_BYTES:
                raise HTTPException(status_code=413, detail="Feed exceeded 2 MB limit.")
            return {"xml": data.decode("utf-8", errors="replace")}
    except HTTPException:
        raise
    except (urllib.error.URLError, ValueError):
        raise HTTPException(status_code=502, detail="Could not fetch feed.") from None
