"""Compare HEAD and the working tree using generated loopback media."""
import argparse
from functools import partial
import http.server
import io
import json
import os
from pathlib import Path
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid
import zipfile

ROOT = Path(__file__).resolve().parents[1]

def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--runs", type=int, choices=range(1, 6), default=3)
    parser.add_argument("--baseline-ref", default="HEAD", help="Git revision to compare against")
    args = parser.parse_args()
    cache = ROOT / ".cache"
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache, prefix="compare-web-", ignore_cleanup_errors=True) as tmp:
        work = Path(tmp)
        commit = subprocess.check_output(["git", "rev-parse", "--verify", args.baseline_ref + "^{commit}"], cwd=ROOT, text=True).strip()
        archive = subprocess.check_output(["git", "archive", "--format=zip", commit, "server"], cwd=ROOT)
        with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
            zipped.extractall(work / "baseline")
        media = work / "media"
        media.mkdir()
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25",
                        "-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", "-c:v", "libx264",
                        "-threads", "1", "-c:a", "aac", "-movflags", "+faststart", str(media / "sample.mp4")], check=True)
        class Quiet(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *args):
                pass
        source = http.server.ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory=str(media)))
        threading.Thread(target=source.serve_forever, daemon=True).start()
        processes, bases = {}, {}
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        def call(base, path, data=None, raw=False):
            req = urllib.request.Request(base + path, data=json.dumps(data).encode() if data is not None else None,
                                         headers={"Content-Type": "application/json"})
            with opener.open(req, timeout=65) as res:
                return res.read() if raw else json.load(res)
        try:
            for side, folder in (("baseline", work / "baseline/server"), ("candidate", ROOT / "server")):
                port = free_port()
                bases[side] = "http://127.0.0.1:" + str(port)
                env = dict(os.environ, MOMO_ALLOW_PRIVATE_HOSTS="true", MOMO_API_KEY="",
                           MOMO_WORK_DIR=str(work / (side + "-jobs")), MOMO_RATE_LIMIT_PER_MIN="10000",
                           PYTHONDONTWRITEBYTECODE="1")
                processes[side] = subprocess.Popen([sys.executable, "-m", "uvicorn", "main:app", "--host", "127.0.0.1",
                                                    "--port", str(port), "--no-access-log"], cwd=folder, env=env,
                                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                for _ in range(150):
                    try:
                        call(bases[side], "/health")
                        break
                    except OSError:
                        if processes[side].poll() is not None:
                            raise RuntimeError(side + " failed to start")
                        time.sleep(.1)
                else:
                    raise TimeoutError(side + " startup")
            results = {side: [] for side in bases}
            for index in range(args.runs):
                order = ("baseline", "candidate") if index % 2 == 0 else ("candidate", "baseline")
                url = f"http://127.0.0.1:{source.server_port}/sample.mp4?run={index}"
                session = str(uuid.uuid4())
                for side in order:
                    base = bases[side]
                    sample = {}
                    for mode in ("cold", "cached"):
                        t = time.perf_counter()
                        info = call(base, "/api/inspect", {"url": url, "session": session})
                        if not info.get("json", {}).get("formats"):
                            raise RuntimeError(side + " returned no formats")
                        sample[mode + "_ms"] = round((time.perf_counter() - t) * 1000, 2)
                    t = time.perf_counter()
                    job = call(base, "/api/downloads", {"url": url, "session": session, "kind": "video",
                               "container": "mp4", "formatId": "best", "embedMetadata": False})["id"]
                    sample["queue_ms"] = round((time.perf_counter() - t) * 1000, 2)
                    deadline = time.monotonic() + 90
                    while time.monotonic() < deadline:
                        state = call(base, "/api/downloads/" + job)
                        if state.get("fileReady"):
                            break
                        if state.get("status") in ("failed", "cancelled"):
                            raise RuntimeError(side + " download failed")
                        time.sleep(.05)
                    else:
                        raise TimeoutError(side + " download")
                    content = call(base, "/api/downloads/" + job + "/file", raw=True)
                    if content != (media / "sample.mp4").read_bytes():
                        raise RuntimeError(side + " checksum mismatch")
                    sample["first_byte_ms"] = state.get("timings", {}).get("firstByteMs")
                    results[side].append(sample)
            report = {"scope": "Generated loopback MP4, alternating order, no internet throughput claim",
                      "baseline_commit": commit, "runs": results,
                      "median_ms": {side: {key: statistics.median(x[key] for x in samples if x[key] is not None)
                                           for key in samples[0] if any(x[key] is not None for x in samples)}
                                    for side, samples in results.items()}}
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
            print(json.dumps(report["median_ms"]))
        finally:
            for proc in processes.values():
                proc.terminate()
                proc.wait(timeout=15)
            source.shutdown()
            source.server_close()

if __name__ == "__main__":
    main()
