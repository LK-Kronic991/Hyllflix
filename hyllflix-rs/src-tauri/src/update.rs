//! Updates from GitHub (Settings -> Updates). Tauri's updater reads `latest.json` from the newest GitHub release
//! (tauri.conf.json: plugins.updater.endpoints), checks the installer's signature against the public key built into
//! HyllFlix (so only installers signed with the HyllFlix key are ever run), downloads it and runs it in passive mode
//! (a small progress window, no questions); the installer starts HyllFlix again when it is done.
//!
//! Page -> Rust: update_check -> {current, available, version?, notes?, date?}; update_install. Progress comes back as
//! window.__hyllUpdate({phase: "download", got, total} | {phase: "installing"} | {phase: "error", message}).
//! Debug builds only: HYLLFLIX_UPDATE_URL points the check somewhere else (tests); the signature check still applies.
//! Real releases always ask GitHub.

use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Default)]
pub struct Pending(Mutex<Option<Update>>);

fn emit(app: &AppHandle, ev: Value) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.eval(&format!("window.__hyllUpdate && window.__hyllUpdate({ev})"));
    }
}

fn updater(app: &AppHandle) -> Result<tauri_plugin_updater::Updater, String> {
    let mut b = app.updater_builder().timeout(std::time::Duration::from_secs(30));
    if let Some(url) = std::env::var("HYLLFLIX_UPDATE_URL").ok().filter(|_| cfg!(debug_assertions)) {
        let u = url.parse().map_err(|e| format!("HYLLFLIX_UPDATE_URL: {e}"))?;
        b = b.endpoints(vec![u]).map_err(|e| e.to_string())?;
    }
    let a = app.clone();
    b.on_before_exit(move || {
        // the installer is about to replace the files: let go of MPV and the speech process first
        crate::log::line("update: closing for the installer");
        if let Some(v) = a.try_state::<Arc<crate::voice::Voice>>() {
            v.shutdown();
        }
        if let Some(p) = a.try_state::<Arc<crate::player::Player>>() {
            p.stop();
        }
    })
    .build()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn update_check(app: AppHandle, pending: tauri::State<'_, Pending>) -> Result<Value, String> {
    let current = app.package_info().version.to_string();
    let res = updater(&app)?.check().await;
    match res {
        Ok(Some(u)) => {
            crate::log::line(&format!("update: {current} -> {} available", u.version));
            let out = json!({"current": current, "available": true, "version": u.version, "notes": u.body.clone().unwrap_or_default(),
                             "date": u.date.map(|d| d.to_string()).unwrap_or_default()});
            *pending.0.lock().unwrap() = Some(u);
            Ok(out)
        }
        Ok(None) => {
            crate::log::line(&format!("update: {current} is the newest"));
            *pending.0.lock().unwrap() = None;
            Ok(json!({"current": current, "available": false}))
        }
        Err(e) => {
            crate::log::line(&format!("update check failed: {e}"));
            Err(friendly(&e.to_string()))
        }
    }
}

#[tauri::command]
pub async fn update_install(app: AppHandle, pending: tauri::State<'_, Pending>) -> Result<(), String> {
    let Some(u) = pending.0.lock().unwrap().take() else { return Err("Check for updates first.".into()) };
    crate::log::line(&format!("update: downloading {}", u.version));
    let (mut got, mut last) = (0u64, Instant::now());
    let a = app.clone();
    let a2 = app.clone();
    let res = u
        .download_and_install(
            move |chunk, total| {
                got += chunk as u64;
                if last.elapsed().as_millis() >= 150 || total == Some(got) {
                    last = Instant::now();
                    emit(&a, json!({"phase": "download", "got": got, "total": total}));
                }
            },
            move || emit(&a2, json!({"phase": "installing"})),
        )
        .await;
    // on Windows a successful install never gets here: the installer is running and HyllFlix has exited
    if let Err(e) = res {
        crate::log::line(&format!("update failed: {e}"));
        let msg = friendly(&e.to_string());
        emit(&app, json!({"phase": "error", "message": msg}));
        return Err(msg);
    }
    Ok(())
}

/// The updater's errors, in words for the TV.
fn friendly(e: &str) -> String {
    let low = e.to_lowercase();
    if low.contains("signature") {
        "The download did not carry HyllFlix's signature, so it was not installed.".into()
    } else if low.contains("dns") || low.contains("connect") || low.contains("timed out") || low.contains("network") {
        "Couldn't reach GitHub. Check the internet connection and try again.".into()
    } else if low.contains("404") || low.contains("not found") || low.contains("valid release json") {
        "No HyllFlix release was found on GitHub yet.".into()
    } else {
        format!("Update failed: {}", e.chars().take(160).collect::<String>())
    }
}
