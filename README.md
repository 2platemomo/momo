<div align="center">
  <img src="public/momo-logo.png" width="64" height="64" alt="MOMO logo">
  <h1>momo</h1>
  <p>A lightweight web video and MP3 downloader by 2platemomo.</p>
  <p><a href="https://momo-video.pages.dev/">Open MOMO</a> | <a href="SECURITY.md">Security</a> | <a href="CONTRIBUTING.md">Contribute</a></p>
</div>

## Website

![MOMO desktop video workspace](docs/screenshots/web-desktop.png)

- Paste a media link to inspect it. Select a format and explicitly start a download.
- Save MP4 video or MP3 audio through your browser. The browser controls the destination.
- Track download progress, measured transfer speed and errors in the queue.
- Obsidian Dark is the default theme. Rice Paper is available in the appearance control.

MOMO supports sources that expose downloadable media. Availability, formats and speed depend on the source and hosting. Use it only for media you own or have permission to download. MOMO does not bypass authentication, DRM, geographic restrictions or provider controls.

## Run locally

Install Node.js 22+, Python 3.12+, FFmpeg and ffprobe. Ensure they are on PATH.

```sh
npm ci
python -m pip install -r server/requirements.txt
python scripts/dev-local.py --foreground
```

Open http://127.0.0.1:5174/ . The local API runs on port 8766. Logs are stored in .cache/dev-preview-5174. Use Ctrl+C to stop the supervisor.

## Verify

```sh
npm test
npm run build
python -m unittest discover -s server -p "test_*.py"
python scripts/web-api-smoke.py
python scripts/media-regression.py --cases-per-group 3 --workers 2
```

The smoke and regression scripts use generated media and isolated loopback servers. The optional live smoke downloads a silent NASA visualization and fully decodes the result. Start the local preview first.

```sh
python scripts/live-video-smoke.py --api http://127.0.0.1:8766
```

NASA visualization credit belongs to NASA/Goddard Space Flight Center Conceptual Image Lab. See the [source page](https://svs.gsfc.nasa.gov/20068) and [usage guidance](https://svs.gsfc.nasa.gov/help/).

## Deployment

Build the frontend with npm run build and publish dist/ to Cloudflare Pages. Set VITE_DEFAULT_BACKEND_URL at build time to your HTTPS API origin. Deploy server/ using its Dockerfile or the root render.yaml blueprint. Configure MOMO_ALLOWED_ORIGINS for your website and keep credentials in the host secret manager. The Render blueprint uses the free plan, which has resource and cold-start limits.

The public distribution is website-only. Historical native source and Git history remain available. Native build workflows are disabled.

## Architecture

The React and Vite frontend calls the FastAPI backend for inspection and processing. The backend uses yt-dlp and FFmpeg, validates public network destinations and verifies output containers. See [SECURITY.md](SECURITY.md) for trust boundaries and deployment safeguards.

Release and verification details are in [CHANGELOG.md](CHANGELOG.md) and [docs/verification/website-v2](docs/verification/website-v2/).

## License

MOMO is distributed under the [MIT license](LICENSE). Third-party notices are in [public/third-party-notices.txt](public/third-party-notices.txt).
