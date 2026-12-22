//! Console-style mouse pointer, done by Windows itself (the page's `cursor: none` alone is not enough: WebView2 only
//! redraws the pointer when the mouse moves, so a pointer left still over HyllFlix stayed on screen).
//!
//! A thread watches the pointer. Once it has not moved for HIDE_AFTER while it is over HyllFlix's window (or straight
//! away after a controller press), the pointer is hidden with SetCursor(NULL) on the window's own thread (WebView2's
//! window is a child of ours, so they share the pointer) and the page gets its hy-cursor-hidden class too, so its own
//! pointer updates agree. Moving the mouse brings it back as usual. Never touches the pointer over any other window
//! (MPV hides its own with --cursor-autohide). `--show-cursor` turns all of this off.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

pub const HIDE_AFTER: Duration = Duration::from_millis(2500);

/// Set by pad.rs on a controller press: hide now rather than after HIDE_AFTER.
pub static HIDE_NOW: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
pub fn start(app: AppHandle, pad: Arc<crate::pad::PadShared>) {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, GetCursorPos, SetCursor, WindowFromPoint, GA_ROOT};

    std::thread::Builder::new()
        .name("hyllflix-cursor".into())
        .spawn(move || {
            let mut last = POINT { x: i32::MIN, y: i32::MIN };
            let mut still_since = Instant::now();
            let mut hidden = false;
            let mut applied = Instant::now() - Duration::from_secs(10);
            loop {
                std::thread::sleep(Duration::from_millis(200));
                let mut pt = POINT { x: 0, y: 0 };
                if unsafe { GetCursorPos(&mut pt) } == 0 {
                    continue; // locked screen / secure desktop
                }
                if pt.x != last.x || pt.y != last.y {
                    let first = last.x == i32::MIN;
                    last = pt;
                    if !first {
                        still_since = Instant::now();
                        hidden = false; // Windows shows it again on the move (WM_SETCURSOR)
                        HIDE_NOW.store(false, Ordering::Relaxed);
                        continue;
                    }
                }
                let ours = pad.hwnd.load(Ordering::Relaxed);
                let over = ours != 0 && unsafe { GetAncestor(WindowFromPoint(pt), GA_ROOT) } as isize == ours;
                let now_req = HIDE_NOW.swap(false, Ordering::Relaxed);
                if !over {
                    hidden = false;
                    continue;
                }
                if !(now_req || hidden || still_since.elapsed() >= HIDE_AFTER) {
                    continue;
                }
                // hide, and keep it hidden (once a second) in case the page sets a pointer again
                if hidden && applied.elapsed() < Duration::from_secs(1) {
                    continue;
                }
                let was_hidden = hidden;
                hidden = true;
                applied = Instant::now();
                let _ = app.run_on_main_thread(|| unsafe {
                    SetCursor(std::ptr::null_mut());
                });
                if !was_hidden {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.eval("window.__hyllCursorHide && window.__hyllCursorHide()");
                    }
                }
            }
        })
        .ok();
}

#[cfg(not(windows))]
pub fn start(_app: AppHandle, _pad: Arc<crate::pad::PadShared>) {}
