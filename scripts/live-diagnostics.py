"""Measure public metadata requests without logging URLs or signed media links."""
import argparse
import json
import time
import urllib.error
import urllib.request
import uuid


def request(url, body=None):
    headers = {"User-Agent": "MOMO-release-diagnostics/1.4"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body else None, headers=headers)
    start = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=75) as response:
            raw = response.read(12_000_001)
            status = response.status
            timing = response.headers.get("Server-Timing", "")
    except urllib.error.HTTPError as error:
        return {"status": error.code, "elapsed_ms": round((time.perf_counter() - start) * 1000)}
    except (OSError, TimeoutError) as error:
        return {"error": type(error).__name__, "elapsed_ms": round((time.perf_counter() - start) * 1000)}
    result = {"status": status, "elapsed_ms": round((time.perf_counter() - start) * 1000)}
    if timing:
        result["server_timing"] = timing
    try:
        data = json.loads(raw)
        if isinstance(data, dict):
            data = data.get("json", data)
        if isinstance(data, dict):
            for key in ("version", "commit", "ytDlpVersion", "status"):
                if key in data:
                    result[key] = data[key]
            if isinstance(data.get("formats"), list):
                result["format_count"] = len(data["formats"])
    except (ValueError, UnicodeError):
        pass
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--api", required=True)
    parser.add_argument("--site", required=True)
    parser.add_argument("--url", action="append", default=[])
    args = parser.parse_args()
    print(json.dumps({"site": request(args.site), "health": request(args.api.rstrip("/") + "/health")}), flush=True)
    session = str(uuid.uuid4())
    for index, url in enumerate(args.url, 1):
        for attempt in ("cold", "repeat"):
            result = request(args.api.rstrip("/") + "/api/inspect", {"url": url, "session": session})
            print(json.dumps({"case": index, "attempt": attempt, **result}), flush=True)
