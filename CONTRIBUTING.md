# Contributing to Mirai Stream

Thanks for wanting to improve Mirai Stream! Issues, bug reports, docs fixes, and pull requests are all welcome.

## Development setup

Requirements:
- Windows 10/11 (the app currently targets Windows)
- Node.js 20+ and npm
- Rust stable + the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/)
- Microsoft Edge WebView2 Runtime (included with Windows 11)
- VLC or mpv for testing playback

Clone and install:

```bash
git clone https://github.com/redmoon0x/Mirai-Stream.git
cd Mirai-Stream
npm install
```

Create a `.env` file in the repository root with your own Telegram API credentials from [my.telegram.org](https://my.telegram.org):

```env
API_ID=your_api_id_here
API_HASH=your_api_hash_here
```

These credentials are only used at build time. Never commit `.env`, Telegram session files, or your API hash.

Run the app:

```bash
npm run tauri dev
```

## Testing and checks

Please run the same checks as CI before opening a PR:

```bash
# Rust
cd src-tauri
cargo clippy --all-targets -- -D warnings
cargo test
cd ..

# Frontend syntax + UI tests
node --check src/main.js
npm run test:ui
```

The Playwright tests mock the Tauri/Telegram bridge and do not need an account or API credentials. On non-Windows machines set `PLAYWRIGHT_CHANNEL=chromium` after installing Chromium (`npx playwright install chromium`).

## Code style and expectations

- Follow the existing Rust and vanilla-JS conventions; keep modules focused and comment only where logic is not self-evident.
- Keep Tauri command names and serialized response/error shapes compatible with the frontend unless a PR updates both.
- Avoid logging session tokens, API hashes, phone numbers, or file URLs containing tokens.
- Add or update tests for behavior changes. For streaming/cache logic, prefer pure helpers and fake chunk sources where possible.
- Do not add new runtime dependencies without a clear reason.

## Pull requests

- Keep PRs focused on one problem.
- Describe what changed, why, and how you tested it.
- Link related issues (`Fixes #123`).
- UI changes: include a screenshot or short clip if helpful.
- Be patient and kind in review discussions; see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Where to ask

- Use GitHub Issues for bug reports and feature requests.
- Use GitHub Discussions for questions, ideas, and setup help.
- Report security problems privately — see [SECURITY.md](SECURITY.md).

By contributing, you agree that your contributions are licensed under the project's `MIT OR Apache-2.0` license.
