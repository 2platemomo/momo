"""Independent, opt-in health monitor. Emits sanitized JSON lines to stdout."""
import argparse
import ipaddress
import json
import time
import urllib.error
import urllib.parse
import urllib.request

from network_guard import PublicHTTPSHandler


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise ValueError("Redirect rejected")


def endpoint(origin, component, local=False):
    parsed = urllib.parse.urlsplit(origin)
    host = parsed.hostname or ""
    try:
        loopback = ipaddress.ip_address(host).is_loopback
    except ValueError:
        loopback = False
    if (not host or parsed.username or parsed.password or parsed.query or parsed.fragment
            or parsed.path not in {"", "/"} or parsed.scheme != "https" and not (local and loopback and parsed.scheme == "http")):
        raise ValueError("Use an HTTPS origin or an explicitly enabled loopback origin.")
    if loopback and not local:
        raise ValueError("Loopback requires --local.")
    return origin.rstrip("/") + ("/ready" if component == "api" else "/")


def probe(url, component, local=False):
    started = time.monotonic()
    handlers = [urllib.request.ProxyHandler({}), NoRedirect()]
    if not local or url.startswith("https:"):
        handlers.append(PublicHTTPSHandler())
    opener = urllib.request.build_opener(*handlers)
    request = urllib.request.Request(url, headers={"User-Agent": "MOMO-Guardian/2.0.0"})
    try:
        with opener.open(request, timeout=8) as response:
            ok = response.status == 204 if component == "api" else (
                response.status == 200 and response.headers.get_content_type() == "text/html")
            category = "success" if ok else "unexpected_response"
    except urllib.error.HTTPError as exc:
        category = ("restricted" if exc.code in (401, 403) else "rate_limited" if exc.code == 429
                    else "unavailable" if exc.code >= 500 else "http_error")
    except (TimeoutError, urllib.error.URLError, OSError, ValueError):
        category = "network"
    return {"component": component, "category": category, "latencyMs": round((time.monotonic() - started) * 1000)}


class Incidents:
    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.counts = {}
        self.active = set()
        self.open_until = {}

    def should_probe(self, component):
        return self.clock() >= self.open_until.get(component, 0)

    def observe(self, result):
        component = result["component"]
        if result["category"] == "success":
            self.counts[component] = 0
            self.open_until.pop(component, None)
            if component in self.active:
                self.active.remove(component)
                return {"event": "recovered", "component": component}
        else:
            self.counts[component] = self.counts.get(component, 0) + 1
            if self.counts[component] >= 5 and self.should_probe(component):
                self.open_until[component] = self.clock() + 300
                return {"event": "circuit_open", "component": component, "retryAfterSeconds": 300}
            if self.counts[component] >= 3 and component not in self.active:
                self.active.add(component)
                return {"event": "incident", "component": component, "category": result["category"],
                        "severity": "warning", "recommendation": "Check service health and hosting logs."}
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--site")
    parser.add_argument("--api")
    parser.add_argument("--local", action="store_true")
    parser.add_argument("--interval", type=int, help="Repeat every N seconds, minimum 60")
    args = parser.parse_args()
    if not (args.site or args.api) or args.interval is not None and args.interval < 60:
        parser.error("Specify an origin and an interval of at least 60 seconds if repeating.")
    try:
        targets = [(kind, endpoint(origin, kind, args.local)) for kind, origin in
                   (("site", args.site), ("api", args.api)) if origin]
    except ValueError as exc:
        parser.error(str(exc))
    incidents = Incidents()
    while True:
        healthy = True
        for kind, url in targets:
            if not incidents.should_probe(kind):
                healthy = False
                continue
            result = probe(url, kind, args.local)
            healthy &= result["category"] == "success"
            print(json.dumps({"timestamp": int(time.time()), "event": "probe", **result}), flush=True)
            event = incidents.observe(result)
            if event:
                print(json.dumps({"timestamp": int(time.time()), **event}), flush=True)
        if args.interval is None:
            return 0 if healthy else 1
        time.sleep(args.interval)


if __name__ == "__main__":
    raise SystemExit(main())
