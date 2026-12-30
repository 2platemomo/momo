# MOMO — by 2platemomo

**Free, superfast universal video & audio downloader powered by Rust, `yt-dlp`, and `FFmpeg` — plus the 2platemomo Games Hub.**

- **Live Web Hub (Cloudflare Pages):** [https://momo-2platemomo.pages.dev](https://momo-2platemomo.pages.dev)
- **GitHub Repository:** [https://github.com/2platemomo/momo](https://github.com/2platemomo/momo)
- **Games Folder (Web Links + Android APKs):** [`./games`](./games)

---

## 2platemomo Games (10 Free Web + Android APKs)

Browse all web links and Android `v1.0.0` APKs inside [`games/`](./games) ([`games/README.md`](./games/README.md) · [`games/apks/`](./games/apks)).

| Game | Series | Play Web | itch.io | Android APK | Repo |
| --- | --- | --- | --- | --- | --- |
| **Timber Blocks** | Puzzle | [Play](https://2platemomo.github.io/timber-blocks/) | [itch.io](https://2platemomo.itch.io/timber-blocks) | [APK](./games/apks/TimberBlocks-v1.0.0.apk) · [Release](https://github.com/2platemomo/timber-blocks/releases/download/v1.0.0/TimberBlocks-v1.0.0.apk) | [Source](https://github.com/2platemomo/timber-blocks) |
| **Dew Sort** | Puzzle | [Play](https://2platemomo.github.io/dew-sort/) | [itch.io](https://2platemomo.itch.io/dew-sort) | [APK](./games/apks/DewSort-v1.0.0.apk) · [Release](https://github.com/2platemomo/dew-sort/releases/download/v1.0.0/DewSort-v1.0.0.apk) | [Source](https://github.com/2platemomo/dew-sort) |
| **Tile Garden** | Puzzle | [Play](https://2platemomo.github.io/tile-garden/) | [itch.io](https://2platemomo.itch.io/tile-garden) | [APK](./games/apks/TileGarden-v1.0.0.apk) · [Release](https://github.com/2platemomo/tile-garden/releases/download/v1.0.0/TileGarden-v1.0.0.apk) | [Source](https://github.com/2platemomo/tile-garden) |
| **Sum Merge** | Puzzle | [Play](https://2platemomo.github.io/sum-merge/) | [itch.io](https://2platemomo.itch.io/sum-merge) | [APK](./games/apks/SumMerge-v1.0.0.apk) · [Release](https://github.com/2platemomo/sum-merge/releases/download/v1.0.0/SumMerge-v1.0.0.apk) | [Source](https://github.com/2platemomo/sum-merge) |
| **Rail Rush** | 4K Arcade | [Play](https://2platemomo.github.io/rail-rush/) | [itch.io](https://2platemomo.itch.io/rail-rush) | [APK](./games/apks/RailRush-v1.0.0.apk) · [Release](https://github.com/2platemomo/rail-rush/releases/download/v1.0.0/RailRush-v1.0.0.apk) | [Source](https://github.com/2platemomo/rail-rush) |
| **Sky Ace** | 4K Arcade | [Play](https://2platemomo.github.io/sky-ace/) | [itch.io](https://2platemomo.itch.io/sky-ace) | [APK](./games/apks/SkyAce-v1.0.0.apk) · [Release](https://github.com/2platemomo/sky-ace/releases/download/v1.0.0/SkyAce-v1.0.0.apk) | [Source](https://github.com/2platemomo/sky-ace) |
| **Air Vanguard** | 4K Arcade | [Play](https://2platemomo.github.io/air-vanguard/) | [itch.io](https://2platemomo.itch.io/air-vanguard) | [APK](./games/apks/AirVanguard-v1.0.0.apk) · [Release](https://github.com/2platemomo/air-vanguard/releases/download/v1.0.0/AirVanguard-v1.0.0.apk) | [Source](https://github.com/2platemomo/air-vanguard) |
| **Pulse Breach** | 4K Arcade | [Play](https://2platemomo.github.io/pulse-breach/) | [itch.io](https://2platemomo.itch.io/pulse-breach) | [APK](./games/apks/PulseBreach-v1.0.0.apk) · [Release](https://github.com/2platemomo/pulse-breach/releases/download/v1.0.0/PulseBreach-v1.0.0.apk) | [Source](https://github.com/2platemomo/pulse-breach) |
| **Deadeye Range** | 4K Arcade | [Play](https://2platemomo.github.io/deadeye-range/) | [itch.io](https://2platemomo.itch.io/deadeye-range) | [APK](./games/apks/DeadeyeRange-v1.0.0.apk) · [Release](https://github.com/2platemomo/deadeye-range/releases/download/v1.0.0/DeadeyeRange-v1.0.0.apk) | [Source](https://github.com/2platemomo/deadeye-range) |
| **Flak Horizon** | 4K Arcade | [Play](https://2platemomo.github.io/flak-horizon/) | [itch.io](https://2platemomo.itch.io/flak-horizon) | [APK](./games/apks/FlakHorizon-v1.0.0.apk) · [Release](https://github.com/2platemomo/flak-horizon/releases/download/v1.0.0/FlakHorizon-v1.0.0.apk) | [Source](https://github.com/2platemomo/flak-horizon) |

---

## MOMO Video Downloader Features

- **1000+ Sites Supported** — YouTube, Instagram, TikTok, X (Twitter), Reddit, Vimeo, SoundCloud, Bilibili, Twitch, and more via `yt-dlp`.
- **Rust Async Engine** — Lightweight Tauri v2 + Tokio backend with semaphore-managed concurrent downloads, atomic JSON storage, and live IPC progress events (inspired by [nexmoe/VidBee](https://github.com/nexmoe/VidBee)).
- **Superfast Parallel Downloads** — Multi-fragment downloads (`--concurrent-fragments 8`, configurable up to `16`), 16 MB buffers, HTTP chunking, automatic `aria2c` acceleration when installed, and instant cancel/retry.
- **Format & Quality Control** — Video (`MP4`, `MKV`, `WebM` up to 4K/8K) and Audio-only (`MP3`, `M4A`, `FLAC`, `WAV`, `OPUS`), playlists, subtitle/thumbnail/metadata embedding, and optional browser cookie support.
- **Queue, Library & RSS Subscriptions** — Real-time speed/ETA, searchable history, and YouTube/RSS feed polling inside the desktop app.
- **Sumi-e Ink & Obsidian UI** — Rice Paper (`#F5F3EE`) & Obsidian (`#0E0E0D`) themes, Hanko Red (`#C83226`) accent, `Instrument Serif`, `DM Sans`, and `JetBrains Mono`.

---

## Development

```powershell
npm install

# Browser UI preview (includes 2platemomo Games Hub; downloader runs in Preview Mode)
npm run dev

# Full native desktop app with Rust backend (requires rustup, yt-dlp, FFmpeg)
npm run tauri dev

# Quality checks
npm run typecheck
npm test
npm run build
cargo test --manifest-path src-tauri/Cargo.toml

# Production desktop installer
npm run tauri build
```

---

## Security

No API keys, tokens, `.env` files, or private release keystores are stored in this repository. All included Android APKs are debug-signed `v1.0.0` builds.

## License

MIT © 2026 [2platemomo](https://github.com/2platemomo)
