"""Start the website and API on loopback for local testing."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def main():
    node = shutil.which('node')
    if not node or not (ROOT / 'node_modules/vite/bin/vite.js').is_file():
        raise SystemExit('Install Node.js and run npm ci first.')
    if not shutil.which('yt-dlp') or not shutil.which('ffmpeg') or not shutil.which('ffprobe'):
        raise SystemExit('Install server/requirements.txt and put yt-dlp, ffmpeg and ffprobe on PATH.')
    env = dict(os.environ, MOMO_WORK_DIR=str(ROOT / '.cache' / 'local-jobs'), MOMO_API_KEY='',
               MOMO_ALLOW_PRIVATE_HOSTS='false', MOMO_ALLOWED_ORIGINS='http://127.0.0.1:5173,http://localhost:5173',
               VITE_DEFAULT_BACKEND_URL='http://127.0.0.1:8765', PYTHONDONTWRITEBYTECODE='1')
    children = []
    try:
        children.append(subprocess.Popen([sys.executable, '-m', 'uvicorn', 'main:app', '--host', '127.0.0.1',
            '--port', '8765', '--no-access-log'], cwd=ROOT / 'server', env=env))
        children.append(subprocess.Popen([node, 'node_modules/vite/bin/vite.js', '--host', '127.0.0.1',
            '--port', '5173', '--strictPort'], cwd=ROOT, env=env))
        for _ in range(150):
            if any(p.poll() is not None for p in children):
                raise RuntimeError('A local server exited. Check the logs and port availability.')
            try:
                for url in ('http://127.0.0.1:8765/health', 'http://127.0.0.1:5173'):
                    with urllib.request.urlopen(url, timeout=1) as response:
                        if response.status != 200:
                            raise OSError('Server not ready')
                break
            except OSError:
                time.sleep(.2)
        else:
            raise RuntimeError('Local servers did not start in time.')
        print('MOMO local test ready at http://127.0.0.1:5173', flush=True)
        while all(p.poll() is None for p in children):
            time.sleep(1)
    except KeyboardInterrupt:
        pass
    finally:
        for child in children:
            if child.poll() is None:
                child.terminate()
        for child in children:
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()


if __name__ == '__main__':
    main()
