"""Complete a real download of NASA's explicitly silent visualization through the local API."""
import argparse
import json
import os
import urllib.parse
from pathlib import Path
import subprocess
import time
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]
SOURCE = "https://assets.science.nasa.gov/content/dam/science/cds/svs/a020000/a020000/a020068/magfields-webmhd.webm"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--api", default="http://127.0.0.1:8765")
    args = parser.parse_args()
    base = args.api.rstrip("/")
    key = os.environ.get("MOMO_SMOKE_API_KEY", "").strip()
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = "Bearer " + key
    def call(path, body=None):
        request = urllib.request.Request(base + path, data=json.dumps(body).encode() if body else None,
                                         headers=headers)
        with urllib.request.urlopen(request, timeout=65) as response:
            return json.load(response)
    started = time.perf_counter()
    session = str(uuid.uuid4())
    info = call("/api/inspect", {"url": SOURCE, "session": session})["json"]
    inspected_ms = round((time.perf_counter() - started) * 1000)
    if not info.get("formats"):
        raise RuntimeError("NASA source returned no formats")
    queue_start = time.perf_counter()
    job = call("/api/downloads", {"url": SOURCE, "session": session, "kind": "video",
               "container": "mp4", "formatId": "best", "embedMetadata": False, "embedThumbnail": False})["id"]
    queue_ms = round((time.perf_counter() - queue_start) * 1000)
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        state = call("/api/downloads/" + job)
        if state["fileReady"]:
            break
        if state["status"] in ("failed", "cancelled"):
            raise RuntimeError(state.get("error") or state["status"])
        time.sleep(.5)
    else:
        raise TimeoutError("NASA download timed out")
    target = ROOT / ".cache" / "browser-qa" / "nasa-silent.mp4"
    target.parent.mkdir(parents=True, exist_ok=True)
    delivery_start = time.perf_counter()
    file_url = base + "/api/downloads/" + job + "/file"
    if state.get("downloadToken"):
        file_url += "?" + urllib.parse.urlencode({"token": state["downloadToken"]})
    request = urllib.request.Request(file_url, headers=headers)
    with urllib.request.urlopen(request, timeout=60) as response, target.open("wb") as out:
        while chunk := response.read(65536):
            out.write(chunk)
    delivery_ms = (time.perf_counter() - delivery_start) * 1000
    probe = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "format=format_name:stream=codec_name,codec_type",
        "-of", "json", str(target)
    ], timeout=30))
    formats = set(probe.get("format", {}).get("format_name", "").split(","))
    video_codecs = [stream.get("codec_name") for stream in probe.get("streams", [])
                    if stream.get("codec_type") == "video"]
    if "mp4" not in formats or not video_codecs:
        raise RuntimeError("Output is not an MP4 video: " + ",".join(sorted(formats)))
    subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-protocol_whitelist", "file", "-max_streams", "64", "-i", str(target), "-f", "null", "-"], check=True, timeout=120)
    timings = state.get("timings", {})
    transfer_ms = timings.get("sourceTransferMs")
    measured = timings.get("measuredBytes")
    print(json.dumps({"result": "passed", "bytes": target.stat().st_size,
                      "inspect_ms": inspected_ms, "queue_ms": queue_ms, "server_timings": timings,
                      "observed_source_MBps": round(measured / (transfer_ms * 1000), 3) if measured and transfer_ms else None,
                      "local_delivery_ms": round(delivery_ms, 2),
                      "local_delivery_MBps": round(target.stat().st_size / (delivery_ms * 1000), 3),
                      "elapsed_ms": round((time.perf_counter() - started) * 1000),
                      "container": "mp4", "video_codecs": video_codecs, "full_decode": True}))


if __name__ == "__main__":
    main()
