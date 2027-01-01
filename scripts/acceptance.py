"""Run real backend downloads only for explicitly authorized, music-free test media.

The manifest is private JSON. Each entry needs url, group, authorized=true and
no_protected_music=true. See --help. Reports omit URLs and credentials.
"""
import argparse
import hashlib
import json
import math
import os
import pathlib
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

COUNTS = {"youtube": 10, "instagram": 10, "facebook": 10, "other": 15, "direct": 5}


def group_for(url):
    parsed = urllib.parse.urlsplit(url)
    host = (parsed.hostname or "").lower()
    if host == "youtu.be" or host == "youtube.com" or host.endswith(".youtube.com"):
        return "youtube"
    if host == "instagram.com" or host.endswith(".instagram.com"):
        return "instagram"
    if host == "fb.watch" or host == "facebook.com" or host.endswith(".facebook.com"):
        return "facebook"
    if pathlib.PurePosixPath(parsed.path).suffix.lower() in {".mp4", ".webm", ".mp3", ".m4a"}:
        return "direct"
    return "other"


def validate(cases):
    counts = dict.fromkeys(COUNTS, 0)
    seen = set()
    for case in cases:
        url = case["url"]
        parsed = urllib.parse.urlsplit(url)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
                or not case.get("authorized") or not case.get("no_protected_music")):
            raise ValueError("Every case needs an HTTPS URL and explicit media authorization")
        key = urllib.parse.urlunsplit((parsed.scheme, parsed.netloc.lower(), parsed.path, parsed.query, ""))
        if key in seen or case["group"] != group_for(url):
            raise ValueError("Duplicate URL or incorrect group")
        seen.add(key)
        counts[case["group"]] += 1
    if any(counts[group] < count for group, count in COUNTS.items()):
        raise ValueError(f"Incomplete matrix: {counts}")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise RuntimeError("Unexpected backend redirect")


def percentile(values, p):
    return sorted(values)[max(0, math.ceil(len(values) * p) - 1)] if values else None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=pathlib.Path)
    parser.add_argument("--api", required=True, help="HTTPS backend base URL or local loopback")
    parser.add_argument("--output", type=pathlib.Path, default=pathlib.Path(".cache/acceptance-report.json"))
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--download", action="store_true", help="Actually transfer authorized media")
    args = parser.parse_args()
    cases = json.loads(args.manifest.read_text(encoding="utf-8"))
    validate(cases)
    if not args.download:
        print("Manifest validated. Use --download to run real transfers.")
        return
    base = args.api.rstrip("/")
    parsed = urllib.parse.urlsplit(base)
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname == "127.0.0.1"):
        raise ValueError("Backend must use HTTPS or local loopback")
    if parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("Invalid backend URL")
    opener = urllib.request.build_opener(NoRedirect())
    headers = {"Content-Type": "application/json"}
    if os.environ.get("MOMO_API_KEY"):
        headers["Authorization"] = "Bearer " + os.environ["MOMO_API_KEY"]

    def request(path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        for attempt in range(4):
            try:
                return opener.open(urllib.request.Request(base + path, data=data, headers=headers), timeout=90)
            except urllib.error.HTTPError as error:
                if error.code != 429 or attempt == 3:
                    raise
                # Respect the service rate limit before retrying rejected requests.
                delay = error.headers.get("Retry-After", "60")
                time.sleep(min(120, max(1, int(delay) if delay.isdigit() else 60)))

    def read_json(path, body=None):
        with request(path, body) as response:
            return json.load(response)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    temp = pathlib.Path(tempfile.mkdtemp(prefix="acceptance-", dir=args.output.parent)).resolve()
    results, warm = [], []
    try:
        for index, case in enumerate(cases, 1):
            session = str(uuid.uuid4())
            result = {"case": index, "group": case["group"], "downloads": {}}
            try:
                for name in ("initial", "warm", "cached"):
                    if name == "warm":
                        session = str(uuid.uuid4())
                    start = time.perf_counter()
                    read_json("/api/inspect", {"url": case["url"], "session": session})
                    result[name + "_ms"] = round((time.perf_counter() - start) * 1000)
                if case["group"] != "direct":
                    warm.append(result["warm_ms"])
                for kind, container in (("video", "mp4"), ("audio", "mp3")):
                    job = read_json("/api/downloads", {"url": case["url"], "session": session,
                                    "kind": kind, "container": container, "formatId": "best",
                                    "embedMetadata": False, "embedThumbnail": False})["id"]
                    deadline = time.monotonic() + 600
                    while True:
                        status = read_json("/api/downloads/" + job)
                        if status.get("fileReady"):
                            break
                        if status["status"] in ("failed", "cancelled") or time.monotonic() > deadline:
                            raise RuntimeError("Download failed or timed out")
                        time.sleep(1)
                    token = status.get("downloadToken")
                    suffix = "?token=" + urllib.parse.quote(token, safe="") if token else ""
                    dest = temp / f"{index}-{kind}.{container}"
                    start = time.perf_counter()
                    with request("/api/downloads/" + job + "/file" + suffix) as response, dest.open("wb") as out:
                        first = response.read(65536)
                        first_ms = round((time.perf_counter() - start) * 1000)
                        out.write(first)
                        shutil.copyfileobj(response, out, 1024 * 1024)
                    elapsed = time.perf_counter() - start
                    if not dest.stat().st_size:
                        raise RuntimeError("Empty download")
                    subprocess.run([args.ffmpeg, "-v", "error", "-xerror", "-i", str(dest), "-f", "null", "-"],
                                   check=True, capture_output=True, timeout=600)
                    with dest.open("rb") as stream:
                        checksum = hashlib.file_digest(stream, "sha256").hexdigest()
                    result["downloads"][kind] = {"bytes": dest.stat().st_size, "first_byte_ms": first_ms,
                        "MBps": round(dest.stat().st_size / 1_000_000 / max(elapsed, 0.001), 2), "sha256": checksum}
                    dest.unlink()
            except Exception as error:
                result["error"] = type(error).__name__
            results.append(result)
    finally:
        if temp.parent == args.output.parent.resolve() and temp.name.startswith("acceptance-"):
            shutil.rmtree(temp)
    passed = sum(len(r["downloads"]) == 2 and "error" not in r for r in results)
    report = {"cases": results, "passed": passed, "total": len(cases), "warm_p50_ms": percentile(warm, .5),
              "warm_p95_ms": percentile(warm, .95), "warm_p99_ms": percentile(warm, .99)}
    args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k != "cases"}))
    if (passed != len(cases) or any(r.get("cached_ms", 10**9) > 200 for r in results)
            or (warm and (percentile(warm, .5) > 2000 or percentile(warm, .95) > 5000))):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
