// HyllFlix (Rust / Tauri). The page is the Python version's (addons/auraflix/index.html, embedded in the exe); this
// side gives it what a browser cannot: storage for sign-ins with the tokens sealed by Windows, the controller
// (pad.rs: keys into the page + which button icons to draw), the log, quitting.
//
//   hyllflix.exe                fullscreen, no border (F11: fullscreen <-> window)
//   hyllflix.exe --windowed     1600x900 window with a title bar
//   hyllflix.exe --show-cursor  keep the mouse pointer (normally hidden until the mouse moves, like a console)
// Log: <data folder>\logs\hyllflix.log (MPV's beside it). Speed flags and no power throttling: perf.rs.
//
// Page -> Rust commands (bridge.js TauriBridge): device_info, load_session, save_session, clear_session,
// load_profiles, save_profiles, log_line, booted, exit_app, and playback (player/): play, stop_playback,
// set_up_next, player_info, and Voice Search (voice.rs): voice_info, prepare_voice, set_voice_hints, start_voice,
// stop_voice, and updates from GitHub (update.rs): update_check, update_install. Playback states come back through
// window.__hyllPlayback(state), voice events through window.__hyllVoice(reqId, event), update progress through
// window.__hyllUpdate(event).
// Opening HyllFlix while it is already running brings the running window to the front instead.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod cursor;
mod discover;
mod log;
mod pad;
mod perf;
mod player;
mod store;
mod update;
mod voice;

use serde_json::{json, Value};
use tauri::window::Color;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};

use pad::PadShared;
use player::Player;
use voice::Voice;
use store::Store;

/// HyllFlix's version: the installer's (tauri.conf.json, falling back to Cargo.toml), read once at start-up.
pub static VERSION: std::sync::OnceLock<String> = std::sync::OnceLock::new();
pub fn version() -> &'static str {
    VERSION.get().map(|s| s.as_str()).unwrap_or(env!("CARGO_PKG_VERSION"))
}

/// The navigation lock: the window only ever shows HyllFlix's own page (http://tauri.localhost on Windows).
fn own_page(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "about" => url.path() == "blank",
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// "scheme://host" only: a blocked address never puts its path or query (which may hold a token) in the log.
fn origin_of(url: &tauri::Url) -> String {
    format!("{}://{}", url.scheme(), url.host_str().unwrap_or(""))
}

/// Opens a web link in the person's normal browser instead of inside HyllFlix.
fn open_in_browser(url: &tauri::Url) {
    if !matches!(url.scheme(), "http" | "https") {
        return;
    }
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let (verb, target) = (wide("open"), wide(url.as_str()));
        ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), target.as_ptr(), std::ptr::null(), std::ptr::null(), 1);
    }
}

/// Anything that ends HyllFlix leaves a line in the log: a Rust panic (any thread) and a Windows-level crash.
fn crash_logging() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let t = std::thread::current();
        log::line(&format!("PANIC in thread {:?}: {info}", t.name().unwrap_or("?")));
        default(info);
    }));
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Diagnostics::Debug::{SetUnhandledExceptionFilter, EXCEPTION_POINTERS};
        unsafe extern "system" fn filter(e: *const EXCEPTION_POINTERS) -> i32 {
            let (code, addr) = if e.is_null() || (*e).ExceptionRecord.is_null() {
                (0, 0)
            } else {
                let r = &*(*e).ExceptionRecord;
                (r.ExceptionCode as u32, r.ExceptionAddress as usize)
            };
            log::line(&format!("CRASH: Windows exception 0x{code:08X} at 0x{addr:X} in thread {:?}", std::thread::current().name()));
            0 // EXCEPTION_CONTINUE_SEARCH: Windows' normal crash handling goes on
        }
        SetUnhandledExceptionFilter(Some(filter));
    }
}

/// Debug builds started with HYLLFLIX_TEST_POS: an off-screen test copy that never takes the focus or the controller.
pub fn test_window() -> bool {
    cfg!(debug_assertions) && std::env::var_os("HYLLFLIX_TEST_POS").is_some()
}

fn device_name() -> String {
    format!("HyllFlix ({})", std::env::var("COMPUTERNAME").unwrap_or_else(|_| "PC".into()))
}

#[tauri::command]
fn device_info(store: State<Store>, pad: State<Arc<PadShared>>) -> Value {
    json!({
        "deviceId": store.device_id(),
        "deviceName": device_name(),
        "version": version(),
        "secureStorage": store::secure_storage(),
        "controller": pad.glyph_state(),
    })
}

#[tauri::command]
fn load_session(store: State<Store>) -> Value {
    store.load_session()
}

#[tauri::command]
fn save_session(store: State<Store>, session: Value) -> bool {
    store.save_session(&session)
}

#[tauri::command]
fn clear_session(store: State<Store>) -> bool {
    store.clear_session()
}

#[tauri::command]
fn load_profiles(store: State<Store>) -> Value {
    store.load_profiles()
}

#[tauri::command]
fn save_profiles(store: State<Store>, data: Value) -> bool {
    store.save_profiles(&data)
}

#[tauri::command]
fn log_line(message: String) {
    let msg: String = message.chars().take(2000).collect();
    log::line(&format!("[page] {msg}"));
}

/// The page's first screen is up (login / profiles / home).
#[tauri::command]
fn booted(stage: String) {
    log::line(&format!("HyllFlix started ({stage})"));
}

/// The page's Exit ("Are you sure you want to quit HyllFlix?" -> Exit).
#[tauri::command]
fn exit_app(app: AppHandle, player: State<Arc<Player>>, voice: State<Arc<Voice>>) {
    log::line("exit");
    voice.shutdown();
    if player.active() {
        player.stop(); // MPV closes and Jellyfin gets the final position first
        let t = std::time::Instant::now();
        while player.active() && t.elapsed() < std::time::Duration::from_secs(4) {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
    app.exit(0);
}

/// Play in MPV: {ok, player} or {ok: false, error, message} (blocked: also title / steps / path).
#[tauri::command]
fn play(store: State<Store>, player: State<Arc<Player>>, payload: Value) -> Value {
    player.play(payload, store.load_session(), store.device_id(), device_name())
}

#[tauri::command]
fn stop_playback(player: State<Arc<Player>>) {
    player.stop();
}

/// The episode MPV rolls into after the credits (null clears it).
#[tauri::command]
fn set_up_next(player: State<Arc<Player>>, payload: Value) {
    player.set_up_next(if payload.is_object() { Some(payload) } else { None });
}

#[tauri::command]
fn player_info(player: State<Arc<Player>>) -> Value {
    player.info()
}

#[tauri::command]
fn voice_info(voice: State<Arc<Voice>>) -> Value {
    voice.info()
}

/// Search opened: load the recognizer now so the microphone button answers at once.
#[tauri::command]
fn prepare_voice(voice: State<Arc<Voice>>, lang: String) {
    voice.prepare(&lang);
}

/// The library's titles [{say, title}]: recognised as titles next to free dictation.
#[tauri::command]
fn set_voice_hints(voice: State<Arc<Voice>>, hints: Value, lang: String) {
    let v = voice.inner().clone();
    std::thread::spawn(move || v.set_hints(&hints, &lang));
}

#[tauri::command]
fn start_voice(voice: State<Arc<Voice>>, req: String, lang: String) {
    voice.start(&req, &lang);
}

#[tauri::command]
fn stop_voice(voice: State<Arc<Voice>>, req: String) {
    voice.cancel(if req.is_empty() { None } else { Some(req.as_str()) });
}

/// Runs in the page before its own scripts, on every load:
///  - console-style mouse pointer: hidden from the start; a real mouse move / click / wheel shows it, and it hides
///    again after 2.5 s without the mouse or at once on any key or controller press (the pad arrives as key events)
///  - F11: fullscreen <-> window
const PAGE_INIT: &str = r#"(function () {
  addEventListener("keydown", function (e) {
    if (e.key !== "F11" || !e.isTrusted) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (!e.repeat && window.__TAURI__) window.__TAURI__.core.invoke("toggle_fullscreen");
  }, true);
  if (!__HIDE__) return;
  var hidden = true, timer = 0, lx = null, ly = null;
  function apply() {
    var d = document, e = d.documentElement;
    if (!e) return;
    if (!d.getElementById("hy-cursor-css")) {
      var s = d.createElement("style"); s.id = "hy-cursor-css";
      s.textContent = "html.hy-cursor-hidden, html.hy-cursor-hidden * { cursor: none !important; }";
      (d.head || e).appendChild(s);
    }
    e.classList.toggle("hy-cursor-hidden", hidden);
  }
  function hide() { clearTimeout(timer); if (!hidden) { hidden = true; apply(); } }
  window.__hyllCursorHide = hide;                                          // cursor.rs, once the mouse sits still
  function reveal() { if (hidden) { hidden = false; apply(); } clearTimeout(timer); timer = setTimeout(hide, 2500); }
  addEventListener("mousemove", function (e) {
    if (!e.isTrusted || (e.screenX === lx && e.screenY === ly)) return;   // the page moving under a still mouse
    var first = lx === null; lx = e.screenX; ly = e.screenY;
    if (!first) reveal();                                                  // the window opening under the mouse
  }, true);
  addEventListener("mousedown", function (e) { if (e.isTrusted) reveal(); }, true);
  addEventListener("wheel", function (e) { if (e.isTrusted) reveal(); }, { capture: true, passive: true });
  addEventListener("keydown", hide, true);
  document.addEventListener("DOMContentLoaded", apply);
  apply();
})();"#;

/// F11 (the page's keydown, PAGE_INIT): fullscreen without a border <-> a 1600x900 window with a title bar.
#[tauri::command]
fn toggle_fullscreen(window: tauri::WebviewWindow) {
    let full = window.is_fullscreen().unwrap_or(false);
    if test_window() {
        log::line(&format!("F11: {} (test window: left as it is)", if full { "window" } else { "fullscreen" }));
        return; // an off-screen test copy must never jump onto the user's screen
    }
    if full {
        let _ = window.set_fullscreen(false);
        let _ = window.set_decorations(true);
        let _ = window.set_size(tauri::LogicalSize::new(1600.0, 900.0));
        let _ = window.center();
    } else {
        let _ = window.set_decorations(false);
        let _ = window.set_fullscreen(true);
    }
    log::line(&format!("F11: {}", if full { "window" } else { "fullscreen" }));
}

fn main() {
    crash_logging();
    let windowed = std::env::args().any(|a| a == "--windowed");
    let show_cursor = std::env::args().any(|a| a == "--show-cursor");
    let browser_args = perf::browser_args(); // before anything can start WebView2

    tauri::Builder::default()
        // must be first: a second HyllFlix hands over to this one and quits before opening anything
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
            log::line("HyllFlix was opened again - brought the running window to the front");
        }))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(update::Pending::default())
        .invoke_handler(tauri::generate_handler![
            device_info, load_session, save_session, clear_session, load_profiles, save_profiles, log_line, booted,
            exit_app, play, stop_playback, set_up_next, player_info, voice_info, prepare_voice, set_voice_hints,
            start_voice, stop_voice, toggle_fullscreen, update::update_check, update::update_install,
            discover::discover_servers
        ])
        .setup(move |app| {
            // HYLLFLIX_DATA_DIR: another data folder (tests; same variable as the Python version)
            let dir = match std::env::var_os("HYLLFLIX_DATA_DIR") {
                Some(d) if !d.is_empty() => std::path::PathBuf::from(d),
                _ => app.path().app_local_data_dir()?,
            };
            log::init(&dir);
            let _ = VERSION.set(app.package_info().version.to_string());
            log::line(&format!("HyllFlix {} (Rust) starting, data folder {}", version(), dir.display()));
            let store = Store::new(&dir);
            if let Some(from) = store.import_python_store() {
                log::line(&format!("brought the sign-ins over from {}", from.display()));
            }
            app.manage(store);
            let pad_shared = PadShared::new(&dir);
            app.manage(pad_shared.clone());
            let player = Player::new(&dir, pad_shared.clone());
            player.set_app(app.handle().clone());
            app.manage(player.clone());
            app.manage(Voice::new(app.handle().clone()));

            #[cfg(windows)]
            let before = unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() } as isize;
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("HyllFlix")
                .inner_size(1600.0, 900.0)
                .center()
                .fullscreen(!windowed)
                .decorations(windowed)
                .background_color(Color(0, 0, 0, 255))
                .focused(!test_window())
                .additional_browser_args(&browser_args)
                .initialization_script(&PAGE_INIT.replace("__HIDE__", if show_cursor { "false" } else { "true" }))
                .on_navigation(|url| {
                    let ok = own_page(url);
                    if !ok {
                        log::line(&format!("navigation lock: refused to leave HyllFlix for {}", origin_of(url)));
                    }
                    ok
                })
                .on_new_window(|url, _| {
                    let web = matches!(url.scheme(), "http" | "https");
                    log::line(&format!(
                        "navigation lock: pop-up refused for {}{}",
                        origin_of(&url),
                        if web { ", opened in the browser instead" } else { "" }
                    ));
                    open_in_browser(&url);
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;
            // debug builds only: HYLLFLIX_TEST_POS="x,y" puts a test window somewhere out of the way (off-screen)
            #[cfg(debug_assertions)]
            if let Some((x, y)) = std::env::var("HYLLFLIX_TEST_POS").ok().and_then(|v| {
                let (x, y) = v.split_once(',')?;
                Some((x.trim().parse::<i32>().ok()?, y.trim().parse::<i32>().ok()?))
            }) {
                let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
            }
            // the controller only drives HyllFlix while it is the window in front (pad.rs asks Windows)
            #[cfg(windows)]
            if let Ok(h) = win.hwnd() {
                pad_shared.hwnd.store(h.0 as isize, Ordering::Relaxed);
            }
            // a test window must never take the keyboard or the controller from whatever the user is doing
            #[cfg(windows)]
            if test_window() {
                if let Ok(h) = win.hwnd() {
                    use windows_sys::Win32::UI::WindowsAndMessaging::*;
                    let hw = h.0 as windows_sys::Win32::Foundation::HWND;
                    unsafe {
                        let ex = GetWindowLongPtrW(hw, GWL_EXSTYLE);
                        SetWindowLongPtrW(hw, GWL_EXSTYLE, ex | WS_EX_NOACTIVATE as isize);
                        if GetForegroundWindow() == hw && before != 0 {
                            SetForegroundWindow(before as windows_sys::Win32::Foundation::HWND);
                        }
                    }
                }
            }
            if !test_window() {
                let _ = win.set_focus();                   // opened from another program: make it the active window
            }
            if !show_cursor && !test_window() {
                cursor::start(app.handle().clone(), pad_shared.clone()); // the Windows pointer itself (cursor.rs)
            }
            pad::start(app.handle().clone(), pad_shared, player);
            perf::keep_awake();
            Ok(())
        })
        .on_window_event(|_w, e| match e {
            tauri::WindowEvent::CloseRequested { .. } => log::line("window: close requested"),
            tauri::WindowEvent::Destroyed => log::line("window: destroyed"),
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("HyllFlix could not start")
        .run(|_app, e| match e {
            tauri::RunEvent::ExitRequested { code, .. } => log::line(&format!("exit requested (code {code:?})")),
            tauri::RunEvent::Exit => log::line("HyllFlix closed"),
            _ => {}
        });
}
