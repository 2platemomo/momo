import unittest

import guardian_probe as probe


class ProbeTests(unittest.TestCase):
    def test_origins_are_restricted(self):
        self.assertEqual(probe.endpoint('https://example.org', 'api'), 'https://example.org/ready')
        self.assertEqual(probe.endpoint('http://127.0.0.1:8766', 'api', True), 'http://127.0.0.1:8766/ready')
        for origin in ('http://example.org', 'https://user@example.org', 'https://example.org/path',
                       'https://example.org/?secret=x', 'http://127.0.0.1:8766'):
            with self.assertRaises(ValueError):
                probe.endpoint(origin, 'api')

    def test_deduplicates_and_recovers(self):
        incidents = probe.Incidents()
        failure = {'component': 'api', 'category': 'network'}
        self.assertIsNone(incidents.observe(failure))
        self.assertIsNone(incidents.observe(failure))
        self.assertEqual(incidents.observe(failure)['event'], 'incident')
        self.assertIsNone(incidents.observe(failure))
        self.assertEqual(incidents.observe({'component': 'api', 'category': 'success'})['event'], 'recovered')

    def test_circuit_reopens_for_one_probe_after_cooldown(self):
        now = [1000]
        incidents = probe.Incidents(clock=lambda: now[0])
        failure = {'component': 'api', 'category': 'network'}
        for _ in range(4):
            incidents.observe(failure)
        self.assertEqual(incidents.observe(failure)['event'], 'circuit_open')
        self.assertFalse(incidents.should_probe('api'))
        self.assertTrue(incidents.should_probe('site'))
        now[0] += 300
        self.assertTrue(incidents.should_probe('api'))
        self.assertEqual(incidents.observe({'component': 'api', 'category': 'success'})['event'], 'recovered')
