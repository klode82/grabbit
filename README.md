<p align="center">
  <img src="app/ui/static/img/logo_full.png" alt="GRABBIT" height="88">
</p>

<p align="center">
  A clean, fast desktop <strong>video download manager</strong> built on top of
  <a href="https://github.com/yt-dlp/yt-dlp">yt-dlp</a> — single videos or whole
  playlists, with a real download queue, native notifications, and a localized interface.
</p>

<p align="center">
  <img alt="Release" src="https://img.shields.io/badge/release-v1.0.7-7C3AED">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Linux%20%7C%20Windows-555?logo=linux&logoColor=white">
  <img alt="Python" src="https://img.shields.io/badge/Python-3.12%2B-3776AB?logo=python&logoColor=white">
  <img alt="PySide6" src="https://img.shields.io/badge/PySide6-Qt%206-41CD52?logo=qt&logoColor=white">
  <img alt="FastAPI" src="https://img.shields.io/badge/FastAPI-0.115%2B-009688?logo=fastapi&logoColor=white">
  <img alt="yt-dlp" src="https://img.shields.io/badge/yt--dlp-2026.12.12-FF0000">
</p>

<p align="center">
  <a href="https://www.buymeacoffee.com/aurigalab" target="_blank" title="buymeacoffee">
    <img src="https://iili.io/JoQ1MeS.md.png"  alt="buymeacoffee-yellow-badge" style="width: 104px;">
  </a>
</p>

<p align="center">
  <img src="docs/screenshot.png" alt="GRABBIT — download queue" width="820">
</p>


---

## Features

- **Single videos & playlists** — automatic link analysis with per-entry format selection.
- **Format control** — choose video quality and codec, audio quality and format, and subtitles, each independently.
- **Output container** — merge to **MP4** or **MKV**, as a global default or per download.
- **Audio conversion** — re-encode the downloaded audio track to MP3, AAC, OGG (Vorbis), Opus, FLAC, or WAV instead of keeping the source as-is, with a free bitrate setting. Works alongside a kept video (audio-only re-encode, video copied untouched) or on audio-only downloads (output container follows the chosen format). Global default in Settings, with a per-download override.
- **Subtitles** — one or more languages per download in SRT / ASS / VTT, optionally embedded in the file, including auto-generated and auto-translated captions; one track can be flagged as forced.
- **Download queue** — concurrent downloads, pause/resume per item or for the whole queue, retry on error, and a clean-up for completed items. The queue is **persisted**, so it survives a restart. Waiting, failed and cancelled items can be edited in place, and every item's link can be copied.
- **Auto-start (optional)** — start downloads on add, or hold them in the queue until you press *Resume All*.
- **Per-download destination** — override the output folder for a single download.
- **Native notifications** — a system notification when a download finishes (only when the window isn't focused).
- **Advanced yt-dlp parameters** — an optional modal exposing extra yt-dlp options, with **savable presets**.
- **Localized** — interface available in **Italian, English, German, Spanish, French, and Portuguese**, with the language auto-detected from your system on first run.
- **Light & dark themes**.
- **Quality-of-life** — frameless custom window, close confirmation when work is in progress, configurable filename template, rate limiting, cookies and proxy support, and a diagnostics panel that opens the log folder.

---

## Requirements

- **FFmpeg** — required to merge separate video/audio streams and for format conversion. GRABBIT detects it automatically (system `PATH`, login-shell `PATH`, or common install locations); if it can't find it, a banner lets you set the path manually in **Settings → FFmpeg**.
  - Ubuntu/Debian/Mint: `sudo apt install ffmpeg`
  - Fedora: `sudo dnf install ffmpeg`
  - Arch: `sudo pacman -S ffmpeg`
- **yt-dlp** (2026.12.12) is bundled with the application — no separate install needed.

See [`CHANGELOG.md`](CHANGELOG.md) for what changed in each version.

---

## Installation

### Linux (AppImage)

Download the latest `GRABBIT-<version>-x86_64.AppImage` from the [Releases page](https://github.com/klode82/grabbit/releases), then:

```bash
chmod +x GRABBIT-<version>-x86_64.AppImage
./GRABBIT-<version>-x86_64.AppImage
```

That's it — the AppImage is self-contained and needs no installation.

### Linux (Debian/Ubuntu/Mint)

Download `grabbit_<version>_amd64.deb` from the [Releases page](https://github.com/klode82/grabbit/releases), then:

```bash
sudo apt install ./grabbit_<version>_amd64.deb
```

FFmpeg is installed with it. Requires Ubuntu 22.04 / Debian 12 or newer.

### Windows

**Installer:** run `GRABBIT-<version>-windows-x64-setup.exe`. It installs for the current user, no administrator rights needed. The installer is not signed, so SmartScreen may warn: choose *More info → Run anyway*.

**Portable:** download the latest `GRABBIT-<version>-windows-x64.zip` from the [Releases page](https://github.com/klode82/grabbit/releases), extract it anywhere, and run `GRABBIT.exe`. Nothing else to set up. FFmpeg is auto-detected the same way as on Linux; point to it manually in **Settings → FFmpeg** if it isn't found.

(A macOS build is planned.)

---

## Usage

1. **Paste a URL** into the input field and let GRABBIT analyze it.
2. **Pick your formats** — video quality/codec, audio, subtitles. Toggle off whatever you don't need.
3. **Add to queue** — downloads start immediately, or wait in the queue if auto-start is off.
4. **Manage the queue** — pause, resume, retry, or remove items from the *Queue* tab.

Defaults (output folder, filename template, formats, language, theme, FFmpeg path, and more) live under **Settings**.

---

## Configuration & data

GRABBIT stores its settings, queue, and log here:

- **Linux / macOS:** `~/.config/grabbit/`
- **Windows:** `%APPDATA%\grabbit\`

Files: `settings.json`, `queue.json`, `grabbit.log`. Deleting `settings.json` resets the app to defaults (and re-runs first-run language detection).

---

## Building from source

```bash
git clone https://github.com/klode82/grabbit.git
cd grabbit
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python main.py
```

On Linux, to also produce the packaged AppImage you need [`appimagetool`](https://github.com/AppImage/appimagetool/releases) on your `PATH`:

```bash
python build.py --appimage
```

`build.py` detects the OS automatically: on Linux it runs PyInstaller against `GRABBIT.spec`, prunes unused Qt modules to slim the bundle, and (with `--appimage`) wraps the result into an AppImage. On Windows it runs PyInstaller against `GRABBIT-win.spec` and zips the result into a versioned `GRABBIT-<version>-windows-x64.zip`. Useful flags: `--no-build`, `--no-prune` (Linux), `--appimage` (Linux), `--deb` (Linux), `--no-zip` (Windows), `--installer` (Windows, needs [Inno Setup 6](https://jrsoftware.org/isinfo.php)).

### Releasing

GitHub Actions ([`build.yml`](.github/workflows/build.yml)) builds the Linux and Windows packages on every push to `main` and every pull request. To publish a release:

1. Set the new version in `app/version.py` and add its section to `CHANGELOG.md`.
2. Commit, then tag and push: `git tag v1.0.7 && git push origin main v1.0.7`.

The tag must match `app/version.py`. The workflow attaches all packages and uses the changelog section as the release notes.

---

## Tech stack

- **Backend:** Python · [pywebview](https://pywebview.flowrl.com/) (native window) · [FastAPI](https://fastapi.tiangolo.com/) + [uvicorn](https://www.uvicorn.org/) (local server) · [PySide6/Qt](https://doc.qt.io/qtforpython/) (WebEngine)
- **Download engine:** [yt-dlp](https://github.com/yt-dlp/yt-dlp) (used as a library)
- **Frontend:** vanilla HTML / CSS / JavaScript, with a small i18n engine and the [Manrope](https://github.com/sharanda/manrope) font
- **Packaging:** [PyInstaller](https://pyinstaller.org/) (onedir) → AppImage

---

## License

Released under the **MIT License** — see [`LICENSE`](LICENSE).

<!-- TODO: confirm the license and add the matching LICENSE file. -->

---

## Acknowledgements

GRABBIT stands on the shoulders of **yt-dlp** and **FFmpeg** — the projects that do the heavy lifting. Thank you to their maintainers.
