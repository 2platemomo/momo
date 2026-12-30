<div align="center">

<img src="./assets/momo-logo.png" alt="MOMO Logo" width="128" />

# MOMO

**Free, superfast, open-source universal video & audio downloader.**  
Powered by Rust, Tauri v2, Capacitor, `yt-dlp`, and `FFmpeg` — built by **[2platemomo](https://github.com/2platemomo)**.

[![Live App](https://img.shields.io/badge/Web%20App-momo--video.pages.dev-C83226?style=for-the-badge)](https://momo-video.pages.dev)
[![Releases](https://img.shields.io/badge/Releases-Download-111110?style=for-the-badge)](https://github.com/2platemomo/momo/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-F5F3EE?style=for-the-badge&labelColor=111110)](./LICENSE)
[![Built with Rust](https://img.shields.io/badge/Built%20with-Rust-111110?style=for-the-badge&logo=rust&logoColor=white)](./src-tauri)

</div>

---

## Downloads (Windows · Android · iOS · Web)

| Platform | File | Engine |
| --- | --- | --- |
| **Windows x64** | `.exe` / `.msi` / portable `.zip` ([Releases](https://github.com/2platemomo/momo/releases)) | Native Rust + Tauri v2 + `yt-dlp` + `FFmpeg` |
| **Android** | `MOMO-v1.1.0-android-arm64.apk` / `universal.apk` ([Releases](https://github.com/2platemomo/momo/releases)) | Standalone on-device `yt-dlp` + `FFmpeg` + `aria2c` (`youtubedl-android`) |
| **iOS** | `MOMO-v1.1.0-ios-unsigned.ipa` ([Releases](https://github.com/2platemomo/momo/releases)) | Unsigned `.ipa` for AltStore / Sideloadly / TrollStore + self-hosted HTTPS backend (`./server`) |
| **Web** | [momo-video.pages.dev](https://momo-video.pages.dev) | Same UI (preview mode or connect your HTTPS `./server` backend) |

Same Sumi-e Ink & Obsidian UI (`Instrument Serif`, `DM Sans`, `JetBrains Mono`) and identical features across every platform — repository URL (`https://github.com/2platemomo/momo`) is already built in with zero manual repo setup.

---

## Security Highlights

- **Strict URL & flag-injection protection:** Only `http://` / `https://` URLs allowed; blocks embedded credentials, control characters, and leading `-` flags, and always passes `--` before target URLs.
- **No cleartext public traffic:** Android `network_security_config.xml` and `usesCleartextTraffic="false"` plus iOS App Transport Security block insecure public HTTP; remote backend APIs require HTTPS.
- **Locked WebView & backups off:** `android:allowBackup="false"`, `webContentsDebuggingEnabled: false`, strict CSP meta tag, and external links opened outside the WebView.
- **Hardened backend (`./server`):** DNS SSRF blocking against private/loopback/metadata IPs, constant-time Bearer API key verification (`MOMO_API_KEY`), argument-array subprocess execution (never `shell=True`), allowlisted formats/containers, path-traversal guards, and automatic temp-file cleanup.

---

## Self-Hosted Backend API (for iOS)

Apple prohibits embedding `yt-dlp`/Python binaries inside iOS apps. Run the included hardened FastAPI backend anywhere with HTTPS:

```bash
docker build -t momo-api ./server
docker run -d --name momo-api -p 8080:8080 \
  -e MOMO_API_KEY="replace-with-a-strong-random-secret" \
  momo-api
```

Then paste your `https://...` URL into **MOMO → 04 Settings → Mobile Backend API** and tap **Test API**.

---

## Links & License

- **Web App:** [https://momo-video.pages.dev](https://momo-video.pages.dev)
- **Releases (Windows, Android APK, iOS IPA):** [https://github.com/2platemomo/momo/releases](https://github.com/2platemomo/momo/releases)
- **Source & Issues:** [https://github.com/2platemomo/momo](https://github.com/2platemomo/momo)

Released under the [MIT License](./LICENSE) © 2026 [2platemomo](https://github.com/2platemomo).
