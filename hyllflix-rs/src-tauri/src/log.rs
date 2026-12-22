//! HyllFlix's log: `logs\hyllflix.log` in the data folder (moved to hyllflix.old.log when it passes 2 MB), and stderr
//! in debug builds. The page's bridge.log() lands here too; MPV's own log (player/) sits beside it. Never pass a token in.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

static FILE: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static DIR: OnceLock<PathBuf> = OnceLock::new();
const MAX_BYTES: u64 = 2 * 1024 * 1024;

/// `data` is the data folder; the logs go in its `logs` folder (earlier builds wrote them straight into `data`).
pub fn init(data: &std::path::Path) {
    let dir = data.join("logs");
    let _ = fs::create_dir_all(&dir);
    for name in ["hyllflix.log", "hyllflix.old.log", "hyllflix_mpv.log"] {
        let old = data.join(name);
        if old.is_file() {
            if dir.join(name).exists() {
                let _ = fs::remove_file(&old);
            } else {
                let _ = fs::rename(&old, dir.join(name));
            }
        }
    }
    let _ = DIR.set(dir.clone());
    let path = dir.join("hyllflix.log");
    if fs::metadata(&path).map(|m| m.len() > MAX_BYTES).unwrap_or(false) {
        let _ = fs::rename(&path, dir.join("hyllflix.old.log"));
    }
    let _ = FILE.set(Mutex::new(Some(path)));
}

/// The logs folder (None before init).
pub fn dir() -> Option<PathBuf> {
    DIR.get().cloned()
}

fn stamp() -> String {
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (h, m, s) = ((secs / 3600) % 24, (secs / 60) % 60, secs % 60);
    format!("{h:02}:{m:02}:{s:02}Z")
}

pub fn line(msg: &str) {
    let text = format!("{} {}", stamp(), msg);
    #[cfg(debug_assertions)]
    eprintln!("{text}");
    if let Some(lock) = FILE.get() {
        if let Ok(guard) = lock.lock() {
            if let Some(path) = guard.as_ref() {
                if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(path) {
                    let _ = writeln!(f, "{text}");
                }
            }
        }
    }
}
