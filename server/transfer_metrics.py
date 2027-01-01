"""Bounded observations of bytes reported by the downloader."""
from collections import deque


class TransferMeter:
    def __init__(self):
        self.samples = deque(maxlen=32)
        self.last = 0
        self.transferred = 0
        self.first_at = None
        self.first_count = None
        self.last_at = None

    def observe(self, count, now):
        if count is None or count <= 0:
            return None
        if self.first_at is None:
            self.first_at = now
        # Separate audio/video streams can restart the downloader's byte counter.
        self.transferred += count - self.last if count >= self.last else count
        self.last = count
        if self.first_count is None:
            self.first_count = self.transferred
        if not self.samples or self.transferred > self.samples[-1][1]:
            self.last_at = now
        self.samples.append((now, self.transferred))
        while len(self.samples) > 2 and now - self.samples[0][0] > 3:
            self.samples.popleft()
        elapsed = now - self.samples[0][0]
        if elapsed < 0.15:
            return None
        return (self.transferred - self.samples[0][1]) / elapsed


def format_rate(bytes_per_second):
    return f"{bytes_per_second / 1_000_000:.2f} MB/s" if bytes_per_second is not None else None
