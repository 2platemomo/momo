import time
import asyncio
import os
from pathlib import Path
import unittest
from unittest.mock import patch

os.environ.setdefault('MOMO_WORK_DIR', str(Path(__file__).resolve().parents[1] / '.cache' / 'unit-jobs'))
import main


class InspectionSpeedTests(unittest.IsolatedAsyncioTestCase):
    async def test_host_limit_does_not_starve_other_sources(self):
        entered = []
        release = asyncio.Event()

        async def inspect(url):
            async with main._inspection_slot(url):
                entered.append(url)
                await release.wait()

        tasks = [asyncio.create_task(inspect(f'https://example.org/{n}')) for n in range(3)]
        tasks.append(asyncio.create_task(inspect('https://other.org/1')))
        try:
            for _ in range(20):
                if len(entered) >= 3:
                    break
                await asyncio.sleep(.01)
            self.assertEqual(len(entered), 3)
            self.assertIn('https://other.org/1', entered)
            self.assertNotIn('https://example.org/2', entered)
        finally:
            release.set()
            await asyncio.gather(*tasks)
        self.assertFalse(main._host_slots)

    async def test_cancelling_last_waiter_stops_worker(self):
        started, stopped = asyncio.Event(), asyncio.Event()

        async def inspect(*args):
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()

        with patch.object(main, '_execute_inspect', side_effect=inspect):
            task = asyncio.create_task(main._shared_inspect('https://example.org/a', 'cancel-test'))
            await started.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            await asyncio.wait_for(stopped.wait(), 1)
        self.assertNotIn('cancel-test', main._pending_inspections)

    async def test_cancelling_one_waiter_preserves_shared_worker(self):
        started, release = asyncio.Event(), asyncio.Event()

        async def inspect(*args):
            started.set()
            await release.wait()
            return {'id': 'fixture'}

        with patch.object(main, '_execute_inspect', side_effect=inspect):
            first = asyncio.create_task(main._shared_inspect('https://example.org/a', 'shared-test'))
            second = asyncio.create_task(main._shared_inspect('https://example.org/a', 'shared-test'))
            await started.wait()
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            release.set()
            self.assertEqual(await second, {'id': 'fixture'})
        self.assertNotIn('shared-test', main._inspection_waiters)

    def test_fresh_cache_check_respects_expiry(self):
        key = 'fresh-test'
        try:
            main._remember_inspect(key, {'formats': [{'url': 'https://example.org/a.mp4'}]})
            self.assertTrue(main._has_fresh_inspection(key))
            _, raw = main._inspect_cache[key]
            main._inspect_cache[key] = (time.monotonic() - main.INFO_CACHE_TTL_SECONDS - 1, raw)
            self.assertFalse(main._has_fresh_inspection(key))
        finally:
            main._inspect_cache.pop(key, None)


if __name__ == '__main__':
    unittest.main()
