(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["parental"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * HyllFlix Parental Controls: a 4-digit PIN in front of titles rated at or above a chosen level.
 *
 *   allow(item)      -> Promise<bool>  before playback: true at once when no PIN is needed, else asks for the PIN
 *   blocks(item)     -> Promise<bool>  would allow() ask? (Up Next uses it: never chain into a locked title)
 *   ask(opts)        -> Promise<"1234" | null>  the controller PIN pad (Up / Down digit, Left / Right slot,
 *                                      Cross submit, Circle cancel; 0-9 / Backspace on a keyboard)
 *   verifyFlow(why)  -> Promise<bool>  asks for the current PIN (true straight away when none is set)
 *   createFlow()     -> Promise<bool>  new PIN, entered twice
 *   setLevel(id) / setUnrated(bool) / clear()
 *
 * Storage: device-wide (not per profile - a child must not get round it by switching profiles). The settings live in
 * localStorage ("hyllflix.parental") while HyllFlix runs AND in the profile store on disk (prefs["_device"], the same
 * file as the profiles), because HyllFlix's page uses an off-the-record browser profile whose localStorage is wiped
 * every time HyllFlix closes. The PIN itself is never stored: only a salted SHA-256 of it.
 *
 * Ratings: Jellyfin's OfficialRating ("PG-13", "TV-MA", "15", "GB-18", "FSK-16" ...) is turned into an age. An episode
 * without its own rating uses its series' rating. The PIN is asked on EVERY press of Play on a locked title - nothing
 * stays unlocked. The one exception is MPV's automatic Up Next inside the playback the PIN was just entered for: it
 * may roll on to the next episode of that same series (blocks()), so a binge is not stopped at every episode.
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var doc = global.document;

    var LS_KEY = "hyllflix.parental";
    var DEVICE = "_device";                       // prefs slot in the profile store
    var LEVELS = [
        { id: "off", label: "Off", min: null },
        { id: "pg12", label: "PG / 12+", min: 10 },
        { id: "r15", label: "15 / R+", min: 15 },
        { id: "a18", label: "18+", min: 18 }
    ];
    var MAX_TRIES = 5, LOCK_MS = 30000;           // 5 wrong PINs in a row -> 30 s pause

    // Ages for the common rating systems (US film / TV, UK, AU, ...). Anything with a number in it is that age.
    var AGE = {
        "G": 0, "U": 0, "UC": 0, "E": 0, "ALL": 0, "AL": 0, "APPROVED": 0, "TV-Y": 0, "TV-G": 0, "0": 0,
        "TV-Y7": 7, "TV-Y7-FV": 7,
        "PG": 10, "TV-PG": 10,
        "12A": 12, "PG-13": 13, "TV-14": 14,
        "M": 15, "MA": 15, "MA15+": 15, "R": 15,
        "NC-17": 18, "TV-MA": 18, "R18": 18, "R18+": 18, "X": 18, "XXX": 18, "X18": 18
    };
    var UNRATED = { "": 1, "NR": 1, "UR": 1, "UNRATED": 1, "NOT RATED": 1, "UNKNOWN": 1 };

    function ratingAge(rating) {
        var s = String(rating || "").trim().toUpperCase();
        if (UNRATED[s]) return null;
        if (Object.prototype.hasOwnProperty.call(AGE, s)) return AGE[s];
        var m = s.match(/^[A-Z]{2,4}[-: ]+(.+)$/);                 // "GB-15", "DE-FSK 16", "FSK-12", "UK:PG"
        if (m) {
            var rest = m[1].trim();
            if (UNRATED[rest]) return null;
            if (Object.prototype.hasOwnProperty.call(AGE, rest)) return AGE[rest];
            s = rest;
        }
        var n = s.match(/(\d{1,2})/);
        return n ? parseInt(n[1], 10) : null;
    }

    function levelOf(id) {
        for (var i = 0; i < LEVELS.length; i++) if (LEVELS[i].id === id) return LEVELS[i];
        return LEVELS[0];
    }

    function hex(buf) {
        return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
    }

    function randomSalt() {
        var a = new Uint8Array(8);
        (global.crypto || {}).getRandomValues ? global.crypto.getRandomValues(a) : a.forEach(function (_v, i) { a[i] = Math.random() * 256; });
        return hex(a.buffer);
    }

    /** salted SHA-256, hex (64 chars). Without WebCrypto (should not happen: file:// is a secure context): FNV-1a. */
    function hashPin(pin, salt) {
        var text = "hyllflix-pin:" + salt + ":" + pin;
        var subtle = global.crypto && global.crypto.subtle;
        if (subtle) {
            return subtle.digest("SHA-256", new TextEncoder().encode(text)).then(hex);
        }
        var h = 0x811c9dc5, out = "";
        for (var r = 0; r < 8; r++) {
            for (var i = 0; i < text.length; i++) { h ^= text.charCodeAt(i) + r; h = Math.imul(h, 0x01000193) >>> 0; }
            out += ("0000000" + h.toString(16)).slice(-8);
        }
        return Promise.resolve(out);
    }

    function defaults() { return { level: "off", unrated: false, pin: "", salt: "" }; }

    function clean(o) {
        o = o || {};
        var c = defaults();
        if (typeof o.level === "string" && levelOf(o.level).id === o.level) c.level = o.level;
        c.unrated = o.unrated === true;
        if (typeof o.pin === "string" && /^[0-9a-f]{16,64}$/.test(o.pin)) c.pin = o.pin;
        if (typeof o.salt === "string" && /^[0-9a-f]{8,32}$/.test(o.salt)) c.salt = o.salt;
        if (!c.pin) { c.level = "off"; c.unrated = false; c.salt = ""; }   // no PIN = nothing locked
        return c;
    }

    // ------------------------------------------------------------------ the object
    function Parental(ctx) {
        this.ctx = ctx;                      // { client, profiles, nav }
        this.cfg = defaults();
        this._chain = "";                    // series the PIN was entered for in the current Play: Up Next may continue it
        this._series = {};                   // seriesId -> Promise<rating>
        this._wrong = 0;
        this._lockedUntil = 0;
        try { this.cfg = clean(JSON.parse(global.localStorage.getItem(LS_KEY) || "null")); } catch (e) {}
        this._wire();
    }

    Parental.LEVELS = LEVELS;
    Parental.ratingAge = ratingAge;

    Parental.prototype = {
        // ---------------- settings
        /** From the profile store on disk (survives restarts); localStorage mirrors it while HyllFlix runs. */
        load: function () {
            var self = this, p = this.ctx.profiles;
            if (!p) return (this._ready = Promise.resolve(this.cfg));
            return (this._ready = p.loadStore().then(function (store) {
                var saved = store && store.prefs && store.prefs[DEVICE];
                if (saved) self.cfg = clean(saved);
                else if (self.cfg.pin) return self._save().then(function () { return self.cfg; });   // dev: only in localStorage
                self._mirror();
                return self.cfg;
            }, function () { return self.cfg; }));
        },

        _mirror: function () {
            try { global.localStorage.setItem(LS_KEY, JSON.stringify(this.cfg)); } catch (e) {}
        },

        _save: function () {
            var self = this, p = this.ctx.profiles;
            this.cfg = clean(this.cfg);
            this._mirror();
            if (!p) return Promise.resolve(true);
            return p.loadStore().then(function () {                       // never overwrite what another screen saved
                p.store.prefs = p.store.prefs || {};
                if (self.cfg.pin) p.store.prefs[DEVICE] = { level: self.cfg.level, unrated: self.cfg.unrated, pin: self.cfg.pin, salt: self.cfg.salt };
                else delete p.store.prefs[DEVICE];
                return p.saveStore();
            });
        },

        hasPin: function () { return !!this.cfg.pin; },
        level: function () { return levelOf(this.cfg.level); },
        unratedLocked: function () { return !!this.cfg.unrated; },
        active: function () { return this.hasPin() && this.level().min !== null; },

        setLevel: function (id) {
            this.cfg.level = levelOf(id).id;
            if (this.cfg.level === "off") { this.cfg.pin = ""; this.cfg.salt = ""; this.cfg.unrated = false; }   // Off = no PIN at all
            this._chain = "";
            return this._save();
        },

        setUnrated: function (on) {
            this.cfg.unrated = !!on;
            this._chain = "";
            return this._save();
        },

        /** Everything gone (Clear Personal Data). */
        clear: function () {
            this.cfg = defaults();
            this._chain = "";
            try { global.localStorage.removeItem(LS_KEY); } catch (e) {}
            return this._save();
        },

        // ---------------- ratings
        ratingOf: function (item) {
            if (!item) return Promise.resolve("");
            if (item.OfficialRating) return Promise.resolve(item.OfficialRating);
            var sid = item.SeriesId;
            if (!sid || (item.Type !== "Episode" && item.Type !== "Season")) return Promise.resolve("");
            if (!this._series[sid]) {
                this._series[sid] = this.ctx.client.getItem(sid).then(function (s) { return (s && s.OfficialRating) || ""; },
                                                                       function () { return ""; });
            }
            return this._series[sid];
        },

        _needs: function (rating) {
            var lvl = this.level();
            if (!this.hasPin() || lvl.min === null) return false;
            var age = ratingAge(rating);
            return age === null ? this.unratedLocked() : age >= lvl.min;
        },

        _key: function (item) { return (item && (item.SeriesId || item.Id)) || ""; },

        /** Is this title at or above the PIN level? (no caching: the answer depends on the rating alone) */
        _locked: function (item) {
            var self = this;
            return (this._ready || Promise.resolve()).then(function () {           // settings read from disk first
                if (!self.active()) return false;
                return self.ratingOf(item).then(function (r) { return self._needs(r); });
            });
        },

        /** Up Next only: may MPV roll into `item` on its own? Yes when it is not locked, or when it continues the series
         *  the PIN was entered for in this very playback. Pressing Play always goes through allow() - and asks. */
        blocks: function (item) {
            var self = this;
            return this._locked(item).then(function (locked) {
                return locked && !(self._chain && self._key(item) === self._chain);
            });
        },

        /** Before every playback started with Play: the PIN pad whenever the title is locked, every single time. */
        allow: function (item) {
            var self = this;
            this._chain = "";
            return this._locked(item).then(function (locked) {
                if (!locked) return true;
                return self.ratingOf(item).then(function (rating) {
                    var name = item.SeriesName || item.Name || "This title";
                    return self._askValid({ title: "Enter PIN to play",
                        sub: name + " is rated " + (rating || "Unrated") + ". Parental Controls ask for the PIN from " +
                             (rating ? self.level().label : "Unrated titles") + "." }).then(function (ok) {
                        if (ok) self._chain = self._key(item);              // only for this playback's Up Next
                        return ok;
                    });
                });
            });
        },

        // ---------------- PIN flows
        check: function (pin) {
            var self = this;
            if (!this.hasPin()) return Promise.resolve(true);
            return hashPin(pin, this.cfg.salt).then(function (h) { return h === self.cfg.pin; });
        },

        /** The pad until the right PIN (true) or Cancel (false). Wrong PINs shake; 5 in a row pause it for 30 s. */
        _askValid: function (opts) {
            var self = this;
            var attempt = function (error) {
                return self.ask({ title: opts.title, sub: opts.sub, error: error }).then(function (pin) {
                    if (pin === null) return false;
                    if (Date.now() < self._lockedUntil) return attempt(self._lockText());
                    return self.check(pin).then(function (ok) {
                        if (ok) { self._wrong = 0; return true; }
                        self._wrong += 1;
                        if (self._wrong >= MAX_TRIES) { self._wrong = 0; self._lockedUntil = Date.now() + LOCK_MS; return attempt(self._lockText()); }
                        return attempt("Wrong PIN - try again (" + (MAX_TRIES - self._wrong) + " left)");
                    });
                });
            };
            return attempt(Date.now() < this._lockedUntil ? this._lockText() : "");
        },

        _lockText: function () {
            return "Too many wrong PINs - try again in " + Math.max(1, Math.ceil((this._lockedUntil - Date.now()) / 1000)) + " s";
        },

        verifyFlow: function (why) {
            if (!this.hasPin()) return Promise.resolve(true);
            return this._askValid({ title: "Enter current PIN", sub: why || "Parental Controls are protected by a PIN." });
        },

        /** New PIN twice. Resolves true when saved. */
        createFlow: function () {
            var self = this;
            var first = function (error) {
                return self.ask({ title: "Choose a 4-digit PIN", sub: "You'll need it to play locked titles and to change these settings.", error: error })
                    .then(function (pin) {
                        if (pin === null) return false;
                        return self.ask({ title: "Enter the PIN again", sub: "To make sure it's right." }).then(function (again) {
                            if (again === null) return false;
                            if (again !== pin) return first("The two PINs didn't match - start again");
                            var salt = randomSalt();
                            return hashPin(pin, salt).then(function (h) {
                                self.cfg.pin = h;
                                self.cfg.salt = salt;
                                self._chain = "";
                                return true;              // the caller saves (together with the level it is setting)
                            });
                        });
                    });
            };
            return first("");
        },

        // ---------------- the PIN pad
        _wire: function () {
            var self = this;
            this.root = doc.getElementById("pin-modal");
            if (!this.root) return;
            this.slots = Array.prototype.slice.call(this.root.querySelectorAll(".pinm-digit"));
            this.slots.forEach(function (btn, i) {
                btn.addEventListener("click", function (e) {             // Cross / Enter / click on a slot = submit,
                    var r = btn.getBoundingClientRect();                  // the mouse on its top / bottom third = +1 / -1
                    if (e.isTrusted && e.detail > 0 && e.clientY) {
                        var y = (e.clientY - r.top) / r.height;
                        if (y < 0.33) { self._focusSlot(i); self._step(i, 1); return; }
                        if (y > 0.67) { self._focusSlot(i); self._step(i, -1); return; }
                    }
                    self._submit();
                });
            });
            // number keys / Backspace on a keyboard (the nav engine does not map them)
            global.addEventListener("keydown", function (e) {
                if (!self._open || e.ctrlKey || e.altKey || e.metaKey) return;
                if (/^[0-9]$/.test(e.key)) {
                    e.preventDefault();
                    var i = self._slotIndex();
                    self.digits[i] = parseInt(e.key, 10);
                    self._render();
                    if (i < 3) self._focusSlot(i + 1); else self._submit();
                } else if (e.key === "Backspace") {
                    e.preventDefault();
                    var j = Math.max(0, self._slotIndex() - (self.digits[self._slotIndex()] === 0 ? 1 : 0));
                    self.digits[j] = 0;
                    self._render();
                    self._focusSlot(j);
                }
            });
        },

        _slotIndex: function () {
            var el = this.ctx.nav.current() && this.ctx.nav.current().el;
            var i = this.slots.indexOf(el);
            return i < 0 ? 0 : i;
        },

        _focusSlot: function (i) {
            this.ctx.nav.focusElement(this.slots[Math.max(0, Math.min(3, i))], { scroll: false });
            this._render();
        },

        _step: function (i, d) {
            this.digits[i] = (this.digits[i] + d + 10) % 10;
            this._render();
            var b = this.slots[i];
            b.classList.remove("tick-up", "tick-down");
            void b.offsetWidth;
            b.classList.add(d > 0 ? "tick-up" : "tick-down");
        },

        _render: function () {
            var cur = this._slotIndex(), self = this;
            this.slots.forEach(function (btn, i) {
                btn.querySelector("b").textContent = i === cur ? String(self.digits[i]) : "•";      // only the slot being set shows
            });
        },

        /** opts: { title, sub, error } -> Promise<"1234" | null (cancelled)> */
        ask: function (opts) {
            var self = this, nav = this.ctx.nav;
            opts = opts || {};
            if (this._resolve) this._finish(null);                    // one pad at a time
            this.digits = [0, 0, 0, 0];
            doc.getElementById("pinm-title").textContent = opts.title || "Enter PIN";
            doc.getElementById("pinm-sub").textContent = opts.sub || "";
            var err = doc.getElementById("pinm-err");
            err.textContent = opts.error || "";
            err.hidden = !opts.error;
            var card = this.root.querySelector(".pinm-card");
            card.classList.remove("shake");
            if (opts.error) { void card.offsetWidth; card.classList.add("shake"); }
            this.root.hidden = false;
            requestAnimationFrame(function () { self.root.classList.add("open"); });
            this._open = true;
            nav.pushLayer({ id: "pin-modal", root: this.root, homeRow: "pinm",
                onBack: function () { self._finish(null); return true; },
                onOptions: function () {}, onSquare: function () { return true; },
                onKey: function (action) {                                // Up / Down change the focused digit
                    if (action === "up" || action === "down") { self._step(self._slotIndex(), action === "up" ? 1 : -1); return true; }
                    return false;
                },
                onFocus: function () { self._render(); } });
            this._render();
            return new Promise(function (resolve) { self._resolve = resolve; });
        },

        _submit: function () {
            this._finish(this.digits.join(""));
        },

        _finish: function (value) {
            var resolve = this._resolve;
            this._resolve = null;
            this._open = false;
            this.root.classList.remove("open");
            this.root.hidden = true;
            if (this.ctx.nav.layer("pin-modal")) this.ctx.nav.popLayer("pin-modal");
            if (resolve) resolve(value);
        },

        teardown: function () { if (this._resolve) this._finish(null); this._chain = ""; }
    };

    AuraFlix.Parental = Parental;
})(window);
