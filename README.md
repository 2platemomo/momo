<div align="center">

<img src="./assets/momo-logo.png" alt="MOMO Logo" width="112" />

# MOMO

**Fast, open-source, cross-platform video & audio downloader.**  
Powered by Rust, Tauri v2, React 19, Capacitor, `yt-dlp`, and `FFmpeg` — built by **[2platemomo](https://github.com/2platemomo)**.

[![Latest Release](https://img.shields.io/github/v/release/2platemomo/momo?style=flat-square&color=C83226&label=Release)](https://github.com/2platemomo/momo/releases/latest)
[![Build MOMO](https://img.shields.io/github/actions/workflow/status/2platemomo/momo/build.yml?branch=main&style=flat-square&label=Desktop%20%26%20Rust)](https://github.com/2platemomo/momo/actions/workflows/build.yml)
[![Build Mobile](https://img.shields.io/github/actions/workflow/status/2platemomo/momo/build-mobile.yml?branch=main&style=flat-square&label=Android%20%26%20iOS)](https://github.com/2platemomo/momo/actions/workflows/build-mobile.yml)
[![Web App](https://img.shields.io/badge/Web%20App-momo--video.pages.dev-111110?style=flat-square)](https://momo-video.pages.dev)
[![License: MIT](https://img.shields.io/badge/License-MIT-F5F3EE?style=flat-square&labelColor=111110)](./LICENSE)

</div>

---

## Downloads (Latest: `v1.3.1`)

| Platform | Artifacts | Runtime Engine |
| --- | --- | --- |
| **Windows x64** | [`MOMO_1.3.1_x64-setup.exe`](https://github.com/2platemomo/momo/releases/latest) · [`MOMO_1.3.1_x64_en-US.msi`](https://github.com/2platemomo/momo/releases/latest) | Native Rust + Tauri v2 + `yt-dlp` + `FFmpeg` |
| **Android** | [`MOMO-v1.3.1-android-arm64.apk`](https://github.com/2platemomo/momo/releases/latest) (recommended) · `armv7` · `universal` | On-device `yt-dlp` (warm single-use Python interpreter) + `FFmpeg` + direct progressive MP4 streaming |
| **iOS** | [`MOMO-v1.3.1-ios-unsigned.ipa`](https://github.com/2platemomo/momo/releases/latest) | Unsigned `.ipa` (AltStore / Sideloadly / TrollStore) connected to a self-hosted HTTPS backend |
| **Web** | [momo-video.pages.dev](https://momo-video.pages.dev) | Browser preview UI, or connect your own HTTPS backend from **Settings** |

Every release asset published on GitHub includes a platform-generated **SHA-256 digest** so downloads and in-app Android updates can be verified before install.

---

## Highlights & `v1.3.1` Changes

- **Quality-first workflow:** Pasting a link inspects available resolutions first (`Best available` default) with a conditional clear (`×`) button, stale-result guards, and deduplicated concurrent inspections across Web, Desktop, and Android.
- **Faster inspection & first bytes:**
  - Bounded 5-minute metadata cache (`--load-info-json` via short-lived private temp files, with automatic fresh retry if a cached CDN URL expires).
  - YouTube fast single-video probe (`player_skip=initial_data,js`) with automatic fallback to the full extractor when HD video or audio is missing.
  - Android **WarmEngine**: single-use pre-warmed Python/`yt-dlp` interpreter (no shared site state, app-private engine snapshot so background updates never corrupt in-flight runs).
  - Android **DirectMp4**: streams eligible progressive HTTPS MP4s straight to storage with `ftyp` signature, length, and validated `Range`/`If-Range` checks before handing off to `yt-dlp` fallback.
  - Android optional **Open player**: user-initiated sandboxed WebView for interactive public pages (no JS bridge, no injected scripts, no cookie export) plus standard public Vimeo/Dailymotion metadata fallback.
- **Zero-clutter UI:** Unified Sumi-e Ink & Obsidian theme (`Instrument Serif`, `DM Sans`, `JetBrains Mono`) with 3 tabs (**Download**, **Library**, **Settings**).
- **Automatic maintenance:** Background `yt-dlp` nightly updates on Android (dual-stack OS networking, `--continue` resume, throttled live progress) and SHA-256-verified in-app APK updater pinned strictly to `2platemomo/momo` GitHub Releases.

---

## Architecture

```text
src/            React 19 + Vite 6 + TypeScript + Tailwind v4 UI & shared client API
src-tauri/      Rust + Tauri v2 desktop app (commands, downloader, engine, storage)
android/        Capacitor 7 + native Java plugin (MomoEngine, WarmEngine, DirectMp4, PlayerWindow)
ios/            Capacitor 7 iOS workspace (connects to a self-hosted HTTPS backend)
server/         Optional hardened FastAPI backend for iOS / remote Web mode
tests/          Vitest unit tests (formatters, security validators, updater)
```

---

## Security Model

MOMO ships **no hardcoded API keys, tokens, credentials, or signing keystores** in source control or client bundles.

- **Input & command safety:** Strict `http://`/`https://`-only URL validation across TypeScript, Rust, Java, and Python — blocks embedded credentials, control characters, oversized URLs (>2048 chars), and leading `-` flag injection; always passes `--` before target URLs; never uses `shell=True`.
- **IPC & allowlist boundaries:** Rust, Java, and Python independently enforce allowlists for containers (`mp4`, `mkv`, `webm`, `mp3`, `m4a`, `flac`, `opus`, `wav`), format IDs, subtitle language codes, and browser-cookie names; thumbnails are restricted to `http://`/`https://`.
- **Transport & WebView hardening:** Strict CSP meta tag + Cloudflare `_headers` (`HSTS`, `CSP`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`), `android:allowBackup="false"`, `usesCleartextTraffic="false"`, `network_security_config.xml`, and `webContentsDebuggingEnabled: false`.
- **Verified Android updates:** In-app updater accepts only `https://github.com/2platemomo/momo/releases/download/...apk`, rejects non-HTTPS redirects, enforces a 260 MB cap, and checks constant-time `SHA-256` (`MessageDigest.isEqual`) before invoking the package installer.
- **Self-hosted backend protections (`./server`):** DNS SSRF checks against private/loopback/link-local/metadata IPs on initial and redirected requests (`_SafeRedirectHandler`), constant-time Bearer key verification, domain-separated HMAC-signed short-lived download tokens (so saved file links never expose `MOMO_API_KEY`), path-traversal guards, 2 MB feed caps, and automatic job TTL cleanup.
- **Secret hygiene:** `.env`, `*.key`, `*.pem`, `*.keystore`, `*.jks`, and logs are gitignored; `npm audit --omit=dev` passes with **0 vulnerabilities**.

To report a security issue, open a private report or issue on [GitHub](https://github.com/2platemomo/momo/issues) without posting live credentials, tokens, or signed media URLs.

---

## Self-Hosted Backend API (Optional — Required for iOS)

Apple prohibits embedding `yt-dlp`/Python binaries in iOS apps. If you use iOS (or want remote Web downloads), deploy `./server` behind HTTPS (for example, Caddy, Nginx, or a managed TLS proxy) and keep your API key in an untracked secret file or environment manager — **never commit keys or paste them into public issues/screenshots**.

```bash
# Create an untracked .env file locally (gitignored) with a strong random secret:
#   MOMO_API_KEY=<generate-a-long-random-value>
#   MOMO_ALLOWED_ORIGINS=https://your-allowed-origin.example

docker build -t momo-api ./server
docker run -d --name momo-api -p 127.0.0.1:8080:8080 \
  --env-file ./server/.env \
  momo-api
```

Then configure the public HTTPS URL (and key, stored only on your device) in **MOMO → Settings → Backend API** and run **Test API**. See [`server/README.md`](./server/README.md) for deployment details.

---

## Local Development & Verification

```powershell
# Frontend (Web)
npm.cmd ci
npm.cmd run typecheck
npm.cmd test
npm.cmd run build
npm.cmd audit --omit=dev

# Desktop (Rust / Tauri v2)
cargo test --manifest-path src-tauri/Cargo.toml

# Backend API (Python)
python -m unittest discover -s server -p "test_*.py" -v
```

> Android APK and iOS unsigned `.ipa` builds run automatically in GitHub Actions ([`build-mobile.yml`](./.github/workflows/build-mobile.yml)). Desktop builds run via [`build.yml`](./.github/workflows/build.yml) on `v*` release tags.

---

## Scope & Known Limitations

- Public links only — login-gated, DRM-protected, or restricted streams are not bypassed.
- Extraction speed and format availability vary by site, region, CDN, and upstream `yt-dlp` updates.
- Physical ARM64 Android transfer speeds should be benchmarked on your own network; emulator timings are not production guarantees.
- No API keys or backend services are operated by this repository for the public Web preview (`momo-video.pages.dev`).

---

## Links & License

- **Web App:** [https://momo-video.pages.dev](https://momo-video.pages.dev)
- **Releases:** [https://github.com/2platemomo/momo/releases/latest](https://github.com/2platemomo/momo/releases/latest)
- **Source & Issues:** [https://github.com/2platemomo/momo](https://github.com/2platemomo/momo)

Released under the [MIT License](./LICENSE) © 2026 [2platemomo](https://github.com/2platemomo).
