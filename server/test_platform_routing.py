"""Offline extractor URL matching. These tests do not establish live site availability."""
import unittest

from yt_dlp.extractor import get_info_extractor


PLATFORMS = {
    'Youtube': 'https://www.youtube.com/watch?v=abcdefghi{n:02d}',
    'Instagram': 'https://www.instagram.com/reel/Cabcdefg{n}/',
    'Facebook': 'https://www.facebook.com/watch/?v=1234567890123{n}',
    'TikTok': 'https://www.tiktok.com/@example/video/71234567890123456{n}',
    'Vimeo': 'https://vimeo.com/12345678{n}',
    'Reddit': 'https://www.reddit.com/r/example/comments/abcdef{n}/sample/',
    'TwitchVod': 'https://www.twitch.tv/videos/12345678{n}',
    'Dailymotion': 'https://www.dailymotion.com/video/xabcdef{n}',
    'Soundcloud': 'https://soundcloud.com/example/track-{n}',
    'BiliBili': 'https://www.bilibili.com/video/BV1abcdefghi{n}',
}


class PlatformRoutingTests(unittest.TestCase):
    def test_named_extractors_match_synthetic_urls(self):
        for name, pattern in PLATFORMS.items():
            for n in range(10):
                url = pattern.format(n=n)
                with self.subTest(extractor=name, case=n):
                    self.assertTrue(get_info_extractor(name).suitable(url))


if __name__ == '__main__':
    unittest.main()
