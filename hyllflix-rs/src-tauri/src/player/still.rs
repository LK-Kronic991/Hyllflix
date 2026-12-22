//! "Are you still watching?" (port of stillwatching.py): asks after `episodes` (3) episodes in a row started by the
//! Up Next countdown on its own, or `minutes` (120) of playback without any input. The card pauses MPV and offers
//! Continue Watching / Ask Me Later / Don't Ask Again; with no answer for `timeoutSeconds` (300) playback stops.

use super::ass::{self, Canvas, ACCENT, DARK, WHITE};
use serde_json::Value;

pub const OVERLAY_ID: i64 = 22;
pub const CHOICES: [(&str, &str); 3] = [("continue", "Continue Watching"), ("later", "Ask Me Later"), ("never", "Don't Ask Again")];

pub struct Prompt {
    pub focus: usize,
    opened: f64,
    pub reason: &'static str,
}

pub struct Still {
    enabled: bool,
    episodes: u32,
    pub idle_limit: f64,
    pub timeout: f64,
    pub auto: u32,
    pub idle: f64,
    last: f64,
    pub prompt: Option<Prompt>,
}

impl Still {
    pub fn new(cfg: &Value, now: f64) -> Still {
        let num = |k: &str, d: f64| cfg.get(k).and_then(|v| v.as_f64()).filter(|v| *v > 0.0).unwrap_or(d);
        Still {
            enabled: cfg.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
            episodes: num("episodes", 3.0).max(1.0) as u32,
            idle_limit: (num("minutes", 120.0) * 60.0).max(60.0),
            timeout: num("timeoutSeconds", 300.0).max(10.0),
            auto: 0,
            idle: 0.0,
            last: now,
            prompt: None,
        }
    }

    /// Any input while playing (not while the card is up: that is an answer).
    pub fn note_input(&mut self) {
        if self.prompt.is_none() {
            self.auto = 0;
            self.idle = 0.0;
        }
    }

    pub fn tick(&mut self, now: f64, playing: bool) {
        let dt = (now - self.last).clamp(0.0, 5.0); // a suspended PC is not hours of playback
        self.last = now;
        if playing && self.prompt.is_none() {
            self.idle += dt;
        }
    }

    pub fn auto_advanced(&mut self) {
        self.auto += 1;
    }

    pub fn manual_advance(&mut self) {
        self.auto = 0;
        self.idle = 0.0;
    }

    pub fn due(&self) -> Option<&'static str> {
        if !self.enabled || self.prompt.is_some() {
            None
        } else if self.auto >= self.episodes {
            Some("episodes")
        } else if self.idle >= self.idle_limit {
            Some("idle")
        } else {
            None
        }
    }

    pub fn open(&mut self, now: f64, reason: &'static str) {
        self.prompt = Some(Prompt { focus: 0, opened: now, reason });
    }

    pub fn expired(&self, now: f64) -> bool {
        self.prompt.as_ref().is_some_and(|p| now - p.opened >= self.timeout)
    }

    pub fn seconds_left(&self, now: f64) -> i64 {
        self.prompt.as_ref().map(|p| (self.timeout - (now - p.opened)).ceil().max(0.0) as i64).unwrap_or(0)
    }

    /// Input while the card is up: the choice, or None.
    pub fn handle(&mut self, action: &str) -> Option<&'static str> {
        let p = self.prompt.as_mut()?;
        match action {
            "left" | "l1" => p.focus = p.focus.saturating_sub(1),
            "right" | "r1" => p.focus = (p.focus + 1).min(CHOICES.len() - 1),
            "confirm" | "start" => return Some(CHOICES[p.focus].0),
            "back" => return Some("continue"), // B: "yes, I'm here"
            _ => {}
        }
        None
    }

    pub fn close(&mut self, choice: &str) {
        self.prompt = None;
        self.auto = 0;
        self.idle = 0.0;
        if choice == "never" {
            self.enabled = false;
        }
    }

    pub fn reason_text(&self) -> String {
        match self.prompt.as_ref().map(|p| p.reason) {
            Some("episodes") => format!("{} episodes have played in a row.", self.auto),
            _ => format!("Nothing has been pressed for {} minutes.", (self.idle_limit / 60.0).round() as i64),
        }
    }

    /// The card: dimmed frame, centred box, three pill buttons, countdown, legend.
    pub fn render(&self, title: &str, w: f64, h: f64, now: f64, theme: &str, swap: bool) -> String {
        let Some(p) = &self.prompt else { return String::new() };
        let mut cv = Canvas::new(theme, swap);
        cv.shape(&ass::rrect(-10.0, -10.0, w + 20.0, h + 20.0, 0.0), (5, 5, 8), 0.62);
        let (cw, ch) = (980.0, 380.0);
        let (cx, cy) = ((w - cw) / 2.0, (h - ch) / 2.0 - 20.0);
        cv.shape_x(&ass::rrect(cx - 14.0, cy + 10.0, cw + 28.0, ch + 28.0, 34.0), (0, 0, 0), 0.6, 26, "");
        cv.shape(&ass::rrect(cx, cy, cw, ch, 24.0), (24, 24, 31), 0.93);
        cv.shape(&ass::rrect(cx + 26.0, cy, cw - 52.0, 3.0, 1.5), ACCENT, 0.9);
        cv.text_x(w / 2.0, cy + 62.0, 22, ACCENT, "STILL THERE?", 1.0, 5, true, "\\fsp4");
        let line = if title.is_empty() { "Are you still watching?".to_string() } else { format!("Are you still watching {}?", ass::esc(title, 40)) };
        cv.text(w / 2.0, cy + 124.0, 42, WHITE, &line, 1.0, 5, true);
        cv.text(w / 2.0, cy + 178.0, 22, WHITE, &self.reason_text(), 0.62, 5, false);
        let widths: Vec<f64> = CHOICES.iter().map(|(_, l)| 76.0 + l.chars().count() as f64 * 14.5).collect();
        let gap = 22.0;
        let mut x = w / 2.0 - (widths.iter().sum::<f64>() + gap * (widths.len() as f64 - 1.0)) / 2.0;
        let (py, ph) = (cy + 228.0, 64.0);
        for (i, ((_, label), bw)) in CHOICES.iter().zip(widths.iter()).enumerate() {
            let focused = p.focus == i;
            if focused {
                cv.shape(&ass::rrect(x - 6.0, py - 6.0, bw + 12.0, ph + 12.0, (ph + 12.0) / 2.0), WHITE, 0.25);
                cv.shape(&ass::rrect(x, py, *bw, ph, ph / 2.0), WHITE, 1.0);
            } else {
                cv.shape(&ass::rrect(x, py, *bw, ph, ph / 2.0), WHITE, 0.13);
            }
            cv.text(x + bw / 2.0, py + ph / 2.0, 24, if focused { DARK } else { WHITE }, label, 1.0, 5, true);
            x += bw + gap;
        }
        let left = self.seconds_left(now);
        cv.text(w / 2.0, cy + ch - 38.0, 19, WHITE, &format!("Playback stops in {}:{:02} if nobody answers", left / 60, left % 60), 0.5, 5, false);
        let gy = cy + ch + 44.0;
        let mut gx = w / 2.0 - 170.0;
        for (role, label) in [("confirm", "Select"), ("back", "Continue")] {
            cv.glyph(gx, gy, 15.0, role);
            cv.text(gx + 24.0, gy, 20, WHITE, label, 0.8, 4, false);
            gx += 150.0;
        }
        cv.text(gx + 4.0, gy, 20, WHITE, "\u{2190} \u{2192} Move", 0.6, 4, false);
        cv.ass()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn asks_after_three_auto_episodes() {
        let mut s = Still::new(&json!({"enabled": true}), 0.0);
        for _ in 0..3 {
            assert!(s.due().is_none());
            s.auto_advanced();
        }
        assert_eq!(s.due(), Some("episodes"));
        s.open(10.0, "episodes");
        assert_eq!(s.seconds_left(10.0), 300);
        assert!(s.handle("right").is_none());
        assert_eq!(s.handle("confirm"), Some("later"));
        s.close("later");
        assert!(s.due().is_none());
        assert!(!s.expired(10.0));
    }
}
