# Changelog

All notable changes to Mirai Stream are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.2] - 2026-12-31

### Fixed
- Improved movie and show title matching for Telegram filenames with release tags and other extra text.
- Fixed media lookups when playing or downloading from Telegram Saved Messages.

## [0.3.1] - 2026-12-31

### Changed
- Redesigned Telegram sign-in and settings for desktop and compact windows.
- Grouped account, appearance, storage, downloads, and source packs in settings. Sign-out now asks for confirmation.
- Added a setting to hide poster artwork and made file details easier to scan.

### Fixed
- QR sign-in now asks for your Telegram two-step verification password after approval. You can retry a mistyped password without rescanning. When the sign-in expires, the app shows a fresh QR code.

## [0.3.0] - 2026-12-27

### Added
- Shared transfer engine with a 96 MiB, single-flight 512 KiB block cache and a
  global concurrency budget for all streaming and offline download requests.
- `moka`-backed message, thumbnail, catalog-page, and sources caches.
- Concurrent video/document catalog searches and a page cache for faster
  library browsing and switching.
- Interactive GitHub Pages demo of the UI with a sample library.
- Open-source project files: dual MIT/Apache-2.0 licenses, contributing guide,
  code of conduct, security policy, issue/PR templates, CI and release
  workflows.
- In-app About links (GitHub star, releases, issue tracker, live demo).
- Dedicated `Mirai Stream` source-pack import remains compatible with old
  `mirai-source-pack` files.

### Changed
- Upgraded Telegram integration from grammers 0.7 to 0.12:
  - SQLite session storage (`teledrive.db`) with one-time import of legacy
    `teledrive.session` files.
  - New `SenderPool` connection model with lock-free client snapshots and a
    single update stream that survives logout/login.
  - QR login migration uses `invoke_in_dc` + home-DC switching instead of a
    second client connection.
  - File blocks are fetched directly with `upload.getFile`, handling
    `FILE_MIGRATE`, cross-DC authorization, flood waits, and stale file
    references without grammers' CDN-redirect panic.
- Cross-source deduplication now uses release-aware filename parsing, exact
  title/year buckets, and runtime-anchored fuzzy matching; duplicate series
  episodes collapse to the best copy.
- Series detection supports `S01E01`, `S01.E01`, `S01 E01`, `1x01`,
  `Season 1 Episode 1`, `Ep01`, and anime-style `Show - 01` grouping.
- Metadata lookups validate title/year matches (and send year/kind hints) so a
  noisy filename cannot attach an unrelated poster.
- Grid rendering reuses existing card nodes, hydrates metadata from a
  persistent queue, and no longer blocks series cards on sequential requests.
- Public release builds target Windows 10/11 and require VLC or mpv for
  playback; the README and UI now state this dependency.

### Fixed
- Title parsing no longer strips real title words such as `English` or `Real`.
- Metadata from IMDb/Cinemeta is rejected when title or year does not match the
  parsed filename.
- Downloads can be cancelled while waiting for a chunk batch.
- Thumbnail MIME types are detected from image bytes instead of always
  returning JPEG.
- Local streaming server CORS is restricted to the app/dev origins, and
  filenames are sent via a sanitized inline `Content-Disposition`.

## [0.2.2] - 2025

- Previous Windows release.

[Unreleased]: https://github.com/redmoon0x/Mirai-Stream/compare/v0.3.2...HEAD
[0.3.2]: https://github.com/redmoon0x/Mirai-Stream/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/redmoon0x/Mirai-Stream/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/redmoon0x/Mirai-Stream/releases/tag/v0.3.0
