//! Sign-in and "Who's Watching?" storage - the Rust twin of the store in `auraflix_bridge.py`.
//!
//! One JSON file, `auraflix_session.json`, in HyllFlix's data folder (%LOCALAPPDATA%\app.hyllflix.desktop). The format
//! is the Python version's, byte for byte compatible:
//!
//! ```text
//! { "deviceId": "...",
//!   "session":  { serverUrl, userId, userName, serverId, serverName, legacyRoutes, token: <sealed> },
//!   "profiles": { autoSignIn, lastUserId, hidden: [..], list: [{serverId, serverUrl, userId, name, imageTag,
//!                 hasPassword, isAdmin, token: <sealed>}], prefs: {userId: {key: bool|number|short string}} },
//!   ...any other key is kept as it is }
//! ```
//!
//! A sealed token is `{"kind": "dpapi", "data": base64}` - Windows DPAPI for the current Windows user, with the same
//! entropy and description as Python, so either version opens the other's tokens. `{"kind": "plain"}` (Python on a PC
//! without DPAPI) and `{"kind": "none"}` are read too; `keyring` tokens (Python's non-Windows fallback) cannot be read
//! here and simply ask for a new sign-in.
//!
//! Tokens never leave this module in a log line.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde_json::{json, Map, Value};

pub const STORE_FILE: &str = "auraflix_session.json";
const DPAPI_ENTROPY: &[u8] = b"AuraFlix/Jellyfin/v1";
const PROFILE_FIELDS: [&str; 5] = ["serverId", "serverUrl", "userId", "name", "imageTag"];

pub struct Store {
    path: PathBuf,
    lock: Mutex<()>,
}

// ----------------------------------------------------------------------------- DPAPI
#[cfg(windows)]
mod dpapi {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    fn blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 }
    }

    unsafe fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData as _);
        v
    }

    pub fn protect(data: &[u8], entropy: &[u8]) -> Option<Vec<u8>> {
        let input = blob(data);
        let ent = blob(entropy);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let desc: Vec<u16> = "AuraFlix".encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            if CryptProtectData(&input, desc.as_ptr(), &ent, std::ptr::null(), std::ptr::null(),
                                CRYPTPROTECT_UI_FORBIDDEN, &mut out) == 0 {
                return None;
            }
            Some(take(out))
        }
    }

    pub fn unprotect(data: &[u8], entropy: &[u8]) -> Option<Vec<u8>> {
        let input = blob(data);
        let ent = blob(entropy);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        unsafe {
            if CryptUnprotectData(&input, std::ptr::null_mut(), &ent, std::ptr::null(), std::ptr::null(),
                                  CRYPTPROTECT_UI_FORBIDDEN, &mut out) == 0 {
                return None;
            }
            Some(take(out))
        }
    }
}

#[cfg(not(windows))]
mod dpapi {
    pub fn protect(_: &[u8], _: &[u8]) -> Option<Vec<u8>> { None }
    pub fn unprotect(_: &[u8], _: &[u8]) -> Option<Vec<u8>> { None }
}

pub fn secure_storage() -> bool {
    dpapi::protect(b"probe", DPAPI_ENTROPY).is_some()
}

fn seal_token(token: &str) -> Value {
    if token.is_empty() {
        return json!({"kind": "none"});
    }
    match dpapi::protect(token.as_bytes(), DPAPI_ENTROPY) {
        Some(sealed) => json!({"kind": "dpapi", "data": B64.encode(sealed)}),
        None => {
            crate::log::line("WARNING: Windows data protection unavailable - the token is stored in plain text");
            json!({"kind": "plain", "data": token})
        }
    }
}

fn open_token(sealed: Option<&Value>) -> String {
    let Some(sealed) = sealed else { return String::new() };
    match sealed.get("kind").and_then(Value::as_str) {
        Some("dpapi") => {
            let bytes = sealed.get("data").and_then(Value::as_str).and_then(|d| B64.decode(d).ok());
            match bytes.and_then(|b| dpapi::unprotect(&b, DPAPI_ENTROPY)).and_then(|b| String::from_utf8(b).ok()) {
                Some(t) => t,
                None => {
                    crate::log::line("could not decrypt a stored token - a new sign-in is needed");
                    String::new()
                }
            }
        }
        Some("plain") => sealed.get("data").and_then(Value::as_str).unwrap_or("").to_string(),
        Some("keyring") => {
            crate::log::line("a token kept in the Python version's keyring cannot be read here - a new sign-in is needed");
            String::new()
        }
        _ => String::new(),
    }
}

// ----------------------------------------------------------------------------- small helpers
fn s(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(x)) => x.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

fn b(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(x)) => *x,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Some(Value::String(x)) => !x.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
        _ => false,
    }
}

fn cut(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

fn hidden_list(v: Option<&Value>) -> Value {
    let list: Vec<Value> = v.and_then(Value::as_array).map(|a| {
        a.iter().filter(|x| b(Some(x))).take(200).map(|x| Value::String(s(Some(x)))).collect()
    }).unwrap_or_default();
    Value::Array(list)
}

/// Per-profile settings: {userId: {key: bool | number | string <= 64 chars}} - same limits as Python's _clean_prefs.
fn clean_prefs(v: Option<&Value>) -> Value {
    let mut out = Map::new();
    let Some(prefs) = v.and_then(Value::as_object) else { return Value::Object(out) };
    for (uid, vals) in prefs.iter().take(50) {
        let Some(vals) = vals.as_object() else { continue };
        let mut clean = Map::new();
        for (k, val) in vals.iter().take(30) {
            let keep = match val {
                Value::Bool(_) | Value::Number(_) => true,
                Value::String(x) => x.chars().count() <= 64,
                _ => false,
            };
            if keep {
                clean.insert(cut(k, 40), val.clone());
            }
        }
        out.insert(cut(uid, 64), Value::Object(clean));
    }
    Value::Object(out)
}

fn new_device_id() -> String {
    format!("hyllflix-{}", uuid::Uuid::new_v4().simple())
}

// ----------------------------------------------------------------------------- the store
impl Store {
    pub fn new(dir: &Path) -> Store {
        let _ = fs::create_dir_all(dir);
        Store { path: dir.join(STORE_FILE), lock: Mutex::new(()) }
    }

    fn read(&self) -> Map<String, Value> {
        fs::read_to_string(&self.path).ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| if let Value::Object(m) = v { Some(m) } else { None })
            .unwrap_or_default()
    }

    /// Written to a .tmp file first and renamed over the old one, so a crash mid-write never loses the sign-in.
    fn write(&self, store: &Map<String, Value>) -> bool {
        let text = match serde_json::to_string_pretty(store) {
            Ok(t) => t,
            Err(_) => return false,
        };
        let tmp = self.path.with_extension("json.tmp");
        let ok = fs::File::create(&tmp).and_then(|mut f| f.write_all(text.as_bytes()).and_then(|_| f.sync_all())).is_ok()
            && fs::rename(&tmp, &self.path).is_ok();
        if !ok {
            crate::log::line(&format!("could not save {}", self.path.display()));
        }
        ok
    }

    fn ensure_device_id(store: &mut Map<String, Value>) -> String {
        let id = s(store.get("deviceId"));
        if !id.is_empty() {
            return id;
        }
        let id = new_device_id();
        store.insert("deviceId".into(), Value::String(id.clone()));
        id
    }

    /// Stable per-install id: Jellyfin keys sessions and devices on it.
    pub fn device_id(&self) -> String {
        let _g = self.lock.lock().unwrap();
        let mut store = self.read();
        let had = b(store.get("deviceId"));
        let id = Self::ensure_device_id(&mut store);
        if !had {
            self.write(&store);
        }
        id
    }

    pub fn load_session(&self) -> Value {
        let _g = self.lock.lock().unwrap();
        let store = self.read();
        let Some(sess) = store.get("session").and_then(Value::as_object) else { return Value::Null };
        let mut out = Map::new();
        for k in ["serverUrl", "userId", "userName", "serverId", "serverName"] {
            out.insert(k.into(), Value::String(s(sess.get(k))));
        }
        out.insert("legacyRoutes".into(), Value::Bool(b(sess.get("legacyRoutes"))));
        out.insert("accessToken".into(), Value::String(open_token(sess.get("token"))));
        if s(out.get("serverUrl")).is_empty() { Value::Null } else { Value::Object(out) }
    }

    pub fn save_session(&self, session: &Value) -> bool {
        let _g = self.lock.lock().unwrap();
        let mut store = self.read();
        let g = |k: &str| Value::String(s(session.get(k)));
        let sealed = seal_token(&s(session.get("accessToken")));
        store.insert("session".into(), json!({
            "serverUrl": g("serverUrl"), "userId": g("userId"), "userName": g("userName"),
            "serverId": g("serverId"), "serverName": g("serverName"),
            "legacyRoutes": b(session.get("legacyRoutes")), "token": sealed,
        }));
        Self::ensure_device_id(&mut store);
        self.write(&store)
    }

    /// Signs out locally but keeps the server address (and the device id) for the next sign-in.
    pub fn clear_session(&self) -> bool {
        let _g = self.lock.lock().unwrap();
        let mut store = self.read();
        if let Some(sess) = store.get("session").and_then(Value::as_object).cloned() {
            if !sess.is_empty() {
                store.insert("session".into(), json!({
                    "serverUrl": s(sess.get("serverUrl")), "serverId": s(sess.get("serverId")),
                    "serverName": s(sess.get("serverName")), "token": {"kind": "none"},
                }));
            }
        }
        self.write(&store)
    }

    pub fn load_profiles(&self) -> Value {
        let _g = self.lock.lock().unwrap();
        let store = self.read();
        let empty = Map::new();
        let raw = store.get("profiles").and_then(Value::as_object).unwrap_or(&empty);
        let mut list = Vec::new();
        for p in raw.get("list").and_then(Value::as_array).into_iter().flatten() {
            let Some(p) = p.as_object() else { continue };
            if !b(p.get("userId")) {
                continue;
            }
            let mut item = Map::new();
            for k in PROFILE_FIELDS {
                item.insert(k.into(), Value::String(s(p.get(k))));
            }
            item.insert("hasPassword".into(), Value::Bool(b(p.get("hasPassword"))));
            item.insert("isAdmin".into(), Value::Bool(b(p.get("isAdmin"))));
            item.insert("accessToken".into(), Value::String(open_token(p.get("token"))));
            list.push(Value::Object(item));
        }
        json!({
            "autoSignIn": b(raw.get("autoSignIn")), "lastUserId": s(raw.get("lastUserId")),
            "hidden": hidden_list(raw.get("hidden")), "profiles": list, "prefs": clean_prefs(raw.get("prefs")),
        })
    }

    pub fn save_profiles(&self, data: &Value) -> bool {
        let _g = self.lock.lock().unwrap();
        let mut store = self.read();
        let mut keep = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for p in data.get("profiles").and_then(Value::as_array).into_iter().flatten().take(50) {
            let Some(p) = p.as_object() else { continue };
            if !b(p.get("userId")) {
                continue;
            }
            if !seen.insert((s(p.get("serverId")), s(p.get("userId")))) {
                continue;
            }
            let mut item = Map::new();
            for k in PROFILE_FIELDS {
                item.insert(k.into(), Value::String(s(p.get(k))));
            }
            item.insert("hasPassword".into(), Value::Bool(b(p.get("hasPassword"))));
            item.insert("isAdmin".into(), Value::Bool(b(p.get("isAdmin"))));
            item.insert("token".into(), seal_token(&s(p.get("accessToken"))));
            keep.push(Value::Object(item));
        }
        store.insert("profiles".into(), json!({
            "autoSignIn": b(data.get("autoSignIn")), "lastUserId": s(data.get("lastUserId")),
            "hidden": hidden_list(data.get("hidden")), "list": keep, "prefs": clean_prefs(data.get("prefs")),
        }));
        Self::ensure_device_id(&mut store);
        self.write(&store)
    }

    // ------------------------------------------------------------------------- first run: bring the Python sign-ins
    /// When this store does not exist yet, copy the Python version's `auraflix_session.json` (its DPAPI tokens open
    /// here too, same Windows user). The device id comes along, so Jellyfin sees the same device and the tokens stay
    /// valid. HYLLFLIX_IMPORT_FROM=none turns this off. Looked for: $HYLLFLIX_IMPORT_FROM (a file or folder),
    /// %LOCALAPPDATA%\HyllFlix (the Python version's
    /// fallback data folder), then a Python HyllFlix folder above the exe (main.py beside the file - development).
    pub fn import_python_store(&self) -> Option<PathBuf> {
        if self.path.exists() {
            return None;
        }
        let mut candidates: Vec<PathBuf> = Vec::new();
        let import_from = std::env::var("HYLLFLIX_IMPORT_FROM").ok().filter(|_| cfg!(debug_assertions)); // tests only
        if import_from.as_deref().map(|v| v.eq_ignore_ascii_case("none")).unwrap_or(false) {
            return None;                                          // tests: start empty
        }
        if let Some(p) = import_from {
            let p = PathBuf::from(p);
            candidates.push(if p.is_dir() { p.join(STORE_FILE) } else { p });
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            candidates.push(Path::new(&local).join("HyllFlix").join(STORE_FILE));
        }
        if let Ok(exe) = std::env::current_exe() {
            for dir in exe.ancestors().skip(1).take(7) {
                if dir.join("main.py").is_file() && dir.join(STORE_FILE).is_file() {
                    candidates.push(dir.join(STORE_FILE));
                    break;
                }
            }
        }
        let _g = self.lock.lock().unwrap();
        for c in candidates {
            if c == self.path || !c.is_file() {
                continue;
            }
            let Some(Value::Object(m)) = fs::read_to_string(&c).ok().and_then(|t| serde_json::from_str(&t).ok()) else {
                continue;
            };
            if !m.contains_key("session") && !m.contains_key("profiles") {
                continue;
            }
            if self.write(&m) {
                return Some(c);
            }
        }
        None
    }
}
