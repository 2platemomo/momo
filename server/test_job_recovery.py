import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

os.environ.setdefault('MOMO_WORK_DIR', str(Path(__file__).resolve().parents[1] / '.cache' / 'unit-jobs'))
import main


class JobRecoveryTests(unittest.IsolatedAsyncioTestCase):
    def test_credential_bearing_metadata_is_not_cached(self):
        key = 'private-cache-test'
        main._remember_inspect(key, {'formats': [{'url': 'https://example.org/file',
            'http_headers': {'Authorization': 'fixture-value'}}]})
        self.assertIsNone(main._read_inspect_cache(key))

    async def test_shared_inspection_coalesces_concurrent_requests(self):
        key = 'test-shared-key'
        async def inspect(url, cache_key):
            await asyncio.sleep(.01)
            return {'id': 'test'}
        with patch.object(main, '_execute_inspect', side_effect=inspect) as worker:
            results = await asyncio.gather(*(main._shared_inspect('https://example.org', key) for _ in range(8)))
        self.assertEqual(worker.await_count, 1)
        self.assertEqual(results, [{'id': 'test'}] * 8)

    async def test_expired_cached_url_requires_explicit_inspection(self):
        with tempfile.TemporaryDirectory(dir=Path(main.WORK_ROOT)) as directory:
            root = Path(directory)
            job = main.Job(id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', url='https://example.org/video', cache_key='key')
            request = main.DownloadRequestBody(url=job.url, session='session-a', embedThumbnail=False)
            with (patch.object(main, 'safe_job_dir', return_value=root / 'job'),
                  patch.object(main, '_read_inspect_cache', return_value='{"id":"expired"}'),
                  patch.object(main, '_shared_inspect', new_callable=AsyncMock) as refresh,
                  patch.object(main, '_exec_download_attempt', new_callable=AsyncMock,
                               return_value=(1, None, 'HTTP Error 403')) as download,
                  patch.object(main.shutil, 'which', return_value='yt-dlp')):
                await main._run_job_inner(job, request, 'mp4', 'best', 'en')
            self.assertEqual(job.status, 'failed')
            self.assertIn('Inspect again', job.error)
            download.assert_awaited_once()
            refresh.assert_not_awaited()
            self.assertFalse(list((root / 'job').glob('.momo-info-*')))

    async def test_expired_session_is_rejected_before_queueing(self):
        from starlette.requests import Request
        request = Request({'type': 'http', 'client': ('127.0.0.1', 1234), 'headers': []})
        body = main.DownloadRequestBody(url='https://example.org/video', session='session-a')
        with (patch.object(main, '_check_rate_limit', return_value=True),
              patch.object(main, '_has_fresh_inspection', return_value=False),
              patch.object(main, '_validate_with_dns', new_callable=AsyncMock) as dns):
            with self.assertRaises(main.HTTPException) as error:
                await main.create_download(body, request)
            self.assertEqual(error.exception.status_code, 409)
            dns.assert_not_awaited()


        with tempfile.TemporaryDirectory(dir=Path(main.WORK_ROOT)) as directory:
            job = main.Job(id='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', url='https://example.org/video', cache_key='key')
            request = main.DownloadRequestBody(url=job.url)
            async def attempt(job, work_dir, *args):
                self.assertEqual(json.loads(args[-1].read_text())['id'], 'normalized')
                output = work_dir / 'output.mp4'
                output.write_bytes(b'fixture')
                return 0, output, ''
            with (patch.object(main, 'safe_job_dir', return_value=Path(directory) / 'job'),
                  patch.object(main, '_read_inspect_cache', return_value=None),
                  patch.object(main, '_shared_inspect', new_callable=AsyncMock, return_value={'id': 'normalized'}),
                  patch.object(main, '_exec_download_attempt', side_effect=attempt),
                  patch.object(main, 'validate_output', return_value=(True, '')),
                  patch.object(main.shutil, 'which', return_value='yt-dlp')):
                await main._run_job_inner(job, request, 'mp4', 'best', 'en')
            self.assertEqual(job.status, 'completed')


if __name__ == '__main__':
    unittest.main()
