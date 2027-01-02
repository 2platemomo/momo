"""Reusable isolated metadata process. A fresh YoutubeDL session owns each request."""
import contextlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import urllib.parse

import yt_dlp

sys.path.insert(0, str(Path(__file__).resolve().parent))
from network_guard import install_network_guard, restrict_yt_dlp
from media_pipeline import normalize_generic_formats
from momo_native import PAGE_LIMIT, drop_unused_cookies, extract_native, is_unresolved_generic
from yt_dlp.utils import DownloadError
from extractor_routing import ExtractorRouteCache

install_network_guard(allow_private=os.environ.get("MOMO_ALLOW_PRIVATE_HOSTS", "").lower() == "true")

def detect_js_runtimes():
    node = shutil.which("node")
    if node:
        try:
            version = subprocess.run(
                [node, "--version"], capture_output=True, text=True, timeout=2, check=False
            ).stdout.strip()
            if version.startswith("v") and int(version[1:].split(".", 1)[0]) >= 22:
                return {"node": {}}
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass
    if shutil.which("deno"):
        return {"deno": {}}
    return {}

JS_RUNTIMES = detect_js_runtimes()
ROUTE_CACHE = ExtractorRouteCache()

class InspectionYDL(yt_dlp.YoutubeDL):
    """Keep a bounded copy of the requested HTML for the fallback."""
    def __init__(self, options, page):
        self.page = urllib.parse.urlsplit(page)
        self.document = None
        super().__init__(options)

    def urlopen(self, request):
        response = super().urlopen(request)
        requested = urllib.parse.urlsplit(request if isinstance(request, str) else request.url)
        final = urllib.parse.urlsplit(response.url)
        def key(parts):
            return (parts.scheme.lower(), parts.netloc.lower(), parts.path or "/", parts.query)
        if (key(requested) == key(self.page) and final.netloc.lower() == self.page.netloc.lower()
                and "html" in response.headers.get("Content-Type", "").lower()):
            original_read = response.read
            captured = bytearray()
            def read(amount=None):
                data = original_read(amount)
                if len(captured) <= PAGE_LIMIT:
                    captured.extend(data[:PAGE_LIMIT + 1 - len(captured)])
                    if amount is None and len(captured) <= PAGE_LIMIT:
                        self.document = (bytes(captured), response.url)
                return data
            response.read = read
        return response


def _native_fallback(url, document):
    result = extract_native(url, document=document)
    if result is None and document is not None:
        result = extract_native(url)
    return result


def inspect(url, playlist):
    start = time.monotonic()
    options = dict(quiet=True, no_warnings=True, skip_download=True, cachedir=False,
                   check_formats=False, noplaylist=not playlist, socket_timeout=10,
                   extractor_retries=1, retries=1, getcomments=False, proxy='',
                   geo_bypass=False, allowed_extractors=['default'])
    if JS_RUNTIMES:
        options["js_runtimes"] = JS_RUNTIMES
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    if not playlist and (host in {"youtube.com", "youtu.be"} or host.endswith(".youtube.com")):
        options["extractor_args"] = {"youtube": {"player_skip": ["initial_data"]}}
    if playlist:
        options.update(extract_flat='in_playlist', playlistend=100)
    with InspectionYDL(options, url) as ydl:
        restrict_yt_dlp(ydl)
        ready = time.monotonic()
        cached_key = ROUTE_CACHE.select(
            url,
            lambda key, page: ydl.get_info_extractor(key).suitable(page),
        )
        try:
            info = ydl.extract_info(url, download=False, ie_key=cached_key) if cached_key else ydl.extract_info(url, download=False)
        except DownloadError as exc:
            if cached_key:
                # A known route failed. Keep the normal public-page fallback
                # available only for yt-dlp's explicit unsupported-URL result.
                ROUTE_CACHE.forget(url)
            # Only unsupported URLs may use the bounded HTML metadata fallback.
            if playlist or "unsupported url" not in str(exc).lower():
                raise
            info = extract_native(url, document=ydl.document)
            if info is None:
                raise ValueError("No supported media format was found in the public player.") from None
        generic_without_media = (
            info
            and not playlist
            and str(info.get("extractor_key", "")).lower() in {"generic", "html5mediaembed"}
            and not info.get("formats")
            and not info.get("url")
        )
        if generic_without_media:
            info = _native_fallback(url, ydl.document)
            if info is None:
                raise ValueError("No supported media format was found in the public player.")
        elif info and is_unresolved_generic(info):
            # Do not present an HTML page as a downloadable video.
            info = None if playlist else _native_fallback(url, ydl.document)
            if info is None:
                raise ValueError("No supported media format was found in the public player.")
        if not info:
            raise ValueError("Unavailable")
        if info.get("has_drm"):
            raise ValueError("Protected media is not supported")
        if not cached_key and not playlist:
            selected_key = str(info.get("extractor_key") or "")
            if selected_key in ydl._ies:
                ROUTE_CACHE.remember(url, selected_key)
        if "formats" in info:
            info["formats"] = [f for f in info["formats"] if not f.get("has_drm")]
        info = normalize_generic_formats(ydl, info)
        info = ydl.sanitize_info(info, remove_private_keys=True)
        info = drop_unused_cookies(info)
        return dict(data=info, init=round((ready-start)*1000), source=round((time.monotonic()-ready)*1000))

for line in sys.stdin.buffer:
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = inspect(*json.loads(line))
        payload = json.dumps(result, separators=(',', ':'))
        if len(payload)>12000000:
            raise ValueError("Metadata too large")
    except Exception as exc:
        payload = json.dumps(dict(error=str(exc)[-1024:]))
    print(payload, flush=True)
