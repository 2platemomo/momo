"""Security and parser unit tests for MOMO backend API."""

import unittest

import main


class BackendSecurityTests(unittest.TestCase):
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
        self.assertEqual(main.sanitize_container("audio", "flac"), "flac")
        with self.assertRaises(ValueError):
            main.sanitize_container("video", "exe")
        self.assertEqual(main.sanitize_format_id("video", "--exec id"), "best")
        self.assertEqual(main.sanitize_format_id("video", "height:1080"), "height:1080")
        self.assertEqual(main.sanitize_subtitle_lang("en,hi"), "en,hi")
        self.assertEqual(main.sanitize_subtitle_lang(";rm -rf /"), "en")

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


if __name__ == "__main__":
    unittest.main()
