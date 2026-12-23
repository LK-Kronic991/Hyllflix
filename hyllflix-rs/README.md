# HyllFlix in Rust (Tauri)

The Rust version of HyllFlix, built alongside the Python one. The plan and phases are in `../RUST_PORT_PLAN.md`.

The page is not copied: the exe embeds `../addons/auraflix/` at build time (run `dev/build_single.py` first after
changing the page).

    cd hyllflix-rs/src-tauri
    cargo run                       # debug build, fullscreen
    cargo run -- --windowed         # in a window (F11 switches; --show-cursor keeps the mouse pointer)
    cargo build --release           # target/release/hyllflix.exe

Data folder: `%LOCALAPPDATA%\app.hyllflix.desktop` - `auraflix_session.json` (sign-ins, tokens sealed by Windows,
same format as the Python version) and `logs\hyllflix.log` (MPV's log beside it). First run copies the Python version's sign-ins in.

Test switches, debug builds only (real releases ignore them, and clear WebView2's own `WEBVIEW2_*` variables): `HYLLFLIX_DATA_DIR` (another data folder), `HYLLFLIX_IMPORT_FROM` (where to import from, or `none`), `HYLLFLIX_UPDATE_URL`, `HYLLFLIX_TEST_POS`, `HYLLFLIX_TEST_NOTES`, `HYLLFLIX_DISCOVERY_TARGET`, `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` (the DevTools port).

Status: Phases 0-3 done - window, page, sign-in storage, log, single instance, Exit, controller (Xbox / PlayStation /
Nintendo, button icons), the on-screen keyboard, and playback in MPV (controls, Skip Intro, Up Next, Are you still
watching?, Jellyfin progress). Phase 4: voice search (Windows' own recognizer) and the frosted Up Next / Still
Watching cards, speed flags, no power throttling, console-style mouse pointer, F11, logs in `<data folder>\logs`.
Not yet: installer / updater (Phase 5).

Tests: `cargo test` (controller rules, player controls, Skip Intro, Still Watching, mpv command line, voice script, both cards;
`HYLLFLIX_CARD_PNG=<folder>` saves the painted cards as PNG to look at). Debug builds: `HYLLFLIX_TEST_POS=-4000,-4000` opens the window off-screen,
`HYLLFLIX_IMPORT_FROM=none` starts without importing sign-ins.
