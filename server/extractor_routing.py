"""Small, bounded cache for successful yt-dlp extractor selections."""

from collections import OrderedDict
from urllib.parse import urlsplit


# Fast path for YouTube links. A suitability check still gates the shortcut,
# and unsupported URL forms use yt-dlp's normal ordered extractor scan.
_KNOWN_HOST_ROUTES = (
    ("youtube.com", "Youtube"),
    ("youtu.be", "Youtube"),
)


class ExtractorRouteCache:
    """Cache a successful extractor per host and validate it against each URL.

    This only avoids yt-dlp's local linear extractor scan. It never caches media
    URLs or metadata, and callers still use yt-dlp's extractor suitability check.
    """

    def __init__(self, capacity: int = 128):
        if capacity < 1:
            raise ValueError("capacity must be positive")
        self.capacity = capacity
        self._routes: OrderedDict[str, str] = OrderedDict()

    @staticmethod
    def _host(url: str) -> str:
        return (urlsplit(url).hostname or "").lower().rstrip(".")

    def get(self, url: str, is_suitable) -> str | None:
        host = self._host(url)
        key = self._routes.get(host)
        if key is None:
            return None
        try:
            suitable = bool(is_suitable(key, url))
        except Exception:
            suitable = False
        if not suitable:
            self._routes.pop(host, None)
            return None
        self._routes.move_to_end(host)
        return key

    @staticmethod
    def known_route(url: str, is_suitable) -> str | None:
        host = ExtractorRouteCache._host(url)
        for domain, key in _KNOWN_HOST_ROUTES:
            if host == domain or host.endswith("." + domain):
                try:
                    return key if is_suitable(key, url) else None
                except Exception:
                    return None
        return None

    def select(self, url: str, is_suitable) -> str | None:
        return self.known_route(url, is_suitable) or self.get(url, is_suitable)

    def remember(self, url: str, extractor_key: str) -> None:
        host = self._host(url)
        key = extractor_key.strip()
        if not host or not key or key.lower() == "generic":
            return
        self._routes[host] = key
        self._routes.move_to_end(host)
        while len(self._routes) > self.capacity:
            self._routes.popitem(last=False)

    def forget(self, url: str) -> None:
        self._routes.pop(self._host(url), None)


__all__ = ["ExtractorRouteCache"]
