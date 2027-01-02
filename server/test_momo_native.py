"""Local, generated media tests for the MOMO native metadata fallback."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
from collections import Counter
import time
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import build_opener, ProxyHandler

import momo_native as native
from network_guard import public_records


class FixtureServer(BaseHTTPRequestHandler):
    def do_GET(self):
        with self.server.count_lock:
            self.server.counts[self.path] += 1
        if self.path == "/missing":
            self.send_error(404)
            return
        if self.path == "/nested":
            doc = {"@context": "https://schema.org", "@type": "VideoObject", "name": "Generated fixture",
                   "encoding": {"@type": "MediaObject", "contentUrl": "/opaque",
                                "encodingFormat": "video/mp4"}}
            data = ('<html><script type="application/ld+json">' + json.dumps(doc) + '</script></html>').encode()
            mime = "text/html; charset=utf-8"
        elif self.path == "/og":
            data = (b'<html><meta property="og:video" content="/opaque">'
                    b'<meta property="og:video:type" content="video/mp4"></html>')
            mime = "text/html"
        elif self.path == "/og-url-no-type":
            data = b'<html><meta property="og:video:url" content="/opaque"></html>'
            mime = "text/html"
        elif self.path == "/bad":
            data = (b'<html><meta property="og:video" content="/not-media">'
                    b'<meta property="og:video:type" content="video/mp4"></html>')
            mime = "text/html"
        elif self.path == "/html5":
            data = b'<html><video controls src="/video.mp4"></video></html>'
            mime = "text/html"
        elif self.path in ("/opaque", "/video.mp4"):
            data = self.server.video
            mime = "video/mp4"
        else:
            data, mime = b"<html>Access denied</html>", "text/html"
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def log_message(self, *args):
        pass


class NativeMetadataTests(unittest.TestCase):
    def test_opaque_hentaicity_style_open_graph_url_requires_media_signature(self):
        page = "https://www.hentaicity.com/video/fixture-abc123"
        media_url = "https://www.hentaicity.com/media/opaque"
        prefix = b"\x00\x00\x00\x18ftypisom" + (b"\x00" * 32)

        class Response:
            status = 206
            headers = {"Content-Range": "bytes 0-43/12345", "Content-Type": "application/octet-stream"}
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def geturl(self): return media_url
            def read(self, size): return prefix[:size]

        class Opener:
            def open(self, request, timeout):
                if request.full_url != media_url or request.get_header("Range") != "bytes=0-4095":
                    raise AssertionError("Native fallback must use a bounded range probe.")
                return Response()

        document = (b'<meta property="og:video:url" content="/media/opaque">', page)
        info = native.extract_native(page, opener=Opener(), document=document)
        self.assertEqual(info["extractor_key"], "MomoNative")
        self.assertEqual(info["formats"][0]["ext"], "mp4")
        self.assertEqual(info["formats"][0]["filesize"], 12345)

    def test_opaque_open_graph_url_does_not_accept_an_html_response(self):
        page = "https://www.hentaicity.com/video/fixture-abc123"
        media_url = "https://www.hentaicity.com/media/opaque"

        class Response:
            status = 206
            headers = {"Content-Range": "bytes 0-20/2000", "Content-Type": "text/html"}
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def geturl(self): return media_url
            def read(self, size): return b"<html>access denied</html>"[:size]

        class Opener:
            def open(self, request, timeout): return Response()

        document = (b'<meta property="og:video:url" content="/media/opaque">', page)
        self.assertIsNone(native.extract_native(page, opener=Opener(), document=document))


class NativeFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            raise unittest.SkipTest("ffmpeg and ffprobe are required for generated-video tests")
        root = Path(__file__).resolve().parents[1]
        cache = root / ".cache" / "native-test"
        cache.mkdir(parents=True, exist_ok=True)
        cls.temp = tempfile.TemporaryDirectory(dir=cache)
        cls.dir = Path(cls.temp.name)
        cls.video = cls.dir / "source.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=10",
                        "-t", "0.6", "-c:v", "mpeg4", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
                        str(cls.video)], check=True, capture_output=True, timeout=30)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), FixtureServer)
        cls.server.video = cls.video.read_bytes()
        cls.server.count_lock = threading.Lock()
        cls.server.counts = Counter()
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base = "http://127.0.0.1:" + str(cls.server.server_port)
        # The test-only opener permits loopback; the production default uses guarded handlers.
        cls.opener = build_opener(ProxyHandler({}), native.SafeRedirect())
        original_valid = native.valid_url
        def fixture_valid(url):
            from urllib.parse import urlsplit
            parsed = urlsplit(url)
            if parsed.scheme == "http" and parsed.hostname == "127.0.0.1" and parsed.port == cls.server.server_port:
                return not parsed.username and not parsed.password
            return original_valid(url)
        cls.valid_patch = patch.object(native, "valid_url", side_effect=fixture_valid)
        cls.valid_patch.start()

    @classmethod
    def tearDownClass(cls):
        cls.valid_patch.stop()
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)
        cls.temp.cleanup()

    def test_nested_and_og_metadata_require_real_media(self):
        for path in ("/nested", "/og", "/og-url-no-type"):
            with self.subTest(path=path):
                info = native.extract_native(self.base + path, opener=self.opener)
                self.assertEqual(info["extractor_key"], "MomoNative")
                self.assertEqual(info["formats"][0]["ext"], "mp4")
                self.assertEqual(info["formats"][0]["filesize"], self.video.stat().st_size)
        self.assertIsNone(native.extract_native(self.base + "/bad", opener=self.opener))

    def test_rejects_unsafe_urls_and_untyped_metadata(self):
        for url in ("file:///etc/passwd", "http://user:pass@example.org/a", "https://example.org:9999/a"):
            self.assertFalse(native.valid_url(url))
        self.assertEqual(native.candidates('<meta property="og:video" content="/file">', self.base), [])
        with self.assertRaises(OSError):
            public_records([(2, 1, 6, "", ("127.0.0.1", 80))])

    def worker_inspect(self, paths):
        # Test-only subprocess permits exactly this loopback fixture. Production
        # workers retain their default public-address checks and guarded opener.
        harness = r'''
import runpy, sys, urllib.request
from urllib.parse import urlsplit
from pathlib import Path
server = Path(sys.argv[1]).resolve()
port = int(sys.argv[2])
sys.path.insert(0, str(server))
import momo_native as n
original_valid = n.valid_url
def fixture_valid(url):
    p = urlsplit(url)
    if p.scheme == "http" and p.hostname == "127.0.0.1" and p.port == port:
        return not p.username and not p.password
    return original_valid(url)
n.valid_url = fixture_valid
n.build_opener = lambda *args: urllib.request.build_opener(urllib.request.ProxyHandler({}), n.SafeRedirect())
runpy.run_path(str(server / "inspect_worker.py"), run_name="__main__")
'''
        env = dict(os.environ, MOMO_ALLOW_PRIVATE_HOSTS="true", PYTHONUTF8="1")
        server = Path(__file__).resolve().parent
        request = "".join(json.dumps([self.base + path, False]) + "\n" for path in paths)
        result = subprocess.run([sys.executable, "-P", "-c", harness, str(server), str(self.server.server_port)],
                                input=request, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr[-1200:])
        return [json.loads(line) for line in result.stdout.splitlines() if line.strip()]

    def test_worker_routes_only_unsupported_public_metadata(self):
        result = self.worker_inspect(["/nested", "/bad"])
        self.assertEqual(result[0]["data"]["extractor_key"], "MomoNative")
        self.assertIn("error", result[1])

    def test_fallback_reuses_the_requested_html(self):
        with self.server.count_lock:
            before = self.server.counts["/nested"]
        result = self.worker_inspect(["/nested"])[0]
        self.assertEqual(result["data"]["extractor_key"], "MomoNative")
        with self.server.count_lock:
            self.assertEqual(self.server.counts["/nested"] - before, 1)

    def test_working_ytdlp_route_remains_primary(self):
        result = self.worker_inspect(["/html5"])[0]
        self.assertIn("data", result, result)
        self.assertNotEqual(result["data"]["extractor_key"], "MomoNative")
        self.assertTrue(result["data"].get("formats"))

    def test_failed_cached_transfer_never_reopens_the_page(self):
        metadata = self.dir / "expired.json"
        metadata.write_text(json.dumps({"id": "expired", "title": "Expired",
            "webpage_url": self.base + "/nested", "extractor": "generic", "extractor_key": "Generic",
            "formats": [{"url": self.base + "/missing", "format_id": "mp4", "ext": "mp4"}]}),
            encoding="utf-8")
        with self.server.count_lock:
            before = self.server.counts["/nested"]
        env = dict(os.environ, MOMO_ALLOW_PRIVATE_HOSTS="true", PYTHONUTF8="1")
        script = Path(__file__).with_name("guarded_downloader.py")
        result = subprocess.run([sys.executable, "-P", str(script), "--ignore-config", "--no-warnings",
            "--retries", "0", "--load-info-json", str(metadata), "-o", str(self.dir / "expired.mp4")],
            env=env, capture_output=True, text=True, timeout=20)
        self.assertNotEqual(result.returncode, 0)
        with self.server.count_lock:
            self.assertEqual(self.server.counts["/nested"], before)


        result = self.worker_inspect(["/nested"])[0]
        self.assertIn("data", result, result)
        info = result["data"]
        self.assertEqual(info["extractor_key"], "MomoNative")
        metadata = self.dir / "info.json"
        metadata.write_text(json.dumps(info), encoding="utf-8")
        out = self.dir / "result.mp4"
        env = dict(os.environ, MOMO_ALLOW_PRIVATE_HOSTS="true", PYTHONUTF8="1")
        script = Path(__file__).with_name("guarded_downloader.py")
        with self.server.count_lock:
            page_reads = self.server.counts["/nested"]
        result = subprocess.run([sys.executable, "-P", str(script), "--ignore-config", "--no-playlist",
                                 "--no-warnings", "--load-info-json", str(metadata), "-f",
                                 "bestvideo*+bestaudio/best", "--remux-video", "mp4", "-o", str(out)],
                                env=env, capture_output=True, text=True, timeout=45)
        self.assertEqual(result.returncode, 0, result.stderr[-1200:])
        with self.server.count_lock:
            self.assertEqual(self.server.counts["/nested"], page_reads)
        self.assertTrue(out.is_file())
        self.assertGreater(out.stat().st_size, 1024)
        probe = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(out)],
                               capture_output=True, text=True, check=True, timeout=15)
        stream = json.loads(probe.stdout)["streams"][0]
        self.assertEqual((stream["codec_type"], stream["width"], stream["height"]), ("video", 96, 64))
        subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-protocol_whitelist", "file",
                        "-i", str(out), "-f", "null", "-"], check=True, capture_output=True, timeout=15)


def benchmark():
    import statistics
    import yt_dlp
    class Quiet:
        def debug(self, msg): pass
        def warning(self, msg): pass
        def error(self, msg): pass
    NativeFixtureTests.setUpClass()
    try:
        times = {"yt_dlp": [], "native": []}
        outcomes = {"yt_dlp": 0, "native": 0}
        for _ in range(5):
            t = time.perf_counter()
            try:
                with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "logger": Quiet(),
                                       "skip_download": True, "retries": 0, "socket_timeout": 3}) as y:
                    y.extract_info(NativeFixtureTests.base + "/nested", download=False)
                outcomes["yt_dlp"] += 1
            except Exception:
                pass
            times["yt_dlp"].append(round((time.perf_counter() - t) * 1000, 2))
            t = time.perf_counter()
            info = native.extract_native(NativeFixtureTests.base + "/nested", opener=NativeFixtureTests.opener)
            outcomes["native"] += bool(info)
            times["native"].append(round((time.perf_counter() - t) * 1000, 2))
        report = {"scope": "loopback generated nested VideoObject; warm Python process, no internet",
                  "samples": 5, "successes": outcomes, "milliseconds": times,
                  "p50_ms": {k: statistics.median(v) for k, v in times.items()}}
        root = Path(__file__).resolve().parents[1]
        path = root / "docs/verification/v2-p0/native-fixture.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report))
    finally:
        NativeFixtureTests.tearDownClass()


if __name__ == "__main__":
    if "--benchmark" in sys.argv:
        benchmark()
    else:
        unittest.main()
