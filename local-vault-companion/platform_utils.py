"""Cross-platform OS primitives for Spicetify Local Vault Companion (stdlib only)."""

from __future__ import annotations

import ctypes
import datetime
import locale
import os
import shutil
import stat
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any, IO
from urllib.parse import quote

IS_WINDOWS = sys.platform == "win32"
IS_MACOS = sys.platform == "darwin"
IS_LINUX = sys.platform.startswith("linux")

_CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

_LOG_STREAM_LOCK = threading.RLock()
_MANAGED_LOG_STREAMS: dict[str, tuple[Path, IO[str]]] = {}

_HIDDEN_SYSTEM_DIR_NAMES = {
    "__macosx",
    "$recycle.bin",
    "system volume information",
}


# ---------------------------------------------------------------------------
# Path Normalization & Comparison
# ---------------------------------------------------------------------------

def normalize_path(path: str | Path) -> str:
    """Return an expanded, normalized absolute path.

    Preserves existing macOS/Linux path formatting while unifying Windows drive
    letter casing and directory separators.
    """
    raw = os.path.expanduser(str(path or ""))
    if not raw:
        return ""
    norm = os.path.normpath(os.path.abspath(raw))
    if IS_WINDOWS and len(norm) >= 2 and norm[1] == ":" and norm[0].isalpha():
        norm = norm[0].upper() + norm[1:]
    return norm


def path_key(path: str | Path, *, resolve: bool = False) -> str:
    """Return a canonical comparison/hash key for a filesystem path.

    On Windows, applies os.path.normcase (case-insensitive, backslash-unified)
    so drive/case/slash variants map to the exact same ID and cache hash.
    On macOS/Linux, preserves exact casing and existing hashes.
    """
    raw = str(path or "")
    if not raw:
        return ""
    if resolve:
        try:
            target = str(Path(raw).expanduser().resolve())
        except OSError:
            target = normalize_path(raw)
    else:
        target = normalize_path(raw)
    if IS_WINDOWS:
        return os.path.normcase(target)
    return target


def is_hidden_or_system_dir(path: str | Path) -> bool:
    """Return True if a directory should be skipped during recursive library scans."""
    p = Path(path)
    name = p.name
    if not name:
        return False
    if name.startswith(".") or name.lower() in _HIDDEN_SYSTEM_DIR_NAMES:
        return True
    if IS_WINDOWS:
        try:
            attrs = getattr(os.stat(p), "st_file_attributes", 0)
            hidden_bit = getattr(stat, "FILE_ATTRIBUTE_HIDDEN", 0x2)
            # Only skip HIDDEN directories (not SYSTEM-only, which Windows sets on custom-icon desktop.ini folders)
            if attrs & hidden_bit:
                return True
        except OSError:
            pass
    return False


# ---------------------------------------------------------------------------
# Subprocess Wrappers (UTF-8 + Zero Console Flash on Windows)
# ---------------------------------------------------------------------------

def _apply_subprocess_defaults(kwargs: dict[str, Any]) -> dict[str, Any]:
    opts = dict(kwargs)
    is_text = bool(opts.get("text") or opts.get("universal_newlines"))
    if is_text:
        opts.setdefault("encoding", "utf-8")
        opts.setdefault("errors", "replace")
    if IS_WINDOWS:
        opts["creationflags"] = int(opts.get("creationflags") or 0) | _CREATE_NO_WINDOW
    return opts


def decode_process_bytes(data: bytes | str | None) -> str:
    """Decode subprocess output cleanly: prefer strict UTF-8, fall back to OS codepage (e.g. Windows cp1252)."""
    if data is None:
        return ""
    if isinstance(data, str):
        return data
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        enc = locale.getpreferredencoding(False) or "cp1252"
        return data.decode(enc, errors="replace")


def run_cmd(cmd: list[str] | tuple[str, ...], **kwargs: Any) -> subprocess.CompletedProcess[Any]:
    """Run a child command with UTF-8 decoding (when text=True) and CREATE_NO_WINDOW on Windows."""
    return subprocess.run(list(cmd), **_apply_subprocess_defaults(kwargs))


def popen_cmd(cmd: list[str] | tuple[str, ...], **kwargs: Any) -> subprocess.Popen[Any]:
    """Spawn a child command with UTF-8 decoding (when text=True) and CREATE_NO_WINDOW on Windows."""
    return subprocess.Popen(list(cmd), **_apply_subprocess_defaults(kwargs))


# ---------------------------------------------------------------------------
# Dynamic Tool Resolution (yt-dlp, ffmpeg, ffprobe)
# ---------------------------------------------------------------------------

def _candidate_tool_dirs() -> list[Path]:
    dirs: list[Path] = []
    home = Path.home()
    if IS_WINDOWS:
        local_app = os.environ.get("LOCALAPPDATA")
        if local_app:
            dirs.append(Path(local_app) / "Microsoft" / "WinGet" / "Links")
            winget_pkgs = Path(local_app) / "Microsoft" / "WinGet" / "Packages"
            if winget_pkgs.is_dir():
                try:
                    for pkg in winget_pkgs.iterdir():
                        if not pkg.is_dir():
                            continue
                        low = pkg.name.lower()
                        if "ffmpeg" in low or "yt-dlp" in low or "ytdlp" in low:
                            dirs.append(pkg)
                            for sub in pkg.iterdir():
                                if sub.is_dir():
                                    bin_dir = sub / "bin"
                                    if bin_dir.is_dir():
                                        dirs.append(bin_dir)
                                    dirs.append(sub)
                except OSError:
                    pass
        user_profile = os.environ.get("USERPROFILE")
        scoop_base = Path(user_profile) if user_profile else home
        dirs.append(scoop_base / "scoop" / "shims")
        choco_root = os.environ.get("ChocolateyInstall") or r"C:\ProgramData\chocolatey"
        dirs.append(Path(choco_root) / "bin")
        dirs.append(Path(r"C:\ffmpeg\bin"))
    elif IS_MACOS:
        dirs.extend([
            Path("/opt/homebrew/bin"),
            Path("/usr/local/bin"),
            home / ".local" / "bin",
        ])
    else:
        dirs.extend([
            home / ".local" / "bin",
            Path("/home/linuxbrew/.linuxbrew/bin"),
            Path("/snap/bin"),
            Path("/usr/local/bin"),
            Path("/usr/bin"),
        ])
    return dirs


def resolve_tool(name: str, *, extra_dirs: list[str | Path] | None = None) -> str | None:
    """Resolve an external binary (yt-dlp, ffmpeg, ffprobe) via PATH and common package-manager dirs."""
    if not name:
        return None
    found = shutil.which(name)
    if found:
        return normalize_path(found)

    exts = (".exe", ".cmd", ".bat", "") if IS_WINDOWS else ("",)
    search_dirs: list[Path] = []
    if extra_dirs:
        search_dirs.extend(Path(d) for d in extra_dirs)
    search_dirs.extend(_candidate_tool_dirs())

    seen: set[str] = set()
    for d in search_dirs:
        dk = path_key(d)
        if not dk or dk in seen:
            continue
        seen.add(dk)
        if not d.is_dir():
            continue
        for ext in exts:
            cand = d / f"{name}{ext}"
            try:
                if cand.is_file():
                    return normalize_path(cand)
            except OSError:
                continue
    return None


# ---------------------------------------------------------------------------
# Headless UTF-8 Logging & In-Place Log Rotation
# ---------------------------------------------------------------------------

def _reconfigure_utf8(stream: Any) -> None:
    if stream is None:
        return
    reconf = getattr(stream, "reconfigure", None)
    if callable(reconf):
        try:
            reconf(encoding="utf-8", errors="replace")
        except Exception:
            pass


def setup_stdio_logging(
    log_dir: Path | str | None = None,
    *,
    default_log_dir: Path | str | None = None,
) -> Path | None:
    """Configure UTF-8 stdout/stderr and redirect headless streams (e.g. pythonw.exe) to log files.

    When `log_dir` is explicitly provided, both stdout and stderr are redirected to
    `local-vault.stdout.log` and `local-vault.stderr.log` inside `log_dir`.
    When `log_dir` is omitted, only streams that are `None` (headless mode) are
    redirected into `default_log_dir`; live console streams are reconfigured to UTF-8.
    """
    explicit = log_dir is not None and str(log_dir).strip() != ""
    target_dir_raw = log_dir if explicit else default_log_dir
    target_dir = Path(normalize_path(target_dir_raw)) if target_dir_raw else None

    with _LOG_STREAM_LOCK:
        need_stdout = explicit or (sys.stdout is None)
        need_stderr = explicit or (sys.stderr is None)

        if not need_stdout:
            _reconfigure_utf8(sys.stdout)
        if not need_stderr:
            _reconfigure_utf8(sys.stderr)

        if (need_stdout or need_stderr) and target_dir is not None:
            target_dir.mkdir(parents=True, exist_ok=True)
            if need_stdout:
                _attach_managed_stream("stdout", target_dir / "local-vault.stdout.log")
            if need_stderr:
                _attach_managed_stream("stderr", target_dir / "local-vault.stderr.log")
            return target_dir
    return target_dir if explicit else None


def _attach_managed_stream(stream_name: str, file_path: Path) -> None:
    old = _MANAGED_LOG_STREAMS.pop(stream_name, None)
    if old is not None:
        try:
            old[1].flush()
            old[1].close()
        except Exception:
            pass
    fh = file_path.open("a", encoding="utf-8", errors="replace", buffering=1)
    _MANAGED_LOG_STREAMS[stream_name] = (file_path, fh)
    setattr(sys, stream_name, fh)


def close_managed_logs() -> None:
    """Flush and close any log files opened by setup_stdio_logging."""
    with _LOG_STREAM_LOCK:
        for stream_name, (_path, fh) in list(_MANAGED_LOG_STREAMS.items()):
            try:
                fh.flush()
                fh.close()
            except Exception:
                pass
            if getattr(sys, stream_name, None) is fh:
                setattr(sys, stream_name, None)
        _MANAGED_LOG_STREAMS.clear()


def safe_log(message: str, *, stream: str = "stdout", lock: threading.Lock | threading.RLock | None = None) -> None:
    """Safely write a single log line without crashing on None streams or legacy encodings."""
    line = message if message.endswith("\n") else f"{message}\n"
    ctx_lock = lock or _LOG_STREAM_LOCK
    with ctx_lock:
        target = getattr(sys, stream, None)
        if target is None:
            return
        try:
            target.write(line)
            target.flush()
        except UnicodeEncodeError:
            try:
                enc = getattr(target, "encoding", None) or "ascii"
                fallback = line.encode(enc, errors="replace").decode(enc, errors="replace")
                target.write(fallback)
                target.flush()
            except Exception:
                pass
        except Exception:
            pass


def trim_log_file_in_place(log_path: Path, max_bytes: int, keep_bytes: int) -> tuple[bool, int]:
    """Trim a log file in place, coordinating cleanly with open managed handles on Windows and LaunchAgent inodes on macOS."""
    with _LOG_STREAM_LOCK:
        try:
            sz = log_path.stat().st_size
        except OSError:
            return False, 0
        if sz <= max_bytes:
            return False, 0

        target_key = path_key(log_path, resolve=True)
        paused_streams: list[tuple[str, Path]] = []

        # Flush all streams before trimming
        for sname in ("stdout", "stderr"):
            s = getattr(sys, sname, None)
            if s is not None:
                try:
                    s.flush()
                except Exception:
                    pass

        # If this log file is currently held open by our own headless redirect, close it before truncating
        # and reopen afterward so Windows never hits PermissionError or leaves trailing NULs.
        for sname, (mpath, mfh) in list(_MANAGED_LOG_STREAMS.items()):
            if path_key(mpath, resolve=True) == target_key:
                if getattr(sys, sname, None) is mfh:
                    setattr(sys, sname, None)
                try:
                    mfh.flush()
                    mfh.close()
                except Exception:
                    pass
                _MANAGED_LOG_STREAMS.pop(sname, None)
                paused_streams.append((sname, mpath))

        trimmed = False
        reclaimed = 0
        try:
            with log_path.open("r+b") as fh:
                cur_sz = fh.seek(0, os.SEEK_END)
                if cur_sz > max_bytes:
                    tail_len = min(keep_bytes, cur_sz)
                    fh.seek(cur_sz - tail_len)
                    tail = fh.read(tail_len)
                    nl = tail.find(b"\n")
                    if nl != -1 and nl + 1 < len(tail):
                        tail = tail[nl + 1 :]
                    fh.seek(0)
                    fh.write(tail)
                    fh.truncate(len(tail))
                    trimmed = True
                    reclaimed = max(0, cur_sz - len(tail))
        except OSError:
            trimmed = False
            reclaimed = 0
        finally:
            for sname, mpath in paused_streams:
                try:
                    _attach_managed_stream(sname, mpath)
                except OSError:
                    pass

        return trimmed, reclaimed


# ---------------------------------------------------------------------------
# Cross-Platform Native UI & File Operations
# ---------------------------------------------------------------------------

def _pick_folder_tk(prompt: str) -> str | None:
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        try:
            root.attributes("-topmost", True)
        except Exception:
            pass
        selected = filedialog.askdirectory(title=prompt)
        root.destroy()
        if selected:
            return normalize_path(selected)
    except Exception:
        pass
    return None


def _windows_tk_python() -> str:
    """Return a console-capable python.exe sibling when running under headless pythonw.exe.

    `run_cmd()` passes CREATE_NO_WINDOW so no console window flashes, while python.exe
    keeps stdout pipes working (pythonw.exe suppresses stdout on Windows).
    """
    exe = Path(sys.executable)
    if exe.name.lower() == "pythonw.exe":
        sibling = exe.with_name("python.exe")
        if sibling.is_file():
            return str(sibling)
    return str(exe)


def _pick_folder_tk_subprocess(prompt: str) -> tuple[bool, str | None]:
    """Open the modern Windows 11 Explorer folder dialog (IFileOpenDialog) via isolated Tk subprocess.

    Returns (succeeded, selected_path). `succeeded=False` means Tk wasn't available so caller can fall back.
    """
    script = (
        "import sys, tkinter as tk; from tkinter import filedialog; "
        "r = tk.Tk(); r.withdraw(); "
        "r.attributes('-topmost', True); r.update(); "
        "p = filedialog.askdirectory(parent=r, title=sys.argv[1], mustexist=True); "
        "r.destroy(); "
        "sys.stdout.buffer.write((p or '').encode('utf-8'))"
    )
    try:
        proc = run_cmd([_windows_tk_python(), "-c", script, prompt], capture_output=True, timeout=180)
        if proc.returncode == 0:
            selected = decode_process_bytes(proc.stdout).strip()
            return True, (normalize_path(selected) if selected else None)
    except Exception:
        pass
    return False, None


def _pick_file_tk_subprocess(prompt: str, filetypes: list[tuple[str, str]]) -> tuple[bool, str | None]:
    """Open the modern Windows 11 Explorer file dialog via isolated Tk subprocess."""
    import json

    script = (
        "import json, sys, tkinter as tk; from tkinter import filedialog; "
        "r = tk.Tk(); r.withdraw(); "
        "r.attributes('-topmost', True); r.update(); "
        "ft = [tuple(x) for x in json.loads(sys.argv[2])]; "
        "p = filedialog.askopenfilename(parent=r, title=sys.argv[1], filetypes=ft); "
        "r.destroy(); "
        "sys.stdout.buffer.write((p or '').encode('utf-8'))"
    )
    try:
        proc = run_cmd(
            [_windows_tk_python(), "-c", script, prompt, json.dumps(filetypes)],
            capture_output=True,
            timeout=180,
        )
        if proc.returncode == 0:
            selected = decode_process_bytes(proc.stdout).strip()
            return True, (normalize_path(selected) if selected else None)
    except Exception:
        pass
    return False, None


def pick_folder(prompt: str = "Choose Spotify Local Files folder") -> str | None:
    """Open a native OS folder picker dialog (macOS / Windows / Linux)."""
    clean_prompt = (prompt or "Choose Spotify Local Files folder").replace("\r", " ").replace("\n", " ").strip()

    if IS_MACOS:
        escaped = clean_prompt.replace("\\", "\\\\").replace('"', '\\"')
        script = f'POSIX path of (choose folder with prompt "{escaped}")'
        try:
            proc = run_cmd(["osascript", "-e", script], capture_output=True, text=True, timeout=120)
            if proc.returncode == 0 and proc.stdout.strip():
                return normalize_path(proc.stdout.strip().rstrip("/"))
        except Exception:
            pass
        return None

    if IS_WINDOWS:
        # Fast modern Explorer folder picker (~0.4s) instead of slow PowerShell + legacy FolderBrowserDialog
        tk_ok, tk_path = _pick_folder_tk_subprocess(clean_prompt)
        if tk_ok:
            return tk_path
        ps_prompt = clean_prompt.replace("'", "''")
        ps_script = (
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$owner = New-Object System.Windows.Forms.Form; "
            "$owner.TopMost = $true; "
            "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog; "
            f"$dlg.Description = '{ps_prompt}'; "
            "$dlg.ShowNewFolderButton = $true; "
            "if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { "
            "[Console]::WriteLine($dlg.SelectedPath) }; "
            "$owner.Dispose(); $dlg.Dispose()"
        )
        try:
            proc = run_cmd(
                ["powershell", "-NoProfile", "-STA", "-Command", ps_script],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return normalize_path(proc.stdout.strip().splitlines()[-1].strip())
            if proc.returncode == 0:
                return None
        except Exception:
            pass
        return _pick_folder_tk(clean_prompt)

    # Linux / other POSIX
    if shutil.which("zenity"):
        try:
            proc = run_cmd(
                ["zenity", "--file-selection", "--directory", f"--title={clean_prompt}"],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return normalize_path(proc.stdout.strip())
            return None
        except Exception:
            pass
    if shutil.which("kdialog"):
        try:
            proc = run_cmd(
                ["kdialog", "--getexistingdirectory", str(Path.home()), "--title", clean_prompt],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return normalize_path(proc.stdout.strip())
            return None
        except Exception:
            pass
    return _pick_folder_tk(clean_prompt)


def _pick_file_tk(prompt: str, filetypes: list[tuple[str, str]] | None = None) -> str | None:
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        try:
            root.attributes("-topmost", True)
        except Exception:
            pass
        ft = filetypes or [("Text files", "*.txt"), ("All files", "*.*")]
        selected = filedialog.askopenfilename(title=prompt, filetypes=ft)
        root.destroy()
        if selected:
            return normalize_path(selected)
    except Exception:
        pass
    return None


def pick_file(
    prompt: str = "Choose cookies.txt file",
    filetypes: list[tuple[str, str]] | None = None,
) -> str | None:
    """Open a native OS file picker dialog (macOS / Windows / Linux)."""
    clean_prompt = (prompt or "Choose file").replace("\r", " ").replace("\n", " ").strip()
    ft = filetypes or [("Cookies text files", "*.txt"), ("All files", "*.*")]

    if IS_MACOS:
        escaped = clean_prompt.replace("\\", "\\\\").replace('"', '\\"')
        script = f'POSIX path of (choose file with prompt "{escaped}")'
        try:
            proc = run_cmd(["osascript", "-e", script], capture_output=True, text=True, timeout=120)
            if proc.returncode == 0 and proc.stdout.strip():
                return normalize_path(proc.stdout.strip())
        except Exception:
            pass
        return None

    if IS_WINDOWS:
        tk_ok, tk_path = _pick_file_tk_subprocess(clean_prompt, ft)
        if tk_ok:
            return tk_path
        ps_prompt = clean_prompt.replace("'", "''")
        filter_str = "|".join(f"{label} ({pat})|{pat}" for label, pat in ft).replace("'", "''")
        ps_script = (
            "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
            "Add-Type -AssemblyName System.Windows.Forms; "
            "$owner = New-Object System.Windows.Forms.Form; "
            "$owner.TopMost = $true; "
            "$dlg = New-Object System.Windows.Forms.OpenFileDialog; "
            f"$dlg.Title = '{ps_prompt}'; "
            f"$dlg.Filter = '{filter_str}'; "
            "$dlg.CheckFileExists = $true; "
            "if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { "
            "[Console]::WriteLine($dlg.FileName) }; "
            "$owner.Dispose(); $dlg.Dispose()"
        )
        try:
            proc = run_cmd(
                ["powershell", "-NoProfile", "-STA", "-Command", ps_script],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return normalize_path(proc.stdout.strip().splitlines()[-1].strip())
            if proc.returncode == 0:
                return None
        except Exception:
            pass
        return _pick_file_tk(clean_prompt, ft)

    # Linux / other POSIX
    if shutil.which("zenity"):
        try:
            cmd = ["zenity", "--file-selection", f"--title={clean_prompt}"]
            for label, pat in ft:
                cmd.append(f"--file-filter={label} | {pat}")
            proc = run_cmd(cmd, capture_output=True, text=True, timeout=120)
            if proc.returncode == 0 and proc.stdout.strip():
                return normalize_path(proc.stdout.strip())
            return None
        except Exception:
            pass
    if shutil.which("kdialog"):
        try:
            pat_filter = " ".join(pat for _label, pat in ft)
            proc = run_cmd(
                ["kdialog", "--getopenfilename", str(Path.home()), pat_filter, "--title", clean_prompt],
                capture_output=True,
                text=True,
                timeout=120,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                return normalize_path(proc.stdout.strip())
            return None
        except Exception:
            pass
    return _pick_file_tk(clean_prompt, ft)


def _windows_drive_has_recycle_bin(abs_target: str) -> bool:
    """Return True only for fixed local drives that support Windows Recycle Bin (refuses network/UNC/removable)."""
    if not abs_target or abs_target.startswith("\\\\"):
        return False
    drive, _ = os.path.splitdrive(abs_target)
    if not drive:
        return False
    DRIVE_FIXED = 3
    kernel32 = ctypes.windll.kernel32
    kernel32.GetDriveTypeW.argtypes = [ctypes.c_wchar_p]
    kernel32.GetDriveTypeW.restype = ctypes.c_uint
    return int(kernel32.GetDriveTypeW(drive + "\\")) == DRIVE_FIXED


def _move_to_trash_windows(target: Path) -> bool:
    from ctypes import wintypes

    abs_target = normalize_path(target)
    if not _windows_drive_has_recycle_bin(abs_target):
        raise OSError(
            f"Recycle Bin is unavailable for '{abs_target}' (network or removable drive); "
            "refusing silent permanent deletion"
        )

    FO_DELETE = 3
    FOF_SILENT = 0x0004
    FOF_NOCONFIRMATION = 0x0010
    FOF_ALLOWUNDO = 0x0040
    FOF_NOERRORUI = 0x0400

    class SHFILEOPSTRUCTW(ctypes.Structure):
        # shellapi.h uses 1-byte packing on 32-bit Windows and default 8-byte alignment on 64-bit Windows
        if ctypes.sizeof(ctypes.c_void_p) == 4:
            _pack_ = 1
        _fields_ = [
            ("hwnd", wintypes.HWND),
            ("wFunc", wintypes.UINT),
            ("pFrom", wintypes.LPCWSTR),
            ("pTo", wintypes.LPCWSTR),
            ("fFlags", wintypes.WORD),
            ("fAnyOperationsAborted", wintypes.BOOL),
            ("hNameMappings", wintypes.LPVOID),
            ("lpszProgressTitle", wintypes.LPCWSTR),
        ]

    # create_unicode_buffer appends one trailing NUL; adding "\0" guarantees double-NUL termination.
    buf = ctypes.create_unicode_buffer(abs_target + "\0")
    op = SHFILEOPSTRUCTW()
    op.hwnd = None
    op.wFunc = FO_DELETE
    op.pFrom = ctypes.cast(buf, wintypes.LPCWSTR)
    op.pTo = None
    op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI
    op.fAnyOperationsAborted = False
    op.hNameMappings = None
    op.lpszProgressTitle = None

    shell32 = ctypes.windll.shell32
    shell32.SHFileOperationW.argtypes = [ctypes.POINTER(SHFILEOPSTRUCTW)]
    shell32.SHFileOperationW.restype = ctypes.c_int
    rc = shell32.SHFileOperationW(ctypes.byref(op))
    if rc != 0 or op.fAnyOperationsAborted:
        raise OSError(f"SHFileOperationW failed with code {rc}")
    return True


def _move_to_trash_linux(target: Path) -> bool:
    xdg_data = os.environ.get("XDG_DATA_HOME")
    trash_root = Path(xdg_data) / "Trash" if xdg_data else (Path.home() / ".local" / "share" / "Trash")
    files_dir = trash_root / "files"
    info_dir = trash_root / "info"
    files_dir.mkdir(parents=True, exist_ok=True)
    info_dir.mkdir(parents=True, exist_ok=True)

    abs_src = normalize_path(target)
    name = target.name
    dst = files_dir / name
    info_path = info_dir / f"{name}.trashinfo"
    counter = 2
    while dst.exists() or info_path.exists():
        alt = f"{target.stem} ({counter}){target.suffix}"
        dst = files_dir / alt
        info_path = info_dir / f"{alt}.trashinfo"
        counter += 1

    deletion_date = datetime.datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    encoded_path = quote(abs_src, safe="/")
    info_content = f"[Trash Info]\nPath={encoded_path}\nDeletionDate={deletion_date}\n"
    info_path.write_text(info_content, encoding="utf-8")
    try:
        shutil.move(str(target), str(dst))
    except Exception:
        info_path.unlink(missing_ok=True)
        raise
    return True


def _move_to_trash_macos(target: Path) -> bool:
    trash_dir = Path.home() / ".Trash"
    trash_dir.mkdir(exist_ok=True)
    dst = trash_dir / target.name
    counter = 2
    while dst.exists():
        dst = trash_dir / f"{target.stem} ({counter}){target.suffix}"
        counter += 1
    shutil.move(str(target), str(dst))
    return True


def move_to_trash(path: str | Path) -> bool:
    """Safely move a file or folder to the OS Trash / Recycle Bin."""
    target = Path(path)
    if not target.exists():
        return False
    if IS_WINDOWS:
        return _move_to_trash_windows(target)
    if IS_MACOS:
        return _move_to_trash_macos(target)
    return _move_to_trash_linux(target)


def _reveal_windows(target: Path) -> bool:
    abs_path = normalize_path(target)
    try:
        ole32 = ctypes.windll.ole32
        shell32 = ctypes.windll.shell32

        ole32.CoInitialize.argtypes = [ctypes.c_void_p]
        ole32.CoInitialize.restype = ctypes.c_long
        ole32.CoUninitialize.argtypes = []
        ole32.CoUninitialize.restype = None

        shell32.ILCreateFromPathW.argtypes = [ctypes.c_wchar_p]
        shell32.ILCreateFromPathW.restype = ctypes.c_void_p
        shell32.SHOpenFolderAndSelectItems.argtypes = [
            ctypes.c_void_p,
            ctypes.c_uint,
            ctypes.c_void_p,
            ctypes.c_ulong,
        ]
        shell32.SHOpenFolderAndSelectItems.restype = ctypes.c_long
        shell32.ILFree.argtypes = [ctypes.c_void_p]
        shell32.ILFree.restype = None

        hr_init = ole32.CoInitialize(None)
        did_init = hr_init in (0, 1)  # S_OK or S_FALSE
        try:
            pidl = shell32.ILCreateFromPathW(abs_path)
            if not pidl:
                raise OSError("ILCreateFromPathW returned NULL")
            try:
                hr = shell32.SHOpenFolderAndSelectItems(pidl, 0, None, 0)
                if hr == 0:
                    return True
            finally:
                shell32.ILFree(pidl)
        finally:
            if did_init:
                ole32.CoUninitialize()
    except Exception:
        pass

    # Fallback if Shell COM fails
    try:
        popen_cmd(["explorer.exe", f"/select,{abs_path}"])
        return True
    except Exception:
        return False


def reveal_in_file_manager(path: str | Path) -> bool:
    """Open the OS file manager and highlight the target file."""
    target = Path(path)
    if not target.exists():
        return False

    if IS_MACOS:
        popen_cmd(["open", "-R", str(target)])
        return True

    if IS_WINDOWS:
        return _reveal_windows(target)

    # Linux: prefer FreeDesktop FileManager1 ShowItems via D-Bus, fallback to xdg-open parent dir
    file_uri = target.resolve().as_uri()
    if shutil.which("dbus-send"):
        try:
            proc = run_cmd(
                [
                    "dbus-send",
                    "--session",
                    "--dest=org.freedesktop.FileManager1",
                    "--type=method_call",
                    "/org/freedesktop/FileManager1",
                    "org.freedesktop.FileManager1.ShowItems",
                    f"array:string:{file_uri}",
                    "string:",
                ],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if proc.returncode == 0:
                return True
        except Exception:
            pass
    if shutil.which("xdg-open"):
        try:
            parent = target if target.is_dir() else target.parent
            popen_cmd(["xdg-open", str(parent)])
            return True
        except Exception:
            pass
    return False
