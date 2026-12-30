from __future__ import annotations

import mmap
import os
import re
import shutil
import struct
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

import yt_dlp

from app.core.logger import log
from app.core.ffmpeg import resolve_ffmpeg
from app.core.paths import BASE_DIR

# yt-dlp injects ANSI colour codes into _speed_str / _eta_str; strip them
# before sending to the frontend so the UI sees plain text.
_ANSI_RE = re.compile(r'\x1b\[[0-9;]*[a-zA-Z]')


def _strip_ansi(s: str) -> str:
    return _ANSI_RE.sub('', s or '')


# ── YouTube JS challenge solving (EJS) ───────────────────────────────────────
# yt-dlp needs a JavaScript runtime to solve YouTube's signature and n-sig
# challenges. Without one, formats go missing and downloads get throttled. We
# bundle Deno (the pip `deno` wheel, placed by the PyInstaller specs) so users
# install nothing, and point yt-dlp at it explicitly: yt-dlp's own lookup only
# searches the frozen binary's directory on Windows — on Linux it falls back to
# bare PATH, which an AppImage does not have our copy on.
# The solver scripts themselves come from the yt_dlp_ejs package, collected
# automatically by yt-dlp's own PyInstaller hook.


def _deno_path() -> Optional[str]:
    # Frozen first: the spec drops the binary at the bundle root. Only then the
    # deno package's own locator, which knows the venv, user-scheme and
    # pip --target layouts — but whose answer is meaningless once frozen.
    bundled = BASE_DIR / ("deno.exe" if sys.platform == "win32" else "deno")
    if bundled.is_file() and os.access(bundled, os.X_OK):
        return str(bundled)
    try:
        from deno import find_deno_bin
        return find_deno_bin()
    except (ImportError, FileNotFoundError):
        return shutil.which("deno")


# Resolved once at import — the binary does not move while the app runs.
# Left unset if missing so yt-dlp can still try its own PATH lookup.
_JS_RUNTIME_OPTS: dict[str, Any] = {}
_deno = _deno_path()
if _deno:
    _JS_RUNTIME_OPTS["js_runtimes"] = {"deno": {"path": _deno}}
    log.info("JS runtime (EJS): deno at %s", _deno)
else:
    log.warning("JS runtime (EJS): deno not found — YouTube formats may be "
                "missing and downloads throttled")


# ── Audio conversion ─────────────────────────────────────────────────────────
# User-facing format → ffmpeg encoder name, used when the video is kept (the
# audio track is recoded in place during the merge step, container unchanged).
_AUDIO_CONVERT_CODECS = {
    "mp3":  "libmp3lame",
    "aac":  "aac",
    "ogg":  "libvorbis",
    "opus": "libopus",
    "flac": "flac",
    "wav":  "pcm_s16le",
}
# User-facing format → yt-dlp FFmpegExtractAudio preferredcodec, used for
# audio-only downloads (no video to preserve).
_EXTRACT_PREFERRED_CODEC = {
    "mp3": "mp3", "aac": "aac", "ogg": "vorbis",
    "opus": "opus", "flac": "flac", "wav": "wav",
}
# User-facing format → resulting file extension (mirrors yt-dlp's own mapping,
# e.g. "aac" produces an .m4a container).
_AUDIO_CONVERT_EXT = {
    "mp3": "mp3", "aac": "m4a", "ogg": "ogg",
    "opus": "opus", "flac": "flac", "wav": "wav",
}
# Bitrate is meaningless for lossless targets (flac/wav) — omit -b:a for those.
_LOSSY_AUDIO_FORMATS = {"mp3", "aac", "ogg", "opus"}


def _apply_extra_params(ydl_opts: dict, extra: dict) -> None:
    """Map the advanced-modal extra_params dict onto yt-dlp ydl_opts."""
    if not extra:
        return

    def _parse_rate(s: str):
        s = (s or '').strip().upper()
        try:
            if s.endswith('G'): return int(float(s[:-1]) * 1024 ** 3)
            if s.endswith('M'): return int(float(s[:-1]) * 1024 ** 2)
            if s.endswith('K'): return int(float(s[:-1]) * 1024)
            return int(s)
        except (ValueError, TypeError):
            return None

    def _int(v):
        try: return int(v)
        except (ValueError, TypeError): return None

    # ── Network ──────────────────────────────────────────────────────────────
    if extra.get('ratelimit'):
        r = _parse_rate(extra['ratelimit'])
        if r: ydl_opts['ratelimit'] = r
    if extra.get('retries') not in (None, ''):
        v = _int(extra['retries'])
        if v is not None: ydl_opts['retries'] = v
    if extra.get('proxy'):
        ydl_opts['proxy'] = extra['proxy']
    if extra.get('socket_timeout') not in (None, ''):
        v = _int(extra['socket_timeout'])
        if v is not None: ydl_opts['socket_timeout'] = v
    if extra.get('sleep_interval') not in (None, ''):
        v = _int(extra['sleep_interval'])
        if v is not None:
            ydl_opts['sleep_interval'] = v
            ydl_opts['max_sleep_interval'] = v
    if extra.get('geo_bypass'):
        ydl_opts['geo_bypass'] = True
        country = (extra.get('geo_bypass_country') or '').strip().upper()[:2]
        if country: ydl_opts['geo_bypass_country'] = country

    # ── File & Metadata ───────────────────────────────────────────────────────
    if extra.get('writethumbnail'):
        ydl_opts['writethumbnail'] = True
    if extra.get('embedthumbnail') and extra.get('writethumbnail'):
        ydl_opts['embedthumbnail'] = True
        # yt-dlp adds EmbedThumbnailPP automatically when embedthumbnail=True
    if extra.get('writedescription'):
        ydl_opts['writedescription'] = True
    if extra.get('writeinfojson'):
        ydl_opts['writeinfojson'] = True
    if extra.get('addmetadata'):
        ydl_opts['addmetadata'] = True
        # yt-dlp adds FFmpegMetadataPP automatically when addmetadata=True
    if extra.get('embedchapters'):
        ydl_opts['embedchapters'] = True

    # ── SponsorBlock ──────────────────────────────────────────────────────────
    sb_remove = extra.get('sponsorblock_remove') or []
    if sb_remove:
        ydl_opts['sponsorblock_remove'] = sb_remove

    # ── Behaviour ─────────────────────────────────────────────────────────────
    if extra.get('no_overwrites'):
        ydl_opts['nooverwrites'] = True
    if extra.get('prefer_free_formats'):
        ydl_opts['prefer_free_formats'] = True
    if extra.get('keepvideo'):
        ydl_opts['keepvideo'] = True

    # ── HTTP ──────────────────────────────────────────────────────────────────
    if extra.get('user_agent'):
        ydl_opts.setdefault('http_headers', {})['User-Agent'] = extra['user_agent']
    if extra.get('referer'):
        ydl_opts.setdefault('http_headers', {})['Referer'] = extra['referer']


class _DownloadInterrupted(BaseException):
    """Raised inside the yt-dlp progress hook to interrupt a download.

    Inherits from BaseException (not Exception) so it passes through
    yt-dlp's internal ``except Exception`` handlers and propagates out
    of ``ydl.download()``, stopping the transfer cleanly.
    """


# ─────────────────────────────────────────────────────────────────────────────
# Helpers
# ─────────────────────────────────────────────────────────────────────────────

def _fmt_size(b: Optional[int]) -> Optional[str]:
    if b is None:
        return None
    for unit in ("B", "KB", "MB", "GB"):
        if b < 1024:
            return f"{b:.1f} {unit}"
        b /= 1024
    return f"{b:.1f} TB"


def _quality_label(fmt: dict) -> str:
    h = fmt.get("height")
    if h:
        return f"{h}p"
    w = fmt.get("width")
    if w:
        return f"{w}w"
    return fmt.get("format_note") or fmt.get("format_id") or "?"


def _simplify_codec(codec: str) -> str:
    """Return a short, human-readable codec identifier.

    Strips the profile/level suffix (e.g. 'avc1.640028' → 'avc1').
    """
    if not codec or codec.lower() in ("none", ""):
        return ""
    c = codec.lower().split(".")[0]
    MAP = {
        "avc1": "avc1", "h264": "avc1",
        "av01": "av1",  "av1":  "av1",
        "vp9":  "vp9",  "vp09": "vp9",
        "vp8":  "vp8",  "vp08": "vp8",
        "hvc1": "hevc", "hev1": "hevc", "hevc": "hevc", "h265": "hevc",
        "mp4a": "aac",  "aac":  "aac",
        "opus": "opus",
        "vorbis": "vorbis",
        "mp3":  "mp3",
        "flac": "flac",
        "ec-3": "ac3",  "ac-3": "ac3",  "eac3": "ac3",
        "dtse": "dts",  "dtsc": "dts",
    }
    return MAP.get(c, c[:6])   # known → friendly name, unknown → first 6 chars


def _find_output_file(output_dir: str, merge_ext: str = "mp4") -> str:
    """Return the path of the most recently modified file in *output_dir*.

    For video+audio merges, matches ``*.{merge_ext}``.
    For audio-only downloads (merge_ext may be empty / irrelevant), falls back
    to the newest file of any extension modified in the last 5 minutes.
    """
    try:
        d = Path(output_dir).expanduser()

        # Try the primary merge extension first
        if merge_ext:
            files = sorted(
                d.glob(f"*.{merge_ext}"),
                key=lambda f: f.stat().st_mtime,
                reverse=True,
            )
            if files:
                return str(files[0])

        # Fallback: newest non-temp file modified in the last 300 seconds
        import time
        cutoff = time.time() - 300
        candidates = [
            f for f in d.iterdir()
            if f.is_file()
            and f.stat().st_mtime >= cutoff
            and not f.name.startswith(".")
            and not f.suffix in (".ytdl", ".part")
        ]
        if candidates:
            return str(max(candidates, key=lambda f: f.stat().st_mtime))

    except Exception as exc:
        log.warning("_find_output_file failed for '%s': %s", output_dir, exc)
    return ""


# ─────────────────────────────────────────────────────────────────────────────
# Main wrapper
# ─────────────────────────────────────────────────────────────────────────────

# What a download leaves next to its final file: partial data, the separate
# streams awaiting the merge, ffmpeg's work file, subtitle sidecars.
_TEMP_SUFFIX = re.compile(
    r"(\.[\w-]+)+\.(part(-Frag\d+)?|ytdl)"             # partial data
    r"|\.f\d[\w-]*\.\w+|\.temp\.\w+|\.[\w-]+\.(vtt|srt|ass)")


def cleanup_temp_files(options: dict, keep_subs: bool = False) -> None:
    """Delete the temporary files of one download.

    ``_target`` (the file it writes) is reserved to a single queue item, so only
    names made from it are touched; finished files and other downloads are not.
    *keep_subs* spares subtitle files that were asked for as separate files.
    """
    if not options.get("_target"):
        return
    target = Path(options["_target"])
    since = options.get("_since", 0)
    removed: list[str] = []
    try:
        for f in target.parent.iterdir():
            rest = f.name[len(target.stem):] if f.name.startswith(target.stem + ".") else ""
            if not _TEMP_SUFFIX.fullmatch(rest) or (keep_subs and rest.endswith((".vtt", ".srt", ".ass"))):
                continue
            # ctime, not mtime: yt-dlp may give a file the server's date
            if f.is_file() and f.stat().st_ctime >= since - 2:
                f.unlink(missing_ok=True)
                removed.append(f.name)
    except OSError as exc:
        log.warning("Temporary file cleanup failed: %s", exc)
    if removed:
        log.info("Removed temporary files: %s", removed)


def _claim_free_name(base: Path, taken: frozenset = frozenset()) -> Path:
    """*base*, or base_01, base_02, … : the first one neither on disk nor *taken*."""
    candidate, counter = base, 0
    while candidate.exists() or str(candidate) in taken:
        counter += 1
        candidate = base.with_name(f"{base.stem}_{counter:02d}{base.suffix}")
    return candidate


def _requested_subs(options: dict) -> list[dict]:
    """The requested subtitles, forced one first.

    Items queued before multi-subtitle support carry a single ``subtitle_lang``.
    """
    subs = options.get("subtitles")
    if subs is None and options.get("subtitle_lang"):
        subs = [{"lang": options["subtitle_lang"], "auto": options.get("subtitle_auto")}]
    return sorted(subs or [], key=lambda s: not s.get("forced"))


def _flag_forced_tx3g(video: Path) -> None:
    """Set the "all samples forced" bits on the first subtitle track of an MP4.

    MP4 records "forced" twice and ffmpeg writes only the track label, leaving
    the tx3g ``displayFlags`` at zero. One byte is changed in place.
    """
    containers = (b"moov", b"trak", b"mdia", b"minf", b"stbl")

    def first_tx3g(m, start: int, end: int) -> Optional[int]:
        while start + 8 <= end:
            size, kind = struct.unpack_from(">I4s", m, start)
            head = 8
            if size == 1:  # 64-bit box size
                size, head = struct.unpack_from(">Q", m, start + 8)[0], 16
            if size < head:
                break
            if kind in containers:
                found = first_tx3g(m, start + head, start + size)
                if found is not None:
                    return found
            # stsd: version/flags + entry count, then size, "tx3g", 8 bytes, displayFlags
            elif kind == b"stsd" and m[start + head + 12:start + head + 16] == b"tx3g":
                return start + head + 24
            start += size
        return None

    try:
        with open(video, "r+b") as f, mmap.mmap(f.fileno(), 0) as m:
            at = first_tx3g(m, 0, len(m))
            if at is None:
                log.warning("No subtitle track to flag as forced in %s", video)
            else:
                m[at] |= 0xC0
    except (OSError, ValueError, struct.error) as exc:
        log.warning("Could not flag the forced subtitle in %s: %s", video, exc)


def _rename_forced_sub(video: Path, lang: str) -> None:
    """``name.it.srt`` -> ``name.it.forced.srt``, the name players recognise."""
    for ext in ("srt", "ass", "vtt"):
        side = video.with_name(f"{video.stem}.{lang}.{ext}")
        if side.is_file():
            side.replace(video.with_name(f"{video.stem}.{lang}.forced.{ext}"))


class _YoutubeDL(yt_dlp.YoutubeDL):
    """yt-dlp, fetching YouTube's auto-translated subtitles over HTTP/3.

    YouTube answers HTTP 429 to those requests (the ones with ``tlang=``) over
    HTTP/1.1 and HTTP/2, but serves them over HTTP/3, as browsers use.
    """

    def dl(self, name, info, subtitle=False, test=False):
        url = info.get("url") or ""
        if subtitle and "youtube.com/api/timedtext" in url and "tlang=" in url \
                and not self.params.get("proxy"):   # HTTP/3 can't go through a proxy
            try:
                from curl_cffi import CurlHttpVersion, requests
                r = requests.get(url, http_version=CurlHttpVersion.V3ONLY, timeout=30)
                r.raise_for_status()
                Path(name).write_bytes(r.content)
                log.info("Translated subtitles fetched over HTTP/3: %s", name)
                return True, True
            except Exception as exc:  # e.g. a network that blocks UDP
                log.warning("HTTP/3 subtitle request failed (%s), using the normal one", exc)
        return super().dl(name, info, subtitle, test)


class YTDLPWrapper:
    """Thin wrapper around yt-dlp for GRABBIT.

    All methods are synchronous — run them in a thread executor from async
    code (see api/routes.py).
    """

    # ── Analysis ─────────────────────────────────────────────────────────────

    def analyze(self, url: str) -> dict:
        """Extract full metadata for *url* without downloading anything."""
        log.info("Analyzing URL: %s", url)
        opts: dict[str, Any] = {
            "quiet":             True,
            "no_warnings":       True,
            "logger":            log,
            "extract_flat":      "discard_in_playlist",
            # Skip unavailable / private / geo-blocked entries in playlists
            # instead of raising an error for the whole playlist.
            "ignoreerrors":      True,
            **_JS_RUNTIME_OPTS,
        }
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
            info = ydl.sanitize_info(info)

        entry_type = info.get("_type", "video")
        log.info("Analysis complete — type=%s title=%s", entry_type, info.get("title"))

        if entry_type == "playlist":
            return self._parse_playlist(info)
        return self._parse_video(info)

    def analyze_playlist_entry(self, url: str) -> dict:
        """Fully analyse a single video URL that was part of a playlist."""
        return self.analyze(url)

    # ── Parsing ──────────────────────────────────────────────────────────────

    def _parse_video(self, info: dict) -> dict:
        raw_formats = info.get("formats") or []

        video_formats: list[dict] = []
        audio_formats: list[dict] = []

        for f in raw_formats:
            vcodec = f.get("vcodec") or "none"
            acodec = f.get("acodec") or "none"

            base = {
                "format_id": f.get("format_id"),
                "ext": f.get("ext"),
                "filesize": f.get("filesize") or f.get("filesize_approx"),
                "filesize_human": _fmt_size(f.get("filesize") or f.get("filesize_approx")),
                "protocol": f.get("protocol"),
            }

            if vcodec != "none":
                video_formats.append({
                    **base,
                    "height":        f.get("height"),
                    "width":         f.get("width"),
                    "fps":           f.get("fps"),
                    "vcodec":        vcodec,
                    "acodec":        acodec,
                    "codec":         _simplify_codec(vcodec),   # human-readable
                    "tbr":           f.get("tbr"),
                    "quality_label": _quality_label(f),
                    "combined":      acodec != "none",
                })
            elif acodec != "none":
                audio_formats.append({
                    **base,
                    "acodec":   acodec,
                    "codec":    _simplify_codec(acodec),        # human-readable
                    "abr":      f.get("abr"),
                    "asr":      f.get("asr"),
                    "language": f.get("language"),
                    "language_preference": f.get("language_preference", 0),
                    "quality_label": (
                        f"{int(f['abr'])}k" if f.get("abr") else _simplify_codec(acodec)
                    ),
                })

        # Sort: highest quality first
        video_formats.sort(key=lambda x: (x.get("height") or 0), reverse=True)
        audio_formats.sort(key=lambda x: (x.get("abr") or 0), reverse=True)

        subtitles = self._parse_subtitles(info)
        has_subs = bool(subtitles["manual"] or subtitles["automatic"])

        return {
            "type": "video",
            "id": info.get("id"),
            "title": info.get("title"),
            "duration": info.get("duration"),          # seconds
            "duration_string": info.get("duration_string"),
            "thumbnail": info.get("thumbnail"),
            "uploader": info.get("uploader") or info.get("channel"),
            "webpage_url": info.get("webpage_url"),
            "extractor": info.get("extractor_key") or info.get("extractor"),
            "video_formats": video_formats,
            "audio_formats": audio_formats,
            "subtitles": subtitles,
            "has_subtitles": has_subs,
            "best_video": video_formats[0] if video_formats else None,
            "best_audio": audio_formats[0] if audio_formats else None,
            "format_count": {
                "video": len(video_formats),
                "audio": len(audio_formats),
            },
        }

    def _parse_playlist(self, info: dict) -> dict:
        entries = info.get("entries") or []
        # entries are stubs at this point (extract_flat)
        stubs = []
        for e in entries:
            if e is None:
                continue
            stubs.append({
                "id": e.get("id"),
                "title": e.get("title") or e.get("id"),
                "url": e.get("url") or e.get("webpage_url"),
                "duration": e.get("duration"),
                "thumbnail": e.get("thumbnail"),
            })

        return {
            "type": "playlist",
            "id": info.get("id"),
            "title": info.get("title"),
            "uploader": info.get("uploader") or info.get("channel"),
            "webpage_url": info.get("webpage_url"),
            "extractor": info.get("extractor_key") or info.get("extractor"),
            "count": len(stubs),
            "entries": stubs,
        }

    def _parse_subtitles(self, info: dict) -> dict:
        result: dict[str, dict] = {"manual": {}, "automatic": {}}

        for lang, subs in (info.get("subtitles") or {}).items():
            if subs:
                result["manual"][lang] = [s.get("ext") for s in subs if s.get("ext")]

        for lang, subs in (info.get("automatic_captions") or {}).items():
            if subs:
                result["automatic"][lang] = [s.get("ext") for s in subs if s.get("ext")]

        return result

    # ── Download ─────────────────────────────────────────────────────────────

    def download(
        self,
        url: str,
        options: dict,
        progress_callback: Optional[Callable[[dict], None]] = None,
        stop_event: Optional[threading.Event] = None,
        claim: Callable[[Path], Path] = _claim_free_name,
    ) -> str:
        """Download *url* with *options*. Blocks until complete.

        Returns the path of the final output file, or an empty string on failure.
        If *stop_event* is set during the download, raises ``_DownloadInterrupted``
        (a BaseException subclass) so the caller can handle pause/cancel cleanly.
        """

        # Bail out immediately if already interrupted before the download starts.
        # This avoids wasting time on the metadata peek for cancelled items.
        if stop_event and stop_event.is_set():
            raise _DownloadInterrupted("Download cancelled before start")

        def _hook(d: dict) -> None:
            # Check for pause/cancel between every progress update.
            # _DownloadInterrupted is a BaseException — it passes through
            # yt-dlp's own try/except Exception handlers.
            if stop_event and stop_event.is_set():
                raise _DownloadInterrupted("Download interrupted by user")
            if not progress_callback:
                return
            status = d.get("status")
            if status == "downloading":
                total      = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                downloaded = d.get("downloaded_bytes") or 0
                percent    = (downloaded / total * 100) if total else 0
                progress_callback({
                    "status":    "downloading",
                    "percent":   round(percent, 1),
                    "downloaded": downloaded,
                    "total":     total,
                    "speed":     _strip_ansi(d.get("_speed_str", "")),
                    "eta":       _strip_ansi(d.get("_eta_str", "")),
                    "filename":  d.get("filename", ""),
                })
            elif status == "finished":
                log.info("Download stream finished: %s", d.get("filename", ""))
                progress_callback({
                    "status":   "finished",
                    "filename": d.get("filename", ""),
                })
            elif status == "error":
                log.error("yt-dlp hook reported error for: %s", url)
                progress_callback({"status": "error"})

        # ── Format selector ───────────────────────────────────────────────────
        fmt_video = options.get("format_video", "")
        fmt_audio = options.get("format_audio", "")

        if fmt_video and fmt_audio:
            fmt_selector = f"{fmt_video}+{fmt_audio}/bestvideo+bestaudio/best"
        elif fmt_video:
            # Video only — no audio track
            fmt_selector = f"{fmt_video}/bestvideo/best"
        elif fmt_audio:
            # Audio only — no video track
            fmt_selector = f"{fmt_audio}/bestaudio/best"
        else:
            fmt_selector = "bestvideo+bestaudio/best"

        output_dir = options.get("output_dir", ".")
        merge_ext  = options.get("merge_output_format", "mp4")

        # Audio conversion (optional): for an audio-only download the final
        # container follows the chosen conversion format rather than
        # merge_output_format, so the collision-check peek below and
        # _find_output_file() at the end look for the right extension.
        audio_convert = options.get("audio_convert") or None
        if audio_convert and not fmt_video and audio_convert.get("format") in _AUDIO_CONVERT_EXT:
            merge_ext = _AUDIO_CONVERT_EXT[audio_convert["format"]]

        Path(output_dir).expanduser().mkdir(parents=True, exist_ok=True)

        base_tpl = options.get("output_template") or f"{output_dir}/%(title)s.%(ext)s"

        # ── Counter-safe filename ─────────────────────────────────────────────
        # Ask yt-dlp for the exact filename it would use, then add _01/_02/…
        # if it is already taken. This avoids sanitisation mismatches between
        # our own string processing and yt-dlp's internal logic. The name is
        # remembered so that a resumed download carries on in the same files.
        actual_tpl   = base_tpl
        use_overwrite = False
        target = Path(options["_target"]) if options.get("_target") else None
        if target is None:
            try:
                peek_opts: dict[str, Any] = {
                    "quiet": True,
                    "no_warnings": True,
                    "logger":            log,
                    "outtmpl": base_tpl,
                    **_JS_RUNTIME_OPTS,
                }
                with yt_dlp.YoutubeDL(peek_opts) as ydl_peek:
                    peek_info = ydl_peek.extract_info(url, download=False)
                    peek_info = ydl_peek.sanitize_info(peek_info)
                    raw_name  = ydl_peek.prepare_filename(peek_info)

                options["_since"] = time.time()
                target = claim(Path(raw_name).with_suffix(f".{merge_ext}"))
                options["_target"] = str(target)
            except Exception as exc:
                log.warning(
                    "Could not peek output filename (%s) — will overwrite if exists", exc
                )
                use_overwrite = True
        if target:
            actual_tpl = str(target.parent / (target.stem.replace("%", "%%") + ".%(ext)s"))

        log.info("Starting download: url=%s format=%s output=%s",
                 url, fmt_selector, actual_tpl)

        ydl_opts: dict[str, Any] = {
            "format":               fmt_selector,
            "outtmpl":              actual_tpl,
            "progress_hooks":       [_hook],
            "quiet":                True,
            "no_warnings":          True,
            "logger":            log,
            "merge_output_format":  merge_ext,
            **_JS_RUNTIME_OPTS,
        }

        # Point yt-dlp at ffmpeg explicitly (configured path → PATH → common
        # locations). Its own PATH-based detection is unreliable in a frozen/
        # AppImage context, which is why a system ffmpeg that works in a
        # terminal can still be reported as "not installed" by the packaged
        # app. If unresolved, leave the key unset so yt-dlp can still try PATH.
        _ffmpeg = resolve_ffmpeg()
        if _ffmpeg:
            ydl_opts["ffmpeg_location"] = _ffmpeg
            log.debug("Using ffmpeg at %s", _ffmpeg)
        else:
            log.warning("ffmpeg not found (configured, PATH, or common locations)")

        if use_overwrite:
            ydl_opts["overwrites"] = True

        # Audio-only downloads don't need merging — drop the key so yt-dlp
        # just extracts the audio container as-is.
        if fmt_audio and not fmt_video:
            ydl_opts.pop("merge_output_format", None)

        if audio_convert and audio_convert.get("format") in _AUDIO_CONVERT_CODECS:
            conv_format  = audio_convert["format"]
            conv_bitrate = audio_convert.get("bitrate")
            lossy        = conv_format in _LOSSY_AUDIO_FORMATS

            if fmt_video:
                # Keep the video stream untouched (-c:v copy) and only recode
                # the audio track during the merge step, so the output stays
                # inside the chosen container (mp4/mkv) instead of becoming
                # an audio-only file.
                args = ["-c:v", "copy", "-c:a", _AUDIO_CONVERT_CODECS[conv_format]]
                if lossy and conv_bitrate:
                    args += ["-b:a", f"{conv_bitrate}k"]
                ydl_opts.setdefault("postprocessor_args", {})["merger"] = args
            else:
                pp = {
                    "key":            "FFmpegExtractAudio",
                    "preferredcodec": _EXTRACT_PREFERRED_CODEC[conv_format],
                }
                if lossy and conv_bitrate:
                    pp["preferredquality"] = str(conv_bitrate)
                ydl_opts.setdefault("postprocessors", []).append(pp)

        if options.get("continuedl"):
            ydl_opts["continuedl"] = True

        subs = _requested_subs(options)
        if subs:
            ydl_opts["writesubtitles"]           = True
            ydl_opts["subtitleslangs"]            = [s["lang"] for s in subs]
            ydl_opts["sleep_interval_subtitles"]  = 1
            if any(s.get("auto") for s in subs):
                ydl_opts["writeautomaticsub"] = True

            pps     = ydl_opts.setdefault("postprocessors", [])
            sub_fmt = options.get("subtitle_format", "vtt")

            # Step 1 — convert format (must happen BEFORE embed)
            if sub_fmt and sub_fmt != "vtt":
                pps.append({
                    "key":    "FFmpegSubtitlesConvertor",
                    "format": sub_fmt,
                })

            # Step 2 — embed into container (after conversion)
            # Added to the explicit list so it runs AFTER the convertor.
            # Do NOT also set ydl_opts["embedsubtitles"] = True: that would
            # let yt-dlp insert a second FFmpegEmbedSubtitlePP *before* ours.
            if options.get("embed_subs"):
                pps.append({"key": "FFmpegEmbedSubtitle"})
                # The forced track is first in the list, so it is stream s:0
                if subs[0].get("forced"):
                    ydl_opts.setdefault("postprocessor_args", {})["embedsubtitle+ffmpeg_o"] = [
                        "-disposition:s", "0", "-disposition:s:0", "default+forced"]

        if options.get("rate_limit"):
            ydl_opts["ratelimit"] = options["rate_limit"]

        if options.get("cookies_file"):
            ydl_opts["cookiefile"] = options["cookies_file"]

        # Apply advanced modal params (override / extend any already-set opts)
        extra = options.get("extra_params") or {}
        if extra:
            log.info("[GRABBIT] extra_params ricevuti dalla modal: %s", extra)
        _apply_extra_params(ydl_opts, extra)

        # Log final yt-dlp options for verification (exclude verbose/internal keys)
        _SKIP = {'outtmpl', 'progress_hooks', 'logger', 'postprocessors', 'http_headers'}
        loggable = {k: v for k, v in ydl_opts.items() if k not in _SKIP}
        log.info("[GRABBIT] ydl_opts finali → %s", loggable)
        if 'postprocessors' in ydl_opts:
            log.info("[GRABBIT] postprocessors → %s",
                     [pp.get('key') for pp in ydl_opts['postprocessors']])
        if 'http_headers' in ydl_opts:
            log.info("[GRABBIT] http_headers → %s", list(ydl_opts['http_headers'].keys()))

        options.pop("subs_skipped", None)
        try:
            with _YoutubeDL(ydl_opts) as ydl:
                ydl.download([url])
        except yt_dlp.utils.DownloadError as exc:
            # A subtitle failure (typically HTTP 429) must not cost the video:
            # retry without them and flag the item so the UI says so.
            found = re.search(r"video subtitles for '([^']+)'", str(exc))
            if not subs or not found:
                cleanup_temp_files(options)
                raise
            failed = found.group(1)
            log.warning("Subtitles '%s' failed, downloading without them: %s", failed, url)
            retry = {**options, "subtitle_lang": None,
                     "subtitles": [s for s in subs if s["lang"] != failed]}
            path = self.download(url, retry, progress_callback, stop_event)
            options["subs_skipped"] = [failed, *retry.get("subs_skipped", [])]
            return path
        except Exception:   # pause/cancel is a BaseException, handled by the queue
            cleanup_temp_files(options)
            raise

        final_path = (str(target) if target and target.is_file()
                      else _find_output_file(output_dir, merge_ext))
        if subs and subs[0].get("forced") and final_path:
            if not options.get("embed_subs"):
                _rename_forced_sub(Path(final_path), subs[0]["lang"])
            elif final_path.endswith(".mp4"):
                _flag_forced_tx3g(Path(final_path))
        cleanup_temp_files(options, keep_subs=not options.get("embed_subs"))
        log.info("Final output file: %s", final_path or "(not found)")
        return final_path
