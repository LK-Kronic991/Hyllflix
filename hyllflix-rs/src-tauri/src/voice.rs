//! Voice Search: Windows' own offline speech recognizer (System.Speech) in a hidden PowerShell process - port of
//! aura_voice.py. Nothing to install; live partial text while you talk, final text when you stop.
//!
//! The script (voice.ps1, the Python version's PS_SCRIPT) prints one JSON event per line:
//!   ready / hints (internal) · listening · level · partial · final (+ title when a library title matched) · error · end
//! The page hears them as window.__hyllVoice(reqId, event); "end" always comes last.
//!
//! prepare() starts the process early (Search opened) so loading .NET and the dictation grammar (~1 s) is done before
//! the microphone button is pressed; a warm process does not open the microphone until "go". It is closed again
//! after WARM_IDLE. set_hints() loads the library's titles as a grammar beside dictation, so "Wrong Turn" is heard as
//! that title and not "Rome a ton".

use base64::Engine;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager};

const SCRIPT: &str = include_str!("voice.ps1");
const WARM_IDLE: Duration = Duration::from_secs(90);
const INITIAL_SILENCE_S: u32 = 7;
const BABBLE_S: u32 = 0;
const MAX_LISTEN_S: u32 = 20;
const MAX_HINTS: usize = 4000;

fn log(msg: &str) {
    crate::log::line(&format!("[voice] {msg}"));
}

struct Proc {
    id: u64,
    child: Arc<Mutex<Child>>,
    tx: Sender<Option<Vec<u8>>>, // to the writer thread (None: stop)
    lang: String,
}

#[derive(Default)]
struct Inner {
    proc: Option<Proc>,
    req: Option<String>, // request the running process belongs to (None: warm, not listening)
    next_id: u64,
    hints_line: Vec<u8>,
    ended: VecDeque<String>,
}

pub struct Voice {
    app: AppHandle,
    inner: Mutex<Inner>,
}

fn powershell() -> Option<std::path::PathBuf> {
    let root = std::env::var_os("SystemRoot").map(std::path::PathBuf::from).unwrap_or_else(|| "C:\\Windows".into());
    let p = root.join("System32").join("WindowsPowerShell").join("v1.0").join("powershell.exe");
    p.is_file().then_some(p)
}

fn clean_lang(lang: &str) -> String {
    lang.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(16).collect()
}

fn encoded_command(lang: &str) -> String {
    let script = SCRIPT
        .replace("__LANG__", &clean_lang(lang))
        .replace("__INITIAL__", &INITIAL_SILENCE_S.to_string())
        .replace("__BABBLE__", &BABBLE_S.to_string())
        .replace("__MAX__", &MAX_LISTEN_S.to_string());
    let utf16: Vec<u8> = script.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(utf16)
}

impl Voice {
    pub fn new(app: AppHandle) -> Arc<Voice> {
        Arc::new(Voice { app, inner: Mutex::new(Inner::default()) })
    }

    pub fn info(&self) -> Value {
        if powershell().is_some() {
            json!({"available": true, "engine": "windows", "live": true})
        } else {
            json!({"available": false, "engine": "", "reason": "Windows PowerShell was not found on this PC."})
        }
    }

    fn send(&self, req: &str, mut ev: Value) {
        if ev.get("phase").and_then(|p| p.as_str()) == Some("end") {
            let mut g = self.inner.lock().unwrap();
            if g.ended.iter().any(|r| r == req) {
                return;
            }
            g.ended.push_back(req.to_string());
            if g.ended.len() > 64 {
                g.ended.pop_front();
            }
        }
        ev["req"] = json!(req);
        if let Some(w) = self.app.get_webview_window("main") {
            let _ = w.eval(&format!("window.__hyllVoice && window.__hyllVoice({}, {ev})", json!(req)));
        }
    }

    fn fail(&self, req: &str, code: &str, message: &str) {
        self.send(req, json!({"phase": "error", "code": code, "message": message}));
        self.send(req, json!({"phase": "end"}));
    }

    /// Warm up (load the recognizer) without opening the microphone.
    pub fn prepare(self: &Arc<Self>, lang: &str) {
        let mut g = self.inner.lock().unwrap();
        if let Some(p) = &g.proc {
            if matches!(p.child.lock().unwrap().try_wait(), Ok(None)) {
                return;
            }
        }
        if let Err(e) = self.launch(&mut g, lang, true) {
            log(&format!("warm-up: {e}"));
        }
    }

    /// Library titles [{say, title}] -> a grammar (sent to the warm process, and to every new one).
    pub fn set_hints(self: &Arc<Self>, hints: &Value, lang: &str) {
        let mut clean: Vec<Value> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for h in hints.as_array().into_iter().flatten() {
            let say: String = h.get("say").and_then(|v| v.as_str()).unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
            let say: String = say.chars().take(60).collect();
            let title: String = h.get("title").and_then(|v| v.as_str()).unwrap_or("").chars().take(200).collect();
            if say.is_empty() || title.is_empty() || !say.chars().any(char::is_alphabetic) || !seen.insert(say.clone()) {
                continue;
            }
            clean.push(json!({"say": say, "title": title}));
            if clean.len() >= MAX_HINTS {
                break;
            }
        }
        let payload = base64::engine::general_purpose::STANDARD.encode(serde_json::to_vec(&clean).unwrap_or_default());
        let line = format!("titles {payload}\n").into_bytes();
        {
            let mut g = self.inner.lock().unwrap();
            if line == g.hints_line {
                return;
            }
            g.hints_line = line.clone();
            if g.req.is_none() {
                if let Some(p) = &g.proc {
                    let _ = p.tx.send(Some(line)); // warm, not listening yet
                }
            }
        }
        log(&format!("library titles for the recognizer: {}", clean.len()));
        self.prepare(lang);
    }

    pub fn start(self: &Arc<Self>, req: &str, lang: &str) {
        self.cancel(None); // one at a time
        if powershell().is_none() {
            self.fail(req, "unavailable", "Windows PowerShell was not found on this PC.");
            return;
        }
        let mut g = self.inner.lock().unwrap();
        let reusable = g.proc.as_ref().is_some_and(|p| {
            matches!(p.child.lock().unwrap().try_wait(), Ok(None)) && (lang.is_empty() || p.lang == lang)
        }) && g.req.is_none();
        if !reusable {
            if let Some(p) = g.proc.take() {
                kill(&p);
            }
            drop(g);
            self.send(req, json!({"phase": "starting"}));
            g = self.inner.lock().unwrap();
            if let Err(e) = self.launch(&mut g, lang, false) {
                drop(g);
                self.fail(req, "unavailable", &e);
                return;
            }
        }
        g.req = Some(req.to_string());
        let ok = g.proc.as_ref().is_some_and(|p| p.tx.send(Some(b"go\n".to_vec())).is_ok());
        drop(g);
        if ok {
            log(&format!("listening ({})", if lang.is_empty() { "system language" } else { lang }));
        } else {
            self.fail(req, "failed", "speech process not ready");
        }
    }

    /// Stop listening now (the page keeps whatever it already showed).
    pub fn cancel(&self, req: Option<&str>) {
        let (p, r) = {
            let mut g = self.inner.lock().unwrap();
            match (&g.req, req) {
                (None, _) => return,
                (Some(cur), Some(want)) if cur != want => return,
                _ => {}
            }
            (g.proc.take(), g.req.take())
        };
        if let Some(p) = p {
            kill(&p);
        }
        if let Some(r) = r {
            self.send(&r, json!({"phase": "end"}));
        }
    }

    pub fn shutdown(&self) {
        self.cancel(None);
        if let Some(p) = self.inner.lock().unwrap().proc.take() {
            kill(&p);
        }
    }

    /// Caller holds the lock (so nothing in here may call send / fail). warm: nobody is listening yet.
    fn launch(self: &Arc<Self>, g: &mut Inner, lang: &str, warm: bool) -> Result<(), String> {
        let Some(exe) = powershell() else { return Err("Windows PowerShell was not found".into()) };
        let mut cmd = Command::new(exe);
        cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"])
            .arg(encoded_command(lang))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                log(&format!("could not start PowerShell: {e}"));
                return Err(e.to_string());
            }
        };
        let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        g.next_id += 1;
        let id = g.next_id;
        let child = Arc::new(Mutex::new(child));
        let (tx, rx) = channel::<Option<Vec<u8>>>();
        // writer: a big title list must never block the caller while PowerShell is still loading
        if let Some(mut stdin) = stdin {
            std::thread::spawn(move || {
                while let Ok(Some(data)) = rx.recv() {
                    if stdin.write_all(&data).and_then(|_| stdin.flush()).is_err() {
                        return;
                    }
                }
            });
        }
        if !g.hints_line.is_empty() {
            let _ = tx.send(Some(g.hints_line.clone())); // read by the script before it waits for "go"
        }
        if let Some(out) = stdout {
            let me = self.clone();
            let ch = child.clone();
            std::thread::spawn(move || me.read(id, out, ch));
        }
        if let Some(err) = stderr {
            std::thread::spawn(move || {
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    let t = line.trim();
                    if !t.is_empty() && !t.starts_with("#< CLIXML") && !t.starts_with("<Objs") {
                        log(&format!("powershell: {}", t.chars().take(300).collect::<String>()));
                    }
                }
            });
        }
        g.proc = Some(Proc { id, child, tx, lang: lang.to_string() });
        g.req = None;
        if warm {
            let me = self.clone();
            std::thread::spawn(move || {
                std::thread::sleep(WARM_IDLE);
                let mut g = me.inner.lock().unwrap();
                if g.req.is_none() && g.proc.as_ref().is_some_and(|p| p.id == id) {
                    if let Some(p) = g.proc.take() {
                        kill(&p);
                    }
                }
            });
        }
        Ok(())
    }

    /// The request a process belongs to: Some(None) warm, Some(Some(req)) listening, None replaced / cancelled.
    fn owner(&self, id: u64) -> Option<Option<String>> {
        let g = self.inner.lock().unwrap();
        g.proc.as_ref().filter(|p| p.id == id).map(|_| g.req.clone())
    }

    fn read(&self, id: u64, out: std::process::ChildStdout, child: Arc<Mutex<Child>>) {
        let mut saw_error = false;
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            let line = line.trim().trim_start_matches('\u{feff}');
            if !line.starts_with('{') {
                continue;
            }
            let Ok(ev) = serde_json::from_str::<Value>(line) else { continue };
            let phase = ev.get("phase").and_then(|p| p.as_str()).unwrap_or("").to_string();
            match phase.as_str() {
                "ready" => continue,
                "hints" => {
                    if let Some(m) = ev.get("message").and_then(|m| m.as_str()) {
                        log(&format!("title grammar not loaded: {m}"));
                    }
                    continue;
                }
                _ => {}
            }
            let req = match self.owner(id) {
                None => return,       // cancelled / replaced: stay quiet
                Some(None) => {
                    if phase == "error" {
                        log(&format!("warm-up: {}", ev.get("message").or(ev.get("code")).and_then(|v| v.as_str()).unwrap_or("")));
                    }
                    continue;
                }
                Some(Some(r)) => r,
            };
            match phase.as_str() {
                "error" => {
                    saw_error = true;
                    log(&format!("error: {} ({})", ev["code"].as_str().unwrap_or(""), ev["message"].as_str().unwrap_or("")));
                }
                "final" => log(&format!(
                    "heard: {:?} (confidence {:.2}{}{})",
                    ev["text"].as_str().unwrap_or(""),
                    ev["confidence"].as_f64().unwrap_or(0.0),
                    if ev["lowConfidence"].as_bool().unwrap_or(false) { ", low" } else { "" },
                    ev["title"].as_str().map(|t| format!(", library title {t:?}")).unwrap_or_default()
                )),
                _ => {}
            }
            let keep = ["phase", "text", "confidence", "lowConfidence", "title", "grammar", "level", "code", "message", "engine", "culture"];
            let mut clean = serde_json::Map::new();
            for k in keep {
                if let Some(v) = ev.get(k) {
                    clean.insert(k.into(), v.clone());
                }
            }
            self.send(&req, Value::Object(clean));
        }
        // the process ended
        let code = {
            let mut c = child.lock().unwrap();
            let mut code = None;
            for _ in 0..40 {
                if let Ok(Some(s)) = c.try_wait() {
                    code = s.code();
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            code
        };
        if let Some(Some(req)) = self.owner(id) {
            if !saw_error && code.is_some_and(|c| c != 0) {
                self.send(&req, json!({"phase": "error", "code": "failed", "message": format!("speech process exited ({})", code.unwrap_or(-1))}));
            }
            self.send(&req, json!({"phase": "end"}));
        }
        let mut g = self.inner.lock().unwrap();
        if g.proc.as_ref().is_some_and(|p| p.id == id) {
            g.proc = None;
            g.req = None;
        }
    }
}

fn kill(p: &Proc) {
    let _ = p.tx.send(None);
    let _ = p.child.lock().unwrap().kill();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_is_filled_in() {
        assert_eq!(clean_lang("en-GB'; rm"), "en-GBrm");
        let enc = encoded_command("en-GB");
        let raw = base64::engine::general_purpose::STANDARD.decode(enc).unwrap();
        let utf16: Vec<u16> = raw.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        let script = String::from_utf16(&utf16).unwrap();
        assert!(script.contains("'en-GB'") && script.contains("FromSeconds(7)") && !script.contains("__MAX__"));
    }
}
