# Changelog

All notable changes to GRABBIT are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.0.5] - 2026-12-29

### Added

- Windows installer (`setup.exe`), per-user, no administrator rights needed.
- Debian package (`.deb`) for Debian, Ubuntu, Mint and derivatives.

### Changed

- Download engine updated: yt-dlp 2026.8.19 → 2026.12.12, with yt-dlp-ejs 0.9.0 and Deno 2.9.10.
- Releases are now built and published automatically by GitHub Actions.

### Fixed

- The bundled JavaScript runtime (Deno) is now located through its own package, so building and running from source also works when it is not installed in the environment's `scripts` folder.

## [1.0.4] - 2026-09-18

### Changed

- yt-dlp 2026.06.09 → 2026.08.19.

### Fixed

- YouTube formats going missing and throttled downloads: the JavaScript runtime (Deno) and solver scripts yt-dlp needs are now bundled.

## [1.0.3] - 2026-07-15

### Added

- Separate audio tracks per language for m3u8 streams and playlists.

### Fixed

- Stale selection badges after analyzing a new video.
- Queue counters and badge out of sync after removing an item.
- Global playlist picker merging tracks in different languages.

## [1.0.2] - 2026-07-14

### Added

- Audio conversion to MP3, AAC, OGG, Opus, FLAC or WAV, with a free bitrate setting.

### Fixed

- Windows: application icon, maximize covering the taskbar, playlist accordions stuck after a second playlist.

## [1.0.1] - 2026-06-24

### Added

- Windows build, distributed as a portable zip.

### Fixed

- White/black flash on startup (Windows).

## [1.0.0] - 2026-06-23

- First public release (Linux AppImage).
