"""Clip-Dashboard: Clips ansehen, schneiden, kopieren, umbenennen, löschen.

Start: pythonw clip_dashboard.pyw [Clip-Ordner]
Lokaler Server (nur 127.0.0.1) + Edge im App-Fenster. Braucht nur Python und ffmpeg.
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
CLIPS = Path(ARGS[0]) if ARGS else Path.home() / "Videos" / "OBS"
PORT = int(os.environ.get("CLIP_PORT", 47653))
CACHE = Path(tempfile.gettempdir()) / "clip-dashboard"
EXTS = {".mp4": "video/mp4", ".mov": "video/mp4", ".mkv": "video/x-matroska"}
CHUNK = 4 * 1024 * 1024  # kleine Häppchen, damit Dateien nie lange offen (= gesperrt) sind
NO_WINDOW = subprocess.CREATE_NO_WINDOW
DISCORD_BYTES = 10_000_000

thumb_slots = threading.Semaphore(3)
probe_pool = ThreadPoolExecutor(3)
durations = {}  # (name, mtime, size) -> Sekunden, None = wird gerade ermittelt


class UserError(Exception):
    """Fehler, dessen Text der Nutzer sehen soll."""


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                          stdin=subprocess.DEVNULL, creationflags=NO_WINDOW, **kw)


def clip_path(name):
    """Nur Videodateien direkt im Clip-Ordner, keine Pfade."""
    if not isinstance(name, str) or re.search(r'[\\/:*?"<>|\x00-\x1f]', name) or Path(name).suffix.lower() not in EXTS:
        raise UserError("Ungültiger Dateiname")
    path = CLIPS / name
    if not path.is_file():
        raise UserError("Clip nicht gefunden")
    return path


def free_path(stem, ext):
    path, n = CLIPS / f"{stem}{ext}", 2
    while path.exists():
        path, n = CLIPS / f"{stem} {n}{ext}", n + 1
    return path


def probe(path):
    out = run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)]).stdout
    try:
        return float(out)
    except ValueError:
        return 0.0  # noch nicht fertig geschrieben oder defekt


def list_clips():
    clips = []
    for entry in os.scandir(CLIPS):
        if not entry.is_file() or Path(entry.name).suffix.lower() not in EXTS:
            continue
        st = entry.stat()
        key = (entry.name, st.st_mtime_ns, st.st_size)
        if key not in durations:
            durations[key] = None
            probe_pool.submit(lambda k=key, p=entry.path: durations.__setitem__(k, probe(p)))
        clips.append({"name": entry.name, "mtime": st.st_mtime, "size": st.st_size, "duration": durations[key]})
    return sorted(clips, key=lambda c: -c["mtime"])


def thumbnail(path):
    st = path.stat()
    out = CACHE / (hashlib.sha1(f"{path}|{st.st_mtime_ns}|{st.st_size}".encode()).hexdigest() + ".jpg")
    with thumb_slots:
        if not out.exists():
            tmp = out.with_suffix(f".{threading.get_ident()}.tmp")
            for seek in ("1", "0"):  # Clips unter 1 s haben bei Sekunde 1 kein Bild
                run(["ffmpeg", "-y", "-v", "error", "-ss", seek, "-i", str(path), "-frames:v", "1",
                     "-vf", "scale=480:-2", "-q:v", "4", "-f", "mjpeg", str(tmp)])
                if tmp.exists() and tmp.stat().st_size:
                    os.replace(tmp, out)
                    break
    if not out.exists():
        raise UserError("Kein Vorschaubild")
    return out.read_bytes()


def cut(name, start, end, discord):
    src = clip_path(name)
    start, end = float(start), float(end)
    length = end - start
    if not (start >= 0 and 0.1 <= length < 24 * 3600):
        raise UserError("Ausschnitt ist zu kurz")
    out = free_path(f"{src.stem} ({'Discord' if discord else 'Schnitt'})", ".mp4")
    tmp = out.with_suffix(".tmp")

    def encode(rate):
        base = ["ffmpeg", "-y", "-v", "error", "-ss", f"{start:.3f}", "-i", str(src), "-t", f"{length:.3f}",
                "-map", "0:v:0", "-map", "0:a:0?"]
        if rate:
            height = 1080 if rate > 5_000_000 else 720 if rate > 1_200_000 else 480
            base += ["-vf", f"scale=-2:'min({height},ih)'"]
            quality = ["-b:v", str(rate), "-maxrate", str(rate), "-bufsize", str(rate)]
            nv, x264 = quality, quality
        else:
            nv, x264 = ["-rc", "vbr", "-cq", "19", "-b:v", "0"], ["-crf", "18"]
        tail = ["-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k" if rate else "192k",
                "-movflags", "+faststart", "-f", "mp4", str(tmp)]
        # Neu encodieren statt kopieren: sonst wäre der Schnitt nur auf ein paar Sekunden genau.
        result = run(base + ["-c:v", "h264_nvenc", "-preset", "p5", *nv] + tail)
        if result.returncode:
            result = run(base + ["-c:v", "libx264", "-preset", "veryfast", *x264] + tail)
        if result.returncode:
            raise UserError("ffmpeg: " + (result.stderr.strip().splitlines() or ["unbekannter Fehler"])[-1])

    try:
        if discord:
            rate = int(DISCORD_BYTES * 8 * 0.93 / length - 128_000)
            if rate < 300_000:
                raise UserError("Zu lang für 10 MB, bitte kürzer schneiden (max. ca. 2:50 min)")
            rate = min(rate, 20_000_000)
            for _ in range(3):
                encode(rate)
                if tmp.stat().st_size <= DISCORD_BYTES:
                    break
                rate = int(rate * 0.85)
            else:
                raise UserError("Clip passt nicht in 10 MB")
        else:
            encode(None)
        os.replace(tmp, out)
    finally:
        tmp.unlink(missing_ok=True)
    return {"name": out.name}


def rename(name, new):
    src = clip_path(name)
    stem = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "", str(new)).strip().rstrip(".")[:150]
    if not stem:
        raise UserError("Name ist leer")
    dst = CLIPS / (stem + src.suffix)
    if dst.exists() and not dst.samefile(src):
        raise UserError("Name gibt es schon")
    retry(lambda: src.rename(dst))
    return {"name": dst.name}


def retry(action):
    for attempt in range(6):  # Player kann die Datei noch einen Moment offen haben
        try:
            return action()
        except PermissionError:
            if attempt == 5:
                raise UserError("Datei wird gerade benutzt")
            time.sleep(0.25)


def powershell(script, path):
    # Pfad per Umgebungsvariable, nie im Befehlstext
    result = run(["powershell", "-NoProfile", "-STA", "-Command", "$ErrorActionPreference='Stop';" + script],
                 env={**os.environ, "CLIP": str(path)})
    if result.returncode:
        raise UserError((result.stderr.strip().splitlines() or ["PowerShell-Fehler"])[0])


def copy(name):
    powershell("Set-Clipboard -LiteralPath $env:CLIP", clip_path(name))
    return {}


def trash(name):
    path = clip_path(name)
    powershell("Add-Type -AssemblyName Microsoft.VisualBasic;"
               "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:CLIP,'OnlyErrorDialogs','SendToRecycleBin')", path)
    if path.exists():
        raise UserError("Datei wird gerade benutzt")
    return {}


def show(name):
    subprocess.Popen(f'explorer /select,"{clip_path(name)}"')
    return {}


ACTIONS = {"cut": cut, "rename": rename, "copy": copy, "trash": trash, "show": show}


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
        # Fremde Webseiten aussperren (DNS-Rebinding)
        if self.headers.get("Host") != f"127.0.0.1:{PORT}":
            self.close_connection = True
            return self.reply({"error": "Verboten"}, status=403)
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
        name = parse_qs(url.query).get("name", [""])[0]
        if url.path == "/":
            self.reply((HERE / "clip_dashboard.html").read_bytes(), "text/html; charset=utf-8")
        elif url.path == "/icon":
            self.reply((HERE / "clip_dashboard.ico").read_bytes(), "image/x-icon")
        elif url.path == "/api/clips":
            if not CLIPS.is_dir():
                raise UserError(f"Ordner nicht gefunden: {CLIPS}")
            self.reply({"folder": str(CLIPS), "clips": list_clips()})
        elif url.path == "/thumb":
            self.reply(thumbnail(clip_path(name)), "image/jpeg", headers=[("Cache-Control", "max-age=86400")])
        elif url.path == "/video":
            self.video(clip_path(name))
        else:
            self.reply({"error": "Nicht gefunden"}, status=404)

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
        # Eigener Header erzwingt bei fremden Seiten einen CORS-Preflight, den es hier nicht gibt
        if self.headers.get("X-Clips") != "1":
            self.close_connection = True
            return self.reply({"error": "Verboten"}, status=403)
        data = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        action = ACTIONS.get(self.path.removeprefix("/api/"))
        if not action:
            return self.reply({"error": "Nicht gefunden"}, status=404)
        self.reply(action(**data))


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False  # sonst könnten unter Windows zwei Instanzen denselben Port belegen


def open_window():
    for base in (os.environ.get("ProgramFiles(x86)"), os.environ.get("ProgramFiles")):
        edge = Path(base or "") / "Microsoft/Edge/Application/msedge.exe"
        if edge.is_file():
            # Eigenes Profil: Prozess endet mit dem Fenster, danach beendet sich auch der Server
            subprocess.run([str(edge), f"--app=http://127.0.0.1:{PORT}/", f"--user-data-dir={CACHE / 'edge'}",
                            "--window-size=1360,860", "--no-first-run", "--no-default-browser-check",
                            "--disable-background-mode", "--disable-extensions"])
            return
    raise SystemExit("Microsoft Edge nicht gefunden")


if __name__ == "__main__":
    CACHE.mkdir(parents=True, exist_ok=True)
    try:
        server = Server(("127.0.0.1", PORT), Handler)
    except OSError:
        open_window()  # läuft schon, nur Fenster öffnen
        raise SystemExit
    if "--no-window" in sys.argv:
        server.serve_forever()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    open_window()
