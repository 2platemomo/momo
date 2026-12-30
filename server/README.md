# MOMO Self-Hosted Backend API

Required for **iOS** downloads (Apple prohibits embedded `yt-dlp`/Python binaries in iOS apps) and optional for remote **Web** / **Android** downloads.

## Run with Docker

Keep secrets in an untracked local env file (`server/.env`, already gitignored) or your host's secret manager — never commit API keys or pass raw secrets in public logs/screenshots.

```bash
# Example contents of server/.env (do not commit):
#   MOMO_API_KEY=<strong-random-secret>
#   MOMO_ALLOWED_ORIGINS=https://your-allowed-origin.example
#   MOMO_JOB_TTL_SECONDS=1800
#   MOMO_MAX_JOBS=2

docker build -t momo-api ./server
docker run -d --name momo-api -p 127.0.0.1:8080:8080 \
  --env-file ./server/.env \
  momo-api
```

Place it behind HTTPS (Caddy, Nginx, Cloudflare Tunnel, Railway, Render, or Fly.io), then enter the `https://...` URL and API key in **MOMO → Settings → Backend API** and run **Test API**.

## Security Notes
- Blocks private, loopback, link-local, multicast, reserved, and unspecified SSRF targets on both initial requests and HTTP redirects (`_SafeRedirectHandler`).
- Constant-time Bearer token authentication when `MOMO_API_KEY` is configured (`hmac.compare_digest`).
- Domain-separated HMAC-signed short-lived file tokens (`?token=...`) so file downloads never expose `MOMO_API_KEY`.
- Strict container, format ID, and subtitle-language allowlists plus path-traversal guards (`is_relative_to`).
- Argument-array subprocess execution only (never `shell=True`) with `--` before target URLs.
- 2 MB RSS feed cap and automatic job/temp-file cleanup after `MOMO_JOB_TTL_SECONDS` (default 30 min).

## Tests

```bash
pip install -r server/requirements.txt
PYTHONPATH=server python -m unittest discover -s server -p "test_*.py" -v
```
