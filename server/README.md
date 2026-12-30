# MOMO Self-Hosted Backend API

Required for **iOS** downloads (Apple blocks embedded `yt-dlp`/Python binaries inside iOS apps) and optional for Web / Android remote downloads.

## Run with Docker

```bash
docker build -t momo-api ./server
docker run -d --name momo-api -p 8080:8080 \
  -e MOMO_API_KEY="replace-with-a-strong-random-secret" \
  momo-api
```

Put it behind HTTPS (Caddy, Nginx, Cloudflare Tunnel, Railway, Render, or Fly.io), then paste the `https://...` URL (and optional API key) into **MOMO → 04 Settings → Mobile Backend API**.

## Security Notes
- Blocks private/loopback/link-local SSRF targets by default.
- Constant-time Bearer token authentication when `MOMO_API_KEY` is set.
- Passes arguments as arrays with `--` before the URL (no shell injection, no flag injection).
- Automatic temp file cleanup after `MOMO_JOB_TTL_SECONDS` (default 30 min).
