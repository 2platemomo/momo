import socket
import unittest

import diagnostics
import network_guard
import media_pipeline


class V2Tests(unittest.TestCase):
    def test_mixed_dns_only_connects_to_public_addresses(self):
        def record(ip):
            return (socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443))
        self.assertEqual(network_guard.public_records([record("127.0.0.1"), record("8.8.8.8")]), [record("8.8.8.8")])
        for ip in ("127.0.0.1", "169.254.169.254", "10.0.0.1", "224.0.0.1"):
            with self.assertRaises(OSError):
                network_guard.public_records([record(ip)])

    def test_diagnostics_never_return_untrusted_text(self):
        code, message, _ = diagnostics.classify_error("HTTP Error 403 https://example.test/?token=secret")
        self.assertEqual(code, "access_denied")
        self.assertNotIn("secret", message)
        self.assertEqual(diagnostics.classify_error("SAMPLE-AES protected media")[0], "protected")







    def test_generic_checks_best_candidates_and_skips_denied(self):
        class Response:
            headers = {}
            url = "https://example.test/video"
            def __init__(self, data): self.data = data
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def read(self, n): return self.data[:n]
        class Downloader:
            def urlopen(self, request):
                if "denied" in request.url: raise OSError("denied")
                return Response(b"0000ftypisom")
        formats = [{"url": "https://example.test/low", "protocol": "https", "height": 360},
                   {"url": "https://example.test/high", "protocol": "https", "height": 720},
                   {"url": "https://example.test/denied", "protocol": "https", "height": 1080}]
        result = media_pipeline.normalize_generic_formats(Downloader(), {"extractor_key": "Generic", "formats": formats})
        self.assertEqual([f["height"] for f in result["formats"]], [360, 720])


if __name__ == "__main__":
    unittest.main()
