"""dahclip, the clip dashboard: view, trim, sort, copy, rename and delete clips.

Start: pythonw clip_dashboard.pyw [clip folder]
Local server (127.0.0.1 only) + Edge in an app window. Needs only Python and ffmpeg.
"""
import hashlib
import json
import os
import re
import shutil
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
    """limit: maximum size in MB for an extra copy for Discord, 0 = full quality, replaces the clip. tracks: audio tracks to mix into the result"""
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
    out = free_path(f"{src.stem} (Discord)", ".mp4") if limit else src.with_suffix(".mp4")
    if out.exists() and not out.samefile(src):
        raise UserError(f"{out.name} already exists")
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
        own, st = read_meta().get(name, {}), src.stat()
        if limit:
            own = {k: v for k, v in own.items() if k == "category"}
        else:
            os.utime(tmp, ns=(st.st_atime_ns, st.st_mtime_ns))  # keeps its date and place in the list
            trash(name)  # only now, the new clip is complete
        os.replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)
    if own:  # a tag inside the file is copied by ffmpeg
        change_meta(lambda m: m.__setitem__(out.name, own))
    st = out.stat()
    probed[out.name, st.st_mtime_ns, st.st_size] = probe(out)  # the editor shows it right away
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


ACTIONS = {"cut": cut, "mark": mark, "rename": rename, "copy": copy, "trash": trash, "show": show}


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
