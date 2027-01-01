import asyncio
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import threading
import unittest
from unittest.mock import AsyncMock, patch

os.environ.setdefault('MOMO_WORK_DIR', str(Path(__file__).resolve().parents[1] / '.cache' / 'unit-jobs'))
import main
from fastapi import HTTPException
from starlette.requests import Request


class JobSafetyTests(unittest.IsolatedAsyncioTestCase):
    async def test_cancel_during_spawn_reaps_the_new_process(self):
        job = main.Job(id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', url='https://example.org/video')

        class Process:
            returncode = None
            terminated = False
            drained = False

            def terminate(self):
                self.terminated = True

            async def communicate(self):
                self.drained = True
                self.returncode = -15
                return b'', b''

        proc = Process()

        async def spawn(*args, **kwargs):
            job.status = 'cancelled'
            return proc

        with patch.object(main.asyncio, 'create_subprocess_exec', side_effect=spawn):
            result = await main._exec_download_attempt(job, Path('.'), 'yt-dlp',
                main.DownloadRequestBody(url=job.url), 'mp4', 'best', 'en', None)
        self.assertEqual(result[0], -1)
        self.assertTrue(proc.terminated and proc.drained)
        self.assertIsNone(job.proc)
        self.assertEqual(job.status, 'cancelled')

    async def test_concurrent_posts_share_only_the_same_active_session_request(self):
        request = Request({'type': 'http', 'client': ('127.0.0.1', 1234), 'headers': []})
        body = main.DownloadRequestBody(url='https://example.org/video', session='session-a')
        created = []

        async def dns(url):
            await asyncio.sleep(.01)
            return url

        async def submit(data):
            result = await main.create_download(data, request)
            created.append(result['id'])
            return result['id']

        with (patch.object(main, '_check_rate_limit', return_value=True),
              patch.object(main, '_has_fresh_inspection', return_value=True),
              patch.object(main, '_validate_with_dns', side_effect=dns),
              patch.object(main, '_run_job', new_callable=AsyncMock)):
            try:
                first, second = await asyncio.gather(submit(body), submit(body))
                self.assertEqual(first, second)
                other = await submit(body.model_copy(update={'session': 'session-b'}))
                self.assertNotEqual(first, other)
                different = await submit(body.model_copy(update={'formatId': 'height:720'}))
                self.assertNotEqual(first, different)
                main.jobs[first].status = 'failed'
                self.assertNotEqual(first, await submit(body))
                legacy = body.model_copy(update={'session': ''})
                self.assertNotEqual(await submit(legacy), await submit(legacy))
            finally:
                for job_id in created:
                    main.jobs.pop(job_id, None)

    async def test_dns_timeout_keeps_capacity_until_worker_finishes(self):
        started, release = threading.Event(), threading.Event()
        pool = ThreadPoolExecutor(max_workers=1)
        capacity = threading.BoundedSemaphore(1)

        def slow_dns(url):
            started.set()
            release.wait(2)
            return url

        with (patch.object(main, '_dns_pool', pool), patch.object(main, '_dns_capacity', capacity),
              patch.object(main, 'DNS_TIMEOUT_SECONDS', .1), patch.object(main, 'validate_safe_url', side_effect=slow_dns)):
            try:
                task = asyncio.create_task(main._validate_with_dns('https://example.org'))
                self.assertTrue(await asyncio.to_thread(started.wait, 1))
                with self.assertRaises(HTTPException) as timeout:
                    await task
                self.assertEqual(timeout.exception.status_code, 504)
                with self.assertRaises(HTTPException) as busy:
                    await main._validate_with_dns('https://example.org')
                self.assertEqual(busy.exception.status_code, 503)
            finally:
                release.set()
                await asyncio.to_thread(pool.shutdown, True)
            self.assertTrue(capacity.acquire(blocking=False))
            capacity.release()


if __name__ == '__main__':
    unittest.main()
