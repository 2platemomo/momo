import unittest
from pathlib import Path
from extractor_routing import ExtractorRouteCache
from momo_native import candidates, drop_unused_cookies, is_unresolved_generic


class RoutingTests(unittest.TestCase):
    def test_route_module_is_copied_into_the_production_image(self):
        dockerfile = Path(__file__).with_name("Dockerfile").read_text(encoding="utf-8")
        self.assertRegex(dockerfile, r"(?m)^COPY [^\n]*\bextractor_routing\.py\b")

    def test_route_cache_is_bounded_and_evicts_least_recently_used(self):
        routes = ExtractorRouteCache(capacity=2)
        routes.remember("https://one.example/a", "One")
        routes.remember("https://two.example/a", "Two")
        self.assertEqual(routes.get("https://one.example/b", lambda key, url: True), "One")
        routes.remember("https://three.example/a", "Three")
        self.assertIsNone(routes.get("https://two.example/a", lambda key, url: True))
        self.assertEqual(routes.get("https://one.example/a", lambda key, url: True), "One")
        self.assertEqual(routes.get("https://three.example/a", lambda key, url: True), "Three")

    def test_route_cache_revalidates_url_and_drops_generic_routes(self):
        routes = ExtractorRouteCache()
        routes.remember("https://www.youtube.com/watch?v=abcdefghi", "Youtube")
        self.assertEqual(routes.get("https://www.youtube.com/shorts/abcdefghi",
                                    lambda key, url: key == "Youtube" and "/shorts/" in url), "Youtube")
        self.assertIsNone(routes.get("https://www.youtube.com/channel/example",
                                     lambda key, url: False))
        routes.remember("https://example.org/video", "Generic")
        self.assertIsNone(routes.get("https://example.org/video", lambda key, url: True))

    def test_cached_real_extractor_still_checks_yt_dlp_suitability(self):
        from yt_dlp.extractor import get_info_extractor
        routes = ExtractorRouteCache()
        url = "https://www.instagram.com/reel/Cabcdefg1/"
        routes.remember(url, "Instagram")
        self.assertEqual(routes.get(url, lambda key, page: get_info_extractor(key).suitable(page)), "Instagram")
        other = "https://www.instagram.com/accounts/login/"
        self.assertIsNone(routes.get(other, lambda key, page: get_info_extractor(key).suitable(page)))

    def test_known_hosts_shortcut_only_to_the_yt_dlp_suitable_extractor(self):
        from yt_dlp.extractor import gen_extractors, get_info_extractor
        samples = (
            ("https://youtu.be/abcdefghi01", "Youtube"),
            ("https://www.youtube.com/watch?v=abcdefghi01", "Youtube"),
            ("https://m.youtube.com/shorts/abcdefghi01", "Youtube"),
            ("https://youtu.be/BzRTSMxIm7E", "Youtube"),
        )
        ordered = list(gen_extractors())
        suitable = lambda key, url: get_info_extractor(key).suitable(url)
        for url, expected in samples:
            with self.subTest(url=url):
                selected = ExtractorRouteCache.known_route(url, suitable)
                normal = next(ie.ie_key() for ie in ordered if ie.suitable(url))
                self.assertEqual(selected, expected)
                self.assertEqual(selected, normal)
        self.assertIsNone(ExtractorRouteCache.known_route(
            "https://www.instagram.com/reel/Cabcdefg1/", suitable))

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
