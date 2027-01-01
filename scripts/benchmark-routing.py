"""Compare local direct, streaming proxy and full backend routes on generated media.

The proxy represents an edge hop on loopback. It does not measure Cloudflare.
"""
import argparse
import functools
import http.server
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

ROOT = Path(__file__).resolve().parents[1]


def start_server(handler):
    server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class QuietFile(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def copyfile(self, source, outputfile):
        try:
            super().copyfile(source, outputfile)
        except (BrokenPipeError, ConnectionResetError):
            pass


def transfer(url, destination):
    start = time.perf_counter()
    with urllib.request.urlopen(url, timeout=90) as response, destination.open('wb') as out:
        out.write(response.read(1))
        first_ms = (time.perf_counter() - start) * 1000
        while chunk := response.read(65536):
            out.write(chunk)
    elapsed = time.perf_counter() - start
    return {'first_byte_ms': round(first_ms, 2), 'transfer_ms': round(elapsed * 1000, 2),
            'bytes': destination.stat().st_size,
            'MBps': round(destination.stat().st_size / 1e6 / max(elapsed, .001), 2)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--runs', type=int, default=5)
    parser.add_argument('--output', type=Path, default=ROOT / '.cache' / 'routing-benchmark.json')
    args = parser.parse_args()
    if not 1 <= args.runs <= 20:
        parser.error('Use 1–20 runs.')
    cache = ROOT / '.cache'
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache, prefix='routing-', ignore_cleanup_errors=True) as temp:
        work = Path(temp)
        source = work / 'clip.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
            '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '8', '-c:v', 'libx264', '-threads', '1',
            '-crf', '18', '-c:a', 'aac', '-movflags', '+faststart', str(source)], check=True, timeout=120)
        origin = start_server(functools.partial(QuietFile, directory=str(work)))
        origin_url = f'http://127.0.0.1:{origin.server_port}/clip.mp4'

        class StreamingProxy(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                with urllib.request.urlopen(origin_url, timeout=30) as response:
                    self.send_response(200)
                    self.send_header('Content-Type', 'video/mp4')
                    self.send_header('Content-Length', response.headers['Content-Length'])
                    self.end_headers()
                    while chunk := response.read(65536):
                        self.wfile.write(chunk)

            def log_message(self, *args):
                pass

        proxy = start_server(StreamingProxy)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        env = dict(os.environ, MOMO_ALLOW_PRIVATE_HOSTS='true', MOMO_API_KEY='',
                   MOMO_WORK_DIR=str(work / 'jobs'), MOMO_RATE_LIMIT_PER_MIN='1000')
        api = subprocess.Popen([sys.executable, '-m', 'uvicorn', 'main:app', '--host', '127.0.0.1',
            '--port', str(port), '--no-access-log'], cwd=ROOT / 'server', env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        base = f'http://127.0.0.1:{port}'
        def call(path, body=None):
            req = urllib.request.Request(base + path, data=json.dumps(body).encode() if body else None,
                                         headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=90) as response:
                return json.load(response)

        rows = []
        try:
            for _ in range(100):
                try:
                    call('/health')
                    break
                except OSError:
                    if api.poll() is not None:
                        raise RuntimeError('API failed to start')
                    time.sleep(.1)
            else:
                raise RuntimeError('API startup timed out')
            for index in range(args.runs):
                for route, url in (('direct_http', origin_url),
                                   ('local_streaming_proxy', f'http://127.0.0.1:{proxy.server_port}/clip')):
                    out = work / f'{route}-{index}.mp4'
                    row = transfer(url, out)
                    if out.read_bytes() != source.read_bytes():
                        raise ValueError('Direct or proxy file differs from source')
                    rows.append(dict(route=route, **row))
                started = time.perf_counter()
                job = call('/api/downloads', {'url': origin_url, 'session': str(uuid.uuid4()), 'kind': 'video',
                    'container': 'mp4', 'formatId': 'best', 'embedThumbnail': False, 'embedMetadata': False})['id']
                deadline = time.monotonic() + 120
                while time.monotonic() < deadline:
                    state = call('/api/downloads/' + job)
                    if state.get('fileReady'):
                        break
                    if state['status'] in ('failed', 'cancelled'):
                        raise RuntimeError('Backend job failed')
                    time.sleep(.02)
                else:
                    raise TimeoutError('Backend job timed out')
                out = work / f'backend-{index}.mp4'
                row = transfer(base + '/api/downloads/' + job + '/file', out)
                end_to_end_ms = round((time.perf_counter() - started) * 1000, 2)
                subprocess.run(['ffmpeg', '-v', 'error', '-xerror', '-i', str(out), '-f', 'null', '-'],
                               check=True, stdout=subprocess.DEVNULL, timeout=60)
                rows.append(dict(route='backend', end_to_end_ms=end_to_end_ms, **row))
        finally:
            api.terminate()
            api.wait(timeout=10)
            proxy.shutdown()
            proxy.server_close()
            origin.shutdown()
            origin.server_close()
        summary = {}
        for route in ('direct_http', 'local_streaming_proxy', 'backend'):
            group = [r for r in rows if r['route'] == route]
            summary[route] = {key: round(statistics.median(r[key] for r in group), 2)
                              for key in group[0] if key not in ('route', 'bytes')}
        report = {'scope': 'loopback HTTP; proxy is not a deployed edge; browser tested separately',
                  'runs': args.runs, 'bytes': source.stat().st_size, 'median': summary, 'samples': rows}
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2), encoding='utf-8')
        print(json.dumps({k: v for k, v in report.items() if k != 'samples'}))


if __name__ == '__main__':
    main()
