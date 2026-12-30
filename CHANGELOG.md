# Changelog

All notable changes to GRABBIT are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.0.7] - 2026-12-30

Translated YouTube subtitles work again, and you can add more than one.

### Added

- Choose several subtitle languages for a video, a playlist or a single playlist entry, and remove any of them with ✕.
- Mark one of them as forced: it is shown by default (with embedding off, the file is named `.forced.srt`). It is still the full subtitle, not a foreign-parts-only one.
- If one language cannot be downloaded, the others still are and the queue names the missing one.

### Fixed

- Temporary files now follow each download: Pause keeps them and Resume carries on; Cancel, removing or a failure delete only that download's files; a completed download leaves none. Before, pausing deleted the partial data, including that of other downloads in the same folder.
- Audio conversion was ignored for downloads that include video: the original audio track was kept.
- YouTube's auto-translated subtitles (for example Italian on an English video) failed with "Too many requests". They are now requested over HTTP/3, which YouTube accepts.
- If subtitles still cannot be downloaded, the video is saved without them and the queue says so, instead of the whole download failing.
- Added `curl-cffi`, needed for the above and to let yt-dlp impersonate a browser when a site asks for it.

**Full Changelog**: https://github.com/klode82/grabbit/compare/v1.0.6...v1.0.7

## [1.0.6] - 2026-12-29

Edit what is already in the queue, and find out why a download fails.

### Added

- A "Copy link" button on every item in the queue.
- An "Edit" button on waiting, failed and cancelled items: change formats, subtitles, folder or advanced options without removing the item. It keeps its place in the queue.
- Analysis and download errors, plus yt-dlp warnings, are now written to `grabbit.log`, with the full error message instead of only the short one shown on screen. Find it in `~/.config/grabbit/` (Linux) or `%APPDATA%\grabbit\` (Windows) and attach it when reporting a problem. The file contains the addresses you analyzed, so look through it before sharing.

**Full Changelog**: https://github.com/klode82/grabbit/compare/v1.0.5...v1.0.6

## [1.0.5] - 2026-12-29

GRABBIT now comes with proper installers for both Windows and Linux, and an up-to-date download engine. No interface changes.

### New ways to install

- **Windows installer** — `GRABBIT-1.0.5-windows-x64-setup.exe` installs for the current user, no administrator rights needed, with a Start menu entry and an optional desktop icon. It is not code-signed, so SmartScreen may warn you: choose *More info → Run anyway*.
- **Debian package** — `grabbit_1.0.5_amd64.deb` for Ubuntu 22.04, Debian 12, Mint 21 and newer. Install it with `sudo apt install ./grabbit_1.0.5_amd64.deb`; FFmpeg comes with it.
- The portable Windows zip and the Linux AppImage are still available.

### Download engine

- yt-dlp moves from 2026.08.19 to 2026.12.12, with yt-dlp-ejs 0.9.0 and Deno 2.9.10.

### For anyone running from source

- Reinstall dependencies: `pip install -r requirements.txt --upgrade`.
- Fixed: the bundled JavaScript runtime (Deno) is now found even when it is not installed in the environment's `scripts` folder.
- Releases are now built and published by GitHub Actions.

**Full Changelog**: https://github.com/klode82/grabbit/compare/v1.0.4...v1.0.5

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
