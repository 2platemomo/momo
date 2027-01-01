"""Measure public endpoints from this machine without provisioning infrastructure."""
import argparse
import json
import shutil
import subprocess
from pathlib import Path

TARGETS = {
    "pages": ("https://momo-video.pages.dev/", False),
    "render_health": ("https://momo-api-kzcu.onrender.com/health", False),
    "nasa_source": ("https://assets.science.nasa.gov/content/dam/science/cds/svs/a020000/a020000/a020068/magfields-webmhd.webm", True),
    "cloudflare_synthetic_1MB": ("https://speed.cloudflare.com/__down?bytes=1000000", False),
}

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--samples", type=int, default=2, choices=range(1, 5))
    args = parser.parse_args()
    curl = shutil.which("curl.exe") or shutil.which("curl")
    if not curl:
        raise SystemExit("curl is required")
    fmt = '{"http":%{http_code},"dns_s":%{time_namelookup},"connect_s":%{time_connect},"tls_s":%{time_appconnect},"first_byte_s":%{time_starttransfer},"total_s":%{time_total},"bytes":%{size_download},"bytes_per_s":%{speed_download}}'
    results = {}
    for name, (url, head) in TARGETS.items():
        samples = []
        for _ in range(args.samples):
            cmd = [curl, "--silent", "--show-error", "--location", "--max-time", "55",
                   "--output", "NUL" if __import__("os").name == "nt" else "/dev/null", "--write-out", fmt]
            if head:
                cmd.append("--head")
            proc = subprocess.run(cmd + [url], capture_output=True, text=True, timeout=60)
            try:
                entry = json.loads(proc.stdout)
                tcp = entry["connect_s"] - entry["dns_s"]
                entry["tcp_phase_s"] = round(tcp, 6) if tcp >= 0 else None
                tls = entry["tls_s"] - entry["connect_s"]
                entry["tls_phase_s"] = round(tls, 6) if tls >= 0 else None
                entry["curl_exit"] = proc.returncode
            except (ValueError, KeyError):
                entry = {"curl_exit": proc.returncode, "measurement": "unavailable"}
            samples.append(entry)
        results[name] = samples
    report = {"vantage": "local machine, sequential new connections; no regional instances provisioned",
              "note": "Synthetic throughput is not source or MOMO throughput. Phase differences can be unavailable with proxies or redirects.", "results": results}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report))

if __name__ == "__main__":
    main()
