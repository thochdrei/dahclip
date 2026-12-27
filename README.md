# OBS Clip Tools

Zwei kleine Werkzeuge für OBS unter Windows:

- **`clip_lengths.lua`**: OBS-Script mit bis zu 5 Clip-Hotkeys in verschiedenen Längen (z. B. 30 s, 1 min, 5 min), Clip-Sound und fester Aufnahme-Auflösung mit gestreckter Monitoraufnahme (z. B. 1440x1080 stretched auf 1920x1080).
- **`clip_dashboard.pyw`**: Desktop-Fenster zum Ansehen, Schneiden, Umbenennen, Kopieren und Löschen der Clips, inklusive Export unter 10 MB für Discord.

## Voraussetzungen

- Windows 11, OBS 32 mit aktiviertem Replay-Puffer
- `ffmpeg` und `ffprobe` im `PATH`
- Für das Dashboard: Python 3.12 und Microsoft Edge

## OBS-Script

1. In OBS **Tools > Scripts > +** `clip_lengths.lua` wählen. `clip.wav` muss im selben Ordner liegen.
2. Clip-Längen in den Script-Einstellungen festlegen (Sekunden, 0 = aus).
3. Unter **Settings > Hotkeys** Tasten für „Clip 1“ bis „Clip 5“ setzen.

Der Replay-Puffer wird automatisch auf die längste Clip-Länge erhöht. Das kostet Arbeitsspeicher: 5 min bei 35 Mbit/s sind rund 1,3 GB.

## Dashboard

```powershell
pythonw clip_dashboard.pyw "D:\Meine Clips"
```

Ohne Angabe wird `Videos\OBS` im Benutzerordner verwendet. Das Dashboard läuft nur lokal auf `127.0.0.1` und beendet sich mit dem Fenster.

## Test

```powershell
python test_clip_dashboard.py
```

Erzeugt künstliche Clips in einem Temp-Ordner, echte Clips bleiben unberührt. Ein Testclip landet im Papierkorb.

## Lizenz

[MIT](LICENSE)
