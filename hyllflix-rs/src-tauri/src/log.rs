//! HyllFlix's log: `logs\hyllflix.log` in the data folder (moved to hyllflix.old.log when it passes 2 MB), and stderr
//! in debug builds. The page's bridge.log() lands here too; MPV's own log (player/) sits beside it. Never pass a token in.
//!
//! Logs get attached to bug reports, so nothing identifying is kept: every line is blanked as it is written (IP
//! addresses -> <ip>, server addresses in links -> <server>, the Windows user name -> <user>, tokens -> <hidden>).
//! MPV writes its own log, so `scrub_all` blanks the files themselves: at start-up, after each film, and before the
//! logs folder is opened or a problem reported.

use regex::Regex;
use std::borrow::Cow;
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
    scrub_all();
}

struct Scrub {
    secret: Regex,
    header: Regex,
    url: Regex,
    v4: Regex,
    v6: Regex,
    home: Regex,
    user: Option<Regex>,
}

fn scrubber() -> &'static Scrub {
    static S: OnceLock<Scrub> = OnceLock::new();
    S.get_or_init(|| {
        let name = std::env::var("USERNAME").unwrap_or_default();
        Scrub {
            secret: Regex::new(r#"(?i)\b(api_?key|access_?token|token|password|pw)=([^&\s"']+)"#).unwrap(),
            header: Regex::new(r#"(?i)(x-emby-token|x-mediabrowser-token|authorization)(["']?\s*[:=]\s*["']?)([^"',\r\n]+)"#).unwrap(),
            url: Regex::new(r#"(?i)\b(https?|wss?|rtsp|rtmp|ftp|smb)://(\[[^\]\s]*\]|[^/\s:'"?#\]]+)"#).unwrap(),
            v4: Regex::new(r"\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b").unwrap(),
            v6: Regex::new(r"(?i)\[?(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?:%\w+)?\]?").unwrap(),
            home: Regex::new(r#"(?i)\b([a-z]:[\\/]+users[\\/]+)([^\\/\s'"]+)"#).unwrap(),
            user: (name.chars().count() >= 3)
                .then(|| Regex::new(&format!(r"(?i)\b{}\b", regex::escape(&name))).ok())
                .flatten(),
        }
    })
}

fn local_host(h: &str) -> bool {
    let h = h.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    h == "localhost" || h.ends_with(".localhost") || h.starts_with("127.") || h == "::1"
}

/// The text with IP addresses, server addresses, the Windows user name and tokens blanked out.
pub fn redact(text: &str) -> Cow<'_, str> {
    let s = scrubber();
    let mut t: Cow<str> = Cow::Borrowed(text);
    let apply = |t: &mut Cow<str>, f: &dyn Fn(&str) -> Cow<str>| {
        if let Cow::Owned(o) = f(t) {
            *t = Cow::Owned(o);
        }
    };
    apply(&mut t, &|x| s.secret.replace_all(x, "${1}=<hidden>"));
    apply(&mut t, &|x| s.header.replace_all(x, "${1}${2}<hidden>"));
    apply(&mut t, &|x| {
        s.url.replace_all(x, |c: &regex::Captures| {
            if local_host(&c[2]) { c[0].to_string() } else { format!("{}://<server>", &c[1]) }
        })
    });
    apply(&mut t, &|x| {
        s.v4.replace_all(x, |c: &regex::Captures| {
            let ok = (1..=4).all(|i| c[i].parse::<u16>().map(|n| n <= 255).unwrap_or(false));
            if ok && !c[0].starts_with("127.") && &c[0] != "0.0.0.0" { "<ip>".to_string() } else { c[0].to_string() }
        })
    });
    apply(&mut t, &|x| {
        s.v6.replace_all(x, |c: &regex::Captures| {
            let m = &c[0];
            let colons = m.matches(':').count();
            // a real IPv6 address: "::" or 5+ colons, and at least one digit (never a time like 23:59:58)
            let looks = (m.contains("::") || colons >= 5) && m.chars().any(|ch| ch.is_ascii_digit()) && !local_host(m);
            if looks { "<ip>".to_string() } else { m.to_string() }
        })
    });
    apply(&mut t, &|x| s.home.replace_all(x, "${1}<user>"));
    if let Some(u) = &s.user {
        apply(&mut t, &|x| u.replace_all(x, "<user>"));
    }
    t
}

/// Blanks the log files themselves (MPV's included, which HyllFlix does not write line by line).
pub fn scrub_all() {
    let Some(dir) = dir() else { return };
    let _guard = FILE.get().and_then(|l| l.lock().ok()); // no new line lands mid-rewrite
    for name in ["hyllflix.log", "hyllflix.old.log", "hyllflix_mpv.log", "hyllflix_mpv.old.log"] {
        let path = dir.join(name);
        let Ok(bytes) = fs::read(&path) else { continue };
        let text = String::from_utf8_lossy(&bytes);
        if let Cow::Owned(clean) = redact(&text) {
            let tmp = dir.join(format!("{name}.tmp"));
            if fs::write(&tmp, clean).is_ok() && fs::rename(&tmp, &path).is_err() {
                let _ = fs::remove_file(&tmp);
            }
        }
    }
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
    let text = format!("{} {}", stamp(), redact(msg));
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

#[cfg(test)]
mod tests {
    use super::redact;

    #[test]
    fn blanks_addresses_users_and_tokens() {
        std::env::set_var("USERNAME", "Lewis");
        let line = r#"23:59:58Z Opening http://192.168.0.109:8096/Videos/abc/stream?static=true&api_key=0123abcd from C:\Users\Lewis\AppData and https://jf.example.com/web fe80::1c2b:3a4d:5e6f:7a8b%12 Lewis X-Emby-Token: deadbeef"#;
        let out = redact(line);
        assert!(out.starts_with("23:59:58Z Opening http://<server>:8096/Videos/abc/stream?static=true&api_key=<hidden>"), "{out}");
        assert!(out.contains(r"C:\Users\<user>\AppData"), "{out}");
        assert!(out.contains("https://<server>/web"), "{out}");
        assert!(out.contains("<ip>"), "{out}");
        assert!(!out.contains("Lewis") && !out.contains("192.168") && !out.contains("deadbeef") && !out.contains("0123abcd"), "{out}");
    }

    #[test]
    fn keeps_harmless_text() {
        let line = "00:01:23.45 WebView2 143.0.3650.75 http://tauri.localhost/ 127.0.0.1:9333 std::fs";
        assert_eq!(redact(line), line);
        assert_eq!(redact("udp from 10.0.0.5 and 300.1.1.1"), "udp from <ip> and 300.1.1.1");
    }
}
