"""Bounded public HTML metadata fallback for direct, unprotected video files."""
import json
import http.client
import time
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler
from network_guard import PublicHTTPHandler, PublicHTTPSHandler
from media_pipeline import detected_container

PAGE_LIMIT = 524288
MIMES = {"video/mp4": "mp4", "video/webm": "webm", "video/x-matroska": "mkv",
         "video/x-flv": "flv", "video/x-msvideo": "avi", "video/mp2t": "ts"}
EXTS = frozenset(MIMES.values())


def valid_url(url):
    try:
        parts = urlsplit(url)
        return (parts.scheme in ("http", "https") and bool(parts.hostname)
                and not parts.username and not parts.password and parts.port in (None, 80, 443))
    except ValueError:
        return False


class SafeRedirect(HTTPRedirectHandler):
    max_redirections = 3
    max_repeats = 2

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not valid_url(newurl):
            raise ValueError("Invalid redirect destination.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class MetadataHTML(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.scripts = []
        self.meta = {}
        self.collect = False
        self.parts = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == "script" and (values.get("type") or "").lower() == "application/ld+json":
            self.collect = len(self.scripts) < 16
            self.parts = []
        if tag == "meta":
            key = (values.get("property") or values.get("name") or "").lower()
            if key in ("og:video", "og:video:url", "og:video:secure_url", "og:video:type", "og:title"):
                self.meta.setdefault(key, values.get("content") or "")

    def handle_data(self, data):
        if self.collect:
            self.parts.append(data)

    def handle_endtag(self, tag):
        if tag == "script" and self.collect:
            self.scripts.append("".join(self.parts))
            self.collect = False
            self.parts = []


def candidates(html, page):
    parser = MetadataHTML()
    parser.feed(html)
    found = []
    restricted = False

    def add(raw, mime, title, *, allow_untagged=False):
        if not isinstance(raw, str) or not raw.strip() or len(found) >= 3:
            return
        url = urljoin(page, raw.strip())
        media_type = mime.lower().split(";")[0].strip() if isinstance(mime, str) else ""
        ext = MIMES.get(media_type)
        if not ext and allow_untagged and not media_type:
            path_ext = urlsplit(url).path.rsplit("/", 1)[-1].rsplit(".", 1)
            if len(path_ext) == 2 and path_ext[1].lower() in EXTS:
                ext = path_ext[1].lower()
            else:
                # Some Open Graph publishers expose an opaque media URL and
                # omit its MIME type. The bounded Range probe below must then
                # prove the response is a supported video container.
                ext = None
        if valid_url(url) and (ext in EXTS or ext is None and allow_untagged and not media_type):
            if all(x[0] != url for x in found):
                found.append((url, ext, str(title or "")[:200]))

    def walk(node, depth=0):
        nonlocal restricted
        if depth > 6:
            return
        if isinstance(node, list):
            for part in node[:32]:
                walk(part, depth + 1)
        elif isinstance(node, dict):
            types = node.get("@type", [])
            types = [types] if isinstance(types, str) else types
            if not isinstance(types, list):
                return
            if "VideoObject" in types:
                if (node.get("isAccessibleForFree") in (False, "False", "false")
                        or any(node.get(k) for k in ("has_drm", "drm", "contentProtection", "requiresSubscription"))):
                    restricted = True
                    return
                add(node.get("contentUrl"), node.get("encodingFormat") or node.get("contentType"), node.get("name"))
                enc = node.get("encoding") or node.get("associatedMedia") or []
                for item in (enc if isinstance(enc, list) else [enc])[:8]:
                    if isinstance(item, dict):
                        add(item.get("contentUrl"), item.get("encodingFormat") or item.get("contentType"), node.get("name"))
            if "@graph" in node:
                walk(node["@graph"], depth + 1)

    for script in parser.scripts:
        try:
            walk(json.loads(script))
        except (ValueError, RecursionError):
            continue
    if restricted:
        return []
    meta = parser.meta
    explicit_url = meta.get("og:video:secure_url") or meta.get("og:video:url")
    if explicit_url:
        add(explicit_url, meta.get("og:video:type"), meta.get("og:title"), allow_untagged=True)
    else:
        add(meta.get("og:video"), meta.get("og:video:type"), meta.get("og:title"))
    return found


def extract_native(page, *, opener=None, document=None):
    """Return yt-dlp-compatible info only for explicitly typed, verified direct video."""
    if not valid_url(page):
        return None
    opener = opener or build_opener(ProxyHandler({}), PublicHTTPHandler(), PublicHTTPSHandler(), SafeRedirect())
    parsed = urlsplit(page)
    headers = {"User-Agent": "MOMO/2.0.0", "Referer": f"{parsed.scheme}://{parsed.netloc}/"}
    deadline = time.monotonic() + 7
    def remaining():
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError("Native extraction timed out.")
        return min(3, seconds)
    def read_bounded(response, limit):
        data = bytearray()
        while len(data) <= limit:
            remaining()
            chunk = response.read(min(16384, limit + 1 - len(data)))
            if not chunk:
                break
            data.extend(chunk)
        return bytes(data)
    try:
        if document is not None:
            body, final_page = document
            if not valid_url(final_page):
                return None
        else:
            with opener.open(Request(page, headers=headers), timeout=remaining()) as response:
                final_page = response.geturl()
                if not valid_url(final_page) or "html" not in response.headers.get("Content-Type", "").lower():
                    return None
                body = read_bounded(response, PAGE_LIMIT)
        if len(body) > PAGE_LIMIT:
            return None
        options = candidates(body.decode("utf-8", errors="replace"), final_page)
        for url, ext, title in options[:2]:
            try:
                probe_headers = {**headers, "Range": "bytes=0-4095"}
                with opener.open(Request(url, headers=probe_headers), timeout=remaining()) as response:
                    if not valid_url(response.geturl()):
                        continue
                    prefix = response.read(4096)
                    actual = detected_container(prefix)
                    if actual not in EXTS or (ext is not None and actual != ext) or (actual in ("mp4", "mkv", "webm") and
                                         any(marker in prefix for marker in (b"pssh", b"encv", b"enca", b"sinf"))):
                        continue
                    length = response.headers.get("Content-Range", "").rsplit("/", 1)[-1]
                    if not length.isdigit():
                        length = response.headers.get("Content-Length", "")
                        if response.status == 206:
                            length = ""
                    media_url = response.geturl()
                import hashlib
                fmt = {"format_id": actual, "url": media_url, "ext": actual, "protocol": urlsplit(media_url).scheme,
                       "http_headers": headers, "vcodec": "unknown", "acodec": "unknown"}
                if length.isdigit():
                    fmt["filesize"] = int(length)
                return {"id": hashlib.sha256(final_page.encode()).hexdigest()[:16],
                        "title": title or "Video", "webpage_url": final_page,
                        "extractor": "momo-native", "extractor_key": "MomoNative",
                        "formats": [fmt], "availability": "unknown"}
            except (OSError, ValueError):
                continue
    except (OSError, ValueError, RecursionError):
        return None
    return None


def is_unresolved_generic(info):
    """GenericIE can return the HTML page itself as an unknown video."""
    return (str(info.get("extractor_key", "")).lower() == "generic"
            and not info.get("formats") and not info.get("entries")
            and str(info.get("ext") or "").lower() in {"", "unknown_video", "html", "htm"})


def drop_unused_cookies(info, *, opener=None):
    """Allow reuse of a single public direct format only after a cookie-free HEAD."""
    formats = info.get("formats")
    if (str(info.get("extractor_key", "")).lower() != "generic"
            or info.get("is_live") or info.get("has_drm")
            or not isinstance(formats, list) or len(formats) != 1):
        return info
    fmt = formats[0]
    if not isinstance(fmt, dict) or not (info.get("cookies") or fmt.get("cookies")):
        return info
    url = fmt.get("url")
    if not isinstance(url, str) or not valid_url(url):
        return info
    headers = {}
    allowed = {"user-agent", "referer", "accept", "accept-language"}
    for source in (info.get("http_headers") or {}, fmt.get("http_headers") or {}):
        if not isinstance(source, dict) or any(str(k).lower() in {"authorization", "cookie", "proxy-authorization"} for k in source):
            return info
        headers.update({k: v for k, v in source.items() if str(k).lower() in allowed and isinstance(v, str)})
    opener = opener or build_opener(ProxyHandler({}), PublicHTTPHandler(), PublicHTTPSHandler(), SafeRedirect())
    try:
        with opener.open(Request(url, headers=headers, method="HEAD"), timeout=3) as response:
            mime = response.headers.get("Content-Type", "").lower().split(";")[0].strip()
            if response.status != 200 or not (mime.startswith("video/") or mime == "application/octet-stream"):
                return info
    except (OSError, ValueError, http.client.HTTPException):
        return info
    result = {**info, "formats": [{k: v for k, v in fmt.items() if k != "cookies"}]}
    result.pop("cookies", None)
    return result
