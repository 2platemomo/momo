"""Serve dist on loopback with the global Cloudflare headers for local verification."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
headers = {}
for line in (ROOT / "public/_headers").read_text(encoding="utf-8").splitlines()[1:]:
    if not line.strip() or not line[0].isspace():
        break
    name, value = line.strip().split(":", 1)
    headers[name] = value.strip()

class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if urlsplit(self.path).path.rstrip("/") == "/guardian":
            self.path = "/index.html"
        super().do_GET()

    def end_headers(self):
        for name, value in headers.items():
            self.send_header(name, value)
        super().end_headers()

    def log_message(self, *args):
        pass

if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 5177
    directory = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else ROOT / "dist"
    ThreadingHTTPServer(("127.0.0.1", port), partial(Handler, directory=str(directory))).serve_forever()
