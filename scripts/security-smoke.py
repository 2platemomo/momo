"""Non-destructive security checks against a temporary, authenticated loopback API."""
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def main():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    key = secrets.token_urlsafe(32)
    env = dict(os.environ, MOMO_API_KEY=key, MOMO_ALLOW_PRIVATE_HOSTS="false",
               MOMO_WORK_DIR=str(ROOT / ".cache/security-smoke/jobs"),
               MOMO_ALLOWED_ORIGINS="http://127.0.0.1:5174", MOMO_RATE_LIMIT_PER_MIN="1000",
               PYTHONDONTWRITEBYTECODE="1")
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    proc = subprocess.Popen([sys.executable, "-m", "uvicorn", "main:app", "--host", "127.0.0.1",
                             "--port", str(port), "--no-access-log", "--no-proxy-headers"], cwd=ROOT / "server",
                            env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=flags)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    base = f"http://127.0.0.1:{port}"
    def request(path, data=None, headers=None, method=None):
        req = urllib.request.Request(base + path, data=data, headers=headers or {}, method=method)
        try:
            response = opener.open(req, timeout=3)
        except urllib.error.HTTPError as err:
            response = err
        with response:
            return response.status, response.headers

    auth = {"Authorization": "Bearer " + key, "Content-Type": "application/json"}
    results = []
    def check(name, actual, expected):
        results.append({"check": name, "pass": actual == expected})
    try:
        for _ in range(100):
            try:
                request("/health")
                break
            except OSError:
                if proc.poll() is not None:
                    raise RuntimeError("Temporary API failed to start.")
                time.sleep(.1)
        else:
            raise RuntimeError("Temporary API did not start.")
        check("minimal readiness probe", request("/ready")[0], 204)
        check("health requires authentication", request("/health")[0], 401)
        status, headers = request("/health", headers=auth)
        check("authenticated health", status, 200)
        check("no-store response", headers.get("Cache-Control"), "no-store")
        check("nosniff response", headers.get("X-Content-Type-Options"), "nosniff")
        for url in ("http://127.0.0.1/", "http://169.254.169.254/", "http://10.0.0.1/", "file:///etc/passwd",
                    "https://user:pass@example.org/", "--exec=ignored"):
            data = json.dumps({"url": url}).encode()
            check("reject unsafe URL " + str(len(results)), request("/api/inspect", data, auth)[0], 400)
        check("oversize JSON", request("/api/inspect", b"x" * 17000, auth)[0], 413)
        check("unknown job", request("/api/downloads/00000000-0000-0000-0000-000000000000", headers=auth)[0], 404)
        check("invalid file token", request("/api/downloads/00000000-0000-0000-0000-000000000000/file?token=invalid")[0], 401)
        _, cors = request("/health", headers={"Origin": "https://untrusted.example"})
        check("untrusted origin denied", cors.get("Access-Control-Allow-Origin"), None)
        _, cors = request("/health", headers={"Origin": "http://127.0.0.1:5174"})
        check("configured origin allowed", cors.get("Access-Control-Allow-Origin"), "http://127.0.0.1:5174")
    finally:
        proc.terminate()
        proc.wait(timeout=10)
    target = ROOT / "docs/verification/website-v2/security-smoke.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(f"Security smoke: {sum(r['pass'] for r in results)}/{len(results)} passed")
    if not all(r["pass"] for r in results):
        print([r["check"] for r in results if not r["pass"]])
        raise SystemExit(1)

if __name__ == "__main__":
    main()
