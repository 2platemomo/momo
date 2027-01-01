"""Compare local generated fixtures against safety-sanitized historical snapshots."""
import argparse
import json
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / '.cache' / 'baseline-comparison'


def git_file(revision, name):
    return subprocess.check_output(['git', 'show', f'{revision}:server/{name}'], cwd=ROOT).decode('utf-8')


def snapshot(revision, files):
    folder = CACHE / revision
    folder.mkdir(parents=True, exist_ok=True)
    for name in files:
        source = git_file(revision, name)
        if name == 'inspect_worker.py':
            source = source.replace('import ipaddress\n', 'import ipaddress\nimport os\n')
            source = source.replace('        if not address.is_global',
                "        if os.environ.get('MOMO_ALLOW_PRIVATE_HOSTS') == 'true' and address.is_loopback:\n"
                '            continue\n        if not address.is_global')
        if name == 'main.py':
            source = source.replace('"--geo-bypass",', '"--no-geo-bypass",')
            source = source.replace('        "--dump-single-json",',
                                    '        "--ignore-config", "--no-geo-bypass",\n        "--dump-single-json",')
            source = source.replace('            "--newline",', '            "--ignore-config", "--no-geo-bypass",\n            "--newline",')
            start = source.find('    # Retry once with Chrome TLS impersonation')
            if start >= 0:
                end = source.index('    if proc.returncode != 0:\n        msg =', start)
                source = source[:start] + source[end:]
            source = re.sub(r'(?m)^[ \t]*if shutil\.which\("aria2c"\)[^\n]*\n'
                            r'[ \t]+args \+= \["--downloader", "aria2c"[^\n]*\n', '', source)
        (folder / name).write_text(source, encoding='utf-8')
    return folder


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--cases-per-group', type=int, default=3)
    args = parser.parse_args()
    CACHE.mkdir(parents=True, exist_ok=True)
    versions = [('v1.2.1', snapshot('v1.2.1', ['main.py'])),
                ('c18c73a', snapshot('c18c73a', ['main.py', 'inspect_worker.py'])),
                ('candidate', ROOT / 'server')]
    results = {}
    for name, server in versions:
        output = CACHE / f'{name}.json'
        command = [sys.executable, str(ROOT / 'scripts' / 'media-regression.py'), '--server-root', str(server),
                   '--cases-per-group', str(args.cases_per_group), '--workers', '1', '--output', str(output)]
        run = subprocess.run(command, cwd=ROOT, check=False)
        results[name] = {'exit': run.returncode}
        if output.exists():
            data = json.loads(output.read_text(encoding='utf-8'))
            results[name].update({k: data[k] for k in ('passed', 'total', 'latency_ms')})
    (CACHE / 'summary.json').write_text(json.dumps(results, indent=2), encoding='utf-8')
    print(json.dumps(results))
    return 0 if all('total' in v for v in results.values()) else 1


if __name__ == '__main__':
    sys.exit(main())
