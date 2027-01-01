"""Exercise real interrupted and expired local transfers using generated media only."""
import http.server
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]


def main():
    cache = ROOT / '.cache'
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache, prefix='recovery-', ignore_cleanup_errors=True) as temp:
        work = Path(temp)
        source = work / 'source.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
            '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '12', '-c:v', 'libx264', '-threads', '2',
            '-preset', 'ultrafast', '-crf', '8', '-c:a', 'aac', '-movflags', '+faststart', str(source)],
            check=True, timeout=120)
        size = source.stat().st_size
        state = {'expired': False, 'interrupted': 0, 'old_requests': 0, 'fresh_requests': 0, 'resume_requests': 0}
        lock = threading.Lock()

        class Fixture(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_HEAD(self):
                self.serve(head=True)

            def do_GET(self):
                self.serve(head=False)

            def serve(self, head):
                parsed = urllib.parse.urlsplit(self.path)
                if parsed.path == '/expired.html':
                    token = 'fresh' if state['expired'] else 'old'
                    body = f'<html><video src="/asset.mp4?token={token}"></video></html>'.encode()
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/html')
                    self.send_header('Content-Length', len(body))
                    self.end_headers()
                    if not head:
                        self.wfile.write(body)
                    return
                if parsed.path not in ('/asset.mp4', '/interrupted.mp4'):
                    self.send_error(404)
                    return
                token = urllib.parse.parse_qs(parsed.query).get('token', [''])[0]
                if token == 'old' and state['expired']:
                    with lock:
                        state['old_requests'] += 1
                    self.send_error(403)
                    return
                if token == 'fresh':
                    with lock:
                        state['fresh_requests'] += 1
                range_header = self.headers.get('Range', '')
                match = re.fullmatch(r'bytes=(\d+)-(\d*)', range_header)
                start = int(match[1]) if match else 0
                end = min(int(match[2]) if match and match[2] else size - 1, size - 1)
                if start >= size or end < start:
                    self.send_error(416)
                    return
                with lock:
                    if start > 0:
                        state['resume_requests'] += 1
                    interrupt = (parsed.path == '/interrupted.mp4' and not head and
                                 end - start > 1_048_575 and state['interrupted'] == 0)
                    if interrupt:
                        state['interrupted'] += 1
                self.send_response(206 if match else 200)
                self.send_header('Content-Type', 'video/mp4')
                self.send_header('Accept-Ranges', 'bytes')
                self.send_header('Content-Length', str(end - start + 1))
                if match:
                    self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
                self.end_headers()
                if head:
                    return
                try:
                    with source.open('rb') as stream:
                        stream.seek(start)
                        remaining = min(end - start + 1, 65536 if interrupt else size)
                        while remaining:
                            chunk = stream.read(min(65536, remaining))
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                            remaining -= len(chunk)
                    if interrupt:
                        self.wfile.flush()
                        self.connection.shutdown(socket.SHUT_RDWR)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass

        origin = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Fixture)
        threading.Thread(target=origin.serve_forever, daemon=True).start()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        env = dict(os.environ, MOMO_ALLOW_PRIVATE_HOSTS='true', MOMO_API_KEY='',
                   MOMO_WORK_DIR=str(work / 'jobs'), MOMO_RATE_LIMIT_PER_MIN='1000')
        api = subprocess.Popen([sys.executable, '-m', 'uvicorn', 'main:app', '--host', '127.0.0.1',
            '--port', str(port), '--no-access-log'], cwd=ROOT / 'server', env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        base = f'http://127.0.0.1:{port}'
        media = f'http://127.0.0.1:{origin.server_port}'

        def call(path, body=None):
            request = urllib.request.Request(base + path, data=json.dumps(body).encode() if body else None,
                                             headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(request, timeout=90) as response:
                return json.load(response)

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
                raise TimeoutError('API startup timed out')
            results = []
            for name, path in (('interrupted', '/interrupted.mp4'), ('expired', '/expired.html')):
                url, session = media + path, str(uuid.uuid4())
                call('/api/inspect', {'url': url, 'session': session})
                if name == 'expired':
                    state['expired'] = True
                started = time.perf_counter()
                job = call('/api/downloads', {'url': url, 'session': session, 'kind': 'video', 'container': 'mp4',
                    'formatId': 'best', 'embedMetadata': False, 'embedThumbnail': False})['id']
                deadline = time.monotonic() + 180
                while time.monotonic() < deadline:
                    status = call('/api/downloads/' + job)
                    if status.get('fileReady'):
                        break
                    if status['status'] in ('failed', 'cancelled'):
                        raise RuntimeError(f'{name}: {status.get("error")}')
                    time.sleep(.05)
                else:
                    raise TimeoutError(name)
                output = work / f'{name}.mp4'
                with urllib.request.urlopen(base + '/api/downloads/' + job + '/file', timeout=90) as response, output.open('wb') as out:
                    while chunk := response.read(65536):
                        out.write(chunk)
                subprocess.run(['ffmpeg', '-v', 'error', '-xerror', '-i', str(output), '-f', 'null', '-'],
                               check=True, stdout=subprocess.DEVNULL, timeout=120)
                results.append({'case': name, 'bytes': output.stat().st_size,
                                'elapsed_ms': round((time.perf_counter() - started) * 1000)})
            if not state['interrupted'] or not state['old_requests'] or not state['fresh_requests']:
                raise RuntimeError('Fault injection or refresh was not exercised')
            report = {'result': 'passed', 'source_bytes': size, 'events': state, 'cases': results}
            (cache / 'recovery-smoke.json').write_text(json.dumps(report, indent=2), encoding='utf-8')
            print(json.dumps(report))
        finally:
            api.terminate()
            api.wait(timeout=10)
            origin.shutdown()
            origin.server_close()


if __name__ == '__main__':
    main()
