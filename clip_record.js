/* Record page: the window of OBS Studio, rebuilt as a remote control for OBS through its built-in WebSocket server (obs-websocket 5).
   OBS does the recording, this page only sends requests. Uses $, toast, fill, clock, load from clip_dashboard.html.
   Icons and font are read from the installed OBS (/obs/...), so they always match it. */

/* ---------- Connection ---------- */
const server = async (action, data = {}) => {
  const r = await fetch("/api/" + action, { method: "POST", headers: { "X-Clips": "1" }, body: JSON.stringify(data) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error);
  return j;
};
const wait = ms => new Promise(ok => setTimeout(ok, ms));
const sha = async text => btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))));
const EVENTS = 2047 | 1 << 16;   // all normal events + volume meters
let socket = null, nextId = 0, info = {}, open = false;   // open: this page is shown
const waiting = new Map();

function connect() {
  return new Promise((ok, no) => {
    const s = new WebSocket("ws://127.0.0.1:" + info.port);
    s.onmessage = async e => {
      const { op, d } = JSON.parse(e.data);
      if (op === 0) {
        const auth = d.authentication && await sha(await sha(info.password + d.authentication.salt) + d.authentication.challenge);
        s.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, eventSubscriptions: EVENTS, ...auth && { authentication: auth } } }));
      }
      if (op === 2) { socket = s; ok(); }
      if (op === 5) onEvent(d.eventType, d.eventData);
      if (op === 7) { waiting.get(d.requestId)?.(d); waiting.delete(d.requestId); }
    };
    s.onerror = () => no(new Error("OBS does not answer"));
    s.onclose = () => {
      no(new Error("OBS refused the connection"));
      if (socket !== s) return;
      socket = null;
      for (const answer of waiting.values()) answer({ requestStatus: { result: false, comment: "OBS was closed" } });
      waiting.clear(); showOffline();
    };
  });
}
async function call(requestType, requestData = {}) {
  for (let tries = 0; ; tries++) {
    if (!socket) throw new Error("OBS is not connected");
    const requestId = String(++nextId);
    const answer = new Promise(ok => waiting.set(requestId, ok));
    socket.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
    const { requestStatus: status, responseData } = await answer;
    if (status.result) return responseData ?? {};
    if (status.code !== 207 || tries > 40) throw Object.assign(new Error(status.comment || `${requestType} failed (${status.code})`), { code: status.code });
    await wait(250);   // OBS is still loading or switching scene collections
  }
}
const param = async (parameterCategory, parameterName) => {
  const r = await call("GetProfileParameter", { parameterCategory, parameterName });
  return r.parameterValue ?? r.defaultParameterValue ?? "";
};
const setParam = (parameterCategory, parameterName, value) => call("SetProfileParameter", { parameterCategory, parameterName, parameterValue: String(value) });

/* ---------- Small helpers ---------- */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) if (v !== undefined) k in el ? el[k] = v : el.setAttribute(k, v);
  el.append(...kids.filter(k => k != null && k !== false));
  return el;
}
const attempt = fn => async (...args) => { try { return await fn(...args); } catch (e) { toast(e.message, true); if (socket) refresh().catch(() => {}); } };
const obsIcon = name => h("img", { src: `/obs/Dark/${name}.svg`, className: "glyph", alt: "", draggable: false });
const ownIcon = name => { const el = h("span", { className: "glyph glyph--own" }); el.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true"><use href="#i-${name}"/></svg>`; return el; };
const push = (text, onclick, props = {}) => h("button", { className: "push", onclick: attempt(onclick), ...props }, ...[text].flat());
const tool = (name, label, onclick, props = {}) => h("button", { className: "tool", title: label, "aria-label": label, onclick: e => { e.stopPropagation(); return attempt(onclick)(e); }, ...props }, typeof name === "string" ? obsIcon(name) : name);
const running = new Map();
async function latest(key, send) {   // while a request is on its way only the newest value waits
  if (running.has(key)) return void running.set(key, send);
  try {
    for (running.set(key, null); send; send = running.get(key), running.set(key, null)) await send();
  } catch (e) { toast(e.message, true); }
  running.delete(key);
}
const until = async (test, what) => { for (let i = 0; i < 60; i++) { if (await test()) return; await wait(100); } throw new Error(what + " took too long"); };
const base = kind => kind.replace(/_v\d+$/, "");
const free = (name, taken) => { let n = name; for (let i = 2; taken.includes(n); i++) n = `${name} ${i}`; return n; };
const same = o => Object.fromEntries(o.map(x => [x, x]));

/* ---------- Menus and windows ---------- */
// An entry is [text, action or list of entries, { checked, disabled, icon }], null is a separator
function menu(entries, x, y, parent) {
  if (!parent) document.querySelectorAll("body > .menu, dialog > .menu").forEach(m => m.remove());
  const el = h("div", { className: "menu", popover: "auto", role: "menu" });
  for (const entry of entries) {
    if (!entry) { el.append(h("hr", { className: "menu__line" })); continue; }
    const [text, action, { checked, disabled, icon: name } = {}] = entry, sub = Array.isArray(action);
    const item = h("button", { className: "menu__item", role: checked === undefined ? "menuitem" : "menuitemradio", disabled: !!disabled, "aria-checked": checked },
      h("span", { className: "menu__mark" }, name ? obsIcon(name) : checked ? "✓" : ""), h("span", { className: "menu__text" }, text), sub && obsIcon("expand"));
    const openSub = () => { const r = item.getBoundingClientRect(); return menu(action, r.right - 2, r.top - 3, el); };
    item.onpointerenter = () => { el.querySelectorAll(".menu").forEach(m => m.remove()); if (sub) openSub(); };
    item.onclick = e => { e.stopPropagation(); if (sub) return openSub().querySelector("button")?.focus(); document.querySelectorAll(".menu").forEach(m => m.remove()); attempt(action)(); };
    el.append(item);
  }
  el.addEventListener("keydown", e => {
    const items = [...el.children].filter(i => i.matches("button:enabled")), i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); items.at((i + (e.key === "ArrowDown" ? 1 : -1)) % items.length)?.focus(); }
    if (e.key === "ArrowLeft" && parent) { e.stopPropagation(); el.remove(); }
    if (e.key === "ArrowRight") document.activeElement.click();
  });
  el.addEventListener("toggle", e => { if (e.newState === "closed") el.remove(); });
  (parent ?? [...document.querySelectorAll("dialog[open]")].pop() ?? document.body).append(el);
  el.showPopover();
  const r = el.getBoundingClientRect();
  el.style.left = Math.max(0, Math.min(x, innerWidth - r.width - 4)) + "px"; el.style.top = Math.max(0, Math.min(y, innerHeight - r.height - 4)) + "px";
  return el;
}
const menuAt = (el, entries) => { const r = el.getBoundingClientRect(); return menu(entries, r.left, r.bottom); };
const context = entries => e => { e.preventDefault(); menu(entries(), e.clientX, e.clientY); };

function windowed(title, { size = "", onclose } = {}, ...content) {   // one window of OBS
  const el = h("dialog", { className: "window" });
  if (size) el.classList.add("window--" + size);
  const cross = h("button", { className: "window__close", "aria-label": "Close", onclick: () => el.close("x") }, obsIcon("close"));
  el.append(h("header", { className: "window__title" }, h("img", { src: "/icon?v=2", alt: "", className: "window__logo" }), h("span", { className: "window__name" }, title), cross), ...content);
  el.addEventListener("close", () => { el.remove(); onclose?.(el.returnValue); });
  document.body.append(el); el.showModal();
  return el;
}
const foot = (...buttons) => h("footer", { className: "window__foot" }, ...buttons);
const gap = () => h("span", { className: "gap" });
function confirmBox(title, text) {
  return new Promise(ok => {
    const el = windowed(title, { size: "small", onclose: v => ok(v === "yes") }, h("p", { className: "window__text" }, text),
      foot(gap(), push("Yes", () => el.close("yes")), push("No", () => el.close("no"), { autofocus: true })));
  });
}
function nameBox(title, text, value) {
  return new Promise(ok => {
    const input = h("input", { className: "line", value, "aria-label": text });
    const el = windowed(title, { size: "small", onclose: v => ok(v === "ok" ? input.value.trim() : "") }, h("p", { className: "window__text" }, text), h("div", { className: "window__text" }, input),
      foot(gap(), push("OK", () => el.close("ok")), push("Cancel", () => el.close(""))));
    input.onkeydown = e => { if (e.key === "Enter") el.close("ok"); };
    input.select();
  });
}

/* ---------- Forms: [key, label, type, ...] ---------- */
const toHex = n => "#" + [n & 255, n >> 8 & 255, n >> 16 & 255].map(x => x.toString(16).padStart(2, "0")).join("");   // OBS stores ABGR
const fromHex = (s, old) => (((old ?? 0xff000000) >>> 24) * 2 ** 24) + parseInt(s.slice(5, 7) + s.slice(3, 5) + s.slice(1, 3), 16);
const labeled = (label, ...controls) => h("label", { className: "form__row" }, h("span", { className: "form__label" }, label), h("span", { className: "form__control" }, ...controls));
const wide = (...controls) => h("div", { className: "form__row" }, h("span", { className: "form__label" }), h("span", { className: "form__control" }, ...controls));
const check = (text, checked, onchange, props = {}) => h("label", { className: "check" }, h("input", { type: "checkbox", className: "check__box", checked: !!checked, onchange: e => onchange(e.target.checked, e.target), ...props }), text);
const RESTART = "Applying these settings restarts the replay buffer. Moments that are not saved as a clip yet are lost.";
const select = (options, value, onchange, props = {}) => {
  const el = h("select", { className: "combo", ...props }, ...Object.entries(options).map(([v, text]) => new Option(text, v)));
  if (value !== undefined) { if (!(value in options)) el.prepend(new Option(value || "–", value)); el.value = value; }
  el.onchange = attempt(() => onchange?.(el.value));
  return el;
};
function spin(value, min, max, step, unit, onchange, label) {   // number box with a unit and two arrows
  const digits = Math.max(0, -Math.floor(Math.log10(step))), text = v => v.toFixed(Math.max(digits, unit === "dB" ? 1 : 0)) + (unit ? " " + unit : "");
  const input = h("input", { className: "spin__input", value: text(+value || 0), "aria-label": label, inputMode: "decimal" });
  const el = h("span", { className: "spin" }, input, h("span", { className: "spin__arrows" }, ...[["up", 1], ["down", -1]].map(([name, by]) => {
    let timer;
    const stop = () => clearTimeout(timer), go = (pause = 350) => { put(el.value + by * step); timer = setTimeout(go, pause, 60); };
    return h("button", { className: "spin__arrow", type: "button", tabIndex: -1, "aria-label": name === "up" ? "More" : "Less", onpointerdown: e => { e.preventDefault(); go(); }, onpointerup: stop, onpointerleave: stop, onclick: e => e.preventDefault() }, obsIcon(name));
  })));
  el.value = +value || 0;
  el.show = v => { el.value = v; if (document.activeElement !== input || !el.typing) input.value = text(v); };
  const put = v => { v = Math.max(min, Math.min(max, +(+v || 0).toFixed(6))); el.value = v; input.value = text(v); onchange(v); };
  input.onchange = () => put(parseFloat(input.value.replace(",", ".")));
  input.onkeydown = e => { if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); put(el.value + (e.key === "ArrowUp" ? step : -step)); } };
  return el;
}
async function field([key, label, type, a, b, step, unit = ""], value, send, input) {
  if (type === "num") {
    const range = h("input", { type: "range", className: "track", min: a, max: b, step, value: value ?? 0, "aria-label": label });
    const box = spin(value ?? 0, a, b, step, unit, v => { range.value = v; fill(range); send(key, v); }, label);
    range.oninput = () => { box.show(+range.value); fill(range); send(key, +range.value); };
    fill(range);
    return labeled(label, range, box);
  }
  if (type === "number") return labeled(label, spin(value ?? 0, a ?? -1e6, b ?? 1e6, step ?? 1, unit, v => send(key, v), label));
  if (type === "bool") return wide(check(label, value, v => send(key, v)));
  if (type === "color") return labeled(label, h("input", { type: "color", className: "swatch", value: toHex(value ?? 0), oninput: e => send(key, fromHex(e.target.value, value)) }));
  if (type === "text") return labeled(label, h("input", { className: "line", value: value ?? "", onchange: e => send(key, e.target.value) }));
  if (type === "pick") return labeled(label, select(a, String(value ?? ""), v => send(key, b ? +v : v)));
  if (type === "list") {   // the choices come from OBS, e.g. monitors, windows, audio devices
    const { propertyItems } = await call("GetInputPropertiesListPropertyItems", { inputName: input, propertyName: key });
    const byText = new Map(propertyItems.map(i => [String(i.itemValue), i]));
    return labeled(label, select(Object.fromEntries([...byText].map(([v, i]) => [v, i.itemName])), String(value ?? ""), v => send(key, byText.get(v)?.itemValue ?? v)));
  }
  if (type === "file" || type === "lut") {
    const path = h("input", { className: "line", readOnly: true, value: value ?? "", title: value ?? "", "aria-label": label });
    const use = p => { path.value = path.title = p; send(key, p); };
    const browse = push("Browse", async () => { const { path: p } = await server("pick", { filter: a }); if (p) use(p); });
    if (type === "file") return labeled(label, path, browse);
    const luts = Object.fromEntries(info.luts.map(p => [p, p.split("/").pop().replace(/\.\w+$/, "").replaceAll("_", " ") + (p.endsWith(".cube") ? " (cube)" : "")]));
    const row = h("div", { className: "form" }, labeled("Path", path, browse), labeled("Built-in LUTs", select({ "": "", ...luts }, luts[value] ? value : "", p => p && use(p))));
    return row;
  }
}
const guess = (key, v) => [key, key.replaceAll("_", " "), typeof v === "boolean" ? "bool" : typeof v === "string" ? "text" : "number", -1e6, 1e6, typeof v === "number" && !Number.isInteger(v) ? .01 : 1];
const form = (fields, values, send, input) => Promise.all(fields.map(f => field(f, values[f[0]], send, input)));
const group = (title, ...rows) => h("section", { className: "group" }, h("h3", { className: "group__title" }, title), h("div", { className: "form" }, ...rows));

/* ---------- What the filters and sources of OBS can be set to ---------- */
const COLOR = [["contrast", "Contrast", "num", -4, 4, .01], ["brightness", "Brightness", "num", -1, 1, .001], ["gamma", "Gamma", "num", -3, 3, .01]];
const OPACITY = ["opacity", "Opacity", "num", 0, 1, .01];
const KEY = keys => [["key_color_type", "Key Color", "pick", keys], ["key_color", "Custom Color", "color"], ["similarity", "Similarity", "num", 1, 1000, 1], ["smoothness", "Smoothness", "num", 1, 1000, 1]];
const THRESHOLD = ["threshold", "Threshold", "num", -60, 0, .1, "dB"], GAIN = ["output_gain", "Output Gain", "num", -32, 32, .1, "dB"];
const ATTACK = ["attack_time", "Attack", "num", 1, 500, 1, "ms"], RELEASE = ["release_time", "Release", "num", 1, 1000, 1, "ms"];
const DETECTOR = ["detector", "Detection", "pick", { RMS: "RMS", peak: "Peak" }];
const IMAGES = "Images|*.png;*.jpg;*.jpeg;*.bmp;*.gif;*.webp;*.tga";
const VIDEO_FILTERS = {
  color_filter: ["Color Correction", [["gamma", "Gamma", "num", -3, 3, .01], ["contrast", "Contrast", "num", -4, 4, .01], ["brightness", "Brightness", "num", -1, 1, .0001], ["saturation", "Saturation", "num", -1, 5, .01], ["hue_shift", "Hue Shift", "num", -180, 180, .01], OPACITY, ["color_multiply", "Color Multiply", "color"], ["color_add", "Color Add", "color"]]],
  clut_filter: ["Apply LUT", [["image_path", "LUT", "lut", "LUT|*.cube;*.png"], ["clut_amount", "Amount", "num", 0, 1, .01], ["passthrough_alpha", "Keep Transparency", "bool"]]],
  chroma_key_filter: ["Chroma Key", [...KEY({ green: "Green", blue: "Blue", magenta: "Magenta", custom: "Custom" }), ["spill", "Key Color Spill", "num", 1, 1000, 1], OPACITY, ...COLOR]],
  color_key_filter: ["Color Key", [...KEY({ green: "Green", blue: "Blue", red: "Red", magenta: "Magenta", custom: "Custom" }), OPACITY, ...COLOR]],
  luma_key_filter: ["Luma Key", [["luma_max", "Luma Max", "num", 0, 1, .001], ["luma_max_smooth", "Max Smoothness", "num", 0, 1, .001], ["luma_min", "Luma Min", "num", 0, 1, .001], ["luma_min_smooth", "Min Smoothness", "num", 0, 1, .001]]],
  sharpness_filter: ["Sharpen", [["sharpness", "Sharpness", "num", 0, 1, .01]]],
  crop_filter: ["Crop/Pad", [["relative", "Relative", "bool"], ["left", "Left", "num", -4096, 4096, 1], ["top", "Top", "num", -4096, 4096, 1], ["right", "Right", "num", -4096, 4096, 1], ["bottom", "Bottom", "num", -4096, 4096, 1], ["cx", "Width (not Relative)", "num", 0, 8192, 1], ["cy", "Height (not Relative)", "num", 0, 8192, 1]]],
  scale_filter: ["Scaling/Aspect Ratio", [["resolution", "Resolution or Ratio", "text"], ["sampling", "Method", "pick", { point: "Point", bilinear: "Bilinear", bicubic: "Bicubic", lanczos: "Lanczos", area: "Area" }], ["undistort", "Undistort Center", "bool"]]],
  mask_filter: ["Image Mask/Blend", [["type", "Type", "pick", { "mask_color_filter.effect": "Alpha mask (color)", "mask_alpha_filter.effect": "Alpha mask (alpha)", "blend_mul_filter.effect": "Multiply", "blend_add_filter.effect": "Add", "blend_sub_filter.effect": "Subtract" }], ["image_path", "Image", "file", IMAGES], ["color", "Color", "color"], OPACITY, ["stretch", "Stretch Image", "bool"]]],
  scroll_filter: ["Scroll", [["speed_x", "Horizontal Speed", "num", -500, 500, 1], ["speed_y", "Vertical Speed", "num", -500, 500, 1], ["loop", "Loop", "bool"]]],
  gpu_delay: ["Render Delay", [["delay_ms", "Delay", "num", 0, 500, 1, "ms"]]],
  hdr_tonemap_filter: ["HDR Tone Mapping (Override)", null],
};
const AUDIO_FILTERS = {
  noise_suppress_filter: ["Noise Suppression", [["method", "Method", "pick", { rnnoise: "RNNoise (better)", speex: "Speex (less CPU)" }], ["suppress_level", "Level (Speex)", "num", -60, 0, 1, "dB"]]],
  noise_gate_filter: ["Noise Gate", [["close_threshold", "Close below", "num", -96, 0, 1, "dB"], ["open_threshold", "Open above", "num", -96, 0, 1, "dB"], ["attack_time", "Attack", "num", 0, 1000, 1, "ms"], ["hold_time", "Hold", "num", 0, 1000, 1, "ms"], ["release_time", "Release", "num", 0, 1000, 1, "ms"]]],
  gain_filter: ["Gain", [["db", "Gain", "num", -30, 30, .1, "dB"]]],
  compressor_filter: ["Compressor", [["ratio", "Ratio", "num", 1, 32, .5], THRESHOLD, ATTACK, RELEASE, GAIN]],
  limiter_filter: ["Limiter", [THRESHOLD, RELEASE]],
  basic_eq_filter: ["3-Band Equalizer", [["high", "High", "num", -20, 20, .1, "dB"], ["mid", "Mid", "num", -20, 20, .1, "dB"], ["low", "Low", "num", -20, 20, .1, "dB"]]],
  expander_filter: ["Expander", [["presets", "Preset", "pick", { expander: "Expander", gate: "Gate" }], ["ratio", "Ratio", "num", 1, 20, .1], THRESHOLD, ATTACK, RELEASE, GAIN, DETECTOR]],
  upward_compressor_filter: ["Upward Compressor", [["ratio", "Ratio", "num", 0, 1, .01], THRESHOLD, ["knee_width", "Knee Width", "num", 0, 20, 1, "dB"], ATTACK, RELEASE, GAIN, DETECTOR]],
  invert_polarity_filter: ["Invert Polarity", []],
  vst_filter: ["VST 2.x Plug-in", null],   // only OBS can show the plugin window
};
const FILTERS = { ...VIDEO_FILTERS, ...AUDIO_FILTERS, async_delay_filter: ["Video Delay (Async)", [["delay_ms", "Delay", "num", 0, 20000, 1, "ms"]]] };
const SOURCES = {
  game_capture: ["Game Capture", [["capture_mode", "Mode", "pick", { any_fullscreen: "Any fullscreen game", window: "One window", hotkey: "Hotkey" }], ["window", "Window", "list"], ["capture_audio", "Capture Audio", "bool"], ["capture_cursor", "Show Cursor", "bool"], ["anti_cheat_hook", "Anti-cheat Compatible", "bool"], ["limit_framerate", "Limit Frame Rate", "bool"], ["capture_overlays", "Capture Overlays", "bool"]]],
  monitor_capture: ["Display Capture", [["monitor_id", "Display", "list"], ["method", "Method", "list"], ["capture_cursor", "Show Cursor", "bool"], ["force_sdr", "Force SDR", "bool"]]],
  window_capture: ["Window Capture", [["window", "Window", "list"], ["method", "Method", "list"], ["cursor", "Show Cursor", "bool"], ["client_area", "Only Window Content", "bool"], ["capture_audio", "Capture Audio", "bool"]]],
  wasapi_output_capture: ["Audio Output Capture", [["device_id", "Device", "list"]]],
  wasapi_input_capture: ["Audio Input Capture", [["device_id", "Device", "list"]]],
  wasapi_process_output_capture: ["Application Audio Capture", [["window", "App", "list"]]],
  dshow_input: ["Video Capture Device", [["video_device_id", "Device", "list"]]],
  image_source: ["Image", [["file", "File", "file", IMAGES]]],
  ffmpeg_source: ["Media Source", [["local_file", "File", "file", "Media|*.mp4;*.mov;*.mkv;*.webm;*.gif;*.mp3;*.wav;*.ogg;*.flac"], ["looping", "Loop", "bool"], ["restart_on_activate", "Restart when Shown", "bool"], ["speed_percent", "Speed", "num", 1, 200, 1, "%"]]],
  browser_source: ["Browser", [["url", "URL", "text"], ["width", "Width", "num", 1, 3840, 1], ["height", "Height", "num", 1, 2160, 1], ["reroute_audio", "Audio Through the Mixer", "bool"], ["css", "CSS", "text"]]],
  text_gdiplus: ["Text (GDI+)", [["text", "Text", "text"], ["color", "Color", "color"], ["opacity", "Opacity", "num", 0, 100, 1], ["outline", "Outline", "bool"], ["outline_color", "Outline Color", "color"], ["outline_size", "Outline Size", "num", 1, 50, 1]]],
  color_source: ["Color Source", [["color", "Color", "color"], ["width", "Width", "num", 1, 4096, 1], ["height", "Height", "num", 1, 4096, 1]]],
  slideshow: ["Image Slide Show", null],
};
const AUDIO_ONLY = /^wasapi_/;

/* ---------- State of OBS, read again after every change ---------- */
let S = null, target = null, loading = null, again = false, timer;
// target: the selected source of the current scene, { name, item } with item = id of the scene item
const itemOf = () => target && S.items.find(i => i.sceneItemId === target.item);

function refresh() {   // while it runs, everybody waits for the same run, which then starts over once
  again = true;
  return loading ??= readAll().finally(() => { loading = null; });
}
async function readAll() {
  while (again) {
    again = false;
    const [scenes, inputs, video, profiles, collections, transitions, studio] = await Promise.all(
      ["GetSceneList", "GetInputList", "GetVideoSettings", "GetProfileList", "GetSceneCollectionList", "GetSceneTransitionList", "GetStudioModeEnabled"].map(r => call(r)));
    const scene = studio.studioModeEnabled && scenes.currentPreviewSceneName || scenes.currentProgramSceneName;   // in studio mode the preview is edited
    const [{ sceneItems }, transition] = await Promise.all([call("GetSceneItemList", { sceneName: scene }), call("GetCurrentSceneTransition").catch(() => ({}))]);
    let lua = null;
    try { lua = JSON.parse(await param("dahclip", "state")); } catch { /* script not loaded */ }
    S = { scene, program: scenes.currentProgramSceneName, studio: studio.studioModeEnabled, scenes: scenes.scenes.map(s => s.sceneName).reverse(), items: sceneItems.reverse(), video, profiles, collections, transitions, transition, lua,
      kinds: new Map(inputs.inputs.map(i => [i.inputName, i.inputKind])) };
    if (!itemOf()) target = null;
    renderScenes(); renderSources(); renderContext(); renderTransitions(); renderBox(); await status();
  }
}
const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(() => socket && refresh().catch(e => socket && toast(e.message, true)), 150); };

function onEvent(type, data) {
  if (type === "InputVolumeMeters") return meters(data.inputs);
  if (type === "ReplayBufferSaved") { if (open) toast("Clip saved."); setTimeout(load, 1500); return; }
  if (/^(Record|ReplayBuffer|Virtualcam|Stream)StateChanged$/.test(type)) return void status().catch(() => {});
  if (/^Input(Volume|Mute|Audio)/.test(type)) { clearTimeout(mixTimer); mixTimer = setTimeout(loadMixer, 250); return; }
  if (/SettingsChanged|^SceneItemSelected|^SceneTransition(Started|Ended|Video)|^Input(Active|Show)|^Media|^SourceFilter/.test(type)) return;
  refreshSoon();
}

/* ---------- Offline ---------- */
async function showOffline() {
  $("studio").hidden = true; $("offline").hidden = false;
  document.querySelectorAll(".window").forEach(w => w.close("x"));
  while (open && !socket) {
    try { info = await server("obs_status"); } catch (e) { $("offlineText").textContent = e.message; }
    $("offlineText").textContent = !info.installed ? "OBS is not installed. Get it from obsproject.com."
      : !info.running ? "OBS does the recording and runs in the tray. Starting it here also turns on its WebSocket server, protected by a password, so that dahclip can control it."
      : info.enabled ? "Connecting to OBS …" : "OBS is open, but dahclip cannot control it yet. Close OBS once, then start it here.";
    $("obsStart").hidden = !info.installed || info.running;
    if (info.running && info.enabled) {
      try {
        await connect(); await healProfile(); await refresh();
        $("offline").hidden = true; $("studio").hidden = false;
        renderBox(); showLive(); clockLoop();
        return;
      } catch (e) { $("offlineText").textContent = `${e.message}. If you just changed something in OBS, restart OBS once.`; }
    }
    await wait(1500);
  }
}
let polling = false;
async function enter() { if (polling || socket) return; polling = true; try { await showOffline(); } finally { polling = false; } }
$("obsStart").onclick = attempt(async () => {
  $("obsStart").hidden = true; $("offlineText").textContent = "Starting OBS …";
  await server("obs_start"); localStorage.obsAuto ??= "on";
});

/* ---------- Preview ---------- */
let liveOn = localStorage.preview !== "off";
async function feed(img, source) {   // shows a source in a picture until the picture goes away
  if (img.fed) return;
  img.fed = true;
  while (socket && open && !document.hidden && img.isConnected && img.offsetParent) {
    const began = performance.now();
    try {
      const { imageData } = await call("GetSourceScreenshot", { sourceName: source(), imageFormat: "jpg", imageWidth: Math.min(1280, Math.max(320, Math.round(img.clientWidth * devicePixelRatio))), imageCompressionQuality: 75 });
      img.src = imageData; await img.decode();
    } catch { await wait(500); }
    await wait(Math.max(5, 66 - (performance.now() - began)));   // about 15 pictures per second
  }
  img.fed = false;
}
function showLive() {
  $("screen").hidden = !liveOn; $("noPreview").hidden = liveOn;
  if (!liveOn || !socket) return;
  feed($("live"), () => S.scene);
  if (S.studio) feed($("liveProgram"), () => S.program);
}
$("enablePreview").onclick = () => setPreview(true);
function setPreview(on) { liveOn = on; localStorage.preview = on ? "on" : "off"; showLive(); renderBox(); }

const signed = t => t.boundsType !== "OBS_BOUNDS_NONE" ? [t.boundsWidth, t.boundsHeight] : [t.width, t.height];   // mirrored sources have a negative size
const anchor = a => [a & 1 ? 0 : a & 2 ? 1 : .5, a & 4 ? 0 : a & 8 ? 1 : .5];
function rect(t) {   // in canvas pixels
  const [w, height] = signed(t), [ax, ay] = anchor(t.alignment), x = t.positionX - ax * w, y = t.positionY - ay * height;
  return { x: Math.min(x, x + w), y: Math.min(y, y + height), w: Math.abs(w), h: Math.abs(height) };
}
function place(t, r) {   // the change that makes rect(t) become r
  const old = rect(t), [w0, h0] = signed(t), [ax, ay] = anchor(t.alignment), fx = r.w / old.w, fy = r.h / old.h, w = w0 * fx, height = h0 * fy;
  return { positionX: r.x + ax * w - Math.min(0, w), positionY: r.y + ay * height - Math.min(0, height),
    ...fx === 1 && fy === 1 ? {} : t.boundsType !== "OBS_BOUNDS_NONE" ? { boundsWidth: w, boundsHeight: height } : { scaleX: t.scaleX * fx, scaleY: t.scaleY * fy, width: w, height } };
}
function renderBox() {
  const item = itemOf(), box = $("box"), { baseWidth: W, baseHeight: H } = S.video;
  $("screen").classList.toggle("screen--studio", S.studio);
  $("programSide").hidden = $("cut").hidden = !S.studio;
  for (const el of [$("view"), $("liveProgram")]) { el.style.aspectRatio = `${W} / ${H}`; el.style.width = `min(100cqw, 100cqh * ${W / H})`; }
  $("zoom").textContent = Math.round($("view").clientWidth * devicePixelRatio / W * 100) + "%";
  box.hidden = !item || !item.sceneItemEnabled || AUDIO_ONLY.test(item.inputKind ?? "");
  if (box.hidden) return;
  const r = rect(item.sceneItemTransform);
  Object.assign(box.style, { left: r.x / W * 100 + "%", top: r.y / H * 100 + "%", width: r.w / W * 100 + "%", height: r.h / H * 100 + "%", rotate: item.sceneItemTransform.rotation + "deg" });
  box.classList.toggle("preview__box--locked", item.sceneItemLocked);
}
new ResizeObserver(() => S && renderBox()).observe($("screen"));
function transform(item, change) {
  Object.assign(item.sceneItemTransform, change); renderBox();
  const sceneName = S.scene;
  return latest("transform" + item.sceneItemId, () => call("SetSceneItemTransform", { sceneName, sceneItemId: item.sceneItemId, sceneItemTransform: (({ width, height, ...send }) => send)(change) }));
}
$("box").append(...[[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]].map(([x, y]) => {
  const grip = h("i", { className: "preview__grip" });
  grip.side = [x, y]; grip.style.left = (x + 1) * 50 + "%"; grip.style.top = (y + 1) * 50 + "%"; grip.style.cursor = x && y ? x === y ? "nwse-resize" : "nesw-resize" : x ? "ew-resize" : "ns-resize";
  return grip;
}));
const hitAt = e => {
  const view = $("view").getBoundingClientRect(), scale = S.video.baseWidth / view.width, x = (e.clientX - view.left) * scale, y = (e.clientY - view.top) * scale;
  const hit = i => { const r = rect(i.sceneItemTransform); return i.sceneItemEnabled && r.w && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h; };
  return itemOf() && hit(itemOf()) ? itemOf() : S.items.find(i => !i.sceneItemLocked && hit(i));
};
$("view").addEventListener("pointerdown", e => {   // drag moves, the handles resize, Shift ignores the aspect ratio
  if (e.button) return;
  const scale = S.video.baseWidth / $("view").clientWidth, { baseWidth: W, baseHeight: H } = S.video, side = e.target.side, item = side ? itemOf() : hitAt(e);
  if (item !== itemOf()) choose(item);
  if (!item || item.sceneItemLocked) return;
  const t = { ...item.sceneItemTransform }, r = rect(t), snap = 10 * scale;
  const near = (v, points) => points.find(p => Math.abs(p - v) < snap) ?? v;
  $("view").setPointerCapture(e.pointerId); dragging = true;
  const move = ev => {
    const dx = (ev.clientX - e.clientX) * scale, dy = (ev.clientY - e.clientY) * scale, free = ev.ctrlKey;   // Ctrl: no snapping
    if (!side) return transform(item, place(t, { ...r, x: free ? r.x + dx : near(r.x + dx, [0, W - r.w]), y: free ? r.y + dy : near(r.y + dy, [0, H - r.h]) }));
    const [sx, sy] = side, edge = (v, points) => free ? v : near(v, points);
    let w = Math.max(8, sx > 0 ? edge(r.x + r.w + dx, [W]) - r.x : sx < 0 ? r.x + r.w - edge(r.x + dx, [0]) : r.w);
    let height = Math.max(8, sy > 0 ? edge(r.y + r.h + dy, [H]) - r.y : sy < 0 ? r.y + r.h - edge(r.y + dy, [0]) : r.h);
    if (sx && sy && !ev.shiftKey) height = w * r.h / r.w;
    transform(item, place(t, { x: sx < 0 ? r.x + r.w - w : r.x, y: sy < 0 ? r.y + r.h - height : r.y, w, h: height }));
  };
  $("view").addEventListener("pointermove", move);
  $("view").addEventListener("lostpointercapture", () => { dragging = false; $("view").removeEventListener("pointermove", move); refreshSoon(); }, { once: true });
});
$("view").addEventListener("contextmenu", e => { e.preventDefault(); const item = hitAt(e); if (item !== itemOf()) choose(item); menu(item ? sourceMenu(item) : addMenu(), e.clientX, e.clientY); });
$("view").addEventListener("dblclick", attempt(() => itemOf() && openProperties(itemOf().sourceName)));
$("view").addEventListener("keydown", e => {
  const by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key], item = itemOf(), n = e.shiftKey ? 10 : 1;
  if (!by || !item || item.sceneItemLocked) return;
  e.preventDefault(); transform(item, { positionX: item.sceneItemTransform.positionX + by[0] * n, positionY: item.sceneItemTransform.positionY + by[1] * n });
});
$("cut").onclick = attempt(() => call("TriggerStudioModeTransition"));

/* ---------- Controls and status bar ---------- */
const run = {};
const lengthName = s => s % 60 ? s + " s" : s / 60 + " min";
const time = ms => new Date(ms || 0).toISOString().slice(11, 19);
const slots = () => [1, 2, 3, 4, 5].filter(i => S?.lua?.["len" + i]);
const clipMenu = () => [...slots().map(i => ["Save the last " + lengthName(S.lua["len" + i]) + (hotkeyName(S.lua["hotkey" + i]) ? `\u2003${hotkeyName(S.lua["hotkey" + i])}` : ""), () => call("TriggerHotkeyByName", { hotkeyName: "clip_lengths_" + i }), { disabled: !run.replay }]),
  ...slots().length ? [null] : [], ["Save the whole replay buffer", () => call("SaveReplayBuffer"), { disabled: !run.replay }]];
async function status() {
  const [r, b, v, s, stats] = await Promise.all([call("GetRecordStatus"), call("GetReplayBufferStatus").catch(() => null), call("GetVirtualCamStatus").catch(() => null), call("GetStreamStatus"), call("GetStats")]);
  Object.assign(run, { record: r.outputActive, paused: r.outputPaused, replay: !!b?.outputActive, noReplay: !b, camera: !!v?.outputActive, stream: s.outputActive });
  $("streamTime").textContent = time(s.outputDuration); $("recordTime").textContent = time(r.outputDuration) + (run.paused ? " (PAUSED)" : "");
  $("streamTime").parentElement.classList.toggle("status__item--on", run.stream); $("recordTime").parentElement.classList.toggle("status__item--on", run.record);
  $("cpu").textContent = `CPU: ${stats.cpuUsage.toFixed(1)}%`;
  if (S) $("fps").textContent = `${stats.activeFps.toFixed(2)} / ${(S.video.fpsNumerator / S.video.fpsDenominator).toFixed(2)} FPS`;
  if (S && !S.lua && await param("dahclip", "state").catch(() => "")) refreshSoon();   // the clip script answers a moment after OBS starts
  const key = JSON.stringify([run, S?.studio]);
  if ($("controls").dataset.key === key) return;
  $("controls").dataset.key = key;
  const line = (text, on, onclick, ...extra) => h("div", { className: "controls__row" }, push(text, onclick, { "aria-pressed": !!on }), ...extra);
  $("controls").replaceChildren(
    line(run.stream ? "Stop Streaming" : "Start Streaming", run.stream, () => call(run.stream ? "StopStream" : "StartStream")),
    line(run.record ? "Stop Recording" : "Start Recording", run.record, () => call(run.record ? "StopRecord" : "StartRecord"), run.record && h("button", { className: "push push--icon", title: run.paused ? "Unpause Recording" : "Pause Recording", "aria-pressed": run.paused, onclick: attempt(() => call("ToggleRecordPause")) }, obsIcon("media/media_pause"))),
    line(run.replay ? "Stop Replay Buffer" : "Start Replay Buffer", run.replay, () => run.noReplay ? enableReplay() : call(run.replay ? "StopReplayBuffer" : "StartReplayBuffer"),
      run.replay && h("button", { className: "push push--icon", title: "Save Replay (right-click: save a clip)", onclick: attempt(() => call("SaveReplayBuffer")), oncontextmenu: context(clipMenu) }, obsIcon("save"))),
    line(run.camera ? "Stop Virtual Camera" : "Start Virtual Camera", run.camera, () => call("ToggleVirtualCam")),
    line("Studio Mode", S?.studio, () => call("SetStudioModeEnabled", { studioModeEnabled: !S.studio }).then(refresh).then(showLive)),
    line("Settings", false, () => openSettings()));
}
let ticking = false, dragging = false;
async function follow() {   // a source can change its size by itself, e.g. when a game changes the resolution
  const item = S && itemOf();
  if (!item) return;
  const { sceneItemTransform } = await call("GetSceneItemTransform", { sceneName: S.scene, sceneItemId: item.sceneItemId });
  if (!dragging && item === itemOf()) { Object.assign(item.sceneItemTransform, sceneItemTransform); renderBox(); }
}
async function clockLoop() {
  if (ticking) return;
  ticking = true;
  while (socket && open) { if (!document.hidden) await Promise.all([status(), follow()]).catch(() => {}); await wait(1000); }
  ticking = false;
}

/* ---------- Scenes and sources ---------- */
function choose(item) { target = item ? { name: item.sourceName, item: item.sceneItemId } : null; renderSources(); renderContext(); renderBox(); }
const listed = list => () => list.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
async function rename(name) {
  const isInput = S.kinds.has(name), to = await nameBox("Rename", "Please enter the name:", name);
  if (!to || to === name) return;
  await (isInput ? call("SetInputName", { inputName: name, newInputName: to }) : call("SetSceneName", { sceneName: name, newSceneName: to }));
  if (target?.name === name) target.name = to;
  await refresh();
}
const showScene = name => call(S.studio ? "SetCurrentPreviewScene" : "SetCurrentProgramScene", { sceneName: name }).then(() => { target = null; return refresh(); });
async function removeScene(name) {
  if (S.scenes.length < 2) throw new Error("There must be at least one scene.");
  if (await confirmBox("Confirm Remove", `Are you sure you wish to remove '${name}'?`)) await call("RemoveScene", { sceneName: name });
}
async function addScene() {
  const sceneName = await nameBox("Add Scene", "Please enter the name of the scene", free("Scene", [...S.scenes, ...S.kinds.keys()]));
  if (sceneName) { await call("CreateScene", { sceneName }); await showScene(sceneName); }
}
function renderScenes() {
  $("scenes").replaceChildren(...S.scenes.map(name => h("div", { className: "item", "aria-current": name === S.scene, tabIndex: 0, title: name,
    onclick: attempt(() => name !== S.scene && showScene(name)), ondblclick: attempt(() => S.studio && call("TriggerStudioModeTransition")),
    onkeydown: attempt(e => e.key === "Enter" ? showScene(name) : e.key === "F2" ? rename(name) : e.key === "Delete" ? removeScene(name) : null),
    oncontextmenu: context(() => [["Add", addScene], null, ["Filters", () => openFilters(name)], ["Rename", () => rename(name)], ["Remove", () => removeScene(name), { disabled: S.scenes.length < 2 }]]) }, h("span", { className: "item__name" }, name))));
  listed($("scenes"))();
  $("scenesFoot").replaceChildren(tool("plus", "Add Scene", addScene), tool("trash", "Remove Scene", () => removeScene(S.scene), { disabled: S.scenes.length < 2 }), tool("filter", "Open Scene Filters", () => openFilters(S.scene)));
}

const KIND_ICONS = { game_capture: "gamepad", monitor_capture: "settings/video", window_capture: "window", wasapi_output_capture: "settings/audio", wasapi_input_capture: "microphone", wasapi_process_output_capture: "windowaudio",
  dshow_input: "camera", image_source: "image", ffmpeg_source: "media", vlc_source: "media", browser_source: "globe", text_gdiplus: "text", text_ft2_source: "text", color_source: "brush", slideshow: "slideshow" };
const kindIcon = item => { const name = KIND_ICONS[base(item.inputKind ?? "")] ?? (item.isGroup ? "group" : item.inputKind ? "default" : "scene"); return name.includes("/") ? name : "sources/" + name; };
const onItem = (request, item, data) => call(request, { sceneName: S.scene, sceneItemId: item.sceneItemId, ...data }).then(refresh);
async function removeSource(item) {
  if (await confirmBox("Confirm Remove", `Are you sure you wish to remove '${item.sourceName}'?`)) await onItem("RemoveSceneItem", item);
}
const moveSource = (item, by) => onItem("SetSceneItemIndex", item, { sceneItemIndex: Math.max(0, Math.min(S.items.length - 1, item.sceneItemIndex + by)) });
function transformMenu(item) {
  const t = item.sceneItemTransform, { baseWidth: W, baseHeight: H } = S.video, apply = change => transform(item, change).then(refresh);
  const turn = by => { const r = rect(t); return apply({ rotation: (t.rotation + by + 360) % 360, positionX: r.x + r.w / 2, positionY: r.y + r.h / 2, alignment: 0 }); };
  const fit = boundsType => apply({ positionX: 0, positionY: 0, alignment: 5, rotation: 0, boundsAlignment: 0, boundsWidth: W, boundsHeight: H, boundsType });
  const flip = (scale, position, size, low, high) => apply({ [scale]: -t[scale], [position]: t[position] + (t.boundsType !== "OBS_BOUNDS_NONE" ? 0 : t.alignment & low ? t[size] : t.alignment & high ? -t[size] : 0) });
  const center = (x, y) => { const r = rect(t); return apply(place(t, { ...r, x: x ? (W - r.w) / 2 : r.x, y: y ? (H - r.h) / 2 : r.y })); };
  return [["Edit Transform…", () => openTransform(item)], null,
    ["Reset Transform", () => apply({ boundsType: "OBS_BOUNDS_NONE", positionX: 0, positionY: 0, alignment: 5, rotation: 0, scaleX: 1, scaleY: 1, cropLeft: 0, cropTop: 0, cropRight: 0, cropBottom: 0 })], null,
    ["Rotate 90 degrees CW", () => turn(90)], ["Rotate 90 degrees CCW", () => turn(-90)], ["Rotate 180 degrees", () => turn(180)], null,
    ["Flip Horizontal", () => flip("scaleX", "positionX", "width", 1, 2)], ["Flip Vertical", () => flip("scaleY", "positionY", "height", 4, 8)], null,
    ["Fit to screen", () => fit("OBS_BOUNDS_SCALE_INNER")], ["Stretch to screen", () => fit("OBS_BOUNDS_STRETCH")], ["Center to screen", () => center(true, true)], ["Center Vertically", () => center(false, true)], ["Center Horizontally", () => center(true, false)]];
}
const orderMenu = item => [["Move Up", () => moveSource(item, 1)], ["Move Down", () => moveSource(item, -1)], null, ["Move to Top", () => moveSource(item, 1e4)], ["Move to Bottom", () => moveSource(item, -1e4)]];
const sourceMenu = item => [["Add", addMenu()], null, ["Rename", () => rename(item.sourceName)], ["Remove", () => removeSource(item)], null,
  ["Order", orderMenu(item)], ["Transform", transformMenu(item), { disabled: AUDIO_ONLY.test(item.inputKind ?? "") }], null,
  [item.sceneItemLocked ? "Unlock" : "Lock", () => onItem("SetSceneItemLocked", item, { sceneItemLocked: !item.sceneItemLocked })], null,
  ["Filters", () => openFilters(item.sourceName)], ["Properties", () => openProperties(item.sourceName), { disabled: !S.kinds.has(item.sourceName) }]];
function renderSources() {
  const current = itemOf();
  $("sources").replaceChildren(...S.items.map(item => {
    const el = h("div", { className: "item", "aria-current": item === current, tabIndex: 0, title: item.sourceName, onclick: () => choose(item), ondblclick: attempt(() => openProperties(item.sourceName)),
      onkeydown: attempt(e => e.key === "F2" ? rename(item.sourceName) : e.key === "Delete" ? removeSource(item) : e.key === "Enter" ? choose(item) : null),
      oncontextmenu: e => { choose(item); context(() => sourceMenu(item))(e); } },
      obsIcon(kindIcon(item)), h("span", { className: "item__name" }, item.sourceName),
      tool(item.sceneItemEnabled ? "visible" : ownIcon("invisible"), item.sceneItemEnabled ? "Hide" : "Show", () => onItem("SetSceneItemEnabled", item, { sceneItemEnabled: !item.sceneItemEnabled })),
      tool(item.sceneItemLocked ? "locked" : ownIcon("unlocked"), item.sceneItemLocked ? "Unlock" : "Lock", () => onItem("SetSceneItemLocked", item, { sceneItemLocked: !item.sceneItemLocked })));
    el.classList.toggle("item--off", !item.sceneItemEnabled);
    return el;
  }));
  if (!S.items.length) $("sources").append(h("p", { className: "blank" }, obsIcon("no_sources"), h("span", {}, "You don't have any sources."), h("span", {}, "Click the + button below, or right-click here to add one.")));
  $("sourcesFoot").replaceChildren(tool("plus", "Add Source", e => { const r = e.target.closest("button").getBoundingClientRect(); menu(addMenu(), r.left, r.top); }), tool("trash", "Remove Source", () => removeSource(itemOf()), { disabled: !current }),
    tool("settings/general", "Open Source Properties", () => openProperties(current.sourceName), { disabled: !current || !S.kinds.has(current.sourceName) }),
    tool("up", "Move Source Up", () => moveSource(itemOf(), 1), { disabled: !current }), tool("down", "Move Source Down", () => moveSource(itemOf(), -1), { disabled: !current }));
}
$("sources").addEventListener("contextmenu", e => { if (!e.target.closest(".item")) context(addMenu)(e); });
const addMenu = () => [...Object.entries(SOURCES).map(([kind, [name]]) => [name, () => addSource(kind), { icon: kindIcon({ inputKind: kind }) }]).sort((a, b) => a[0].localeCompare(b[0])), null,
  ["Scene", S.scenes.filter(n => n !== S.scene).map(name => [name, () => existing(name)]), { icon: "sources/scene", disabled: S.scenes.length < 2 }]];
async function existing(name) { const { sceneItemId } = await call("CreateSceneItem", { sceneName: S.scene, sourceName: name }); target = { name, item: sceneItemId }; await refresh(); }
function addSource(kind) {   // "Create/Select Source"
  const old = [...S.kinds].filter(([, k]) => base(k) === kind).map(([name]) => name);
  const input = h("input", { className: "line", value: free(SOURCES[kind][0], [...S.kinds.keys(), ...S.scenes]), "aria-label": "Name" });
  const list = h("select", { className: "pick", size: 6, "aria-label": "Existing sources" }, ...old.map(n => new Option(n, n)));
  const radio = (text, on) => h("label", { className: "check" }, h("input", { type: "radio", name: "how", className: "check__box check__box--radio", checked: on, onchange: () => sync() }), text);
  const fresh = radio("Create new", true), use = radio("Add Existing", false), sync = () => { const isNew = fresh.firstChild.checked; input.disabled = !isNew; list.disabled = isNew; if (!isNew && list.selectedIndex < 0) list.selectedIndex = 0; };
  use.firstChild.disabled = !old.length; sync();
  const visible = h("input", { type: "checkbox", className: "check__box", checked: true });
  const ok = async () => {
    const isNew = fresh.firstChild.checked, name = isNew ? input.value.trim() : list.value;
    if (!name) return;
    if (!isNew) { el.close(); return existing(name); }
    const { inputKinds } = await call("GetInputKindList"), inputKind = inputKinds.filter(k => base(k) === kind).sort().pop();
    if (!inputKind) throw new Error("Your OBS does not have this source");
    const { sceneItemId } = await call("CreateInput", { sceneName: S.scene, inputName: name, inputKind, inputSettings: {}, sceneItemEnabled: visible.checked });
    el.close(); target = { name, item: sceneItemId }; await refresh(); await openProperties(name);
  };
  const el = windowed("Create/Select Source", { size: "small" }, h("div", { className: "window__stack" }, fresh, input, use, list, h("label", { className: "check" }, visible, "Make source visible")), foot(gap(), push("OK", ok), push("Cancel", () => el.close())));
  input.onkeydown = e => { if (e.key === "Enter") attempt(ok)(); };
  input.select();
}
function renderContext() {
  const item = itemOf();
  $("contextName").replaceChildren(...item ? [obsIcon(kindIcon(item)), h("span", { className: "item__name" }, item.sourceName)] : ["No source selected"]);
  $("contextProperties").disabled = !item || !S.kinds.has(item.sourceName); $("contextFilters").disabled = !item;
}
$("contextProperties").prepend(obsIcon("settings/general")); $("contextFilters").prepend(obsIcon("filter"));
$("contextProperties").onclick = attempt(() => openProperties(itemOf().sourceName));
$("contextFilters").onclick = attempt(() => openFilters(itemOf().sourceName));

function renderTransitions() {
  if ($("transitions").contains(document.activeElement)) return;
  const fixed = S.transition.transitionFixed;
  $("transitions").replaceChildren(select(same(S.transitions.transitions.map(t => t.transitionName)), S.transitions.currentSceneTransitionName ?? "", transitionName => call("SetCurrentSceneTransition", { transitionName }), { "aria-label": "Scene transition" }),
    ...fixed ? [] : [h("label", { className: "controls__row" }, "Duration", spin(S.transition.transitionDuration ?? 300, 50, 20000, 50, "ms", v => latest("duration", () => call("SetCurrentSceneTransitionDuration", { transitionDuration: v })), "Duration"))]);
}

/* ---------- Audio mixer ---------- */
const mix = new Map();   // name -> { bar, ...settings }
let mixKey = "", mixTimer;
const decibel = mul => mul > 0 ? 20 * Math.log10(mul) : -Infinity;
const dbText = mul => mul > 0 ? decibel(mul).toFixed(1) + " dB" : "-inf dB";
// The same volume curve as in OBS (logarithmic fader: 96 dB range, 6 dB offset)
const toFader = mul => mul <= 0 ? 0 : mul >= 1 ? 1 : Math.max(0, (Math.log10(102) - Math.log10(6 - decibel(mul))) / (Math.log10(102) - Math.log10(6)));
const fromFader = f => f >= 1 ? 1 : f <= 0 ? 0 : 10 ** ((6 - 102 * 17 ** -f) / 20);
function meters(inputs) {
  if (!open || document.hidden) return;
  const key = inputs.map(i => i.inputName).sort((a, b) => a.localeCompare(b)).join("\n");
  if (key !== mixKey) { mixKey = key; loadMixer(); }
  for (const i of inputs) {
    const bar = mix.get(i.inputName)?.bar;
    if (bar) bar.style.clipPath = `inset(0 ${Math.max(0, Math.min(1, -decibel(Math.max(0, ...i.inputLevelsMul.map(c => c[1]))) / 60)) * 100}% 0 0)`;
  }
}
const readAudio = async inputName => {
  const [v, m, t, sync, balance, monitor] = await Promise.all(["GetInputVolume", "GetInputMute", "GetInputAudioTracks", "GetInputAudioSyncOffset", "GetInputAudioBalance", "GetInputAudioMonitorType"].map(r => call(r, { inputName })));
  return { name: inputName, mul: v.inputVolumeMul, muted: m.inputMuted, tracks: t.inputAudioTracks, sync: sync.inputAudioSyncOffset, balance: balance.inputAudioBalance, monitor: monitor.monitorType };
};
async function loadMixer() {
  if (document.activeElement?.matches("#mixer input:active")) return;
  try {
    const all = await Promise.all((mixKey ? mixKey.split("\n") : []).map(readAudio));
    mix.clear();
    $("mixer").replaceChildren(...all.map(channel));
  } catch (e) { if (socket && e.code !== 600) toast(e.message, true); }   // 600: removed in the meantime
}
const mixerMenu = name => [["Rename", () => rename(name)], null, ["Filters", () => openFilters(name)], ["Properties", () => openProperties(name)], null, ["Advanced Audio Properties", openAudio]];
function channel(c) {
  const unassigned = !Object.values(c.tracks).some(Boolean), inputName = c.name, bar = h("i", { className: "meter__bar" }), level = h("span", { className: "channel__level" }, dbText(c.mul));
  const volume = h("input", { type: "range", className: "track", min: 0, max: 1, step: .001, value: toFader(c.mul), "aria-label": "Volume " + c.name });
  volume.oninput = () => { c.mul = fromFader(+volume.value); fill(volume); level.textContent = dbText(c.mul); latest("volume" + c.name, () => call("SetInputVolume", { inputName, inputVolumeMul: c.mul })); };
  fill(volume);
  mix.set(c.name, { bar, ...c });
  const el = h("div", { className: "channel", oncontextmenu: context(() => mixerMenu(c.name)) },
    h("div", { className: "channel__head" }, h("span", { className: "channel__name", title: c.name }, c.name), level),
    tool("dots-vert", "Audio Mixer Menu", e => menuAt(e.target.closest("button"), mixerMenu(c.name))),
    h("div", { className: "channel__meter" }, h("div", { className: "meter" }, bar), h("div", { className: "scale", "aria-hidden": "true" }, ...Array.from({ length: 13 }, (_, i) => h("i", { className: "scale__mark" }, String(i * 5 - 60))))),
    tool(c.muted ? "mute" : unassigned ? "unassigned" : "settings/audio", unassigned ? "Not assigned to any audio track" : c.muted ? "Unmute" : "Mute", () => call("ToggleInputMute", { inputName })), volume);
  el.classList.toggle("channel--muted", c.muted || unassigned);
  return el;
}
$("mixerFoot").append(tool("cogs", "Advanced Audio Properties", () => openAudio()), tool("dots-vert", "Audio Mixer Menu", e => menuAt(e.target.closest("button"), [["Advanced Audio Properties", openAudio], ["One Track per Audio Source", splitTracks]])));

async function openAudio() {
  const el = windowed("Advanced Audio Properties", { size: "wide", onclose: loadMixer }), body = h("div", { className: "window__scroll" });
  const draw = async () => {
    const rows = await Promise.all([...S.kinds.keys()].map(n => readAudio(n).catch(() => null)));   // sources without audio fail
    body.replaceChildren(h("table", { className: "table" }, h("tr", {}, ...["Name", "Status", "Volume", "Balance", "Sync Offset", "Audio Monitoring", "Tracks"].map(t => h("th", {}, t))),
      ...rows.filter(Boolean).map(c => {
        const inputName = c.name, active = mix.has(c.name), balance = h("input", { type: "range", className: "track", min: 0, max: 1, step: .01, value: c.balance, "aria-label": "Balance" });
        balance.oninput = () => { fill(balance); latest("balance" + inputName, () => call("SetInputAudioBalance", { inputName, inputAudioBalance: +balance.value })); };
        fill(balance);
        return h("tr", {}, h("td", {}, c.name), h("td", {}, active ? "Active" : "Inactive"),
          h("td", {}, spin(Math.max(-96, decibel(c.mul)), -96, 26, .1, "dB", v => latest("volume" + inputName, () => call("SetInputVolume", { inputName, inputVolumeDb: v })), "Volume")),
          h("td", {}, h("span", { className: "controls__row" }, "L", balance, "R")),
          h("td", {}, spin(c.sync, -950, 20000, 1, "ms", v => latest("sync" + inputName, () => call("SetInputAudioSyncOffset", { inputName, inputAudioSyncOffset: v })), "Sync Offset")),
          h("td", {}, select({ OBS_MONITORING_TYPE_NONE: "Monitor Off", OBS_MONITORING_TYPE_MONITOR_ONLY: "Monitor Only (mute output)", OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT: "Monitor and Output" }, c.monitor, monitorType => call("SetInputAudioMonitorType", { inputName, monitorType }))),
          h("td", {}, h("span", { className: "controls__row" }, ...[1, 2, 3, 4, 5, 6].map(n => check(String(n), c.tracks[n], attempt(on => call("SetInputAudioTracks", { inputName, inputAudioTracks: { [n]: on } })))))));
      })));
  };
  el.append(body, foot(push("One Track per Audio Source", async () => { await splitTracks(); await draw(); }, { title: "Track 1 keeps the full mix. " + RESTART }), gap(), push("Close", () => el.close())));
  await draw();
}

/* ---------- Filters window ---------- */
async function openFilters(sourceName) {
  const kind = S.kinds.get(sourceName), hasAudio = !!kind && await call("GetInputAudioTracks", { inputName: sourceName }).then(() => true, () => false), hasVideo = !AUDIO_ONLY.test(kind ?? "");
  const isAudio = f => base(f.filterKind) in AUDIO_FILTERS || base(f.filterKind) === "async_delay_filter";
  const { sourceFilterKinds } = await call("GetSourceFilterKindList");
  let chosen = null;
  const side = h("div", { className: "filters__side" }), main = h("div", { className: "form filters__form" }), img = h("img", { className: "filters__picture", alt: "Preview", draggable: false });
  const el = windowed(`Filters for '${sourceName}'`, { size: "filters" }, h("div", { className: "filters" }, side, h("div", { className: "filters__main" }, hasVideo && img, main)));
  const at = (request, f, data) => call(request, { sourceName, filterName: f.filterName, ...data }).then(draw);
  const add = (offer, all) => Object.entries(offer).map(([k, [name, fields]]) => [name, async () => {
    const filterKind = sourceFilterKinds.filter(x => base(x) === k).sort().pop();
    if (!filterKind) throw new Error("Your OBS does not have this filter");
    const filterName = await nameBox("Filter name", "Please specify the name of the filter", free(name, all.map(f => f.filterName)));
    if (!filterName) return;
    await call("CreateSourceFilter", { sourceName, filterName, filterKind, filterSettings: {} });
    chosen = filterName; await draw();
    if (!fields && kind && base(filterKind) === "vst_filter") await call("OpenInputFiltersDialog", { inputName: sourceName });
  }]).sort((a, b) => a[0].localeCompare(b[0]));
  const renameFilter = async f => { const newFilterName = await nameBox("Rename", "Please enter the name:", f.filterName); if (newFilterName && newFilterName !== f.filterName) { await call("SetSourceFilterName", { sourceName, filterName: f.filterName, newFilterName }); chosen = newFilterName; await draw(); } };
  const removeFilter = async f => { if (await confirmBox("Confirm Remove", `Are you sure you wish to remove '${f.filterName}'?`)) await at("RemoveSourceFilter", f); };
  async function draw() {
    const { filters } = await call("GetSourceFilterList", { sourceName });
    const current = filters.find(f => f.filterName === chosen) ?? filters[0];
    chosen = current?.filterName;
    const part = (title, offer, mine) => {
      const own = mine.includes(current) ? current : null, swap = by => at("SetSourceFilterIndex", own, { filterIndex: filters.indexOf(mine[mine.indexOf(own) + by]) });
      return [h("h3", { className: "filters__title" }, title), h("div", { className: "list" }, ...mine.map(f => {
        const row = h("div", { className: "item", "aria-current": f === current, tabIndex: 0, title: f.filterName, onclick: attempt(() => { chosen = f.filterName; return draw(); }), ondblclick: attempt(() => renameFilter(f)),
          onkeydown: attempt(e => e.key === "Enter" ? (chosen = f.filterName, draw()) : e.key === "F2" ? renameFilter(f) : e.key === "Delete" ? removeFilter(f) : null), oncontextmenu: context(() => [["Rename", () => renameFilter(f)], ["Remove", () => removeFilter(f)]]) },
          tool(f.filterEnabled ? "visible" : ownIcon("invisible"), f.filterEnabled ? "Turn off" : "Turn on", () => at("SetSourceFilterEnabled", f, { filterEnabled: !f.filterEnabled })), h("span", { className: "item__name" }, f.filterName));
        row.classList.toggle("item--off", !f.filterEnabled);
        return row;
      })), h("div", { className: "filters__buttons" }, tool("plus", "Add Filter", e => menuAt(e.target.closest("button"), add(offer, filters))), tool("trash", "Remove Filter", () => removeFilter(own), { disabled: !own }),
        tool("up", "Move Up", () => swap(-1), { disabled: !own || own === mine[0] }), tool("down", "Move Down", () => swap(1), { disabled: !own || own === mine.at(-1) }))];
    };
    side.replaceChildren(...hasAudio ? part(hasVideo ? "Audio/Video Filters" : "Audio Filters", { ...AUDIO_FILTERS, ...hasVideo && { async_delay_filter: FILTERS.async_delay_filter } }, filters.filter(isAudio)) : [], ...hasVideo ? part("Effect Filters", VIDEO_FILTERS, filters.filter(f => !isAudio(f))) : []);
    side.querySelectorAll("[aria-current=true]").forEach(i => i.scrollIntoView({ block: "nearest" }));
    if (!current) return main.replaceChildren();
    const { defaultFilterSettings } = await call("GetSourceFilterDefaultSettings", { filterKind: current.filterKind });
    const values = { ...defaultFilterSettings, ...current.filterSettings }, filterName = current.filterName, pending = {};
    let fields = FILTERS[base(current.filterKind)]?.[1] ?? Object.entries(values).filter(([, v]) => typeof v !== "object").map(([k, v]) => guess(k, v));
    if (!/_v2$/.test(current.filterKind)) fields = fields.map(f => f[0] === "opacity" ? ["opacity", "Opacity", "num", 0, 100, 1] : f);   // old version of the filter
    if (values.method === "rnnoise") fields = fields.filter(f => f[0] !== "suppress_level");
    const send = (key, value) => { pending[key] = value; latest("filter" + sourceName + filterName, () => call("SetSourceFilterSettings", { sourceName, filterName, filterSettings: { ...pending } })).then(() => key === "method" && draw()); };
    main.replaceChildren(...await form(fields, values, send));
  }
  const defaults = async () => { if (chosen) { await call("SetSourceFilterSettings", { sourceName, filterName: chosen, filterSettings: {}, overlay: false }); await draw(); } };
  el.append(foot(push("Defaults", defaults), kind && push("Open in OBS", () => call("OpenInputFiltersDialog", { inputName: sourceName })), gap(), push("Close", () => el.close())));
  await draw();
  if (hasVideo) feed(img, () => sourceName);
}

/* ---------- Properties window ---------- */
async function openProperties(name) {
  const kind = S.kinds.get(name);
  if (!kind) return showScene(name);
  const known = SOURCES[base(kind)];
  if (!known?.[1]) return call("OpenInputPropertiesDialog", { inputName: name });   // OBS shows its own window for these
  const { inputSettings: before } = await call("GetInputSettings", { inputName: name }), hasVideo = !AUDIO_ONLY.test(kind);
  const main = h("div", { className: "form window__scroll" }), img = h("img", { className: "window__picture", alt: "Preview", draggable: false });
  const el = windowed(`Properties for '${name}'`, { size: "properties", onclose: attempt(async v => { if (v !== "ok") await call("SetInputSettings", { inputName: name, inputSettings: before, overlay: false }); await follow(); }) }, hasVideo && h("div", { className: "window__screen" }, img), main);
  async function draw() {
    const [{ inputSettings }, { defaultInputSettings }] = await Promise.all([call("GetInputSettings", { inputName: name }), call("GetInputDefaultSettings", { inputKind: kind })]), pending = {};
    main.replaceChildren(...await form(known[1], { ...defaultInputSettings, ...inputSettings }, (key, value) => { pending[key] = value; latest("input" + name, () => call("SetInputSettings", { inputName: name, inputSettings: { ...pending } })); }, name));
  }
  el.append(foot(push("Defaults", async () => { await call("SetInputSettings", { inputName: name, inputSettings: {}, overlay: false }); await draw(); }),
    push("Open in OBS", async () => { el.close("ok"); await call("OpenInputPropertiesDialog", { inputName: name }); }), gap(), push("OK", () => el.close("ok")), push("Cancel", () => el.close("cancel"))));
  await draw();
  if (hasVideo) feed(img, () => name);
}

async function openTransform(item) {
  const t = item.sceneItemTransform, el = windowed(`Edit Transform for '${item.sourceName}'`, { size: "small", onclose: refreshSoon });
  const px = (key, label) => [key, label, "number", -1e5, 1e5, 1, "px"], align = { 5: "Top Left", 4: "Top Center", 6: "Top Right", 1: "Center Left", 0: "Center", 2: "Center Right", 9: "Bottom Left", 8: "Bottom Center", 10: "Bottom Right" };
  const bounds = { OBS_BOUNDS_NONE: "No bounds", OBS_BOUNDS_STRETCH: "Stretch to bounds", OBS_BOUNDS_SCALE_INNER: "Scale to inner bounds", OBS_BOUNDS_SCALE_OUTER: "Scale to outer bounds", OBS_BOUNDS_SCALE_TO_WIDTH: "Scale to width of bounds", OBS_BOUNDS_SCALE_TO_HEIGHT: "Scale to height of bounds", OBS_BOUNDS_MAX_ONLY: "Maximum size only" };
  const main = h("div", { className: "form window__scroll" });
  async function draw() {
    const none = t.boundsType === "OBS_BOUNDS_NONE";
    main.replaceChildren(...await form([px("positionX", "Position X"), px("positionY", "Position Y"), ["rotation", "Rotation", "number", -360, 360, 1, "°"], ...none ? [["scaleX", "Scale X", "number", -100, 100, .01], ["scaleY", "Scale Y", "number", -100, 100, .01]] : [],
      ["alignment", "Positional Alignment", "pick", align, true], ["boundsType", "Bounding Box Type", "pick", bounds], ...none ? [] : [["boundsAlignment", "Alignment in Bounding Box", "pick", align, true], px("boundsWidth", "Bounding Box Width"), px("boundsHeight", "Bounding Box Height")],
      px("cropLeft", "Crop Left"), px("cropRight", "Crop Right"), px("cropTop", "Crop Top"), px("cropBottom", "Crop Bottom")], t, (key, value) => {
      const change = { [key]: value };
      if (key === "boundsType" && value !== "OBS_BOUNDS_NONE" && !(t.boundsWidth > 1)) Object.assign(change, { boundsWidth: Math.max(1, Math.abs(t.width)), boundsHeight: Math.max(1, Math.abs(t.height)) });
      transform(item, change); if (key === "boundsType") draw();
    }));
  }
  el.append(main, foot(gap(), push("Close", () => el.close())));
  await draw();
}

/* ---------- Settings window ---------- */
async function stopReplay() {   // returns whether it was running
  if ((await call("GetRecordStatus")).outputActive) throw new Error("Stop the recording first.");
  const active = async () => (await call("GetReplayBufferStatus").catch(() => ({}))).outputActive;
  if (!await active()) return false;
  await call("StopReplayBuffer"); await until(async () => !await active(), "Stopping the replay buffer");
  await wait(300);
  return true;
}
const HELPER = "dahclip helper";
const profileList = () => call("GetProfileList");
async function leaveHelper(name) {
  await call("SetCurrentProfile", { profileName: name });
  await until(async () => (await profileList()).currentProfileName === name, "Switching the profile");
  await call("RemoveProfile", { profileName: HELPER }).catch(() => {});
  await until(async () => !(await profileList()).profiles.includes(HELPER), "Removing the helper profile");
}
async function rebuildOutputs() {   // OBS creates encoders only when a profile is loaded, so switch away and back
  const name = (await profileList()).currentProfileName;
  localStorage.obsProfile = name;
  try {
    await call("CreateProfile", { profileName: HELPER }).catch(() => {});   // OBS reports an error here even when it works, and switches later
    await until(async () => (await profileList()).currentProfileName === HELPER, "Switching the profile");
  } finally { await leaveHelper(name); }
}
async function healProfile() {   // the window was closed or OBS crashed in the middle of rebuildOutputs
  const { currentProfileName, profiles } = await profileList();
  if (!profiles.includes(HELPER)) return;
  const own = currentProfileName !== HELPER ? currentProfileName : profiles.includes(localStorage.obsProfile) ? localStorage.obsProfile : profiles.find(n => n !== HELPER);
  if (own) { await stopReplay(); await leaveHelper(own); await call("StartReplayBuffer").catch(() => {}); }
}
async function enableReplay() {
  const section = await param("Output", "Mode") === "Advanced" ? "AdvOut" : "SimpleOutput";
  await stopReplay(); await setParam(section, "RecRB", true); await rebuildOutputs();
  await call("StartReplayBuffer"); await refresh();
}
async function startReplay() {
  await call("StartReplayBuffer"); await wait(700);
  if (!(await call("GetReplayBufferStatus")).outputActive) throw new Error("OBS could not start the replay buffer with these settings. Try another encoder.");
}
const ENCODERS = { obs_nvenc_h264_tex: "NVIDIA NVENC H.264", obs_nvenc_hevc_tex: "NVIDIA NVENC HEVC", obs_nvenc_av1_tex: "NVIDIA NVENC AV1", h264_texture_amf: "AMD HW H.264 (AVC)", h265_texture_amf: "AMD HW H.265 (HEVC)", av1_texture_amf: "AMD HW AV1",
  obs_qsv11_v2: "QuickSync H.264", obs_qsv11_hevc: "QuickSync HEVC", obs_x264: "x264" };
const RESOLUTIONS = same(["1280x720", "1600x900", "1440x1080", "1920x1080", "2560x1440", "3440x1440", "3840x2160"]);
const PROFILE_KEYS = { encoder: ["AdvOut", "RecEncoder"], format: ["AdvOut", "RecFormat2"], folder: ["AdvOut", "RecFilePath"], replay: ["AdvOut", "RecRB"], seconds: ["AdvOut", "RecRBTime"], memory: ["AdvOut", "RecRBSize"], tracks: ["AdvOut", "RecTracks"],
  scale: ["Video", "ScaleType"], color: ["Video", "ColorFormat"], space: ["Video", "ColorSpace"], range: ["Video", "ColorRange"],
  ...Object.fromEntries([1, 2, 3, 4, 5, 6].flatMap(n => [["name" + n, ["AdvOut", `Track${n}Name`]], ["kbit" + n, ["AdvOut", `Track${n}Bitrate`]]])) };
const isX264 = e => e === "obs_x264", isNvidia = e => e.startsWith("obs_nvenc");
const encoderDefaults = e => ({ rate_control: "CBR", bitrate: 10000, max_bitrate: 0, cqp: 20, crf: 20, keyint_sec: 0, bf: 2, lookahead: false, adaptive_quantization: true, multipass: "qres",
  preset: isX264(e) ? "veryfast" : "p5", tune: isX264(e) ? "" : "hq", profile: isX264(e) ? "" : /h264/.test(e) ? "high" : "main" });

async function readSettings() {
  const v = S.video, profile = S.profiles.currentProfileName, now = Object.fromEntries(await Promise.all(Object.entries(PROFILE_KEYS).map(async ([k, where]) => [k, await param(...where)])));
  Object.assign(now, { profile, simple: await param("Output", "Mode") !== "Advanced", canvas: `${v.baseWidth}x${v.baseHeight}`, output: `${v.outputWidth}x${v.outputHeight}`, fps: `${v.fpsNumerator}/${v.fpsDenominator}`, auto: localStorage.obsAuto === "on" });
  now.replay = String(now.replay) === "true";
  const encoder = { ...encoderDefaults(now.encoder), ...await server("obs_encoder", { profile }) };
  for (const k in encoder) now["enc_" + k] = encoder[k];
  const special = Object.values(await call("GetSpecialInputs")).filter(Boolean);
  for (const name of special) now["dev_" + name] = (await call("GetInputSettings", { inputName: name })).inputSettings.device_id ?? "default";
  for (const i of [1, 2, 3, 4, 5]) if (S.lua) now["hotkey" + i] = S.lua["hotkey" + i] ?? [];
  return now;
}
async function saveSettings(old, now) {
  const changed = k => JSON.stringify(now[k]) !== JSON.stringify(old[k]);
  localStorage.obsAuto = now.auto ? "on" : "off";
  if (now.enc_rate_control === "VBR" && now.enc_max_bitrate < now.enc_bitrate) now.enc_max_bitrate = Math.round(now.enc_bitrate * 1.5);   // OBS would cap it at 5000 Kbps
  for (const k of Object.keys(now).filter(k => k.startsWith("dev_") && changed(k))) await call("SetInputSettings", { inputName: k.slice(4), inputSettings: { device_id: now[k] } });
  const hot = Object.fromEntries([1, 2, 3, 4, 5].filter(i => changed("hotkey" + i)).map(i => ["hotkey" + i, now["hotkey" + i]]));
  if (Object.keys(hot).length) await saveLua(hot);
  const video = ["canvas", "output", "fps", "scale", "color", "space", "range"].some(changed), encoder = Object.keys(now).filter(k => k.startsWith("enc_") && changed(k)), keys = Object.keys(PROFILE_KEYS).filter(changed);
  if (!video && !encoder.length && !keys.length) return;
  const was = await stopReplay();
  try {
    const change = Object.fromEntries(encoder.map(k => [k.slice(4), now[k]]));
    if (changed("encoder") || encoder.length) await server("obs_encoder", { profile: now.profile, change: { rate_control: now.enc_rate_control, ...change } });
    if (!["CBR", "VBR", "ABR"].includes(now.enc_rate_control) && changed("enc_rate_control") && !changed("memory") && +now.memory < 4096) { now.memory = 4096; keys.push("memory"); }   // with constant quality OBS stops at this size, whatever the length
    for (const k of new Set(keys)) await setParam(...PROFILE_KEYS[k], now[k]);
    const [w, height] = now.canvas.split("x").map(Number), [ow, oh] = now.output.split("x").map(Number), [n, d] = now.fps.split("/").map(Number);
    if (S.lua && changed("canvas")) await setParam("dahclip", "set", JSON.stringify({ rec_w: w, rec_h: height }));   // the script keeps the canvas at this size
    if (video) await call("SetVideoSettings", { baseWidth: w, baseHeight: height, outputWidth: ow, outputHeight: oh, fpsNumerator: n, fpsDenominator: d });
    if (["encoder", "format", "replay"].some(changed)) await rebuildOutputs();
  } finally { if (was && now.replay) await startReplay(); }
}
async function openSettings(page = "General", tab = "Recording") {
  let old = await readSettings(), now = structuredClone(old);
  const PAGES = { General: "general", Output: "output", Audio: "audio", Video: "video", Hotkeys: "hotkeys", Advanced: "advanced" };
  const nav = h("nav", { className: "list settings__nav" }), body = h("div", { className: "settings__body" }), note = h("p", { className: "settings__note" });
  const el = windowed("Settings", { size: "settings" }, h("div", { className: "settings" }, nav, body), note);
  const dirty = () => JSON.stringify(old) !== JSON.stringify(now);
  const save = async close => {
    if (dirty()) {
      apply.disabled = okay.disabled = true;
      try { await saveSettings(old, now); toast("Settings saved."); } finally { okay.disabled = false; await refresh(); old = await readSettings(); now = structuredClone(old); await draw(); }
    }
    if (close) el.close();
  };
  const okay = push("OK", () => save(true)), apply = push("Apply", () => save(false));
  el.append(foot(gap(), okay, push("Cancel", () => el.close()), apply));
  const set = (key, value) => { now[key] = value; mark(); }, redraw = (key, value) => { set(key, value); return draw(); };
  const mark = () => { apply.disabled = !dirty(); note.textContent = dirty() && ["Output", "Video", "Advanced"].includes(page) && run.replay ? RESTART : ""; };
  const pages = {
    General: async () => [group("General", wide(check("Start OBS with dahclip", now.auto, v => set("auto", v))))],
    Output: async () => {
      if (now.simple) return [group("Output", h("p", { className: "form__note" }, "OBS uses its simple output mode, which has no audio tracks and few quality settings."), wide(push("Use Advanced Output Mode", useAdvanced)))];
      const e = now.encoder, constant = !["CBR", "VBR", "ABR"].includes(now.enc_rate_control), level = isX264(e) ? "CRF" : "CQP", mask = +now.tracks, enc = (key, ...rest) => ["enc_" + key, ...rest];
      const tabs = h("div", { className: "tabs", role: "tablist" }, ...["Recording", "Audio", "Replay Buffer"].map(name => h("button", { className: "tabs__tab", role: "tab", "aria-selected": name === tab, onclick: attempt(() => { tab = name; return draw(); }) }, name)));
      if (tab === "Audio") return [tabs, ...await Promise.all([1, 2, 3, 4, 5, 6].map(async n => group("Track " + n, ...await form([["kbit" + n, "Audio Bitrate", "pick", same(["64", "96", "128", "160", "192", "256", "320"])], ["name" + n, "Name", "text"]], now, set))))];
      if (tab === "Replay Buffer") return [tabs, group("Replay Buffer", wide(check("Enable Replay Buffer", now.replay, v => redraw("replay", v))), ...now.replay ? await form([["seconds", "Maximum Replay Time", "number", 5, 21600, 1, "s"], ...constant ? [["memory", "Maximum Memory", "number", 128, 65536, 128, "MB"]] : []], now, set) : [])];
      const encoder = await form([
        enc("rate_control", "Rate Control", "pick", { CBR: "CBR", VBR: "VBR", [level]: level }),
        ...constant ? [enc(level.toLowerCase(), level === "CQP" ? "CQ Level" : "CRF", "number", 1, 51, 1)] : [enc("bitrate", "Bitrate", "number", 50, 300000, 500, "Kbps")],
        ...isNvidia(e) && now.enc_rate_control === "VBR" ? [enc("max_bitrate", "Max Bitrate", "number", 0, 300000, 500, "Kbps")] : [],
        enc("keyint_sec", "Keyframe Interval (0=auto)", "number", 0, 10, 1, "s"),
        ...isNvidia(e) ? [enc("preset", "Preset", "pick", { p1: "P1: Fastest (Lowest Quality)", p2: "P2: Faster (Lower Quality)", p3: "P3: Fast (Low Quality)", p4: "P4: Medium (Medium Quality)", p5: "P5: Slow (Good Quality)", p6: "P6: Slower (Better Quality)", p7: "P7: Slowest (Best Quality)" }),
          enc("tune", "Tuning", "pick", { hq: "High Quality", ll: "Low Latency", ull: "Ultra Low Latency" }), enc("multipass", "Multipass Mode", "pick", { disabled: "Single Pass", qres: "Two Passes (Quarter Resolution)", fullres: "Two Passes (Full Resolution)" }),
          enc("profile", "Profile", "pick", same(/h264/.test(e) ? ["high", "main", "baseline"] : /hevc/.test(e) ? ["main10", "main"] : ["main"])), enc("lookahead", "Look-ahead", "bool"), enc("adaptive_quantization", "Adaptive Quantization", "bool"), enc("bf", "B-Frames", "number", 0, 4, 1)] : [],
        ...isX264(e) ? [enc("preset", "CPU Usage Preset (higher = less CPU)", "pick", same(["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"])), enc("profile", "Profile", "pick", { "": "(None)", ...same(["baseline", "main", "high"]) }),
          enc("tune", "Tune", "pick", { "": "(None)", ...same(["film", "animation", "grain", "stillimage", "psnr", "ssim", "fastdecode", "zerolatency"]) })] : [],
      ], now, (key, value) => key === "enc_rate_control" ? redraw(key, value) : set(key, value));
      return [tabs, group("Recording Settings", labeled("Recording Path", h("input", { className: "line", readOnly: true, value: now.folder }), push("Browse", async () => { const { path } = await server("pick"); if (path) await redraw("folder", path); })),
        ...await form([["format", "Recording Format", "pick", { mp4: "MPEG-4 (.mp4)", hybrid_mp4: "Hybrid MP4 (.mp4)", mkv: "Matroska Video (.mkv)", mov: "QuickTime (.mov)" }], ["encoder", "Video Encoder", "pick", ENCODERS]], now, (key, value) => {
          if (key === "encoder") { const d = encoderDefaults(value); for (const k of ["preset", "tune", "profile"]) now["enc_" + k] = d[k]; if (constant) now.enc_rate_control = isX264(value) ? "CRF" : "CQP"; }
          return redraw(key, value);
        }), h("div", { className: "form__row" }, h("span", { className: "form__label" }, "Audio Track"), h("span", { className: "form__control" }, ...[1, 2, 3, 4, 5, 6].map(n => check(String(n), mask & 1 << n - 1, (on, box) => { const next = +now.tracks ^ 1 << n - 1; if (next) set("tracks", String(next)); else box.checked = true; }, { title: now["name" + n] || "Track " + n }))))),
        group("Encoder Settings", ...encoder)];
    },
    Audio: async () => {
      const names = Object.keys(now).filter(k => k.startsWith("dev_"));
      return [group("Global Audio Devices", ...names.length ? await Promise.all(names.map(async k => {
        const { propertyItems } = await call("GetInputPropertiesListPropertyItems", { inputName: k.slice(4), propertyName: "device_id" });
        return labeled(k.slice(4), select(Object.fromEntries(propertyItems.map(i => [i.itemValue, i.itemName])), now[k], v => set(k, v)));
      })) : [h("p", { className: "form__note" }, "No global audio devices. Add an audio source to a scene, or turn them on in the settings of OBS.")])];
    },
    Video: async () => [group("General", ...await form([["canvas", "Base (Canvas) Resolution", "pick", RESOLUTIONS], ["output", "Output (Scaled) Resolution", "pick", RESOLUTIONS],
      ...now.canvas === now.output ? [] : [["scale", "Downscale Filter", "pick", { bilinear: "Bilinear (Fastest, but blurry if scaling)", area: "Area (Weighted sum, 4/6/9 samples)", bicubic: "Bicubic (Sharpened scaling, 16 samples)", lanczos: "Lanczos (Sharpened scaling, 36 samples)" }]],
      ["fps", "Common FPS Values", "pick", { "30/1": "30", "48/1": "48", "60/1": "60", "90/1": "90", "120/1": "120", "144/1": "144", "240/1": "240" }]], now, redraw))],
    Hotkeys: async () => [group("Clips (clip_lengths.lua)", ...S.lua ? [1, 2, 3, 4, 5].map(i => labeled(S.lua["len" + i] ? "Clip " + lengthName(S.lua["len" + i]) : `Clip ${i} (off)`, hotkeyBox(now["hotkey" + i], v => set("hotkey" + i, v))))
      : [h("p", { className: "form__note" }, "The clip hotkeys need clip_lengths.lua. In OBS open Tools > Scripts and add it.")])],
    Advanced: async () => [group("Video", ...await form([["color", "Color Format", "pick", { NV12: "NV12 (8-bit, 4:2:0, 2 planes)", I420: "I420 (8-bit, 4:2:0, 3 planes)", I444: "I444 (8-bit, 4:4:4, 3 planes)", P010: "P010 (10-bit, 4:2:0, 2 planes)" }],
      ["space", "Color Space", "pick", { sRGB: "sRGB", 709: "Rec. 709", 601: "Rec. 601", "2100PQ": "Rec. 2100 (PQ)", "2100HLG": "Rec. 2100 (HLG)" }], ["range", "Color Range", "pick", { Partial: "Limited", Full: "Full" }]], now, set))],
  };
  async function useAdvanced() {
    const was = await stopReplay();
    await setParam("AdvOut", "RecFilePath", await param("SimpleOutput", "FilePath")); await setParam("AdvOut", "RecRB", true);
    if (["", "none"].includes(await param("AdvOut", "RecEncoder"))) await setParam("AdvOut", "RecEncoder", "obs_x264");
    await setParam("Output", "Mode", "Advanced"); await rebuildOutputs();
    if (was) await startReplay();
    await refresh(); old = await readSettings(); now = structuredClone(old); await draw();
  }
  let drawing = 0;
  async function draw() {
    const mine = ++drawing, content = await pages[page]();
    if (mine !== drawing) return;
    nav.replaceChildren(...Object.entries(PAGES).map(([name, file]) => h("button", { className: "item", "aria-current": name === page, onclick: attempt(() => { page = name; body.scrollTop = 0; return draw(); }) }, obsIcon("settings/" + file), h("span", { className: "item__name" }, name))));
    body.replaceChildren(...content); mark();
  }
  await draw();
}
async function splitTracks() {
  const names = [...mix.keys()];
  if (!names.length) throw new Error("No audio in this scene.");
  const was = await stopReplay();
  let mask = 1;
  await setParam("AdvOut", "Track1Name", "All");
  for (const [i, inputName] of names.entries()) {
    const own = Math.min(i + 2, 6);   // more than five sources share the last track
    mask |= 1 << own - 1;
    await call("SetInputAudioTracks", { inputName, inputAudioTracks: Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [n, n === 1 || n === own])) });
    await setParam("AdvOut", `Track${own}Name`, names.length > 5 && own === 6 ? "Others" : inputName);
  }
  await setParam("AdvOut", "RecTracks", mask);
  if (was) await startReplay();
  toast("Every audio source now has its own track."); await loadMixer();
}

/* ---------- Clip script: lengths and hotkeys of clip_lengths.lua ---------- */
const KEY_NAMES = { PAGEUP: "Page Up", PAGEDOWN: "Page Down", MOUSE4: "Mouse 4", MOUSE5: "Mouse 5", SCROLLLOCK: "Scroll Lock", PRINT: "Print Screen" };
const MODIFIERS = { control: "Ctrl", alt: "Alt", shift: "Shift" };
const hotkeyName = keys => (keys ?? []).map(k => [...Object.keys(MODIFIERS).filter(m => k[m]).map(m => MODIFIERS[m]), KEY_NAMES[k.key.slice(8)] ?? k.key.slice(8).replace(/^NUM(?=\d)/, "Num ").replace(/^([A-Z])([A-Z]+)$/, (_, a, b) => a + b.toLowerCase())].join(" + ")).join(", ");
function obsKey(e) {
  const c = e.code, plain = { PageUp: "PAGEUP", PageDown: "PAGEDOWN", Pause: "PAUSE", Insert: "INSERT", Delete: "DELETE", Home: "HOME", End: "END", ScrollLock: "SCROLLLOCK", PrintScreen: "PRINT", ArrowUp: "UP", ArrowDown: "DOWN", ArrowLeft: "LEFT", ArrowRight: "RIGHT", Space: "SPACE", Tab: "TAB" };
  const key = plain[c] ?? (/^F\d+$/.test(c) ? c : /^Digit\d$/.test(c) ? c.slice(5) : /^Numpad\d$/.test(c) ? "NUM" + c.slice(6) : /^[a-z]$/i.test(e.key) ? e.key.toUpperCase() : null);
  return key && "OBS_KEY_" + key;
}
const saveLua = async change => {
  Object.assign(S.lua, change);
  await until(async () => !await param("dahclip", "set"), "The clip script").catch(() => { throw new Error("The clip script does not answer. Is it loaded in OBS?"); });
  await setParam("dahclip", "set", JSON.stringify(change)); 
};
function hotkeyBox(value, onchange) {   // click, then press a key or a mouse side button
  const box = h("button", { className: "line line--key", type: "button", title: "Click, then press a key. Backspace removes it, Esc cancels." }, hotkeyName(value));
  const done = binding => {
    window.removeEventListener("keydown", press, true); window.removeEventListener("mousedown", mouse, true);
    if (binding) { value = binding; onchange(binding); }
    box.textContent = hotkeyName(value);
  };
  const press = e => {
    e.preventDefault(); e.stopPropagation();
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return;
    if (e.key === "Escape") return done();
    if (e.key === "Backspace") return done([]);
    const k = obsKey(e);
    if (!k) return toast("This key does not work here. Set it in OBS under Settings > Hotkeys.", true);
    done([{ key: k, ...e.ctrlKey && { control: true }, ...e.altKey && { alt: true }, ...e.shiftKey && { shift: true } }]);
  };
  const mouse = e => { if (e.button > 2) { e.preventDefault(); done([{ key: "OBS_KEY_MOUSE" + (e.button + 1) }]); } else if (e.target !== box) done(); };
  box.onclick = () => { box.textContent = "Press a key …"; window.addEventListener("keydown", press, true); window.addEventListener("mousedown", mouse, true); };
  return box;
}
async function openScript() {
  const lua = S.lua;
  if (!lua) throw new Error("clip_lengths.lua is not loaded. In OBS open Tools > Scripts and add it.");
  const send = (key, value) => attempt(saveLua)({ [key]: value });
  const el = windowed("Scripts", { size: "small", onclose: refreshSoon }, h("div", { className: "window__scroll" }, group("clip_lengths.lua", ...await form([...[1, 2, 3, 4, 5].map(i => ["len" + i, `Clip ${i} (0 = off)`, "number", 0, 1800, 5, "s"]),
    ["sound_on", "Sound When a Clip Is Saved", "bool"], ["stretch", "Stretch Display to Full Frame", "bool"], ["fix_res", "Keep the Canvas Size Fixed", "bool"]], lua, send))), foot(push("Hotkeys", () => { el.close(); return openSettings("Hotkeys"); }), gap(), push("Close", () => el.close())));
}

/* ---------- Menu bar ---------- */
const DOCKS = { Scenes: "dockScenes", Sources: "dockSources", "Audio Mixer": "dockMixer", "Scene Transitions": "dockTransitions", Controls: "dockControls" };
const hiddenDocks = new Set(JSON.parse(localStorage.docks ?? "[]"));
const showDocks = () => { for (const id of Object.values(DOCKS)) $(id).hidden = hiddenDocks.has(id); localStorage.docks = JSON.stringify([...hiddenDocks]); };
const MENUS = {
  File: () => [["Show Recordings", () => server("open_folder")], null, ["Settings", () => openSettings()]],
  Edit: () => [["Transform", itemOf() ? transformMenu(itemOf()) : [], { disabled: !itemOf() }], ["Order", itemOf() ? orderMenu(itemOf()) : [], { disabled: !itemOf() }], null, ["Advanced Audio Properties", openAudio]],
  View: () => [["Enable Preview", () => setPreview(!liveOn), { checked: liveOn }], ["Studio Mode", () => call("SetStudioModeEnabled", { studioModeEnabled: !S.studio }).then(refresh).then(showLive), { checked: S.studio }]],
  Docks: () => Object.entries(DOCKS).map(([name, id]) => [name, () => { hiddenDocks.delete(id) || hiddenDocks.add(id); showDocks(); }, { checked: !hiddenDocks.has(id) }]),
  Profile: () => S.profiles.profiles.map(profileName => [profileName, async () => { const was = await stopReplay(); await call("SetCurrentProfile", { profileName }); await until(async () => (await profileList()).currentProfileName === profileName, "Switching the profile"); if (was) await startReplay(); }, { checked: profileName === S.profiles.currentProfileName }]),
  "Scene Collection": () => S.collections.sceneCollections.map(sceneCollectionName => [sceneCollectionName, () => { target = null; return call("SetCurrentSceneCollection", { sceneCollectionName }); }, { checked: sceneCollectionName === S.collections.currentSceneCollectionName }]),
  Tools: () => [["Save Clip", clipMenu()], ["Scripts", openScript]],
};
$("menubar").append(...Object.entries(MENUS).map(([name, entries]) => {
  const show = () => { if (S && socket) menuAt(el, entries()).dataset.of = name; };
  const el = h("button", { className: "menubar__item", onclick: show, onpointerenter: () => { const m = document.querySelector("body > .menu[data-of]"); if (m && m.dataset.of !== name) show(); } }, name);
  return el;
}));

/* ---------- Switch between clips and recording ---------- */
function show(record) {
  open = record; localStorage.view = record ? "record" : "clips";
  document.documentElement.classList.toggle("obs", record);
  $("viewClips").setAttribute("aria-pressed", !record); $("viewRecord").setAttribute("aria-pressed", record);
  for (const id of ["count", "search", "sort", "filters", "grid"]) $(id).hidden = record;
  $("record").hidden = $("menubar").hidden = !record;
  $("empty").classList.toggle("empty--away", record);
  scrollTo(0, 0);
  if (!record) return load();
  if (socket) { showLive(); clockLoop(); } else enter();
}
$("viewClips").onclick = () => show(false);
$("viewRecord").onclick = () => show(true);
document.addEventListener("visibilitychange", () => { if (!document.hidden && open && socket) showLive(); });
if (localStorage.obsAuto === "on") server("obs_start").catch(e => toast(e.message, true));
showDocks();
show(localStorage.view === "record");
