//! "Skip Intro" from Jellyfin Media Segments (port of skip_segments.py).
//! Entering an intro slides a pill in from the right (bottom-right). HUD hidden: low and focused, A skips. HUD up:
//! above the scrubber, Up from the scrubber focuses it; Square / X skips at any time. A skipped (or played-through)
//! intro never comes back for this file. With the HUD hidden it tucks away after 10 s; any input brings it back.

use super::ass::{self, Canvas, DARK, WHITE};
use serde_json::Value;

pub const OVERLAY_ID: i64 = 23;
pub const Z: i64 = 6;
const TICKS: f64 = 10_000_000.0;
const SLIDE_S: f64 = 0.34;
const IDLE_COLLAPSE_S: f64 = 10.0;
const END_GUARD_S: f64 = 1.0;
const MIN_LEN_S: f64 = 3.0;

#[derive(Clone)]
pub struct Seg {
    pub kind: String,
    pub label: String,
    pub start: f64,
    pub end: f64,
}

fn ease(t: f64) -> f64 {
    let t = t.clamp(0.0, 1.0);
    1.0 - (1.0 - t).powi(3)
}

/// Payload segments -> intros only, in seconds, sorted, overlaps cut away.
pub fn parse(segments: &Value, duration: f64) -> Vec<Seg> {
    let mut out = Vec::new();
    for s in segments.as_array().into_iter().flatten() {
        let kind = s.get("type").or_else(|| s.get("Type")).and_then(|v| v.as_str()).unwrap_or("");
        if kind != "Intro" {
            continue;
        }
        let num = |a: &str, b: &str| s.get(a).or_else(|| s.get(b)).and_then(|v| v.as_f64()).unwrap_or(0.0);
        let start = (num("startTicks", "StartTicks") / TICKS).max(0.0);
        let mut end = num("endTicks", "EndTicks") / TICKS;
        if duration > 0.0 && end > duration {
            end = duration;
        }
        if end - start < MIN_LEN_S {
            continue;
        }
        out.push(Seg { kind: kind.into(), label: "Skip Intro".into(), start, end });
    }
    out.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));
    let mut clean: Vec<Seg> = Vec::new();
    for mut seg in out {
        if let Some(last) = clean.last() {
            if seg.start < last.end {
                seg.start = last.end;
                if seg.end - seg.start < MIN_LEN_S {
                    continue;
                }
            }
        }
        clean.push(seg);
    }
    clean
}

pub struct Skip {
    pub segments: Vec<Seg>,
    done: Vec<usize>,
    pub active: Option<usize>,
    collapsed: bool,
    woke_at: f64,
    vis_from: f64,
    vis_to: f64,
    vis_t0: f64,
    y: Option<f64>,
    y_target: Option<f64>,
    shown: Option<Seg>,
}

impl Skip {
    pub fn new(segments: &Value, duration: f64) -> Skip {
        let mut s = Skip::empty();
        s.load(segments, duration);
        s
    }

    /// New file (first play or the Up Next episode).
    pub fn load(&mut self, segments: &Value, duration: f64) {
        *self = Skip { segments: parse(segments, duration), ..Skip::empty() };
    }

    fn empty() -> Skip {
        Skip {
            segments: vec![],
            done: vec![],
            active: None,
            collapsed: false,
            woke_at: 0.0,
            vis_from: 0.0,
            vis_to: 0.0,
            vis_t0: 0.0,
            y: None,
            y_target: None,
            shown: None,
        }
    }

    pub fn has_segments(&self) -> bool {
        !self.segments.is_empty()
    }

    fn index_at(&self, pos: Option<f64>) -> Option<usize> {
        let pos = pos?;
        self.segments.iter().enumerate().position(|(i, s)| s.start <= pos && pos < s.end - END_GUARD_S && !self.done.contains(&i))
    }

    fn visibility(&mut self, now: f64) -> f64 {
        if self.vis_from == self.vis_to {
            return self.vis_to;
        }
        let t = (now - self.vis_t0) / SLIDE_S;
        if t >= 1.0 {
            self.vis_from = self.vis_to;
            return self.vis_to;
        }
        self.vis_from + (self.vis_to - self.vis_from) * ease(t)
    }

    /// The pill is still gliding up / down after the HUD appeared or went away.
    pub fn settling(&self) -> bool {
        matches!((self.y, self.y_target), (Some(y), Some(t)) if (y - t).abs() >= 0.5)
    }

    pub fn animating(&self, now: f64) -> bool {
        self.vis_from != self.vis_to && now - self.vis_t0 < SLIDE_S
    }

    fn target(&mut self, value: f64, now: f64) {
        if value == self.vis_to {
            return;
        }
        self.vis_from = self.visibility(now);
        self.vis_to = value;
        self.vis_t0 = now;
    }

    pub fn update(&mut self, pos: Option<f64>, now: f64, hud_visible: bool, suppressed: bool) {
        let idx = self.index_at(pos);
        if idx != self.active {
            if let (Some(a), None, Some(p)) = (self.active, idx, pos) {
                if p >= self.segments[a].end - END_GUARD_S && !self.done.contains(&a) {
                    self.done.push(a); // played through: never again for this file
                }
            }
            self.active = idx;
            if let Some(i) = idx {
                self.collapsed = false;
                self.woke_at = now;
                self.shown = Some(self.segments[i].clone());
            }
        }
        if self.active.is_some() && !hud_visible && !self.collapsed && now - self.woke_at >= IDLE_COLLAPSE_S {
            self.collapsed = true;
        }
        let show = self.active.is_some() && !suppressed && (hud_visible || !self.collapsed);
        self.target(if show { 1.0 } else { 0.0 }, now);
    }

    /// Any input while a segment runs: bring a tucked-away pill back.
    pub fn wake(&mut self, now: f64) {
        if self.active.is_some() {
            self.collapsed = false;
            self.woke_at = now;
        }
    }

    pub fn offered(&self) -> bool {
        self.active.is_some() && self.vis_to == 1.0
    }

    pub fn label(&self) -> String {
        self.active.map(|i| self.segments[i].label.clone()).unwrap_or_default()
    }

    /// Skip the current intro: (target seconds, segment).
    pub fn skip(&mut self) -> Option<(f64, Seg)> {
        let i = self.active.take()?;
        self.done.push(i);
        let seg = self.segments[i].clone();
        Some((seg.end, seg))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render(&mut self, w: f64, h: f64, now: f64, hud_visible: bool, focused: bool, dt: f64, theme: &str, swap: bool) -> String {
        let vis = self.visibility(now);
        let Some(seg) = self.shown.clone().filter(|_| vis > 0.001) else {
            self.y = None;
            self.y_target = None;
            return String::new();
        };
        let mut cv = Canvas::new(theme, swap);
        let label = seg.label;
        let (ph, size, r_glyph) = (66.0, 27, 15.0);
        let gw = cv.glyph_w("square", r_glyph);
        let text_w = label.chars().count() as f64 * size as f64 * 0.53;
        let pw = 28.0 + gw + 14.0 + text_w + 18.0 + 26.0 + 28.0;
        let margin = 80.0;
        let y_target = if hud_visible { h - 268.0 - 74.0 - ph } else { h - 120.0 - ph };
        self.y_target = Some(y_target);
        let y = match self.y {
            None => y_target,
            Some(y) => {
                let ny = y + (y_target - y) * (dt * 9.0).min(1.0);
                if (ny - y_target).abs() < 0.5 { y_target } else { ny }
            }
        };
        self.y = Some(y);
        let e = vis;
        let x = w - margin - pw + (1.0 - e) * (pw + margin + 40.0);
        let op = (e * 1.15).clamp(0.0, 1.0);
        cv.shape_x(&ass::rrect(x - 4.0, y + 10.0, pw + 8.0, ph + 6.0, (ph + 6.0) / 2.0), (0, 0, 0), 0.50 * op, 18, "");
        let fg;
        if focused {
            cv.shape_x(&ass::rrect(x - 7.0, y - 7.0, pw + 14.0, ph + 14.0, (ph + 14.0) / 2.0), WHITE, 0.26 * op, 8, "");
            cv.shape(&ass::rrect(x, y, pw, ph, ph / 2.0), WHITE, 0.96 * op);
            fg = DARK;
        } else {
            cv.shape_x(&ass::rrect(x, y, pw, ph, ph / 2.0), (24, 24, 30), 0.58 * op, 1, &format!("\\bord1.6\\3c&HFFFFFF&\\3a{}", ass::alpha(0.38 * op)));
            cv.shape_x(
                &ass::rrect(x, y, pw, ph, ph / 2.0),
                WHITE,
                0.07 * op,
                0,
                &format!("\\clip({},{},{},{})", x as i64, y as i64, (x + pw) as i64, (y + ph * 0.48) as i64),
            );
            fg = WHITE;
        }
        let cy = y + ph / 2.0;
        if op > 0.6 {
            cv.glyph(x + 28.0 + gw / 2.0, cy, r_glyph, "square");
        }
        let tx = x + 28.0 + gw + 14.0;
        cv.text(tx, cy, size, fg, &ass::esc(&label, 0), op, 4, true);
        let ix = tx + text_w + 18.0 + 13.0;
        let s = 9.0;
        for dx in [-7.0, 5.0] {
            cv.shape(&ass::poly(&[(ix + dx - s * 0.55, cy - s), (ix + dx + s * 0.6, cy), (ix + dx - s * 0.55, cy + s)]), fg, op);
        }
        cv.shape(&ass::rrect(ix + 12.0, cy - s, 3.2, 2.0 * s, 1.2), fg, op);
        cv.ass()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn intro_offered_then_skipped_once() {
        let segs = json!([{"type":"Intro","startTicks":10*10_000_000i64,"endTicks":70*10_000_000i64},
                          {"type":"Outro","startTicks":0,"endTicks":5*10_000_000i64}]);
        let mut s = Skip::new(&segs, 1000.0);
        assert_eq!(s.segments.len(), 1);
        s.update(Some(5.0), 0.0, false, false);
        assert!(!s.offered());
        s.update(Some(12.0), 1.0, false, false);
        assert!(s.offered() && s.label() == "Skip Intro");
        assert!(!s.render(1920.0, 1080.0, 1.2, false, true, 0.1, "xbox", false).is_empty());
        let (to, _) = s.skip().unwrap();
        assert_eq!(to, 70.0);
        s.update(Some(20.0), 2.0, false, false); // sought back in: not again
        assert!(!s.offered());
    }
}
