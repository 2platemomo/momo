import asyncio
import unittest

from request_limits import BodyLimitMiddleware


class RequestLimitTests(unittest.TestCase):
    def run_request(self, chunks, length=None):
        received, sent = [], []
        messages = iter({"type": "http.request", "body": chunk, "more_body": i < len(chunks) - 1}
                        for i, chunk in enumerate(chunks))

        async def receive():
            return next(messages, {"type": "http.disconnect"})

        async def send(message):
            sent.append(message)

        async def app(scope, receive, send):
            received.append((await receive())["body"])

        headers = [] if length is None else [(b"content-length", length)]
        asyncio.run(BodyLimitMiddleware(app, limit=8)({"type": "http", "method": "POST", "headers": headers}, receive, send))
        return received, sent

    def test_replays_valid_chunked_body(self):
        received, sent = self.run_request([b"1234", b"5678"])
        self.assertEqual(received, [b"12345678"])
        self.assertEqual(sent, [])

    def test_rejects_declared_and_streamed_oversize(self):
        for chunks, length in (([b"a"], b"9"), ([b"1234", b"56789"], None), ([b"a"], b"invalid")):
            received, sent = self.run_request(chunks, length)
            self.assertEqual(received, [])
            self.assertEqual(sent[0]["status"], 413)
