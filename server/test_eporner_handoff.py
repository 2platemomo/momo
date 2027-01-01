"""Regression checks for Eporner inspections rejected by the general cache."""
import asyncio
from collections import deque
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from starlette.requests import Request
import main

URL = "https://www.eporner.com/video-Test123/example/"
DATA = {"_type": "video", "extractor_key": "Eporner",
        "formats": [{"url": "https://media.example/video.mp4", "cookies": "test=anonymous"}]}


def request():
    return Request({"type": "http", "headers": [], "client": ("192.0.2.1", 1234)})


class EpornerHandoffTests(unittest.IsolatedAsyncioTestCase):
    async def test_uncacheable_inspection_can_start_a_scoped_job(self):
        with patch.multiple(main, _inspect_cache={}, _eporner_inspected={}, jobs={},
                            _rate_buckets={}, _global_rate_bucket=deque()), \
             patch.object(main, "_inspect_until_disconnect", new=AsyncMock(return_value=DATA)), \
             patch.object(main, "_run_job", new=AsyncMock()) as run:
            key = main._cache_key("session-a", URL)
            main._remember_inspect(key, DATA)
            self.assertFalse(main._has_fresh_inspection(key))
            await main._inspect_media(main.InspectRequest(url=URL, session="session-a"), request())
            self.assertTrue(main._has_eporner_inspection(key, URL))
            result = await main.create_download(main.DownloadRequestBody(url=URL, session="session-a"), request(), None)
            self.assertTrue(main.jobs[result["id"]].eporner_reinspect)
            await asyncio.sleep(0)
            run.assert_awaited_once()

    async def test_uninspected_or_different_session_is_rejected(self):
        with patch.multiple(main, _inspect_cache={}, _eporner_inspected={}, jobs={},
                            _rate_buckets={}, _global_rate_bucket=deque()):
            key = main._cache_key("session-a", URL)
            main._remember_eporner_inspection(key, URL, DATA)
            for url, session in [(URL, "session-b"), ("https://www.eporner.com/video-Other/", "session-a"),
                                 ("https://eporner.com.evil.example/video/", "session-a")]:
                with self.subTest(url=url, session=session), self.assertRaises(HTTPException) as err:
                    await main.create_download(main.DownloadRequestBody(url=url, session=session), request(), None)
                self.assertEqual(err.exception.status_code, 409)

    async def test_only_eporner_video_and_fresh_markers_are_accepted(self):
        with patch.object(main, "_eporner_inspected", {}):
            key = main._cache_key("session", URL)
            for url, data in [(URL, {**DATA, "has_drm": True}), (URL, {**DATA, "is_live": True}),
                              (URL, {**DATA, "extractor_key": "Other"}),
                              ("https://eporner.com.evil.example/", DATA)]:
                main._remember_eporner_inspection(key, url, data)
                self.assertFalse(main._has_eporner_inspection(key, url))
            main._eporner_inspected[key] = time.monotonic() - main.INFO_CACHE_TTL_SECONDS - 1
            self.assertFalse(main._has_eporner_inspection(key, URL))

    async def test_job_reextracts_only_after_scoped_handoff(self):
        key = main._cache_key("session-a", URL)
        job = main.Job(id="00000000-0000-0000-0000-000000000000", url=URL,
                       cache_key=key, eporner_reinspect=True)
        req = main.DownloadRequestBody(url=URL, session="session-a")
        with tempfile.TemporaryDirectory() as directory, patch.object(main, "WORK_ROOT", Path(directory)), \
             patch.object(main, "_read_inspect_cache", return_value=None), \
             patch.object(main.shutil, "which", return_value="yt-dlp"), \
             patch.object(main, "_shared_inspect", new=AsyncMock(side_effect=RuntimeError("stop"))) as inspect:
            with self.assertRaisesRegex(RuntimeError, "stop"):
                await main._run_job_inner(job, req, "mp4", "best", "en")
            inspect.assert_awaited_once_with(URL, key)


if __name__ == "__main__":
    unittest.main()
