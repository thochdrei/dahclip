-- Clip-Längen + Stretched-Aufnahme für OBS (Windows, OBS 32)
-- Clips: Hotkey speichert den Replay-Puffer, ffmpeg schneidet die letzten N Sekunden heraus (ohne Neu-Encodieren).
-- Auflösung: Aufnahme bleibt fest (Standard 1920x1080), die Monitoraufnahme wird darauf gestreckt,
-- egal welche Auflösung der Monitor gerade hat (z. B. 1440x1080 stretched).

local obs = obslua
local ffi = require("ffi")

ffi.cdef [[
int MultiByteToWideChar(uint32_t cp, uint32_t flags, const char *src, int len, wchar_t *dst, int dstlen);
void *ShellExecuteW(void *hwnd, const wchar_t *verb, const wchar_t *file, const wchar_t *params, const wchar_t *dir, int show);
int PlaySoundW(const wchar_t *file, void *module, uint32_t flags);
bool os_file_exists(const char *path);
void obs_queue_task(int type, void (*task)(void *), void *param, bool wait);
void obs_frontend_reset_video(void);
]]
local shell32 = ffi.load("shell32")
local winmm = ffi.load("winmm")
local libobs, frontend = ffi.load("obs"), ffi.load("obs-frontend-api")

local SLOTS = 5
local DEFAULTS = { 30, 60, 300, 0, 0 }

local lengths = {}      -- Sekunden pro Slot, 0 = aus
local hotkeys = {}
local pending = {}      -- Längen, die auf den nächsten gespeicherten Replay warten
local fix_res, stretch, ffmpeg = true, true, "ffmpeg"
local rec_w, rec_h = 1920, 1080
local sound_on, sound = true, ""
local sound_buf         -- Referenz halten, PlaySoundW läuft asynchron
local restart_buffer = false
local stretch_pending = false
local last_size, tried_size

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

-- Original wird nur gelöscht, wenn alle Schnitte geklappt haben.
local function cut_command(path, secs)
  path = path:gsub("/", "\\")
  local base, ext = path:match("^(.*)(%.[^.\\]+)$")
  local cmds, seen = {}, {}
  for _, s in ipairs(secs) do
    if not seen[s] then
      seen[s] = true
      cmds[#cmds + 1] = string.format(
        '"%s" -y -nostdin -v error -sseof -%d -i "%s" -map 0:v -map 0:a? -c copy "%s [%s]%s"',
        ffmpeg, s, path, base, label(s), ext)
    end
  end
  cmds[#cmds + 1] = string.format('del "%s"', path)
  return '/s /c "' .. table.concat(cmds, " && ") .. '"'
end

local function play_sound()
  if not sound_on then return end
  if not libobs.os_file_exists(sound) then -- PlaySoundW meldet das bei SND_ASYNC nicht
    obs.script_log(obs.LOG_WARNING, "Clip-Sound nicht gefunden: " .. sound)
    return
  end
  sound_buf = wide(sound)
  winmm.PlaySoundW(sound_buf, nil, 0x20003) -- SND_FILENAME | SND_NODEFAULT | SND_ASYNC
end

local function clip(slot)
  local sec = lengths[slot]
  if sec == 0 then return end
  if not obs.obs_frontend_replay_buffer_active() then
    obs.script_log(obs.LOG_WARNING, "Replay-Puffer läuft nicht, kein Clip gespeichert.")
    return
  end
  pending[#pending + 1] = sec
  obs.obs_frontend_replay_buffer_save()
end

local function on_event(event)
  if event == obs.OBS_FRONTEND_EVENT_REPLAY_BUFFER_SAVED and #pending > 0 then
    local secs = pending
    pending = {}
    local path = obs.obs_frontend_get_last_replay()
    if path and path ~= "" then
      play_sound() -- erst hier: Ton heißt, der Replay liegt auf der Platte
      shell32.ShellExecuteW(nil, wide("open"), wide("cmd.exe"), wide(cut_command(path, secs)), nil, 0)
    end
  elseif event == obs.OBS_FRONTEND_EVENT_REPLAY_BUFFER_STOPPED then
    pending = {}
  elseif event == obs.OBS_FRONTEND_EVENT_FINISHED_LOADING
      or event == obs.OBS_FRONTEND_EVENT_SCENE_COLLECTION_CHANGED then
    stretch_pending = true
  end
end

---------------------------------------------------------------- Auflösung

local function canvas_size()
  local ovi = obs.obs_video_info()
  if not obs.obs_get_video_info(ovi) then return end
  return ovi.base_width, ovi.base_height
end

-- Monitoraufnahmen, die oben links anliegen, auf den ganzen Canvas strecken.
-- Die Stretch-Bounds bleiben am Element, OBS streckt danach jede Monitorauflösung selbst.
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

---------------------------------------------------------------- Abgleich (1x pro Sekunde)

local function tick()
  local cfg = obs.obs_frontend_get_profile_config()
  if cfg == nil then return end

  local w, h = rec_w, rec_h
  local cw, ch = canvas_size()
  if not cw then return end
  local size = w .. "x" .. h
  local stable = size == last_size -- erst reagieren, wenn der Wert 2 Ticks gleich bleibt (Tippen im Feld)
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
  -- ponytail: RecRBSize (MB-Limit) bleibt unberührt; OBS nutzt es nur bei CQP/CRF, nicht bei CBR/VBR.
  local want_time = obs.config_get_int(cfg, section, "RecRBTime") < longest

  if not want_res and not want_time then
    if restart_buffer and (same or not fix_res or tried_size == size) then
      restart_buffer = false
      obs.obs_frontend_replay_buffer_start()
    end
    return
  end

  -- OBS kann das Video nur umstellen, wenn kein Output läuft. Aufnahme/Stream nie abbrechen, sondern warten.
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
    tried_size = size -- pro Auflösung nur ein Versuch, sonst Endlosschleife bei Fehler
    stretch_pending = true
    for key, value in pairs({ BaseCX = w, BaseCY = h, OutputCX = w, OutputCY = h }) do
      obs.config_set_uint(cfg, "Video", key, value)
    end
    obs.script_log(obs.LOG_INFO, "Auflösung: " .. cw .. "x" .. ch .. " -> " .. size)
    -- Muss im UI-Thread laufen: direkt aus dem Timer (Grafik-Thread) wäre es ein Deadlock.
    libobs.obs_queue_task(0, ffi.cast("void (*)(void *)", frontend.obs_frontend_reset_video), nil, false)
  end
  obs.config_save_safe(cfg, "tmp", nil)
end

---------------------------------------------------------------- OBS-Schnittstelle

function script_description()
  return "<b>Clip-Längen + Stretched-Aufnahme</b><br>Hotkeys: Einstellungen &gt; Hotkeys &gt; \"Clip 1\" bis \"Clip 5\"."
      .. "<br>Der Replay-Puffer muss laufen. Seine Länge wird automatisch auf den längsten Clip erhöht."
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
    obs.obs_properties_add_int(p, "len" .. i, "Clip " .. i .. " (Sekunden, 0 = aus)", 0, 1800, 5)
  end
  obs.obs_properties_add_bool(p, "sound_on", "Sound, wenn Clip gespeichert ist")
  obs.obs_properties_add_path(p, "sound", "Sound-Datei (WAV)", obs.OBS_PATH_FILE, "WAV (*.wav)", nil)
  obs.obs_properties_add_bool(p, "fix_res", "Aufnahme-Auflösung festhalten")
  obs.obs_properties_add_int(p, "rec_w", "Aufnahme Breite", 320, 7680, 2)
  obs.obs_properties_add_int(p, "rec_h", "Aufnahme Höhe", 240, 4320, 2)
  obs.obs_properties_add_bool(p, "stretch", "Monitoraufnahme auf volles Bild strecken")
  obs.obs_properties_add_path(p, "ffmpeg", "ffmpeg", obs.OBS_PATH_FILE, "ffmpeg.exe", nil)
  return p
end

function script_update(settings)
  for i = 1, SLOTS do
    lengths[i] = obs.obs_data_get_int(settings, "len" .. i)
    if hotkeys[i] then
      obs.obs_hotkey_set_description(hotkeys[i],
        "Clip " .. i .. (lengths[i] > 0 and " (" .. label(lengths[i]) .. ")" or " (aus)"))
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

function script_load(settings)
  for i = 1, SLOTS do
    hotkeys[i] = obs.obs_hotkey_register_frontend("clip_lengths_" .. i, "Clip " .. i, function(pressed)
      if pressed then clip(i) end
    end)
    local saved = obs.obs_data_get_array(settings, "hotkey" .. i)
    obs.obs_hotkey_load(hotkeys[i], saved)
    obs.obs_data_array_release(saved)
  end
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
