"""Local adversarial regression tests for request and manifest boundaries."""
import concurrent.futures
from collections import deque
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from starlette.requests import Request

import main
import media_pipeline


def request(forwarded=None):
    headers = [] if forwarded is None else [(b"x-forwarded-for", forwarded.encode())]
    return Request({"type": "http", "headers": headers, "client": ("192.0.2.4", 1234)})


class ShieldTests(unittest.TestCase):
    def test_forwarded_spoof_cannot_change_rightmost_identity(self):
        with patch.object(main, "TRUST_PROXY_HEADERS", True):
            self.assertEqual(main._client_ip(request("1.1.1.1, 8.8.8.8")), "8.8.8.8")
            self.assertEqual(main._client_ip(request("9.9.9.9, 8.8.8.8")), "8.8.8.8")
            self.assertEqual(main._client_ip(request("8.8.8.8, invalid")), "192.0.2.4")
            self.assertEqual(main._client_ip(request("2001:4860:4860::8888")), "2001:4860:4860::8888")

    def test_untrusted_headers_are_ignored(self):
        with patch.object(main, "TRUST_PROXY_HEADERS", False):
            self.assertEqual(main._client_ip(request("8.8.8.8")), "192.0.2.4")

    def test_client_and_global_limits_expire(self):
        with patch.multiple(main, RATE_LIMIT_PER_MIN=2, GLOBAL_RATE_LIMIT_PER_MIN=3,
                            _rate_buckets={}, _global_rate_bucket=deque()):
            self.assertTrue(main._check_rate_limit("a", now=100))
            self.assertTrue(main._check_rate_limit("a", now=101))
            self.assertFalse(main._check_rate_limit("a", now=102))
            self.assertTrue(main._check_rate_limit("b", now=103))
            self.assertFalse(main._check_rate_limit("c", now=104))
            self.assertTrue(main._check_rate_limit("c", now=164))

    def test_concurrent_requests_cannot_exceed_global_limit(self):
        with patch.multiple(main, RATE_LIMIT_PER_MIN=100, GLOBAL_RATE_LIMIT_PER_MIN=7,
                            _rate_buckets={}, _global_rate_bucket=deque()):
            with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
                accepted = list(pool.map(lambda n: main._check_rate_limit(str(n)), range(100)))
            self.assertEqual(sum(accepted), 7)

    def test_feed_rejected_before_network(self):
        with patch.object(main, "_check_rate_limit", return_value=False), \
             patch.object(main, "validate_safe_url") as validate:
            with self.assertRaises(HTTPException) as error:
                main.fetch_feed(request(), "http://127.0.0.1/", None)
            self.assertEqual(error.exception.status_code, 429)
            validate.assert_not_called()

    def test_dash_rejects_dtd_even_with_utf16_encoding(self):
        payload = '<?xml version="1.0" encoding="utf-16"?><!DOCTYPE MPD [<!ENTITY x "bad">]><MPD>&x;</MPD>'
        with self.assertRaises(ValueError):
            media_pipeline.parse_safe_dash(payload.encode("utf-16"))

    def test_dash_rejects_protected_and_oversized_manifests(self):
        for body in (b'<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><ContentProtection/></MPD>',
                     b' ' * (media_pipeline.MANIFEST_LIMIT + 1)):
            with self.subTest(length=len(body)), self.assertRaises(ValueError):
                media_pipeline.parse_safe_dash(body)

    def test_dash_accepts_plain_manifest(self):
        self.assertEqual(media_pipeline.parse_safe_dash(b"<MPD><Period/></MPD>").tag, "MPD")


if __name__ == "__main__":
    unittest.main()
