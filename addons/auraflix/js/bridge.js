(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["bridge"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * AuraFlix <-> AuraDeck bridge (JS side).
 *
 * Inside AuraDeck: a QWebChannel object ("auraflix", see auraflix_bridge.py) gives
 *   - encrypted session storage (Windows DPAPI) - the token never touches localStorage
 *   - the PS5-style on-screen keyboard for text entry with a gamepad
 *   - a clean exit back to the XMB
 *   - Voice Search: speech to text on the PC (aura_voice.py - Windows' own recognizer), with live partial text
 * In the Rust (Tauri) HyllFlix: TauriBridge - Tauri commands where the Rust side has them, the stand-in for the rest.
 * In a normal desktop browser (development): a stand-in bridge with localStorage and window.prompt.
 *
 * All methods return Promises.
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix = global.AuraFlix || {};

    function parse(json, fallback) {
        try { return json ? JSON.parse(json) : fallback; } catch (e) { return fallback; }
    }

    function QtBridge(obj) {
        var pending = {};
        var live = {};
        var seq = 0;
        this._obj = obj;
        this.native = true;
        obj.textEntered.connect(function (reqId, text, ok) {
            var p = pending[reqId];
            delete live[reqId];
            if (!p) return;
            delete pending[reqId];
            p({ text: text, ok: !!ok });
        });
        if (obj.textChanged) {
            obj.textChanged.connect(function (reqId, text) { if (live[reqId]) live[reqId](text); });
        }
        var voiceCbs = {};
        this._voiceCbs = voiceCbs;
        this._voiceSeq = 0;
        if (obj.voiceEvent) {
            obj.voiceEvent.connect(function (reqId, json) {
                var cb = voiceCbs[reqId];
                if (!cb) return;
                var ev = parse(json, {});
                if (ev.phase === "end") delete voiceCbs[reqId];
                cb(ev);
            });
        }
        /** The on-screen keyboard is open (a text request has not been answered yet). */
        this.textOpen = function () { for (var k in pending) { if (pending.hasOwnProperty(k)) return true; } return false; };
        this._askText = function (title, value, onChange) {
            var id = "t" + (++seq);
            return new Promise(function (resolve) {
                pending[id] = resolve;
                if (onChange && typeof obj.requestTextLive === "function") {
                    live[id] = onChange;
                    obj.requestTextLive(id, String(title || ""), String(value || ""));
                } else {
                    obj.requestText(id, String(title || ""), String(value || ""));
                }
            });
        };
    }
    QtBridge.prototype = {
        _call: function (name) {
            var obj = this._obj, args = Array.prototype.slice.call(arguments, 1);
            return new Promise(function (resolve) { obj[name].apply(obj, args.concat([resolve])); });
        },
        info: function () { return this._call("deviceInfo").then(function (j) { return parse(j, {}); }); },
        loadSession: function () { return this._call("loadSession").then(function (j) { return parse(j, null); }); },
        saveSession: function (session) { return this._call("saveSession", JSON.stringify(session)); },
        clearSession: function () { return this._call("clearSession"); },
        /** "Who's Watching?" store: {autoSignIn, lastUserId, hidden: [userId], profiles: [{serverId, userId, name, accessToken, ...}]} */
        loadProfiles: function () {
            if (typeof this._obj.loadProfiles !== "function") return Promise.resolve(emptyProfiles());   // older AuraDeck bridge
            return this._call("loadProfiles").then(function (j) { return normProfiles(parse(j, null)); });
        },
        saveProfiles: function (store) {
            if (typeof this._obj.saveProfiles !== "function") return Promise.resolve(false);
            return this._call("saveProfiles", JSON.stringify(store));
        },
        askText: function (title, value) { return this._askText(title, value); },
        /** PS5 keyboard with live text: onChange(text) fires as the user types (results update behind the keyboard). */
        askTextLive: function (title, value, onChange) { return this._askText(title, value, onChange); },
        exit: function () { this._obj.exitToXmb(); return Promise.resolve(); },
        log: function (msg) { this._obj.log(String(msg)); },
        // ---- external player (Phase 4)
        play: function (payload) { return this._call("play", JSON.stringify(payload)).then(function (j) { return parse(j, { ok: false, error: "bad_reply" }); }); },
        stopPlayback: function () { this._obj.stopPlayback(); },
        setUpNext: function (payload) { this._obj.setUpNext(payload ? JSON.stringify(payload) : ""); },
        playerInfo: function () { return this._call("playerInfo").then(function (j) { return parse(j, {}); }); },
        onPlaybackState: function (cb) { this._obj.playbackState.connect(function (j) { cb(parse(j, {})); }); },
        booted: function (stage) { if (typeof this._obj.booted === "function") this._obj.booted(String(stage)); },
        /** The first frame is up: AuraDeck lifts its fade curtain. Resolves with ms to wait before fading the page in. */
        reveal: function () {
            if (typeof this._obj.revealUi !== "function") return Promise.resolve(0);
            return this._call("revealUi").then(function (ms) { return Number(ms) || 0; });
        },
        // ---- Voice Search
        /** {available, engine, live} - falls back to the page's Web Speech API when AuraDeck has no voice slots. */
        voiceInfo: function () {
            if (typeof this._obj.startVoice !== "function" || !this._obj.voiceEvent) return Promise.resolve(webSpeechInfo());
            return this._call("voiceInfo").then(function (j) { return parse(j, { available: false }); });
        },
        prepareVoice: function (lang) { if (typeof this._obj.prepareVoice === "function") this._obj.prepareVoice(String(lang || "")); },
        /** [{say, title}] library titles: AuraDeck loads them as a speech grammar next to free dictation. */
        setVoiceHints: function (hints, lang) {
            if (typeof this._obj.setVoiceHints === "function") this._obj.setVoiceHints(JSON.stringify(hints || []), String(lang || ""));
            else this._voiceHints = hints;
        },
        /** Listen once. onEvent({phase: listening|level|partial|final|error|end, text, level, code}). Returns {stop()}. */
        listen: function (lang, onEvent) {
            var obj = this._obj;
            if (typeof obj.startVoice !== "function" || !obj.voiceEvent) return webSpeechListen(lang, onEvent);
            var id = "v" + (++this._voiceSeq);
            this._voiceCbs[id] = onEvent;
            obj.startVoice(id, String(lang || ""));
            return { stop: function () { obj.stopVoice(id); } };
        }
    };

    // ---- Web Speech API (desktop Chrome / Edge in dev mode; Qt WebEngine has no speech service)
    function webSpeechCtor() { return global.SpeechRecognition || global.webkitSpeechRecognition || null; }
    function webSpeechInfo() {
        var ok = !!webSpeechCtor() && !/QtWebEngine/i.test(global.navigator.userAgent || "");
        return { available: ok, engine: ok ? "webspeech" : "", live: ok, reason: ok ? "" : "This build of HyllFlix has no voice input." };
    }
    function webSpeechListen(lang, onEvent) {
        var Ctor = webSpeechCtor(), ended = false;
        var end = function () { if (!ended) { ended = true; onEvent({ phase: "end" }); } };
        if (!Ctor) {
            setTimeout(function () { onEvent({ phase: "error", code: "unavailable", message: "No speech recognition in this browser" }); end(); }, 0);
            return { stop: function () {} };
        }
        var rec = new Ctor(), gotFinal = false;
        rec.lang = lang || "en-GB";
        rec.interimResults = true;
        rec.continuous = false;
        rec.maxAlternatives = 3;
        rec.onstart = function () { onEvent({ phase: "listening", engine: "webspeech" }); };
        // Only the LATEST result is used, and it replaces what came before: some Chrome builds re-send every growing
        // interim version as its own result, and joining them all is what typed "Rome Rome Rome" into the box.
        rec.onresult = function (e) {
            if (gotFinal || !e.results.length) return;
            var r = e.results[e.results.length - 1], best = r[0];
            if (r.isFinal) {
                gotFinal = true;
                var alts = [];
                for (var i = 1; i < r.length; i++) if (r[i] && r[i].transcript) alts.push(r[i].transcript);
                onEvent({ phase: "final", text: best.transcript, confidence: best.confidence || 0, alternatives: alts });
                try { rec.stop(); } catch (err) { /* already stopping */ }            // one phrase, then stop listening
            } else {
                onEvent({ phase: "partial", text: best.transcript });
            }
        };
        rec.onerror = function (e) {
            var code = { "no-speech": "no_speech", "audio-capture": "no_microphone", "not-allowed": "no_microphone",
                         "service-not-allowed": "unavailable", "network": "unavailable", "aborted": "" }[e.error];
            if (code === "") return;
            onEvent({ phase: "error", code: code || "failed", message: e.error });
        };
        rec.onnomatch = function () { if (!gotFinal) onEvent({ phase: "error", code: "not_understood" }); };
        rec.onend = end;
        try { rec.start(); } catch (err) { onEvent({ phase: "error", code: "failed", message: String(err) }); end(); }
        return { stop: function () { try { rec.abort(); } catch (e) { /* already stopped */ } end(); } };
    }

    function emptyProfiles() { return { autoSignIn: false, lastUserId: "", hidden: [], profiles: [], prefs: {} }; }
    function normProfiles(s) {
        var out = emptyProfiles();
        if (!s || typeof s !== "object") return out;
        out.autoSignIn = !!s.autoSignIn;
        out.lastUserId = String(s.lastUserId || "");
        out.hidden = Array.isArray(s.hidden) ? s.hidden.map(String) : [];
        out.profiles = Array.isArray(s.profiles) ? s.profiles.filter(function (p) { return p && p.userId; }) : [];
        out.prefs = s.prefs && typeof s.prefs === "object" ? s.prefs : {};
        return out;
    }

    // ---- development stand-in (plain browser, no AuraDeck). NOT secure: the token sits in localStorage.
    var DEV_KEY = "auraflix.dev.session";
    function DevBridge() { this.native = false; }
    DevBridge.prototype = {
        info: function () {
            var id = localStorage.getItem("auraflix.dev.deviceId");
            if (!id) { id = "dev-" + Math.random().toString(16).slice(2) + Date.now().toString(16); localStorage.setItem("auraflix.dev.deviceId", id); }
            return Promise.resolve({ deviceId: id, deviceName: "HyllFlix Dev Browser", version: "0.1.0-dev", secureStorage: false });
        },
        loadSession: function () { return Promise.resolve(parse(localStorage.getItem(DEV_KEY), null)); },
        saveSession: function (s) { localStorage.setItem(DEV_KEY, JSON.stringify(s)); return Promise.resolve(true); },
        clearSession: function () { localStorage.removeItem(DEV_KEY); return Promise.resolve(true); },
        loadProfiles: function () { return Promise.resolve(normProfiles(parse(localStorage.getItem(DEV_KEY + ".profiles"), null))); },
        saveProfiles: function (store) { localStorage.setItem(DEV_KEY + ".profiles", JSON.stringify(store)); return Promise.resolve(true); },
        askText: function (title, value) {
            var text = global.prompt(title, value || "");
            return Promise.resolve({ text: text || "", ok: text !== null });
        },
        askTextLive: function (title, value, onChange) {
            return this.askText(title, value).then(function (r) { if (r.ok && onChange) onChange(r.text); return r; });
        },
        exit: function () { console.info("[HyllFlix] exit requested (dev mode)"); return Promise.resolve(); },
        log: function (msg) { console.log("[HyllFlix]", msg); },

        // ---- simulated player: lets the whole play -> report -> return flow run in a desktop browser.
        // window.__auraflixDevPlayer = "none" (no player installed) | "fail" (player crashes) ; __auraflixDevPlayMs ; __auraflixDevEnd
        _listeners: [],
        _sim: null,
        onPlaybackState: function (cb) { this._listeners.push(cb); },
        _emit: function (st) { this._listeners.forEach(function (cb) { cb(st); }); },
        play: function (payload) {
            var self = this;
            var mode = global.__auraflixDevPlayer || "sim";
            console.info("[HyllFlix] dev play", payload);
            if (mode === "none") return Promise.resolve({ ok: false, error: "no_player", message: "Install MPV (recommended) or VLC." });
            if (this._sim) return Promise.resolve({ ok: false, error: "busy", message: "Something is already playing." });
            this._up = null;
            var sim = this._sim = { timers: [], payload: payload, started: Date.now() };
            function end(state, message, cancelled) {
                sim.timers.forEach(clearTimeout);
                self._sim = null;
                var p = sim.payload, reached = !!global.__auraflixDevEnd;
                var pos = reached ? p.runtimeTicks : (p.startTicks || 0) + (Date.now() - sim.started) * 600000;   // 1 s = 60 s of film
                self._emit({ state: state, itemId: p.itemId, positionTicks: pos, reachedEnd: reached, started: state !== "error",
                    player: "sim", message: message || "", upNextCancelled: !!cancelled && reached });
            }
            function run() {                                   // one episode of the simulated session
                sim.started = Date.now();
                sim.timers.push(setTimeout(function () { self._emit({ state: "playing", itemId: sim.payload.itemId, player: "sim", positionTicks: sim.payload.startTicks || 0 }); }, 500));
                sim.timers.push(setTimeout(function () {
                    var up = self._up;
                    if (global.__auraflixDevEnd && up && !global.__auraflixDevNoChain) {        // "MPV" rolls into the next episode
                        self._emit({ state: "upnext", itemId: sim.payload.itemId, nextItemId: up.itemId });
                        sim.timers.push(setTimeout(function () {
                            if (global.__auraflixDevCancelUpNext) { end("ended", "", true); return; }
                            var prev = sim.payload.itemId;
                            self._up = null;
                            sim.payload = up;
                            self._emit({ state: "next", itemId: up.itemId, previousItemId: prev, player: "sim" });
                            if ((global.__auraflixDevChainLeft = (global.__auraflixDevChainLeft || 1) - 1) <= 0) global.__auraflixDevEnd = false;
                            run();
                        }, 600));
                    } else {
                        end("ended");
                    }
                }, global.__auraflixDevPlayMs || 4000));
            }
            sim.end = end;
            setTimeout(function () { self._emit({ state: "launching", itemId: payload.itemId, player: "sim" }); }, 0);
            if (mode === "fail") sim.timers.push(setTimeout(function () { end("error", "MPV closed before playback started"); }, 600));
            else run();
            return Promise.resolve({ ok: true, player: "sim" });
        },
        reveal: function () { return Promise.resolve(0); },
        // ---- Voice Search. window.__auraflixDevVoice = "the signal" simulates a recognizer that hears that text
        // (word by word, like Windows' live hypotheses); "!no_speech" / "!no_microphone" simulate an error.
        voiceInfo: function () {
            if (global.__auraflixDevVoice !== undefined) return Promise.resolve({ available: true, engine: "dev", live: true });
            return Promise.resolve(webSpeechInfo());
        },
        prepareVoice: function () {},
        setVoiceHints: function (hints) { this._voiceHints = hints; },
        listen: function (lang, onEvent) {
            var said = global.__auraflixDevVoice;
            if (said === undefined) return webSpeechListen(lang, onEvent);
            var timers = [], stopped = false;
            var at = function (ms, ev) { timers.push(setTimeout(function () { if (!stopped) onEvent(ev); }, ms)); };
            at(250, { phase: "listening", engine: "dev" });
            if (String(said).charAt(0) === "!") {
                at(900, { phase: "error", code: String(said).slice(1) });
            } else {
                var words = String(said).split(/\s+/), t = 500;
                words.forEach(function (w, i) {
                    at(t += 220, { phase: "level", level: 40 + (i * 23) % 50 });
                    at(t += 160, { phase: "partial", text: words.slice(0, i + 1).join(" ") });
                });
                at(t + 500, { phase: "final", text: said.charAt(0).toUpperCase() + said.slice(1) + ".", confidence: typeof global.__auraflixDevVoiceConf === "number" ? global.__auraflixDevVoiceConf : 0.82 });
                t += 500;
            }
            at((t || 900) + 80, { phase: "end" });
            return { stop: function () { stopped = true; timers.forEach(clearTimeout); onEvent({ phase: "end" }); } };
        },
        setUpNext: function (payload) { this._up = payload; console.info("[HyllFlix] dev up next", payload && payload.subtitle); },
        stopPlayback: function () { if (this._sim) this._sim.end("ended"); },
        playerInfo: function () { return Promise.resolve({ players: [["sim", "(dev)"]], config: {} }); },
        booted: function () {}
    };

    /*
     * Inside the Rust (Tauri) HyllFlix: the commands the Rust side has (hyllflix-rs/src-tauri/src/main.rs) - storage,
     * log, exit - and the development bridge for what is not ported yet (text entry: window.prompt until the on-screen
     * keyboard moves into the page; playback; voice). Grows phase by phase until nothing falls back.
     */
    function TauriBridge(tauri) {
        DevBridge.call(this);
        this._invoke = tauri.core.invoke;
        this.tauri = true;
        this.native = true;               // fields open the on-screen keyboard (osk.js), as in the Python version
        this._listeners = [];             // playback states from player/mod.rs: window.__hyllPlayback(state)
        var self = this;
        this._voiceCbs = {};              // Voice Search (voice.rs): window.__hyllVoice(reqId, event)
        this._voiceSeq = 0;
        global.__hyllVoice = function (reqId, ev) {
            var cb = self._voiceCbs[reqId];
            if (!cb) return;
            if (ev && ev.phase === "end") delete self._voiceCbs[reqId];
            try { cb(ev || {}); } catch (e) { console.error("[HyllFlix] voice listener: " + e); }
        };
        global.__hyllPlayback = function (st) {
            self._listeners.forEach(function (cb) {
                try { cb(st); } catch (e) { console.error("[HyllFlix] playback listener: " + e); }
            });
        };
        installPadHooks();
    }
    TauriBridge.prototype = Object.create(DevBridge.prototype);
    TauriBridge.prototype.constructor = TauriBridge;
    (function (T) {
        function fail(what, fallback) {
            return function (e) { console.error("[HyllFlix] " + what + " failed: " + e); return fallback; };
        }
        // sign-in + "Who's Watching?" store: auraflix_session.json, tokens sealed with Windows DPAPI (store.rs)
        T.info = function () { return this._invoke("device_info").catch(fail("device_info", {})); };
        T.loadSession = function () { return this._invoke("load_session").catch(fail("load_session", null)); };
        T.saveSession = function (session) { return this._invoke("save_session", { session: session }).catch(fail("save_session", false)); };
        T.clearSession = function () { return this._invoke("clear_session").catch(fail("clear_session", false)); };
        T.loadProfiles = function () {
            return this._invoke("load_profiles").then(normProfiles, fail("load_profiles", emptyProfiles()));
        };
        T.saveProfiles = function (store) { return this._invoke("save_profiles", { data: store }).catch(fail("save_profiles", false)); };
        T.log = function (msg) { this._invoke("log_line", { message: String(msg) }).catch(function () {}); };
        T.booted = function (stage) { this._invoke("booted", { stage: String(stage) }).catch(function () {}); };
        T.exit = function () { return this._invoke("exit_app").catch(fail("exit", undefined)); };
        // text entry: the on-screen keyboard inside the page (the Python version opens it as a window)
        T.askText = function (title, value) { return AuraFlix.osk.open({ title: title, text: value }); };
        T.askTextLive = function (title, value, onChange) { return AuraFlix.osk.open({ title: title, text: value, onChange: onChange }); };
        T.textOpen = function () { return !!(AuraFlix.osk && AuraFlix.osk.isOpen()); };
        // playback in MPV (player/mod.rs): Jellyfin progress is reported from Rust, states arrive via __hyllPlayback
        T.play = function (payload) {
            return this._invoke("play", { payload: payload }).catch(function (e) {
                return { ok: false, error: "launch_failed", message: "The player could not be started: " + e };
            });
        };
        T.stopPlayback = function () { this._invoke("stop_playback").catch(function () {}); };
        T.setUpNext = function (payload) { this._invoke("set_up_next", { payload: payload || null }).catch(function () {}); };
        T.playerInfo = function () { return this._invoke("player_info").catch(fail("player_info", {})); };
        T.onPlaybackState = function (cb) { this._listeners.push(cb); };
        // Voice Search: Windows' own recognizer through PowerShell (voice.rs), live partial text while you talk
        T.voiceInfo = function () { return this._invoke("voice_info").catch(fail("voice_info", { available: false })); };
        T.prepareVoice = function (lang) { this._invoke("prepare_voice", { lang: String(lang || "") }).catch(function () {}); };
        T.setVoiceHints = function (hints, lang) {
            this._invoke("set_voice_hints", { hints: hints || [], lang: String(lang || "") }).catch(function () {});
        };
        // Updates from GitHub (update.rs): check, then download + install (HyllFlix closes; the installer reopens it)
        T.checkUpdate = function () { return this._invoke("update_check"); };
        /** {version, notes} on the first start after an update, otherwise null. */
        T.whatsNew = function () { return this._invoke("whats_new").catch(function () { return null; }); };
        /** Copies the bug-report details and opens GitHub's new-issue page: {copied, details}. */
        T.reportProblem = function (page) { return this._invoke("report_problem", { page: page || {} }); };
        T.openLogs = function () { return this._invoke("open_logs"); };
        /** Jellyfin servers on the home network: [{name, address, id}] (empty when none answer or on failure). */
        T.discoverServers = function () { return this._invoke("discover_servers").catch(function () { return []; }); };
        T.installUpdate = function (onEvent) {
            global.__hyllUpdate = function (ev) { try { onEvent(ev || {}); } catch (e) { console.error("[HyllFlix] update: " + e); } };
            return this._invoke("update_install");
        };
        T.listen = function (lang, onEvent) {
            var self = this, id = "v" + (++this._voiceSeq);
            this._voiceCbs[id] = onEvent;
            this._invoke("start_voice", { req: id, lang: String(lang || "") }).catch(function (e) {
                var cb = self._voiceCbs[id];
                delete self._voiceCbs[id];
                if (cb) { cb({ phase: "error", code: "failed", message: String(e) }); cb({ phase: "end" }); }
            });
            return { stop: function () { self._invoke("stop_voice", { req: id }).catch(function () {}); } };
        };
    })(TauriBridge.prototype);

    /*
     * Controller (hyllflix-rs/src-tauri/src/pad.rs reads the pad and calls these):
     *   __hyllPad(action)   up down left right l1 r1 confirm back options square l2 r2 start clear - becomes the same key
     *                       event the Python version sends (main.py PAD_KEYMAP), on the focused element; "activity" (stick
     *                       moved, button held) only wakes the screensaver.
     *   __hyllGlyphs(state) {theme, swap, pref, detected, connected}: which controller's button icons to draw.
     */
    var PAD_KEYMAP = {
        up: ["ArrowUp", "ArrowUp", 38], down: ["ArrowDown", "ArrowDown", 40],
        left: ["ArrowLeft", "ArrowLeft", 37], right: ["ArrowRight", "ArrowRight", 39],
        l1: ["ArrowLeft", "ArrowLeft", 37], r1: ["ArrowRight", "ArrowRight", 39],
        confirm: ["Enter", "Enter", 13], back: ["Escape", "Escape", 27],
        options: ["t", "KeyT", 84], start: ["t", "KeyT", 84], square: ["Backspace", "Backspace", 8],
        l2: ["PageUp", "PageUp", 33], r2: ["PageDown", "PageDown", 34]
    };
    function sendKey(k) {
        var o = { key: k[0], code: k[1], keyCode: k[2], which: k[2], bubbles: true, cancelable: true, composed: true };
        var t = global.document.activeElement || global.document.body;
        ["keydown", "keyup"].forEach(function (type) {
            var e = new KeyboardEvent(type, o);
            try {
                Object.defineProperty(e, "keyCode", { get: function () { return k[2]; } });
                Object.defineProperty(e, "which", { get: function () { return k[2]; } });
            } catch (x) { /* read-only in some engines: key / code still work */ }
            t.dispatchEvent(e);
        });
    }
    function poke() {
        try { if (AuraFlix.app && AuraFlix.app.saver) AuraFlix.app.saver.poke(); } catch (e) { /* not booted yet */ }
    }
    function installPadHooks() {
        global.__hyllPad = function (action) {
            poke();
            if (action === "activity") return;
            var k = (AuraFlix.osk && AuraFlix.osk.padKey(action)) || PAD_KEYMAP[action];
            if (k) sendKey(k);
        };
        global.__hyllGlyphs = function (st) {
            if (global.AuraGlyphs && st) global.AuraGlyphs.set(st.theme, Object.assign({}, st, { source: "host" }));
        };
    }

    var IN_AURADECK = /QtWebEngine/i.test(global.navigator.userAgent || "");

    /** Resolves with the bridge once QWebChannel is connected (or the dev stand-in when not inside AuraDeck). */
    AuraFlix.connectBridge = function () {
        return new Promise(function (resolve) {
            if (global.qt && global.qt.webChannelTransport && typeof global.QWebChannel === "function") {
                var settled = false;
                var timer = setTimeout(function () {                      // channel never answered: keep the app usable
                    if (settled) return;
                    settled = true;
                    console.error("[HyllFlix] QWebChannel did not connect within 3 s - using the development bridge");
                    resolve(new DevBridge());
                }, 3000);
                new global.QWebChannel(global.qt.webChannelTransport, function (channel) {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    var obj = channel.objects.auraflix;
                    if (!obj) console.error("[HyllFlix] QWebChannel connected but has no 'auraflix' object");
                    resolve(obj ? new QtBridge(obj) : new DevBridge());
                });
            } else if (global.__TAURI__ && global.__TAURI__.core) {
                resolve(new TauriBridge(global.__TAURI__));
            } else {
                if (IN_AURADECK) console.error("[HyllFlix] no QWebChannel in HyllFlix (qt.webChannelTransport: " +
                    !!(global.qt && global.qt.webChannelTransport) + ", qwebchannel.js: " + (typeof global.QWebChannel) + ")");
                resolve(new DevBridge());
            }
        });
    };
})(window);
