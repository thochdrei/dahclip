"""dahclip, the clip dashboard: view, trim, sort, copy, rename and delete clips.

Start: pythonw clip_dashboard.pyw [clip folder]
Local server (127.0.0.1 only) + Edge in an app window. Needs only Python and ffmpeg.
"""
import ctypes
import hashlib
import json
import os
import re
import secrets
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import winreg
from concurrent.futures import ThreadPoolExecutor
from functools import cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree

HERE = Path(__file__).resolve().parent
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
CLIPS = Path(ARGS[0]) if ARGS else Path.home() / "Videos" / "OBS"
PORT = int(os.environ.get("CLIP_PORT", 47653))
CACHE = Path(tempfile.gettempdir()) / "clip-dashboard"
EXTS = {".mp4": "video/mp4", ".mov": "video/mp4", ".mkv": "video/x-matroska"}
CHUNK = 4 * 1024 * 1024  # small chunks, so files are never open (= locked) for long
NO_WINDOW = subprocess.CREATE_NO_WINDOW
DISCORD_LIMITS = (10, 20, 25, 50)  # MB
META = CLIPS / ".clips.json"  # favorites and manual categories: {file name: {"favorite": bool, "category": str}}

thumb_slots = threading.Semaphore(3)
probe_pool = ThreadPoolExecutor(3)
meta_lock = threading.Lock()
windows = set()  # one entry per open window, see Handler.alive
last_seen = time.monotonic()  # last sign of life from a window or a second start
probed = {}  # (name, mtime, size) -> (seconds, category tag, audio tracks), None = still being probed


class UserError(Exception):
    """Error whose message is shown to the user."""


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                          stdin=subprocess.DEVNULL, creationflags=NO_WINDOW, **kw)


def clip_path(name):
    """Only video files directly inside the clip folder, no paths."""
    if not isinstance(name, str) or re.search(r'[\\/:*?"<>|\x00-\x1f]', name) or Path(name).suffix.lower() not in EXTS:
        raise UserError("Invalid file name")
    path = CLIPS / name
    if not path.is_file():
        raise UserError("Clip not found")
    return path


def free_path(stem, ext):
    path, n = CLIPS / f"{stem}{ext}", 2
    while path.exists():
        path, n = CLIPS / f"{stem} {n}{ext}", n + 1
    return path


def probe(path):
    """seconds, category tag, names of the audio tracks"""
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration:format_tags=genre:stream=codec_type:stream_tags=title,handler_name",
               "-of", "json", str(path)]).stdout
    try:
        data = json.loads(out)
        info = data["format"]
        tags = {k.lower(): v for k, v in info.get("tags", {}).items()}
        audio = [s for s in data.get("streams", []) if s.get("codec_type") == "audio"]
        names = [s.get("tags", {}) for s in audio]
        names = [t.get("title") or t.get("handler_name", "").replace("SoundHandler", "") or f"Track {i}" for i, t in enumerate(names, 1)]
        return float(info["duration"]), tags.get("genre", ""), names
    except (ValueError, KeyError):
        return 0.0, "", []  # not fully written yet, or broken


# ponytail: keyed by file name, so renaming a clip in Explorer loses its favorite; use file IDs if that matters
def read_meta():
    try:
        return json.loads(META.read_text("utf-8"))
    except FileNotFoundError:
        return {}


def change_meta(change):
    with meta_lock:
        meta = read_meta()
        change(meta)
        tmp = META.with_suffix(".tmp")
        tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=1), "utf-8")
        os.replace(tmp, META)


def list_clips():
    clips, meta = [], read_meta()
    for entry in os.scandir(CLIPS):
        if not entry.is_file() or Path(entry.name).suffix.lower() not in EXTS:
            continue
        st = entry.stat()
        key = (entry.name, st.st_mtime_ns, st.st_size)
        if key not in probed:
            probed[key] = None
            probe_pool.submit(lambda k=key, p=entry.path: probed.__setitem__(k, probe(p)))
        duration, tag, tracks = probed[key] or (None, "", [])
        own = meta.get(entry.name, {})
        clips.append({"name": entry.name, "mtime": st.st_mtime, "size": st.st_size, "duration": duration,
                      "category": own.get("category", tag), "tracks": tracks, "favorite": own.get("favorite", False)})
    return sorted(clips, key=lambda c: -c["mtime"])


def cached_image(path, kind, make):
    """make(tmp) writes the image; the result is kept until the clip changes"""
    st = path.stat()
    out = CACHE / (hashlib.sha1(f"{path}|{st.st_mtime_ns}|{st.st_size}{kind}".encode()).hexdigest() + ".jpg")
    with thumb_slots:
        if not out.exists():
            tmp = out.with_suffix(f".{threading.get_ident()}.tmp")
            make(tmp)
            if tmp.exists() and tmp.stat().st_size:
                os.replace(tmp, out)
    if not out.exists():
        raise UserError("No thumbnail")
    return out.read_bytes()


def thumbnail(path):
    def make(tmp):
        for seek in ("1", "0"):  # clips under 1 s have no frame at second 1
            run(["ffmpeg", "-y", "-v", "error", "-ss", seek, "-i", str(path), "-frames:v", "1",
                 "-vf", "scale=480:-2", "-q:v", "4", "-f", "mjpeg", str(tmp)])
            if tmp.exists() and tmp.stat().st_size:
                return
    return cached_image(path, "", make)


def filmstrip(path, frames=12):
    def make(tmp):
        length, inputs = probe(path)[0], []
        for i in range(frames):  # nearest keyframe is close enough and much faster than an exact seek
            inputs += ["-noaccurate_seek", "-ss", f"{length * i / frames:.3f}", "-i", str(path)]
        tiles = "".join(f"[{i}:v:0]scale=160:90:force_original_aspect_ratio=increase,crop=160:90,setsar=1[t{i}];" for i in range(frames))
        run(["ffmpeg", "-y", "-v", "error", *inputs, "-filter_complex",
             tiles + "".join(f"[t{i}]" for i in range(frames)) + f"hstack={frames}",
             "-frames:v", "1", "-q:v", "5", "-f", "mjpeg", str(tmp)])
    return cached_image(path, "|strip", make)


def plain(text):
    return re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()


@cache
def installed_icons():
    """{plain program name or install folder: icon file} from the Windows list of installed programs"""
    icons, uninstall = {}, r"Software\Microsoft\Windows\CurrentVersion\Uninstall"
    for root, view in ((winreg.HKEY_CURRENT_USER, 0), (winreg.HKEY_LOCAL_MACHINE, winreg.KEY_WOW64_64KEY),
                       (winreg.HKEY_LOCAL_MACHINE, winreg.KEY_WOW64_32KEY)):
        try:
            programs = winreg.OpenKey(root, uninstall, 0, winreg.KEY_READ | view)
        except OSError:
            continue
        for i in range(winreg.QueryInfoKey(programs)[0]):
            with winreg.OpenKey(programs, winreg.EnumKey(programs, i)) as program:
                def value(name):
                    try:
                        return str(winreg.QueryValueEx(program, name)[0])
                    except OSError:
                        return ""
                icon = Path(re.sub(r",-?\d+$", "", value("DisplayIcon")).strip('" '))
                if icon.suffix.lower() in (".ico", ".exe") and icon.is_file():
                    for name in (value("DisplayName"), Path(value("InstallLocation").strip('"')).name):
                        if plain(name):
                            icons.setdefault(plain(name), icon)
    for drive in "CDEFGHIJKLMNOPQRSTUVWXYZ":  # Microsoft Store games are not in that list
        for config in Path(f"{drive}:/XboxGames").glob("*/Content/MicrosoftGame.config"):
            try:
                icon = config.parent / ElementTree.parse(config).find("ShellVisuals").get("Square150x150Logo")
            except (OSError, ElementTree.ParseError, AttributeError, TypeError):
                continue
            if icon.suffix.lower() == ".png" and icon.is_file():
                icons.setdefault(plain(config.parent.parent.name), icon)
    return icons


def logo(category):
    """Icon of the installed game, so no logos have to be shipped or downloaded"""
    icons, name = installed_icons(), plain(category)
    # "Roblox" is listed as "Roblox Player for <user>", "Minecraft" as "Minecraft for Windows"
    icon = icons.get(name) or next((icons[k] for k in sorted(icons) if name and k.startswith(name + " ")), None)
    if not icon:
        raise UserError("No logo")
    if icon.suffix.lower() == ".ico":
        return icon.read_bytes(), "image/x-icon"
    if icon.suffix.lower() == ".png":
        return icon.read_bytes(), "image/png"

    def make(tmp):
        powershell("Add-Type -AssemblyName System.Drawing;"
                   "[System.Drawing.Icon]::ExtractAssociatedIcon($env:CLIP).ToBitmap()"
                   ".Save($env:OUT,[System.Drawing.Imaging.ImageFormat]::Png)", icon, OUT=str(tmp))
    return cached_image(icon, "|logo", make), "image/png"


def cut(name, start, end, limit=0, tracks=(0,)):
    """limit: maximum size in MB for Discord, 0 = full quality. tracks: audio tracks to mix into the new clip"""
    src = clip_path(name)
    if limit and limit not in DISCORD_LIMITS:
        raise UserError("Invalid size limit")
    max_bytes = limit * 1_000_000
    start, end = float(start), float(end)
    length = end - start
    if not (start >= 0 and 0.1 <= length < 24 * 3600):
        raise UserError("Selection is too short")
    if not all(type(t) is int and 0 <= t < 8 for t in tracks) or len(set(tracks)) != len(tracks):
        raise UserError("Invalid audio track")
    out = free_path(f"{src.stem} ({'Discord' if limit else 'Cut'})", ".mp4")
    tmp = out.with_suffix(".tmp")

    def encode(rate):
        base = ["ffmpeg", "-y", "-v", "error", "-ss", f"{start:.3f}", "-i", str(src), "-t", f"{length:.3f}",
                "-map", "0:v:0"]
        if len(tracks) == 1:
            base += ["-map", f"0:a:{tracks[0]}?"]
        elif tracks:
            base += ["-filter_complex", "".join(f"[0:a:{t}]" for t in tracks) + f"amix=inputs={len(tracks)}:normalize=0[a]", "-map", "[a]"]
        if rate:
            height = 1080 if rate > 5_000_000 else 720 if rate > 1_200_000 else 480
            base += ["-vf", f"scale=-2:'min({height},ih)'"]
            quality = ["-b:v", str(rate), "-maxrate", str(rate), "-bufsize", str(rate)]
            nv, x264 = quality, quality
        else:
            nv, x264 = ["-rc", "vbr", "-cq", "19", "-b:v", "0"], ["-crf", "18"]
        tail = ["-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k" if rate else "192k",
                "-movflags", "+faststart", "-f", "mp4", str(tmp)]
        # Re-encode instead of stream copy: otherwise cuts would only be accurate to a few seconds.
        result = run(base + ["-c:v", "h264_nvenc", "-preset", "p5", *nv] + tail)
        if result.returncode:
            result = run(base + ["-c:v", "libx264", "-preset", "veryfast", *x264] + tail)
        if result.returncode:
            raise UserError("ffmpeg: " + (result.stderr.strip().splitlines() or ["unknown error"])[-1])

    try:
        if limit:
            rate = int(max_bytes * 8 * 0.93 / length - 128_000)
            if rate < 300_000:
                longest = int(max_bytes * 8 * 0.93 / 428_000)
                raise UserError(f"Too long for {limit} MB, please trim it to {longest // 60}:{longest % 60:02} min or less")
            rate = min(rate, 20_000_000)
            for _ in range(3):
                encode(rate)
                if tmp.stat().st_size <= max_bytes:
                    break
                rate = int(rate * 0.85)
            else:
                raise UserError(f"Clip does not fit into {limit} MB")
        else:
            encode(None)
        os.replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)
    category = read_meta().get(name, {}).get("category")
    if category is not None:  # a tag inside the file is copied by ffmpeg
        change_meta(lambda m: m.__setitem__(out.name, {"category": category}))
    return {"name": out.name}


def mark(name, favorite=None, category=None):
    clip_path(name)
    if favorite is not None and not isinstance(favorite, bool) or category is not None and not isinstance(category, str):
        raise UserError("Invalid value")

    def change(meta):
        entry = meta.setdefault(name, {})
        if favorite is not None:
            entry["favorite"] = favorite
        if category is not None:
            entry["category"] = " ".join(category.split())[:60]
    change_meta(change)
    return {}


def rename(name, new):
    src = clip_path(name)
    stem = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "", str(new)).strip().rstrip(".")[:150]
    if not stem:
        raise UserError("Name is empty")
    dst = CLIPS / (stem + src.suffix)
    if dst.exists() and not dst.samefile(src):
        raise UserError("Name already exists")
    retry(lambda: src.rename(dst))
    change_meta(lambda m: name in m and m.__setitem__(dst.name, m.pop(name)))
    return {"name": dst.name}


def retry(action):
    for attempt in range(6):  # the player may still hold the file open for a moment
        try:
            return action()
        except PermissionError:
            if attempt == 5:
                raise UserError("File is in use")
            time.sleep(0.25)


def powershell(script, path, **env):
    # pass the path as an environment variable, never in the command text
    result = run(["powershell", "-NoProfile", "-STA", "-Command", "$ErrorActionPreference='Stop';" + script],
                 env={**os.environ, "CLIP": str(path), **env})
    if result.returncode:
        raise UserError((result.stderr.strip().splitlines() or ["PowerShell error"])[0])
    return result.stdout.strip()


def copy(name):
    powershell("Set-Clipboard -LiteralPath $env:CLIP", clip_path(name))
    return {}


def trash(name):
    path = clip_path(name)
    powershell("Add-Type -AssemblyName Microsoft.VisualBasic;"
               "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:CLIP,'OnlyErrorDialogs','SendToRecycleBin')", path)
    if path.exists():
        raise UserError("File is in use")
    change_meta(lambda m: m.pop(name, None))
    return {}


def show(name):
    subprocess.Popen(f'explorer /select,"{clip_path(name)}"')
    return {}


# ---------- OBS: only starting it and what its WebSocket server cannot do, everything else is in clip_record.js ----------

OBS_COPY = os.environ.get("CLIP_OBS")  # folder of a portable OBS, for tests
ENCODER_KEYS = {"rate_control": str, "bitrate": int, "max_bitrate": int, "cqp": int, "crf": int, "target_quality": int, "keyint_sec": int,
                "preset": str, "tune": str, "multipass": str, "profile": str, "bf": int, "lookahead": bool, "adaptive_quantization": bool}


def obs_paths():
    """obs64.exe and its config folder"""
    if OBS_COPY:
        return Path(OBS_COPY, "bin/64bit/obs64.exe"), Path(OBS_COPY, "config/obs-studio")
    try:
        root = winreg.QueryValue(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\OBS Studio")
    except OSError:
        root = Path(os.environ["ProgramFiles"], "obs-studio")
    return Path(root, "bin/64bit/obs64.exe"), Path(os.environ["APPDATA"], "obs-studio")


@cache
def obs_fonts():
    """Open Sans as OBS carries it: uncompressed inside obs64.exe"""
    data, fonts = obs_paths()[0].read_bytes(), {}
    for found in re.finditer(rb"\x00\x01\x00\x00\x00[\x08-\x20]", data):
        start, tables = found.start(), {}
        for i in range(start + 12, start + 12 + 16 * data[start + 5], 16):
            tables[data[i:i + 4]] = struct.unpack(">II", data[i + 8:i + 16])
        if {b"OS/2", b"glyf", b"cmap"} <= tables.keys():
            style = start + tables[b"OS/2"][0]
            weight, flags = struct.unpack(">H", data[style + 4:style + 6])[0], struct.unpack(">H", data[style + 62:style + 64])[0]
            if not flags & 1:  # not italic
                fonts["bold.ttf" if weight >= 600 else "regular.ttf"] = data[start:start + max(map(sum, tables.values())) + 3 & ~3]
    return fonts


def obs_look(name):
    """Icons and font of the installed OBS, so that the Record page looks the same"""
    if name in ("regular.ttf", "bold.ttf"):
        try:
            return obs_fonts()[name], "font/ttf"
        except (OSError, KeyError, struct.error):
            raise UserError("Font not found")
    path = obs_paths()[0].parents[2] / "data/obs-studio/themes" / name
    if not re.fullmatch(r"(Dark|Yami)(/[\w-]+)+\.svg", name) or not path.is_file():
        raise UserError("Icon not found")
    svg = path.read_bytes()
    if b"xmlns=" not in svg:  # browsers insist on it, Qt does not
        svg = svg.replace(b"<svg", b'<svg xmlns="http://www.w3.org/2000/svg"', 1)
    return svg, "image/svg+xml"


def is_running(exe):
    kernel, pids, size = ctypes.windll.kernel32, (ctypes.c_uint32 * 8192)(), ctypes.c_uint32()
    kernel.OpenProcess.restype = ctypes.c_void_p
    ctypes.windll.psapi.EnumProcesses(pids, ctypes.sizeof(pids), ctypes.byref(size))
    for pid in pids[:size.value // 4]:
        process = ctypes.c_void_p(kernel.OpenProcess(0x1000, 0, pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if process:
            name, length = ctypes.create_unicode_buffer(1024), ctypes.c_uint32(1024)
            found = kernel.QueryFullProcessImageNameW(process, 0, name, ctypes.byref(length))
            kernel.CloseHandle(process)
            if found and os.path.normcase(name.value) == os.path.normcase(exe):
                return True
    return False


def write_json(path, data):
    tmp = path.with_suffix(".dahclip-tmp")
    tmp.write_text(json.dumps(data), "utf-8")
    os.replace(tmp, path)


def websocket_config():
    path = obs_paths()[1] / "plugin_config/obs-websocket/config.json"
    try:
        return path, json.loads(path.read_text("utf-8-sig"))
    except (OSError, ValueError):
        return path, {}


def obs_status():
    exe, _ = obs_paths()
    _, config = websocket_config()
    luts = exe.parents[2] / "data/obs-plugins/obs-filters/LUTs"
    return {"installed": exe.is_file(), "running": is_running(exe), "enabled": config.get("server_enabled", False),
            "port": config.get("server_port", 4455), "password": config.get("server_password", "") if config.get("auth_required", True) else "",
            "luts": [p.as_posix() for p in sorted(luts.glob("*.*"))]}


def obs_start():
    exe, folder = obs_paths()
    if not exe.is_file():
        raise UserError("OBS is not installed")
    if is_running(exe):
        return {}
    for scenes in (folder / "basic/scenes").glob("*.json"):  # one copy from before dahclip changed anything
        backup = scenes.with_suffix(".before-dahclip")
        if not backup.exists():
            shutil.copy2(scenes, backup)
    path, config = websocket_config()
    if not (config.get("server_enabled") and config.get("server_password")):
        config = {"server_port": 4455, "alerts_enabled": False, **config, "server_enabled": True, "auth_required": True, "first_load": False}
        config["server_password"] = config.get("server_password") or secrets.token_urlsafe(16)
        path.parent.mkdir(parents=True, exist_ok=True)
        write_json(path, config)
    ctypes.windll.kernel32.SetDllDirectoryW(None)  # the packed exe passes its own DLL folder on to child processes
    subprocess.Popen([str(exe), "--minimize-to-tray", "--startreplaybuffer", *(["--portable", "--multi"] if OBS_COPY else [])], cwd=exe.parent)
    return {}


def obs_encoder(profile, change=None):
    """Recording encoder settings of a profile; OBS reads the file whenever an output starts"""
    for ini in (obs_paths()[1] / "basic/profiles").glob("*/basic.ini"):
        if re.search(rf"(?m)^Name={re.escape(str(profile))}\s*$", ini.read_text("utf-8-sig")):
            break
    else:
        raise UserError("Profile not found")
    path = ini.with_name("recordEncoder.json")
    try:
        settings = json.loads(path.read_text("utf-8-sig"))
    except (OSError, ValueError):
        settings = {}
    if change:
        if any(type(value) is not ENCODER_KEYS.get(key) for key, value in change.items()):
            raise UserError("Invalid encoder setting")
        settings.update(change)
        write_json(path, settings)
    return settings


def pick(filter=""):
    """Windows dialog for a file, or for a folder without a filter"""
    dialog = "OpenFileDialog -Property @{Filter=$env:FILTER}" if filter else "FolderBrowserDialog"
    path = powershell("[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms;"
                      f"$d=New-Object System.Windows.Forms.{dialog}; $top=New-Object System.Windows.Forms.Form -Property @{{TopMost=$true}};"
                      "if($d.ShowDialog($top) -eq 'OK'){ if($env:FILTER){$d.FileName}else{$d.SelectedPath} }", "", FILTER=str(filter))
    return {"path": path.replace("\\", "/")}


def open_folder():
    os.startfile(CLIPS)
    return {}


ACTIONS = {"open_folder": open_folder, "obs_status": obs_status, "obs_start": obs_start, "obs_encoder": obs_encoder, "pick": pick, "cut": cut, "mark": mark, "rename": rename, "copy": copy, "trash": trash, "show": show}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, body, ctype="application/json", status=200, headers=()):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in headers:
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def guarded(self, action):
        # Keep other websites out (DNS rebinding)
        if self.headers.get("Host") != f"127.0.0.1:{PORT}":
            self.close_connection = True
            return self.reply({"error": "Forbidden"}, status=403)
        try:
            action()
        except UserError as e:
            self.reply({"error": str(e)}, status=400)
        except ConnectionError:
            self.close_connection = True
        except Exception as e:
            self.reply({"error": f"{type(e).__name__}: {e}"}, status=500)

    def do_GET(self):
        self.guarded(self.get)

    def do_POST(self):
        self.guarded(self.post)

    def get(self):
        url = urlsplit(self.path)
        name = parse_qs(url.query).get("name", [""])[0]  # file name, for /logo the category
        if url.path == "/":
            self.reply((HERE / "clip_dashboard.html").read_bytes(), "text/html; charset=utf-8")
        elif url.path == "/style.css":
            self.reply((HERE / "clip_dashboard.css").read_bytes(), "text/css; charset=utf-8")
        elif url.path == "/record.js":
            self.reply((HERE / "clip_record.js").read_bytes(), "text/javascript; charset=utf-8")
        elif url.path.startswith("/obs/"):
            self.reply(*obs_look(url.path[5:]), headers=[("Cache-Control", "max-age=86400")])
        elif url.path == "/icon":
            self.reply((HERE / "clip_dashboard.ico").read_bytes(), "image/x-icon")
        elif url.path == "/alive":
            self.alive()
        elif url.path == "/api/ping":
            touch()
            self.reply({"app": "dahclip"})
        elif url.path == "/api/clips":
            if not CLIPS.is_dir():
                raise UserError(f"Folder not found: {CLIPS}. Drag your clip folder onto the app to open it.")
            if not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
                raise UserError("ffmpeg not found. Run \"winget install Gyan.FFmpeg\" and restart the app.")
            self.reply({"folder": str(CLIPS), "clips": list_clips()})
        elif url.path == "/thumb":
            self.reply(thumbnail(clip_path(name)), "image/jpeg", headers=[("Cache-Control", "max-age=86400")])
        elif url.path == "/strip":
            self.reply(filmstrip(clip_path(name)), "image/jpeg", headers=[("Cache-Control", "max-age=86400")])
        elif url.path == "/logo":
            self.reply(*logo(name), headers=[("Cache-Control", "max-age=86400")])
        elif url.path == "/video":
            self.video(clip_path(name))
        else:
            self.reply({"error": "Not found"}, status=404)

    def alive(self):
        """Stays connected as long as the window is open, the server lives by it"""
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        windows.add(self)
        try:
            while True:
                self.wfile.write(b": still here\n\n")
                time.sleep(1)
        finally:  # writing fails once the window is gone
            windows.discard(self)
            touch()

    def video(self, path):
        size = path.stat().st_size
        match = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", "bytes=0-"))
        start = int(match[1]) if match else 0
        if start >= size:
            return self.reply(b"", status=416, headers=[("Content-Range", f"bytes */{size}")])
        end = min(int(match[2]) if match and match[2] else size - 1, start + CHUNK - 1, size - 1)
        with open(path, "rb") as f:
            f.seek(start)
            data = f.read(end - start + 1)
        self.reply(data, EXTS[path.suffix.lower()], 206,
                   [("Accept-Ranges", "bytes"), ("Content-Range", f"bytes {start}-{start + len(data) - 1}/{size}")])

    def post(self):
        # A custom header forces a CORS preflight for other sites, which this server never answers
        if self.headers.get("X-Clips") != "1":
            self.close_connection = True
            return self.reply({"error": "Forbidden"}, status=403)
        data = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        action = ACTIONS.get(self.path.removeprefix("/api/"))
        if not action:
            return self.reply({"error": "Not found"}, status=404)
        self.reply(action(**data))


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False  # otherwise two instances could bind the same port on Windows


def touch():
    global last_seen
    last_seen = time.monotonic()


def wait_for_close(edge):
    """The Edge process says nothing about the window: if another one is still running, it hands the window over and ends"""
    while True:
        time.sleep(0.5)
        # The first page load may take a while. A window without connection but with a running process may just be asleep.
        limit = 10 if edge.poll() is not None else 60
        if not windows and time.monotonic() - last_seen > limit:
            return


def already_running():
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(f"http://127.0.0.1:{PORT}/api/ping", timeout=2) as r:
            return json.load(r).get("app") == "dahclip"
    except (OSError, ValueError):
        return False


def open_window():
    for base in (os.environ.get("ProgramFiles(x86)"), os.environ.get("ProgramFiles")):
        edge = Path(base or "") / "Microsoft/Edge/Application/msedge.exe"
        if edge.is_file():
            touch()
            return subprocess.Popen([str(edge), f"--app=http://127.0.0.1:{PORT}/", f"--user-data-dir={CACHE / 'edge'}",
                            "--window-size=1360,860", "--no-first-run", "--no-default-browser-check",
                            "--disable-background-mode", "--disable-extensions"])
    raise SystemExit("Microsoft Edge not found")


if __name__ == "__main__":
    CACHE.mkdir(parents=True, exist_ok=True)
    for _ in range(20):
        try:
            server = Server(("127.0.0.1", PORT), Handler)
            break
        except OSError:
            if already_running():  # the ping keeps it alive until the new window is connected
                open_window()
                raise SystemExit
            time.sleep(0.25)  # it is just closing, take over
    else:
        raise SystemExit(f"Port {PORT} is used by another program")
    if "--no-window" in sys.argv:
        server.serve_forever()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    wait_for_close(open_window())
