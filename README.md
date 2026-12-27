<img src="dahclip.svg" width="96" alt="dahclip logo">

# OBS Clip Tools

Two small tools for OBS on Windows:

- **`clip_lengths.lua`**: OBS script with up to 5 clip hotkeys of different lengths (e.g. 30 s, 1 min, 5 min), a clip sound, automatic game detection, and a fixed recording resolution with a stretched display capture (e.g. 1440x1080 stretched to 1920x1080).
- **dahclip** (`dahclip.exe` or `clip_dashboard.pyw`): desktop window to view, trim, rename, copy and delete your clips, filter them by game, mark favorites, and export them under the Discord size limit (10, 20, 25 or 50 MB). Its Record view controls OBS.

## Requirements

- Windows 11 and OBS 32 with the replay buffer enabled
- `ffmpeg` and `ffprobe` in your `PATH`
- For dahclip: Microsoft Edge, and Python 3.12 unless you use the `.exe`

ffmpeg can be installed with `winget install Gyan.FFmpeg`.

## OBS script

1. In OBS, open **Tools > Scripts > +** and choose `clip_lengths.lua`. Keep `clip.wav` in the same folder.
2. Set the clip lengths in the script settings (seconds, 0 = off).
3. Assign keys to "Clip 1" to "Clip 5" under **Settings > Hotkeys**.

The replay buffer is raised automatically to the longest clip length. This uses memory: 5 minutes at 35 Mbit/s take about 1.3 GB.

By default the script sets the OBS canvas and output to 1920x1080 and stretches display captures positioned at the top left to the full frame. You can change or turn off both in the script settings.

### Game detection

When you press a clip hotkey, the script looks at the window in front and stores the game in the clip file. It knows games in Steam, Epic Games and Xbox library folders plus a few others such as Fortnite, Minecraft, Roblox and VALORANT. Everything else counts as "Just Chatting". You can change the category in dahclip. Recordings saved with the normal OBS "Save Replay" hotkey are not tagged.

## dahclip, the clip dashboard

Each category shows the logo of the installed game, read from your PC (Windows list of installed programs and XboxGames folders). Games that are not installed get a colored bead. Click a clip's name to rename it. The editor shows a filmstrip of the clip in the trim bar.

Favorites and manual categories are stored in `.clips.json` inside the clip folder.

### Record view

The switch at the top changes between your clips and OBS. OBS still does the recording, dahclip is a second window for it. It looks and works like OBS Studio with its default theme, and reads the icons and the font from your installed OBS:

- preview, scenes, sources, audio mixer, scene transitions, controls and studio mode
- filters, properties, transform and advanced audio properties in their own windows
- settings for output, audio, video, hotkeys and advanced
- **Tools > Save Clip** and **Tools > Scripts** for the clip lengths of `clip_lengths.lua`
- "One Track per Audio Source" in the advanced audio properties

What dahclip cannot do stays in OBS: stream setup, new profiles and scene collections, the order of the scenes, and a few source types and settings ("Open in OBS").

Press **Start OBS** once. dahclip then starts OBS in the tray and turns on its built-in WebSocket server with a random password. That server is reachable from your network, but only with the password; Windows may ask about the firewall, and you can decline. Your scene collections are copied once to `*.before-dahclip` next to the originals. OBS keeps running when you close dahclip, so the hotkeys still work.

Changing quality or audio tracks restarts the replay buffer. Whatever was not saved as a clip is lost.

Clips with several audio tracks show the tracks in the editor. Choose which ones are mixed into the new clip.

### Install

Download `dahclip.exe` from the [latest release](https://github.com/thochdrei/obs-clip-tools/releases/latest) and start it. To use a different clip folder, drag the folder onto the `.exe`. The file is not code-signed, so Windows may show a SmartScreen warning on first start.

Or run it with Python:

```powershell
pythonw clip_dashboard.pyw "D:\My Clips"
```

Without an argument it uses `Videos\OBS` in your user folder. dahclip only runs locally on `127.0.0.1` and exits when you close its window.

## Build the exe

```powershell
pip install pyinstaller
pyinstaller --onefile --windowed --name dahclip --icon clip_dashboard.ico --add-data "clip_dashboard.html;." --add-data "clip_dashboard.css;." --add-data "clip_record.js;." --add-data "clip_dashboard.ico;." clip_dashboard.pyw
```

## Test

```powershell
python test_clip_dashboard.py
python test_clip_dashboard.py dist\dahclip.exe
```

Creates synthetic clips in a temp folder and never touches your real clips. One test clip ends up in the Recycle Bin.

## License

[MIT](LICENSE)
