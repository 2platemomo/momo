# Contributing

Use Node.js 22+, Python 3.12+, FFmpeg and ffprobe. Run npm ci and install server/requirements.txt. Start the local preview with python scripts/dev-local.py --foreground.

Run npm test, npm run build, the Python unit suite and scripts/web-api-smoke.py before proposing changes. Use generated or explicitly authorized media in tests. Keep credentials out of commits and logs. Report security issues privately as described in [SECURITY.md](SECURITY.md).
