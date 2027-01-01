"""Security and parser unit tests for MOMO backend API."""

import unittest

import main


class BackendSecurityTests(unittest.TestCase):
    def test_fragment_worker_setting_is_bounded(self):
        from pydantic import ValidationError
        self.assertEqual(main.DownloadRequestBody(url="https://example.org", concurrentFragments=16).concurrentFragments, 16)
        for value in (0, 17):
            with self.assertRaises(ValidationError):
                main.DownloadRequestBody(url="https://example.org", concurrentFragments=value)

    def test_single_file_extractor_exposes_and_caches_a_format(self):
        data = {"id": "clip", "title": "Clip", "url": "https://example.org/clip.mp4", "ext": "mp4"}
        normalized = main.normalize_single_format(data)
        self.assertEqual(normalized["formats"][0]["url"], data["url"])
        self.assertEqual(main.public_metadata(normalized)["json"]["formats"][0]["ext"], "mp4")
        main._inspect_cache.clear()
        try:
            main._remember_inspect("direct", normalized, now=1)
            self.assertIsNotNone(main._read_inspect_cache("direct", now=2))
        finally:
            main._inspect_cache.clear()

    def test_large_metadata_cache_stays_within_byte_budget(self):
        main._inspect_cache.clear()
        sample = {"formats": [{"format_id": "18"}], "automatic_captions": {"en": "x" * 10_500_000}}
        try:
            main._remember_inspect("large", sample, now=1)
            self.assertEqual(main.json.loads(main._read_inspect_cache("large", now=2)), sample)
            self.assertLessEqual(sum(len(raw) for _, raw in main._inspect_cache.values()), main.INFO_CACHE_MAX_BYTES)
        finally:
            main._inspect_cache.clear()

    def test_cache_evicts_old_entries_at_count_limit(self):
        main._inspect_cache.clear()
        sample = {"formats": [{"format_id": "18"}]}
        try:
            for index in range(main.INFO_CACHE_MAX + 1):
                main._remember_inspect(str(index), sample, now=float(index))
            self.assertIsNone(main._read_inspect_cache("0", now=60))
            self.assertIsNotNone(main._read_inspect_cache(str(main.INFO_CACHE_MAX), now=60))
        finally:
            main._inspect_cache.clear()

    def test_blocks_unsafe_schemes_and_credentials(self):
        for bad in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:pass@example.com/video",
            "--exec=id",
            "https://example.com/\nline",
        ]:
            with self.assertRaises(ValueError, msg=f"should block {bad!r}"):
                main.validate_safe_url(bad, check_dns=False)

    def test_blocks_ssrf_private_ips(self):
        for bad in [
            "http://127.0.0.1/secret",
            "http://localhost:8080/health",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.5/internal",
            "http://192.168.1.1/admin",
            "http://[::1]/loopback",
        ]:
            with self.assertRaises(ValueError, msg=f"should block {bad!r}"):
                main.validate_safe_url(bad, check_dns=False)

    def test_allows_valid_public_urls(self):
        self.assertEqual(
            main.validate_safe_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ", check_dns=False),
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        )

    def test_sanitizes_containers_formats_and_subtitles(self):
        self.assertEqual(main.sanitize_container("video", "MP4"), "mp4")
        self.assertEqual(main.sanitize_container("audio", "mp3"), "mp3")
        for fmt in ("flac", "wav", "m4a", "opus"):
            with self.assertRaises(ValueError):
                main.sanitize_container("audio", fmt)
        self.assertEqual(main.sanitize_format_id("audio", "id:123"), "bestaudio")
        for fmt in ("exe", "mkv", "webm"):
            with self.assertRaises(ValueError):
                main.sanitize_container("video", fmt)
        self.assertEqual(main.sanitize_format_id("video", "--exec id"), "best")
        self.assertEqual(main.sanitize_format_id("video", "height:1080"), "height:1080")
        self.assertEqual(main.sanitize_subtitle_lang("en,hi"), "en,hi")
        self.assertEqual(main.sanitize_subtitle_lang(";rm -rf /"), "en")

    def test_webm_conversion_is_limited_to_selected_video(self):
        webm = {"format_id": "v1", "ext": "webm", "vcodec": "vp8"}
        mp4 = {"format_id": "v2", "ext": "mp4", "vcodec": "avc1"}
        audio = {"format_id": "a1", "ext": "webm", "vcodec": "none"}
        self.assertTrue(main._webm_needs_conversion({"formats": [webm, audio]}, "best"))
        self.assertFalse(main._webm_needs_conversion({"formats": [webm, mp4, audio]}, "best"))
        self.assertTrue(main._webm_needs_conversion({"formats": [webm, mp4]}, "id:v1"))
        self.assertFalse(main._webm_needs_conversion({"formats": [webm, mp4]}, "id:v2"))
        self.assertFalse(main._webm_needs_conversion({"formats": [{**webm, "has_drm": True}]}, "best"))

    def test_rejects_path_traversal_job_ids(self):
        for bad in ["../etc", "../../tmp", "not-a-uuid"]:
            with self.assertRaises(ValueError):
                main.safe_job_dir(bad)

    def test_parses_progress_line(self):
        parsed = main.parse_progress_line("MOMO| 52.4%| 12.1MiB/s|00:10|5000|10000|NA")
        assert parsed is not None
        self.assertAlmostEqual(float(parsed["progress"]), 52.4, places=1)
        self.assertEqual(parsed["speed"], "12.1MiB/s")
        self.assertEqual(parsed["downloadedBytes"], 5000)
        self.assertEqual(parsed["totalBytes"], 10000)

    def test_scoped_download_tokens(self):
        jid = "11111111-1111-4111-8111-111111111111"
        other = "22222222-2222-4222-8222-222222222222"
        tok = main.create_file_token(jid)
        self.assertTrue(main.verify_file_token(jid, tok))
        self.assertFalse(main.verify_file_token(other, tok))
        expired = main.create_file_token(jid, expires_at=1)
        self.assertFalse(main.verify_file_token(jid, expired))
        self.assertFalse(main.verify_file_token(jid, "bad"))

    def test_youtube_fast_and_friendly_errors(self):
        self.assertTrue(main._is_youtube_host("https://youtu.be/abc"))
        self.assertFalse(main._is_youtube_host("https://youtube.com.evil.example/abc"))
        good = {
            "formats": [
                {"url": "https://cdn.example/v", "height": 1080, "vcodec": "avc1"},
                {"url": "https://cdn.example/a", "acodec": "aac"},
            ]
        }
        self.assertTrue(main._youtube_fast_usable(good))
        low = {
            "formats": [
                {"url": "https://cdn.example/v", "height": 360, "vcodec": "avc1"},
                {"url": "https://cdn.example/a", "acodec": "aac"},
            ]
        }
        self.assertFalse(main._youtube_fast_usable(low))
        self.assertIn("403", main._friendly_inspect_error("ERROR: HTTP Error 403: Forbidden"))
        self.assertIn("login", main._friendly_inspect_error("ERROR: Sign in; login required"))
        self.assertIn("web page", main._friendly_inspect_error("ERROR: Failed to parse JSON <html>"))

    def test_safe_redirect_blocks_private_target(self):
        import urllib.request

        handler = main._SafeRedirectHandler()
        req = urllib.request.Request("https://example.com/feed.xml")
        with self.assertRaises(ValueError):
            handler.redirect_request(req, None, 302, "Found", {}, "http://127.0.0.1/secret")

    def test_inspect_cache_respects_ttl_and_skips_live(self):
        main._inspect_cache.clear()
        sample = {
            "id": "v1",
            "webpage_url": "https://www.youtube.com/watch?v=v1",
            "formats": [{"format_id": "18", "ext": "mp4"}],
        }
        main._remember_inspect("https://youtu.be/v1", sample, now=100.0)
        self.assertIsNotNone(main._read_inspect_cache("https://youtu.be/v1", now=200.0))
        self.assertIsNotNone(main._read_inspect_cache("https://www.youtube.com/watch?v=v1", now=200.0))
        self.assertIsNone(main._read_inspect_cache("https://youtu.be/v1", now=500.0))

        live = {"id": "live1", "is_live": True, "formats": [{"format_id": "91"}]}
        main._remember_inspect("https://youtu.be/live1", live, now=100.0)
        self.assertIsNone(main._read_inspect_cache("https://youtu.be/live1", now=101.0))

    def test_rate_limit_sliding_window(self):
        main._rate_buckets.clear()
        orig = main.RATE_LIMIT_PER_MIN
        main.RATE_LIMIT_PER_MIN = 2
        try:
            self.assertTrue(main._check_rate_limit("203.0.113.1", now=10.0))
            self.assertTrue(main._check_rate_limit("203.0.113.1", now=20.0))
            self.assertFalse(main._check_rate_limit("203.0.113.1", now=30.0))
            self.assertTrue(main._check_rate_limit("203.0.113.1", now=71.0))
        finally:
            main.RATE_LIMIT_PER_MIN = orig


    def test_single_video_and_signed_query(self):
        self.assertFalse(main._is_likely_playlist("https://www.youtube.com/watch?v=abc&list=xyz"))
        self.assertTrue(main._is_likely_playlist("https://www.youtube.com/playlist?list=xyz"))
        signed="https://www.instagram.com/reel/a/?sig=123&igsh=abc"
        self.assertEqual(main.normalize_url(signed),signed)
        self.assertEqual(main.normalize_url("https://www.facebook.com/watch/?v=9&fbclid=x"),"https://www.facebook.com/watch/?v=9")

    def test_session_scope(self):
        url = "https://example.org/file"
        self.assertNotEqual(main._cache_key("a",url), main._cache_key("b",url))
        self.assertNotEqual(main._cache_key("",url), main._cache_key("",url))
        self.assertEqual(main._cache_key("a",url), main._cache_key("a",url))

    def test_metadata_redaction(self):
        data=main.public_metadata({"formats":[{"height":720,"url":"private","http_headers":{"Cookie":"private"}}],"cookies":"private"})
        self.assertNotIn("private",str(data))
        self.assertEqual(data["json"]["formats"],[{"height":720}])
        self.assertNotIn("private",main._friendly_inspect_error("Error https://example.com/private"))

    def test_preview_origin_regex_and_worker_pool(self):
        import re

        pattern = re.compile(r"^https://([a-z0-9-]+\.)?momo-video\.pages\.dev$")
        self.assertIsNotNone(pattern.match("https://momo-video.pages.dev"))
        self.assertIsNotNone(pattern.match("https://candidate-v121-browser.momo-video.pages.dev"))
        self.assertIsNone(pattern.match("https://evil-momo-video.pages.dev"))
        self.assertIsNone(pattern.match("https://momo-video.pages.dev.evil.com"))
        self.assertEqual(main._MAX_INSPECT_WORKERS, 3)


if __name__ == "__main__":
    unittest.main()
