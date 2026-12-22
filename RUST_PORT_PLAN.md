# HyllFlix in Rust (Tauri) - port plan

Written 2026-12-22. Goal: a HyllFlix that other people can download and install - small, no Python, no antivirus
false alarms, easy to update, freely licensable - that looks and plays exactly like today's version.

The Python version stays as it is and keeps working the whole time. The Rust version is built in its own folder
(`hyllflix-rs/`) and only replaces Python once it does everything Python does.

---

## 1. What changes and what does not

| Part | Today | Rust version |
|---|---|---|
| Screens, Jellyfin client, Films / TV Shows / Collections, screensaver, profiles, parental controls (~6,900 lines JS/CSS/HTML) | `addons/auraflix/` in Qt WebEngine | **Reused as is**, shown in WebView2 (already in Windows 10/11 - this PC has 159.0) |
| Film playback | `mpv.exe`, driven over its JSON IPC pipe | **Same `mpv.exe`**, same IPC commands |
| Window, start-up, fullscreen, F11 | `main.py` (PyQt6) | Tauri window (Rust) |
| Page <-> app bridge (`auraflix` object, 28 slots / signals) | QWebChannel (`auraflix_bridge.py`) | Tauri commands + events. `bridge.js` gets a third backend, `TauriBridge`, beside `QtBridge` and `DevBridge` - no other JS changes |
| Everything else in Python (~7,600 lines) | see section 3 | rewritten in Rust, or moved into the page where it fits better |

Download today if packaged: ~250 MB (Qt WebEngine) + 122 MB (mpv). Rust: ~10-15 MB + mpv (mpv can be trimmed to
~40-60 MB by dropping its docs / installer / updater folders).

---

## 2. Tools to install first (one-off, ~15 minutes)

None of these are on this PC yet:

1. **Visual Studio Build Tools 2022** - workload "Desktop development with C++" (Rust needs its linker).
2. **Rust** via `rustup` (stable, `x86_64-pc-windows-msvc`).
3. **Tauri CLI**: `cargo install tauri-cli --version "^2"`.
4. Node.js is **not** needed: the page is plain HTML/JS with no bundler, Tauri serves the folder directly.

---

## 3. Python module -> Rust, one by one

| Python (lines) | What it does | Rust plan | Crates |
|---|---|---|---|
| `main.py` (1,302) | window, fullscreen, cursor auto-hide, start-up flags, quit | Tauri `main.rs`: one fullscreen undecorated black window, `--windowed` / `--show-cursor` flags, F11, cursor hide after idle | `tauri` |
| `main.py` gamepad block | XInput / pygame polling, key repeat, sends DOM key events to the page, hands presses to the player while a film plays | Native polling thread (needed: while mpv is in front the page has no focus, so the browser's Gamepad API would stop). Emits `pad` events to the page (a 20-line JS shim turns them into the same KeyboardEvents `spatial-nav.js` already reads) or to the player session | `gilrs` (XInput + Windows.Gaming.Input), `windows` for XInput fallback |
| `main.py` PS5 keyboard (`KEYBOARD_HTML`, `PS5KeyboardDialog`) | on-screen keyboard for typing with a pad | **Moved into the page** as an overlay layer (the keyboard is already HTML - reuse it). `requestText` / `requestTextLive` then resolve inside JS; no native dialog at all. Removes a whole window and its focus problems | - |
| `auraflix_bridge.py` (1,145) | session + profiles store, token sealing, device id, bridge slots | `store.rs`: same JSON files in `%LOCALAPPDATA%\HyllFlix`, tokens sealed with **Windows DPAPI using the same entropy and description**, so existing sign-ins carry over with no re-login | `windows` (Security_Cryptography), `serde_json`, `uuid` |
| `auraflix_player.py` (1,584) | finds mpv, builds its command line, IPC over a named pipe, Jellyfin progress reports from a background thread, Up Next roll-over | `player/mod.rs`: same argv builder, IPC client on `\\.\pipe\...`, reporter thread (`/Sessions/Playing`, `/Progress`, `/Stopped`). VLC support dropped unless wanted (MPV is bundled) | `tokio` (named pipes), `serde_json`, `ureq` or `reqwest` |
| `player_hud.py` (596) | console HUD over mpv drawn as ASS vector strings | `player/hud.rs`: straight port - it is string building and maths, no UI toolkit | - |
| `skip_segments.py` (216) | Skip Intro pill (ASS) | `player/skip.rs`, straight port | - |
| `stillwatching.py` (415 incl. card) | "Are you still watching?" logic + ASS fallback card | `player/still.rs`, straight port | - |
| `upnext_card.py` (415) | Up Next / Still Watching cards painted with Qt (frosted blur + episode still) and given to mpv as a raw BGRA image | Phase A: use the ASS fallback cards that already exist. Phase B: paint the frosted card in Rust | Phase B: `tiny-skia`, `cosmic-text`, `image` |
| `controller_glyphs.py` (733) | detects PlayStation / Xbox / Nintendo pads by USB vendor id, glyph SVGs for the page and ASS glyphs for the HUD | `glyphs.rs`: vendor id from `gilrs` / HID, the ASS glyph maths ported; the page's `glyphs.js` is already JS | `hidapi` (optional) |
| `aura_voice.py` (512) | voice search through Windows' speech recognizer in a hidden PowerShell | `voice.rs`: start the **same PowerShell script** from Rust and relay its JSON lines. WebView2 has no working Web Speech API, so this stays native | `std::process` |
| `aura_perf.py` (497) | Chromium speed flags, process priority (EcoQoS off), GPU-process restart on dual-GPU laptops | Flags -> Tauri `additionalBrowserArgs` (WebView2 accepts most of them). EcoQoS via `SetProcessInformation`. The GPU-process restart is not possible in WebView2 - test whether it is still needed | `windows` |
| `webview_cleanup.py` (207) | frees the page's memory when leaving the add-on | **Not needed** - there is no XMB to go back to any more | - |
| `aura_fade.py` (224) | black curtain between XMB and page | **Not needed** - the window starts black and the page fades itself in (already does) | - |

---

## 4. Phases

Each phase ends with something that runs. Rough effort in focused sessions.

### Phase 0 - Set-up (1 session)
- Install the tools from section 2.
- `hyllflix-rs/` with a Tauri 2 project; `frontendDist` points at a copy step of `addons/auraflix/` (the built single
  `index.html`).
- Window opens fullscreen, black, shows the page with `DevBridge` (localStorage + prompt). Sign-in works.
- **Check here:** does the flicker still happen in WebView2? (It draws differently from Qt WebEngine.)

**Phase 0 done 2026-12-22.** Build Tools 17.14 + Rust 1.100 installed, Tauri 2.13. `hyllflix-rs/` builds with plain
`cargo build` (no Tauri CLI or Node needed until the installer in Phase 5). Against the mock server: all 16 scripts load,
sign-in, Who's Watching, home (14 rows), Films, TV Shows and Back all work in WebView2; the sign-in survives a restart.
Found: a second copy started while one is running (or while its WebView2 processes are still closing) fails with
"The requested resource is in use" -> add `tauri-plugin-single-instance` in Phase 1 (focus the running window instead).

### Phase 1 - Bridge and storage (1-2 sessions)
- `TauriBridge` in `bridge.js` (picked when `window.__TAURI__` exists).
- Commands: `deviceInfo`, `load/save/clearSession`, `load/saveProfiles`, `log`, `exit`, `revealUi`.
- Single instance (`tauri-plugin-single-instance`): opening HyllFlix again focuses the running window.
- DPAPI token sealing compatible with today's files; existing sign-in and profiles load without logging in again.

**Phase 1 done 2026-12-22.** `src/store.rs` (sign-in + profiles, DPAPI with Python's entropy), `src/log.rs`
(`hyllflix.log` in the data folder), single instance, commands `device_info`, `load/save/clear_session`,
`load/save_profiles`, `log_line`, `booted`, `exit_app`; `TauriBridge` in `bridge.js` uses them. On first run the Python
version's `auraflix_session.json` is copied in (env `HYLLFLIX_IMPORT_FROM`, `%LOCALAPPDATA%\HyllFlix`, or the Python
folder above the exe) - device id included, so Jellyfin sees one device. Tested with the mock: Python-sealed tokens open
in Rust and sign in, Python reads Rust-written files, sign-out keeps the server, a second copy hands over, Exit quits.
Test data folder: env `HYLLFLIX_DATA_DIR`. `revealUi` was not needed (no fade curtain in Rust).

### Phase 2 - Controller (1-2 sessions)
- Native gamepad thread -> page key events (D-pad, A/B/X/Y, L1/R1, L2/R2, Start/Options), key repeat as today.
- Controller brand detection -> `glyphs.js` theme (PS / Xbox / Nintendo), the Settings choice and the Nintendo swap.
- On-screen keyboard moved into the page; `requestText` / `requestTextLive` work for sign-in, PIN and Search.
- Screensaver `poke()` on any pad input (today `note_activity`).

**Phase 2 done 2026-12-22.** `src/pad.rs`: gilrs (Windows.Gaming.Input - Xbox, PlayStation, Nintendo pads) polled
every 16 ms, Python's PadTranslator rules ported (deadzone + hysteresis, repeat timings, suppress on focus return,
Nintendo swap) with 6 unit tests (`cargo test`); actions reach the page as `__hyllPad(action)` (bridge.js), icons as
`__hyllGlyphs(state)` + `controller` in device_info, from the vendor id (054c PS, 057e Nintendo) or
`hyllflix_settings.json` in the data folder. Pad input only while the window has focus. `js/osk.js`: the on-screen
keyboard inside the page (Python's layout and controls); TauriBridge askText / askTextLive / textOpen use it and
`native` is true, so fields open it. Tested against the mock by calling `__hyllPad` the way pad.rs does: server address,
profile password, live Search, home / Films navigation, exit box, icons, screensaver wake. Not yet tried with a real
controller in hand. Test windows: `HYLLFLIX_TEST_POS=x,y` (debug builds) opens them off-screen,
`HYLLFLIX_IMPORT_FROM=none` starts with no sign-ins.
Fixed after trying a real Xbox One pad: WGI saw it connected but delivered no input (it only reports input to the
process owning the focused window - inside Tauri that is WebView2's browser process). Xbox-style pads are now read with
XInput (any focus), merged with gilrs; "in front" is decided by GetForegroundWindow (HyllFlix's window, anything it owns,
or this process), not Tauri's is_focused(), and the window takes the focus on start. Confirmed working by the user.
To do before sharing: PlayStation / Nintendo pads still depend on WGI and will likely hit the same wall - read them as
raw HID (hidapi: DualSense / DS4 / Switch Pro reports) or through SDL. For Phase 3, XInput already works behind mpv.

### Phase 3 - Playback (2-3 sessions)
- `play`, `stopPlayback`, `playerInfo`, `setUpNext`, `playbackState` events.
- mpv launched with today's arguments (`auraflix_player.json` still read), IPC pipe, progress reports to Jellyfin.
- Pad presses go to the player while a film plays.
- Console HUD, Skip Intro, Up Next (ASS card), Are You Still Watching (ASS card) ported.
- Resume position, audio / subtitle choice, passthrough settings as today.

**Phase 3 done 2026-12-22.** `src/player/`: `mod.rs` (settings in the data folder's auraflix_player.json, brought
over from the Python folder once; finds mpv in auradeck_players\mpv beside / above the exe, then PATH / Program Files;
same mpv command line; session thread; Jellyfin Playing / Progress / Stopped from a reporter thread with ureq + Windows
TLS; Up Next into the next episode in the same window; "Windows blocked mpv.exe" message; HyllFlix back in front after),
`ipc.rs` (named pipe), `hud.rs` (console controls + Audio & Subtitles), `skip.rs` (Skip Intro), `still.rs` (Are you
still watching?), `ass.rs` (drawing + controller glyphs). The page uses it through TauriBridge play / stopPlayback /
setUpNext / playerInfo, states via `window.__hyllPlayback`. While a film plays every controller press goes to mpv.
Exit during a film stops mpv and sends the position first. Release profile now panic = "unwind" (a player bug must not
take HyllFlix down); exe 7.8 MB. Up Next and Still Watching cards are the ASS versions (the frosted Qt cards are Phase 4).
Tested against the mock with a generated test video (`HYLLFLIX_MOCK_VIDEO` streams it, Range supported): play, progress
reports, controls, Back to stop, Skip Intro, Up Next countdown + auto advance + Play Now, Still Watching, Stop from the
page, Exit mid-film. Fixed on the way: the next episode started paused (mpv pauses itself at the end of a file).
Confirmed by the user on their own server with their controller (2026-12-22).

### Phase 4 - Voice search and polish (1-2 sessions)
- Voice search through the PowerShell recognizer.
- Frosted Up Next / Still Watching cards painted in Rust (optional - the ASS cards work).
- Speed flags, EcoQoS, cursor auto-hide, F11, logging to `%LOCALAPPDATA%\HyllFlix\logs`.

**Done (voice + cards).** `voice.rs` runs the Python version's System.Speech script (`voice.ps1`, unchanged) in a hidden
PowerShell: warm-up when Search opens, library titles as a grammar, live partial text, stop, one listen at a time;
events reach the page as `window.__hyllVoice(reqId, event)`. `player/card.rs` paints the frosted Up Next and Still
Watching cards (tiny-skia + fontdue with Windows' Segoe UI, `image` for the episode still) and hands them to MPV with
`overlay-add`; a blurred `screenshot-to-file` of the window is the glass. The ASS cards stay as the fallback
(`"frosted_cards": false`, or no Segoe UI). Release paints both cards in ~0.2 s; exe 9.3 MB. Test windows now never
take the foreground (WS_EX_NOACTIVATE, focus handed back) and never read the controller. Tested against the mock: voice
listen / stop / listen again, the live cards (frosted glass, episode still, Xbox buttons, countdown bar), moving and
answering Still Watching, clean exit (no mpv, PowerShell or temp files left). Not done yet: the speed flags / EcoQoS /
cursor / F11 / logs-folder line above. Voice and cards confirmed by the user (2026-12-22).

**Done (polish).** `perf.rs`: aura_perf.py's WebView2 flags (GPU rasterisation, zero-copy, no renderer backgrounding /
timer throttling / occlusion tracking, no GPU-process crash limit; Tauri's own `--disable-features` kept, and
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` folded in so both apply) and EcoQoS power throttling switched off for HyllFlix
and every WebView2 process under it (re-checked every 15 s). `--disable-gpu-sandbox` left out on purpose: not worth
weakening the sandbox in a build people download. The page gets an init script: console-style mouse pointer (hidden
from the start, a real mouse shows it, 2.5 s idle or any key / controller press hides it; `--show-cursor` keeps it) and
F11 (fullscreen without a border <-> 1600x900 window with a title bar). Logs: `<data folder>\logs\hyllflix.log` and
`hyllflix_mpv.log` (earlier loose logs moved in on first start). The data folder stays Tauri's
`%LOCALAPPDATA%\app.hyllflix.desktop` rather than `%LOCALAPPDATA%\HyllFlix`, so the logs sit with everything else.
Tested in a test copy: flags on WebView2's command line, 8 processes unthrottled, the pointer rules with real input
events, F11 reaching the app (test copies log it but never resize), old logs moved. **Phase 4 complete** - confirmed
by the user (2026-12-22).
Follow-up: the pointer stayed on screen when the mouse sat still - WebView2 only redraws the Windows pointer on a mouse
move, so the page's `cursor: none` never showed. `cursor.rs` now hides the Windows pointer itself (SetCursor(NULL) on
the window's thread, shared with WebView2's child window) after 2.5 s without movement while it is over HyllFlix, or at
once after a controller press; never over other windows. Checked on the real screen: arrow showing over HyllFlix at
start, hidden ~1 s later and stayed hidden. Confirmed by the user (2026-12-22).

### Phase 5 - Ready to share (1-2 sessions)
- Installer: Tauri NSIS installer (per-user, no admin), bundles `mpv` (trimmed) beside the exe.
- Auto-update: Tauri updater plugin + a signed `latest.json` on GitHub Releases.
- Code signing (see section 6).
- First-run: no server details or personal files in the package (`dev/make_release.py` already strips them - port the
  list: `auraflix_session.json`, `hyllflix_settings.json`, logs).
- Licences file: HyllFlix licence, mpv's GPL notice + source link, crate licences (`cargo about`).

**Total: roughly 8-12 sessions.** Phases 0-3 give a version that fully replaces Python for everyday use.

---

## 5. Test checklist (every phase, against the mock and the real server)

- Sign in, Who's Watching, PIN, Kids profile, parental blocks.
- Home rails, Films (genres, sort, paging), TV Shows, Collections / Hub, Search (typed + voice), details, seasons.
- Play, resume, scrub, skip intro, Up Next, Still Watching, stop -> back on the right details card, watched ticks.
- Controller: every button, key repeat, PlayStation / Xbox / Nintendo glyphs, controller unplugged / replugged.
- Screensaver: starts after the set time, wakes on pad, Enter opens details.
- Memory after an hour of browsing (today's log shows a renderer reaching 5 GB in long sessions - watch WebView2).
- Dual-GPU: start and stop films repeatedly; no flicker, no slow-down afterwards.
- `dev/mock_jellyfin.py` keeps working as the test server (no change needed).

---

## 6. Decisions to make before sharing publicly

- **Name and look.** "HyllFlix" with a red wordmark is close to Netflix's branding; fine privately, worth changing or
  checking before a public release.
- **Code signing.** Without it Windows shows "Windows protected your PC" on download. Options: Microsoft Trusted
  Signing (Azure, low monthly cost) or an OV code-signing certificate. Needed for any language, not only Rust.
- **Licence for HyllFlix itself** (MIT, GPL, closed). Tauri (MIT/Apache) allows any. mpv is shipped as a separate
  program under the GPL: include its licence and a link to its source.
- **Where downloads live.** GitHub Releases is free and works with the Tauri updater.
- **VLC support.** Today the player can fall back to VLC; the Rust version can drop it since mpv is bundled.

---

## 7. Risks

| Risk | What to do |
|---|---|
| WebView2 renders a few CSS details differently from Qt WebEngine | Both are Chromium; check every screen in Phase 0 |
| Gamepad focus: mpv in front, page behind | Native polling (not the browser Gamepad API), routed by who is in front - same as today |
| DPAPI compatibility with existing sign-ins | Test with a copy of today's `auraflix_session.json` in Phase 1; worst case the user signs in once more |
| Frosted Up Next card needs image painting | ASS fallback cards first; painted cards later |
| Voice recognizer needs an English speech pack in Windows | Same as today; the page already shows a clear message when it is missing |
