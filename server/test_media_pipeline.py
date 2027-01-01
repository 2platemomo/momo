import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import media_pipeline
import network_guard
import public_cache


class MediaPipelineTests(unittest.TestCase):
    def test_prefixes(self):
        samples = {
            b'\xef\xbb\xbf #EXTM3U\n#EXT-X-STREAM-INF': 'hls',
            b'<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011">': 'dash',
            b'<!DOCTYPE html><html>': 'html',
            b'<html>Access denied': 'html',
            b'\x00\x00\x00\x18ftypisom': 'media',
            b'\x1aE\xdf\xa3webm': 'media',
            b'ID3\x04\x00\x00\x00\x00\x00\x00': 'media',
            b'fLaCabc': 'media',
            b'OggSOpusHead': 'media',
            b'RIFFxxxxWAVE': 'media',
            b'unknown': 'unknown',
            b'': 'unknown',
        }
        for prefix, expected in samples.items():
            with self.subTest(expected=expected, prefix=prefix):
                self.assertEqual(media_pipeline.classify_prefix(prefix), expected)

    def test_manifest_and_html_cannot_be_validated_as_mp4(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'fake.mp4'
            for data in (b'#EXTM3U\n#EXT-X-STREAM-INF', b'<html>denied</html>', b'garbage'):
                path.write_bytes(data)
                ok, error = media_pipeline.validate_output(path, 'mp4', 'video')
                self.assertFalse(ok)
                self.assertIn('non-media', error)

    def test_container_mismatch_is_rejected_before_ffprobe(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'fake.mp4'
            path.write_bytes(b'\x1aE\xdf\xa3webm')
            self.assertFalse(media_pipeline.validate_output(path, 'mp4', 'video')[0])

    def test_unavailable_probe_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(media_pipeline.shutil, 'which', return_value=None):
            path = Path(directory) / 'file.mp4'
            path.write_bytes(b'\x00\x00\x00\x18ftypisom')
            self.assertIn('ffprobe', media_pipeline.validate_output(path, 'mp4', 'video')[1])

    def test_persistent_cache_is_scoped_and_redacted(self):
        data = {'id': 'abc', 'title': 'Example', 'availability': 'public', 'thumbnail': 'https://secret.test/image?token=secret',
                'webpage_url': 'https://secret.test/page?token=secret',
                'formats': [{'format_id': '1', 'ext': 'mp4', 'url': 'https://secret.test/file?token=secret',
                             'http_headers': {'Authorization': 'secret'}}]}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'cache.sqlite3'
            key = public_cache.key_for('session-a', 'https://example.test/video')
            public_cache.write(path, key, data)
            result = public_cache.read(path, key)
            self.assertEqual(result['title'], 'Example')
            self.assertNotIn('secret', json.dumps(result))
            self.assertNotIn(b'secret', path.read_bytes())
            self.assertIsNone(public_cache.read(path, public_cache.key_for('session-b', 'https://example.test/video')))
            with patch.object(public_cache.time, 'time', return_value=10**12):
                self.assertIsNone(public_cache.read(path, key))

    def test_live_and_empty_session_are_not_persisted(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'cache.sqlite3'
            self.assertIsNone(public_cache.key_for('', 'https://example.test'))
            public_cache.write(path, 'key', {'is_live': True, 'formats': [{'ext': 'mp4'}]})
            self.assertFalse(path.exists())

    def test_private_metadata_is_never_persisted_and_expired_rows_are_purged(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'cache.sqlite3'
            key = public_cache.key_for('session', 'https://example.test/video')
            public_cache.write(path, key, {'availability': 'private', 'formats': [{'ext': 'mp4'}]})
            self.assertFalse(path.exists())
            public_cache.write(path, key, {'availability': 'public', 'formats': [{'ext': 'mp4'}]})
            with patch.object(public_cache.time, 'time', return_value=10**12):
                public_cache.purge(path)
                self.assertIsNone(public_cache.read(path, key))

    def test_unguarded_network_handlers_are_removed(self):
        class Director:
            handlers = {'Requests': object(), 'CurlCFFI': object(), 'Websockets': object()}
        class Downloader:
            _request_director = Director()
        network_guard.restrict_yt_dlp(Downloader())
        self.assertEqual(set(Director.handlers), {'Requests'})


if __name__ == '__main__':
    unittest.main()
