//! The console player controls drawn over MPV (port of player_hud.py).
//!
//!   top-left   (Back) glyph + show name + "S2:E17 · Title"
//!   bottom     red scrubber (elapsed left, -remaining right), buttons: Rewind 10 · Play/Pause · Forward 10 ·
//!              Next Episode · Audio & Subtitles, and a legend whose glyphs follow the controller
//!   popup      Audio | Subtitles track lists
//! Hidden: Left/Right wake on the scrubber and scrub, A / Start pause, anything else wakes. Visible: Up/Down switch
//! rows (Up from the scrubber: the Skip Intro pill when one is up), A activates, B backs out (popup -> scrub -> leave).
//! Always: L1/R1 skip 10 s, L2/R2 chapter, Y / X audio & subtitles. Hides after 3 s while playing; stays while paused.

use super::ass::{self, Canvas, Rgb, ACCENT, DARK, WHITE};
use serde_json::{json, Value};

pub const OVERLAY_ID: i64 = 20;
const AUTOHIDE_S: f64 = 3.0;
const SCRUB_COMMIT_S: f64 = 0.6;

pub enum Fx {
    Cmd(Value), // an mpv command (JSON array)
    Stop,
    Next,
    Tracks,
    Flash(String),
    Skip,
}

#[derive(Clone, Copy, Default)]
pub struct St {
    pub pos: f64,
    pub duration: f64,
    pub paused: bool,
    pub buffering: bool,
}

#[derive(PartialEq, Clone, Copy)]
pub enum Row {
    Scrub,
    Buttons,
    Skip,
}

pub struct Item {
    id: Value,
    label: String,
    selected: bool,
}

pub struct Popup {
    col: usize,
    idx: [usize; 2],
    lists: [Vec<Item>; 2], // audio, subtitles
}

pub struct Hud {
    pub title: String,
    pub subtitle: String,
    pub visible: bool,
    last_input: f64,
    pub row: Row,
    pub focus: &'static str,
    scrub: Option<f64>,
    scrub_last: f64,
    scrub_streak: u32,
    pub popup: Option<Popup>,
    pub has_next: bool,
    flash: String,
    pub flash_until: f64,
    pub skip_label: String,
}

const BUTTONS: [&str; 5] = ["rewind", "playpause", "forward", "next", "tracks"];

impl Hud {
    pub fn new(title: String, subtitle: String) -> Hud {
        Hud {
            title,
            subtitle,
            visible: false,
            last_input: -1e9,
            row: Row::Buttons,
            focus: "playpause",
            scrub: None,
            scrub_last: -1e9,
            scrub_streak: 0,
            popup: None,
            has_next: false,
            flash: String::new(),
            flash_until: 0.0,
            skip_label: String::new(),
        }
    }

    pub fn set_media(&mut self, title: String, subtitle: String) {
        self.title = title;
        self.subtitle = subtitle;
        self.scrub = None;
        self.popup = None;
    }

    fn wake(&mut self, now: f64) {
        self.visible = true;
        self.last_input = now;
    }

    pub fn hide(&mut self) {
        self.visible = false;
        self.popup = None;
        self.scrub = None;
    }

    fn buttons(&self) -> Vec<&'static str> {
        BUTTONS.iter().copied().filter(|b| *b != "next" || self.has_next).collect()
    }

    fn move_focus(&mut self, d: i32) {
        let btns = self.buttons();
        let i = btns.iter().position(|b| *b == self.focus).unwrap_or(1) as i32;
        self.focus = btns[(i + d).clamp(0, btns.len() as i32 - 1) as usize];
    }

    /// 10 s per press, 30 s once you keep going, 60 s on a long hold.
    fn scrub_step(&mut self, now: f64) -> f64 {
        self.scrub_streak = if now - self.scrub_last < 0.45 { self.scrub_streak + 1 } else { 0 };
        self.scrub_last = now;
        if self.scrub_streak < 6 {
            10.0
        } else if self.scrub_streak < 16 {
            30.0
        } else {
            60.0
        }
    }

    pub fn handle(&mut self, action: &str, now: f64, st: &St) -> Vec<Fx> {
        let mut fx = Vec::new();
        let was_visible = self.visible;
        self.wake(now);
        let (pos, dur) = (st.pos, st.duration);
        match action {
            "l1" | "r1" => return vec![Fx::Cmd(json!(["seek", if action == "l1" { -10 } else { 10 }, "relative", "exact"]))],
            "l2" | "r2" => return vec![Fx::Cmd(json!(["add", "chapter", if action == "l2" { -1 } else { 1 }]))],
            "mouse" => return fx,
            "click" => return vec![Fx::Cmd(json!(["cycle", "pause"]))],
            _ => {}
        }
        if self.popup.is_some() {
            return self.popup_input(action);
        }
        if action == "options" || action == "square" {
            return vec![Fx::Tracks];
        }
        if action == "start" {
            return vec![Fx::Cmd(json!(["cycle", "pause"]))];
        }
        if !was_visible {
            // the first press only wakes the controls, except:
            if action == "left" || action == "right" {
                self.row = Row::Scrub;
                self.scrub(action, now, pos, dur);
                return fx;
            }
            if action == "confirm" {
                self.row = Row::Buttons;
                self.focus = "playpause";
                fx.push(Fx::Cmd(json!(["cycle", "pause"])));
            }
            return fx;
        }
        match action {
            "back" => {
                if self.scrub.is_some() {
                    self.scrub = None; // cancel the preview
                } else {
                    fx.push(Fx::Stop);
                }
            }
            "up" => {
                if self.row == Row::Scrub && !self.skip_label.is_empty() && self.scrub.is_none() {
                    self.row = Row::Skip;
                } else if self.row != Row::Skip {
                    self.row = Row::Scrub;
                }
            }
            "down" => {
                if self.row == Row::Skip {
                    self.row = Row::Scrub;
                } else {
                    if self.row == Row::Scrub {
                        self.commit(&mut fx);
                    }
                    self.row = Row::Buttons;
                }
            }
            _ if self.row == Row::Skip => {
                if action == "confirm" {
                    self.row = Row::Buttons;
                    self.focus = "playpause";
                    fx.push(Fx::Skip);
                }
            }
            "left" | "right" => {
                if self.row == Row::Scrub {
                    self.scrub(action, now, pos, dur);
                } else {
                    self.move_focus(if action == "left" { -1 } else { 1 });
                }
            }
            "confirm" => {
                if self.row == Row::Scrub {
                    self.commit(&mut fx);
                } else {
                    fx.extend(self.activate(self.focus));
                }
            }
            _ => {}
        }
        fx
    }

    fn scrub(&mut self, action: &str, now: f64, pos: f64, dur: f64) {
        let base = self.scrub.unwrap_or(pos);
        let step = self.scrub_step(now);
        let target = base + if action == "right" { step } else { -step };
        let hi = if dur > 0.0 { (dur - 1.0).max(0.0) } else { target };
        self.scrub = Some(target.min(hi).max(0.0));
    }

    fn commit(&mut self, fx: &mut Vec<Fx>) {
        if let Some(s) = self.scrub.take() {
            fx.push(Fx::Cmd(json!(["seek", (s * 1000.0).round() / 1000.0, "absolute", "exact"])));
        }
    }

    fn activate(&self, button: &str) -> Vec<Fx> {
        match button {
            "rewind" => vec![Fx::Cmd(json!(["seek", -10, "relative", "exact"]))],
            "forward" => vec![Fx::Cmd(json!(["seek", 10, "relative", "exact"]))],
            "playpause" => vec![Fx::Cmd(json!(["cycle", "pause"]))],
            "next" if self.has_next => vec![Fx::Next],
            "tracks" => vec![Fx::Tracks],
            _ => vec![],
        }
    }

    /// Time-based work: scrub commit, auto-hide.
    pub fn tick(&mut self, now: f64, st: &St) -> Vec<Fx> {
        let mut fx = Vec::new();
        if self.row == Row::Skip && self.skip_label.is_empty() {
            self.row = Row::Scrub; // the segment ended under the focus
        }
        if self.scrub.is_some() && now - self.scrub_last >= SCRUB_COMMIT_S {
            self.commit(&mut fx);
            self.last_input = now;
        }
        if self.visible && self.popup.is_none() && self.scrub.is_none() && !st.paused && now - self.last_input >= AUTOHIDE_S {
            self.visible = false;
            self.row = Row::Buttons;
            self.focus = "playpause";
        }
        fx
    }

    pub fn show_flash(&mut self, text: &str, now: f64) {
        self.flash = text.to_string();
        self.flash_until = now + 2.0;
    }

    // ------------------------------------------------------------------ tracks popup
    fn track_label(t: &Value, jelly: Option<&str>) -> String {
        if let Some(j) = jelly.filter(|j| !j.is_empty()) {
            return j.to_string();
        }
        let s = |k: &str| t.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
        let lang_raw = s("lang");
        let lang = lang_name(&lang_raw.to_lowercase()).map(str::to_string).unwrap_or_else(|| lang_raw.to_uppercase());
        let codec_raw = s("codec");
        let codec = codec_name(&codec_raw.to_lowercase()).map(str::to_string).unwrap_or_else(|| codec_raw.to_uppercase());
        let title = s("title");
        let mut parts: Vec<String> = Vec::new();
        for p in [lang.clone(), if !title.is_empty() && title != lang { title } else { String::new() }, codec] {
            if !p.is_empty() {
                parts.push(p);
            }
        }
        let ch = t.get("demux-channel-count").and_then(|v| v.as_i64()).unwrap_or(0);
        if s("type") == "audio" && ch > 0 {
            parts.push(match ch {
                1 => "Mono".into(),
                2 => "Stereo".into(),
                6 => "5.1".into(),
                8 => "7.1".into(),
                c => format!("{c}ch"),
            });
        }
        if t.get("forced").and_then(|v| v.as_bool()).unwrap_or(false) {
            parts.push("Forced".into());
        }
        if parts.is_empty() {
            format!("Track {}", t.get("id").map(|v| v.to_string()).unwrap_or_default())
        } else {
            parts.join(" \u{b7} ")
        }
    }

    pub fn open_tracks(&mut self, track_list: &Value, audio_titles: &[String], sub_titles: &[String], external_titles: &[String]) {
        let tracks: Vec<&Value> = track_list.as_array().map(|a| a.iter().collect()).unwrap_or_default();
        let is = |t: &Value, k: &str| t.get("type").and_then(|v| v.as_str()) == Some(k);
        let ext = |t: &Value| t.get("external").and_then(|v| v.as_bool()).unwrap_or(false);
        let sel = |t: &Value| t.get("selected").and_then(|v| v.as_bool()).unwrap_or(false);
        let audio: Vec<&Value> = tracks.iter().copied().filter(|t| is(t, "audio")).collect();
        let subs: Vec<&Value> = tracks.iter().copied().filter(|t| is(t, "sub")).collect();
        let a_int: Vec<&Value> = audio.iter().copied().filter(|t| !ext(t)).collect();
        let s_int: Vec<&Value> = subs.iter().copied().filter(|t| !ext(t)).collect();
        let s_ext: Vec<&Value> = subs.iter().copied().filter(|t| ext(t)).collect();
        let use_a = !audio_titles.is_empty() && audio_titles.len() == a_int.len(); // Jellyfin names if they line up
        let use_s = !sub_titles.is_empty() && sub_titles.len() == s_int.len();
        let use_e = !external_titles.is_empty() && external_titles.len() == s_ext.len();
        let id = |t: &Value| t.get("id").cloned().unwrap_or(Value::Null);
        let mut a_items: Vec<Item> = a_int
            .iter()
            .enumerate()
            .map(|(i, t)| Item { id: id(t), label: Self::track_label(t, use_a.then(|| audio_titles[i].as_str())), selected: sel(t) })
            .collect();
        a_items.extend(audio.iter().filter(|t| ext(t)).map(|t| Item { id: id(t), label: Self::track_label(t, None), selected: sel(t) }));
        let mut s_items = vec![Item { id: json!("no"), label: "Off".into(), selected: !subs.iter().any(|t| sel(t)) }];
        s_items.extend(
            s_int
                .iter()
                .enumerate()
                .map(|(i, t)| Item { id: id(t), label: Self::track_label(t, use_s.then(|| sub_titles[i].as_str())), selected: sel(t) }),
        );
        s_items.extend(s_ext.iter().enumerate().map(|(i, t)| Item {
            id: id(t),
            label: Self::track_label(t, use_e.then(|| external_titles[i].as_str())) + " (external)",
            selected: sel(t),
        }));
        let first = |items: &Vec<Item>| items.iter().position(|x| x.selected).unwrap_or(0);
        let col = if a_items.is_empty() { 1 } else { 0 };
        let idx = [first(&a_items), first(&s_items)];
        self.popup = Some(Popup { col, idx, lists: [a_items, s_items] });
    }

    fn popup_input(&mut self, action: &str) -> Vec<Fx> {
        let Some(pp) = self.popup.as_mut() else { return vec![] };
        let col = pp.col;
        match action {
            "back" | "options" => {
                self.popup = None;
                vec![]
            }
            "left" | "right" => {
                let nc = if action == "left" { 0 } else { 1 };
                if !pp.lists[nc].is_empty() {
                    pp.col = nc;
                }
                vec![]
            }
            "up" | "down" => {
                let len = pp.lists[col].len();
                if len > 0 {
                    let i = pp.idx[col] as i64 + if action == "up" { -1 } else { 1 };
                    pp.idx[col] = i.clamp(0, len as i64 - 1) as usize;
                }
                vec![]
            }
            "confirm" if !pp.lists[col].is_empty() => {
                let pick = pp.idx[col].min(pp.lists[col].len() - 1);
                for (i, x) in pp.lists[col].iter_mut().enumerate() {
                    x.selected = i == pick;
                }
                let item = &pp.lists[col][pick];
                let prop = if col == 0 { "aid" } else { "sid" };
                let label = format!("{}{}", if col == 0 { "Audio: " } else { "Subtitles: " }, item.label);
                vec![Fx::Cmd(json!(["set_property", prop, item.id])), Fx::Flash(label)]
            }
            _ => vec![],
        }
    }

    // ------------------------------------------------------------------ drawing
    /// ASS events for osd-overlay (res_x = w, res_y = h), or "" when nothing is shown.
    pub fn render(&self, st: &St, w: f64, h: f64, now: f64, theme: &str, swap: bool) -> String {
        let show_flash = !self.flash.is_empty() && now < self.flash_until;
        if !self.visible && !st.buffering && !show_flash {
            return String::new();
        }
        let mut cv = Canvas::new(theme, swap);
        if !self.visible {
            if st.buffering {
                buffering(&mut cv, w, h);
            }
            if show_flash {
                self.draw_flash(&mut cv, w);
            }
            return cv.ass();
        }
        // soft dark bands top and bottom
        cv.shape_x(&ass::rrect(-200.0, -260.0, w + 400.0, 470.0, 0.0), (0, 0, 0), 0.82, 90, "");
        cv.shape_x(&ass::rrect(-200.0, h - 370.0, w + 400.0, 640.0, 0.0), (0, 0, 0), 0.88, 110, "");

        let m = 80.0;
        cv.glyph(m + 22.0, 74.0, 22.0, "back");
        cv.text(m + 58.0, 74.0, 22, WHITE, "Back", 0.75, 4, true);
        let tx = m + 150.0;
        cv.shape(&ass::rrect(tx - 22.0, 50.0, 2.0, 48.0, 1.0), WHITE, 0.25);
        let limit = (((w - tx - m) / (36.0 * 0.56)) as usize).max(10);
        cv.text(tx, 46.0, 36, WHITE, &ass::esc(&self.title, limit), 1.0, 7, true);
        if !self.subtitle.is_empty() {
            cv.text(tx, 90.0, 24, WHITE, &ass::esc(&self.subtitle, ((w - tx - m) / (24.0 * 0.52)) as usize), 0.72, 7, false);
        }

        // scrubber
        let (pos, dur) = (st.pos, st.duration);
        let shown = self.scrub.unwrap_or(pos);
        let frac = if dur > 0.0 { (shown / dur).clamp(0.0, 1.0) } else { 0.0 };
        let focused = self.row == Row::Scrub;
        let (y_bar, bar_w) = (h - 268.0, w - 2.0 * m);
        let bh = if focused { 10.0 } else { 6.0 };
        cv.text(m, y_bar - 20.0, 26, WHITE, &ass::fmt_time(shown), 1.0, 1, true);
        cv.text(w - m, y_bar - 20.0, 26, WHITE, &format!("-{}", ass::fmt_time((dur - shown).max(0.0))), 0.85, 3, true);
        cv.shape(&ass::rrect(m, y_bar - bh / 2.0, bar_w, bh, bh / 2.0), WHITE, 0.26);
        if self.scrub.is_some() && dur > 0.0 {
            let real = (pos / dur).clamp(0.0, 1.0);
            cv.shape(&ass::rrect(m, y_bar - bh / 2.0, (bar_w * real).max(bh), bh, bh / 2.0), WHITE, 0.45);
        }
        cv.shape(&ass::rrect(m, y_bar - bh / 2.0, (bar_w * frac).max(bh), bh, bh / 2.0), ACCENT, 1.0);
        let kx = m + bar_w * frac;
        if focused || self.scrub.is_some() {
            cv.shape_x(&ass::circle(kx, y_bar, 22.0), ACCENT, 0.45, 8, "");
            cv.shape(&ass::circle(kx, y_bar, 13.0), WHITE, 1.0);
            if let Some(s) = self.scrub {
                let label = ass::fmt_time(s);
                let bw = 22.0 + label.len() as f64 * 15.0;
                let bx = (kx - bw / 2.0).min(w - m - bw).max(m);
                cv.shape(&ass::rrect(bx, y_bar - 82.0, bw, 44.0, 12.0), (20, 20, 26), 0.92);
                cv.text(bx + bw / 2.0, y_bar - 60.0, 26, WHITE, &label, 1.0, 5, true);
            }
        } else {
            cv.shape(&ass::circle(kx, y_bar, 8.0), ACCENT, 1.0);
        }

        self.controls(&mut cv, w, h, st);
        legend(&mut cv, w, h);
        if st.buffering {
            buffering(&mut cv, w, h);
        }
        if let Some(pp) = &self.popup {
            popup(&mut cv, pp, w, h);
        }
        if show_flash {
            self.draw_flash(&mut cv, w);
        }
        cv.ass()
    }

    fn controls(&self, cv: &mut Canvas, w: f64, h: f64, st: &St) {
        let cy = h - 164.0;
        let btns = self.buttons();
        let specs: Vec<(&str, f64, bool)> = btns
            .iter()
            .map(|b| match *b {
                "playpause" => (*b, 50.0, false),
                "tracks" => (*b, 34.0, true),
                _ => (*b, 38.0, false),
            })
            .collect();
        let widths: Vec<f64> = specs.iter().map(|s| if s.2 { 300.0 } else { 2.0 * s.1 }).collect();
        let gap = 34.0;
        let mut x = w / 2.0 - (widths.iter().sum::<f64>() + gap * (widths.len() as f64 - 1.0)) / 2.0;
        for ((b, r, pill), bw) in specs.iter().zip(widths.iter()) {
            let (b, r, pill, bw) = (*b, *r, *pill, *bw);
            let focused = self.row == Row::Buttons && b == self.focus;
            let fg = if focused { DARK } else { WHITE };
            if focused {
                if pill {
                    cv.shape_x(&ass::rrect(x - 6.0, cy - r - 6.0, bw + 12.0, 2.0 * r + 12.0, r + 6.0), WHITE, 0.30, 6, "");
                } else {
                    cv.shape_x(&ass::circle(x + r, cy, r + 7.0), WHITE, 0.30, 6, "");
                }
            }
            if pill {
                cv.shape(&ass::rrect(x, cy - r, bw, 2.0 * r, r), WHITE, if focused { 1.0 } else { 0.16 });
                icon(cv, "tracks", x + 40.0, cy, 16.0, fg);
                cv.text(x + 66.0, cy, 24, fg, "Audio & Subtitles", 1.0, 4, true);
            } else {
                cv.shape(&ass::circle(x + r, cy, r), WHITE, if focused { 1.0 } else { 0.16 });
                let name = if b == "playpause" { if st.paused { "play" } else { "pause" } } else { b };
                icon(cv, name, x + r, cy, r * 0.5, fg);
                if focused {
                    let label = match b {
                        "rewind" => "Rewind 10s",
                        "forward" => "Forward 10s",
                        "next" => "Next Episode",
                        _ => {
                            if st.paused {
                                "Play"
                            } else {
                                "Pause"
                            }
                        }
                    };
                    cv.text(x + r, cy + r + 12.0, 20, WHITE, label, 0.9, 8, true);
                }
            }
            x += bw + gap;
        }
    }

    fn draw_flash(&self, cv: &mut Canvas, w: f64) {
        let text = ass::esc(&self.flash, 60);
        let fw = 60.0 + text.chars().count() as f64 * 12.5;
        cv.shape(&ass::rrect(w / 2.0 - fw / 2.0, 140.0, fw, 56.0, 28.0), (20, 20, 26), 0.88);
        cv.text(w / 2.0, 168.0, 24, WHITE, &text, 1.0, 5, true);
    }
}

fn icon(cv: &mut Canvas, name: &str, cx: f64, cy: f64, s: f64, c: Rgb) {
    match name {
        "play" => cv.shape(&ass::poly(&[(cx - s * 0.55, cy - s * 0.8), (cx + s * 0.85, cy), (cx - s * 0.55, cy + s * 0.8)]), c, 1.0),
        "pause" => {
            cv.shape(&ass::rrect(cx - s * 0.62, cy - s * 0.8, s * 0.42, s * 1.6, s * 0.12), c, 1.0);
            cv.shape(&ass::rrect(cx + s * 0.2, cy - s * 0.8, s * 0.42, s * 1.6, s * 0.12), c, 1.0);
        }
        "rewind" | "forward" => {
            let (r_out, r_in) = (s * 1.05, s * 0.8);
            let mid = (r_out + r_in) / 2.0;
            if name == "rewind" {
                cv.shape(&ass::arc(cx, cy, r_out, r_in, -70.0, 215.0), c, 1.0);
                let a = 215f64.to_radians();
                let (ax, ay) = (cx + mid * a.cos(), cy + mid * a.sin());
                cv.shape(&ass::poly(&[(ax - s * 0.42, ay + s * 0.05), (ax + s * 0.32, ay - s * 0.34), (ax + s * 0.28, ay + s * 0.42)]), c, 1.0);
            } else {
                cv.shape(&ass::arc(cx, cy, r_out, r_in, -35.0, 250.0), c, 1.0);
                let a = (-35f64).to_radians();
                let (ax, ay) = (cx + mid * a.cos(), cy + mid * a.sin());
                cv.shape(&ass::poly(&[(ax + s * 0.42, ay + s * 0.05), (ax - s * 0.32, ay - s * 0.34), (ax - s * 0.28, ay + s * 0.42)]), c, 1.0);
            }
            cv.text(cx, cy + s * 0.05, (s * 0.95) as i32, c, "10", 1.0, 5, true);
        }
        "next" => {
            cv.shape(&ass::poly(&[(cx - s * 0.75, cy - s * 0.75), (cx + s * 0.45, cy), (cx - s * 0.75, cy + s * 0.75)]), c, 1.0);
            cv.shape(&ass::rrect(cx + s * 0.5, cy - s * 0.75, s * 0.3, s * 1.5, s * 0.08), c, 1.0);
        }
        "tracks" => {
            cv.shape(&ass::rrect(cx - s * 1.1, cy - s * 0.85, s * 2.2, s * 1.5, s * 0.35), c, 1.0);
            cv.shape(&ass::poly(&[(cx - s * 0.55, cy + s * 0.6), (cx - s * 0.1, cy + s * 0.6), (cx - s * 0.6, cy + s * 1.05)]), c, 1.0);
            let inv = if c == WHITE { DARK } else { WHITE };
            cv.shape(&ass::rrect(cx - s * 0.7, cy - s * 0.38, s * 0.55, s * 0.22, s * 0.1), inv, 1.0);
            cv.shape(&ass::rrect(cx - s * 0.05, cy - s * 0.38, s * 0.75, s * 0.22, s * 0.1), inv, 1.0);
            cv.shape(&ass::rrect(cx - s * 0.7, cy + s * 0.02, s * 1.4, s * 0.22, s * 0.1), inv, 1.0);
        }
        _ => {}
    }
}

fn legend(cv: &mut Canvas, w: f64, h: f64) {
    let y = h - 40.0;
    let r = 15.0;
    let items: [(&[&str], &str); 3] = [(&["confirm"], "Select"), (&["back"], "Back"), (&["lb", "rb"], "Skip 10s")];
    let widths: Vec<(f64, f64)> = items
        .iter()
        .map(|(roles, label)| {
            let gw = roles.iter().map(|ro| cv.glyph_w(ro, r)).sum::<f64>() + 5.0 * (roles.len() as f64 - 1.0);
            (gw, gw + 10.0 + label.len() as f64 * 11.5)
        })
        .collect();
    let sep = 34.0;
    let mut x = w / 2.0 - (widths.iter().map(|w| w.1).sum::<f64>() + sep * (items.len() as f64 - 1.0)) / 2.0;
    for (i, ((roles, label), (gw, iw))) in items.iter().zip(widths.iter()).enumerate() {
        let mut gx = x;
        for role in roles.iter() {
            let rw = cv.glyph_w(role, r);
            cv.glyph(gx + rw / 2.0, y, r, role);
            gx += rw + 5.0;
        }
        cv.text(x + gw + 10.0, y, 20, WHITE, label, 0.82, 4, false);
        x += iw + sep;
        if i < items.len() - 1 {
            cv.text(x - sep / 2.0, y, 20, WHITE, "\u{b7}", 0.45, 5, false);
        }
    }
}

fn popup(cv: &mut Canvas, pp: &Popup, w: f64, h: f64) {
    let (pw, ph) = ((w - 160.0).min(1100.0), 560.0);
    let (px, py) = ((w - pw) / 2.0, (h - ph) / 2.0 - 40.0);
    cv.shape_x(&ass::rrect(px - 10.0, py + 6.0, pw + 20.0, ph + 20.0, 26.0), (0, 0, 0), 0.55, 24, "");
    cv.shape(&ass::rrect(px, py, pw, ph, 18.0), (20, 20, 26), 0.94);
    cv.text(px + 40.0, py + 34.0, 32, WHITE, "Audio & Subtitles", 1.0, 7, true);
    let cw = (pw - 120.0) / 2.0;
    let visible_rows = 7usize;
    for (ci, head) in ["AUDIO", "SUBTITLES"].iter().enumerate() {
        let items = &pp.lists[ci];
        let cx = px + 40.0 + ci as f64 * (cw + 40.0);
        let active = pp.col == ci;
        cv.text_x(cx, py + 96.0, 18, if active { ACCENT } else { WHITE }, head, if active { 1.0 } else { 0.55 }, 7, true, "\\fsp2");
        if items.is_empty() {
            cv.text(cx, py + 140.0, 22, WHITE, "None available", 0.5, 7, false);
            continue;
        }
        let sel = pp.idx[ci];
        let start = sel.saturating_sub(visible_rows / 2).min(items.len().saturating_sub(visible_rows));
        for (row, item) in items.iter().skip(start).take(visible_rows).enumerate() {
            let i = start + row;
            let iy = py + 132.0 + row as f64 * 54.0;
            let focused = active && i == sel;
            if focused {
                cv.shape(&ass::rrect(cx - 14.0, iy, cw + 14.0, 46.0, 23.0), WHITE, 1.0);
            }
            let fg = if focused { DARK } else { WHITE };
            if item.selected {
                cv.shape(
                    &ass::poly(&[
                        (cx + 2.0, iy + 23.0),
                        (cx + 9.0, iy + 31.0),
                        (cx + 22.0, iy + 15.0),
                        (cx + 25.0, iy + 18.0),
                        (cx + 9.0, iy + 36.0),
                        (cx - 1.0, iy + 26.0),
                    ]),
                    if focused { DARK } else { ACCENT },
                    1.0,
                );
            }
            let op = if focused || item.selected { 1.0 } else { 0.8 };
            cv.text(cx + 36.0, iy + 23.0, 22, fg, &ass::esc(&item.label, ((cw - 50.0) / (22.0 * 0.52)) as usize), op, 4, focused);
        }
        if items.len() > visible_rows {
            cv.text(cx + cw - 4.0, py + 96.0, 16, WHITE, &format!("{} / {}", sel + 1, items.len()), 0.5, 9, false);
        }
    }
    let hy = py + ph - 36.0;
    cv.glyph(px + 54.0, hy, 15.0, "confirm");
    cv.text(px + 78.0, hy, 20, WHITE, "Select", 0.82, 4, false);
    cv.glyph(px + 170.0, hy, 15.0, "back");
    cv.text(px + 194.0, hy, 20, WHITE, "Close", 0.82, 4, false);
    cv.text(px + 290.0, hy, 20, WHITE, "\u{2190} \u{2192} Audio / Subtitles", 0.6, 4, false);
}

fn buffering(cv: &mut Canvas, w: f64, h: f64) {
    cv.shape(&ass::rrect(w / 2.0 - 110.0, h / 2.0 - 30.0, 220.0, 60.0, 30.0), (20, 20, 26), 0.8);
    cv.text(w / 2.0, h / 2.0, 24, WHITE, "Buffering\u{2026}", 1.0, 5, true);
}

fn lang_name(code: &str) -> Option<&'static str> {
    Some(match code {
        "eng" | "en" => "English",
        "fre" | "fra" | "fr" => "French",
        "ger" | "deu" | "de" => "German",
        "spa" | "es" => "Spanish",
        "ita" | "it" => "Italian",
        "jpn" | "ja" => "Japanese",
        "por" | "pt" => "Portuguese",
        "rus" | "ru" => "Russian",
        "chi" | "zho" | "zh" => "Chinese",
        "kor" | "ko" => "Korean",
        "dut" | "nld" | "nl" => "Dutch",
        "swe" | "sv" => "Swedish",
        "nor" | "no" => "Norwegian",
        "dan" | "da" => "Danish",
        "fin" | "fi" => "Finnish",
        "pol" | "pl" => "Polish",
        "tur" | "tr" => "Turkish",
        "ara" | "ar" => "Arabic",
        "hin" | "hi" => "Hindi",
        "cze" | "ces" => "Czech",
        "gre" | "ell" => "Greek",
        "heb" => "Hebrew",
        "hun" => "Hungarian",
        "tha" => "Thai",
        "ukr" => "Ukrainian",
        "vie" => "Vietnamese",
        "und" => "Unknown",
        _ => return None,
    })
}

fn codec_name(code: &str) -> Option<&'static str> {
    Some(match code {
        "truehd" => "Dolby TrueHD",
        "eac3" => "Dolby Digital+",
        "ac3" => "Dolby Digital",
        "dts" => "DTS",
        "dts-hd" => "DTS-HD",
        "aac" => "AAC",
        "flac" => "FLAC",
        "opus" => "Opus",
        "mp3" => "MP3",
        "vorbis" => "Vorbis",
        "pcm_s16le" | "pcm_s24le" => "PCM",
        "subrip" | "srt" => "SRT",
        "ass" => "ASS",
        "ssa" => "SSA",
        "webvtt" => "WebVTT",
        "hdmv_pgs_subtitle" | "pgs" => "PGS",
        "dvd_subtitle" => "VobSub",
        "dvb_subtitle" => "DVB",
        "mov_text" => "Text",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st(pos: f64, dur: f64) -> St {
        St { pos, duration: dur, paused: false, buffering: false }
    }

    #[test]
    fn hidden_presses_wake_and_scrub() {
        let mut h = Hud::new("Film".into(), String::new());
        assert!(h.handle("up", 0.0, &st(100.0, 1000.0)).is_empty());
        assert!(h.visible);
        h.hide();
        let fx = h.handle("confirm", 1.0, &st(100.0, 1000.0));
        assert!(matches!(fx.as_slice(), [Fx::Cmd(_)])); // pause
        h.hide();
        h.handle("right", 2.0, &st(100.0, 1000.0));
        assert!(h.row == Row::Scrub && h.scrub == Some(110.0));
        let fx = h.tick(2.7, &st(100.0, 1000.0));
        match fx.as_slice() {
            [Fx::Cmd(c)] => assert_eq!(c, &json!(["seek", 110.0, "absolute", "exact"])),
            _ => panic!("scrub should commit"),
        }
        assert!(!h.render(&st(100.0, 1000.0), 1920.0, 1080.0, 2.7, "ps", false).is_empty());
    }

    #[test]
    fn back_leaves_and_tracks_popup_picks() {
        let mut h = Hud::new("Film".into(), String::new());
        h.handle("up", 0.0, &st(0.0, 100.0));
        assert!(matches!(h.handle("back", 0.1, &st(0.0, 100.0)).as_slice(), [Fx::Stop]));
        let tl = json!([{"id":1,"type":"audio","lang":"eng","codec":"ac3","demux-channel-count":6,"selected":true},
                        {"id":1,"type":"sub","lang":"fre","codec":"subrip"}]);
        h.open_tracks(&tl, &[], &[], &[]);
        h.handle("right", 0.2, &st(0.0, 100.0));
        h.handle("down", 0.3, &st(0.0, 100.0));
        let fx = h.handle("confirm", 0.4, &st(0.0, 100.0));
        match fx.as_slice() {
            [Fx::Cmd(c), Fx::Flash(f)] => {
                assert_eq!(c, &json!(["set_property", "sid", 1]));
                assert_eq!(f, "Subtitles: French \u{b7} SRT");
            }
            _ => panic!("expected sid + flash"),
        }
        assert_eq!(Hud::track_label(&tl[0], None), "English \u{b7} Dolby Digital \u{b7} 5.1");
    }
}
