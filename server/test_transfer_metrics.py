import unittest

from transfer_metrics import TransferMeter, format_rate


class TransferMeterTests(unittest.TestCase):
    def test_rate_uses_observed_bytes_and_elapsed_time(self):
        meter = TransferMeter()
        self.assertIsNone(meter.observe(100_000, 10))
        self.assertEqual(meter.observe(1_100_000, 11), 1_000_000)
        self.assertEqual(format_rate(1_000_000), "1.00 MB/s")

    def test_stream_counter_reset_does_not_create_negative_rate(self):
        meter = TransferMeter()
        meter.observe(500_000, 1)
        meter.observe(900_000, 2)
        self.assertEqual(meter.observe(100_000, 3), 250_000)
        self.assertIsNone(format_rate(None))


if __name__ == "__main__":
    unittest.main()
