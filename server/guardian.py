"""Optional, bounded in-process diagnostics. Never accepts URLs, titles or log text."""
from collections import Counter, deque
import hmac
import json
import math
import os
import re
import shutil
import threading
import time
import urllib.error
import urllib.request

try:
    import resource
except ImportError:  # Windows
    resource = None

from fastapi import APIRouter, Depends, Header, HTTPException, Response


COMPONENTS = frozenset({"inspect", "download", "provider", "health"})
OUTCOMES = frozenset({"success", "failed", "network", "timeout", "unavailable", "rate_limited",
                      "restricted", "unsupported", "cancelled"})
TRANSIENT = frozenset({"failed", "network", "timeout", "unavailable", "rate_limited"})
BUCKETS_MS = (10, 50, 100, 250, 500, 1000, 2000, 5000, 15000, 60000)
WINDOW_SECONDS = 3600
BREAKER_FAILURES = 5
BREAKER_COOLDOWN = 30
AI_CALLS_PER_DAY = 4
AI_MAX_OUTPUT_TOKENS = 256


def ai_configured():
    return (os.getenv("MOMO_GUARDIAN_AI_ENABLED", "false").lower() == "true" and
            bool(re.fullmatch(r"[A-Za-z0-9_.:-]{1,80}", os.getenv("MOMO_GUARDIAN_AI_MODEL", ""))))


def enabled():
    return os.getenv("MOMO_GUARDIAN_ENABLED", "true").lower() not in {"false", "0", "off"}


class Guardian:
    def __init__(self, clock=time.monotonic, wall=time.time):
        self.clock, self.wall = clock, wall
        self.started = clock()
        self.cpu_started = time.process_time()
        self.lock = threading.Lock()
        self.buckets = deque(maxlen=60)
        self.incidents = deque(maxlen=100)
        self.active = {}
        self.breakers = {}
        self.sequence = 0
        self.audit = deque(maxlen=100)
        self.ai_day = -1
        self.ai_calls = 0
        self.ai_busy = False
        self.analyses = {}

    def record(self, component, outcome, duration_ms=0, cache=None):
        """Best-effort, bounded observation. Failure cannot interrupt a download."""
        try:
            if not enabled() or component not in COMPONENTS or outcome not in OUTCOMES:
                return
            self._record(component, outcome, duration_ms, cache)
        except Exception:
            # Diagnostics must never affect the operation being observed.
            return

    def _record(self, component, outcome, duration_ms, cache):
        try:
            duration = float(duration_ms)
            if not math.isfinite(duration) or duration < 0:
                return
            now = self.clock()
            minute = int(now // 60)
            with self.lock:
                if not self.buckets or self.buckets[-1][0] != minute:
                    self.buckets.append((minute, {}))
                values = self.buckets[-1][1].setdefault(component, {
                    "outcomes": Counter(), "latency": [0] * (len(BUCKETS_MS) + 1),
                    "cache": Counter()})
                values["outcomes"][outcome] += 1
                index = next((i for i, bound in enumerate(BUCKETS_MS) if duration <= bound), len(BUCKETS_MS))
                values["latency"][index] += 1
                if cache in {"hit", "miss"}:
                    values["cache"][cache] += 1
                breaker = self.breakers.setdefault(component, {"failures": 0, "until": 0.0})
                if outcome in TRANSIENT:
                    breaker["failures"] += 1
                    if breaker["failures"] >= BREAKER_FAILURES and now >= breaker["until"]:
                        breaker["until"] = now + BREAKER_COOLDOWN
                        self.audit.append({"timestamp": int(self.wall()), "component": component, "action": "circuit_opened"})
                    if breaker["failures"] >= 3 and component not in self.active:
                        self.sequence += 1
                        incident = {"id": f"G-{self.sequence:06d}", "timestamp": int(self.wall()),
                                    "component": component, "severity": "warning", "category": outcome,
                                    "recommendation": "Check source availability and retry with backoff.",
                                    "confidence": "observed repeated failures", "resolvedAt": None}
                        self.incidents.append(incident)
                        self.active[component] = incident
                elif outcome == "success":
                    breaker["failures"] = 0
                    if breaker["until"]:
                        self.audit.append({"timestamp": int(self.wall()), "component": component, "action": "circuit_recovered"})
                    breaker["until"] = 0.0
                    incident = self.active.pop(component, None)
                    if incident:
                        incident["resolvedAt"] = int(self.wall())
                elif outcome != "cancelled":
                    breaker["failures"] = 0
        except (TypeError, ValueError, OverflowError):
            return

    def circuit_open(self, component):
        """Advisory gate for optional provider checks only. No download is blocked by default."""
        if not enabled() or component not in COMPONENTS:
            return False
        with self.lock:
            return self.breakers.get(component, {}).get("until", 0) > self.clock()

    def analyze(self, incident_id, generate):
        """Explicit owner action only. Reserve the full budget even on failure."""
        if not enabled() or not ai_configured():
            raise ValueError("Local AI is disabled.")
        with self.lock:
            day = int(self.wall() // 86400)
            if day != self.ai_day:
                self.ai_day, self.ai_calls = day, 0
            if incident_id in self.analyses:
                return self.analyses[incident_id]
            incident = next((i for i in self.incidents if i["id"] == incident_id), None)
            if not incident:
                raise LookupError("Incident not found.")
            if self.ai_busy or self.ai_calls >= AI_CALLS_PER_DAY:
                raise RuntimeError("Local AI budget is exhausted or busy.")
            self.ai_calls += 1
            self.ai_busy = True
            facts = {k: incident[k] for k in ("component", "category", "severity", "confidence")}
        try:
            result = generate(facts)
            if not isinstance(result, str) or not result.strip():
                raise ValueError("Local AI returned no analysis.")
            result = result.strip()[:1000]
            with self.lock:
                if len(self.analyses) >= 100:
                    self.analyses.pop(next(iter(self.analyses)))
                self.analyses[incident_id] = result
                self.audit.append({"timestamp": int(self.wall()), "component": incident["component"], "action": "ai_analysis"})
            return result
        finally:
            with self.lock:
                self.ai_busy = False

    def overview(self):
        now = self.clock()
        try:
            disk_free = shutil.disk_usage(os.getcwd()).free
        except OSError:
            disk_free = None
        peak_memory = None
        if resource is not None:
            peak_memory = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            if os.uname().sysname != "Darwin":
                peak_memory *= 1024
        with self.lock:
            totals = {}
            for minute, data in self.buckets:
                if minute <= int(now // 60) - 60:
                    continue
                for component, values in data.items():
                    row = totals.setdefault(component, {"outcomes": Counter(), "cache": Counter(),
                                                        "latency": [0] * (len(BUCKETS_MS) + 1)})
                    row["outcomes"].update(values["outcomes"])
                    row["cache"].update(values["cache"])
                    row["latency"] = [a + b for a, b in zip(row["latency"], values["latency"])]

            def percentile(hist, fraction):
                count = sum(hist)
                if not count:
                    return None
                target, running = math.ceil(count * fraction), 0
                for bound, n in zip((*BUCKETS_MS, None), hist):
                    running += n
                    if running >= target:
                        return bound  # Overflow bucket has no finite upper bound.
                return None

            components = {name: {"outcomes": dict(row["outcomes"]), "cache": dict(row["cache"]),
                                 "p50UpperMs": percentile(row["latency"], .5),
                                 "p95UpperMs": percentile(row["latency"], .95),
                                 "circuitOpen": self.breakers.get(name, {}).get("until", 0) > now}
                          for name, row in totals.items()}
            regressions = []
            current_minute = int(now // 60)
            for name in COMPONENTS:
                recent, baseline = [0] * (len(BUCKETS_MS) + 1), [0] * (len(BUCKETS_MS) + 1)
                for minute, data in self.buckets:
                    if minute < current_minute - 15 or name not in data:
                        continue
                    target = recent if minute >= current_minute - 1 else baseline
                    target[:] = [a + b for a, b in zip(target, data[name]["latency"])]
                a, b = percentile(recent, .5), percentile(baseline, .5)
                if sum(recent) >= 5 and sum(baseline) >= 10 and a and b and a >= 250 and a >= 3 * b:
                    regressions.append({"component": name, "recentP50UpperMs": a, "baselineP50UpperMs": b})
            elapsed = max(0.001, now - self.started)
            return {"enabled": enabled(), "uptimeSeconds": max(0, int(now - self.started)),
                    "windowSeconds": WINDOW_SECONDS, "components": components,
                    "incidents": [dict(i) for i in reversed(self.incidents)],
                    "audit": [dict(a) for a in reversed(self.audit)],
                    "regressions": regressions,
                    "resources": {"processCpuPercentAverage": round((time.process_time() - self.cpu_started) / elapsed * 100, 1),
                                  "peakResidentBytes": peak_memory, "diskFreeBytes": disk_free},
                    "ai": {"enabled": ai_configured(),
                           "calls": self.ai_calls if self.ai_day == int(self.wall() // 86400) else 0,
                           "tokenBudget": AI_CALLS_PER_DAY * AI_MAX_OUTPUT_TOKENS if ai_configured() else 0},
                    "actions": "read-only"}


guardian = Guardian()
router = APIRouter(include_in_schema=False)
_auth_lock = threading.Lock()
_auth_failures = deque(maxlen=30)


def require_owner(authorization: str | None = Header(default=None)):
    key = os.getenv("MOMO_GUARDIAN_KEY", "").strip()
    if not enabled() or len(key) < 32:
        raise HTTPException(status_code=404, detail="Guardian is unavailable.")
    supplied = authorization[7:] if authorization and authorization.startswith("Bearer ") else ""
    if not hmac.compare_digest(supplied.encode(), key.encode()):
        now = time.monotonic()
        with _auth_lock:
            while _auth_failures and _auth_failures[0] <= now - 60:
                _auth_failures.popleft()
            if len(_auth_failures) >= 30:
                raise HTTPException(status_code=429, detail="Try again later.", headers={"Retry-After": "60"})
            _auth_failures.append(now)
        raise HTTPException(status_code=401, detail="Owner authentication required.")


@router.get("/api/guardian/overview")
def guardian_overview(response: Response, _: None = Depends(require_owner)):
    response.headers["Cache-Control"] = "private, no-store"
    return guardian.overview()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("Local AI redirect rejected.")


def _local_analysis(facts):
    # Fixed loopback endpoint, no proxy, redirects, tools, files or credentials.
    prompt = ("Review these sanitized service incident facts. Give short diagnostic suggestions "
              "for a human operator. Do not include commands or secrets. Facts: " + json.dumps(facts))
    body = json.dumps({"model": os.environ["MOMO_GUARDIAN_AI_MODEL"], "prompt": prompt,
                       "stream": False, "keep_alive": 0,
                       "options": {"num_predict": AI_MAX_OUTPUT_TOKENS, "num_ctx": 1024, "num_thread": 2}}).encode()
    request = urllib.request.Request("http://127.0.0.1:11434/api/generate", data=body,
                                     headers={"Content-Type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    with opener.open(request, timeout=20) as response:
        raw = response.read(8193)
    if len(raw) > 8192:
        raise ValueError("Local AI response exceeded its limit.")
    return json.loads(raw).get("response", "")


@router.post("/api/guardian/incidents/{incident_id}/analysis")
def guardian_analysis(incident_id: str, response: Response, _: None = Depends(require_owner)):
    if not re.fullmatch(r"G-\d{6,12}", incident_id):
        raise HTTPException(status_code=404, detail="Incident not found.")
    try:
        result = guardian.analyze(incident_id, _local_analysis)
    except LookupError:
        raise HTTPException(status_code=404, detail="Incident not found.") from None
    except RuntimeError:
        raise HTTPException(status_code=429, detail="Local AI budget is exhausted or busy.") from None
    except (ValueError, OSError, urllib.error.URLError):
        raise HTTPException(status_code=503, detail="Local AI is unavailable.") from None
    response.headers["Cache-Control"] = "private, no-store"
    return {"incidentId": incident_id, "analysis": result}
