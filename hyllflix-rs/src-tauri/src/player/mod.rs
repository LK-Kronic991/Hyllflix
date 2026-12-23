//! Playback in MPV (port of auraflix_player.py + the playback half of auraflix_bridge.py).
//!
//!   * MPV plays Jellyfin's original file (direct play) in its own borderless fullscreen window, on top of HyllFlix.
//!   * A session thread drives it over JSON IPC: the console controls (hud.rs), Skip Intro (skip.rs), the Up Next
//!     countdown into the next episode in the same window, "Are you still watching?" (still.rs).
//!   * Jellyfin hears Playing / Progress (every 10 s, and at once on pause / seek) / Stopped from a reporter thread.
//!   * The controller goes to the session while it runs (pad.rs asks `Player::pad`), whatever window is in front.
//!   * The page hears every state through `window.__hyllPlayback(state)`: launching -> playing / paused ->
//!     [upnext / next / skipped / stillwatching] -> ended | error.
//! Settings: auraflix_player.json in the data folder (brought over from the Python HyllFlix the first time).

pub mod ass;
mod hud;
mod ipc;
mod card;
mod skip;
mod still;

use crate::pad::PadShared;
use hud::{Fx, Hud, Row, St};
use ipc::{Ipc, E, R};
use serde_json::{json, Value};
use skip::Skip;
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use card::Painter;
use still::Still;
use tauri::{AppHandle, Manager};

const TICKS: f64 = 10_000_000.0;
const LAUNCH_TIMEOUT: f64 = 90.0;
const UPNEXT_INPUT_GRACE: f64 = 1.0;
const UPNEXT_OVERLAY: i64 = 7;
const CONFIG_FILE: &str = "auraflix_player.json";
const MPV_LOG: &str = "hyllflix_mpv.log";

fn log(msg: &str) {
    crate::log::line(&format!("[player] {msg}"));
}

fn defaults() -> Value {
    json!({
        "player": "auto", "mpv_path": "", "vlc_path": "", "exclusive_fullscreen": false, "hwdec": "auto-safe",
        "audio_passthrough": [], "hide_launcher": false, "progress_interval": 10, "seek_short": 10, "seek_long": 60,
        "up_next": true, "console_hud": true, "skip_segments": true, "up_next_seconds": 10, "mpv_gpu": "match_launcher",
        "extra_mpv_args": [], "extra_vlc_args": []
    })
}

// ----------------------------------------------------------------------------- the public side
pub enum Msg {
    Pad(String),
    UpNext(Option<Value>),
    Stop,
}

struct Live {
    tx: Sender<Msg>,
    alive: Arc<AtomicBool>,
}

pub struct Player {
    data_dir: PathBuf,
    pad: Arc<PadShared>,
    app: OnceLock<AppHandle>,
    current: Mutex<Option<Live>>,
}

impl Player {
    pub fn new(data_dir: &Path, pad: Arc<PadShared>) -> Arc<Player> {
        Arc::new(Player { data_dir: data_dir.to_path_buf(), pad, app: OnceLock::new(), current: Mutex::new(None) })
    }

    pub fn set_app(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }

    fn config_path(&self) -> PathBuf {
        self.data_dir.join(CONFIG_FILE)
    }

    /// auraflix_player.json merged over the defaults. Missing: brought over from the Python HyllFlix, else written
    /// with the defaults so the options can be found.
    pub fn load_config(&self) -> Value {
        let path = self.config_path();
        if !path.exists() {
            if let Some(src) = python_app_dir().map(|d| d.join(CONFIG_FILE)).filter(|p| p.is_file()) {
                if std::fs::copy(&src, &path).is_ok() {
                    log(&format!("player settings brought over from {}", src.display()));
                }
            }
        }
        let mut cfg = defaults();
        match std::fs::read_to_string(&path) {
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(Value::Object(user)) => {
                    let base = cfg.as_object_mut().unwrap();
                    for (k, v) in user {
                        if base.contains_key(&k) {
                            base.insert(k, v);
                        }
                    }
                }
                _ => log(&format!("could not read {} - using the defaults", path.display())),
            },
            Err(_) => {
                let mut d = defaults();
                d["config_version"] = json!(2);
                let _ = std::fs::write(&path, serde_json::to_string_pretty(&d).unwrap_or_default());
            }
        }
        cfg
    }

    pub fn info(&self) -> Value {
        let cfg = self.load_config();
        let players: Vec<Value> = find_mpv(&cfg).map(|p| json!(["mpv", p.to_string_lossy()])).into_iter().collect();
        json!({"players": players, "config": cfg})
    }

    /// Whether mpv can be found (Help & Feedback's details).
    pub fn mpv_found(&self) -> bool {
        find_mpv(&self.load_config()).is_some()
    }

    pub fn active(&self) -> bool {
        self.current.lock().unwrap().as_ref().is_some_and(|l| l.alive.load(Ordering::Relaxed))
    }

    /// A controller press while something plays: true if the player took it.
    pub fn pad(&self, action: &str) -> bool {
        let cur = self.current.lock().unwrap();
        match cur.as_ref() {
            Some(l) if l.alive.load(Ordering::Relaxed) => l.tx.send(Msg::Pad(action.to_string())).is_ok(),
            _ => false,
        }
    }

    pub fn stop(&self) {
        if let Some(l) = self.current.lock().unwrap().as_ref() {
            let _ = l.tx.send(Msg::Stop);
        }
    }

    pub fn set_up_next(&self, req: Option<Value>) {
        if let Some(l) = self.current.lock().unwrap().as_ref() {
            let _ = l.tx.send(Msg::UpNext(req));
        }
    }

    /// Start playing `req` (the page's play payload). `session`: the signed-in session (server URL + token).
    pub fn play(&self, req: Value, session: Value, device_id: String, device_name: String) -> Value {
        if req.get("itemId").and_then(|v| v.as_str()).unwrap_or("").is_empty()
            || req.get("streamUrl").and_then(|v| v.as_str()).unwrap_or("").is_empty()
        {
            return json!({"ok": false, "error": "bad_request", "message": "itemId and streamUrl are required"});
        }
        if self.active() {
            return json!({"ok": false, "error": "busy", "message": "Something is already playing."});
        }
        let server = session.get("serverUrl").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let token = session.get("accessToken").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if server.is_empty() || token.is_empty() {
            return json!({"ok": false, "error": "not_signed_in", "message": "Sign in again to play."});
        }
        let Some(app) = self.app.get().cloned() else {
            return json!({"ok": false, "error": "launch_failed", "message": "HyllFlix is still starting."});
        };
        let cfg = self.load_config();
        let Some(exe) = find_mpv(&cfg) else {
            return json!({"ok": false, "error": "no_player",
                          "message": "Install MPV, or put mpv.exe in auradeck_players\\mpv\\ beside HyllFlix."});
        };
        let tag = uuid::Uuid::new_v4().simple().to_string();
        let ipc_path = format!(r"\\.\pipe\hyllflix-mpv-{}", &tag[..12]);
        let log_path = crate::log::dir().unwrap_or_else(|| self.data_dir.clone()).join(MPV_LOG);
        let argv = build_argv(&req, &cfg, &ipc_path, &log_path, mpv_version(&exe));
        let shown: Vec<String> = argv
            .iter()
            .map(|a| if a.contains("api_key=") || a.contains("ApiKey=") { format!("{}?<token hidden>", a.split('?').next().unwrap_or("")) } else { a.clone() })
            .collect();
        log(&format!("launching mpv: {} {}", exe.display(), shown.join(" ")));
        let mut cmd = Command::new(&exe);
        cmd.args(&argv).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        if let Some(dir) = exe.parent() {
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flash
        }
        let child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                log(&format!("could not start {}: {e}", exe.display()));
                if let Some(reason) = block_reason(&e) {
                    return blocked_message(&exe, reason, &e);
                }
                return json!({"ok": false, "error": "launch_failed", "message": format!("Could not start MPV: {e}")});
            }
        };
        let (tx, rx) = channel();
        let alive = Arc::new(AtomicBool::new(true));
        let reporter = Reporter::new(&server, &token, &device_id, &device_name);
        let s = Session::new(req, cfg, reporter, rx, app.clone(), self.pad.clone(), log_path);
        s.emit(json!({"state": "launching", "itemId": s.item_id(), "player": "mpv"}));
        let flag = alive.clone();
        let spawned = std::thread::Builder::new().name("hyllflix-playback".into()).spawn(move || {
            s.run(child, &ipc_path);
            flag.store(false, Ordering::Relaxed);
        });
        if let Err(e) = spawned {
            return json!({"ok": false, "error": "launch_failed", "message": format!("Could not start the playback thread: {e}")});
        }
        *self.current.lock().unwrap() = Some(Live { tx, alive });
        json!({"ok": true, "player": "mpv"})
    }
}

/// The Python HyllFlix's folder (an ancestor of this exe holding main.py), for its settings.
fn python_app_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    exe.ancestors().skip(1).take(7).find(|d| d.join("main.py").is_file()).map(Path::to_path_buf)
}

fn find_mpv(cfg: &Value) -> Option<PathBuf> {
    let own = cfg.get("mpv_path").and_then(|v| v.as_str()).unwrap_or("");
    if !own.is_empty() && Path::new(own).is_file() {
        return Some(PathBuf::from(own));
    }
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        // beside HyllFlix (the shared build), or up the folders in a development checkout
        for d in exe.ancestors().skip(1).take(7) {
            cands.push(d.join("auradeck_players").join("mpv").join("mpv.exe"));
            cands.push(d.join("mpv").join("mpv.exe"));
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&path) {
            cands.push(d.join("mpv.exe"));
        }
    }
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    if let Some(p) = env("ProgramFiles") {
        cands.push(p.join("mpv").join("mpv.exe"));
    }
    if let Some(p) = env("LOCALAPPDATA") {
        cands.push(p.join("Programs").join("mpv").join("mpv.exe"));
    }
    if let Some(p) = env("USERPROFILE") {
        cands.push(p.join("scoop").join("apps").join("mpv").join("current").join("mpv.exe"));
    }
    if let Some(p) = env("ProgramData") {
        cands.push(p.join("chocolatey").join("bin").join("mpv.exe"));
    }
    cands.into_iter().find(|p| p.is_file())
}

fn mpv_version(exe: &Path) -> Option<(u32, u32)> {
    let mut cmd = Command::new(exe);
    cmd.args(["--no-config", "--version"]).stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let i = text.find("mpv ")?;
    let rest = text[i + 4..].trim_start_matches('v');
    let mut it = rest.split(|c: char| !c.is_ascii_digit()).filter(|s| !s.is_empty());
    Some((it.next()?.parse().ok()?, it.next()?.parse().ok()?))
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("")
}

fn f(v: &Value, k: &str) -> f64 {
    v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0)
}

fn build_argv(req: &Value, cfg: &Value, ipc_path: &str, log_path: &Path, version: Option<(u32, u32)>) -> Vec<String> {
    let start = f(req, "startTicks") / TICKS;
    let mut title = if s(req, "title").is_empty() { "HyllFlix".to_string() } else { s(req, "title").to_string() };
    if !s(req, "subtitle").is_empty() {
        title = format!("{title} - {}", s(req, "subtitle"));
    }
    let hwdec = if s(cfg, "hwdec").is_empty() { "auto-safe" } else { s(cfg, "hwdec") };
    let mut a: Vec<String> = [
        // borderless fullscreen from the first frame, black, on top
        "--fullscreen", "--force-window=immediate", "--ontop", "--no-border", "--window-maximized=no",
        "--keep-open=yes", "--terminal=no",              // end of file: HyllFlix decides (next episode / quit)
        "--idle=once",                                   // starts with no file: the film arrives over the pipe (below)
        "--input-gamepad=no",                            // HyllFlix owns the controller and sends commands over IPC
        "--save-position-on-quit=no", "--resume-playback=no", // Jellyfin is the one source of resume points
        "--cache=yes", "--network-timeout=60", "--stop-screensaver=yes",
        "--tls-verify=yes",                               // https servers must show a valid certificate (mpv: off by default)
    ]
    .iter()
    .map(|x| x.to_string())
    .collect();
    a.push(format!("--input-ipc-server={ipc_path}"));
    a.push(format!("--force-media-title={title}"));
    a.push(format!("--title=HyllFlix - {title}"));
    a.push(format!("--hwdec={hwdec}"));
    a.push(format!("--log-file={}", log_path.display()));
    match version {
        Some(v) if v >= (0, 38) => a.extend(["--background=color".into(), "--background-color=#000000".into()]),
        Some(_) => a.push("--background=#000000".into()),
        None => {}
    }
    if cfg.get("console_hud").and_then(|v| v.as_bool()).unwrap_or(true) {
        for x in ["--osc=no", "--osd-level=0", "--osd-bar=no", "--osd-on-seek=no", "--cursor-autohide=1500"] {
            a.push(x.into());
        }
    } else {
        a.push("--osd-level=1".into());
    }
    if start > 1.0 {
        a.push(format!("--start={start:.3}"));
    }
    if cfg.get("exclusive_fullscreen").and_then(|v| v.as_bool()).unwrap_or(false) {
        a.push("--d3d11-exclusive-fs=yes".into());
    }
    let gpu = s(cfg, "mpv_gpu").trim();
    // "match_launcher": WebView2 draws on Windows' default GPU, and so does MPV without --d3d11-adapter
    if !gpu.is_empty() && gpu != "match_launcher" && !gpu.eq_ignore_ascii_case("auto") {
        a.push(format!("--d3d11-adapter={gpu}"));
    }
    if let Some(list) = cfg.get("audio_passthrough").and_then(|v| v.as_array()).filter(|l| !l.is_empty()) {
        let codecs: Vec<&str> = list.iter().filter_map(|x| x.as_str()).collect();
        a.push(format!("--audio-spdif={}", codecs.join(",")));
    }
    if !s(req, "audioLang").is_empty() {
        a.push(format!("--alang={}", s(req, "audioLang")));
    }
    if !s(req, "subLang").is_empty() {
        a.push(format!("--slang={}", s(req, "subLang")));
    }
    match s(req, "subMode").to_lowercase().as_str() {
        "none" => a.push("--sid=no".into()),
        "always" => a.push("--subs-fallback=yes".into()),
        _ => {}
    }
    for x in cfg.get("extra_mpv_args").and_then(|v| v.as_array()).into_iter().flatten() {
        a.push(x.as_str().map(str::to_string).unwrap_or_else(|| x.to_string()));
    }
    // No film or subtitle address here: they carry the sign-in token, and any program on the PC can read another's
    // command line. run() hands them to mpv over its private pipe instead.
    a
}

fn block_reason(e: &std::io::Error) -> Option<&'static str> {
    match e.raw_os_error()? {
        4550..=4599 => Some("app_control"),
        1260 => Some("group_policy"),
        225 | 226 => Some("antivirus"),
        _ => None,
    }
}

/// On-screen explanation and fixes for an mpv.exe Windows refused to start.
fn blocked_message(exe: &Path, reason: &str, err: &std::io::Error) -> Value {
    let name = exe.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "mpv.exe".into());
    let folder = exe.parent().map(|p| p.display().to_string()).unwrap_or_default();
    let title = format!("Windows blocked {name}");
    let (message, steps): (String, Vec<String>) = match reason {
        "app_control" => (
            format!("Windows Application Control / Smart App Control stopped {name} from starting, so the video could not play."),
            vec![
                format!("Right-click {name} in {folder} \u{2192} Properties \u{2192} tick \u{201c}Unblock\u{201d} if it is shown \u{2192} OK."),
                "Windows Security \u{2192} App & browser control \u{2192} Smart App Control: while it is On it cannot make an exception for one program.".into(),
                format!("Windows Security \u{2192} Virus & threat protection \u{2192} Manage settings \u{2192} Exclusions \u{2192} Add an exclusion \u{2192} Folder \u{2192} {folder}."),
                format!("On a work or school PC, ask your IT department to allow {name}."),
            ],
        ),
        "group_policy" => (
            format!("A Windows policy (AppLocker / Software Restriction) stopped {name} from starting."),
            vec![format!("Ask whoever manages this PC to allow {name} in {folder}.")],
        ),
        _ => (
            format!("Windows Security (antivirus) stopped {name} from starting."),
            vec![
                format!("Windows Security \u{2192} Virus & threat protection \u{2192} Protection history: allow {name} if it is listed."),
                format!("Windows Security \u{2192} Virus & threat protection \u{2192} Manage settings \u{2192} Exclusions \u{2192} Add an exclusion \u{2192} Folder \u{2192} {folder}."),
            ],
        ),
    };
    log(&format!("{title} ({reason}, {err}): {message}"));
    json!({"ok": false, "error": "blocked", "title": title, "message": message, "steps": steps,
           "path": exe.display().to_string(), "reason": reason})
}

// ----------------------------------------------------------------------------- Jellyfin reporter
fn header_value(v: &str) -> String {
    let t: String = v.chars().map(|c| if matches!(c, '"' | ',' | '\\' | '\r' | '\n') { ' ' } else { c }).collect();
    let t = t.trim();
    if t.is_empty() { "Unknown".into() } else { t.to_string() }
}

struct Queue {
    items: VecDeque<(String, Value)>,
    closed: bool,
}

/// Sends playback reports from its own thread, so a slow server never stalls the player. Progress reports are
/// coalesced (only the newest waiting one is sent); start / stop are always sent, in order.
struct Reporter {
    auth: String,
    q: Arc<(Mutex<Queue>, Condvar)>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Reporter {
    fn new(server: &str, token: &str, device_id: &str, device_name: &str) -> Reporter {
        let base = server.trim_end_matches('/').to_string();
        let auth = format!(
            "MediaBrowser Client=\"HyllFlix\", Device=\"{}\", DeviceId=\"{}\", Version=\"{}\", Token=\"{}\"",
            header_value(device_name),
            header_value(device_id),
            crate::version(),
            header_value(token)
        );
        let q = Arc::new((Mutex::new(Queue { items: VecDeque::new(), closed: false }), Condvar::new()));
        let q2 = q.clone();
        let auth2 = auth.clone();
        let thread = std::thread::Builder::new()
            .name("hyllflix-reporter".into())
            .spawn(move || {
                let agent: ureq::Agent = ureq::Agent::config_builder()
                    .timeout_global(Some(Duration::from_secs(8)))
                    .http_status_as_error(false)
                    .tls_config(ureq::tls::TlsConfig::builder().provider(ureq::tls::TlsProvider::NativeTls).build())
                    .build()
                    .into();
                loop {
                    let (path, body) = {
                        let (lock, cv) = &*q2;
                        let mut g = lock.lock().unwrap();
                        while g.items.is_empty() && !g.closed {
                            g = cv.wait(g).unwrap();
                        }
                        match g.items.pop_front() {
                            Some(x) => x,
                            None => return,
                        }
                    };
                    let tries = if path.ends_with("Stopped") { 3 } else { 1 }; // the final position matters most
                    for attempt in 0..tries {
                        let res = agent
                            .post(&format!("{base}{path}"))
                            .header("Authorization", &auth2)
                            .header("Content-Type", "application/json")
                            .header("Accept", "application/json")
                            .send(body.to_string());
                        match res {
                            Ok(r) if r.status().is_success() => break,
                            Ok(r) => {
                                let code = r.status().as_u16();
                                log(&format!("report {path} -> HTTP {code}"));
                                if matches!(code, 400 | 401 | 403 | 404) {
                                    break;
                                }
                            }
                            Err(e) => log(&format!("report {path} failed: {e}")),
                        }
                        std::thread::sleep(Duration::from_millis(800 * (attempt + 1)));
                    }
                }
            })
            .ok();
        Reporter { auth, q, thread }
    }

    fn push(&self, path: &str, body: Value, coalesce: bool) {
        let (lock, cv) = &*self.q;
        let mut g = lock.lock().unwrap();
        if coalesce {
            g.items.retain(|(p, _)| p != path);
        }
        g.items.push_back((path.to_string(), body));
        cv.notify_one();
    }

    fn body(info: &Info, ticks: f64, paused: bool, event: Option<&str>, stopped: bool) -> Value {
        let mut b = json!({
            "ItemId": info.item_id,
            "MediaSourceId": if info.media_source_id.is_empty() { &info.item_id } else { &info.media_source_id },
            "PlaySessionId": if info.play_session_id.is_empty() { Value::Null } else { json!(info.play_session_id) },
            "PositionTicks": ticks.max(0.0) as i64,
        });
        if !stopped {
            let m = b.as_object_mut().unwrap();
            m.insert("IsPaused".into(), json!(paused));
            m.insert("IsMuted".into(), json!(false));
            m.insert("CanSeek".into(), json!(true));
            m.insert("PlayMethod".into(), json!("DirectPlay"));
            m.insert("VolumeLevel".into(), json!(100));
            if let Some(e) = event {
                m.insert("EventName".into(), json!(e));
            }
        }
        b
    }

    fn start(&self, info: &Info, ticks: f64) {
        self.push("/Sessions/Playing", Self::body(info, ticks, false, None, false), false);
    }

    fn progress(&self, info: &Info, ticks: f64, paused: bool, event: &str) {
        self.push("/Sessions/Playing/Progress", Self::body(info, ticks, paused, Some(event), false), event == "TimeUpdate");
    }

    fn stopped(&self, info: &Info, ticks: f64) {
        self.push("/Sessions/Playing/Stopped", Self::body(info, ticks, false, None, true), false);
    }

    /// Flush what is queued (the Stopped report) and end the thread, waiting at most `timeout`.
    fn close(&mut self, timeout: Duration) {
        {
            let (lock, cv) = &*self.q;
            lock.lock().unwrap().closed = true;
            cv.notify_one();
        }
        if let Some(t) = self.thread.take() {
            let deadline = Instant::now() + timeout;
            while !t.is_finished() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            if t.is_finished() {
                let _ = t.join();
            }
        }
    }
}

// ----------------------------------------------------------------------------- the session
#[derive(Clone)]
struct Info {
    item_id: String,
    media_source_id: String,
    play_session_id: String,
}

impl Info {
    fn of(req: &Value) -> Info {
        Info { item_id: s(req, "itemId").into(), media_source_id: s(req, "mediaSourceId").into(), play_session_id: s(req, "playSessionId").into() }
    }
}

struct Last {
    pos: Option<f64>,
    at: f64,
    report: f64,
}

/// Keyboard / mouse in the MPV window behave like the controller (ESC would otherwise leave fullscreen).
const HUD_KEYS: [(&str, &str); 16] = [
    ("LEFT", "left"), ("RIGHT", "right"), ("UP", "up"), ("DOWN", "down"), ("ENTER", "confirm"), ("KP_ENTER", "confirm"),
    ("SPACE", "start"), ("ESC", "back"), ("BS", "back"), ("MOUSE_MOVE", "mouse"), ("MBTN_LEFT", "mouse"),
    ("PGUP", "l1"), ("PGDWN", "r1"), ("MBTN_RIGHT", "start"), ("s", "square"), ("y", "options"),
];

struct Session {
    req: Value,
    cfg: Value,
    info: Info,
    reporter: Reporter,
    rx: Receiver<Msg>,
    app: AppHandle,
    pad: Arc<PadShared>,
    log_path: PathBuf,
    clock: Instant,
    cmds: VecDeque<String>,
    stop: bool,
    position: f64,
    duration: f64,
    paused: bool,
    started: bool,
    reached_end: bool,
    error: String,
    // Up Next
    upnext: Option<Value>,
    cd_elapsed: Option<f64>,
    cd_last: f64,
    cd_drawn: Option<(i64, i64)>,
    cd_shown_at: Option<f64>,
    cancelled: bool,
    await_path: Option<String>,
    pending_subs: Vec<Value>,
    osd_plain: bool,
    chain: Vec<String>,
    // frosted cards (card.rs) - None: the ASS cards
    card: Option<Painter>,
    card_used: bool,
    card_shot: bool,
    thumb: Arc<Mutex<Option<(String, card::Image)>>>,
    sw_card: Option<Painter>,
    sw_card_used: bool,
    // controls
    hud: Option<Hud>,
    hud_drawn: Option<String>,
    res: (f64, f64),
    res_at: f64,
    buffering: bool,
    // still watching
    sw: Option<Still>,
    sw_drawn: Option<String>,
    sw_timeout: bool,
    // skip intro
    skip: Option<Skip>,
    skip_drawn: Option<String>,
    skip_t: f64,
    skip_text_shown: bool,
}

fn soft<T>(r: R<T>, what: &str) -> R<Option<T>> {
    match r {
        Ok(v) => Ok(Some(v)),
        Err(E::Closed) => Err(E::Closed),
        Err(E::Mpv(m)) => {
            log(&format!("{what}: {m}"));
            Ok(None)
        }
    }
}

impl Session {
    fn new(req: Value, cfg: Value, reporter: Reporter, rx: Receiver<Msg>, app: AppHandle, pad: Arc<PadShared>, log_path: PathBuf) -> Session {
        let duration = f(&req, "runtimeTicks") / TICKS;
        let hud = cfg.get("console_hud").and_then(|v| v.as_bool()).unwrap_or(true).then(|| {
            let (t, sub) = hud_titles(&req);
            Hud::new(t, sub)
        });
        let swc = req.get("stillWatching").cloned().unwrap_or(json!({}));
        let sw = swc.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true).then(|| Still::new(&swc, 0.0));
        let skip = cfg.get("skip_segments").and_then(|v| v.as_bool()).unwrap_or(true).then(|| {
            let sk = Skip::new(req.get("segments").unwrap_or(&Value::Null), duration);
            if sk.has_segments() {
                let list: Vec<String> = sk.segments.iter().map(|x| format!("{} {:.0}-{:.0} s", x.kind, x.start, x.end)).collect();
                log(&format!("media segments: {}", list.join(", ")));
            }
            sk
        });
        let card = frosted(&cfg, "upnext");
        let sw_card = if sw.is_some() { frosted(&cfg, "still") } else { None };
        Session {
            info: Info::of(&req),
            position: f(&req, "startTicks") / TICKS,
            duration,
            req,
            cfg,
            reporter,
            rx,
            app,
            pad,
            log_path,
            clock: Instant::now(),
            cmds: VecDeque::new(),
            stop: false,
            paused: false,
            started: false,
            reached_end: false,
            error: String::new(),
            upnext: None,
            cd_elapsed: None,
            cd_last: 0.0,
            cd_drawn: None,
            cd_shown_at: None,
            cancelled: false,
            await_path: None,
            pending_subs: Vec::new(),
            osd_plain: false,
            chain: Vec::new(),
            card,
            card_used: false,
            card_shot: false,
            thumb: Arc::new(Mutex::new(None)),
            sw_card,
            sw_card_used: false,
            hud,
            hud_drawn: None,
            res: (1920.0, 1080.0),
            res_at: -1e9,
            buffering: false,
            sw,
            sw_drawn: None,
            sw_timeout: false,
            skip,
            skip_drawn: None,
            skip_t: 0.0,
            skip_text_shown: false,
        }
    }

    fn item_id(&self) -> String {
        self.info.item_id.clone()
    }

    fn now(&self) -> f64 {
        self.clock.elapsed().as_secs_f64()
    }

    fn cfg_f(&self, k: &str, d: f64) -> f64 {
        self.cfg.get(k).and_then(|v| v.as_f64()).filter(|v| *v > 0.0).unwrap_or(d)
    }

    fn theme(&self) -> (String, bool) {
        self.pad.draw_theme()
    }

    fn emit(&self, st: Value) {
        if let Some(w) = self.app.get_webview_window("main") {
            let _ = w.eval(&format!("window.__hyllPlayback && window.__hyllPlayback({st})"));
        }
    }

    fn on_msg(&mut self, m: Msg) {
        match m {
            Msg::Pad(a) => self.cmds.push_back(a),
            Msg::Stop => self.stop = true,
            Msg::UpNext(req) => {
                let req = req.filter(|r| !s(r, "itemId").is_empty() && !s(r, "streamUrl").is_empty());
                self.upnext = if self.cfg.get("up_next").and_then(|v| v.as_bool()).unwrap_or(true) { req } else { None };
                if let Some(nxt) = &self.upnext {
                    if self.card.is_some() && !s(nxt, "thumbUrl").is_empty() {
                        self.fetch_thumb(s(nxt, "thumbUrl").to_string(), s(nxt, "itemId").to_string());
                    }
                }
            }
        }
    }

    /// The next episode's 16:9 still for the card, fetched now so the countdown never waits for it.
    fn fetch_thumb(&self, url: String, item_id: String) {
        let auth = self.reporter.auth.clone();
        let slot = self.thumb.clone();
        std::thread::spawn(move || {
            let agent: ureq::Agent = ureq::Agent::config_builder()
                .timeout_global(Some(Duration::from_secs(6)))
                .tls_config(ureq::tls::TlsConfig::builder().provider(ureq::tls::TlsProvider::NativeTls).build())
                .build()
                .into();
            let got = agent.get(&url).header("Authorization", &auth).call().map_err(|e| e.to_string()).and_then(|r| {
                r.into_body().with_config().limit(4 * 1024 * 1024).read_to_vec().map_err(|e| e.to_string())
            });
            match got.map(|b| card::Image::decode(&b)) {
                Ok(Some(img)) => *slot.lock().unwrap() = Some((item_id, img)),
                Ok(None) => log("up next thumbnail: not a picture"),
                Err(e) => log(&format!("up next thumbnail: {e}")),
            }
        });
    }

    fn drain_msgs(&mut self) {
        while let Ok(m) = self.rx.try_recv() {
            self.on_msg(m);
        }
    }

    /// Sleep up to `secs`, waking early for a press / stop / Up Next.
    fn wait(&mut self, secs: f64) {
        match self.rx.recv_timeout(Duration::from_secs_f64(secs)) {
            Ok(m) => {
                self.on_msg(m);
                self.drain_msgs();
            }
            Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => {}
        }
    }

    // ------------------------------------------------------------------ thread
    fn run(mut self, mut child: Child, ipc_path: &str) {
        match Ipc::connect(ipc_path, &mut child, Duration::from_secs(20)) {
            Ok(mut ipc) => {
                if self.hud.is_some() {
                    for (key, action) in HUD_KEYS {
                        if let Err(e) = ipc.send(json!(["keybind", key, format!("script-message hyllflix-key {action}")])) {
                            if let E::Mpv(m) = e {
                                log(&format!("keybind not supported by this MPV ({m}) - keyboard keeps MPV's defaults"));
                            }
                            break;
                        }
                    }
                }
                // the film (and its subtitles, once it is open) over the private pipe, as Up Next does
                let url = s(&self.req, "streamUrl").to_string();
                let loaded = ipc.send(json!(["loadfile", url.as_str(), "replace"]));
                if let Err(e) = &loaded {
                    log(&format!("mpv would not take the film: {}", match e { E::Mpv(m) => m.clone(), _ => "pipe error".into() }));
                    self.error = "MPV could not open the film".into();
                    let _ = ipc.send(json!(["quit"]));
                } else {
                    self.await_path = Some(url);
                    self.pending_subs = self.req.get("externalSubs").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                }
                let now = self.now();
                let mut last = Last { pos: None, at: now, report: now };
                if loaded.is_ok() {
                    let _ = self.mpv_loop(&mut ipc, &mut last);
                }
                // never left behind: wait for mpv to quit (it was asked to), else end it; then read what it wrote
                if !wait_child(&mut child, Duration::from_secs(5)) {
                    log("mpv did not quit within 5 s - ending it");
                    let _ = child.kill();
                    let _ = child.wait();
                }
                ipc.drain();
                ipc.close();
                if ipc.events.iter().any(|e| s(e, "event") == "end-file" && s(e, "reason") == "eof") {
                    self.reached_end = true;
                }
                if self.duration > 0.0 && self.position >= self.duration - 3.0 {
                    self.reached_end = true;
                }
                if !self.started && self.error.is_empty() && !self.stop {
                    self.error = self.mpv_log_error().unwrap_or_else(|| "MPV closed before playback started".into());
                }
            }
            Err(e) => {
                self.error = e;
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        crate::log::scrub_all(); // mpv's own log: no server address or user name left in it
        self.finish();
    }

    fn finish(&mut self) {
        let mut ticks = self.position * TICKS;
        if self.reached_end {
            let end = if self.duration > 0.0 { self.duration } else { f(&self.req, "runtimeTicks") / TICKS };
            if end > 0.0 {
                ticks = end * TICKS;
            }
        }
        if self.started {
            self.reporter.stopped(&self.info, ticks);
        }
        for p in self.card.iter().chain(self.sw_card.iter()) {
            p.cleanup();
        }
        self.reporter.close(Duration::from_secs(12)); // the Stopped report is on the server before the page refreshes
        let mut chain = self.chain.clone();
        chain.push(self.item_id());
        let result = json!({
            "state": if !self.error.is_empty() && !self.started { "error" } else { "ended" },
            "itemId": self.item_id(), "stillWatchingTimeout": self.sw_timeout, "positionTicks": ticks as i64,
            "reachedEnd": self.reached_end, "started": self.started, "player": "mpv", "message": self.error,
            "upNextCancelled": self.cancelled && self.reached_end,
            "upNextItemId": self.upnext.as_ref().map(|u| s(u, "itemId").to_string()).unwrap_or_default(), "chain": chain,
        });
        let mut shown = result.clone();
        shown.as_object_mut().map(|m| m.remove("message"));
        log(&format!("playback finished: {shown}"));
        bring_back(&self.app); // HyllFlix in front again BEFORE the page reacts
        self.emit(result);
    }

    fn mpv_loop(&mut self, ipc: &mut Ipc, last: &mut Last) -> R<()> {
        let mut t0 = self.now();
        loop {
            self.drain_msgs();
            if self.stop {
                if let Some(p) = ipc.get_f("time-pos")? {
                    self.position = p;
                }
                let _ = ipc.send(json!(["quit"]));
                return Ok(());
            }
            if self.hud.is_some() {
                self.key_events(ipc);
            }
            while let Some(a) = self.cmds.pop_front() {
                self.on_pad(ipc, &a)?;
                if self.stop {
                    break;
                }
            }
            if self.stop {
                continue;
            }
            let now = self.now();
            let mut pos = ipc.get_f("time-pos")?;
            if let Some(want) = self.await_path.clone() {
                // just switched episodes: wait until MPV is on the new file
                if ipc.get("path")?.as_str() != Some(want.as_str()) {
                    pos = None;
                } else {
                    self.await_path = None;
                    *last = Last { pos: None, at: now, report: now };
                    // the old file ended paused (keep-open): the next episode plays
                    soft(ipc.send(json!(["set_property", "pause", false])), "pause")?;
                }
            }
            let paused = ipc.get_b("pause")?;
            if self.duration <= 0.0 {
                self.duration = ipc.get_f("duration")?.unwrap_or(0.0);
            }
            let was_started = self.started;
            self.tick_state(pos, paused, now, last);
            if self.started && !was_started {
                self.add_pending_subs(ipc)?;
            }
            let eof = if self.started && self.await_path.is_none() { ipc.get_b("eof-reached")? } else { false };
            if self.up_next_tick(ipc, pos, paused, eof, now)? {
                t0 = now;
                continue;
            }
            if eof && self.cd_elapsed.is_none() {
                // keep-open holds the last frame: end it (unless an Up Next countdown still runs over it)
                self.reached_end = true;
                let _ = ipc.send(json!(["quit"]));
                return Ok(());
            }
            if !self.started && now - t0 > LAUNCH_TIMEOUT {
                self.error = format!("the stream did not start within {} s", LAUNCH_TIMEOUT as i64);
                let _ = ipc.send(json!(["quit"]));
                return Ok(());
            }
            if self.sw.is_some() && self.started && self.await_path.is_none() {
                let playing = !paused && !self.buffering;
                let sw = self.sw.as_mut().unwrap();
                sw.tick(now, playing);
                if sw.prompt.is_none() && self.cd_elapsed.is_none() && pos.is_some() {
                    if let Some(reason) = sw.due() {
                        self.sw_open(ipc, reason, now)?;
                    }
                }
                if self.sw.as_ref().is_some_and(|w| w.prompt.is_some()) {
                    if self.sw.as_ref().unwrap().expired(now) {
                        log(&format!("still watching? no answer for {} s - stopping so the PC can sleep", self.sw.as_ref().unwrap().timeout as i64));
                        self.sw_timeout = true;
                        self.sw_clear(ipc)?;
                        self.stop = true;
                        continue;
                    }
                    self.sw_draw(ipc, now)?;
                }
            }
            if self.hud.is_some() && self.started {
                self.buffering = ipc.get_b("paused-for-cache")?;
                self.hud_frame(ipc, now)?;
            }
            if self.skip.is_some() {
                self.skip_frame(ipc, pos, now)?;
                let sk = self.skip.as_ref().unwrap();
                if sk.animating(now) || sk.settling() {
                    self.wait(1.0 / 30.0); // smooth slide in / out
                    continue;
                }
            }
            let busy = self.hud.as_ref().is_some_and(|h| h.visible || h.flash_until > now) || self.buffering;
            self.wait(if busy { 0.1 } else if self.started { 0.25 } else { 0.15 });
        }
    }

    /// Keyboard / mouse presses in the MPV window arrive as client-message events.
    fn key_events(&mut self, ipc: &mut Ipc) {
        let mut rest = Vec::new();
        for e in ipc.events.drain(..) {
            let args = e.get("args").and_then(|a| a.as_array()).cloned().unwrap_or_default();
            if s(&e, "event") == "client-message" && args.len() >= 2 && args[0].as_str() == Some("hyllflix-key") {
                if let Some(a) = args[1].as_str() {
                    self.cmds.push_back(a.to_string());
                }
            } else {
                rest.push(e);
            }
        }
        ipc.events = rest;
    }

    fn tick_state(&mut self, pos: Option<f64>, paused: bool, now: f64, last: &mut Last) {
        if let Some(p) = pos {
            if self.started && !paused {
                if let Some(lp) = last.pos {
                    if (p - (lp + (now - last.at))).abs() > 4.0 {
                        // a seek: tell the server now, not in 10 s
                        self.reporter.progress(&self.info, p * TICKS, paused, "TimeUpdate");
                        last.report = now;
                    }
                }
            }
            self.position = p;
            last.pos = Some(p);
            last.at = now;
            if !self.started {
                self.started = true;
                self.reporter.start(&self.info, self.position * TICKS);
                last.report = now;
                self.emit(json!({"state": "playing", "itemId": self.item_id(), "player": "mpv", "positionTicks": (self.position * TICKS) as i64}));
            }
        }
        if self.started && paused != self.paused {
            self.paused = paused;
            self.reporter.progress(&self.info, self.position * TICKS, paused, if paused { "Pause" } else { "Unpause" });
            self.emit(json!({"state": if paused { "paused" } else { "playing" }, "itemId": self.item_id(), "positionTicks": (self.position * TICKS) as i64}));
            last.report = now;
        }
        if self.started && now - last.report >= self.cfg_f("progress_interval", 10.0) {
            self.reporter.progress(&self.info, self.position * TICKS, self.paused, "TimeUpdate");
            last.report = now;
        }
    }

    fn hud_state(&self) -> St {
        St { pos: self.position, duration: self.duration, paused: self.paused, buffering: self.buffering }
    }

    // ------------------------------------------------------------------ input
    fn on_pad(&mut self, ipc: &mut Ipc, action: &str) -> R<()> {
        let now = self.now();
        if let Some(sw) = self.sw.as_mut() {
            if sw.prompt.is_some() {
                // "Are you still watching?" on screen: input answers it
                match sw.handle(action) {
                    Some(choice) => self.sw_close(ipc, choice)?,
                    None => self.sw_drawn = None,
                }
                return Ok(());
            }
            sw.note_input();
        }
        if self.cd_elapsed.is_some() {
            if matches!(action, "confirm" | "start" | "back") && self.cd_shown_at.is_none_or(|t| now - t < UPNEXT_INPUT_GRACE) {
                log(&format!("up next: {action} ignored - pressed as the card appeared"));
                return Ok(());
            }
            if matches!(action, "confirm" | "start") {
                log("up next: Play Now");
                return self.advance(ipc, false);
            }
            if action == "back" {
                log("up next: dismissed (Keep Watching) - the credits play on");
                self.cancelled = true;
                self.cd_elapsed = None;
                self.osd_clear(ipc)?;
                if let Some(h) = self.hud.as_mut() {
                    h.show_flash("Up Next dismissed", now);
                } else {
                    soft(ipc.send(json!(["show-text", "Up Next dismissed", 1500])), "show-text")?;
                }
                return Ok(());
            }
            if self.hud.is_some() {
                return Ok(()); // only A / B count while the countdown card is up
            }
        }
        if let Some(sk) = self.skip.as_mut() {
            if sk.active.is_some() {
                let popup = self.hud.as_ref().is_some_and(|h| h.popup.is_some());
                let pill_focused = self.hud.as_ref().is_none_or(|h| !h.visible);
                if !popup && (action == "square" || (action == "confirm" && pill_focused && sk.offered())) {
                    return self.skip_now(ipc);
                }
                sk.wake(now);
            }
        }
        if self.hud.is_some() {
            let st = self.hud_state();
            let fx = self.hud.as_mut().unwrap().handle(action, now, &st);
            return self.hud_apply(ipc, fx);
        }
        // no console controls (console_hud: false): MPV's own OSD
        let short = self.cfg_f("seek_short", 10.0);
        let long = self.cfg_f("seek_long", 60.0);
        let cmds: Vec<Value> = match action {
            "back" => {
                self.stop = true;
                vec![]
            }
            "confirm" | "start" => vec![json!(["cycle", "pause"]), json!(["show-progress"])],
            "left" => vec![json!(["osd-msg-bar", "seek", -short, "relative"])],
            "right" => vec![json!(["osd-msg-bar", "seek", short, "relative"])],
            "l1" => vec![json!(["osd-msg-bar", "seek", -long, "relative"])],
            "r1" => vec![json!(["osd-msg-bar", "seek", long, "relative"])],
            "l2" => vec![json!(["osd-msg-bar", "add", "chapter", -1])],
            "r2" => vec![json!(["osd-msg-bar", "add", "chapter", 1])],
            "up" => vec![json!(["osd-msg-bar", "add", "volume", 5])],
            "down" => vec![json!(["osd-msg-bar", "add", "volume", -5])],
            "options" => vec![json!(["osd-msg", "cycle", "sub"])],
            "square" => vec![json!(["osd-msg", "cycle", "audio"])],
            "clear" => vec![json!(["show-progress"])],
            _ => vec![],
        };
        for c in cmds {
            soft(ipc.send(c), "mpv command")?;
        }
        Ok(())
    }

    // ------------------------------------------------------------------ console controls
    fn hud_apply(&mut self, ipc: &mut Ipc, fx: Vec<Fx>) -> R<()> {
        for e in fx {
            match e {
                Fx::Cmd(c) => {
                    soft(ipc.send(c), "controls command")?;
                }
                Fx::Stop => self.stop = true,
                Fx::Next => {
                    if self.upnext.is_some() {
                        self.advance(ipc, false)?;
                    }
                }
                Fx::Tracks => {
                    let tl = ipc.get("track-list")?;
                    let strs = |k: &str| -> Vec<String> {
                        self.req.get(k).and_then(|v| v.as_array()).map(|a| a.iter().map(|x| x.as_str().unwrap_or("").to_string()).collect()).unwrap_or_default()
                    };
                    let (a, sb) = (strs("audioTitles"), strs("subtitleTitles"));
                    let ext: Vec<String> = self.req.get("externalSubs").and_then(|v| v.as_array()).map(|l| l.iter().map(|x| s(x, "title").to_string()).collect()).unwrap_or_default();
                    if let Some(h) = self.hud.as_mut() {
                        h.open_tracks(&tl, &a, &sb, &ext);
                    }
                }
                Fx::Flash(t) => {
                    let now = self.now();
                    if let Some(h) = self.hud.as_mut() {
                        h.show_flash(&t, now);
                    }
                }
                Fx::Skip => self.skip_now(ipc)?,
            }
        }
        Ok(())
    }

    fn osd_res(&mut self, ipc: &mut Ipc, now: f64) -> R<(f64, f64)> {
        // ASS canvas: 1080 units high, width following the screen's aspect (circles stay round)
        if now - self.res_at > 2.0 {
            self.res_at = now;
            if let (Some(w), Some(h)) = (ipc.get_f("osd-width")?, ipc.get_f("osd-height")?) {
                if w > 0.0 && h > 0.0 {
                    self.res = ((1080.0 * w / h).round(), 1080.0);
                }
            }
        }
        Ok(self.res)
    }

    fn overlay(&mut self, ipc: &mut Ipc, id: i64, z: i64, data: &str, w: f64, h: f64) -> R<()> {
        let cmd = if data.is_empty() {
            json!({"name": "osd-overlay", "id": id, "format": "none", "data": ""})
        } else {
            json!({"name": "osd-overlay", "id": id, "format": "ass-events", "data": data, "res_x": w as i64, "res_y": h as i64, "z": z})
        };
        ipc.send(cmd).map(|_| ())
    }

    fn hud_frame(&mut self, ipc: &mut Ipc, now: f64) -> R<()> {
        let has_next = self.upnext.is_some();
        let countdown = self.cd_elapsed.is_some();
        let st = self.hud_state();
        let fx = {
            let Some(h) = self.hud.as_mut() else { return Ok(()) };
            h.has_next = has_next;
            if countdown && h.visible {
                h.hide(); // the Up Next card owns the bottom of the screen
            }
            h.tick(now, &st)
        };
        self.hud_apply(ipc, fx)?;
        let (w, hh) = self.osd_res(ipc, now)?;
        let (theme, swap) = self.theme();
        let st = self.hud_state();
        let Some(h) = self.hud.as_ref() else { return Ok(()) };
        let ass = h.render(&st, w, hh, now, &theme, swap);
        let key = format!("{w}|{ass}");
        if self.hud_drawn.as_deref() == Some(key.as_str()) {
            return Ok(());
        }
        match self.overlay(ipc, hud::OVERLAY_ID, 5, &ass, w, hh) {
            Ok(()) => self.hud_drawn = Some(key),
            Err(E::Closed) => return Err(E::Closed),
            Err(E::Mpv(m)) => {
                log(&format!("this MPV cannot draw the HyllFlix controls ({m}) - back to MPV's own OSD"));
                self.hud = None;
                let _ = ipc.send(json!(["set_property", "osd-level", 1]));
            }
        }
        Ok(())
    }

    // ------------------------------------------------------------------ Skip Intro
    fn skip_frame(&mut self, ipc: &mut Ipc, pos: Option<f64>, now: f64) -> R<()> {
        if !self.skip.as_ref().is_some_and(|s| s.has_segments()) {
            return Ok(());
        }
        let hud_visible = self.hud.as_ref().is_some_and(|h| h.visible);
        let suppressed = self.cd_elapsed.is_some()
            || self.sw.as_ref().is_some_and(|w| w.prompt.is_some())
            || self.hud.as_ref().is_some_and(|h| h.popup.is_some())
            || self.await_path.is_some();
        let started = self.started;
        let sk = self.skip.as_mut().unwrap();
        sk.update(if started { pos } else { None }, now, hud_visible, suppressed);
        let label = if sk.offered() { sk.label() } else { String::new() };
        let offered = sk.offered();
        if let Some(h) = self.hud.as_mut() {
            h.skip_label = label.clone();
        }
        let focused = if hud_visible { self.hud.as_ref().is_some_and(|h| h.row == Row::Skip) } else { true };
        let (w, h) = self.osd_res(ipc, now)?;
        let dt = if self.skip_t > 0.0 { (now - self.skip_t).clamp(0.0, 0.25) } else { 0.1 };
        self.skip_t = now;
        let (theme, swap) = self.theme();
        let ass = self.skip.as_mut().unwrap().render(w, h, now, hud_visible, focused, dt, &theme, swap);
        let key = format!("{w}|{ass}");
        if self.skip_drawn.as_deref() == Some(key.as_str()) {
            return Ok(());
        }
        match self.overlay(ipc, skip::OVERLAY_ID, skip::Z, &ass, w, h) {
            Ok(()) => self.skip_drawn = Some(key),
            Err(E::Closed) => return Err(E::Closed),
            Err(E::Mpv(m)) => {
                log(&format!("this MPV cannot draw the Skip Intro pill ({m}) - Square / X still skips"));
                self.skip_drawn = Some(key);
                if !self.osd_plain && offered && !self.skip_text_shown {
                    self.skip_text_shown = true;
                    let _ = ipc.send(json!(["show-text", format!("{label}: press X / Square"), 3000]));
                }
            }
        }
        Ok(())
    }

    /// Jump straight past the intro: one absolute seek to the segment's end.
    fn skip_now(&mut self, ipc: &mut Ipc) -> R<()> {
        let Some((mut target, seg)) = self.skip.as_mut().and_then(|s| s.skip()) else { return Ok(()) };
        if self.duration > 0.0 {
            target = target.min(self.duration);
        }
        log(&format!("skip {}: {:.1} s -> {:.1} s", seg.kind.to_lowercase(), self.position, target));
        if let Some(sw) = self.sw.as_mut() {
            sw.note_input();
        }
        if let Some(h) = self.hud.as_mut() {
            h.skip_label.clear();
            if h.row == Row::Skip {
                h.row = Row::Buttons;
                h.focus = "playpause";
            }
        }
        soft(ipc.send(json!(["seek", (target * 1000.0).round() / 1000.0, "absolute+exact"])), "skip")?;
        self.emit(json!({"state": "skipped", "itemId": self.item_id(), "segment": seg.kind, "positionTicks": (target * TICKS) as i64}));
        Ok(())
    }

    // ------------------------------------------------------------------ Up Next
    fn credits_at(&self) -> f64 {
        let c = f(&self.req, "creditsTicks") / TICKS;
        if c <= 0.0 && self.duration > 0.0 {
            self.duration - 30.0 // no segment / chapter info: the last 30 s
        } else {
            c
        }
    }

    /// True when it switched to the next episode.
    fn up_next_tick(&mut self, ipc: &mut Ipc, pos: Option<f64>, paused: bool, eof: bool, now: f64) -> R<bool> {
        if self.upnext.is_none() || self.cancelled || !self.started {
            if self.cd_elapsed.is_some() && (self.upnext.is_none() || self.cancelled) {
                self.cd_elapsed = None;
                self.osd_clear(ipc)?;
            }
            return Ok(false);
        }
        let credits = self.credits_at();
        match self.cd_elapsed {
            None => {
                if eof || pos.is_some_and(|p| credits > 0.0 && p >= credits) {
                    self.cd_elapsed = Some(0.0);
                    self.cd_last = now;
                    self.cd_drawn = None;
                    self.cd_shown_at = None;
                    let nxt = self.upnext.as_ref().unwrap();
                    let name = if s(nxt, "subtitle").is_empty() { s(nxt, "itemId") } else { s(nxt, "subtitle") };
                    log(&format!(
                        "up next: countdown at {:.1} s (credits from {credits:.1} s{}) -> {name}",
                        pos.unwrap_or(0.0),
                        if f(&self.req, "creditsTicks") > 0.0 { "" } else { ", no Outro segment / chapter: last 30 s" }
                    ));
                    let next_id = s(nxt, "itemId").to_string();
                    self.emit(json!({"state": "upnext", "itemId": self.item_id(), "nextItemId": next_id}));
                } else {
                    return Ok(false);
                }
            }
            Some(_) => {
                if pos.is_some_and(|p| credits > 0.0 && p < credits - 5.0) && !eof {
                    log("up next: sought back out of the credits - countdown off");
                    self.cd_elapsed = None;
                    self.osd_clear(ipc)?;
                    return Ok(false);
                }
            }
        }
        let mut el = self.cd_elapsed.unwrap_or(0.0);
        if !paused || eof {
            el += now - self.cd_last;
        }
        self.cd_elapsed = Some(el);
        self.cd_last = now;
        let total = self.cfg_f("up_next_seconds", 10.0);
        let left = (total - el + 0.999).max(0.0) as i64;
        if left <= 0 {
            self.advance(ipc, true)?; // nobody pressed anything: counts towards "still watching?"
            return Ok(true);
        }
        let key = (left, if self.card.is_some() { (el / total * 60.0) as i64 } else { 0 });
        if self.cd_drawn != Some(key) {
            self.cd_drawn = Some(key);
            let nxt = self.upnext.clone().unwrap_or(Value::Null);
            self.osd_show(ipc, &nxt, left, el / total)?;
            if self.cd_shown_at.is_none() {
                self.cd_shown_at = Some(self.now()); // the input grace starts once it is really on screen
            }
        }
        Ok(false)
    }

    fn overlay_add(ipc: &mut Ipc, id: i64, fr: &card::Frame) -> R<()> {
        let path = fr.path.to_string_lossy().to_string();
        ipc.send(json!(["overlay-add", id, fr.x, fr.y, path, 0, "bgra", fr.w, fr.h, fr.w * 4])).map(|_| ())
    }

    /// One snapshot of the window behind a card -> its frosted glass.
    fn snapshot(ipc: &mut Ipc, painter: &mut Painter, what: &str) -> R<()> {
        let path = painter.shot_path.to_string_lossy().to_string();
        if soft(ipc.send(json!(["screenshot-to-file", path, "window"])), what)?.is_some() && !painter.load_backdrop() {
            log(&format!("{what}: snapshot could not be read"));
        }
        Ok(())
    }

    fn osd_res_px(ipc: &mut Ipc) -> R<(f32, f32)> {
        let w = ipc.get_f("osd-width")?.filter(|v| *v > 0.0).unwrap_or(1920.0);
        let h = ipc.get_f("osd-height")?.filter(|v| *v > 0.0).unwrap_or(1080.0);
        Ok((w as f32, h as f32))
    }

    fn osd_show(&mut self, ipc: &mut Ipc, nxt: &Value, left: i64, frac: f64) -> R<()> {
        let (series, episode) = card_text(nxt);
        if let Some(mut painter) = self.card.take() {
            if !self.card_shot {
                self.card_shot = true; // one snapshot per countdown
                Self::snapshot(ipc, &mut painter, "up next snapshot")?;
            }
            let (ow, oh) = Self::osd_res_px(ipc)?;
            let (theme, swap) = self.theme();
            let want = s(nxt, "itemId").to_string();
            let frame = {
                let g = self.thumb.lock().unwrap();
                let thumb = g.as_ref().filter(|(id, _)| *id == want).map(|(_, img)| img);
                painter.up_next(ow, oh, &series, &episode, left, frac as f32, thumb, &theme, swap)
            };
            match frame.map(|fr| Self::overlay_add(ipc, card::UPNEXT_ID, &fr)) {
                Some(Ok(())) => {
                    self.card = Some(painter);
                    self.card_used = true;
                    return Ok(());
                }
                Some(Err(E::Closed)) => return Err(E::Closed),
                Some(Err(E::Mpv(m))) => log(&format!("overlay-add refused ({m}) - using the text card")),
                None => log("up next card could not be painted - using the text card"),
            }
            painter.cleanup();
        }
        if !self.osd_plain {
            let (theme, swap) = self.theme();
            let ass = ass_card(&series, &episode, left, frac, &theme, swap);
            match self.overlay(ipc, UPNEXT_OVERLAY, 10, &ass, 1920.0, 1080.0) {
                Ok(()) => return Ok(()),
                Err(E::Closed) => return Err(E::Closed),
                Err(E::Mpv(_)) => self.osd_plain = true,
            }
        }
        soft(ipc.send(json!(["show-text", format!("Up Next: {series} {episode} - in {left} s  (A: play now, B: keep watching)"), 1100])), "show-text")?;
        Ok(())
    }

    fn osd_clear(&mut self, ipc: &mut Ipc) -> R<()> {
        self.card_shot = false; // the next countdown takes a fresh snapshot
        if self.card_used {
            self.card_used = false;
            soft(ipc.send(json!(["overlay-remove", card::UPNEXT_ID])), "overlay-remove")?;
        }
        if !self.osd_plain {
            soft(self.overlay(ipc, UPNEXT_OVERLAY, 10, "", 1920.0, 1080.0), "osd-overlay")?;
        }
        Ok(())
    }

    fn add_pending_subs(&mut self, ipc: &mut Ipc) -> R<()> {
        for sub in std::mem::take(&mut self.pending_subs) {
            soft(ipc.send(json!(["sub-add", s(&sub, "url"), "auto", s(&sub, "title"), s(&sub, "lang")])), "sub-add")?;
        }
        Ok(())
    }

    /// Credits of this episode -> the next episode, in the same MPV window. auto: the countdown ran out on its own.
    fn advance(&mut self, ipc: &mut Ipc, auto: bool) -> R<()> {
        let Some(nxt) = self.upnext.take() else { return Ok(()) };
        if let Some(sw) = self.sw.as_mut() {
            if auto {
                sw.auto_advanced();
            } else {
                sw.manual_advance();
            }
        }
        let end = if self.duration > 0.0 { self.duration } else { f(&self.req, "runtimeTicks") / TICKS };
        self.reporter.stopped(&self.info, end.max(self.position) * TICKS); // this one counts as watched
        let prev = self.item_id();
        self.chain.push(prev.clone());
        self.cd_elapsed = None;
        self.cancelled = false;
        self.osd_clear(ipc)?;
        self.info = Info::of(&nxt);
        let start = f(&nxt, "startTicks") / TICKS;
        self.position = start;
        self.duration = f(&nxt, "runtimeTicks") / TICKS;
        self.started = false;
        self.paused = false;
        self.reached_end = false;
        let mut title = if s(&nxt, "title").is_empty() { "HyllFlix".to_string() } else { s(&nxt, "title").to_string() };
        if !s(&nxt, "subtitle").is_empty() {
            title = format!("{title} - {}", s(&nxt, "subtitle"));
        }
        soft(ipc.send(json!(["set_property", "force-media-title", title])), "title")?;
        soft(ipc.send(json!(["set_property", "start", if start > 1.0 { format!("+{start:.3}") } else { "none".into() }])), "start")?;
        soft(ipc.send(json!(["set_property", "pause", false])), "pause")?;
        soft(ipc.send(json!(["loadfile", s(&nxt, "streamUrl"), "replace"])), "loadfile")?;
        self.await_path = Some(s(&nxt, "streamUrl").to_string());
        self.pending_subs = nxt.get("externalSubs").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        log(&format!("up next: {prev} -> {}", s(&nxt, "itemId")));
        if let Some(h) = self.hud.as_mut() {
            let (t, sub) = hud_titles(&nxt);
            h.set_media(t, sub);
            h.skip_label.clear();
        }
        let dur = self.duration;
        if let Some(sk) = self.skip.as_mut() {
            sk.load(nxt.get("segments").unwrap_or(&Value::Null), dur);
            self.skip_drawn = None;
            soft(self.overlay(ipc, skip::OVERLAY_ID, skip::Z, "", 1920.0, 1080.0), "osd-overlay")?;
        }
        self.req = nxt;
        self.emit(json!({"state": "next", "itemId": self.item_id(), "previousItemId": prev, "player": "mpv"}));
        Ok(())
    }

    // ------------------------------------------------------------------ "Are you still watching?"
    fn sw_open(&mut self, ipc: &mut Ipc, reason: &'static str, now: f64) -> R<()> {
        if let Some(sw) = self.sw.as_mut() {
            log(&format!("still watching? asking ({reason}: {} auto-played episodes, {} min without input)", sw.auto, (sw.idle / 60.0) as i64));
            sw.open(now, reason);
        }
        self.sw_drawn = None;
        soft(ipc.send(json!(["set_property", "pause", true])), "pause")?;
        if let Some(h) = self.hud.as_mut() {
            h.hide();
            self.hud_drawn = None;
            soft(self.overlay(ipc, hud::OVERLAY_ID, 5, "", 1920.0, 1080.0), "osd-overlay")?;
        }
        if let Some(mut painter) = self.sw_card.take() {
            Self::snapshot(ipc, &mut painter, "still watching snapshot")?; // frosted glass: the paused frame
            self.sw_card = Some(painter);
        }
        self.emit(json!({"state": "stillwatching", "phase": "open", "reason": reason, "itemId": self.item_id()}));
        Ok(())
    }

    fn sw_draw(&mut self, ipc: &mut Ipc, now: f64) -> R<()> {
        let Some(sw) = self.sw.as_ref() else { return Ok(()) };
        let Some(p) = sw.prompt.as_ref() else { return Ok(()) };
        if self.sw_card.is_some() {
            let left = sw.seconds_left(now);
            let mins = ((left + 59) / 60).max(1);
            let key = format!("card|{}|{mins}", p.focus);
            if self.sw_drawn.as_deref() == Some(key.as_str()) {
                return Ok(());
            }
            let focus = p.focus;
            let reason = sw.reason_text();
            let title = s(&self.req, "title").to_string();
            let (ow, oh) = Self::osd_res_px(ipc)?;
            let (theme, swap) = self.theme();
            let stop = format!("Playback stops in {mins} minute{} if nobody answers", if mins == 1 { "" } else { "s" });
            let labels: Vec<&str> = still::CHOICES.iter().map(|(_, l)| *l).collect();
            let mut painter = self.sw_card.take().unwrap();
            match painter.still(ow, oh, &title, &reason, &labels, focus, &stop, &theme, swap).map(|fr| Self::overlay_add(ipc, card::STILL_ID, &fr)) {
                Some(Ok(())) => {
                    self.sw_card = Some(painter);
                    self.sw_card_used = true;
                    self.sw_drawn = Some(key);
                    return Ok(());
                }
                Some(Err(E::Closed)) => return Err(E::Closed),
                Some(Err(E::Mpv(m))) => log(&format!("overlay-add refused ({m}) - still watching card as text")),
                None => log("still watching card could not be painted - using the text card"),
            }
            painter.cleanup();
            return self.sw_draw(ipc, now);
        }
        let sw = self.sw.as_ref().unwrap();
        let p = sw.prompt.as_ref().unwrap();
        let key = format!("{}|{}", p.focus, sw.seconds_left(now));
        if self.sw_drawn.as_deref() == Some(key.as_str()) {
            return Ok(());
        }
        let (w, h) = self.res;
        let (theme, swap) = self.theme();
        let ass = sw.render(s(&self.req, "title"), w, h, now, &theme, swap);
        let left = sw.seconds_left(now);
        match self.overlay(ipc, still::OVERLAY_ID, 30, &ass, w, h) {
            Ok(()) => {}
            Err(E::Closed) => return Err(E::Closed),
            Err(E::Mpv(_)) => {
                soft(ipc.send(json!(["show-text", format!("Are you still watching? A: continue  -  stops in {left} s"), 1100])), "show-text")?;
            }
        }
        self.sw_drawn = Some(key);
        Ok(())
    }

    fn sw_clear(&mut self, ipc: &mut Ipc) -> R<()> {
        if self.sw_card_used {
            self.sw_card_used = false;
            soft(ipc.send(json!(["overlay-remove", card::STILL_ID])), "overlay-remove")?;
        }
        soft(self.overlay(ipc, still::OVERLAY_ID, 30, "", 1920.0, 1080.0), "osd-overlay")?;
        self.sw_drawn = None;
        Ok(())
    }

    fn sw_close(&mut self, ipc: &mut Ipc, choice: &str) -> R<()> {
        log(&format!("still watching? -> {choice}"));
        if let Some(sw) = self.sw.as_mut() {
            sw.close(choice);
        }
        self.sw_clear(ipc)?;
        soft(ipc.send(json!(["set_property", "pause", false])), "pause")?;
        let flash = match choice {
            "continue" => "Enjoy the show",
            "later" => "We'll ask again after 3 more episodes or 2 hours",
            _ => "We won't ask again until you leave HyllFlix",
        };
        let now = self.now();
        if let Some(h) = self.hud.as_mut() {
            h.show_flash(flash, now);
        }
        self.emit(json!({"state": "stillwatching", "phase": "answered", "choice": choice, "itemId": self.item_id()}));
        Ok(())
    }

    fn mpv_log_error(&self) -> Option<String> {
        let text = std::fs::read_to_string(&self.log_path).ok()?;
        let lines: Vec<&str> = text.lines().collect();
        if lines.iter().rev().take(200).any(|l| l.to_lowercase().contains("tls certificate verification failed")) {
            return Some("The server's security certificate isn't valid (expired, self-signed or for another address), \
                         so HyllFlix won't play from it over https.".into());
        }
        for line in lines.iter().rev().take(200) {
            let low = line.to_lowercase();
            if low.contains("[e]") || low.contains("[f]") || low.contains("failed to open") || low.contains("http error") {
                let t = line.trim();
                let start = t.char_indices().rev().nth(199).map(|(i, _)| i).unwrap_or(0);
                return Some(crate::log::redact(&t[start..]).into_owned()); // never a server address or token on screen
            }
        }
        None
    }
}

/// The frosted card painter, unless turned off ("frosted_cards": false) or Windows has no Segoe UI.
fn frosted(cfg: &Value, tag: &str) -> Option<Painter> {
    if !cfg.get("frosted_cards").and_then(|v| v.as_bool()).unwrap_or(true) {
        return None;
    }
    let p = Painter::new(&std::env::temp_dir(), tag);
    if p.is_none() {
        log("frosted cards: Segoe UI not found - using the ASS cards");
    }
    p
}

fn wait_child(child: &mut Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => return false,
        }
    }
}

fn hud_titles(req: &Value) -> (String, String) {
    let title = if s(req, "title").is_empty() { "HyllFlix".to_string() } else { s(req, "title").to_string() };
    let (code, ep) = (s(req, "episodeCode"), s(req, "episodeTitle"));
    let sub = if !code.is_empty() || !ep.is_empty() {
        if !code.is_empty() && !ep.is_empty() { format!("{code} \u{b7} {ep}") } else { format!("{code}{ep}") }
    } else {
        s(req, "subtitle").to_string()
    };
    (title, sub)
}

fn card_text(nxt: &Value) -> (String, String) {
    let (_, episode) = hud_titles(nxt);
    (s(nxt, "title").to_string(), episode)
}

/// The Up Next card (ASS): rounded glass box, title, episode line, Play Now / Keep Watching pills, red progress bar.
fn ass_card(series: &str, episode: &str, left: i64, frac: f64, theme: &str, swap: bool) -> String {
    use ass::{rrect, Canvas, ACCENT, DARK, WHITE};
    let (w, h, r) = (780.0, 212.0, 14.0);
    let (x, y) = (1920.0 - 64.0 - w, 1080.0 - 70.0 - h);
    let pad = 18.0;
    let th: f64 = 212.0 - 36.0;
    let tw = (th * 16.0 / 9.0).floor();
    let tx = x + pad + tw + 22.0;
    let avail = x + w - pad - tx;
    let op = |a: u8| 1.0 - a as f64 / 255.0;
    let mut cv = Canvas::new(theme, swap);
    cv.shape_x(&rrect(x, y + 12.0, w, h, r), (0, 0, 0), op(0xB0), 16, ""); // shadow
    cv.shape(&rrect(x, y, w, h, r), (20, 18, 26), op(0x38)); // glass
    cv.shape(&rrect(x + pad, y + pad, tw, th, 10.0), (46, 48, 56), op(0x10)); // picture slot
    let (px, py) = (x + pad + tw / 2.0 - 14.0, y + pad + th / 2.0 - 20.0);
    cv.shape(&ass::poly(&[(px, py), (px + 34.0, py + 20.0), (px, py + 40.0)]), WHITE, op(0x70));
    cv.text(tx, y + pad + 2.0, 15, ACCENT, &format!("UP NEXT{{\\1c&HF6F4F4&\\1a&H50&}}  \u{b7}  IN {left}S"), 1.0, 7, true);
    cv.text(tx, y + pad + 26.0, 31, WHITE, &ass::esc(series, ((avail / (31.0 * 0.56)) as usize).max(4)), 1.0, 7, true);
    cv.text(tx, y + pad + 66.0, 19, (244, 244, 246), &ass::esc(episode, ((avail / (19.0 * 0.52)) as usize).max(4)), op(0x40), 7, false);
    let (by, bh) = (y + h - pad - 40.0, 40.0);
    cv.shape(&rrect(tx - 4.0, by - 4.0, 154.0, bh + 8.0, (bh + 8.0) / 2.0), WHITE, op(0xC0));
    cv.shape(&rrect(tx, by, 146.0, bh, bh / 2.0), WHITE, 1.0);
    cv.glyph(tx + 20.0, by + 20.0, 14.0, "confirm");
    cv.text(tx + 43.0, by + 20.0, 17, DARK, "Play Now", 1.0, 4, true);
    let kx = tx + 158.0;
    if kx + 190.0 <= x + w - pad {
        cv.shape(&rrect(kx, by, 190.0, bh, bh / 2.0), WHITE, op(0xDC));
        cv.glyph(kx + 20.0, by + 20.0, 14.0, "back");
        cv.text(kx + 43.0, by + 20.0, 17, WHITE, "Keep Watching", 1.0, 4, true);
    }
    let clip = |x1: f64| format!("\\clip({},{},{},{})", x as i64, (y + h - 4.0) as i64, x1 as i64, (y + h) as i64);
    cv.shape_x(&rrect(x, y, w, h, r), WHITE, op(0xE6), 0, &clip(x + w));
    let barw = (w * frac).clamp(0.0, w);
    if barw >= 1.0 {
        cv.shape_x(&rrect(x, y, w, h, r), ACCENT, 1.0, 0, &clip(x + barw));
    }
    cv.ass()
}

// ----------------------------------------------------------------------------- window
/// HyllFlix in front again after the film (Windows only lets the foreground process hand the focus on, so join the
/// foreground window's input queue for a moment, like the Python version's SetForegroundWindow + activateWindow).
fn bring_back(app: &AppHandle) {
    let Some(w) = app.get_webview_window("main") else { return };
    if crate::test_window() {
        return; // an off-screen test window never takes the focus from whoever is using the PC
    }
    let _ = w.unminimize();
    let _ = w.set_focus();
    #[cfg(windows)]
    if let Ok(h) = w.hwnd() {
        use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
        use windows_sys::Win32::UI::WindowsAndMessaging::{BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow};
        unsafe {
            let ours = h.0 as windows_sys::Win32::Foundation::HWND;
            let fg = GetForegroundWindow();
            if fg != ours {
                let fg_thread = GetWindowThreadProcessId(fg, std::ptr::null_mut());
                let me = GetCurrentThreadId();
                let attached = fg_thread != 0 && fg_thread != me && AttachThreadInput(me, fg_thread, 1) != 0;
                BringWindowToTop(ours);
                SetForegroundWindow(ours);
                if attached {
                    AttachThreadInput(me, fg_thread, 0);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_like_python() {
        let req = json!({"itemId": "a", "streamUrl": "http://s/Videos/a/stream?static=true&api_key=K", "title": "Film",
                         "subtitle": "2003", "startTicks": 600_000_000i64, "subMode": "none",
                         "externalSubs": [{"url": "http://s/sub.srt"}]});
        let a = build_argv(&req, &defaults(), r"\\.\pipe\x", Path::new("C:/l.log"), Some((0, 42)));
        assert!(a.contains(&"--force-media-title=Film - 2003".to_string()));
        assert!(a.contains(&"--start=60.000".to_string()));
        assert!(a.contains(&"--sid=no".to_string()));
        assert!(a.contains(&"--background=color".to_string()));
        assert!(a.contains(&"--osc=no".to_string()));
        assert!(!a.iter().any(|x| x.starts_with("--d3d11-adapter")));
        // nothing that carries the token reaches mpv's command line
        assert!(!a.iter().any(|x| x.contains("api_key") || x.contains("http://s/")), "{a:?}");
        assert!(a.contains(&"--idle=once".to_string()));
        assert!(a.contains(&"--tls-verify=yes".to_string()));
        assert!(!ass_card("Show", "S1:E2 \u{b7} Pilot", 7, 0.3, "xbox", false).is_empty());
        assert_eq!(hud_titles(&json!({"title": "Show", "episodeCode": "S1:E2", "episodeTitle": "Pilot"})).1, "S1:E2 \u{b7} Pilot");
    }

    #[test]
    fn report_body() {
        let info = Info { item_id: "i".into(), media_source_id: String::new(), play_session_id: "p".into() };
        let b = Reporter::body(&info, 123.0, true, Some("Pause"), false);
        assert_eq!(b["MediaSourceId"], "i");
        assert_eq!(b["IsPaused"], true);
        assert_eq!(b["EventName"], "Pause");
        let stopped = Reporter::body(&info, 5.0, false, None, true);
        assert!(stopped.get("IsPaused").is_none());
        assert_eq!(header_value("a\"b,c"), "a b c");
    }
}
