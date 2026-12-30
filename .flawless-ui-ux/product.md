# Product Context — MOMO

## Purpose
MOMO is a free, open-source, superfast universal video and audio downloader inspired by `nexmoe/VidBee`, re-architected with a **Rust + Tauri v2** backend instead of Electron.

## Brand & Ownership
- **Product:** `MOMO`
- **Company / Organization:** `2platemomo`
- **GitHub:** `https://github.com/2platemomo/momo`
- **Design Vibe (matched to user's `renarmusic.pages.dev` site):** Sumi-e Ink & Obsidian
  - Rice Paper Light (default): `#F5F3EE` canvas, `#FBFAF7` elevated surface, `#111110` ink, `#C83226` Hanko Red accent
  - Obsidian Dark (toggle): `#0E0E0D` canvas, `#161614` elevated surface, `#F5F3EE` text, `#D64135` Hanko Red accent
  - Typography: `Instrument Serif` (display/wordmark), `DM Sans` (body/controls), `JetBrains Mono` (metadata, sizes, speeds, ETAs, indices)

## Audience & Prioritized Tasks
1. Paste any video/audio/playlist link (1000+ sites), inspect formats, and start a fast download in 1–2 actions.
2. Monitor active downloads with real speed, ETA, progress, cancel, retry, and reveal-in-folder actions.
3. Search and filter completed downloads in the local Library.
4. Track RSS / channel feeds in Subscriptions and queue new uploads.
5. Configure download directory, parallel fragment concurrency, default quality/format, browser cookies, engine binaries (`yt-dlp`, `FFmpeg`, `aria2c`), and theme.

## Runtime Boundaries
- **Desktop mode (Tauri v2):** Full Rust backend (`tokio`, `reqwest`, `quick-xml`, `yt-dlp`, `FFmpeg`).
- **Browser preview mode:** Explicit `Preview Mode` notice — simulates inspection and queue locally so the interface never misleads users into thinking a remote download ran without the Rust binary.
