import asyncio
import functools
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch

os.environ.setdefault('MOMO_WORK_DIR', str(Path(__file__).resolve().parents[1] / '.cache' / 'unit-jobs'))
import main
from media_pipeline import validate_output


class WebMConversionTests(unittest.IsolatedAsyncioTestCase):
    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'FFmpeg is required')
    async def test_guarded_download_converts_vp8_to_valid_mp4(self):
        encoders = subprocess.run(['ffmpeg', '-hide_banner', '-encoders'], capture_output=True, check=True).stdout
        if b'libvpx ' not in encoders or b'libx264 ' not in encoders:
            self.skipTest('VP8 and H.264 encoders are required')
        root = Path(main.WORK_ROOT)
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as directory:
            base = Path(directory).resolve()
            subprocess.run([
                'ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
                '-i', 'testsrc2=size=160x90:rate=15', '-t', '1', '-c:v', 'libvpx', '-an',
                str(base / 'input.webm'),
            ], check=True)
            class Handler(http.server.SimpleHTTPRequestHandler):
                def log_message(self, *args):
                    pass
            server = http.server.ThreadingHTTPServer(
                ('127.0.0.1', 0), functools.partial(Handler, directory=directory))
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                url = f'http://127.0.0.1:{server.server_port}/input.webm'
                info = {'id': 'fixture', 'title': 'Fixture', 'ext': 'webm', 'webpage_url': url,
                        'extractor_key': 'Generic', 'formats': [
                            {'format_id': 'v1', 'url': url, 'ext': 'webm', 'vcodec': 'vp8',
                             'acodec': 'none', 'protocol': 'http'}]}
                dest = base / 'out'
                dest.mkdir()
                info_path = dest / 'info.json'
                info_path.write_text(json.dumps(info), encoding='utf-8')
                job = main.Job(id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', url=url)
                req = main.DownloadRequestBody(url=url, embedThumbnail=False, embedMetadata=False)
                with patch.dict(os.environ, {'MOMO_ALLOW_PRIVATE_HOSTS': 'true'}):
                    rc, output, error = await asyncio.wait_for(
                        main._exec_download_attempt(job, dest, 'yt-dlp', req, 'mp4', 'best', 'en', info_path), 60)
                self.assertEqual(rc, 0, error)
                self.assertIsNotNone(output)
                self.assertEqual(validate_output(output, 'mp4', 'video'), (True, ''))
                probe = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_name',
                                        '-of', 'json', str(output)], capture_output=True, check=True)
                self.assertEqual(json.loads(probe.stdout)['streams'][0]['codec_name'], 'h264')
            finally:
                server.shutdown()
                server.server_close()
