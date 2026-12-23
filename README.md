# HyllFlix

Your Jellyfin library, Netflix-style: a fullscreen Windows app for the TV, made for a controller, with every format
playing in mpv.

## Install

Download `HyllFlix_<version>_x64-setup.exe` from [Releases](../../releases/latest) and run it. No admin rights are
needed. HyllFlix keeps itself up to date: **Settings → Updates**.

The sign-in screen lists the Jellyfin servers on your home network: pick yours with the controller. Not listed?
Type its address instead. Servers in **Docker** only answer this search when UDP port 7359 is published
(`-p 7359:7359/udp`, or `- "7359:7359/udp"` under `ports:` in docker-compose).

Your Jellyfin sign-in stays on your PC, in `%LOCALAPPDATA%\app.hyllflix.desktop`, with tokens sealed by Windows.

## Controls

Xbox, PlayStation and Nintendo controllers, keyboard, or mouse. F11 switches between fullscreen and a window.
Voice search uses Windows' own speech recognizer.

## Building it yourself

You need [Rust](https://rustup.rs), Python 3 (for the page build) and `cargo install tauri-cli`.

1. Put mpv in `auradeck_players\mpv\` (`mpv.exe`, `d3dcompiler_43.dll`, `fonts.conf`).
2. `python dev/build_single.py` builds `addons/auraflix/index.html` from its sources.
3. `cd hyllflix-rs/src-tauri` then `cargo run -- --windowed`.

`dev/release.ps1` builds the signed installer and `latest.json` for the updater (it needs the update signing key,
which is not in this repository). More detail: `hyllflix-rs/README.md` and `RUST_PORT_PLAN.md`.

## Licences

The installer includes [mpv](https://mpv.io) (GPLv2+, with FFmpeg); see
`hyllflix-rs/src-tauri/licenses/MPV-NOTICE.txt` for where to get its source.

<img width="648" height="389" alt="Hyllflix-dash" src="https://github.com/user-attachments/assets/eaf016c4-8962-4c7f-beb6-b1276e8d9480" />

