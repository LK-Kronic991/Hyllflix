//! Controller input - the Rust twin of main.py's PadTranslator + GamepadManager, and of controller_glyphs.py's
//! brand detection.
//!
//! Two readers, merged into one pad state:
//!   * XInput - Xbox-style pads (Xbox One / Series, and anything Steam Input / DS4Windows presents as one). Works whatever
//!     window has the focus. This is the one that matters: Windows.Gaming.Input only reports input to the process that
//!     owns the focused window, and inside a Tauri window that is WebView2's browser process, not HyllFlix - so through
//!     WGI alone an Xbox pad was seen plugged in but no button ever arrived.
//!   * `gilrs` (Windows.Gaming.Input) - connect / disconnect events and USB vendor ids (button icons) for every pad, and
//!     input from pads XInput cannot see (PlayStation, Switch Pro) where Windows does deliver it.
//! Both use the position-based layout (South = the bottom face button: A / Cross). A thread polls ~60 times a second and turns the
//! state into actions with the Python version's rules: stick deadzone with hysteresis, hold-to-repeat on the D-pad and
//! L1/R1, one shot for everything else, and a button already held when HyllFlix gets the focus back does nothing until
//! released. Actions go to the page as `__hyllPad(action)` (bridge.js), which sends the same key events as Python.
//!
//! Button icons: the vendor id of the pad connected last picks them (054c PlayStation, 057e Nintendo, else Xbox; "kbd"
//! with no pad). `hyllflix_settings.json` in the data folder can pin them: {"controller_glyphs": "auto|ps|xbox|nintendo",
//! "nintendo_swap": false} - the swap makes the right face button confirm on a Nintendo pad.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gilrs::{Axis, Button, EventType, GamepadId, Gilrs};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

const STICK_DEADZONE: f32 = 0.20;
const STICK_ON: f32 = 0.55;
const STICK_OFF: f32 = 0.35;
const TRIGGER_ON: f32 = 0.5;
const REPEAT_DELAY: f32 = 0.40;
const REPEAT_RATE: f32 = 0.13;
const REPEAT_FAST: f32 = 0.085;
const FAST_AFTER: f32 = 1.6;
const POLL: Duration = Duration::from_millis(16);
const ACTIONS: [&str; 14] = ["up", "down", "left", "right", "l1", "r1", "confirm", "back", "options", "square", "start",
                             "clear", "l2", "r2"];
const REPEATING: [&str; 6] = ["up", "down", "left", "right", "l1", "r1"];
const THEMES: [&str; 3] = ["ps", "xbox", "nintendo"];

// ----------------------------------------------------------------------------- shared with main.rs
pub struct PadShared {
    pub focused: AtomicBool,
    /// HyllFlix's top-level window handle (set by main.rs), for the "is HyllFlix in front?" check
    pub hwnd: AtomicIsize,
    glyphs: Mutex<Glyphs>,
}

#[derive(Clone, PartialEq)]
struct Glyphs {
    pref: String,
    swap: bool,
    detected: String,
    connected: bool,
}

impl Glyphs {
    fn theme(&self) -> &str {
        if THEMES.contains(&self.pref.as_str()) {
            &self.pref
        } else if THEMES.contains(&self.detected.as_str()) {
            &self.detected
        } else if self.connected {
            "xbox"
        } else {
            "kbd"
        }
    }
    fn swap_active(&self) -> bool {
        self.swap && self.theme() == "nintendo"
    }
    fn json(&self) -> Value {
        json!({"theme": self.theme(), "swap": self.swap_active(), "pref": self.pref, "detected": self.detected,
               "connected": self.connected})
    }
}

impl PadShared {
    pub fn new(data_dir: &Path) -> Arc<PadShared> {
        let (pref, swap) = load_prefs(data_dir);
        Arc::new(PadShared {
            focused: AtomicBool::new(true),
            hwnd: AtomicIsize::new(0),
            glyphs: Mutex::new(Glyphs { pref, swap, detected: String::new(), connected: false }),
        })
    }
    /// {theme, swap, pref, detected, connected} - for device_info (the page sets its icons from it at start-up).
    /// (theme, Nintendo swap) for drawing button glyphs over MPV: no pad / keyboard draws Xbox-style.
    pub fn draw_theme(&self) -> (String, bool) {
        let g = self.glyphs.lock().unwrap();
        (g.theme().to_string(), g.swap_active())
    }

    pub fn glyph_state(&self) -> Value {
        self.glyphs.lock().unwrap().json()
    }
}

fn load_prefs(dir: &Path) -> (String, bool) {
    let data: Value = std::fs::read_to_string(dir.join("hyllflix_settings.json")).ok()
        .and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    let pref = data.get("controller_glyphs").and_then(Value::as_str).unwrap_or("auto").to_lowercase();
    let pref = if THEMES.contains(&pref.as_str()) { pref } else { "auto".into() };
    (pref, data.get("nintendo_swap").and_then(Value::as_bool).unwrap_or(false))
}

fn brand(vendor: Option<u16>) -> &'static str {
    match vendor {
        Some(0x054c) => "ps",
        Some(0x057e) => "nintendo",
        _ => "xbox",
    }
}

// ----------------------------------------------------------------------------- pad state + translator
#[derive(Default, Clone, Copy)]
struct State {
    lx: f32, ly: f32, rx: f32, ry: f32, lt: f32, rt: f32,
    up: bool, down: bool, left: bool, right: bool,
    a: bool, b: bool, x: bool, y: bool, l1: bool, r1: bool, start: bool, select: bool, l3: bool, r3: bool,
}

impl State {
    /// Several pads act as one: buttons OR-ed, the larger stick / trigger deflection wins.
    fn merge(&mut self, o: &State) {
        macro_rules! or { ($($f:ident),*) => { $( self.$f |= o.$f; )* } }
        macro_rules! big { ($($f:ident),*) => { $( if o.$f.abs() > self.$f.abs() { self.$f = o.$f; } )* } }
        or!(up, down, left, right, a, b, x, y, l1, r1, start, select, l3, r3);
        big!(lx, ly, rx, ry, lt, rt);
    }
    /// Anything that counts as "someone is using the controller" (wakes the screensaver).
    fn active(&self) -> bool {
        self.up || self.down || self.left || self.right || self.a || self.b || self.x || self.y || self.l1 || self.r1
            || self.start || self.select || self.l3 || self.r3 || self.lt >= TRIGGER_ON || self.rt >= TRIGGER_ON
            || [self.lx, self.ly, self.rx, self.ry].iter().any(|v| v.abs() >= STICK_DEADZONE)
    }
}

#[derive(Default, Clone, Copy)]
struct Ctl {
    down: bool,
    armed: bool,
    t0: f32,
    last: f32,
}

struct Translator {
    ctl: [Ctl; ACTIONS.len()],
    stick_dir: Option<&'static str>,
    swap_ab: bool,
}

impl Translator {
    fn new() -> Translator {
        Translator { ctl: [Ctl { armed: true, ..Default::default() }; ACTIONS.len()], stick_dir: None, swap_ab: false }
    }

    fn stick(&mut self, lx: f32, ly: f32) -> Option<&'static str> {
        if (lx * lx + ly * ly).sqrt() < STICK_DEADZONE {
            self.stick_dir = None;
            return None;
        }
        if let Some(dir) = self.stick_dir {
            let v = match dir { "up" => -ly, "down" => ly, "left" => -lx, _ => lx };
            if v >= STICK_OFF {
                return Some(dir);
            }
            self.stick_dir = None;
        }
        let (ax, ay) = (lx.abs(), ly.abs());
        if ax.max(ay) < STICK_ON {
            return None;
        }
        self.stick_dir = Some(if ay >= ax { if ly > 0.0 { "down" } else { "up" } } else if lx > 0.0 { "right" } else { "left" });
        self.stick_dir
    }

    /// The actions that fire on this tick (new presses, and repeats of held D-pad / L1 / R1).
    fn update(&mut self, s: &State, now: f32) -> Vec<&'static str> {
        let sd = self.stick(s.lx, s.ly);
        let (confirm, back) = if self.swap_ab { (s.b, s.a) } else { (s.a, s.b) };
        let pressed = [
            s.up || sd == Some("up"), s.down || sd == Some("down"), s.left || sd == Some("left"),
            s.right || sd == Some("right"), s.l1, s.r1, confirm, back, s.y, s.x, s.start, s.l3 && s.r3,
            s.lt >= TRIGGER_ON, s.rt >= TRIGGER_ON,
        ];
        let mut fired = Vec::new();
        for (i, is_down) in pressed.iter().enumerate() {
            let c = &mut self.ctl[i];
            let name = ACTIONS[i];
            if *is_down {
                if !c.down {
                    c.down = true;
                    c.t0 = now;
                    c.last = now;
                    if c.armed {
                        fired.push(name);
                    }
                } else if c.armed && REPEATING.contains(&name) {
                    let held = now - c.t0;
                    let interval = if held >= FAST_AFTER { REPEAT_FAST } else { REPEAT_RATE };
                    if held >= REPEAT_DELAY && now - c.last >= interval {
                        c.last = now;
                        fired.push(name);
                    }
                }
            } else {
                c.down = false;
                c.armed = true;
            }
        }
        fired
    }

    /// Whatever is held right now does nothing until it has been released.
    fn suppress(&mut self) {
        for c in self.ctl.iter_mut() {
            if c.down {
                c.armed = false;
            }
        }
    }
}

fn read_pad(g: &gilrs::Gamepad) -> State {
    let trig = |b: Button| g.button_data(b).map(|d| d.value()).unwrap_or(if g.is_pressed(b) { 1.0 } else { 0.0 });
    State {
        lx: g.value(Axis::LeftStickX), ly: -g.value(Axis::LeftStickY),          // screen coordinates: down is +
        rx: g.value(Axis::RightStickX), ry: -g.value(Axis::RightStickY),
        lt: trig(Button::LeftTrigger2), rt: trig(Button::RightTrigger2),
        up: g.is_pressed(Button::DPadUp), down: g.is_pressed(Button::DPadDown),
        left: g.is_pressed(Button::DPadLeft), right: g.is_pressed(Button::DPadRight),
        a: g.is_pressed(Button::South), b: g.is_pressed(Button::East),
        x: g.is_pressed(Button::West), y: g.is_pressed(Button::North),
        l1: g.is_pressed(Button::LeftTrigger), r1: g.is_pressed(Button::RightTrigger),
        start: g.is_pressed(Button::Start), select: g.is_pressed(Button::Select),
        l3: g.is_pressed(Button::LeftThumb), r3: g.is_pressed(Button::RightThumb),
    }
}

// ----------------------------------------------------------------------------- XInput (Xbox-style pads, any focus)
#[cfg(windows)]
mod xinput {
    use super::State;
    use windows_sys::Win32::UI::Input::XboxController::*;

    pub struct XInput {
        connected: [bool; 4],
        next_scan: f32,
    }

    impl XInput {
        pub fn new() -> XInput {
            XInput { connected: [false; 4], next_scan: 0.0 }
        }

        /// Merged state of every XInput pad; `events` gets ("connected" | "disconnected", slot).
        pub fn poll(&mut self, now: f32, events: &mut Vec<(&'static str, usize)>) -> State {
            let mut out = State::default();
            let scan = now >= self.next_scan;                 // empty slots are slow to query: once a second
            if scan {
                self.next_scan = now + 1.0;
            }
            for i in 0..4 {
                if !(self.connected[i] || scan) {
                    continue;
                }
                let mut st: XINPUT_STATE = unsafe { std::mem::zeroed() };
                let ok = unsafe { XInputGetState(i as u32, &mut st) } == 0;
                if ok != self.connected[i] {
                    events.push((if ok { "connected" } else { "disconnected" }, i));
                    self.connected[i] = ok;
                }
                if !ok {
                    continue;
                }
                let g = st.Gamepad;
                let on = |bit: u16| g.wButtons & bit != 0;
                out.merge(&State {
                    lx: g.sThumbLX as f32 / 32768.0, ly: -(g.sThumbLY as f32) / 32768.0,
                    rx: g.sThumbRX as f32 / 32768.0, ry: -(g.sThumbRY as f32) / 32768.0,
                    lt: g.bLeftTrigger as f32 / 255.0, rt: g.bRightTrigger as f32 / 255.0,
                    up: on(XINPUT_GAMEPAD_DPAD_UP), down: on(XINPUT_GAMEPAD_DPAD_DOWN),
                    left: on(XINPUT_GAMEPAD_DPAD_LEFT), right: on(XINPUT_GAMEPAD_DPAD_RIGHT),
                    a: on(XINPUT_GAMEPAD_A), b: on(XINPUT_GAMEPAD_B), x: on(XINPUT_GAMEPAD_X), y: on(XINPUT_GAMEPAD_Y),
                    l1: on(XINPUT_GAMEPAD_LEFT_SHOULDER), r1: on(XINPUT_GAMEPAD_RIGHT_SHOULDER),
                    start: on(XINPUT_GAMEPAD_START), select: on(XINPUT_GAMEPAD_BACK),
                    l3: on(XINPUT_GAMEPAD_LEFT_THUMB), r3: on(XINPUT_GAMEPAD_RIGHT_THUMB),
                });
            }
            out
        }

        pub fn any(&self) -> bool {
            self.connected.iter().any(|c| *c)
        }
    }
}

#[cfg(not(windows))]
mod xinput {
    use super::State;
    pub struct XInput;
    impl XInput {
        pub fn new() -> XInput { XInput }
        pub fn poll(&mut self, _: f32, _: &mut Vec<(&'static str, usize)>) -> State { State::default() }
        pub fn any(&self) -> bool { false }
    }
}

// ----------------------------------------------------------------------------- is HyllFlix the window in front?
/// (in front, what is in front instead). Windows' foreground window, compared with HyllFlix's own: the window itself,
/// anything it owns, or any window of this process counts. Tauri's is_focused() said "no" while HyllFlix was plainly in
/// front (the focus sits in WebView2's child window, run by another process), which kept the pad silent.
#[cfg(windows)]
fn in_front(ours: isize) -> (bool, String) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, GetForegroundWindow,
                                                      GetWindowThreadProcessId, GA_ROOTOWNER};
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return (false, "no window".into());
        }
        let root = GetAncestor(fg, GA_ROOTOWNER);
        if ours != 0 && (fg as isize == ours || root as isize == ours) {
            return (true, String::new());
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, &mut pid);
        if pid == std::process::id() {
            return (true, String::new());
        }
        // the program's file name only (never its window title, which can be a page or document name: logs get shared)
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
        let mut name = String::from("another program");
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if !h.is_null() {
            let mut buf = [0u16; 520];
            let mut len = buf.len() as u32;
            if QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) != 0 {
                let full = String::from_utf16_lossy(&buf[..len as usize]);
                name = full.rsplit(['\\', '/']).next().unwrap_or("another program").to_string();
            }
            CloseHandle(h);
        }
        (false, name)
    }
}

#[cfg(not(windows))]
fn in_front(_: isize) -> (bool, String) {
    (true, String::new())
}

// ----------------------------------------------------------------------------- the polling thread
pub fn start(app: AppHandle, shared: Arc<PadShared>, player: Arc<crate::player::Player>) {
    std::thread::Builder::new().name("pad".into()).spawn(move || run(app, shared, player)).ok();
}

fn run(app: AppHandle, shared: Arc<PadShared>, player: Arc<crate::player::Player>) {
    let mut gilrs = match Gilrs::new() {
        Ok(g) => g,
        Err(gilrs::Error::NotImplemented(g)) => {
            crate::log::line("controller: this system has no controller support - keyboard and mouse only");
            g
        }
        Err(e) => {
            crate::log::line(&format!("controller: could not start ({e}) - keyboard and mouse only"));
            return;
        }
    };
    crate::log::line("controller support on (XInput for Xbox-style pads, Windows.Gaming.Input for the rest)");

    let clock = Instant::now();
    let mut xi = xinput::XInput::new();
    let mut xi_events: Vec<(&'static str, usize)> = Vec::new();
    let mut tr = Translator::new();
    let mut order: Vec<GamepadId> = Vec::new();               // connection order: the last one picks the icons
    for (id, g) in gilrs.gamepads() {
        crate::log::line(&format!("controller connected: {} (vendor {:04x?})", g.name(), g.vendor_id()));
        order.push(id);
    }
    let mut glyphs_dirty = true;
    let mut had_focus = true;
    let mut last_poke = clock.elapsed().as_secs_f32() - 10.0;
    let mut sent_glyphs: Option<Value> = None;
    let mut tick: u64 = 0;
    let mut seen_input = false;                               // log the first press (diagnosis)
    let mut said_unfocused = false;
    let mut front_other = String::new();

    loop {
        tick += 1;
        while let Some(ev) = gilrs.next_event() {
            match ev.event {
                EventType::Connected => {
                    let g = gilrs.gamepad(ev.id);
                    crate::log::line(&format!("controller connected: {} (vendor {:04x?})", g.name(), g.vendor_id()));
                    order.retain(|i| *i != ev.id);
                    order.push(ev.id);
                    glyphs_dirty = true;
                }
                EventType::Disconnected => {
                    crate::log::line(&format!("controller disconnected: {}", gilrs.gamepad(ev.id).name()));
                    order.retain(|i| *i != ev.id);
                    glyphs_dirty = true;
                }
                _ => {}
            }
        }

        let window = app.get_webview_window("main");
        if glyphs_dirty {
            glyphs_dirty = false;
            let live: Vec<GamepadId> = order.iter().copied().filter(|i| gilrs.connected_gamepad(*i).is_some()).collect();
            let mut gl = shared.glyphs.lock().unwrap();
            gl.connected = !live.is_empty() || xi.any();
            gl.detected = live.last().map(|i| brand(gilrs.gamepad(*i).vendor_id()).to_string()).unwrap_or_default();
            tr.swap_ab = gl.swap_active();
            let st = gl.json();
            drop(gl);
            if sent_glyphs.as_ref() != Some(&st) {
                if let Some(w) = &window {
                    if w.eval(&format!("window.__hyllGlyphs && window.__hyllGlyphs({st})")).is_ok() {
                        crate::log::line(&format!("button icons: {}", st["theme"]));
                        sent_glyphs = Some(st);
                    }
                }
            }
        }

        let now = clock.elapsed().as_secs_f32();
        let mut state = xi.poll(now, &mut xi_events);
        for (kind, slot) in xi_events.drain(..) {
            crate::log::line(&format!("XInput pad {} {kind}", slot + 1));
            glyphs_dirty = true;
        }
        for (_, g) in gilrs.gamepads() {
            state.merge(&read_pad(&g));
        }
        let fired = tr.update(&state, now);

        // Is HyllFlix in front? Asked of Windows every ~100 ms.
        if tick % 6 == 1 {
            let (front, other) = in_front(shared.hwnd.load(Ordering::Relaxed));
            if tick == 61 {
                crate::log::line(&format!("HyllFlix in front: {front}{}",
                                          if front { String::new() } else { format!(" ({other} is)") }));
            }
            shared.focused.store(front, Ordering::Relaxed);
            front_other = other;
        }
        let focused = shared.focused.load(Ordering::Relaxed) && !crate::test_window(); // tests never read the pad
        if !seen_input && (state.active() || !fired.is_empty()) {
            seen_input = true;
            crate::log::line(&format!("first controller input: {:?} (window focused: {focused})", fired));
        }

        if player.active() && !crate::test_window() {
            // a film is playing: every press goes to MPV, whatever window is in front (like the Python pad_sink)
            for a in &fired {
                player.pad(a);
            }
            had_focus = false;                                 // back in HyllFlix: what is still held does nothing
        } else if !focused {
            if !had_focus && !fired.is_empty() && !said_unfocused {
                said_unfocused = true;
                crate::log::line(&format!("controller input ignored: {front_other} is in front, not HyllFlix"));
            }
            had_focus = false;                                 // another window has the focus: stay out of the way
        } else {
            said_unfocused = false;
            if !had_focus {
                had_focus = true;
                tr.suppress();                                 // what was held while away does nothing
            } else if let Some(w) = &window {
                for a in &fired {
                    if matches!(*a, "back" | "start" | "options") {
                        crate::log::line(&format!("pad: {a}")); // the presses that can close things
                    }
                    let _ = w.eval(&format!("window.__hyllPad && window.__hyllPad('{a}')"));
                }
                if !fired.is_empty() {
                    crate::cursor::HIDE_NOW.store(true, Ordering::Relaxed); // on the controller: pointer away at once
                }
                if fired.is_empty() && state.active() && now - last_poke >= 1.0 {
                    let _ = w.eval("window.__hyllPad && window.__hyllPad('activity')");
                }
                if !fired.is_empty() || state.active() {
                    last_poke = now;
                }
            }
        }
        std::thread::sleep(POLL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(tr: &mut Translator, s: State, from: f32, to: f32) -> Vec<&'static str> {
        let mut out = Vec::new();
        let mut t = from;
        while t <= to + 1e-6 {
            out.extend(tr.update(&s, t));
            t += 0.016;
        }
        out
    }

    #[test]
    fn press_fires_once_without_repeat() {
        let mut tr = Translator::new();
        let a = State { a: true, ..Default::default() };
        assert_eq!(run(&mut tr, a, 0.0, 2.0), vec!["confirm"]);
    }

    #[test]
    fn dpad_repeats_after_delay_then_faster() {
        let mut tr = Translator::new();
        let d = State { down: true, ..Default::default() };
        let first = run(&mut tr, d, 0.0, 0.39);
        assert_eq!(first, vec!["down"]);                                  // nothing before 0.40 s
        let n = run(&mut tr, d, 0.40, 1.59).len();
        assert!((8..=10).contains(&n), "one step per ~0.13 s, got {n}");
        let fast = run(&mut tr, d, 1.6, 2.6).len();
        assert!(fast >= 10, "faster after 1.6 s (16 ms ticks: ~10 a second), got {fast}");
    }

    #[test]
    fn stick_has_deadzone_and_hysteresis() {
        let mut tr = Translator::new();
        assert!(tr.update(&State { lx: 0.5, ..Default::default() }, 0.0).is_empty());   // below STICK_ON
        assert_eq!(tr.update(&State { lx: 0.6, ..Default::default() }, 0.1), vec!["right"]);
        assert!(tr.update(&State { lx: 0.4, ..Default::default() }, 0.2).is_empty());   // still held (>= OFF), no repeat yet
        tr.update(&State { lx: 0.3, ..Default::default() }, 0.3);                        // released (< OFF)
        assert_eq!(tr.update(&State { lx: 0.6, ..Default::default() }, 0.4), vec!["right"]);
        assert_eq!(tr.update(&State { ly: 0.9, lx: 0.2, ..Default::default() }, 0.5).first(), Some(&"down"));
    }

    #[test]
    fn suppressed_button_waits_for_release() {
        let mut tr = Translator::new();
        let a = State { a: true, ..Default::default() };
        assert_eq!(tr.update(&a, 0.0), vec!["confirm"]);
        tr.suppress();
        assert!(run(&mut tr, a, 0.1, 1.0).is_empty());
        tr.update(&State::default(), 1.1);
        assert_eq!(tr.update(&a, 1.2), vec!["confirm"]);
    }

    #[test]
    fn nintendo_swap_and_combos() {
        let mut tr = Translator::new();
        tr.swap_ab = true;
        assert_eq!(tr.update(&State { a: true, ..Default::default() }, 0.0), vec!["back"]);
        let mut tr = Translator::new();
        let fired = tr.update(&State { l3: true, r3: true, lt: 0.8, start: true, ..Default::default() }, 0.0);
        assert!(fired.contains(&"clear") && fired.contains(&"l2") && fired.contains(&"start"), "{fired:?}");
    }

    #[test]
    fn icons_follow_setting_then_brand() {
        let mut g = Glyphs { pref: "auto".into(), swap: true, detected: String::new(), connected: false };
        assert_eq!(g.theme(), "kbd");
        g.connected = true;
        assert_eq!(g.theme(), "xbox");
        g.detected = brand(Some(0x054c)).into();
        assert_eq!(g.theme(), "ps");
        assert!(!g.swap_active());
        g.detected = brand(Some(0x057e)).into();
        assert!(g.swap_active());
        g.pref = "xbox".into();
        assert_eq!(g.theme(), "xbox");
    }
}
