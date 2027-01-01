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
import hashlib
import hmac
import ipaddress
import json
import os
import re
import shutil
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

VIDEO_CONTAINERS = {"mp4", "mkv", "webm"}
AUDIO_CONTAINERS = {"mp3", "m4a", "flac", "opus", "wav"}
FORMAT_ID_RE = re.compile(r"^(?:best|bestaudio|height:\d{3,4}|id:[a-zA-Z0-9._-]+)$")
SUBTITLE_LANG_RE = re.compile(r"^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?(?:,[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?)*$")
JOB_ID_RE = re.compile(r"^[a-f0-9-]{36}$")

WORK_ROOT = Path(os.environ.get("MOMO_WORK_DIR", "/tmp/momo-jobs")).resolve()
API_KEY = os.environ.get("MOMO_API_KEY", "").strip()
TOKEN_SECRET = hashlib.sha256(b"momo-file-token:" + (API_KEY or uuid.uuid4().hex).encode("utf-8")).digest()
FILE_TOKEN_TTL_SECONDS = 900
JOB_TTL_SECONDS = max(60, int(os.environ.get("MOMO_JOB_TTL_SECONDS", "1800")))
MAX_CONCURRENT_JOBS = max(1, min(6, int(os.environ.get("MOMO_MAX_JOBS", "2"))))
MAX_FEED_BYTES = 2 * 1024 * 1024
ALLOW_PRIVATE_HOSTS = os.environ.get("MOMO_ALLOW_PRIVATE_HOSTS", "false").lower() == "true"
INFO_CACHE_TTL_SECONDS = 300
INFO_CACHE_MAX = 50
INFO_CACHE_MAX_ENTRY_BYTES = 12_000_000
INFO_CACHE_MAX_BYTES = 32_000_000
RATE_LIMIT_PER_MIN = max(0, int(os.environ.get("MOMO_RATE_LIMIT_PER_MIN", "30")))
RATE_MAX_CLIENTS = 1024
TRUST_PROXY_HEADERS = os.environ.get("MOMO_TRUST_PROXY_HEADERS", "false").lower() == "true"

WORK_ROOT.mkdir(parents=True, exist_ok=True)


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
            # Hostname is not a literal IP — resolve when requested.
            if check_dns:
                try:
                    infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
                except socket.gaierror:
                    raise ValueError("Could not resolve host.") from None
                for info in infos:
                    ip_addr = info[4][0]
                    if _is_blocked_ip(ip_addr):
                        raise ValueError("URL resolves to a blocked private network address.")

    return urllib.parse.urlunparse(parsed)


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
    text = (stderr or "").strip()
    if not text:
        return "Could not inspect URL."
    if "403 Forbidden" in text or "HTTP Error 403" in text:
        return "The site denied access (403). Check whether the link opens in your browser."
    lower = text.lower()
    if "logged-in" in lower or "login required" in lower or "--cookies-from-browser" in lower:
        return "The site requires access or login. Only public videos can be inspected."
    if "Failed to parse JSON" in text and "<" in text:
        return "The site returned a web page instead of video details. Check the link or try again later."
    if "429" in lower:
        return "Source rate limit reached. Try again later."
    if "sign in" in lower or "not a bot" in lower or "private video" in lower:
        return "Source requires login or verification. Use a public link."
    if "unsupported url" in lower:
        return "This source or link type is unsupported."
    return "Media unavailable. Check public access or try again later."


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
    status: str = "queued"
    progress: float = 0.0
    speed: str | None = None
    eta: str | None = None
    downloaded_bytes: int | None = None
    total_bytes: int | None = None
    error: str | None = None
    file_path: Path | None = None
    created_at: float = field(default_factory=time.time)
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


app = FastAPI(title="MOMO Backend API", version="1.4.0")
allowed_origins = [o.strip() for o in os.environ.get("MOMO_ALLOWED_ORIGINS", "*").split(",") if o.strip()]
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

jobs: dict[str, Job] = {}
semaphore = asyncio.Semaphore(MAX_CONCURRENT_JOBS)
_inspect_cache: dict[str, tuple[float, bytes]] = {}
_pending_inspections: dict[str, asyncio.Task[dict[str, object]]] = {}
_rate_buckets: dict[str, deque[float]] = {}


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
    if TRUST_PROXY_HEADERS:
        fwd = request.headers.get("x-forwarded-for", "")
        first = fwd.split(",", 1)[0].strip()
        if first:
            return first
    return request.client.host if request.client else "unknown"


def _check_rate_limit(client_key: str, *, now: float | None = None) -> bool:
    if RATE_LIMIT_PER_MIN <= 0:
        return True
    ts = now if now is not None else time.monotonic()
    window_start = ts - 60.0
    if len(_rate_buckets) >= RATE_MAX_CLIENTS and client_key not in _rate_buckets:
        stale = [k for k, q in _rate_buckets.items() if not q or q[-1] <= window_start]
        for k in stale:
            _rate_buckets.pop(k, None)
        if len(_rate_buckets) >= RATE_MAX_CLIENTS:
            oldest_key = next(iter(_rate_buckets), None)
            if oldest_key is not None:
                _rate_buckets.pop(oldest_key, None)
    bucket = _rate_buckets.setdefault(client_key, deque())
    while bucket and bucket[0] <= window_start:
        bucket.popleft()
    if len(bucket) >= RATE_LIMIT_PER_MIN:
        return False
    bucket.append(ts)
    return True


def _remember_inspect(url: str, data: dict[str, object], *, now: float | None = None) -> None:
    formats = data.get("formats")
    if (
        not isinstance(formats, list)
        or not formats
        or data.get("is_live")
        or data.get("_type", "video") != "video"
    ):
        return
    ts = now if now is not None else time.monotonic()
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
    expired = [jid for jid, j in jobs.items() if j.status in ("completed", "failed", "cancelled") and now - j.created_at > JOB_TTL_SECONDS]
    for jid in expired:
        jobs.pop(jid, None)
        try:
            d = safe_job_dir(jid)
            shutil.rmtree(d, ignore_errors=True)
        except ValueError:
            pass


_engine_meta: dict[str, object] = {
    "ytDlpVersion": None,
    "ffmpegAvailable": bool(shutil.which("ffmpeg")),
    "aria2cAvailable": bool(shutil.which("aria2c")),
}


_MAX_INSPECT_WORKERS = 3
_slots = asyncio.Semaphore(_MAX_INSPECT_WORKERS)
_idle = []
_timings = {}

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
    while _idle:
        proc = _idle.pop()
        if proc.returncode is None:
            proc.kill()
        await proc.wait()


@app.get("/health")
def health(_: None = Depends(verify_auth)) -> dict[str, object]:
    cleanup_expired_jobs()
    return {"status": "ok" if _engine_meta["ytDlpVersion"] else "missing_yt_dlp",
            "commit": os.getenv("RENDER_GIT_COMMIT", "")[:12], **_engine_meta}


async def _execute_inspect(safe_url: str, cache_key: str) -> dict[str, object]:
    playlist = _is_likely_playlist(safe_url)
    started = time.monotonic()
    try:
        await asyncio.wait_for(_slots.acquire(), timeout=3)
    except asyncio.TimeoutError:
        raise HTTPException(503, "Inspection busy. Retry shortly.") from None
    proc = None
    try:
        queued = time.monotonic()
        while _idle and _idle[-1].returncode is not None:
            _idle.pop()
        proc = _idle.pop() if _idle else await _spawn_worker()
        proc.stdin.write(json.dumps([safe_url, playlist]).encode()+b"\n")
        await proc.stdin.drain()
        line = await asyncio.wait_for(proc.stdout.readline(), timeout=50 if _is_youtube_host(safe_url) and not playlist else 32 if playlist else 20)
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
        _slots.release()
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


@app.post("/api/inspect")
async def inspect_media(
    body: InspectRequest,
    request: Request,
    _: None = Depends(verify_auth),
) -> dict[str, object]:
    if not _check_rate_limit(_client_ip(request)):
        raise HTTPException(status_code=429, detail="Too many requests. Please wait a moment.")
    try:
        safe_url = normalize_url(await asyncio.to_thread(validate_safe_url, body.url))
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from None

    cache_key = _cache_key(body.session, safe_url)
    cached = _read_inspect_cache(cache_key)
    if cached:
        request.state.timing = "cache;desc=hit"
        return public_metadata(json.loads(cached))

    task = _pending_inspections.get(cache_key)
    if task is None:
        if len(_pending_inspections) >= 8:
            raise HTTPException(503, "Inspection busy. Retry shortly.")
        task = asyncio.create_task(_execute_inspect(safe_url, cache_key))
        _pending_inspections[cache_key] = task

        def _clear_pending(done: asyncio.Task[dict[str, object]], key: str = cache_key) -> None:
            if _pending_inspections.get(key) is done:
                _pending_inspections.pop(key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(_clear_pending)
    data = await asyncio.shield(task)
    request.state.timing = _timings.pop(cache_key, "shared")
    return public_metadata(data)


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
    args = [yt_dlp]
    if info_json_path is not None:
        args += ["--load-info-json", str(info_json_path)]
    args += [
        "--newline",
        "--progress",
        "--no-warnings",
        "--no-playlist",
        "--ignore-config",
        "--abort-on-unavailable-fragments",
        "--continue",
        "--socket-timeout",
        "20",
        "--buffer-size",
        "1M",
        "--http-chunk-size",
        "10M",
        "--restrict-filenames",
        "--concurrent-fragments",
        "4",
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

    if shutil.which("aria2c") and not urllib.parse.urlsplit(job.url).path.lower().endswith((".mp4",".webm",".m4a",".mp3",".m3u8",".mpd")):
        args += ["--downloader", "aria2c", "--downloader-args", "aria2c:-x 4 -s 4 -k 1M"]

    if req.kind == "audio":
        fmt = format_id[3:] if format_id.startswith("id:") else "bestaudio/best"
        args += ["-f", fmt, "-x", "--audio-format", container, "--audio-quality", "0"]
    else:
        args += ["-f", build_video_selector(format_id), "--merge-output-format", container]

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
    final_file: Path | None = None
    last_err = ""

    assert proc.stdout is not None and proc.stderr is not None

    async def read_err() -> None:
        nonlocal last_err
        async for raw in proc.stderr:
            line = raw.decode("utf-8", errors="ignore").strip()
            if line:
                last_err = line

    err_task = asyncio.create_task(read_err())
    async for raw in proc.stdout:
        line = raw.decode("utf-8", errors="ignore").strip()
        if line.startswith("MOMO_FILE|"):
            candidate = Path(line.split("|", 1)[1].strip()).resolve()
            if candidate.is_relative_to(work_dir) and candidate.is_file() and candidate.stat().st_size > 0:
                final_file = candidate
            continue
        parsed = parse_progress_line(line)
        if parsed:
            job.progress = float(parsed["progress"])
            job.speed = parsed["speed"]  # type: ignore[assignment]
            job.eta = parsed["eta"]  # type: ignore[assignment]
            job.downloaded_bytes = parsed["downloadedBytes"]  # type: ignore[assignment]
            job.total_bytes = parsed["totalBytes"]  # type: ignore[assignment]
            if job.progress >= 99.5:
                job.status = "merging"
        elif "[Merger]" in line or "[ExtractAudio]" in line or "[EmbedThumbnail]" in line:
            job.status = "merging"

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
    async with semaphore:
        if job.status == "cancelled":
            return
        job.status = "downloading"
        work_dir = safe_job_dir(job.id)
        work_dir.mkdir(parents=True, exist_ok=True)
        yt_dlp = shutil.which("yt-dlp")
        if not yt_dlp:
            job.status = "failed"
            job.error = "yt-dlp is not installed on this server."
            return

        cached_raw = _read_inspect_cache(job.cache_key)
        info_path = _write_private_temp_info(work_dir, cached_raw) if cached_raw else None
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

        # Expired CDN URL or empty result from cached metadata: evict and retry once directly.
        if (rc != 0 or final_file is None) and info_path is not None:
            _inspect_cache.pop(job.cache_key, None)
            job.status = "downloading"
            job.progress = 0.0
            job.speed = None
            job.eta = None
            job.downloaded_bytes = None
            job.total_bytes = None
            rc, final_file, last_err = await _exec_download_attempt(
                job, work_dir, yt_dlp, req, container, format_id, subtitle_lang, None
            )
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
        job.error = _friendly_inspect_error(last_err) if last_err else "Download failed."


@app.post("/api/downloads")
async def create_download(
    body: DownloadRequestBody,
    request: Request,
    _: None = Depends(verify_auth),
) -> dict[str, str]:
    if not _check_rate_limit(_client_ip(request)):
        raise HTTPException(status_code=429, detail="Too many requests. Please wait a moment.")
    cleanup_expired_jobs()
    try:
        safe_url = normalize_url(await asyncio.to_thread(validate_safe_url, body.url))
        container = sanitize_container(body.kind, body.container)
        format_id = sanitize_format_id(body.kind, body.formatId)
        subtitle_lang = sanitize_subtitle_lang(body.subtitleLang)
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from None

    if sum(j.status in {"queued","downloading","merging"} for j in jobs.values()) >= MAX_CONCURRENT_JOBS * 3:
        raise HTTPException(503, "Download queue full. Retry shortly.")
    job_id = str(uuid.uuid4())
    job = Job(id=job_id, url=safe_url, cache_key=_cache_key(body.session, safe_url))
    jobs[job_id] = job
    asyncio.create_task(_run_job(job, body, container, format_id, subtitle_lang))
    return {"id": job_id}


@app.get("/api/downloads/{job_id}")
def get_download_status(job_id: str, _: None = Depends(verify_auth)) -> dict[str, object]:
    if not JOB_ID_RE.match(job_id) or job_id not in jobs:
        raise HTTPException(status_code=404, detail="Job not found.")
    job = jobs[job_id]
    file_ready = bool(job.status == "completed" and job.file_path and job.file_path.is_file())
    return {
        "id": job.id,
        "status": job.status,
        "progress": round(job.progress, 1),
        "speed": job.speed,
        "eta": job.eta,
        "downloadedBytes": job.downloaded_bytes,
        "totalBytes": job.total_bytes,
        "error": job.error,
        "fileReady": file_ready,
        "downloadToken": create_file_token(job.id) if (file_ready and API_KEY) else None,
    }


@app.get("/api/downloads/{job_id}/file")
def download_job_file(
    job_id: str,
    token: str | None = Query(default=None),
    authorization: str | None = Header(default=None),
) -> FileResponse:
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
    if job.status != "completed" or not job.file_path or not job.file_path.is_file():
        raise HTTPException(status_code=404, detail="File not ready.")
    work_dir = safe_job_dir(job_id)
    resolved = job.file_path.resolve()
    if not resolved.is_relative_to(work_dir):
        raise HTTPException(status_code=403, detail="Invalid file path.")
    return FileResponse(path=resolved, filename=resolved.name, media_type={
        ".mp4":"video/mp4", ".webm":"video/webm", ".mkv":"video/x-matroska",
        ".mp3":"audio/mpeg", ".m4a":"audio/mp4", ".opus":"audio/ogg",
        ".wav":"audio/wav", ".flac":"audio/flac"
    }.get(resolved.suffix.lower(), "application/octet-stream"))


@app.delete("/api/downloads/{job_id}")
def cancel_download(job_id: str, _: None = Depends(verify_auth)) -> dict[str, bool]:
    if not JOB_ID_RE.match(job_id) or job_id not in jobs:
        raise HTTPException(status_code=404, detail="Job not found.")
    job = jobs[job_id]
    job.status = "cancelled"
    if job.proc and job.proc.returncode is None:
        job.proc.terminate()
    try:
        shutil.rmtree(safe_job_dir(job_id), ignore_errors=True)
    except ValueError:
        pass
    return {"cancelled": True}


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        resolved = urllib.parse.urljoin(req.full_url, newurl)
        validate_safe_url(resolved)
        return super().redirect_request(req, fp, code, msg, headers, resolved)


@app.get("/api/feed")
def fetch_feed(url: str = Query(..., min_length=1, max_length=2048), _: None = Depends(verify_auth)) -> dict[str, str]:
    try:
        safe_url = validate_safe_url(url)
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from None

    opener = urllib.request.build_opener(_SafeRedirectHandler())
    req = urllib.request.Request(safe_url, headers={"User-Agent": "MOMO/1.4.0 (+https://github.com/2platemomo/momo)"})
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
