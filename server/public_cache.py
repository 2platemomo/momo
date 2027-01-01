"""Short-lived disk cache for URL-free, session-scoped display metadata."""
import hashlib
import json
import os
from contextlib import closing
from pathlib import Path
import sqlite3
import time

TTL = 60
MAX_ROWS = 256
MAX_BYTES = 4_000_000


def key_for(session: str, url: str) -> str | None:
    if not session:
        return None
    return hashlib.sha256(("momo-display-v1\0" + session + "\0" + url).encode()).hexdigest()


def display_metadata(data: dict) -> dict | None:
    if (data.get("availability") != "public" or data.get("is_live") or data.get("is_private")
            or data.get("_type", "video") != "video" or not data.get("formats")):
        return None
    def safe_text(value, limit=300):
        return value[:limit] if isinstance(value, str) and "://" not in value else None
    result = {k: safe_text(data[k]) for k in ("id", "title", "extractor", "extractor_key", "uploader")
              if k in data and safe_text(data[k]) is not None}
    for k in ("duration", "view_count"):
        if isinstance(data.get(k), (int, float)):
            result[k] = data[k]
    fields = ("format_id", "ext", "height", "fps", "abr", "filesize", "filesize_approx", "vcodec", "acodec")
    result["formats"] = [{k: (safe_text(v, 128) if isinstance(v, str) else v)
                          for k, v in fmt.items() if k in fields and isinstance(v, (str, int, float))}
                         for fmt in data["formats"][:500] if isinstance(fmt, dict)]
    return result if result["formats"] else None


def connect(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
    os.close(fd)
    db = sqlite3.connect(path, timeout=.2)
    db.execute("PRAGMA secure_delete=ON")
    db.execute("PRAGMA max_page_count=2048")
    db.execute("CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, expires REAL, data BLOB)")
    if db.execute("PRAGMA user_version").fetchone()[0] < 2:
        with db:
            db.execute("DELETE FROM metadata")
            db.execute("PRAGMA user_version=2")
    return db


def purge(path: Path) -> None:
    if not path.is_file():
        return
    try:
        with closing(connect(path)) as db, db:
            db.execute("DELETE FROM metadata WHERE expires<=?", (time.time(),))
    except (OSError, sqlite3.Error):
        pass


def read(path: Path, key: str | None) -> dict | None:
    if not key or not path.is_file():
        return None
    try:
        with closing(connect(path)) as db:
            row = db.execute("SELECT data FROM metadata WHERE key=? AND expires>?", (key, time.time())).fetchone()
            return json.loads(row[0]) if row else None
    except (OSError, sqlite3.Error, ValueError):
        return None


def write(path: Path, key: str | None, data: dict) -> None:
    if not key:
        return
    public = display_metadata(data)
    if not public:
        return
    try:
        raw = json.dumps(public, separators=(",", ":"), allow_nan=False).encode()
        if len(raw) > 128_000:
            return
        with closing(connect(path)) as db, db:
            db.execute("DELETE FROM metadata WHERE expires<=? OR key=?", (time.time(), key))
            db.execute("INSERT INTO metadata VALUES (?, ?, ?)", (key, time.time() + TTL, raw))
            while True:
                count, size = db.execute("SELECT COUNT(*), COALESCE(SUM(length(data)), 0) FROM metadata").fetchone()
                if count <= MAX_ROWS and size <= MAX_BYTES:
                    break
                db.execute("DELETE FROM metadata WHERE key=(SELECT key FROM metadata ORDER BY expires LIMIT 1)")
    except (OSError, sqlite3.Error, ValueError, TypeError):
        pass
