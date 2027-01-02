import asyncio
from email.message import Message
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

os.environ.setdefault("MOMO_WORK_DIR", str(Path(__file__).resolve().parents[1] / ".cache" / "unit-jobs"))
import main
from starlette.requests import Request


class FixtureResponse:
    def __init__(self, payload: bytes, declared_size: int | None = None, content_type: str = "video/mp4"):
        self.payload = payload
        self.offset = 0
        self.status = 200
        self.closed = False
        self.headers = Message()
        self.headers["Content-Type"] = content_type
        self.headers["Content-Length"] = str(declared_size if declared_size is not None else len(payload))

    def read(self, size: int = -1) -> bytes:
        if size < 0:
            size = len(self.payload) - self.offset
        result = self.payload[self.offset:self.offset + size]
        self.offset += len(result)
        return result

    def close(self):
        self.closed = True


def get_request(range_header: str | None = None) -> Request:
    headers = [] if range_header is None else [(b"range", range_header.encode())]
    return Request({"type": "http", "method": "GET", "path": "/file", "headers": headers,
                    "query_string": b"", "client": ("127.0.0.1", 1234), "server": ("test", 443), "scheme": "https"})


class StreamAndQueueTests(unittest.IsolatedAsyncioTestCase):
    async def test_generic_uncached_inspection_can_enter_queue(self):
        request = get_request()
        body = main.DownloadRequestBody(url="https://example.org/video", session="generic-session")
        with (patch.object(main, "_check_rate_limit", return_value=True),
              patch.object(main, "_has_fresh_inspection", return_value=False),
              patch.object(main, "_has_recent_uncached_inspection", return_value=True),
              patch.object(main.shutil, "disk_usage", return_value=type("Usage", (), {"free": main.MIN_FREE_BYTES + 1})()),
              patch.object(main, "_run_job", new_callable=AsyncMock) as run_job):
            result = await main.create_download(body, request)
        try:
            self.assertIn(result["id"], main.jobs)
            self.assertTrue(main.jobs[result["id"]].needs_reinspect)
            run_job.assert_called_once()
        finally:
            main.jobs.pop(result["id"], None)

    async def test_verified_progressive_media_bypasses_backend_disk_queue(self):
        request = get_request()
        body = main.DownloadRequestBody(url="https://example.org/video", session="stream-session",
                                        embedMetadata=False, embedThumbnail=False, embedSubtitles=False)
        info = {"_type": "video", "formats": [{
            "format_id": "fixture", "url": "https://media.example/fixture.mp4", "ext": "mp4",
            "protocol": "https", "vcodec": "h264", "acodec": "aac", "filesize": 128,
        }]}
        with (patch.object(main, "_check_rate_limit", return_value=True),
              patch.object(main, "_has_fresh_inspection", return_value=True),
              patch.object(main, "_read_inspect_cache", return_value=json.dumps(info)),
              patch.object(main.shutil, "disk_usage", side_effect=AssertionError("direct stream must not use temp disk")),
              patch.object(main, "_run_job", new_callable=AsyncMock) as run_job):
            result = await main.create_download(body, request)
        try:
            job = main.jobs[result["id"]]
            self.assertEqual(job.status, "downloading")
            self.assertEqual(job.stream_url, "https://media.example/fixture.mp4")
            self.assertEqual(job.total_bytes, 128)
            run_job.assert_not_awaited()
        finally:
            main.jobs.pop(result["id"], None)

    async def test_direct_stream_is_bounded_attachment_and_completes_after_exact_bytes(self):
        payload = b"\x00\x00\x00\x18ftypisom" + b"fixture-bytes" * 40
        job_id = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
        job = main.Job(id=job_id, url="https://example.org/video", status="downloading",
                       stream_url="https://media.example/video.mp4", stream_ext="mp4",
                       stream_title="safe fixture", stream_size=len(payload))
        main.jobs[job_id] = job
        response = FixtureResponse(payload)
        try:
            with (patch.object(main, "API_KEY", ""),
                  patch.object(main, "_open_public_media", return_value=response),
                  patch.object(main.TransferMeter, "observe", return_value=None)):
                result = await main.download_job_file(job_id, get_request())
                received = b"".join([chunk async for chunk in result.body_iterator])
                await result.background()
            self.assertEqual(received, payload)
            self.assertEqual(result.headers["content-length"], str(len(payload)))
            self.assertIn("attachment", result.headers["content-disposition"])
            self.assertIn("safe%20fixture.mp4", result.headers["content-disposition"])
            self.assertEqual(job.status, "completed")
            self.assertEqual(job.downloaded_bytes, len(payload))
            self.assertTrue(response.closed)
        finally:
            main.jobs.pop(job_id, None)

    async def test_short_stream_is_never_marked_completed(self):
        payload = b"\x00\x00\x00\x18ftypisom" + b"short"
        job_id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
        job = main.Job(id=job_id, url="https://example.org/video", status="downloading",
                       stream_url="https://media.example/video.mp4", stream_ext="mp4",
                       stream_size=len(payload) + 9)
        main.jobs[job_id] = job
        response = FixtureResponse(payload, len(payload) + 9)
        try:
            with (patch.object(main, "API_KEY", ""),
                  patch.object(main, "_open_public_media", return_value=response)):
                result = await main.download_job_file(job_id, get_request())
                with self.assertRaises(ValueError):
                    _ = [chunk async for chunk in result.body_iterator]
            self.assertEqual(job.status, "failed")
            self.assertNotEqual(job.progress, 100)
        finally:
            main.jobs.pop(job_id, None)

    async def test_completed_file_is_removed_after_full_browser_response(self):
        job_id = "cccccccc-cccc-cccc-cccc-cccccccccccc"
        with tempfile.TemporaryDirectory(dir=main.WORK_ROOT) as directory:
            work_dir = Path(directory)
            media = work_dir / "fixture.mp4"
            media.write_bytes(b"fixture")
            job = main.Job(id=job_id, url="https://example.org/video", status="completed", file_path=media)
            main.jobs[job_id] = job
            try:
                with (patch.object(main, "API_KEY", ""),
                      patch.object(main, "safe_job_dir", return_value=work_dir)):
                    result = await main.download_job_file(job_id, get_request())
                    self.assertIn("attachment", result.headers["content-disposition"])
                    self.assertFalse(job.file_delivered)
                    received = b"".join([chunk async for chunk in result.body_iterator])
                self.assertEqual(received, b"fixture")
                self.assertFalse(work_dir.exists())
                self.assertIsNone(job.file_path)
                self.assertTrue(job.file_delivered)
            finally:
                main.jobs.pop(job_id, None)

    async def test_range_responses_are_counted_until_the_entire_file_is_delivered(self):
        job_id = "dddddddd-dddd-dddd-dddd-dddddddddddd"
        with tempfile.TemporaryDirectory(dir=main.WORK_ROOT) as directory:
            work_dir = Path(directory)
            media = work_dir / "fixture.mp4"
            media.write_bytes(b"fixture")
            job = main.Job(id=job_id, url="https://example.org/video", status="completed", file_path=media)
            main.jobs[job_id] = job
            try:
                with (patch.object(main, "API_KEY", ""),
                      patch.object(main, "safe_job_dir", return_value=work_dir)):
                    first = await main.download_job_file(job_id, get_request("bytes=0-2"))
                    first_bytes = b"".join([chunk async for chunk in first.body_iterator])
                    self.assertEqual(first.status_code, 206)
                    self.assertEqual(first_bytes, b"fix")
                    self.assertFalse(job.file_delivered)
                    second = await main.download_job_file(job_id, get_request("bytes=3-6"))
                    second_bytes = b"".join([chunk async for chunk in second.body_iterator])
                self.assertEqual(second_bytes, b"ture")
                self.assertTrue(job.file_delivered)
                self.assertFalse(work_dir.exists())
            finally:
                main.jobs.pop(job_id, None)


if __name__ == "__main__":
    unittest.main()
