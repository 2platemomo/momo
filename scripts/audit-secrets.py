"""Scan tracked source and Git patches for high-confidence credential patterns."""
import pathlib
import re
import subprocess

ROOT = pathlib.Path(__file__).resolve().parents[1]
PATTERNS = [re.compile(pattern) for pattern in (
    r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----",
    r"\bgh[pousr]_[A-Za-z0-9]{36,255}\b",
    r"\bgithub_pat_[A-Za-z0-9_]{50,255}\b",
    r"\bAKIA[0-9A-Z]{16}\b",
    r"\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}\b",
)]


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args])


count = 0
for name in git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split(b"\0"):
    if not name:
        continue
    path = ROOT / name.decode("utf-8")
    if path.is_file() and path.stat().st_size < 5_000_000:
        data = path.read_bytes().decode("utf-8", errors="ignore")
        count += sum(len(p.findall(data)) for p in PATTERNS)
history = git("log", "--all", "--format=", "--patch", "--no-ext-diff").decode("utf-8", errors="ignore")
count += sum(len(p.findall(history)) for p in PATTERNS)
print(f"High-confidence pattern matches: {count}")
raise SystemExit(bool(count))
