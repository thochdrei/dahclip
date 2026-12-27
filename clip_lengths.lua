-- Clip lengths + stretched recording for OBS (Windows, OBS 32)
-- Clips: a hotkey saves the replay buffer, ffmpeg cuts out the last N seconds (no re-encoding).
-- Resolution: the recording size stays fixed (default 1920x1080) and the display capture is stretched to it,
-- whatever resolution the monitor currently has (e.g. 1440x1080 stretched).

local obs = obslua
local ffi = require("ffi")

ffi.cdef [[
int MultiByteToWideChar(uint32_t cp, uint32_t flags, const char *src, int len, wchar_t *dst, int dstlen);
void *ShellExecuteW(void *hwnd, const wchar_t *verb, const wchar_t *file, const wchar_t *params, const wchar_t *dir, int show);
int PlaySoundW(const wchar_t *file, void *module, uint32_t flags);
bool os_file_exists(const char *path);
int WideCharToMultiByte(uint32_t cp, uint32_t flags, const wchar_t *src, int len, char *dst, int dstlen, void *def, void *used);
void *GetForegroundWindow(void);
uint32_t GetWindowThreadProcessId(void *hwnd, uint32_t *pid);
int GetWindowTextW(void *hwnd, wchar_t *text, int max);
void *OpenProcess(uint32_t access, int inherit, uint32_t pid);
int QueryFullProcessImageNameW(void *process, uint32_t flags, wchar_t *name, uint32_t *size);
int CloseHandle(void *handle);
void obs_queue_task(int type, void (*task)(void *), void *param, bool wait);
void obs_frontend_reset_video(void);
]]
local shell32, user32 = ffi.load("shell32"), ffi.load("user32")
local winmm = ffi.load("winmm")
local libobs, frontend = ffi.load("obs"), ffi.load("obs-frontend-api")

local SLOTS = 5
local DEFAULTS = { 30, 60, 300, 0, 0 }

local lengths = {}      -- seconds per slot, 0 = off
local hotkeys = {}
local pending = {}      -- {sec, category} entries waiting for the next saved replay
local fix_res, stretch, ffmpeg = true, true, "ffmpeg"
local rec_w, rec_h = 1920, 1080
local sound_on, sound = true, ""
local sound_buf         -- keep a reference, PlaySoundW runs asynchronously
local restart_buffer = false
local stretch_pending = false
local last_size, tried_size
local own              -- settings of this script
local last_category    -- of the last window in front that was not dahclip

---------------------------------------------------------------- Clips

local function wide(s)
  local n = ffi.C.MultiByteToWideChar(65001, 0, s, -1, nil, 0)
  local buf = ffi.new("wchar_t[?]", n)
  ffi.C.MultiByteToWideChar(65001, 0, s, -1, buf, n)
  return buf
end

local function label(sec)
  if sec % 60 == 0 then return (sec / 60) .. "min" end
  return sec .. "s"
end

---------------------------------------------------------------- Game detection

local JUST_CHATTING = "Just Chatting"

-- Games outside the known library folders, by exe name
local GAMES_BY_EXE = {
  ["fortniteclient-win64-shipping.exe"] = "Fortnite",
  ["robloxplayerbeta.exe"] = "Roblox",
  ["valorant-win64-shipping.exe"] = "VALORANT",
  ["league of legends.exe"] = "League of Legends",
  ["escapefromtarkov.exe"] = "Escape from Tarkov",
  ["gta5.exe"] = "Grand Theft Auto V",
  ["overwatch.exe"] = "Overwatch",
  ["minecraft.windows.exe"] = "Minecraft",
}
-- Library folders contain one folder per game
local LIBRARIES = { "\\steamapps\\common\\([^\\]+)\\", "\\Epic Games\\([^\\]+)\\", "\\XboxGames\\([^\\]+)\\" }
-- Folder names that are not the game's name; false = not a game
local FOLDER_NAMES = {
  ["Counter-Strike Global Offensive"] = "Counter-Strike 2",
  ["FallGuys"] = "Fall Guys",
  ["BloonsTD6"] = "Bloons TD 6",
  ["REPO"] = "R.E.P.O.",
  ["Launcher"] = false, ["wallpaper_engine"] = false, ["Soundpad"] = false, ["SteamVR"] = false,
}

local function utf8(w)
  local n = ffi.C.WideCharToMultiByte(65001, 0, w, -1, nil, 0, nil, nil)
  if n <= 1 then return "" end
  local buf = ffi.new("char[?]", n)
  ffi.C.WideCharToMultiByte(65001, 0, w, -1, buf, n, nil, nil)
  return ffi.string(buf)
end

local function category_for(path, title)
  local exe = (path:match("([^\\]+)$") or ""):lower()
  if GAMES_BY_EXE[exe] then return GAMES_BY_EXE[exe] end
  if exe == "javaw.exe" and title:find("Minecraft", 1, true) then return "Minecraft" end
  for _, pattern in ipairs(LIBRARIES) do
    local folder = path:match(pattern)
    if folder then
      local name = FOLDER_NAMES[folder]
      if name == nil then name = folder end
      return name or JUST_CHATTING
    end
  end
  return JUST_CHATTING
end

-- Category of the window in front, nil if it cannot be determined
local function current_category()
  local hwnd = user32.GetForegroundWindow()
  if hwnd == nil then return end
  local pid = ffi.new("uint32_t[1]")
  user32.GetWindowThreadProcessId(hwnd, pid)
  local process = ffi.C.OpenProcess(0x1000, 0, pid[0]) -- PROCESS_QUERY_LIMITED_INFORMATION
  if process == nil then return end
  local buf, size = ffi.new("wchar_t[1024]"), ffi.new("uint32_t[1]", 1024)
  local ok = ffi.C.QueryFullProcessImageNameW(process, 0, buf, size)
  ffi.C.CloseHandle(process)
  if ok == 0 then return end
  local title = ffi.new("wchar_t[256]")
  user32.GetWindowTextW(hwnd, title, 256)
  if utf8(title) == "dahclip" then return last_category end -- clip button in dahclip: the game is behind it
  last_category = category_for(utf8(buf), utf8(title))
  return last_category
end

---------------------------------------------------------------- Saving clips

-- Names of the recorded audio tracks as ffmpeg options, "" with a single track
local function track_names()
  local cfg = obs.obs_frontend_get_profile_config()
  if cfg == nil or obs.config_get_string(cfg, "Output", "Mode") ~= "Advanced" then return "" end
  local options, mask, index = {}, tonumber(obs.config_get_int(cfg, "AdvOut", "RecTracks")), 0
  for track = 1, 6 do
    if math.floor(mask / 2 ^ (track - 1)) % 2 == 1 then
      local name = obs.config_get_string(cfg, "AdvOut", "Track" .. track .. "Name")
      if name and name ~= "" then
        options[#options + 1] = string.format('-metadata:s:a:%d handler_name="%s" ', index, (name:gsub('["%%%c]', "")))
      end
      index = index + 1
    end
  end
  return index > 1 and table.concat(options) or ""
end

-- The original is only deleted if every cut succeeded.
local function cut_command(path, clips)
  path = path:gsub("/", "\\")
  local base, ext = path:match("^(.*)(%.[^.\\]+)$")
  local cmds, seen, names = {}, {}, track_names()
  for _, c in ipairs(clips) do
    local s = c.sec
    if not seen[s] then
      seen[s] = true
      cmds[#cmds + 1] = string.format(
        '"%s" -y -nostdin -v error -sseof -%d -i "%s" -map 0:v -map 0:a? -c copy %s"%s [%s]%s"',
        ffmpeg, s, path,
        -- Stored in the file itself, so it survives renaming. Quotes and % would break the command line.
        (c.category and ('-metadata genre="' .. c.category:gsub('["%%%c]', "") .. '" ') or "") .. names,
        base, label(s), ext)
    end
  end
  cmds[#cmds + 1] = string.format('del "%s"', path)
  return '/s /c "' .. table.concat(cmds, " && ") .. '"'
end

local function play_sound()
  if not sound_on then return end
  if not libobs.os_file_exists(sound) then -- PlaySoundW does not report this with SND_ASYNC
    obs.script_log(obs.LOG_WARNING, "Clip sound not found: " .. sound)
    return
  end
  sound_buf = wide(sound)
  winmm.PlaySoundW(sound_buf, nil, 0x20003) -- SND_FILENAME | SND_NODEFAULT | SND_ASYNC
end

local function clip(slot)
  local sec = lengths[slot]
  if sec == 0 then return end
  if not obs.obs_frontend_replay_buffer_active() then
    obs.script_log(obs.LOG_WARNING, "Replay buffer is not running, no clip saved.")
    return
  end
  pending[#pending + 1] = { sec = sec, category = current_category() }
  obs.obs_frontend_replay_buffer_save()
end

local function on_event(event)
  if event == obs.OBS_FRONTEND_EVENT_REPLAY_BUFFER_SAVED and #pending > 0 then
    local clips = pending
    pending = {}
    local path = obs.obs_frontend_get_last_replay()
    if path and path ~= "" then
      play_sound() -- only here: the sound means the replay is on disk
      shell32.ShellExecuteW(nil, wide("open"), wide("cmd.exe"), wide(cut_command(path, clips)), nil, 0)
    end
  elseif event == obs.OBS_FRONTEND_EVENT_REPLAY_BUFFER_STOPPED then
    pending = {}
  elseif event == obs.OBS_FRONTEND_EVENT_FINISHED_LOADING
      or event == obs.OBS_FRONTEND_EVENT_SCENE_COLLECTION_CHANGED then
    stretch_pending = true
  end
end

---------------------------------------------------------------- Resolution

local function canvas_size()
  local ovi = obs.obs_video_info()
  if not obs.obs_get_video_info(ovi) then return end
  return ovi.base_width, ovi.base_height
end

-- Stretch display captures positioned at the top left to the full canvas.
-- The stretch bounds stay on the item, so OBS then stretches any monitor resolution by itself.
local function stretch_monitor_captures(w, h)
  local scenes = obs.obs_frontend_get_scenes()
  local pos, bounds = obs.vec2(), obs.vec2()
  bounds.x, bounds.y = w, h
  for _, scene_source in ipairs(scenes or {}) do
    local items = obs.obs_scene_enum_items(obs.obs_scene_from_source(scene_source))
    for _, item in ipairs(items or {}) do
      local id = obs.obs_source_get_unversioned_id(obs.obs_sceneitem_get_source(item))
      obs.obs_sceneitem_get_pos(item, pos)
      if id == "monitor_capture" and math.abs(pos.x) < 1 and math.abs(pos.y) < 1 then
        obs.obs_sceneitem_set_bounds_type(item, obs.OBS_BOUNDS_STRETCH)
        obs.obs_sceneitem_set_bounds(item, bounds)
      end
    end
    obs.sceneitem_list_release(items)
  end
  obs.source_list_release(scenes)
end

---------------------------------------------------------------- dahclip

-- dahclip talks to OBS through obs-websocket, which can access the profile config but not script settings.
-- So the settings are published as [dahclip] state, and changes arrive as JSON in [dahclip] set.
local function sync_dahclip(cfg)
  local wanted = obs.config_get_string(cfg, "dahclip", "set")
  if wanted and wanted ~= "" then
    obs.config_set_string(cfg, "dahclip", "set", "")
    local new = obs.obs_data_create_from_json(wanted)
    if new ~= nil then
      obs.obs_data_erase(new, "ffmpeg") -- a program path is not accepted from outside
      obs.obs_data_apply(own, new)
      obs.obs_data_release(new)
      load_hotkeys(own)
      script_update(own)
    end
  end
  script_save(own)
  local state = obs.obs_data_get_json_with_defaults(own)
  if state ~= obs.config_get_string(cfg, "dahclip", "state") then
    obs.config_set_string(cfg, "dahclip", "state", state)
  end
end

---------------------------------------------------------------- Sync (once per second)

local function tick()
  local cfg = obs.obs_frontend_get_profile_config()
  if cfg == nil then return end
  current_category() -- remembers the game before dahclip comes to the front
  sync_dahclip(cfg)

  local w, h = rec_w, rec_h
  local cw, ch = canvas_size()
  if not cw then return end
  local size = w .. "x" .. h
  local stable = size == last_size -- react only once the value is unchanged for 2 ticks (typing in the field)
  last_size = size

  local same = w == cw and h == ch
  if same then tried_size = nil end
  if stretch_pending and (same or not fix_res) then
    stretch_pending = false
    if stretch then stretch_monitor_captures(cw, ch) end
  end
  local want_res = fix_res and stable and not same and tried_size ~= size

  local section = obs.config_get_string(cfg, "Output", "Mode") == "Advanced" and "AdvOut" or "SimpleOutput"
  local longest = math.max(unpack(lengths))
  -- ponytail: RecRBSize (MB limit) is left alone; OBS only uses it with CQP/CRF, not with CBR/VBR.
  local want_time = obs.config_get_int(cfg, section, "RecRBTime") < longest

  if not want_res and not want_time then
    if restart_buffer and (same or not fix_res or tried_size == size) then
      restart_buffer = false
      obs.obs_frontend_replay_buffer_start()
    end
    return
  end

  -- OBS can only reset video while no output is active. Never interrupt a recording/stream, wait instead.
  if #pending > 0 or obs.obs_frontend_recording_active() or obs.obs_frontend_streaming_active()
      or obs.obs_frontend_virtualcam_active() then
    return
  end
  if obs.obs_frontend_replay_buffer_active() then
    restart_buffer = true
    obs.obs_frontend_replay_buffer_stop()
    return
  end

  if want_time then obs.config_set_int(cfg, section, "RecRBTime", longest) end
  if want_res then
    tried_size = size -- one attempt per resolution, otherwise a failure would loop forever
    stretch_pending = true
    for key, value in pairs({ BaseCX = w, BaseCY = h, OutputCX = w, OutputCY = h }) do
      obs.config_set_uint(cfg, "Video", key, value)
    end
    obs.script_log(obs.LOG_INFO, "Resolution: " .. cw .. "x" .. ch .. " -> " .. size)
    -- Must run on the UI thread: calling it from the timer (graphics thread) would deadlock.
    libobs.obs_queue_task(0, ffi.cast("void (*)(void *)", frontend.obs_frontend_reset_video), nil, false)
  end
  obs.config_save_safe(cfg, "tmp", nil)
end

---------------------------------------------------------------- OBS interface

function script_description()
  return "<b>Clip lengths + stretched recording</b><br>Hotkeys: Settings &gt; Hotkeys &gt; \"Clip 1\" to \"Clip 5\"."
      .. "<br>The replay buffer must be running. Its length is raised automatically to fit the longest clip."
end

function script_defaults(settings)
  for i = 1, SLOTS do obs.obs_data_set_default_int(settings, "len" .. i, DEFAULTS[i]) end
  obs.obs_data_set_default_bool(settings, "fix_res", true)
  obs.obs_data_set_default_int(settings, "rec_w", 1920)
  obs.obs_data_set_default_int(settings, "rec_h", 1080)
  obs.obs_data_set_default_bool(settings, "stretch", true)
  obs.obs_data_set_default_string(settings, "ffmpeg", "ffmpeg")
  obs.obs_data_set_default_bool(settings, "sound_on", true)
  obs.obs_data_set_default_string(settings, "sound", script_path() .. "clip.wav")
end

function script_properties()
  local p = obs.obs_properties_create()
  for i = 1, SLOTS do
    obs.obs_properties_add_int(p, "len" .. i, "Clip " .. i .. " (seconds, 0 = off)", 0, 1800, 5)
  end
  obs.obs_properties_add_bool(p, "sound_on", "Play a sound when a clip is saved")
  obs.obs_properties_add_path(p, "sound", "Sound file (WAV)", obs.OBS_PATH_FILE, "WAV (*.wav)", nil)
  obs.obs_properties_add_bool(p, "fix_res", "Keep recording resolution fixed")
  obs.obs_properties_add_int(p, "rec_w", "Recording width", 320, 7680, 2)
  obs.obs_properties_add_int(p, "rec_h", "Recording height", 240, 4320, 2)
  obs.obs_properties_add_bool(p, "stretch", "Stretch display capture to full frame")
  obs.obs_properties_add_path(p, "ffmpeg", "ffmpeg", obs.OBS_PATH_FILE, "ffmpeg.exe", nil)
  return p
end

function script_update(settings)
  for i = 1, SLOTS do
    lengths[i] = obs.obs_data_get_int(settings, "len" .. i)
    if hotkeys[i] then
      obs.obs_hotkey_set_description(hotkeys[i],
        "Clip " .. i .. (lengths[i] > 0 and " (" .. label(lengths[i]) .. ")" or " (off)"))
    end
  end
  fix_res = obs.obs_data_get_bool(settings, "fix_res")
  rec_w = obs.obs_data_get_int(settings, "rec_w")
  rec_h = obs.obs_data_get_int(settings, "rec_h")
  stretch = obs.obs_data_get_bool(settings, "stretch")
  stretch_pending = true
  sound_on = obs.obs_data_get_bool(settings, "sound_on")
  sound = obs.obs_data_get_string(settings, "sound")
  ffmpeg = obs.obs_data_get_string(settings, "ffmpeg")
  if ffmpeg == "" then ffmpeg = "ffmpeg" end
end

function load_hotkeys(settings)
  for i = 1, SLOTS do
    local saved = obs.obs_data_get_array(settings, "hotkey" .. i)
    obs.obs_hotkey_load(hotkeys[i], saved)
    obs.obs_data_array_release(saved)
  end
end

function script_load(settings)
  for i = 1, SLOTS do
    hotkeys[i] = obs.obs_hotkey_register_frontend("clip_lengths_" .. i, "Clip " .. i, function(pressed)
      if pressed then clip(i) end
    end)
  end
  own = settings
  load_hotkeys(settings)
  script_update(settings)
  obs.obs_frontend_add_event_callback(on_event)
  obs.timer_add(tick, 1000)
end

function script_save(settings)
  for i = 1, SLOTS do
    local saved = obs.obs_hotkey_save(hotkeys[i])
    obs.obs_data_set_array(settings, "hotkey" .. i, saved)
    obs.obs_data_array_release(saved)
  end
end
