<div align="center">
  <img src="src/logo.png" alt="Mirai Stream logo" width="96" style="border-radius: 20px;" />

  # Mirai Stream

  **Your private media library for Telegram files.**

  A native Windows desktop app that turns files you keep in your own Telegram account into a fast, searchable, zero-server media library.

  [![CI](https://github.com/redmoon0x/Mirai-Stream/actions/workflows/ci.yml/badge.svg)](https://github.com/redmoon0x/Mirai-Stream/actions/workflows/ci.yml)
  [![Release](https://img.shields.io/github/v/release/redmoon0x/Mirai-Stream?label=release&color=10b981)](https://github.com/redmoon0x/Mirai-Stream/releases/latest)
  [![License](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue.svg)](#license)
  [![Tauri](https://img.shields.io/badge/Tauri-2-24c8db?logo=tauri)](https://v2.tauri.app/)
  [![Rust](https://img.shields.io/badge/Rust-MTProto-orange?logo=rust)](https://www.rust-lang.org/)
  [![Platform](https://img.shields.io/badge/platform-Windows-blue?logo=windows)](#requirements)

  [**Website**](https://redmoon0x.github.io/Mirai-Stream/) · [**Try the live demo**](https://redmoon0x.github.io/Mirai-Stream/demo/) · [**Download for Windows**](https://github.com/redmoon0x/Mirai-Stream/releases/latest) · [**Star the repo**](https://github.com/redmoon0x/Mirai-Stream)

  <img src="docs/screenshots/library.webp" alt="Mirai Stream library screenshot" width="880" />
</div>

---

## Why Mirai Stream?

Telegram is a great place to keep videos and audio, but it is not built to be a media library. Mirai Stream connects **directly to your own account** via MTProto and gives those files a proper home:

- **Stream without downloading first.** A Rust streaming engine buffers ahead and serves local HTTP ranges to your media player.
- **Your library, organized.** Group series and episodes automatically, collapse duplicates from multiple chats, and search across every connected source.
- **External players, done properly.** One click streams to **VLC** or **mpv**, tracks playback via VLC's HTTP interface / mpv IPC, and remembers where you left off.
- **Offline downloads with resume.** Save files from Telegram to disk with parallel transfers, progress events, cancellation, and resumable `.part` files.
- **Native and lightweight.** Built with [Tauri 2](https://v2.tauri.app/) and Rust instead of Electron. No developer servers, no telemetry, no accounts beyond your own Telegram login.

### Screenshots

| Collections | Series |
| :---: | :---: |
| ![Collection grid](docs/screenshots/collection.webp) | ![Series episode sheet](docs/screenshots/series.webp) |
| **Search** | **Settings (light mode)** |
| ![Search](docs/screenshots/search.webp) | ![Settings](docs/screenshots/settings-light.webp) |

### Try it without installing

The [**live browser demo**](https://redmoon0x.github.io/Mirai-Stream/demo/) runs the real frontend against a sample library — no account or backend needed.

---

## Requirements

- **Windows 10 or 11**
- **Telegram account** (QR or phone login)
- **VLC or mpv installed separately** for video/audio playback. Mirai Stream does not bundle a media player; the rest of the app (browsing, search, metadata, downloads) works without one.

> **Note:** The app is not affiliated with, endorsed by, or sponsored by Telegram. It only accesses files from your own Telegram account. Use it only with content you have the right to access.

---

## Install

1. Download the latest installer from [**Releases**](https://github.com/redmoon0x/Mirai-Stream/releases/latest) (`.exe` or `.msi`).
2. Run it and sign in with QR or your phone number.
3. Open **Sources** to add chats you already use, or start with **Saved Messages**.
4. Pick something and press **Play** — it opens in VLC/mpv.

**Unsigned build notice:** release installers are currently unsigned, so Windows SmartScreen may show a warning. Choose **More info → Run anyway** after verifying the download came from this repository's Releases page. SHA-256 checksums are included with each release.

---

## Features

- **Saved Messages + chats.** Browse your own Saved Messages or add chats/channels as sources; each source has its own view.
- **Fast search.** Local filtering plus account-wide server-side search across messages (video and document filters run concurrently).
- **Smart organization.** Series detection (`S01E01`, `S01.E01`, `1x01`, `Season 1 Episode 1`, `EP01`, anime-style `Show - 01`), clean title parsing, and cross-source deduplication that keeps the best copy.
- **Artwork & details.** Poster, plot, rating, genres, and cast provided by IMDb/Cinemeta, with title/year validation so noisy filenames do not attach the wrong poster. Results are cached locally for 24 hours.
- **External playback resume.** VLC and mpv playback positions are tracked and saved locally (`resume.json`); byte-range progress from the local stream is used as a fallback.
- **Offline downloads.** Parallel chunk downloads with live progress, cancel, and resume.
- **Light / dark themes** and compact layouts.
- **Source packs.** Export/import your source list without sharing session credentials.

### Privacy

- Direct-to-Telegram communication over MTProto — no developer servers.
- Session, downloads, resume positions, and caches live on your machine in the app data directory.
- Metadata lookups (when artwork is fetched) send only the title query to IMDb/Cinemeta; nothing else leaves your device.
- No analytics, accounts, or tracking.

---

## How it works

```mermaid
flowchart LR
    UI["Tauri WebView UI<br/>(src/main.js)"] -->|Tauri commands| RS["Rust backend (src-tauri)"]
    UI -->|HTTP range / thumbs| AX["Axum loopback server<br/>127.0.0.1 + per-launch token"]
    RS --> TC["TelegramClient facade"]
    TC --> CA["ConnectionActor<br/>grammers 0.12 · SQLite session"]
    TC --> TR["Transfer engine<br/>chunk cache · retry · DC migration"]
    TC --> CAT["Catalog · metadata · caches"]
    AX --> TR
    CA --> TG["Telegram MTProto"]
```

- **`grammers-client` 0.12** provides the MTProto connection (`SenderPool` + SQLite session), authentication, and update stream.
- **`ConnectionActor`** owns the client/session/update stream and publishes lock-free client snapshots; logout/login swaps connections without leaking listeners.
- **Transfer engine** fetches 512 KiB blocks via `upload.getFile` with a shared byte-bounded cache, a global concurrency budget, cross-DC authorization, and retry handling for flood waits and stale file references.
- **Axum** serves `/stream/:id`, `/thumb/:id`, and metadata on a random localhost port protected by a per-launch token; VLC/mpv read ranges from it directly.
- **Frontend** is dependency-light vanilla JS + CSS with a persistent metadata queue and keyed grid updates.

### Repository layout

```
src/                 Frontend HTML/CSS/JS (Tauri WebView)
src-tauri/           Rust backend (Tauri commands, Axum server, Telegram client)
  src/telegram/      grammers client, auth, catalog, media, transfer, peers
  src/server.rs      Local streaming server + metadata proxy
  src/player.rs      VLC/mpv launch + playback tracking
  src/progress.rs    Local resume store
demo/                Mock Tauri bridge for the GitHub Pages demo
docs/                Landing page, screenshots, social preview, generated demo (docs/demo)
tests/               Playwright UI tests (mocked Tauri bridge)
```

---

## Build from source

Prerequisites: Node.js 20+, Rust stable, [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) (WebView2 on Windows), and VLC/mpv for playback testing.

```bash
git clone https://github.com/redmoon0x/Mirai-Stream.git
cd Mirai-Stream
npm install
```

Create `.env` in the repo root with your own Telegram API credentials from [my.telegram.org](https://my.telegram.org):

```env
API_ID=your_api_id_here
API_HASH=your_api_hash_here
```

`build.rs` bakes them into the compiled binary at build time; `.env` is gitignored and never needed at runtime. Forks and contributors should use their own credentials.

```bash
npm run tauri dev        # run in development
npm run tauri build      # build .msi / NSIS installer
npm run build:demo       # regenerate the GitHub Pages demo in docs/demo
npm run test:ui          # Playwright UI tests (mocked bridge)
```

Rust checks:

```bash
cd src-tauri
cargo clippy --all-targets -- -D warnings
cargo test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup, code style, and PR expectations.

---

## Roadmap

- Built-in in-app player for MP4/WebM/audio (external VLC/mpv remains optional for MKV/HEVC)
- macOS and Linux builds
- Playlist and folder views
- More automated tests and benchmarks

Have an idea? Open a [feature request](https://github.com/redmoon0x/Mirai-Stream/issues/new/choose) or start a [discussion](https://github.com/redmoon0x/Mirai-Stream/discussions).

---

## Contributing

Contributions are welcome — bug fixes, tests, docs, and platform work alike.

- Read [CONTRIBUTING.md](CONTRIBUTING.md)
- Follow the [Code of Conduct](CODE_OF_CONDUCT.md)
- Report security issues privately via [SECURITY.md](SECURITY.md)
- Good first issues are labeled [`good first issue`](https://github.com/redmoon0x/Mirai-Stream/labels/good%20first%20issue)

If Mirai Stream is useful to you, **a GitHub star helps other people find it** — thank you!

---

## License

Licensed under either of

- [Apache License, Version 2.0](LICENSE-APACHE)
- [MIT license](LICENSE-MIT)

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in this project shall be dual-licensed as above, without any additional terms or conditions.
