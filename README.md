<div align="center">
  <img src="src/logo.png" alt="Mirai Stream Logo" width="160" style="border-radius: 24px; box-shadow: 0 20px 60px rgba(0,0,0,0.4);">
  
  # Mirai Stream
  
  <p style="font-size: 1.5em; font-weight: bold; margin-bottom: 20px;">
    The Last Streaming App You Will Ever Need.
  </p>

  [![Release](https://img.shields.io/github/v/release/redmoon0x/Mirai-Stream?style=flat-square&color=10b981&label=STABLE)](https://github.com/redmoon0x/Mirai-Stream/releases/latest)
  [![Platform](https://img.shields.io/badge/PLATFORM-WINDOWS-blue?style=flat-square&logo=windows&logoColor=white)](https://github.com/redmoon0x/Mirai-Stream/releases/latest)
  [![Performance](https://img.shields.io/badge/RUST-BLAZING%20FAST-orange?style=flat-square&logo=rust&logoColor=white)](https://www.rust-lang.org/)

  <br>

  <p align="center" style="max-width: 600px; margin: 0 auto;">
    <b>Stop paying for storage. Stop waiting for downloads. Stop settling for mediocre players.</b><br>
    Mirai Stream turns your Telegram account into an infinite, private, high-speed streaming cloud.
  </p>
</div>

<br>

## 🌌 Welcome to the Revolution

Mirai Stream isn't just an update; it's a **quantum leap** forward in how we consume media. We asked a simple question: *Why do we still download files in 2025?*

We built the answer. A native, ultra-lightweight application that bridges the gap between unlimited cloud storage and instant playback. It is, quite simply, the **most advanced personal streaming platform** ever built for Windows.

---

## 💎 Why Mirai Stream is Unrivaled

### 1. 🚀 **Infinite. Instant. Intelligent.**
Forget hard drives. Forget expensive cloud subscriptions. Mirai Stream leverages the **unlimited storage** of Telegram. Upload a 4K movie to Saved Messages (or any channel/group you add as a source), and watch it instantly on Mirai Stream without downloading a single byte first.
*   **Zero Waiting**: A Rust-based streaming engine (Axum + MTProto) buffers ahead and plays instantly.
*   **Original Quality**: No compression. No transcoding. Watch your media exactly as it was meant to be seen — bitrate unmodified.
*   **Multiple Sources**: Not just Saved Messages — search and add any Telegram channel or group as a media source, and browse each one separately.

### 2. ⚡ **Native Performance (Goodbye, Electron bloat)**
While other apps eat your RAM for breakfast, Mirai Stream sips it. Built on **Tauri and Rust**, our backend is bulletproof, secure, and incredibly fast.
*   **Start Time**: Measured in milliseconds.
*   **Footprint**: A fraction of the size of traditional media players.

### 3. 🎨 **A UI That Actually Cares**
We didn't just dump a list of files. We crafted a **Cinema Experience**.
*   **External Player Playback**: One click streams directly to **VLC** or **mpv** with full codec, audio-track, and subtitle support. (HLS.js is used only for in-app trailer previews.)
*   **Auto-Metadata**: Mirai Stream automatically identifies your movies and shows, pulling posters, plot summaries, and ratings straight from IMDb.
*   **Immersive Design**: A "Zinc & Emerald" dark theme that looks stunning on OLED displays.
*   **Local Resume**: Watch progress is saved locally in `resume.json` on this device so you can pick up where you left off. (Your sources list is stored in Telegram Saved Messages.)

### 4. 🔒 **Privacy is Absolute**
Mirai Stream has **NO servers**. We don't see what you watch. We don't track your library.
*   **Direct-to-Telegram**: The app communicates directly with Telegram's MTProto API.
*   **Local-First**: Your session, your cache, and your preferences live on your machine. Period.

---

## 🏆 Mirai Stream vs. The Rest

| Feature | **Mirai Stream** | Traditional Cloud | VLC / MPV |
| :--- | :---: | :---: | :---: |
| **Storage Cost** | **$0.00 / ∞ TB** | $$$ / TB | N/A (Local Only) |
| **Downloads req?** | **NO** | Yes | Yes |
| **UI Experience** | **Netflix-Tier** | File Explorer | Basic Player |
| **Privacy** | **100% Client-Side** | They scan your files | Local Only |
| **Performance** | **Rust Native** | Web Wrappers | Native |

---

## 🛠️ Power User Features
*   **External Player Support**: Love the upscale shaders in **mpv** or **VLC**? One click streams your content directly to them over a local HTTP server.
*   **Download**: Save a file straight to disk instead of streaming it.
*   **Smart Caching**: Recently-fetched message metadata is cached so scrubbing and re-opening a title is instant.
*   **Resume Playback**: Pick up exactly where you left off, every time.

---

## 🏁 Get Started in 30 Seconds

1.  **Download** the [Windows installer (.exe)](https://github.com/redmoon0x/Mirai-Stream/releases/latest/download/Mirai-Stream_0.2.2_x64-setup.exe), or choose `.msi` from [Releases](https://github.com/redmoon0x/Mirai-Stream/releases/latest).
2.  **Login** with your Telegram phone number (direct MTProto authentication — no third-party account needed).
3.  **Watch**. That's it. Your library is already there waiting for you.

---

## 🧑‍💻 Build From Source

```bash
git clone https://github.com/redmoon0x/Mirai-Stream.git
cd Mirai-Stream
npm install
```

Create a `.env` file in the project root with your own Telegram API credentials from [my.telegram.org](https://my.telegram.org):

```
API_ID=your_api_id_here
API_HASH=your_api_hash_here
```

Then run it:

```bash
npm run tauri dev     # development
npm run tauri build   # release installer (.msi / .exe)
```

`.env` is only needed at build time — `build.rs` bakes the credentials straight into the compiled binary, so anyone you share the built installer with can log in without setting anything up themselves.

### UI checks

Run `npm run test:ui` to check navigation, collection filters, search, dialogs, downloads, light mode, and compact layouts. Tests use Microsoft Edge on Windows and mock the Tauri/Telegram bridge; no account or API credentials are needed. Screenshots are saved in `test-results/`.

For other platforms, install Chromium with `npx playwright install chromium` and run with `PLAYWRIGHT_CHANNEL=chromium npm run test:ui`.

---

<div align="center">
  <h3>Don't just watch movies. Experience them.</h3>
  <br>
  <sub>Built with ❤️ using Tauri & Rust. Bringing the cloud to your desktop.</sub>
</div>
