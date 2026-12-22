//! Vector drawing for MPV's `osd-overlay` (ASS events): the canvas, shape paths and the controller button glyphs.
//! Port of player_hud.py's helpers and controller_glyphs.py's ass_glyph() - same numbers, so it looks the same.

use std::f64::consts::PI;

pub type Rgb = (u8, u8, u8);

pub const WHITE: Rgb = (255, 255, 255);
pub const DARK: Rgb = (11, 11, 15);
pub const ACCENT: Rgb = (232, 48, 74); // HyllFlix red
pub const BLACK: Rgb = (0, 0, 0);

/// Python's "%.1f" with the trailing zeros and dot dropped.
pub fn n(v: f64) -> String {
    let s = format!("{:.1}", v);
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s == "-0" { "0".into() } else { s.to_string() }
}

pub fn col(c: Rgb) -> String {
    format!("&H{:02X}{:02X}{:02X}&", c.2, c.1, c.0)
}

/// opacity 0..1 -> ASS alpha (00 opaque, FF invisible)
pub fn alpha(op: f64) -> String {
    format!("&H{:02X}&", (255.0 * (1.0 - op.clamp(0.0, 1.0))).round() as u8)
}

pub fn fmt_time(seconds: f64) -> String {
    let s = (seconds + 0.5).max(0.0) as i64;
    let (h, m, s) = (s / 3600, (s / 60) % 60, s % 60);
    if h > 0 { format!("{h}:{m:02}:{s:02}") } else { format!("{m:02}:{s:02}") }
}

/// Text safe inside ASS (no override blocks), cut to `limit` characters with an ellipsis.
pub fn esc(text: &str, limit: usize) -> String {
    let out: String = text
        .chars()
        .map(|c| match c {
            '{' => '(',
            '}' => ')',
            '\\' => '/',
            '\r' | '\n' => ' ',
            c => c,
        })
        .collect();
    if limit > 0 && out.chars().count() > limit {
        let cut: String = out.chars().take(limit.max(2) - 1).collect();
        format!("{}\u{2026}", cut.trim_end())
    } else {
        out
    }
}

// ----------------------------------------------------------------------------- paths (absolute coordinates)
pub fn rrect(x: f64, y: f64, w: f64, h: f64, r: f64) -> String {
    let r = r.min(w / 2.0).min(h / 2.0).max(0.0);
    let c = r * 0.5523;
    let p = |v: &[f64]| v.iter().map(|x| n(*x)).collect::<Vec<_>>().join(" ");
    format!(
        "m {} l {} b {} l {} b {} l {} b {} l {} b {}",
        p(&[x + r, y]),
        p(&[x + w - r, y]),
        p(&[x + w - r + c, y, x + w, y + r - c, x + w, y + r]),
        p(&[x + w, y + h - r]),
        p(&[x + w, y + h - r + c, x + w - r + c, y + h, x + w - r, y + h]),
        p(&[x + r, y + h]),
        p(&[x + r - c, y + h, x, y + h - r + c, x, y + h - r]),
        p(&[x, y + r]),
        p(&[x, y + r - c, x + r - c, y, x + r, y]),
    )
}

pub fn circle(cx: f64, cy: f64, r: f64) -> String {
    rrect(cx - r, cy - r, 2.0 * r, 2.0 * r, r)
}

pub fn poly(points: &[(f64, f64)]) -> String {
    let parts: Vec<String> = points.iter().map(|(x, y)| format!("{} {}", n(*x), n(*y))).collect();
    format!("m {}", parts.join(" l "))
}

/// Thick arc (ring segment), degrees, screen coordinates (y down).
pub fn arc(cx: f64, cy: f64, r_out: f64, r_in: f64, a0: f64, a1: f64) -> String {
    let steps = 28;
    let mut pts = Vec::with_capacity(2 * steps + 2);
    for i in 0..=steps {
        let a = (a0 + (a1 - a0) * i as f64 / steps as f64).to_radians();
        pts.push((cx + r_out * a.cos(), cy + r_out * a.sin()));
    }
    for i in 0..=steps {
        let a = (a1 - (a1 - a0) * i as f64 / steps as f64).to_radians();
        pts.push((cx + r_in * a.cos(), cy + r_in * a.sin()));
    }
    poly(&pts)
}

fn ring(cx: f64, cy: f64, r_out: f64, r_in: f64) -> String {
    let steps = 40;
    let outer: Vec<_> = (0..steps)
        .map(|i| {
            let a = 2.0 * PI * i as f64 / steps as f64;
            (cx + r_out * a.cos(), cy + r_out * a.sin())
        })
        .collect();
    let inner: Vec<_> = (0..steps)
        .map(|i| {
            let a = -2.0 * PI * i as f64 / steps as f64;
            (cx + r_in * a.cos(), cy + r_in * a.sin())
        })
        .collect();
    format!("{} {}", poly(&outer), poly(&inner))
}

/// Closed polygon outline of thickness t (outer polygon + inset polygon reversed).
fn outline(points: &[(f64, f64)], t: f64) -> String {
    let k = points.len();
    let cx = points.iter().map(|p| p.0).sum::<f64>() / k as f64;
    let cy = points.iter().map(|p| p.1).sum::<f64>() / k as f64;
    let mut inner = Vec::with_capacity(k);
    for i in 0..k {
        let (x, y) = points[i];
        let (px, py) = points[(i + k - 1) % k];
        let (nx, ny) = points[(i + 1) % k];
        let a = (py - y).atan2(px - x);
        let b = (ny - y).atan2(nx - x);
        let half = ((b - a + PI).rem_euclid(2.0 * PI) - PI).abs() / 2.0;
        let d = t / half.sin().max(0.2);
        let (vx, vy) = (cx - x, cy - y);
        let l = vx.hypot(vy);
        let l = if l == 0.0 { 1.0 } else { l };
        inner.push((x + vx / l * d, y + vy / l * d));
    }
    inner.reverse();
    format!("{} {}", poly(points), poly(&inner))
}

fn bar(x0: f64, y0: f64, x1: f64, y1: f64, t: f64) -> String {
    let (dx, dy) = (x1 - x0, y1 - y0);
    let l = dx.hypot(dy);
    let l = if l == 0.0 { 1.0 } else { l };
    let (ox, oy) = (-dy / l * t / 2.0, dx / l * t / 2.0);
    poly(&[(x0 + ox, y0 + oy), (x1 + ox, y1 + oy), (x1 - ox, y1 - oy), (x0 - ox, y0 - oy)])
}

// ----------------------------------------------------------------------------- canvas
pub struct Canvas {
    ev: Vec<String>,
    font: &'static str,
    pub theme: String, // ps | xbox | nintendo (anything else draws as xbox)
    pub swap: bool,    // Nintendo layout swap
}

impl Canvas {
    pub fn new(theme: &str, swap: bool) -> Canvas {
        Canvas { ev: Vec::new(), font: "Segoe UI", theme: theme.to_string(), swap }
    }

    pub fn shape(&mut self, path: &str, c: Rgb, op: f64) {
        self.shape_x(path, c, op, 0, "");
    }

    pub fn shape_x(&mut self, path: &str, c: Rgb, op: f64, blur: u32, extra: &str) {
        let b = if blur > 0 { format!("\\blur{blur}") } else { String::new() };
        self.ev.push(format!("{{\\an7\\pos(0,0)\\bord0\\shad0\\1c{}\\1a{}{}{}\\p1}}{}{{\\p0}}", col(c), alpha(op), b, extra, path));
    }

    /// Text; `an` is the ASS anchor (7 top-left, 5 centre, 4 left-middle ...).
    #[allow(clippy::too_many_arguments)]
    pub fn text(&mut self, x: f64, y: f64, size: i32, c: Rgb, content: &str, op: f64, an: u8, bold: bool) {
        self.text_x(x, y, size, c, content, op, an, bold, "");
    }

    #[allow(clippy::too_many_arguments)]
    pub fn text_x(&mut self, x: f64, y: f64, size: i32, c: Rgb, content: &str, op: f64, an: u8, bold: bool, extra: &str) {
        self.ev.push(format!(
            "{{\\an{an}\\pos({},{})\\fn{}\\fs{size}{}\\bord0\\shad0\\1c{}\\1a{}{extra}}}{content}",
            n(x),
            n(y),
            self.font,
            if bold { "\\b1" } else { "\\b0" },
            col(c),
            alpha(op)
        ));
    }

    pub fn ass(self) -> String {
        self.ev.join("\n")
    }

    // ------------------------------------------------------------------ controller glyphs
    fn draw_theme(&self) -> &str {
        match self.theme.as_str() {
            "ps" | "nintendo" => self.theme.as_str(),
            _ => "xbox",
        }
    }

    /// Width a glyph of radius r takes (faces are round, shoulders are pills).
    pub fn glyph_w(&self, role: &str, r: f64) -> f64 {
        let s = spec(role, self.draw_theme(), self.swap);
        match s.kind {
            Kind::Shoulder => r * 2.9,
            Kind::Start if s.symbol == "lines_pill" => r * 2.6,
            _ => r * 2.0,
        }
    }

    /// The connected controller's button for a role (confirm / back / options / square / lb / rb / lt / rt / start).
    pub fn glyph(&mut self, cx: f64, cy: f64, r: f64, role: &str) {
        let s = spec(role, self.draw_theme(), self.swap);
        let (ring_c, ring_op) = s.ring;
        match s.kind {
            Kind::Face => {
                self.shape(&ring(cx, cy, r, r - (r * 0.09).max(1.0)), ring_c, ring_op);
                self.shape(&rrect(cx - r * 0.92, cy - r * 0.92, r * 1.84, r * 1.84, r * 0.92), s.bg, 1.0);
                let t = r * 0.19;
                match s.symbol {
                    "cross" => {
                        let a = r * 0.40;
                        self.shape(&bar(cx - a, cy - a, cx + a, cy + a, t), s.fg, 1.0);
                        self.shape(&bar(cx + a, cy - a, cx - a, cy + a, t), s.fg, 1.0);
                    }
                    "circle" => self.shape(&ring(cx, cy, r * 0.47 + t / 2.0, r * 0.47 - t / 2.0), s.fg, 1.0),
                    "square" => {
                        let a = r * 0.40;
                        self.shape(&outline(&[(cx - a, cy - a), (cx + a, cy - a), (cx + a, cy + a), (cx - a, cy + a)], t), s.fg, 1.0);
                    }
                    "triangle" => {
                        let a = r * 0.50;
                        self.shape(
                            &outline(&[(cx, cy - a * 1.02), (cx + a * 0.98, cy + a * 0.70), (cx - a * 0.98, cy + a * 0.70)], t),
                            s.fg,
                            1.0,
                        );
                    }
                    _ => self.text(cx, cy, (r * 1.15) as i32, s.fg, s.text, 1.0, 5, true),
                }
            }
            Kind::Shoulder => {
                let (w, h) = (r * 2.9, r * 1.5);
                let (x, y) = (cx - w / 2.0, cy - h / 2.0);
                let rad = if s.symbol == "trigger" { h / 2.0 } else { h * 0.36 };
                self.shape(&rrect(x - 1.0, y - 1.0, w + 2.0, h + 2.0, rad + 1.0), ring_c, ring_op);
                self.shape(&rrect(x, y, w, h, rad), s.bg, 1.0);
                let size = (r * if s.text.chars().count() > 1 { 0.95 } else { 1.05 }) as i32;
                self.text(cx, cy, size, s.fg, s.text, 1.0, 5, true);
            }
            Kind::Start => {
                if s.symbol == "lines_pill" {
                    let (w, h) = (r * 2.6, r * 1.5);
                    self.shape(&rrect(cx - w / 2.0 - 1.0, cy - h / 2.0 - 1.0, w + 2.0, h + 2.0, h / 2.0 + 1.0), ring_c, ring_op);
                    self.shape(&rrect(cx - w / 2.0, cy - h / 2.0, w, h, h / 2.0), s.bg, 1.0);
                } else {
                    self.shape(&ring(cx, cy, r, r - (r * 0.09).max(1.0)), ring_c, ring_op);
                    self.shape(&rrect(cx - r * 0.92, cy - r * 0.92, r * 1.84, r * 1.84, r * 0.92), s.bg, 1.0);
                }
                let t = r * 0.15;
                if s.symbol == "plus" {
                    let a = r * 0.42;
                    self.shape(&bar(cx - a, cy, cx + a, cy, t * 1.2), s.fg, 1.0);
                    self.shape(&bar(cx, cy - a, cx, cy + a, t * 1.2), s.fg, 1.0);
                } else {
                    let a = r * 0.40;
                    for dy in [-r * 0.30, 0.0, r * 0.30] {
                        self.shape(&bar(cx - a, cy + dy, cx + a, cy + dy, t), s.fg, 1.0);
                    }
                }
            }
        }
    }
}

// ----------------------------------------------------------------------------- glyph tables (controller_glyphs.py)
#[derive(PartialEq)]
enum Kind {
    Face,
    Shoulder,
    Start,
}

struct Spec {
    kind: Kind,
    symbol: &'static str,
    text: &'static str,
    bg: Rgb,
    fg: Rgb,
    ring: (Rgb, f64),
}

/// A face button (confirm / back / options / square) for painters outside ASS (card.rs).
pub struct Face {
    pub symbol: &'static str, // letter | cross | circle | square | triangle
    pub text: &'static str,
    pub bg: Rgb,
    pub fg: Rgb,
    pub ring: (Rgb, f64),
}

pub fn face(role: &str, theme: &str, swap: bool) -> Face {
    let theme = match theme {
        "ps" | "nintendo" => theme,
        _ => "xbox",
    };
    let s = spec(role, theme, swap);
    Face { symbol: s.symbol, text: s.text, bg: s.bg, fg: s.fg, ring: s.ring }
}

const DARK_BG: Rgb = (36, 38, 46);
const NIN_BG: Rgb = (51, 52, 59);
const LIGHT_FG: Rgb = (242, 242, 245);

fn face_label(theme: &str, pos: &str) -> &'static str {
    match (theme, pos) {
        ("ps", "south") => "cross",
        ("ps", "east") => "circle",
        ("ps", "west") => "square",
        ("ps", "north") => "triangle",
        ("nintendo", "south") => "B",
        ("nintendo", "east") => "A",
        ("nintendo", "west") => "Y",
        ("nintendo", "north") => "X",
        (_, "south") => "A",
        (_, "east") => "B",
        (_, "west") => "X",
        _ => "Y",
    }
}

fn spec(role: &str, theme: &str, swap: bool) -> Spec {
    let swapped = swap && theme == "nintendo";
    let pos = match role {
        "confirm" => Some(if swapped { "east" } else { "south" }),
        "back" => Some(if swapped { "south" } else { "east" }),
        "options" => Some("north"),
        "square" => Some("west"),
        _ => None,
    };
    if let Some(pos) = pos {
        let label = face_label(theme, pos);
        return match theme {
            "ps" => {
                let fg = match label {
                    "cross" => (143, 182, 255),
                    "circle" => (255, 113, 120),
                    "square" => (243, 155, 217),
                    _ => (78, 216, 182),
                };
                Spec { kind: Kind::Face, symbol: label, text: "", bg: DARK_BG, fg, ring: (WHITE, 0.30) }
            }
            "nintendo" => Spec { kind: Kind::Face, symbol: "letter", text: label, bg: NIN_BG, fg: LIGHT_FG, ring: (WHITE, 0.35) },
            _ => {
                let bg = match label {
                    "A" => (47, 158, 68),
                    "B" => (217, 54, 62),
                    "X" => (31, 111, 214),
                    _ => (212, 162, 11),
                };
                Spec { kind: Kind::Face, symbol: "letter", text: label, bg, fg: WHITE, ring: (BLACK, 0.18) }
            }
        };
    }
    if matches!(role, "lb" | "rb" | "lt" | "rt") {
        let text = match (theme, role) {
            ("ps", "lb") => "L1",
            ("ps", "rb") => "R1",
            ("ps", "lt") => "L2",
            ("ps", "rt") => "R2",
            ("nintendo", "lb") => "L",
            ("nintendo", "rb") => "R",
            ("nintendo", "lt") => "ZL",
            ("nintendo", "rt") => "ZR",
            (_, "lb") => "LB",
            (_, "rb") => "RB",
            (_, "lt") => "LT",
            _ => "RT",
        };
        let symbol = if matches!(role, "lt" | "rt") { "trigger" } else { "bumper" };
        return Spec { kind: Kind::Shoulder, symbol, text, bg: DARK_BG, fg: LIGHT_FG, ring: (WHITE, 0.32) };
    }
    if role == "start" {
        let symbol = match theme {
            "ps" => "lines_pill",
            "nintendo" => "plus",
            _ => "lines",
        };
        return Spec { kind: Kind::Start, symbol, text: "", bg: DARK_BG, fg: LIGHT_FG, ring: (WHITE, 0.32) };
    }
    Spec { kind: Kind::Face, symbol: "letter", text: "?", bg: DARK_BG, fg: LIGHT_FG, ring: (WHITE, 0.3) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_and_paths_match_python() {
        assert_eq!(n(10.0), "10");
        assert_eq!(n(10.25), "10.2"); // "%.1f" % 10.25 == "10.2" (banker-ish float rounding)
        assert_eq!(n(-0.04), "0");
        assert_eq!(rrect(0.0, 0.0, 10.0, 10.0, 0.0), "m 0 0 l 10 0 b 10 0 10 0 10 0 l 10 10 b 10 10 10 10 10 10 l 0 10 b 0 10 0 10 0 10 l 0 0 b 0 0 0 0 0 0");
        assert_eq!(fmt_time(65.0), "01:05");
        assert_eq!(fmt_time(3725.0), "1:02:05");
        assert_eq!(esc("a{b}\\c", 0), "a(b)/c");
        assert_eq!(esc("abcdefgh", 5), "abcd\u{2026}");
        assert_eq!(alpha(1.0), "&H00&");
        assert_eq!(col((232, 48, 74)), "&H4A30E8&");
    }
}
