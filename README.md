<img src="dahclip.svg" width="96" alt="dahclip logo">

# dahclip

Two small tools for OBS on Windows:

- **`clip_lengths.lua`**: OBS script with up to 5 clip hotkeys of different lengths (e.g. 30 s, 1 min, 5 min), a clip sound, automatic game detection, and a fixed recording resolution with a stretched display capture (e.g. 1440x1080 stretched to 1920x1080).
- **dahclip** (`dahclip.exe` or `clip_dashboard.pyw`): desktop window to view, trim, rename, copy and delete your clips, filter them by game, mark favorites, and export them under the Discord size limit (10, 20, 25 or 50 MB).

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

**Save selection** replaces the clip with the trimmed version, the old version goes to the Recycle Bin. **For Discord** leaves the clip alone and creates a smaller copy.

Favorites and manual categories are stored in `.clips.json` inside the clip folder.

Clips with several audio tracks show the tracks in the editor. Choose which ones are mixed into the saved clip.

Download `dahclip.exe` from the [latest release](https://github.com/thochdrei/dahclip/releases/latest) and start it. To use a different clip folder, drag the folder onto the `.exe`. The file is not code-signed, so Windows may show a SmartScreen warning on first start.

Or run it with Python:

```powershell
pythonw clip_dashboard.pyw "D:\My Clips"
```

Without an argument it uses `Videos\OBS` in your user folder. dahclip only runs locally on `127.0.0.1` and exits when you close its window.

## Build the exe

```powershell
pip install pyinstaller
pyinstaller --onefile --windowed --name dahclip --icon clip_dashboard.ico --add-data "clip_dashboard.html;." --add-data "clip_dashboard.css;." --add-data "clip_dashboard.ico;." clip_dashboard.pyw
```

## Test

```powershell
python test_clip_dashboard.py
python test_clip_dashboard.py dist\dahclip.exe
```

Creates synthetic clips in a temp folder and never touches your real clips. One test clip ends up in the Recycle Bin.

## License

[MIT](LICENSE)
