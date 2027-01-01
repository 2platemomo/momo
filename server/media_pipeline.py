"""Content classification and bounded local output validation."""
from pathlib import Path
import json
import shutil
import subprocess
from urllib.parse import urljoin

MANIFEST_LIMIT = 1_048_576


def detected_container(data: bytes) -> str | None:
    if len(data) >= 8 and data[4:8] in (b"ftyp", b"moov", b"mdat", b"free", b"wide"):
        return "m4a" if data[8:12] in (b"M4A ", b"M4B ") else "mp4"
    if data.startswith(b"\x1aE\xdf\xa3"):
        return "webm" if b"webm" in data[:256].lower() else "mkv"
    if data.startswith(b"fLaC"):
        return "flac"
    if data.startswith(b"OggS"):
        return "opus" if b"OpusHead" in data[:256] else "ogg"
    if data.startswith(b"RIFF") and data[8:12] == b"WAVE":
        return "wav"
    if data.startswith(b"RIFF") and data[8:12] == b"AVI ":
        return "avi"
    if data.startswith(b"FORM") and data[8:12] in (b"AIFF", b"AIFC"):
        return "aiff"
    if len(data) >= 9 and data[:3] == b"FLV" and data[3] == 1 and data[4] & ~5 == 0:
        return "flv"
    if len(data) >= 377 and data[0] == data[188] == data[376] == 0x47:
        return "ts"
    if len(data) >= 389 and data[4] == data[196] == data[388] == 0x47:
        return "m2ts"
    if len(data) >= 10 and data[:3] == b"ID3" and data[3] in (2, 3, 4) and not any(b & 128 for b in data[6:10]):
        return "mp3"
    if len(data) >= 7 and data[0] == 0xff and data[1] & 0xf6 == 0xf0:
        # ADTS has a reserved sampling-frequency index and a minimum frame size.
        frequency = (data[2] >> 2) & 15
        frame_length = ((data[3] & 3) << 11) | (data[4] << 3) | (data[5] >> 5)
        if frequency < 13 and frame_length >= (7 if data[1] & 1 else 9):
            return "aac"
    if len(data) >= 4 and data[0] == 0xff and data[1] & 0xe0 == 0xe0:
        version, layer = (data[1] >> 3) & 3, (data[1] >> 1) & 3
        bitrate, frequency = (data[2] >> 4) & 15, (data[2] >> 2) & 3
        if version != 1 and layer and bitrate not in (0, 15) and frequency != 3:
            return "mp3"
    return None


def classify_prefix(data: bytes) -> str:
    prefix = data.lstrip(b"\xef\xbb\xbf \t\r\n")
    low = prefix[:512].lower()
    if prefix.startswith(b"#EXTM3U"):
        return "hls"
    if b"<mpd" in low and (low.startswith(b"<") or low.startswith(b"<?xml")):
        return "dash"
    if low.startswith((b"<!doctype html", b"<html", b"<head", b"<body")):
        return "html"
    if detected_container(data):
        return "media"
    return "unknown"


def validate_output(path: Path, container: str, kind: str) -> tuple[bool, str]:
    """Never let ffprobe interpret a remote playlist as a local media file."""
    try:
        with path.open("rb") as stream:
            prefix = stream.read(4096)
        if classify_prefix(prefix) != "media":
            return False, "The source returned a manifest or non-media response."
        expected = {
            "mp4": (b"ftyp", b"moov", b"mdat", b"free", b"wide"),
            "m4a": (b"ftyp", b"moov", b"mdat", b"free", b"wide"),
            "webm": (b"\x1aE\xdf\xa3",), "mkv": (b"\x1aE\xdf\xa3",),
            "mp3": (b"ID3", b"\xff"), "flac": (b"fLaC",),
            "opus": (b"OggS",), "wav": (b"RIFF",),
        }.get(container, ())
        signature = prefix[4:8] if container in ("mp4", "m4a") else prefix
        if not expected or not any(signature.startswith(value) for value in expected):
            return False, "The downloaded file does not match the requested container."
        probe = shutil.which("ffprobe")
        if not probe:
            return False, "Media validation requires ffprobe on the server."
        result = subprocess.run(
            [probe, "-v", "error", "-protocol_whitelist", "file", "-max_streams", "64",
             "-show_entries", "format=format_name,duration:stream=codec_type,codec_name",
             "-of", "json", str(path.resolve())],
            capture_output=True, timeout=30, check=False,
        )
        if result.returncode or len(result.stdout) > 65536:
            return False, "The downloaded media could not be validated."
        streams = json.loads(result.stdout).get("streams", [])
        if not any(stream.get("codec_type") == kind and stream.get("codec_name") for stream in streams):
            return False, f"The downloaded file has no valid {kind} stream."
        if container == "mp3" and not any(s.get("codec_type") == "audio" and s.get("codec_name") == "mp3" for s in streams):
            return False, "The output audio codec is not MP3."
        decoder = shutil.which("ffmpeg")
        if not decoder:
            return False, "Media validation requires ffmpeg on the server."
        sample = subprocess.run(
            [decoder, "-v", "error", "-xerror", "-protocol_whitelist", "file", "-max_streams", "64",
             "-threads", "1", "-i", str(path.resolve()), "-map", "0:v?", "-map", "0:a?",
             *([] if kind == "audio" else ["-t", "2"]), "-f", "null", "-"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180 if kind == "audio" else 30, check=False,
        )
        if sample.returncode:
            return False, "The downloaded media could not be decoded."
        return True, ""
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return False, "The downloaded media could not be validated."


def parse_safe_dash(body: bytes):
    """Reject XML declarations that can resolve entities or reference protected media."""
    from defusedxml.ElementTree import fromstring
    if len(body) > MANIFEST_LIMIT or b"CONTENTPROTECTION" in body.upper():
        raise ValueError("Unsafe DASH manifest.")
    root = fromstring(body, forbid_dtd=True, forbid_entities=True, forbid_external=True)
    if any(str(node.tag).rsplit("}", 1)[-1].lower() == "contentprotection" for node in root.iter()):
        raise ValueError("Protected DASH media is not supported.")
    return root


def normalize_generic_formats(ydl, info: dict) -> dict:
    """Resolve mislabeled HLS/DASH for generic extractors using bounded requests."""
    from yt_dlp.extractor.common import InfoExtractor
    from yt_dlp.networking import Request
    from yt_dlp.networking.exceptions import RequestError

    if str(info.get("extractor_key", "")).lower() not in ("generic", "html5mediaembed"):
        return info
    formats = info.get("formats") or []
    if not formats:
        return info
    replacement = []
    failure = "No publicly accessible media streams were found."
    checked = 0
    seen = set()
    for fmt in reversed(formats):
        if fmt.get("has_drm"):
            continue
        url = fmt.get("url", "")
        if fmt.get("protocol") not in ("http", "https"):
            if fmt.get("protocol") in ("m3u8_native", "m3u8", "http_dash_segments"):
                replacement.append([fmt])
            continue
        if checked >= 4 or not isinstance(url, str) or not url.startswith(("http://", "https://")):
            continue
        if url in seen:
            continue
        seen.add(url)
        checked += 1
        headers = {**(fmt.get("http_headers") or {}), "Range": f"bytes=0-{MANIFEST_LIMIT - 1}"}
        try:
            with ydl.urlopen(Request(url, headers=headers)) as response:
                prefix = response.read(4096)
                kind = classify_prefix(prefix)
                manifest_url = response.url
                if kind in ("hls", "dash"):
                    content_range = response.headers.get("Content-Range", "")
                    if "/" in content_range and content_range.rsplit("/", 1)[1].isdigit():
                        if int(content_range.rsplit("/", 1)[1]) > MANIFEST_LIMIT:
                            raise ValueError("Media manifest exceeds the supported size.")
                    body = prefix + response.read(MANIFEST_LIMIT + 1 - len(prefix))
                    if len(body) > MANIFEST_LIMIT:
                        raise ValueError("Media manifest exceeds the supported size.")
                else:
                    body = b""
        except (RequestError, OSError):
            continue
        if kind == "hls":
            if b"SAMPLE-AES" in body.upper() or b"SKD://" in body.upper() or b"KEYFORMAT=" in body.upper():
                failure = "Protected media is not supported."
                continue
            ie = InfoExtractor(ydl)
            parsed, _ = ie._parse_m3u8_formats_and_subtitles(
                body.decode("utf-8-sig"), manifest_url, ext="mp4", entry_protocol="m3u8_native",
                headers=fmt.get("http_headers") or {}, video_id=str(info.get("id", "media")),
            )
            if not parsed:
                raise ValueError("The HLS manifest contains no supported streams.")
            replacement.append(parsed)
        elif kind == "dash":
            root = parse_safe_dash(body)
            parsed, _ = InfoExtractor(ydl)._parse_mpd_formats_and_subtitles(
                root, mpd_url=manifest_url,
                mpd_base_url=urljoin(manifest_url, "."),
            )
            if not parsed:
                raise ValueError("The DASH manifest contains no supported streams.")
            replacement.append(parsed)
        elif kind == "html":
            failure = "The media URL returned an HTML page."
            continue
        elif kind == "media":
            actual = detected_container(prefix)
            replacement.append([{**fmt, "ext": actual}])
        else:
            failure = "The source did not return a supported media stream."
    if not replacement:
        raise ValueError(failure)
    return {**info, "formats": [fmt for group in reversed(replacement) for fmt in group]}
