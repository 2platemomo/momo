import asyncio
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import FastAPI

import guardian as module


class GuardianTests(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        self.guard = module.Guardian(clock=lambda: self.now, wall=lambda: self.now)
        self.env = patch.dict(os.environ, {"MOMO_GUARDIAN_ENABLED": "true", "MOMO_GUARDIAN_KEY": "x" * 32,
                                          "MOMO_GUARDIAN_AI_ENABLED": "false"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_incident_dedup_recovery_and_circuit(self):
        for _ in range(8):
            self.guard.record("inspect", "network", 700, "miss")
        snapshot = self.guard.overview()
        self.assertEqual(len(snapshot["incidents"]), 1)
        self.assertTrue(self.guard.circuit_open("inspect"))
        self.assertEqual(snapshot["components"]["inspect"]["outcomes"]["network"], 8)
        self.assertEqual(snapshot["components"]["inspect"]["p50UpperMs"], 1000)
        self.guard.record("inspect", "success", 20, "hit")
        self.assertFalse(self.guard.circuit_open("inspect"))
        self.assertIsNotNone(self.guard.overview()["incidents"][0]["resolvedAt"])

    def test_expiry_and_no_untrusted_data(self):
        self.guard.record("https://private.example", "success", 1)
        self.guard.record("inspect", "private filename", 1)
        self.guard.record("inspect", "success", float("nan"))
        self.guard.record("inspect", "success", 10)
        self.now += 3700
        self.assertEqual(self.guard.overview()["components"], {})
        self.assertNotIn("private", str(self.guard.overview()))

    def test_observation_failure_is_isolated(self):
        self.guard.clock = lambda: (_ for _ in ()).throw(RuntimeError("failure"))
        self.guard.record("inspect", "success", 10)
        self.guard.record([], {}, object())
        with patch.dict(os.environ, {"MOMO_GUARDIAN_ENABLED": "false"}):
            self.guard.record("inspect", "success", 10)

    def test_latency_regression_requires_baseline(self):
        for _ in range(12):
            self.guard.record("inspect", "success", 30)
        self.now += 180
        for _ in range(5):
            self.guard.record("inspect", "success", 900)
        self.assertEqual(self.guard.overview()["regressions"][0]["component"], "inspect")

    def test_owner_endpoint_fails_closed(self):
        app = FastAPI()
        app.include_router(module.router)
        async def status(token=""):
            events = []
            headers = [(b"authorization", ("Bearer " + token).encode())] if token else []
            scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET",
                     "scheme": "http", "path": "/api/guardian/overview", "raw_path": b"/api/guardian/overview",
                     "query_string": b"", "headers": headers, "server": ("test", 80), "client": ("test", 123)}
            async def receive():
                return {"type": "http.request", "body": b"", "more_body": False}
            async def send(event):
                events.append(event)
            await app(scope, receive, send)
            return next(event["status"] for event in events if event["type"] == "http.response.start")
        self.assertEqual(asyncio.run(status()), 401)
        self.assertEqual(asyncio.run(status("x" * 32)), 200)
        with patch.dict(os.environ, {"MOMO_GUARDIAN_KEY": "short"}):
            self.assertEqual(asyncio.run(status("short")), 404)
        with patch.dict(os.environ, {"MOMO_GUARDIAN_ENABLED": "false"}):
            self.assertEqual(asyncio.run(status()), 404)

    def test_local_ai_is_opt_in_deduplicated_and_budgeted(self):
        for _ in range(3):
            self.guard.record("inspect", "timeout", 500)
        ident = self.guard.overview()["incidents"][0]["id"]
        with self.assertRaises(ValueError):
            self.guard.analyze(ident, lambda _: "analysis")
        with patch.dict(os.environ, {"MOMO_GUARDIAN_AI_ENABLED": "true", "MOMO_GUARDIAN_AI_MODEL": "local-model"}):
            calls = []
            def generate(facts):
                calls.append(facts)
                return "Check upstream availability."
            self.assertEqual(self.guard.analyze(ident, generate), self.guard.analyze(ident, generate))
            self.assertEqual(len(calls), 1)
            self.assertEqual(set(calls[0]), {"component", "category", "severity", "confidence"})
            for component in ("download", "inspect", "provider"):
                for _ in range(3):
                    self.guard.record(component, "failed", 500)
            for incident in self.guard.overview()["incidents"]:
                self.guard.analyze(incident["id"], generate)
            self.guard.ai_calls = module.AI_CALLS_PER_DAY
            for _ in range(3):
                self.guard.record("health", "failed", 500)
            health_id = self.guard.overview()["incidents"][0]["id"]
            with self.assertRaises(RuntimeError):
                self.guard.analyze(health_id, generate)


class GuardianIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def test_inspection_records_cache_without_url(self):
        import main
        request = SimpleNamespace(state=SimpleNamespace(timing="cache;desc=hit"))
        with patch.object(main, "_inspect_media", new=AsyncMock(return_value={"ok": True})), \
             patch.object(main.guardian, "record") as record:
            await main.inspect_media(main.InspectRequest(url="https://example.org/test"), request, None)
        self.assertEqual(record.call_args.args[0:2], ("inspect", "success"))
        self.assertEqual(record.call_args.args[3], "hit")
        self.assertNotIn("example.org", str(record.call_args))



if __name__ == "__main__":
    unittest.main()
