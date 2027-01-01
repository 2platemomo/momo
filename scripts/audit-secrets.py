"""Scan source, Git patches and optionally build/config/log files without printing secrets."""
import argparse
from collections import Counter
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


parser = argparse.ArgumentParser()
parser.add_argument('--artifacts', action='store_true', help='Include dist, local env files and top-level cache logs')
args = parser.parse_args()
counts = Counter()


def scan(label, data):
    counts[label] += sum(len(pattern.findall(data)) for pattern in PATTERNS)


for name in git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split(b"\0"):
    if not name:
        continue
    path = ROOT / name.decode("utf-8")
    if path.is_file() and path.stat().st_size < 5_000_000:
        data = path.read_bytes().decode("utf-8", errors="ignore")
        scan('source', data)
history = git("log", "--all", "--format=", "--patch", "--no-ext-diff").decode("utf-8", errors="ignore")
scan('history', history)
if args.artifacts:
    paths = list((ROOT / 'dist').rglob('*')) if (ROOT / 'dist').exists() else []
    paths += [*ROOT.glob('.env*'), *(ROOT / 'server').glob('.env*'), *(ROOT / '.cache').glob('*.log')]
    for path in paths:
        if path.is_file() and path.stat().st_size < 10_000_000:
            scan('artifacts', path.read_bytes().decode('utf-8', errors='ignore'))
print('High-confidence pattern matches:', dict(counts))
raise SystemExit(bool(sum(counts.values())))
