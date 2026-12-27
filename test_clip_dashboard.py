"""Self-test with synthetic clips in a temp folder: python test_clip_dashboard.py [path to the built exe]"""
import json, os, re, subprocess, sys, tempfile, time, urllib.error, urllib.request
from pathlib import Path
from urllib.parse import quote

PORT = 47699
BASE = f"http://127.0.0.1:{PORT}"

def req(path, data=None, **headers):
    if data is not None:
        headers = {"X-Clips": "1", **headers}
    r = urllib.request.Request(BASE + path, None if data is None else json.dumps(data).encode(), headers)
    try:
        with urllib.request.urlopen(r) as a:
            return a.status, a.read(), a.headers
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers

def duration(p):
    return float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)]))

with tempfile.TemporaryDirectory() as d:
    d = Path(d); name = "Replay ä & 100% [30s].mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1920x1080:r=60:d=30", "-f", "lavfi", "-i", "sine=440:d=30",
                    "-metadata", "genre=Rust", "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "35M", "-g", "250", "-c:a", "aac", str(d / name)], check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=s=640x360:r=30:d=0.6", str(d / "short.mp4")], check=True)
    (d / "secret.txt").write_text("x")
    app = sys.argv[1:2] or [sys.executable, str(Path(__file__).with_name("clip_dashboard.pyw"))]
    srv = subprocess.Popen([*app, str(d), "--no-window"],
                           env={**os.environ, "CLIP_PORT": str(PORT)})
    try:
        for _ in range(50):
            try: req("/api/clips"); break
            except urllib.error.URLError: time.sleep(0.1)
        time.sleep(1.5)
        clips = {c["name"]: c for c in json.loads(req("/api/clips")[1])["clips"]}
        assert set(clips) == {name, "short.mp4"} and abs(clips[name]["duration"] - 30) < 0.1, clips
        for n in clips:
            assert req("/thumb?name=" + quote(n))[1][:2] == b"\xff\xd8", n
            assert req("/strip?name=" + quote(n))[1][:2] == b"\xff\xd8", n
        raw = (d / name).read_bytes()
        s, body, h = req("/video?name=" + quote(name), Range="bytes=1000-1999")
        assert s == 206 and body == raw[1000:2000] and h["Content-Range"] == f"bytes 1000-1999/{len(raw)}"
        assert req("/video?name=" + quote(name), Range=f"bytes={len(raw)}-")[0] == 416
        assert req("/logo?name=" + quote("..\\No such game"))[0] == 400
        # Design system: every class used in the HTML exists, colors only in the token block
        css, html, record = (req(p)[1].decode() for p in ("/style.css", "/", "/record.js"))
        used = {c for v in re.findall(r'class(?:Name = bad \? |=)"([^"]+)"', html) for c in v.split()}
        used |= {c for v in re.findall(r'className: "([^"]+)"', record) for c in v.split()}
        assert used and not [c for c in used if not re.search(rf"\.{c}(?![\w-])", css)], used
        assert " style=" not in html and not re.search(r"#[0-9a-f]{3,8}\b|hsl\(\d", css + html.split("<script>")[0])
        assert " style=" not in record and not set(re.findall(r'\$\("(\w+)"\)', record)) - set(re.findall(r'\bid="(\w+)"', html))
        assert not set(re.findall(r"var\((--[\w-]+)", css)) - set(re.findall(r"(--[\w-]+):", css))
        # Protection
        assert req("/api/clips", Host="evil.example")[0] == 403
        assert req("/api/trash", {"name": "short.mp4"}, **{"X-Clips": "0"})[0] == 403
        for bad in ("../x.mp4", "secret.txt", "C:\\x.mp4", "a.mp4:b.mp4", None):
            assert req("/api/trash", {"name": bad})[0] == 400, bad
        # Trimming: exact, not just on keyframes
        t = time.time(); s, body, _ = req("/api/cut", {"name": name, "start": 3.3, "end": 10.8})
        assert s == 200, body
        out = d / json.loads(body)["name"]; print("Cut", out.name, duration(out), f"{time.time()-t:.1f}s")
        assert abs(duration(out) - 7.5) < 0.05
        t = time.time(); s, body, _ = req("/api/cut", {"name": name, "start": 0, "end": 30, "limit": 25})
        assert s == 200, body
        dc = d / json.loads(body)["name"]; print("Discord", dc.stat().st_size, duration(dc), f"{time.time()-t:.1f}s")
        assert 20_000_000 < dc.stat().st_size <= 25_000_000 and abs(duration(dc) - 30) < 0.1
        assert req("/api/cut", {"name": name, "start": 5, "end": 5})[0] == 400
        assert req("/api/cut", {"name": name, "start": 0, "end": 5, "limit": 7})[0] == 400
        assert (d / name).read_bytes() == raw, "original was modified"
        # Several audio tracks: names, one track, a mix, none
        subprocess.run(["ffmpeg", "-v", "error", "-i", str(d / "short.mp4"), "-f", "lavfi", "-i", "sine=300:d=0.6", "-f", "lavfi", "-i", "sine=900:d=0.6", "-map", "0:v", "-map", "1", "-map", "2",
                        "-metadata:s:a:1", "handler_name=Discord", str(d / "tracks.mp4")], check=True)
        req("/api/clips"); time.sleep(0.8)
        assert next(c for c in json.loads(req("/api/clips")[1])["clips"] if c["name"] == "tracks.mp4")["tracks"] == ["Track 1", "Discord"]
        for tracks, count in (([1], 1), ([0, 1], 1), ([], 0)):
            s, body, _ = req("/api/cut", {"name": "tracks.mp4", "start": 0, "end": 0.5, "tracks": tracks}); assert s == 200, body
            streams = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", str(d / json.loads(body)["name"])], text=True).split()
            assert len(streams) == count, (tracks, streams)
        assert req("/api/cut", {"name": "tracks.mp4", "start": 0, "end": 0.5, "tracks": ["0:v"]})[0] == 400
        # OBS: settings are checked before anything is written
        assert "running" in json.loads(req("/api/obs_status", {})[1]) and req("/api/obs_status", {}, **{"X-Clips": "0"})[0] == 403
        assert req("/api/obs_encoder", {"profile": "../x"})[0] == 400
        for bad in ("Dark/../../../../bin/64bit/obs64.exe", "Dark/x.svg", "../x.svg", "obs.ttf"):
            assert req("/obs/" + bad)[0] == 400, bad
        # Categories and favorites: tag from the file, manual override, kept on cut and rename, gone after delete
        def info(n):
            time.sleep(0.8 if req("/api/clips") else 0)
            return next(c for c in json.loads(req("/api/clips")[1])["clips"] if c["name"] == n)
        assert (info(name)["category"], info(name)["favorite"]) == ("Rust", False)
        assert info(out.name)["category"] == "Rust"
        assert req("/api/mark", {"name": out.name, "favorite": True})[0] == 200
        assert req("/api/mark", {"name": out.name, "category": "  Just   Chatting "})[0] == 200
        assert req("/api/mark", {"name": out.name, "favorite": "yes"})[0] == 400
        assert (info(out.name)["category"], info(out.name)["favorite"]) == ("Just Chatting", True)
        again = json.loads(req("/api/cut", {"name": out.name, "start": 0, "end": 1})[1])["name"]
        assert (info(again)["category"], info(again)["favorite"]) == ("Just Chatting", False)
        # Rename, delete
        assert json.loads(req("/api/rename", {"name": out.name, "new": 'Ace: "wow"?'})[1])["name"] == "Ace wow.mp4"
        assert req("/api/rename", {"name": "Ace wow.mp4", "new": "short"})[0] == 400
        assert (info("Ace wow.mp4")["category"], info("Ace wow.mp4")["favorite"]) == ("Just Chatting", True)
        s, body, _ = req("/api/trash", {"name": "Ace wow.mp4"})
        assert "Ace wow.mp4" not in json.loads((d / ".clips.json").read_text("utf-8"))
        assert s == 200 and not (d / "Ace wow.mp4").exists(), body
        assert not list(d.glob("*.tmp"))
        print("OK")
    finally:
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(srv.pid)], capture_output=True); srv.wait()  # /T: the exe runs as two processes
