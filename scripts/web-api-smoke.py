"""Exercise the web API against generated local media in an isolated test server."""
import hashlib
import http.server
import functools
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import uuid

ROOT = pathlib.Path(__file__).resolve().parents[1]
CACHE = ROOT / '.cache'


def main():
    CACHE.mkdir(exist_ok=True)
    ffmpeg = shutil.which('ffmpeg')
    ffprobe = shutil.which('ffprobe')
    if not ffmpeg or not ffprobe:
        raise RuntimeError('ffmpeg and ffprobe are required')
    with tempfile.TemporaryDirectory(prefix='web-smoke-', dir=CACHE, ignore_cleanup_errors=True) as directory:
        work = pathlib.Path(directory)
        video = work / 'sample.mp4'
        subprocess.run([ffmpeg, '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
                        '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:v', 'mpeg4',
                        '-c:a', 'aac', '-movflags', '+faststart', str(video)], check=True)
        # Only this isolated loopback test enables private destinations.
        for name in ('main.py', 'inspect_worker.py', 'network_guard.py', 'media_pipeline.py', 'guarded_downloader.py',
                     'public_cache.py', 'diagnostics.py', 'adguard_dns.py',
                     'transfer_metrics.py', 'healthcheck.py', 'request_limits.py', 'guardian.py', 'momo_native.py'):
            shutil.copy(ROOT / 'server' / name, work / name)

        class QuietHandler(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *args):
                pass

        media = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(QuietHandler, directory=str(work)))
        threading.Thread(target=media.serve_forever, daemon=True).start()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        env = dict(os.environ, MOMO_ALLOW_PRIVATE_HOSTS='true', MOMO_WORK_DIR=str(work / 'jobs'),
                   MOMO_API_KEY='', PYTHONDONTWRITEBYTECODE='1')
        api = subprocess.Popen([sys.executable, '-m', 'uvicorn', 'main:app', '--host', '127.0.0.1',
                                '--port', str(port), '--no-access-log'], cwd=work, env=env,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        base = f'http://127.0.0.1:{port}'
        url = f'http://127.0.0.1:{media.server_port}/sample.mp4'

        def request(path, body=None):
            req = urllib.request.Request(base + path, data=json.dumps(body).encode() if body else None,
                                         headers={'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=60) as response:
                return response.read()

        try:
            for _ in range(100):
                try:
                    request('/health')
                    break
                except OSError:
                    if api.poll() is not None:
                        raise RuntimeError('API failed to start')
                    time.sleep(.1)
            else:
                raise RuntimeError('API startup timed out')
            session = str(uuid.uuid4())
            timings = {}
            for phase in ('cold', 'warm'):
                start = time.perf_counter()
                info = json.loads(request('/api/inspect', {'url': url, 'session': session}))['json']
                if not info.get('formats'):
                    raise RuntimeError('No media formats returned')
                timings[phase + '_ms'] = round((time.perf_counter() - start) * 1000)
            for kind, container in (('video', 'mp4'), ('audio', 'mp3')):
                job = json.loads(request('/api/downloads', {'url': url, 'session': session,
                    'kind': kind, 'container': container, 'formatId': 'best',
                    'embedMetadata': False, 'embedThumbnail': False}))['id']
                deadline = time.monotonic() + 90
                while time.monotonic() < deadline:
                    status = json.loads(request('/api/downloads/' + job))
                    if status['fileReady']:
                        break
                    if status['status'] in ('failed', 'cancelled'):
                        raise RuntimeError(kind + ' job failed: ' + str(status.get('error')))
                    time.sleep(.2)
                else:
                    raise RuntimeError(kind + ' job timed out')
                start = time.perf_counter()
                content = request('/api/downloads/' + job + '/file')
                transfer_ms = round((time.perf_counter() - start) * 1000)
                if kind == 'video' and hashlib.sha256(content).digest() != hashlib.sha256(video.read_bytes()).digest():
                    raise RuntimeError('Video checksum differs from the source')
                saved = work / ('saved.' + container)
                saved.write_bytes(content)
                subprocess.run([ffmpeg, '-v', 'error', '-xerror', '-i', str(saved), '-f', 'null', '-'],
                               check=True, capture_output=True)
                probe = json.loads(subprocess.check_output([ffprobe, '-v', 'error', '-show_streams',
                                  '-of', 'json', str(saved)]))
                if kind == 'audio' and not any(s.get('codec_name') == 'mp3' for s in probe['streams']):
                    raise RuntimeError('Audio output is not MP3')
                if kind == 'video' and not any(s.get('codec_type') == 'video' for s in probe['streams']):
                    raise RuntimeError('Video stream missing')
                timings[kind] = {'bytes': len(content), 'sha256': hashlib.sha256(content).hexdigest(),
                                 'transfer_ms': transfer_ms}
            print(json.dumps({'result': 'passed', **timings}))
        finally:
            api.terminate()
            api.wait(timeout=10)
            # Windows releases the worker's working directory after its stdin closes.
            time.sleep(.5)
            media.shutdown()
            media.server_close()


if __name__ == '__main__':
    main()
