# MOMO website candidate 1.4.0

## Verified locally

- Frontend 25 tests, backend 18 tests and acceptance validator 2 tests passed.
- Production web build passed. `build-info.json` records the build commit when available.
- The local API saved a generated MP4 and MP3. Both decoded successfully, and the MP4 matched the source checksum.
- Local API inspection took about 1,065 ms initially and 13 ms with the same cached request. These timings use loopback and do not represent public platforms.
- npm audit reported zero vulnerabilities. The limited high-confidence secret scan found zero matches.

## Public measurements and release status

The existing production API returned HTTP 400 for two supplied YouTube URLs after approximately 50–58 seconds. The local candidate returned metadata in 14–19 seconds initially and 9–141 ms when cached. The supplied Instagram URL returned metadata in 8,651 ms initially and 460 ms when cached. These were metadata requests only.

The required 50 authorized, music-free public test URLs and full browser coverage are still missing. The uncached public results exceed the 2,000 ms warm-platform target in this small sample. No production deployment or stable release has been verified. This branch contains website and API changes only.

Run `scripts/web-api-smoke.py` with Python, the server dependencies, yt-dlp and ffmpeg installed. The test uses a temporary loopback-only worker; production retains its private-network restrictions. `scripts/acceptance.py` validates and runs the private public-media matrix when supplied with `--download`.
