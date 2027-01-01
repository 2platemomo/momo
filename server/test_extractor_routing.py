import unittest
from momo_native import candidates, drop_unused_cookies, is_unresolved_generic


class RoutingTests(unittest.TestCase):
    def test_generic_html_is_not_a_download(self):
        self.assertTrue(is_unresolved_generic({"extractor_key": "Generic", "ext": "unknown_video",
                                               "url": "https://example.org/page"}))
        self.assertFalse(is_unresolved_generic({"extractor_key": "Generic", "ext": "mp4"}))
        self.assertFalse(is_unresolved_generic({"extractor_key": "Generic", "entries": [{}]}))

    def test_routing_uses_public_metadata_not_hostname(self):
        html = '<meta property="og:video" content="https://media.example.org/video.mp4"><meta property="og:video:type" content="video/mp4">'
        self.assertEqual(len(candidates(html, "https://leakporner.org/example/")), 1)
        self.assertEqual(candidates("<html>no public media</html>", "https://example.org/page"), [])

    def test_cookie_removal_requires_cookie_free_video_head(self):
        from unittest.mock import MagicMock
        info = {"extractor_key": "Generic", "cookies": "fixture=1", "formats": [
            {"url": "https://example.org/video.mp4", "cookies": "fixture=1"}]}
        opener = MagicMock()
        response = opener.open.return_value.__enter__.return_value
        response.status = 200
        response.headers = {"Content-Type": "video/mp4"}
        cleaned = drop_unused_cookies(info, opener=opener)
        self.assertNotIn("cookies", cleaned)
        self.assertNotIn("cookies", cleaned["formats"][0])
        self.assertIn("cookies", info)
        request = opener.open.call_args.args[0]
        self.assertEqual(request.get_method(), "HEAD")
        self.assertIsNone(request.get_header("Cookie"))
        response.status = 403
        self.assertIs(drop_unused_cookies(info, opener=opener), info)
        info["formats"][0]["http_headers"] = {"Authorization": "fixture"}
        self.assertIs(drop_unused_cookies(info, opener=opener), info)

if __name__ == "__main__":
    unittest.main()
