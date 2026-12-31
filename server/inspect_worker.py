"""Reusable isolated metadata process. A fresh YoutubeDL session owns each request."""
import contextlib
import ipaddress
import json
import shutil
import subprocess
import socket
import sys
import time
import urllib.parse

import yt_dlp

resolve = socket.getaddrinfo
def public_addresses(*args, **kwargs):
    records = resolve(*args, **kwargs)
    for record in records:
        address = ipaddress.ip_address(record[4][0])
        if not address.is_global or address.is_multicast or address.is_reserved:
            raise OSError("Non-public destination")
    return records

socket.getaddrinfo = public_addresses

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
    with yt_dlp.YoutubeDL(options) as ydl:
        ready = time.monotonic()
        info = ydl.extract_info(url, download=False)
        if not info:
            raise ValueError("Unavailable")
        return dict(data=ydl.sanitize_info(info, remove_private_keys=True),
                    init=round((ready-start)*1000), source=round((time.monotonic()-ready)*1000))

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
