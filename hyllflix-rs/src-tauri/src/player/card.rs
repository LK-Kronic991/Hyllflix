//! The frosted "Up Next" and "Are you still watching?" cards (port of upnext_card.py, which painted them with Qt).
//!
//! MPV's ASS display cannot blur what is behind it or show a picture, so these are painted here (tiny-skia for shapes,
//! fontdue for text in Windows' Segoe UI) and given to MPV as a raw premultiplied BGRA file with `overlay-add`:
//!   Up Next          a blurred snapshot of the frame behind the card + tint, the next episode's 16:9 still,
//!                    UP NEXT · IN 8S / series / S2:E17 · Title, Play Now / Keep Watching pills with the controller's
//!                    own buttons, a red countdown bar
//!   Still watching   the paused frame frosted over the whole screen, a centred glass card, three pills, the legend
//! Everything is scaled from a 1080p design to MPV's real OSD size. No fonts (not Windows): `Painter::new` is None and
//! the player keeps the ASS cards.

use super::ass::{face, Rgb};
use fontdue::{Font, FontSettings};
use std::path::{Path, PathBuf};
use tiny_skia::{
    Color, FillRule, FilterQuality, GradientStop, LineCap, LineJoin, LinearGradient, Mask, Paint, PathBuilder, Pattern,
    Pixmap, Point, Rect, Shader, SpreadMode, Stroke, Transform,
};

pub const UPNEXT_ID: i64 = 3; // overlay-add slots (independent of osd-overlay ids)
pub const STILL_ID: i64 = 4;
const ACCENT: Rgb = (232, 48, 74);

pub struct Fonts {
    regular: Font,
    semibold: Font,
    bold: Font,
}

fn load_fonts() -> Option<Fonts> {
    let dir = std::env::var_os("WINDIR").map(PathBuf::from).unwrap_or_else(|| "C:\\Windows".into()).join("Fonts");
    let load = |name: &str| -> Option<Font> {
        let bytes = std::fs::read(dir.join(name)).ok()?;
        Font::from_bytes(bytes, FontSettings::default()).ok()
    };
    Some(Fonts { regular: load("segoeui.ttf")?, semibold: load("seguisb.ttf")?, bold: load("segoeuib.ttf")? })
}

impl Fonts {
    /// Qt-style weight -> the nearest static Segoe UI.
    fn pick(&self, weight: u32) -> &Font {
        match weight {
            0..=550 => &self.regular,
            551..=650 => &self.semibold,
            _ => &self.bold,
        }
    }
}

/// An image the painter can draw (premultiplied RGBA).
pub struct Image(Pixmap);

impl Image {
    pub fn decode(bytes: &[u8]) -> Option<Image> {
        let img = image::load_from_memory(bytes).ok()?.to_rgba8();
        from_rgba(img.width(), img.height(), img.into_raw()).map(Image)
    }
}

fn from_rgba(w: u32, h: u32, mut data: Vec<u8>) -> Option<Pixmap> {
    for px in data.chunks_exact_mut(4) {
        let a = px[3] as u32;
        if a < 255 {
            for c in &mut px[..3] {
                *c = ((*c as u32 * a + 127) / 255) as u8;
            }
        }
    }
    Pixmap::from_vec(data, tiny_skia::IntSize::from_wh(w, h)?)
}

/// A blurred snapshot: the screenshot box-averaged down 16x; drawn back up with bicubic filtering it is frosted glass.
pub struct Backdrop {
    small: Pixmap,
}

impl Backdrop {
    pub fn load(path: &Path) -> Option<Backdrop> {
        let img = image::open(path).ok()?.to_rgba8();
        let (w, h) = (img.width().max(1), img.height().max(1));
        let f = 16u32;
        let (sw, sh) = ((w / f).max(1), (h / f).max(1));
        let raw = img.as_raw();
        let mut out = vec![0u8; (sw * sh * 4) as usize];
        for y in 0..sh {
            for x in 0..sw {
                let mut acc = [0u32; 4];
                let mut n = 0u32;
                for yy in (y * h / sh)..((y + 1) * h / sh).max(y * h / sh + 1).min(h) {
                    for xx in (x * w / sw)..((x + 1) * w / sw).max(x * w / sw + 1).min(w) {
                        let i = ((yy * w + xx) * 4) as usize;
                        for c in 0..4 {
                            acc[c] += raw[i + c] as u32;
                        }
                        n += 1;
                    }
                }
                let o = ((y * sw + x) * 4) as usize;
                for c in 0..4 {
                    out[o + c] = (acc[c] / n.max(1)) as u8;
                }
            }
        }
        box_blur(&mut out, sw as usize, sh as usize); // one more soft pass: no blocks when scaled back up
        Some(Backdrop { small: from_rgba(sw, sh, out)? })
    }
}

fn box_blur(px: &mut [u8], w: usize, h: usize) {
    let src = px.to_vec();
    for y in 0..h {
        for x in 0..w {
            let mut acc = [0u32; 4];
            let mut n = 0;
            for yy in y.saturating_sub(1)..(y + 2).min(h) {
                for xx in x.saturating_sub(1)..(x + 2).min(w) {
                    let i = (yy * w + xx) * 4;
                    for c in 0..4 {
                        acc[c] += src[i + c] as u32;
                    }
                    n += 1;
                }
            }
            let o = (y * w + x) * 4;
            for c in 0..4 {
                px[o + c] = (acc[c] / n) as u8;
            }
        }
    }
}

// ----------------------------------------------------------------------------- drawing helpers
fn rgba(c: Rgb, a: f32) -> Color {
    Color::from_rgba8(c.0, c.1, c.2, (255.0 * a.clamp(0.0, 1.0)).round() as u8)
}

fn paint_of(c: Color) -> Paint<'static> {
    let mut p = Paint::default();
    p.set_color(c);
    p.anti_alias = true;
    p
}

fn rrect(x: f32, y: f32, w: f32, h: f32, r: f32) -> Option<tiny_skia::Path> {
    let r = r.min(w / 2.0).min(h / 2.0).max(0.0);
    let c = r * 0.5523;
    let mut pb = PathBuilder::new();
    pb.move_to(x + r, y);
    pb.line_to(x + w - r, y);
    pb.cubic_to(x + w - r + c, y, x + w, y + r - c, x + w, y + r);
    pb.line_to(x + w, y + h - r);
    pb.cubic_to(x + w, y + h - r + c, x + w - r + c, y + h, x + w - r, y + h);
    pb.line_to(x + r, y + h);
    pb.cubic_to(x + r - c, y + h, x, y + h - r + c, x, y + h - r);
    pb.line_to(x, y + r);
    pb.cubic_to(x, y + r - c, x + r - c, y, x + r, y);
    pb.close();
    pb.finish()
}

struct Canvas {
    pm: Pixmap,
    fonts: &'static Fonts,
}

impl Canvas {
    fn fill(&mut self, path: Option<tiny_skia::Path>, c: Color, mask: Option<&Mask>) {
        if let Some(p) = path {
            self.pm.fill_path(&p, &paint_of(c), FillRule::Winding, Transform::identity(), mask);
        }
    }

    fn fill_shader(&mut self, path: Option<tiny_skia::Path>, shader: Shader, mask: Option<&Mask>) {
        if let Some(p) = path {
            let paint = Paint { shader, anti_alias: true, ..Paint::default() };
            self.pm.fill_path(&p, &paint, FillRule::Winding, Transform::identity(), mask);
        }
    }

    fn stroke(&mut self, path: Option<tiny_skia::Path>, c: Color, width: f32) {
        if let Some(p) = path {
            let st = Stroke { width, line_cap: LineCap::Round, line_join: LineJoin::Round, ..Stroke::default() };
            self.pm.stroke_path(&p, &paint_of(c), &st, Transform::identity(), None);
        }
    }

    fn rect(&mut self, x: f32, y: f32, w: f32, h: f32, c: Color, mask: Option<&Mask>) {
        if let Some(r) = Rect::from_xywh(x, y, w, h) {
            self.pm.fill_rect(r, &paint_of(c), Transform::identity(), mask);
        }
    }

    fn mask(&self, path: &Option<tiny_skia::Path>) -> Option<Mask> {
        let mut m = Mask::new(self.pm.width(), self.pm.height())?;
        m.fill_path(path.as_ref()?, FillRule::Winding, true, Transform::identity());
        Some(m)
    }

    fn sheen(&mut self, x: f32, y: f32, w: f32, h: f32, top: f32, until: f32, mask: Option<&Mask>) {
        let stops = vec![
            GradientStop::new(0.0, Color::from_rgba8(255, 255, 255, (top * 255.0) as u8)),
            GradientStop::new(until, Color::from_rgba8(255, 255, 255, 0)),
        ];
        if let (Some(sh), Some(r)) = (LinearGradient::new(Point::from_xy(x, y), Point::from_xy(x, y + h), stops, SpreadMode::Pad, Transform::identity()), Rect::from_xywh(x, y, w, h)) {
            let paint = Paint { shader: sh, anti_alias: true, ..Paint::default() };
            self.pm.fill_rect(r, &paint, Transform::identity(), mask);
        }
    }

    // ---- text
    fn ascent(&self, weight: u32, px: f32) -> f32 {
        self.fonts.pick(weight).horizontal_line_metrics(px).map(|m| m.ascent).unwrap_or(px * 0.8)
    }

    fn descent(&self, weight: u32, px: f32) -> f32 {
        self.fonts.pick(weight).horizontal_line_metrics(px).map(|m| -m.descent).unwrap_or(px * 0.2)
    }

    fn line_h(&self, weight: u32, px: f32) -> f32 {
        self.ascent(weight, px) + self.descent(weight, px)
    }

    fn measure(&self, weight: u32, px: f32, text: &str, spacing: f32) -> f32 {
        let f = self.fonts.pick(weight);
        let mut w = 0.0;
        let mut prev: Option<char> = None;
        for ch in text.chars() {
            if let Some(p) = prev {
                w += f.horizontal_kern(p, ch, px).unwrap_or(0.0);
            }
            w += f.metrics(ch, px).advance_width + spacing;
            prev = Some(ch);
        }
        w
    }

    fn elide(&self, weight: u32, px: f32, text: &str, max_w: f32) -> String {
        if self.measure(weight, px, text, 0.0) <= max_w {
            return text.to_string();
        }
        let chars: Vec<char> = text.chars().collect();
        let mut n = chars.len();
        while n > 0 {
            n -= 1;
            let cand: String = chars[..n].iter().collect::<String>().trim_end().to_string() + "\u{2026}";
            if self.measure(weight, px, &cand, 0.0) <= max_w {
                return cand;
            }
        }
        "\u{2026}".into()
    }

    /// Text with its baseline at y.
    #[allow(clippy::too_many_arguments)]
    fn text(&mut self, weight: u32, px: f32, x: f32, y: f32, c: Color, text: &str, spacing: f32) -> f32 {
        let f = self.fonts.pick(weight);
        let (w, h) = (self.pm.width() as i32, self.pm.height() as i32);
        let cr = c.red() * c.alpha();
        let cg = c.green() * c.alpha();
        let cb = c.blue() * c.alpha();
        let ca = c.alpha();
        let data = self.pm.data_mut();
        let mut pen = x;
        let mut prev: Option<char> = None;
        for ch in text.chars() {
            if let Some(p) = prev {
                pen += f.horizontal_kern(p, ch, px).unwrap_or(0.0);
            }
            let (m, cov) = f.rasterize(ch, px);
            let gx = (pen + m.xmin as f32).round() as i32;
            let gy = (y - m.height as f32 - m.ymin as f32).round() as i32;
            for row in 0..m.height as i32 {
                let py = gy + row;
                if py < 0 || py >= h {
                    continue;
                }
                for col in 0..m.width as i32 {
                    let px_ = gx + col;
                    if px_ < 0 || px_ >= w {
                        continue;
                    }
                    let a = cov[(row * m.width as i32 + col) as usize] as f32 / 255.0;
                    if a <= 0.0 {
                        continue;
                    }
                    let i = ((py * w + px_) * 4) as usize;
                    let inv = 1.0 - a * ca;
                    data[i] = (cr * a * 255.0 + data[i] as f32 * inv).round().min(255.0) as u8;
                    data[i + 1] = (cg * a * 255.0 + data[i + 1] as f32 * inv).round().min(255.0) as u8;
                    data[i + 2] = (cb * a * 255.0 + data[i + 2] as f32 * inv).round().min(255.0) as u8;
                    data[i + 3] = (ca * a * 255.0 + data[i + 3] as f32 * inv).round().min(255.0) as u8;
                }
            }
            pen += m.advance_width + spacing;
            prev = Some(ch);
        }
        pen
    }

    /// The controller's face button for a role inside a circle of diameter d centred on (cx, cy).
    fn glyph(&mut self, cx: f32, cy: f32, d: f32, role: &str, theme: &str, swap: bool) {
        let s = face(role, theme, swap);
        let r = d / 2.0;
        self.fill(PathBuilder::from_circle(cx, cy, r * 0.955), rgba(s.bg, 1.0), None);
        let (ring, op) = s.ring;
        if op > 0.0 {
            self.stroke(PathBuilder::from_circle(cx, cy, r * 0.955), rgba(ring, op as f32), (r * 0.09).max(1.0));
        }
        let fg = rgba(s.fg, 1.0);
        let a = r * 0.40;
        let t = r * 0.19;
        match s.symbol {
            "cross" => {
                let mut pb = PathBuilder::new();
                pb.move_to(cx - a, cy - a);
                pb.line_to(cx + a, cy + a);
                pb.move_to(cx + a, cy - a);
                pb.line_to(cx - a, cy + a);
                self.stroke(pb.finish(), fg, t);
            }
            "circle" => self.stroke(PathBuilder::from_circle(cx, cy, r * 0.47), fg, t),
            "square" => self.stroke(Rect::from_xywh(cx - a, cy - a, 2.0 * a, 2.0 * a).map(PathBuilder::from_rect), fg, t),
            "triangle" => {
                let k = r * 0.50;
                let mut pb = PathBuilder::new();
                pb.move_to(cx, cy - k * 1.02);
                pb.line_to(cx + k * 0.98, cy + k * 0.70);
                pb.line_to(cx - k * 0.98, cy + k * 0.70);
                pb.close();
                self.stroke(pb.finish(), fg, t);
            }
            _ => {
                let px = r * 1.1;
                let tw = self.measure(800, px, s.text, 0.0);
                let base = cy + (self.ascent(800, px) - self.descent(800, px)) / 2.0;
                self.text(800, px, cx - tw / 2.0, base, fg, s.text, 0.0);
            }
        }
    }

    fn shadow(&mut self, x: f32, y: f32, w: f32, h: f32, radius: f32, u: f32, steps: u32, spread: f32, base: f32, step_a: f32, sx: f32, sy0: f32, sy1: f32) {
        for i in (1..=steps).rev() {
            let g = i as f32 * spread * u;
            let a = (base + (steps - i) as f32 * step_a) / 255.0;
            self.fill(rrect(x - g * sx, y - g * sy0, w + 2.0 * g * sx, h + g * sy0 + g * sy1, radius + g * 0.6), Color::from_rgba(0.0, 0.0, 0.0, a).unwrap_or(Color::BLACK), None);
        }
    }

    /// Raw premultiplied BGRA for overlay-add.
    fn bgra(&self) -> Vec<u8> {
        let mut out = self.pm.data().to_vec();
        for px in out.chunks_exact_mut(4) {
            px.swap(0, 2);
        }
        out
    }
}

// ----------------------------------------------------------------------------- the painter
pub struct Painter {
    fonts: &'static Fonts,
    files: [PathBuf; 2],
    flip: usize,
    pub shot_path: PathBuf,
    pub backdrop: Option<Backdrop>,
}

/// What overlay-add needs.
pub struct Frame {
    pub path: PathBuf,
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
}

static FONTS: std::sync::OnceLock<Option<Fonts>> = std::sync::OnceLock::new();

impl Painter {
    /// `tag`: "upnext" | "still" (file names). None without Segoe UI.
    pub fn new(dir: &Path, tag: &str) -> Option<Painter> {
        let fonts = FONTS.get_or_init(load_fonts).as_ref()?;
        let pid = std::process::id();
        Some(Painter {
            fonts,
            files: [dir.join(format!("hyllflix-{tag}-{pid}-0.bgra")), dir.join(format!("hyllflix-{tag}-{pid}-1.bgra"))],
            flip: 0,
            shot_path: dir.join(format!("hyllflix-{tag}-shot-{pid}.jpg")),
            backdrop: None,
        })
    }

    pub fn load_backdrop(&mut self) -> bool {
        self.backdrop = Backdrop::load(&self.shot_path);
        self.backdrop.is_some()
    }

    fn write(&mut self, cv: &Canvas, x: i64, y: i64) -> Option<Frame> {
        self.flip ^= 1; // MPV may re-read the file: never rewrite the one on screen
        let path = self.files[self.flip].clone();
        std::fs::write(&path, cv.bgra()).ok()?;
        Some(Frame { path, x, y, w: cv.pm.width() as i64, h: cv.pm.height() as i64 })
    }

    pub fn cleanup(&self) {
        for p in self.files.iter().chain(std::iter::once(&self.shot_path)) {
            let _ = std::fs::remove_file(p);
        }
    }

    /// The Up Next card, bottom-right.
    #[allow(clippy::too_many_arguments)]
    pub fn up_next(&mut self, osd_w: f32, osd_h: f32, series: &str, episode: &str, left: i64, frac: f32, thumb: Option<&Image>, theme: &str, swap: bool) -> Option<Frame> {
        let u = osd_h / 1080.0;
        let w = (780.0 * u).min(osd_w * 0.9).floor();
        let h = (212.0 * u).floor();
        let sp = (30.0 * u).floor();
        let x = (osd_w - 64.0 * u - w - sp).max(0.0).floor();
        let y = (osd_h - 70.0 * u - h - sp).max(0.0).floor();
        let (iw, ih) = (w + 2.0 * sp, h + 2.0 * sp);
        let mut cv = Canvas { pm: Pixmap::new(iw as u32, ih as u32)?, fonts: self.fonts };
        let radius = 14.0 * u;
        let (cx, cy) = (sp, sp);
        cv.shadow(cx, cy, w, h, radius, u, 10, 2.6, 9.0, 2.2, 0.55, 0.35, 0.9);

        // frosted glass: the blurred frame behind the card + tint, clipped to the card
        let card = rrect(cx, cy, w, h, radius);
        let clip = cv.mask(&card);
        match &self.backdrop {
            Some(b) => {
                let (bw, bh) = (b.small.width() as f32, b.small.height() as f32);
                let t = Transform::from_row(osd_w / bw, 0.0, 0.0, osd_h / bh, -x, -y);
                cv.fill_shader(card.clone(), Pattern::new(b.small.as_ref(), SpreadMode::Pad, FilterQuality::Bicubic, 1.0, t), None);
                cv.fill(card.clone(), Color::from_rgba8(18, 18, 24, 150), None);
            }
            None => cv.fill(card.clone(), Color::from_rgba8(18, 18, 24, 222), None),
        }
        cv.sheen(cx, cy, w, h, 22.0 / 255.0, 0.45, clip.as_ref());

        // the episode's 16:9 still
        let pad = 18.0 * u;
        let th = h - 2.0 * pad;
        let tw = th * 16.0 / 9.0;
        let (tx0, ty0) = (cx + pad, cy + pad);
        let tpath = rrect(tx0, ty0, tw, th, 10.0 * u);
        match thumb {
            Some(Image(img)) => {
                let (iw2, ih2) = (img.width() as f32, img.height() as f32);
                let scale = (tw / iw2).max(th / ih2); // object-fit: cover
                let ox = tx0 + (tw - iw2 * scale) / 2.0;
                let oy = ty0 + (th - ih2 * scale) / 2.0;
                let t = Transform::from_row(scale, 0.0, 0.0, scale, ox, oy);
                cv.fill_shader(tpath, Pattern::new(img.as_ref(), SpreadMode::Pad, FilterQuality::Bicubic, 1.0, t), None);
            }
            None => {
                let stops = vec![GradientStop::new(0.0, Color::from_rgba8(46, 46, 56, 255)), GradientStop::new(1.0, Color::from_rgba8(22, 22, 28, 255))];
                if let Some(g) = LinearGradient::new(Point::from_xy(tx0, ty0), Point::from_xy(tx0 + tw, ty0 + th), stops, SpreadMode::Pad, Transform::identity()) {
                    cv.fill_shader(tpath, g, None);
                }
                let (mx, my, s) = (tx0 + tw / 2.0, ty0 + th / 2.0, th * 0.16);
                let mut pb = PathBuilder::new();
                pb.move_to(mx - s * 0.7, my - s);
                pb.line_to(mx + s, my);
                pb.line_to(mx - s * 0.7, my + s);
                pb.close();
                cv.fill(pb.finish(), Color::from_rgba8(255, 255, 255, 140), None);
            }
        }

        // text column
        let tx = tx0 + tw + 22.0 * u;
        let avail = cx + w - pad - tx;
        let (kpx, spx, epx) = (15.0 * u, 31.0 * u, 19.0 * u);
        let kspace = kpx * 0.14;
        let yk = cy + pad + 2.0 * u;
        let kb = yk + cv.ascent(800, kpx);
        let after = cv.text(800, kpx, tx, kb, rgba(ACCENT, 1.0), "UP NEXT", kspace);
        cv.text(800, kpx, after, kb, Color::from_rgba8(244, 244, 246, 170), &format!("  \u{b7}  IN {left}S"), kspace);
        let ys = yk + cv.line_h(800, kpx) + 6.0 * u;
        let s_text = cv.elide(800, spx, series, avail);
        cv.text(800, spx, tx, ys + cv.ascent(800, spx), Color::WHITE, &s_text, 0.0);
        let ye = ys + cv.line_h(800, spx) + 1.0 * u;
        let e_text = cv.elide(500, epx, episode, avail);
        cv.text(500, epx, tx, ye + cv.ascent(500, epx), Color::from_rgba8(244, 244, 246, 185), &e_text, 0.0);

        // pills
        let ph = 40.0 * u;
        let py = cy + h - pad - ph;
        let nx = pill(&mut cv, tx, py, ph, u, "Play Now", true, None, "confirm", theme, swap);
        pill(&mut cv, nx + 12.0 * u, py, ph, u, "Keep Watching", false, Some(cx + w - pad), "back", theme, swap);

        // countdown bar along the bottom edge
        let bar_h = 4.0 * u;
        cv.rect(cx, cy + h - bar_h, w, bar_h, Color::from_rgba8(255, 255, 255, 26), clip.as_ref());
        let bw = frac.clamp(0.0, 1.0) * w;
        if bw > 0.5 {
            let stops = vec![GradientStop::new(0.0, Color::from_rgba8(255, 74, 98, 255)), GradientStop::new(1.0, rgba(ACCENT, 1.0))];
            if let (Some(g), Some(r)) = (
                LinearGradient::new(Point::from_xy(cx, 0.0), Point::from_xy(cx + bw.max(1.0), 0.0), stops, SpreadMode::Pad, Transform::identity()),
                Rect::from_xywh(cx, cy + h - bar_h, bw, bar_h),
            ) {
                let paint = Paint { shader: g, anti_alias: true, ..Paint::default() };
                cv.pm.fill_rect(r, &paint, Transform::identity(), clip.as_ref());
            }
        }
        // hairline border
        cv.stroke(rrect(cx + 0.5, cy + 0.5, w - 1.0, h - 1.0, radius), Color::from_rgba8(255, 255, 255, 38), u.max(1.0));
        self.write(&cv, x as i64, y as i64)
    }

    /// "Are you still watching?" over the whole screen.
    #[allow(clippy::too_many_arguments)]
    pub fn still(&mut self, osd_w: f32, osd_h: f32, title: &str, reason: &str, choices: &[&str], focus: usize, stop_line: &str, theme: &str, swap: bool) -> Option<Frame> {
        let (ww, hh) = (osd_w.max(16.0), osd_h.max(16.0));
        let u = hh / 1080.0;
        let mut cv = Canvas { pm: Pixmap::new(ww as u32, hh as u32)?, fonts: self.fonts };
        cv.pm.fill(Color::from_rgba8(5, 5, 8, 255));
        if let Some(b) = &self.backdrop {
            let (bw, bh) = (b.small.width() as f32, b.small.height() as f32);
            let t = Transform::from_row(ww / bw, 0.0, 0.0, hh / bh, 0.0, 0.0);
            if let Some(r) = Rect::from_xywh(0.0, 0.0, ww, hh) {
                let paint = Paint { shader: Pattern::new(b.small.as_ref(), SpreadMode::Pad, FilterQuality::Bicubic, 1.0, t), ..Paint::default() };
                cv.pm.fill_rect(r, &paint, Transform::identity(), None);
            }
        }
        cv.rect(0.0, 0.0, ww, hh, Color::from_rgba8(5, 5, 8, 150), None);

        let (cw, ch) = ((ww * 0.92).min(980.0 * u), 380.0 * u);
        let (cx, cy) = ((ww - cw) / 2.0, (hh - ch) / 2.0 - 20.0 * u);
        let radius = 24.0 * u;
        cv.shadow(cx, cy, cw, ch, radius, u, 12, 3.0, 8.0, 2.0, 0.5, 0.3, 0.9);
        let card = rrect(cx, cy, cw, ch, radius);
        let clip = cv.mask(&card);
        cv.fill(card, Color::from_rgba8(30, 30, 38, 170), None);
        cv.sheen(cx, cy, cw, ch, 26.0 / 255.0, 0.5, clip.as_ref());
        cv.rect(cx, cy, cw, 3.0 * u, rgba(ACCENT, 1.0), clip.as_ref());
        cv.stroke(rrect(cx + 0.5, cy + 0.5, cw - 1.0, ch - 1.0, radius), Color::from_rgba8(255, 255, 255, 40), u.max(1.0));

        let centred = |cv: &mut Canvas, y: f32, weight: u32, px: f32, c: Color, text: &str, spacing: f32, max_w: Option<f32>| {
            let t = match max_w {
                Some(m) => cv.elide(weight, px, text, m),
                None => text.to_string(),
            };
            let tw = cv.measure(weight, px, &t, spacing);
            let base = y + cv.ascent(weight, px) / 2.0 - cv.descent(weight, px) / 2.0;
            cv.text(weight, px, ww / 2.0 - tw / 2.0, base, c, &t, spacing);
        };
        centred(&mut cv, cy + 62.0 * u, 800, 21.0 * u, rgba(ACCENT, 1.0), "STILL THERE?", 21.0 * u * 0.25, None);
        let q = if title.is_empty() { "Are you still watching?".to_string() } else { format!("Are you still watching {title}?") };
        centred(&mut cv, cy + 124.0 * u, 800, 42.0 * u, Color::WHITE, &q, 0.0, Some(cw - 80.0 * u));
        centred(&mut cv, cy + 178.0 * u, 500, 22.0 * u, Color::from_rgba8(244, 244, 246, 160), reason, 0.0, None);

        let fpx = 23.0 * u;
        let (ph, gap) = (64.0 * u, 22.0 * u);
        let widths: Vec<f32> = choices.iter().map(|l| cv.measure(700, fpx, l, 0.0) + 64.0 * u).collect();
        let mut x = ww / 2.0 - (widths.iter().sum::<f32>() + gap * (widths.len() as f32 - 1.0)) / 2.0;
        let py = cy + 228.0 * u;
        for (i, (label, bw)) in choices.iter().zip(widths.iter()).enumerate() {
            let color = if i == focus {
                cv.fill(rrect(x - 6.0 * u, py - 6.0 * u, bw + 12.0 * u, ph + 12.0 * u, ph / 2.0 + 6.0 * u), Color::from_rgba8(255, 255, 255, 60), None);
                cv.fill(rrect(x, py, *bw, ph, ph / 2.0), Color::WHITE, None);
                Color::from_rgba8(11, 11, 15, 255)
            } else {
                cv.fill(rrect(x, py, *bw, ph, ph / 2.0), Color::from_rgba8(255, 255, 255, 34), None);
                cv.stroke(rrect(x, py, *bw, ph, ph / 2.0), Color::from_rgba8(255, 255, 255, 52), u.max(1.0));
                Color::WHITE
            };
            let tw = cv.measure(700, fpx, label, 0.0);
            let base = py + ph / 2.0 + (cv.ascent(700, fpx) - cv.descent(700, fpx)) / 2.0;
            cv.text(700, fpx, x + bw / 2.0 - tw / 2.0, base, color, label, 0.0);
            x += bw + gap;
        }
        centred(&mut cv, cy + ch - 38.0 * u, 500, 19.0 * u, Color::from_rgba8(244, 244, 246, 128), stop_line, 0.0, None);

        // legend: the controller's own buttons
        let gy = cy + ch + 44.0 * u;
        let lpx = 20.0 * u;
        let lb = gy + cv.ascent(600, lpx) / 2.0 - cv.descent(600, lpx) / 2.0;
        let mut gx = ww / 2.0 - 170.0 * u;
        for (role, label) in [("confirm", "Select"), ("back", "Continue")] {
            cv.glyph(gx, gy, 30.0 * u, role, theme, swap);
            cv.text(600, lpx, gx + 24.0 * u, lb, Color::from_rgba8(255, 255, 255, 205), label, 0.0);
            gx += 150.0 * u;
        }
        cv.text(600, lpx, gx + 4.0 * u, lb, Color::from_rgba8(255, 255, 255, 150), "\u{2190} \u{2192} Move", 0.0);
        self.write(&cv, 0, 0)
    }
}

/// A pill button with the controller's glyph; returns its right edge (x unchanged when there is no room).
#[allow(clippy::too_many_arguments)]
fn pill(cv: &mut Canvas, x: f32, y: f32, h: f32, u: f32, label: &str, primary: bool, limit: Option<f32>, role: &str, theme: &str, swap: bool) -> f32 {
    let px = 17.0 * u;
    let bd = h - 12.0 * u;
    let w = 6.0 * u + bd + 9.0 * u + cv.measure(700, px, label, 0.0) + 16.0 * u;
    if limit.is_some_and(|l| x + w > l) {
        return x; // no room: leave it out rather than clip it
    }
    let text_color = if primary {
        cv.fill(rrect(x - 4.0 * u, y - 4.0 * u, w + 8.0 * u, h + 8.0 * u, h / 2.0 + 4.0 * u), Color::from_rgba8(255, 255, 255, 60), None);
        cv.fill(rrect(x, y, w, h, h / 2.0), Color::WHITE, None);
        Color::from_rgba8(11, 11, 15, 255)
    } else {
        cv.fill(rrect(x, y, w, h, h / 2.0), Color::from_rgba8(255, 255, 255, 34), None);
        cv.stroke(rrect(x, y, w, h, h / 2.0), Color::from_rgba8(255, 255, 255, 52), u.max(1.0));
        Color::WHITE
    };
    cv.glyph(x + 6.0 * u + bd / 2.0, y + h / 2.0, bd, role, theme, swap);
    let base = y + h / 2.0 + (cv.ascent(700, px) - cv.descent(700, px)) / 2.0;
    cv.text(700, px, x + 6.0 * u + bd + 9.0 * u, base, text_color, label, 0.0);
    x + w
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Paints both cards to PNG files in the temp folder (look at them by eye) and checks the raw sizes.
    #[test]
    fn paints_both_cards() {
        let dir = std::env::temp_dir();
        let Some(mut p) = Painter::new(&dir, "test") else { return }; // no Segoe UI: nothing to test
        let f = p.up_next(1920.0, 1080.0, "The Paper Lantern", "S1:E2 \u{b7} Echo Horizon", 7, 0.35, None, "ps", false).unwrap();
        assert_eq!(std::fs::metadata(&f.path).unwrap().len() as i64, f.w * f.h * 4);
        assert!(f.x > 1000 && f.y > 700);
        let g = p.still(1920.0, 1080.0, "The Paper Lantern", "3 episodes have played in a row.", &["Continue Watching", "Ask Me Later", "Don't Ask Again"], 0, "Playback stops in 5 minutes if nobody answers", "xbox", false).unwrap();
        assert_eq!((g.w, g.h), (1920, 1080));
        if let Some(out) = std::env::var_os("HYLLFLIX_CARD_PNG") {
            for (fr, name) in [(&f, "upnext.png"), (&g, "still.png")] {
                let mut raw = std::fs::read(&fr.path).unwrap();
                for px in raw.chunks_exact_mut(4) {
                    px.swap(0, 2);
                }
                image::save_buffer(Path::new(&out).join(name), &raw, fr.w as u32, fr.h as u32, image::ColorType::Rgba8).unwrap();
            }
        }
        p.cleanup();
    }
}
