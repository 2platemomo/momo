import unittest
import socket
from unittest.mock import patch

_original_getaddrinfo = socket.getaddrinfo
import inspect_worker
socket.getaddrinfo = _original_getaddrinfo


class GenericSinglePageFallbackTests(unittest.TestCase):
    def test_stale_captured_page_retries_bounded_native_fetch(self):
        native_media = {"extractor_key": "MomoNative", "formats": [{"ext": "mp4"}]}
        document = (b"stale html fixture", "https://example.org/video")
        with patch.object(inspect_worker, "extract_native", side_effect=[None, native_media]) as native:
            result = inspect_worker._native_fallback("https://example.org/video", document)
        self.assertIs(result, native_media)
        self.assertEqual(native.call_count, 2)

    def test_empty_generic_playlist_shape_uses_native_single_page_fallback(self):
        generic_page = {"extractor_key": "Generic", "_type": "playlist", "entries": [], "formats": []}
        native_media = {"extractor_key": "MomoNative", "title": "fixture", "formats": [
            {"format_id": "mp4", "url": "https://media.example/video.mp4", "ext": "mp4",
             "protocol": "https", "vcodec": "unknown", "acodec": "unknown", "filesize": 24}
        ]}

        class FakeYDL:
            _ies = {}
            document = None
            _request_director = type("Director", (), {"handlers": {}})()

            def __init__(self, *args, **kwargs):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def extract_info(self, *args, **kwargs):
                return generic_page

            def sanitize_info(self, data, **kwargs):
                return data

        with (patch.object(inspect_worker, "InspectionYDL", FakeYDL),
              patch.object(inspect_worker.ROUTE_CACHE, "select", return_value=None),
              patch.object(inspect_worker, "extract_native", return_value=native_media) as native,
              patch.object(inspect_worker, "normalize_generic_formats", side_effect=lambda _ydl, data: data),
              patch.object(inspect_worker, "drop_unused_cookies", side_effect=lambda data: data)):
            result = inspect_worker.inspect("https://example.org/video", False)
        self.assertEqual(result["data"]["extractor_key"], "MomoNative")
        native.assert_called_once()

    def test_actual_playlist_is_not_rewritten_as_single_video(self):
        generic_playlist = {"extractor_key": "Generic", "_type": "playlist", "entries": [], "formats": []}

        class FakeYDL:
            _ies = {}
            document = None
            _request_director = type("Director", (), {"handlers": {}})()

            def __init__(self, *args, **kwargs):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def extract_info(self, *args, **kwargs):
                return generic_playlist

        with (patch.object(inspect_worker, "InspectionYDL", FakeYDL),
              patch.object(inspect_worker.ROUTE_CACHE, "select", return_value=None),
              patch.object(inspect_worker, "extract_native") as native):
            with self.assertRaisesRegex(ValueError, "No supported media format"):
                inspect_worker.inspect("https://example.org/playlist", True)
        native.assert_not_called()


if __name__ == "__main__":
    unittest.main()
