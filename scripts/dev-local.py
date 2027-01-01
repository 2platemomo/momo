"""Start an isolated, loopback-only web preview with logs under .cache."""
import argparse
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--web-port", type=int, default=5174)
    parser.add_argument("--api-port", type=int, default=8766)
    parser.add_argument("--foreground", action="store_true", help="Keep the preview supervisor running")
    args = parser.parse_args()
    for port in (args.web_port, args.api_port):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", port))
    node = shutil.which("node")
    if not node:
        raise RuntimeError("Node.js is required.")
    cache = ROOT / ".cache" / ("dev-preview-" + str(args.web_port))
    cache.mkdir(parents=True, exist_ok=True)
    web = f"http://127.0.0.1:{args.web_port}"
    api = f"http://127.0.0.1:{args.api_port}"
    env = dict(os.environ, MOMO_WORK_DIR=str(cache / "jobs"), PYTHONDONTWRITEBYTECODE="1",
               MOMO_ALLOWED_ORIGINS=web, VITE_DEFAULT_BACKEND_URL=api)
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    processes = []
    try:
        for name, command, cwd in (
            ("api", [sys.executable, "-m", "uvicorn", "main:app", "--host", "127.0.0.1",
                     "--port", str(args.api_port), "--no-access-log"], ROOT / "server"),
            ("web", [node, str(ROOT / "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1",
                     "--port", str(args.web_port), "--strictPort"], ROOT),
        ):
            with (cache / (name + ".log")).open("w", encoding="utf-8") as log:
                processes.append(subprocess.Popen(command, cwd=cwd, env=env, stdout=log,
                    stderr=subprocess.STDOUT, creationflags=flags, start_new_session=os.name != "nt"))
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        for _ in range(100):
            if any(p.poll() is not None for p in processes):
                raise RuntimeError("Preview process exited. Check .cache/dev-preview logs.")
            try:
                for url in (api + "/ready", web):
                    with opener.open(url, timeout=1) as response:
                        response.read(1)
                break
            except OSError:
                time.sleep(.2)
        else:
            raise RuntimeError("Preview startup timed out.")
        (cache / "pids.txt").write_text("\n".join(str(p.pid) for p in processes), encoding="utf-8")
        print(f"Web {web}/  API {api}  PIDs {','.join(str(p.pid) for p in processes)}", flush=True)
        if args.foreground:
            try:
                while all(p.poll() is None for p in processes):
                    time.sleep(1)
            except KeyboardInterrupt:
                pass
            finally:
                for process in processes:
                    if process.poll() is None:
                        process.terminate()
    except Exception:
        for process in processes:
            process.terminate()
        raise


if __name__ == "__main__":
    main()
