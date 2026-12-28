//! Keeps HyllFlix quick after it has sat idle (port of aura_perf.py):
//!   browser_args()   WebView2 flags: GPU rasterisation, no renderer backgrounding / timer throttling / occlusion
//!                    tracking (a fullscreen window must never be treated as hidden), no GPU-process crash limit (a
//!                    film on a dual-GPU laptop can reset the GPU; without the limit Chromium comes back accelerated
//!                    instead of falling to software rendering for the rest of the session)
//!   keep_awake()     HyllFlix and its WebView2 processes opted out of Windows' EcoQoS power throttling, which would
//!                    otherwise run an idle-looking page on slow clocks (re-checked every 15 s for new processes)

/// Flags WebView2 takes on its command line. Tauri's own defaults (the --disable-features list) are kept, because
/// setting additional_browser_args replaces them.
const FLAGS: [&str; 8] = [
    "--ignore-gpu-blocklist",
    "--enable-gpu-rasterization",
    "--enable-zero-copy",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-gpu-process-crash-limit",
    "--autoplay-policy=no-user-gesture-required", // trailers start with sound from a controller press (not a click)
];
const DISABLE_FEATURES: [&str; 4] = ["msWebOOUI", "msPdfOOUI", "msSmartScreenProtection", "CalculateNativeWinOcclusion"];

/// `extra` (e.g. WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS) + ours, no repeats; every --disable-features list becomes one.
pub fn merge_args(extra: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut feats: Vec<String> = Vec::new();
    for p in extra.split_whitespace().chain(FLAGS.iter().copied()) {
        if let Some(list) = p.strip_prefix("--disable-features=") {
            feats.extend(list.split(',').filter(|f| !f.is_empty()).map(String::from));
        } else if !out.iter().any(|o| o == p) {
            out.push(p.to_string());
        }
    }
    feats.extend(DISABLE_FEATURES.iter().map(|f| f.to_string()));
    let mut uniq: Vec<String> = Vec::new();
    for f in feats {
        if !uniq.contains(&f) {
            uniq.push(f);
        }
    }
    out.push(format!("--disable-features={}", uniq.join(",")));
    out.join(" ")
}

/// WebView2's own environment switches: another runtime, another profile folder, extra browser arguments (remote
/// debugging, which would let any program on the PC read the page and the sign-in), or a script debugger.
const WEBVIEW2_VARS: [&str; 6] = [
    "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
    "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
    "WEBVIEW2_USER_DATA_FOLDER",
    "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
    "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
    "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER",
];

/// The browser arguments for the window. Debug builds fold WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS in (tests: the
/// DevTools port). Real releases ignore every WebView2 switch: they are cleared before WebView2 can read them.
pub fn browser_args() -> String {
    let extra = if cfg!(debug_assertions) { std::env::var(WEBVIEW2_VARS[0]).unwrap_or_default() } else { String::new() };
    for var in WEBVIEW2_VARS {
        if cfg!(debug_assertions) && var != WEBVIEW2_VARS[0] {
            continue; // debug builds keep the rest (a runtime or debugger picked on purpose)
        }
        if std::env::var_os(var).is_some() {
            std::env::remove_var(var);
        }
    }
    merge_args(&extra)
}

#[cfg(windows)]
mod win {
    use std::collections::{HashMap, HashSet};
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, ProcessPowerThrottling, SetProcessInformation, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION, PROCESS_POWER_THROTTLING_STATE,
        PROCESS_SET_INFORMATION,
    };

    /// One process out of EcoQoS (execution speed) and timer-resolution throttling. Windows 10 1709+.
    fn unthrottle(pid: u32) -> bool {
        let st = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
            StateMask: 0,
        };
        unsafe {
            let own = pid == std::process::id();
            let h = if own { GetCurrentProcess() } else { OpenProcess(PROCESS_SET_INFORMATION, 0, pid) };
            if h.is_null() {
                return false;
            }
            let ok = SetProcessInformation(
                h,
                ProcessPowerThrottling,
                &st as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
            ) != 0;
            if !own {
                CloseHandle(h);
            }
            ok
        }
    }

    /// This process and every process under it (WebView2's browser process is our child, its renderers its children).
    fn family() -> Vec<u32> {
        let me = std::process::id();
        let mut parent: HashMap<u32, u32> = HashMap::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap.is_null() {
                return vec![me];
            }
            let mut e: PROCESSENTRY32W = std::mem::zeroed();
            e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snap, &mut e) != 0;
            while ok {
                parent.insert(e.th32ProcessID, e.th32ParentProcessID);
                ok = Process32NextW(snap, &mut e) != 0;
            }
            CloseHandle(snap);
        }
        let mut out = vec![me];
        let mut i = 0;
        while i < out.len() {
            let p = out[i];
            let kids: Vec<u32> = parent.iter().filter(|(c, pp)| **pp == p && **c != 0).map(|(c, _)| *c).collect();
            for c in kids {
                if !out.contains(&c) {
                    out.push(c); // a reused pid can look like its own ancestor: never twice
                }
            }
            i += 1;
            if out.len() > 256 {
                break;
            }
        }
        out
    }

    pub fn keep_awake() {
        std::thread::Builder::new()
            .name("hyllflix-awake".into())
            .spawn(|| {
                let mut done: HashSet<u32> = HashSet::new();
                let mut first = true;
                loop {
                    let pids = family();
                    let fresh: Vec<u32> = pids.iter().copied().filter(|p| !done.contains(p)).collect();
                    let ok = fresh.iter().filter(|p| unthrottle(**p)).count();
                    done.extend(fresh.iter().copied());
                    if first || ok > 0 {
                        crate::log::line(&format!(
                            "power throttling off for {ok} process(es){}",
                            if ok == 0 && !fresh.is_empty() { " (not supported here)" } else { "" }
                        ));
                        first = false;
                    }
                    let alive: HashSet<u32> = pids.into_iter().collect();
                    done.retain(|p| alive.contains(p)); // pids get reused: forget the ones that exited
                    std::thread::sleep(std::time::Duration::from_secs(if done.len() < 3 { 3 } else { 15 }));
                }
            })
            .ok();
    }
}

#[cfg(windows)]
pub use win::keep_awake;
#[cfg(not(windows))]
pub fn keep_awake() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn merges_without_repeats() {
        let a = merge_args("--remote-debugging-port=9333 --enable-zero-copy --disable-features=Foo,CalculateNativeWinOcclusion");
        assert!(a.starts_with("--remote-debugging-port=9333 --enable-zero-copy "));
        assert_eq!(a.matches("--enable-zero-copy").count(), 1);
        assert_eq!(a.matches("--disable-features=").count(), 1);
        assert!(a.ends_with("--disable-features=Foo,CalculateNativeWinOcclusion,msWebOOUI,msPdfOOUI,msSmartScreenProtection"));
        assert!(merge_args("").contains("--disable-gpu-process-crash-limit"));
    }
}
