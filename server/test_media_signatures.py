import unittest

import media_pipeline as media


class SignatureTests(unittest.TestCase):
    def test_supported_binary_signatures(self):
        ts = bytearray(377)
        ts[0] = ts[188] = ts[376] = 0x47
        m2ts = bytearray(389)
        m2ts[4] = m2ts[196] = m2ts[388] = 0x47
        samples = {
            "mp4": b"0000ftypisom", "wav": b"RIFF0000WAVE", "avi": b"RIFF0000AVI ",
            "aiff": b"FORM0000AIFF", "flv": b"FLV\x01\x05\x00\x00\x00\x09",
            "flac": b"fLaC", "ogg": b"OggS", "webm": b"\x1aE\xdf\xa3webm",
            "mp3": b"\xff\xfb\x90\x64", "aac": b"\xff\xf1\x50\x80\x01\x7f\xfc",
            "ts": bytes(ts), "m2ts": bytes(m2ts),
        }
        for kind, data in samples.items():
            with self.subTest(kind=kind):
                self.assertEqual(media.detected_container(data), kind)
                self.assertEqual(media.classify_prefix(data), "media")

    def test_text_and_invalid_frames_are_not_media(self):
        for data in (b"Access denied", b"Please verify your browser", b"\xff\xe0\x00\x00", b"ID3 text"):
            with self.subTest(data=data):
                self.assertEqual(media.classify_prefix(data), "unknown")

    def test_generic_rejects_unknown_200_and_keeps_valid_alternative(self):
        class Response:
            headers = {}
            url = "https://example.test/video"
            def __init__(self, data): self.data = data
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, size): return self.data[:size]
        class Downloader:
            def urlopen(self, request):
                return Response(b"Access denied" if "bad" in request.url else b"0000ftypisom")
        bad = {"url": "https://example.test/bad", "protocol": "https"}
        good = {"url": "https://example.test/good", "protocol": "https"}
        with self.assertRaisesRegex(ValueError, "supported media"):
            media.normalize_generic_formats(Downloader(), {"extractor_key": "Generic", "formats": [bad]})
        result = media.normalize_generic_formats(Downloader(), {"extractor_key": "Generic", "formats": [good, bad]})
        self.assertEqual(result["formats"], [{**good, "ext": "mp4"}])


if __name__ == "__main__":
    unittest.main()
