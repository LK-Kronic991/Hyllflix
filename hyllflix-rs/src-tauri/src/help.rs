//! "What's new" after an update, and Settings' Help & Feedback (report a problem, open the logs folder).

use serde_json::{json, Value};
use std::path::PathBuf;

/// Where people report problems: opened in their normal browser. Fixed here: the page cannot pick another address.
pub const ISSUES_URL: &str = "https://github.com/LK-Kronic991/Hyllflix/issues/new";

/// The release notes, built in by dev/release.ps1 (HYLLFLIX_RELEASE_NOTES). Debug builds may set HYLLFLIX_TEST_NOTES.
fn notes() -> String {
    if cfg!(debug_assertions) {
        if let Ok(n) = std::env::var("HYLLFLIX_TEST_NOTES") {
            return n;
        }
    }
    option_env!("HYLLFLIX_RELEASE_NOTES").unwrap_or("").trim().to_string()
}

fn data_dir() -> Option<PathBuf> {
    crate::log::dir()?.parent().map(PathBuf::from)
}

/// "0.1.10" > "0.1.9": numeric, part by part.
pub fn newer(a: &str, b: &str) -> bool {
    let parts = |s: &str| s.split(|c| c == '.' || c == '-').map(|p| p.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (a, b) = (parts(a), parts(b));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    false
}

/// Shown once, on the first start of a newer version: {version, notes}, or null.
/// No card on a first install (nothing to compare with and nobody signed in yet). Copies from before this existed
/// have no last_version.txt but do have a sign-in file: they count as an update.
#[tauri::command]
pub fn whats_new() -> Value {
    let Some(dir) = data_dir() else { return Value::Null };
    let file = dir.join("last_version.txt");
    let current = crate::version().to_string();
    let last = std::fs::read_to_string(&file).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let _ = std::fs::write(&file, &current);
    let updated = match &last {
        Some(l) => newer(&current, l),
        None => dir.join("auraflix_session.json").exists(),
    };
    let notes = notes();
    if !updated || notes.is_empty() {
        return Value::Null;
    }
    crate::log::line(&format!("what's new: showing {current} (was {})", last.as_deref().unwrap_or("unknown")));
    json!({ "version": current, "notes": notes })
}

/// Opens a folder or a web address with Windows (Explorer / the normal browser).
pub fn shell_open(target: &str) {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let (verb, t) = (wide("open"), wide(target));
        ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), t.as_ptr(), std::ptr::null(), std::ptr::null(), 1);
    }
}

#[cfg(windows)]
fn copy_to_clipboard(text: &str) -> bool {
    use windows_sys::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    const CF_UNICODETEXT: u32 = 13;
    let wide: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return false;
        }
        EmptyClipboard();
        let mem = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2);
        let ok = if mem.is_null() {
            false
        } else {
            let p = GlobalLock(mem) as *mut u16;
            if p.is_null() {
                GlobalFree(mem);
                false
            } else {
                std::ptr::copy_nonoverlapping(wide.as_ptr(), p, wide.len());
                GlobalUnlock(mem);
                let set = !SetClipboardData(CF_UNICODETEXT, mem).is_null();
                if !set {
                    GlobalFree(mem);
                }
                set
            }
        };
        CloseClipboard();
        ok
    }
}

#[cfg(not(windows))]
fn copy_to_clipboard(_: &str) -> bool {
    false
}

/// "Windows 11 Home 24H2 (build 26100.2605)", from the registry.
#[cfg(windows)]
fn windows_version() -> String {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let key = wide(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
    let text = |name: &str| -> String {
        let mut buf = [0u16; 256];
        let mut len = (buf.len() * 2) as u32;
        let n = wide(name);
        let r = unsafe {
            RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), n.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut len)
        };
        if r != 0 {
            return String::new();
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end])
    };
    let mut ubr: u32 = 0;
    let mut len = 4u32;
    let n = wide("UBR");
    unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, key.as_ptr(), n.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut ubr as *mut u32).cast(), &mut len);
    }
    let build = text("CurrentBuild");
    let major = if build.parse::<u32>().unwrap_or(0) >= 22000 { "Windows 11" } else { "Windows 10" };
    let edition = text("EditionID");
    format!("{major} {edition} {} (build {build}.{ubr})", text("DisplayVersion")).replace("  ", " ")
}

#[cfg(not(windows))]
fn windows_version() -> String {
    std::env::consts::OS.into()
}

/// The text "Report a Problem" copies: versions and hardware only. No server address, account, title or log lines.
pub fn details(page: &Value, pad: &Value, mpv: bool) -> String {
    let s = |k: &str| page.get(k).and_then(Value::as_str).unwrap_or("").chars().filter(|c| !c.is_control()).take(80).collect::<String>();
    let controller = match (pad.get("connected").and_then(Value::as_bool), pad.get("theme").and_then(Value::as_str)) {
        (Some(true), Some(t)) => format!("connected ({t} buttons)"),
        _ => "none connected".into(),
    };
    let dash = |v: String| if v.is_empty() { "unknown".to_string() } else { v };
    [
        format!("HyllFlix: {}", crate::version()),
        format!("Windows: {}", windows_version()),
        format!("WebView2: {}", dash(tauri::webview_version().unwrap_or_default())),
        format!("mpv: {}", if mpv { "found" } else { "NOT found" }),
        format!("Controller: {controller}"),
        format!("Screen: {}", dash(s("screen"))),
        format!("Jellyfin server: {}", dash(s("server"))),
    ]
    .join("\n")
}

/// Settings > Report a Problem: copies the details, then opens the GitHub "new issue" page in the browser.
#[tauri::command]
pub fn report_problem(page: Value, pad: tauri::State<std::sync::Arc<crate::pad::PadShared>>,
                      player: tauri::State<std::sync::Arc<crate::player::Player>>) -> Value {
    crate::log::scrub_all();
    let text = details(&page, &pad.glyph_state(), player.mpv_found());
    let copied = copy_to_clipboard(&format!("**What happened:**\n\n\n**Details** (from HyllFlix):\n```\n{text}\n```\n"));
    crate::log::line(&format!("report a problem: details copied {copied}, opening GitHub"));
    shell_open(ISSUES_URL);
    json!({ "copied": copied, "details": text })
}

/// Settings > Open Logs Folder.
#[tauri::command]
pub fn open_logs() -> bool {
    let Some(dir) = crate::log::dir() else { return false };
    crate::log::line("open logs folder");
    crate::log::scrub_all();
    shell_open(&dir.to_string_lossy());
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_by_number() {
        assert!(newer("0.1.10", "0.1.9"));
        assert!(newer("0.2.0", "0.1.99"));
        assert!(!newer("0.1.3", "0.1.3"));
        assert!(!newer("0.1.2", "0.1.3"));
        assert!(newer("1.0", "0.9.9"));
    }

    #[test]
    fn details_hold_no_personal_text() {
        let page = json!({ "screen": "3840x2160 @1.5x", "server": "10.11.8\u{7}" });
        let text = details(&page, &json!({ "connected": true, "theme": "xbox" }), true);
        assert!(text.contains("Jellyfin server: 10.11.8\n") || text.ends_with("Jellyfin server: 10.11.8"));
        assert!(text.contains("Controller: connected (xbox buttons)"));
        assert!(!text.contains('\u{7}'));
    }
}
