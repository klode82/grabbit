import threading
import time
import socket
import sys
import os

# Qt WebEngine reads QTWEBENGINE_CHROMIUM_FLAGS at initialisation time,
# which happens during 'import webview' below — not inside main().
# The flags must therefore be set at module level, before the import.
if sys.platform == "linux":
    _gtk_available = False
    try:
        import gi  # noqa: F401
        _gtk_available = True
    except ImportError:
        pass

    if not _gtk_available:
        # --disable-gpu  : prevents black screen on systems with dma_buf issues
        # --log-level=3  : silences internal Chromium noise in the terminal
        os.environ.setdefault(
            "QTWEBENGINE_CHROMIUM_FLAGS",
            "--disable-gpu --log-level=3",
        )
    del _gtk_available

import uvicorn
import webview


def find_free_port() -> int:
    """Bind to port 0 to let the OS assign a free port, then return it."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("", 0))
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        return s.getsockname()[1]


def start_server(port: int) -> None:
    """Create the FastAPI app and run it with uvicorn on the given port."""
    from app.server import create_app
    app = create_app()
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="error")


def wait_for_server(port: int, timeout: float = 10.0) -> bool:
    """Poll until the local server accepts connections or the timeout expires."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.5):
                return True
        except (ConnectionRefusedError, OSError):
            time.sleep(0.1)
    return False


def detect_linux_gui() -> str | None:
    """
    Detect the best available pywebview GUI backend on Linux.

    Tries GTK first (lighter, native on most distros), then Qt.
    Returns None on non-Linux platforms — macOS and Windows use their
    own native webview automatically and don't need an explicit backend.
    """
    if sys.platform != "linux":
        return None

    # Try GTK (requires python3-gi system package)
    try:
        import gi  # noqa: F401
        return "gtk"
    except ImportError:
        pass

    # Try Qt (PySide6 / PyQt6 installed via pip)
    try:
        import qtpy  # noqa: F401
        return "qt"
    except ImportError:
        pass

    # Neither found — let pywebview raise its own error with instructions
    return None


class GrabbitAPI:
    """Python functions exposed to the web UI via pywebview's JS bridge.

    Methods here are callable from JavaScript as:
        await window.pywebview.api.method_name(args)
    """

    def minimize_window(self) -> None:
        """Minimize the application window."""
        try:
            import webview as _wv
            _wv.windows[0].minimize()
        except Exception as exc:
            from app.core.logger import log
            log.debug("minimize_window: %s", exc)

    def maximize_window(self) -> None:
        """Toggle maximize / restore the application window."""
        # Linux: the window is frameless at the Qt level, so drive Qt directly.
        if sys.platform == "linux":
            try:
                from PySide6.QtWidgets import QApplication, QMainWindow
                app = QApplication.instance()
                if not app:
                    return
                for w in app.topLevelWidgets():
                    if isinstance(w, QMainWindow) and w.isVisible():
                        if w.isMaximized():
                            w.showNormal()
                        else:
                            w.showMaximized()
                        return
            except Exception as exc:
                from app.core.logger import log
                log.debug("maximize_window (qt): %s", exc)
            return

        # Windows: the window is frameless (FormBorderStyle.None), and WinForms'
        # native WindowState.Maximized on a borderless form fills the monitor's
        # full bounds instead of its work area, covering the taskbar. Emulate
        # maximize instead by resizing/moving to the current monitor's work area.
        if sys.platform == "win32":
            try:
                self._toggle_maximize_windows()
            except Exception as exc:
                from app.core.logger import log
                log.debug("maximize_window (win32): %s", exc)
            return

        # macOS: pywebview's native maximize/restore.
        try:
            w = webview.windows[0]
            if getattr(self, "_maximized", False):
                w.restore()
                self._maximized = False
            else:
                w.maximize()
                self._maximized = True
        except Exception as exc:
            from app.core.logger import log
            log.debug("maximize_window (native): %s", exc)

    def _toggle_maximize_windows(self) -> None:
        """Windows-only soft maximize/restore that respects the taskbar.

        pywebview's native maximize() sets WindowState.Maximized, which on a
        borderless (frameless) WinForms window fills the monitor's full
        bounds rather than its work area — there's no window chrome for
        Windows to use when computing the maximized size, so it overlaps the
        taskbar. Instead we resize/move the window to the current monitor's
        work area ourselves, and restore the previous bounds on toggle-off.
        """
        import ctypes
        from ctypes import wintypes

        w = webview.windows[0]
        if getattr(self, "_maximized", False):
            x, y, width, height = self._restore_bounds
            w.resize(width, height)
            w.move(x, y)
            self._maximized = False
            return

        self._restore_bounds = (w.x, w.y, w.width, w.height)

        class MONITORINFO(ctypes.Structure):
            _fields_ = [
                ("cbSize", wintypes.DWORD),
                ("rcMonitor", wintypes.RECT),
                ("rcWork", wintypes.RECT),
                ("dwFlags", wintypes.DWORD),
            ]

        MONITOR_DEFAULTTONEAREST = 2
        form = w.native
        hwnd = form.Handle.ToInt32()
        monitor = ctypes.windll.user32.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)
        info = MONITORINFO()
        info.cbSize = ctypes.sizeof(MONITORINFO)
        ctypes.windll.user32.GetMonitorInfoW(monitor, ctypes.byref(info))

        scale = form._scale
        work = info.rcWork
        x = int(work.left / scale)
        y = int(work.top / scale)
        width = int((work.right - work.left) / scale)
        height = int((work.bottom - work.top) / scale)

        w.resize(width, height)
        w.move(x, y)
        self._maximized = True

    def start_drag(self) -> None:
        """Begin a native window move (frameless drag) — Linux/Qt only.

        On Linux the window is made frameless at the Qt level after init, so we
        hand off to the window manager's native move via startSystemMove(). On
        Windows/macOS the frameless window is native and dragging is handled
        differently (Stage 2), so this is a no-op there.
        """
        if sys.platform != "linux":
            return
        try:
            from PySide6.QtWidgets import QApplication, QMainWindow
            app = QApplication.instance()
            if not app:
                return
            for w in app.topLevelWidgets():
                if isinstance(w, QMainWindow) and w.isVisible():
                    handle = w.windowHandle()
                    if handle:
                        handle.startSystemMove()
                    return
        except Exception as exc:
            from app.core.logger import log
            log.debug("start_drag: %s", exc)

    def close_window(self) -> None:
        """Terminate the application immediately."""
        import os
        os._exit(0)

    def pick_folder(self) -> str:
        """Open a native folder-picker dialog and return the selected path.

        Returns an empty string if the user cancels or the dialog fails.
        Uses pywebview's built-in FOLDER_DIALOG so no extra dependency is needed.
        """
        try:
            import webview as _wv
            result = _wv.windows[0].create_file_dialog(_wv.FOLDER_DIALOG)
            return result[0] if result else ""
        except Exception as exc:
            from app.core.logger import log
            log.warning("pick_folder failed: %s", exc)
            return ""

    def pick_file(self) -> str:
        """Open a native file-picker dialog and return the selected file path.

        Used to let the user point GRABBIT at an ffmpeg binary. Returns an
        empty string if the user cancels or the dialog fails.
        """
        try:
            import webview as _wv
            result = _wv.windows[0].create_file_dialog(_wv.OPEN_DIALOG)
            return result[0] if result else ""
        except Exception as exc:
            from app.core.logger import log
            log.warning("pick_file failed: %s", exc)
            return ""

    def get_clipboard(self) -> str:
        """Return the current clipboard text, or an empty string on failure.

        Uses pyperclip for cross-platform support (xclip/xsel on Linux,
        pbpaste on macOS, win32 on Windows).
        """
        try:
            import pyperclip
            return pyperclip.paste() or ""
        except Exception:
            return ""

    def set_clipboard(self, text: str) -> bool:
        """Copy *text* to the clipboard. False if no clipboard tool is available."""
        try:
            import pyperclip
            pyperclip.copy(text)
            return True
        except Exception as exc:
            log.warning("set_clipboard failed: %s", exc)
            return False

    def get_log_path(self) -> str:
        """Return the absolute path to GRABBIT's log file."""
        from app.core.logger import get_log_path
        return get_log_path()

    def open_log_folder(self) -> None:
        """Open the system file manager at GRABBIT's log folder.

        Reuses open_folder(), which selects the file itself on macOS/Windows
        and opens the containing directory on Linux.
        """
        from app.core.logger import get_log_path
        self.open_folder(get_log_path())

    def notify(self, title: str, body: str) -> None:
        """Show a native OS notification.

        Called from the web UI when a download completes or fails AND the
        window is not focused (the UI makes that decision via document
        .hasFocus()). The icon is passed when present; backends that can't use
        it ignore it gracefully.
        """
        from app.core.notifier import notify as _notify
        from app.core.paths import ASSETS_DIR
        _icon = ASSETS_DIR / "icon.png"
        _notify(title, body, str(_icon) if _icon.exists() else None)

    def open_file(self, path: str) -> None:
        """Open a file with the system's default application."""
        if not path or not path.strip():
            from app.core.logger import log
            log.warning("open_file called with empty path — ignoring")
            return
        import subprocess
        try:
            if sys.platform == "darwin":
                subprocess.Popen(["open", path])
            elif sys.platform == "win32":
                os.startfile(path)  # type: ignore[attr-defined]
            else:
                subprocess.Popen(["xdg-open", path])
        except Exception as exc:
            from app.core.logger import log
            log.error("open_file failed for '%s': %s", path, exc)

    def open_folder(self, path: str) -> None:
        """Open the folder containing *path* in the system file manager."""
        if not path or not path.strip():
            from app.core.logger import log
            log.warning("open_folder called with empty path — ignoring")
            return
        import subprocess
        from pathlib import Path as _Path
        folder = str(_Path(path).parent)
        try:
            if sys.platform == "darwin":
                # -R selects the file inside Finder
                subprocess.Popen(["open", "-R", path])
            elif sys.platform == "win32":
                subprocess.Popen(["explorer", f"/select,{path}"])
            else:
                subprocess.Popen(["xdg-open", folder])
        except Exception as exc:
            from app.core.logger import log
            log.error("open_folder failed for '%s': %s", folder, exc)

    def open_url(self, url: str) -> None:
        """Open *url* in the system's default browser."""
        if not url or not url.strip():
            return
        import subprocess
        try:
            if sys.platform == "darwin":
                subprocess.Popen(["open", url])
            elif sys.platform == "win32":
                subprocess.Popen(["start", url], shell=True)
            else:
                subprocess.Popen(["xdg-open", url])
        except Exception as exc:
            from app.core.logger import log
            log.error("open_url failed for '%s': %s", url, exc)


def main() -> None:
    # Detect GUI backend before doing anything else so we can apply
    # the correct environment flags before Qt WebEngine initialises.
    gui_backend = detect_linux_gui()

    port = find_free_port()

    # Start the FastAPI server in a daemon thread so it exits with the app.
    server_thread = threading.Thread(
        target=start_server,
        args=(port,),
        daemon=True,
        name="grabbit-server",
    )
    server_thread.start()

    if not wait_for_server(port):
        print("[GRABBIT] ERROR: Server failed to start within timeout.", file=sys.stderr)
        sys.exit(1)

    print(f"[GRABBIT] Server running at http://127.0.0.1:{port}")
    from yt_dlp.version import __version__ as _ytdlp_version
    print(f"[GRABBIT] yt-dlp {_ytdlp_version}")

    # Resolve icon path — bundled under assets/ (frozen-aware via paths.py)
    from app.core.paths import ASSETS_DIR
    _icon_png = ASSETS_DIR / "icon.png"

    # Frameless window. On Windows/macOS pywebview's native frameless works, so
    # we create it frameless directly. On Linux that path segfaults with the Qt
    # backend, so there we create a normal window and strip the frame at the Qt
    # level after init (see _set_app_icon → _apply_frameless).
    _native_frameless = sys.platform != "linux"

    window = webview.create_window(
        title="GRABBIT",
        url=f"http://127.0.0.1:{port}",
        width=960,
        height=700,
        min_size=(720, 540),
        resizable=True,
        frameless=_native_frameless,
        easy_drag=False,          # dragging handled separately (Stage 2)
        background_color="#F2F2F7",   # matches the light theme — avoids a white/black flash on init
        text_select=False,
        # Expose Python functions to JavaScript via window.pywebview.api
        js_api=GrabbitAPI(),
    )

    def _on_closing() -> bool:
        """Intercept OS-level close requests (Alt+F4, Cmd+Q, window manager)
        and route them through the same in-app confirmation as the custom
        title-bar button.

        We delegate to the UI's requestClose(), which shows the inline
        confirmation when a download or analysis is in progress and performs
        the real exit via os._exit(0) on confirmation. Returning False cancels
        the *native* close so the window stays put until the JS flow decides —
        this never traps the user, because a confirmed (or idle) quit calls
        close_window() → os._exit(0) regardless.

        If the UI can't be reached for any reason, we allow the close so the
        app can never become unquittable.
        """
        try:
            window.evaluate_js("window.requestClose && window.requestClose()")
            return False
        except Exception as exc:
            from app.core.logger import log
            log.debug("closing handler could not reach UI: %s", exc)
            return True

    window.events.closing += _on_closing

    def _set_app_icon() -> None:
        """Set the window and taskbar icon after the GUI has initialised.

        Runs inside the pywebview GUI thread via webview.start(func=...).
        Uses QTimer.singleShot(0) to schedule the icon update on the Qt
        main loop so it's safe to call from the webview worker thread.
        """
        if not _icon_png.exists():
            return
        if gui_backend == "qt":
            try:
                from PySide6.QtWidgets import QApplication
                from PySide6.QtCore import QTimer, Qt
                from PySide6.QtGui import QIcon

                def _apply() -> None:
                    app = QApplication.instance()
                    if app:
                        icon = QIcon(str(_icon_png))
                        app.setWindowIcon(icon)
                        for w in app.topLevelWidgets():
                            w.setWindowIcon(icon)

                def _apply_frameless() -> None:
                    """Remove OS title bar after WebEngine is fully initialised."""
                    try:
                        from PySide6.QtWidgets import QMainWindow
                        app = QApplication.instance()
                        if not app:
                            print("[GRABBIT] frameless: no QApplication", file=sys.stderr)
                            return
                        widgets = app.topLevelWidgets()
                        print(f"[GRABBIT] frameless: {len(widgets)} top-level widget(s)", file=sys.stderr)
                        for w in widgets:
                            print(f"[GRABBIT] frameless:   {type(w).__name__} vis={w.isVisible()} {w.width()}x{w.height()}", file=sys.stderr)

                        # Prefer QMainWindow; fallback to largest visible widget
                        target = None
                        for w in widgets:
                            if isinstance(w, QMainWindow) and w.isVisible():
                                target = w
                                break
                        if target is None:
                            candidates = [w for w in widgets if w.isVisible() and w.width() > 400]
                            if candidates:
                                target = max(candidates, key=lambda w: w.width() * w.height())

                        if target is None:
                            print("[GRABBIT] frameless: no suitable window found — retrying in 1s", file=sys.stderr)
                            QTimer.singleShot(0, _apply_frameless)
                            return

                        target.setWindowFlag(Qt.WindowType.FramelessWindowHint, True)
                        pos = target.pos()
                        target.move(pos)
                        target.show()
                        
                        print(f"[GRABBIT] frameless: OK on {type(target).__name__}", file=sys.stderr)

                    except Exception as exc:
                        import traceback
                        print(f"[GRABBIT] frameless error: {exc}", file=sys.stderr)
                        traceback.print_exc(file=sys.stderr)

                app = QApplication.instance()
                # Both timers use the 3-arg form so their callbacks run on the
                # GUI thread. The frameless timer (1500ms) MUST be created on
                # the GUI thread too — so we chain it inside _apply_after which
                # itself runs immediately (0ms) on the GUI thread.
                def _apply_then_schedule_frameless() -> None:
                    _apply()
                    # Now we're on the GUI thread: create the 1500ms timer here
                    QTimer.singleShot(0,   app, _apply_frameless)

                QTimer.singleShot(0, app, _apply_then_schedule_frameless)

            except Exception as exc:
                print(f"[GRABBIT] Could not set icon (Qt): {exc}", file=sys.stderr)
        # macOS: icon is embedded in the .app bundle at packaging time (Phase 10)
        # Windows: icon is embedded in the .exe by PyInstaller (Phase 10)

    # Pass the detected backend explicitly so pywebview skips failed attempts.
    # gui=None on macOS/Windows means "use the platform default".
    webview.start(gui=gui_backend, debug="--debug" in sys.argv, func=_set_app_icon)


if __name__ == "__main__":
    main()
