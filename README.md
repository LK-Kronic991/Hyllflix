# HyllFlix

Your Jellyfin library, Netflix-style: a fullscreen Windows app for the TV, made for a controller, with every format
playing in mpv.

![HyllFlix home screen](docs/screenshots/home.jpg)

## Features

- **Made for the sofa:** fullscreen, driven by an Xbox, PlayStation or Nintendo controller, with keyboard and mouse
  too. The mouse pointer hides itself when you're not using it.
- **Netflix-style home:** a big featured title, Continue Watching, Next Up, My List and rows from your library.
- **Films and TV Shows screens:** everything on your server, by category, sorted the way you like.
- **Collections:** your film collections and franchises, each with its own page.
- **Details at a glance:** rating, runtime, quality, cast and crew, and a **Trailer** button.
- **Plays everything:** mpv plays every format your server has, with your Jellyfin audio and subtitle choices.
- **Skip Intro and Up Next:** skip the opening and roll straight into the next episode (Skip Intro needs your server
  to mark intros, for example with the Intro Skipper plugin).
- **Are you still watching?** pauses after a long run of episodes, so it doesn't play all night.
- **Who's Watching?** profiles for everyone on your server, with optional auto sign-in.
- **Parental controls:** a PIN and a rating limit.
- **Voice search,** using Windows' own speech recognizer, plus an on-screen keyboard.
- **Poster screensaver:** after a few minutes idle, it cycles through posters from your library.
- **Finds your server:** lists the Jellyfin servers on your home network, and reconnects by itself if your server
  gets a new address.
- **Keeps itself up to date:** a new version is one press away in **Settings → Updates**, and a "What's new" card
  shows after each update.

| | |
|---|---|
| ![Films](docs/screenshots/films.jpg) | ![TV Shows](docs/screenshots/shows.jpg) |
| ![Details](docs/screenshots/details.jpg) | ![Screensaver](docs/screenshots/screensaver.jpg) |

## Install

You need Windows 10 or 11 (64-bit) and a [Jellyfin](https://jellyfin.org) server.

1. Download `HyllFlix_<version>_x64-setup.exe` from [Releases](../../releases/latest).
2. Run it. No admin rights are needed. Windows may show **"Windows protected your PC"**, because HyllFlix is new and
   not yet code-signed: choose **More info**, then **Run anyway**.
3. Pick your server from the list, or type its address, then sign in.

HyllFlix keeps itself up to date: **Settings → Updates**.

**Server in Docker?** It only answers the network search when UDP port 7359 is published
(`-p 7359:7359/udp`, or `- "7359:7359/udp"` under `ports:` in docker-compose). Without it, type the server's address
instead, and HyllFlix can't follow the server to a new address by itself.

Your Jellyfin sign-in stays on your PC, in `%LOCALAPPDATA%\app.hyllflix.desktop`, with tokens sealed by Windows.
HyllFlix never keeps your password.

## Controls

Xbox, PlayStation and Nintendo controllers, keyboard, or mouse. F11 switches between fullscreen and a window.

| Controller | Keyboard | Does |
|---|---|---|
| D-pad / left stick | Arrow keys | Move |
| A (✕ on PlayStation) | Enter | Select |
| B (○) | Escape | Back |
| Y (△) | | Add to / remove from My List |
| X (□) | | Voice search |

## Help and feedback

**Settings → Help & Feedback** opens a new problem report in your browser and copies your PC's details, ready to
paste in. HyllFlix's logs leave out your server's address and your sign-in.

## Building it yourself

You need [Rust](https://rustup.rs), Python 3 (for the page build) and `cargo install tauri-cli`.

1. Put mpv in `auradeck_players\mpv\` (`mpv.exe`, `d3dcompiler_43.dll`, `fonts.conf`).
2. `python dev/build_single.py` builds `addons/auraflix/index.html` from its sources.
3. `cd hyllflix-rs/src-tauri` then `cargo run -- --windowed`.

`dev/release.ps1` builds the signed installer and `latest.json` for the updater (it needs the update signing key,
which is not in this repository). More detail: `hyllflix-rs/README.md` and `RUST_PORT_PLAN.md`.

## Licence

HyllFlix is released under the [MIT licence](LICENSE).

The installer includes [mpv](https://mpv.io) (GPLv2+, with FFmpeg); see
`hyllflix-rs/src-tauri/licenses/MPV-NOTICE.txt` for where to get its source.

HyllFlix is not made by or affiliated with the Jellyfin project. The screenshots show film artwork from the author's
own library, for illustration.
