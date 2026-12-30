# MOMO

**Free, superfast universal video & audio downloader by [2platemomo](https://github.com/2platemomo/momo).**

- **Live Web App:** [https://momo-2platemomo.pages.dev](https://momo-2platemomo.pages.dev)
- **GitHub:** [https://github.com/2platemomo/momo](https://github.com/2platemomo/momo)

---

## Features

- **1000+ Sites Supported** — YouTube, Instagram, TikTok, X (Twitter), Reddit, Vimeo, SoundCloud, Bilibili, Twitch, and more.
- **Superfast Parallel Downloads** — Configurable multi-fragment concurrency (`1–16x`), HTTP chunking, 16 MB buffers, automatic `aria2c` acceleration when installed, and instant cancel/retry.
- **Format & Quality Control** — Video (`MP4`, `MKV`, `WebM` up to 4K/8K) and Audio-only (`MP3`, `M4A`, `FLAC`, `WAV`, `OPUS`), playlists, subtitle/thumbnail/metadata embedding, and optional browser cookie support.
- **Queue, Library & Feeds** — Live speed/ETA progress tracking, searchable local history, and YouTube/RSS feed subscriptions.
- **Sumi-e Ink & Obsidian UI** — Rice Paper (`#F5F3EE`) & Obsidian (`#0E0E0D`) themes, Hanko Red (`#C83226`) accent, `Instrument Serif`, `DM Sans`, and `JetBrains Mono`.

---

## Development

```powershell
npm install

# Web UI dev server
npm run dev

# Native desktop app (requires Rust, yt-dlp, FFmpeg)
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

No API keys, tokens, `.env` files, or private signing keys are stored in this repository.

## License

MIT © 2026 [2platemomo](https://github.com/2platemomo)
