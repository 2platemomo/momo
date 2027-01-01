"""Container-local health probe using the configured API credential when needed."""
import json
import os
import urllib.request

key = os.environ.get("MOMO_API_KEY", "").strip()
request = urllib.request.Request("http://127.0.0.1:" + os.environ.get("PORT", "8080") + "/health",
                                 headers={"Authorization": "Bearer " + key} if key else {})
# The health endpoint is fixed to loopback and must not use an environment proxy.
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
with opener.open(request, timeout=3) as response:
    if json.load(response).get("status") != "ok":
        raise SystemExit(1)
