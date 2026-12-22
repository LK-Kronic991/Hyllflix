//! MPV's JSON IPC over a Windows named pipe. One thread does every read and write (a synchronous pipe handle would
//! deadlock with a blocking read in one thread and a write in another), like auraflix_player.MpvIpc.

use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Write};
use std::process::Child;
use std::time::{Duration, Instant};

pub enum E {
    Closed,      // the pipe is gone: mpv has exited
    Mpv(String), // mpv refused the command ("property unavailable" ...)
}

pub type R<T> = Result<T, E>;

pub struct Ipc {
    f: Option<File>,
    buf: Vec<u8>,
    rid: u64,
    pub events: Vec<Value>,
    pub closed: bool,
}

impl Ipc {
    pub fn connect(path: &str, child: &mut Child, timeout: Duration) -> Result<Ipc, String> {
        let deadline = Instant::now() + timeout;
        let mut last = String::new();
        while Instant::now() < deadline {
            if let Ok(Some(code)) = child.try_wait() {
                return Err(format!("the player closed before it was ready (exit code {})", code.code().unwrap_or(-1)));
            }
            match std::fs::OpenOptions::new().read(true).write(true).open(path) {
                Ok(f) => return Ok(Ipc { f: Some(f), buf: Vec::new(), rid: 0, events: Vec::new(), closed: false }),
                Err(e) => last = e.to_string(),
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        Err(format!("could not connect to MPV's IPC ({last})"))
    }

    fn line(&mut self) -> R<Vec<u8>> {
        loop {
            if let Some(i) = self.buf.iter().position(|b| *b == b'\n') {
                let rest = self.buf.split_off(i + 1);
                let mut line = std::mem::replace(&mut self.buf, rest);
                line.pop();
                return Ok(line);
            }
            let f = self.f.as_mut().ok_or(E::Closed)?;
            let mut chunk = [0u8; 65536];
            match f.read(&mut chunk) {
                Ok(0) | Err(_) => {
                    self.closed = true;
                    return Err(E::Closed);
                }
                Ok(k) => self.buf.extend_from_slice(&chunk[..k]),
            }
        }
    }

    /// Sends a command (a JSON array, or an object of named arguments) and waits for its reply; events that arrive
    /// meanwhile are kept in `events`.
    pub fn send(&mut self, command: Value) -> R<Value> {
        if self.closed {
            return Err(E::Closed);
        }
        self.rid += 1;
        let rid = self.rid;
        let mut out = serde_json::to_vec(&json!({"command": command, "request_id": rid})).unwrap_or_default();
        out.push(b'\n');
        let ok = match self.f.as_mut() {
            Some(f) => f.write_all(&out).is_ok(),
            None => false,
        };
        if !ok {
            self.closed = true;
            return Err(E::Closed);
        }
        loop {
            let raw = self.line()?;
            let Ok(msg) = serde_json::from_slice::<Value>(&raw) else { continue };
            if msg.get("event").is_some() {
                self.events.push(msg);
                continue;
            }
            if msg.get("request_id").and_then(|v| v.as_u64()) == Some(rid) {
                return match msg.get("error").and_then(|v| v.as_str()) {
                    None | Some("success") => Ok(msg.get("data").cloned().unwrap_or(Value::Null)),
                    Some(e) => Err(E::Mpv(e.to_string())),
                };
            }
        }
    }

    /// A property, or Null while it is unavailable (loading / seeking). Err only when mpv is gone.
    pub fn get(&mut self, prop: &str) -> R<Value> {
        match self.send(json!(["get_property", prop])) {
            Ok(v) => Ok(v),
            Err(E::Closed) => Err(E::Closed),
            Err(E::Mpv(_)) => Ok(Value::Null),
        }
    }

    pub fn get_f(&mut self, prop: &str) -> R<Option<f64>> {
        Ok(self.get(prop)?.as_f64())
    }

    pub fn get_b(&mut self, prop: &str) -> R<bool> {
        Ok(self.get(prop)?.as_bool().unwrap_or(false))
    }

    /// After mpv exited: read what it still wrote (it sends "end-file" with reason "eof" right before it quits).
    pub fn drain(&mut self) {
        for _ in 0..64 {
            while let Some(i) = self.buf.iter().position(|b| *b == b'\n') {
                let rest = self.buf.split_off(i + 1);
                let line = std::mem::replace(&mut self.buf, rest);
                if let Ok(msg) = serde_json::from_slice::<Value>(&line) {
                    if msg.get("event").is_some() {
                        self.events.push(msg);
                    }
                }
            }
            let Some(f) = self.f.as_mut() else { return };
            let mut chunk = [0u8; 65536];
            match f.read(&mut chunk) {
                Ok(0) | Err(_) => return,
                Ok(k) => self.buf.extend_from_slice(&chunk[..k]),
            }
        }
    }

    pub fn close(&mut self) {
        self.closed = true;
        self.f = None;
    }
}
