# Security Policy

## Supported versions

Security fixes are provided for the latest released version of Mirai Stream on
GitHub Releases. The `main` branch is the development version.

## Reporting a vulnerability

Please do **not** open a public issue for security problems. Report them
privately using [GitHub Security Advisories](https://github.com/redmoon0x/Mirai-Stream/security/advisories/new)
on this repository. Include:

- A description of the issue and its impact
- Steps to reproduce or a proof of concept
- Affected version / operating system

Please do not include real Telegram session files, auth keys, API hashes, phone
numbers, or other people's data in a report. Use dummy data or redact secrets.

## Scope

Mirai Stream runs locally, holds a Telegram session in the app data directory,
and starts a localhost-only HTTP server for media playback. Relevant areas
include:

- The local streaming server (authentication token, CORS, URL validation)
- Tauri command input validation (paths, filenames, external URLs)
- Handling of malicious filenames, metadata, or Telegram responses
- Session and credential storage permissions
- External player launching and resume-state files

## Out of scope

- Issues that require access to a user's Telegram account or local machine
- Telegram's own servers and API
- Bugs in VLC, mpv, Windows, WebView2, or third-party metadata providers

## Disclosure

Please allow time for a fix and release before publishing details of a
vulnerability. Reporters are credited in release notes unless they prefer to
remain anonymous.
