"""Run controlled, loopback-only media delivery and decode tests."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import functools
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]


def run(args, cwd=None):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, timeout=120)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--cases-per-group', type=int, default=100)
    parser.add_argument('--workers', type=int, default=4)
    parser.add_argument('--output', type=Path, default=ROOT / '.cache' / 'media-regression.json')
    parser.add_argument('--server-root', type=Path, default=ROOT / 'server')
    parser.add_argument('--diagnose', action='store_true', help='Show local fixture subprocess diagnostics')
    args = parser.parse_args()
    if not 1 <= args.cases_per_group <= 1000 or not 1 <= args.workers <= 6:
        parser.error('Use 1–1000 cases and 1–6 workers.')
    cache = ROOT / '.cache'
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='media-regression-', dir=cache, ignore_cleanup_errors=True) as tmp:
        work = Path(tmp)
        source = work / 'source'
        source.mkdir()
        master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\nvariant.m3u8\n'
        for index, size in enumerate(('160x90', '192x108', '224x126', '256x144', '320x180')):
            folder = source / f'v{index}'
            folder.mkdir()
            video = folder / 'sample.mp4'
            run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'testsrc2=size={size}:rate=25',
                 '-f', 'lavfi', '-i', f'sine=frequency={440 + index * 40}', '-t', '2', '-c:v', 'libx264',
                 '-threads', '1', '-g', '25', '-c:a', 'aac', '-movflags', '+faststart', str(video)])
            shutil.copy(video, folder / 'misleading.webm')
            run(['ffmpeg', '-v', 'error', '-i', str(video), '-c', 'copy', '-f', 'hls',
                 '-hls_time', '1', '-hls_list_size', '0', 'variant.m3u8'], cwd=folder)
            (folder / 'master.m3u8').write_text(master, encoding='utf-8')
            (folder / 'hidden-hls.mp4').write_text(master, encoding='utf-8')
            run(['ffmpeg', '-v', 'error', '-i', str(video), '-map', '0:v', '-map', '0:a',
                 '-c', 'copy', '-f', 'dash', '-seg_duration', '1', 'manifest.mpd'], cwd=folder)
            (folder / 'hidden-dash.mp4').write_bytes((folder / 'manifest.mpd').read_bytes())
            for name, media in (('hls', 'hidden-hls.mp4'), ('dash', 'hidden-dash.mp4'),
                                ('platform', 'sample.mp4')):
                (folder / (name + '.html')).write_text(
                    f'<html><title>Generated {name}</title><video controls src="{media}"></video></html>',
                    encoding='utf-8')

        class Quiet(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *args):
                if args and '404' in str(args) and diagnose:
                    print('FIXTURE-HTTP', self.path, args)

        diagnose = args.diagnose
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0),
            functools.partial(Quiet, directory=str(source)))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        env = dict(os.environ, MOMO_ALLOW_PRIVATE_HOSTS='true', MOMO_API_KEY='',
                   MOMO_WORK_DIR=str(work / 'jobs'), MOMO_RATE_LIMIT_PER_MIN='10000',
                   MOMO_MAX_JOBS='4', PYTHONDONTWRITEBYTECODE='1')
        api_root = args.server_root.resolve()
        log = None
        if args.diagnose:
            api_root = work / 'server'
            api_root.mkdir()
            for name in ('main.py', 'inspect_worker.py', 'network_guard.py', 'media_pipeline.py', 'guarded_downloader.py',
                         'public_cache.py', 'diagnostics.py', 'adguard_dns.py',
                         'transfer_metrics.py', 'healthcheck.py', 'request_limits.py', 'guardian.py', 'momo_native.py'):
                shutil.copy(ROOT / 'server' / name, api_root / name)
            main_file = api_root / 'main.py'
            main_file.write_text(main_file.read_text(encoding='utf-8').replace(
                'last_err = line', 'print("FIXTURE-DIAGNOSTIC", line, file=sys.stderr, flush=True); last_err = line'),
                encoding='utf-8')
            log = (work / 'diagnostic.log').open('w', encoding='utf-8')
        api = subprocess.Popen([sys.executable, '-m', 'uvicorn', 'main:app', '--host', '127.0.0.1',
            '--port', str(port), '--no-access-log'], cwd=api_root, env=env,
            stdout=subprocess.DEVNULL, stderr=log or subprocess.DEVNULL)
        base = f'http://127.0.0.1:{port}'
        media_base = f'http://127.0.0.1:{server.server_port}'

        def request(path, body=None):
            req = urllib.request.Request(base + path, data=json.dumps(body).encode() if body else None,
                                         headers={'Content-Type': 'application/json'})
            return urllib.request.urlopen(req, timeout=90)

        def get_json(path, body=None):
            with request(path, body) as response:
                return json.load(response)

        def case(group, index):
            session = str(uuid.uuid4())
            path = {'direct': 'sample.mp4' if index % 2 == 0 else 'misleading.webm', 'hls': 'hls.html', 'dash': 'dash.html',
                    'platform': 'platform.html'}[group]
            url = f'{media_base}/v{index % 5}/{path}?case={index}'
            result = {'group': group, 'case': index, 'passed': False}
            try:
                started = time.perf_counter()
                get_json('/api/inspect', {'url': url, 'session': session})
                result['inspect_ms'] = round((time.perf_counter() - started) * 1000)
                started = time.perf_counter()
                get_json('/api/inspect', {'url': url, 'session': session})
                result['cached_ms'] = round((time.perf_counter() - started) * 1000)
                started = time.perf_counter()
                job = get_json('/api/downloads', {'url': url, 'session': session, 'kind': 'video',
                    'container': 'mp4', 'formatId': 'best', 'embedMetadata': True,
                    'embedThumbnail': False})['id']
                result['init_ms'] = round((time.perf_counter() - started) * 1000)
                deadline = time.monotonic() + 120
                while time.monotonic() < deadline:
                    state = get_json('/api/downloads/' + job)
                    if state.get('fileReady'):
                        break
                    if state['status'] in ('failed', 'cancelled'):
                        result['failure'] = state.get('error') or state['status']
                        raise RuntimeError('job failed')
                    time.sleep(.1)
                else:
                    raise TimeoutError('job timed out')
                dest = work / f'{group}-{index}.mp4'
                start = time.perf_counter()
                with request('/api/downloads/' + job + '/file') as response, dest.open('wb') as out:
                    first = response.read(65536)
                    result['first_byte_ms'] = round((time.perf_counter() - start) * 1000)
                    out.write(first)
                    while chunk := response.read(65536):
                        out.write(chunk)
                result['bytes'] = dest.stat().st_size
                seconds = max(time.perf_counter() - start, .001)
                result['transfer_MBps'] = round(result['bytes'] / 1_000_000 / seconds, 2)
                if not result['bytes']:
                    raise ValueError('empty file')
                run(['ffmpeg', '-v', 'error', '-xerror', '-protocol_whitelist', 'file',
                     '-threads', '1', '-i', str(dest), '-f', 'null', '-'])
                with dest.open('rb') as stream:
                    result['sha256'] = hashlib.file_digest(stream, 'sha256').hexdigest()
                dest.unlink()
                result['passed'] = True
            except Exception as exc:
                result['error'] = type(exc).__name__
                if isinstance(exc, urllib.error.HTTPError):
                    result['http_status'] = exc.code
            return result

        try:
            for _ in range(100):
                try:
                    get_json('/health')
                    break
                except OSError:
                    if api.poll() is not None:
                        raise RuntimeError('API failed to start')
                    time.sleep(.1)
            else:
                raise RuntimeError('API startup timed out')
            results = []
            with ThreadPoolExecutor(max_workers=args.workers) as pool:
                futures = [pool.submit(case, group, i) for group in ('direct', 'hls', 'dash', 'platform')
                           for i in range(args.cases_per_group)]
                for future in as_completed(futures):
                    results.append(future.result())
                    if len(results) % 25 == 0:
                        print(f'Completed {len(results)}/{len(futures)} cases', flush=True)
            args.output.parent.mkdir(parents=True, exist_ok=True)
            def percentiles(field):
                values = sorted(r[field] for r in results if r['passed'] and field in r)
                return {f'p{p}': values[max(0, (len(values) * p + 99) // 100 - 1)] for p in (50, 95, 99)} if values else {}

            report = {'scope': 'generated local media; platform is generic HTML, not live sites',
                      'latency_ms': {field: percentiles(field) for field in ('inspect_ms', 'cached_ms', 'init_ms', 'first_byte_ms')},
                      'passed': sum(r['passed'] for r in results), 'total': len(results),
                      'cases': sorted(results, key=lambda r: (r['group'], r['case']))}
            args.output.write_text(json.dumps(report, indent=2), encoding='utf-8')
            print(json.dumps({k: v for k, v in report.items() if k != 'cases'}))
            if log:
                log.flush()
                print((work / 'diagnostic.log').read_text(encoding='utf-8')[-6000:])
            return 0 if report['passed'] == report['total'] else 1
        finally:
            api.terminate()
            api.wait(timeout=10)
            if log:
                log.close()
            server.shutdown()
            server.server_close()
            time.sleep(.5)


if __name__ == '__main__':
    sys.exit(main())
