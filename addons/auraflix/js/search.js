(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["search"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * AuraFlix - Search (topbar -> Search).
 *
 * Its own navigation layer: search bar -> recent searches -> Movies -> TV Shows.
 * A on the search bar opens AuraDeck's PS5 on-screen keyboard (opened automatically on entry). While you type,
 * AuraDeck streams the text back (requestTextLive / textChanged) and results update live above the keyboard.
 * Done keeps the query and jumps to the results; Cancel puts back what was there before.
 * Queries Jellyfin: GET /Items?userId&searchTerm=...&recursive=true&includeItemTypes=Movie,Series
 *
 * Voice Search: the microphone button next to the box, Square / X anywhere in Search, or Square / X on the home screen
 * (opens Search listening). AuraDeck recognises the speech on the PC (aura_voice.py); the live transcript streams into
 * the box and the results grid updates while you talk; the final text searches at once and the focus moves to the
 * results. Square again = done (keeps what was heard), B = cancel (puts the previous search back).
 *
 * The transcript is one buffer: every partial / final REPLACES the box (never appended), repeated words are folded
 * ("rome rome rome" -> "rome"), trailing punctuation is stripped and listening stops at the first final phrase.
 * Recognition is English (en-GB unless the PC is set to another English variant). Low-confidence noise bursts
 * ("and an") are dropped. Then the phrase is compared with the titles of the user's own library (cached, see
 * _loadTitles): a close sound-alike ("Rome a ton") searches the real title and shows
 * Heard: "Rome a ton" -> Showing: Wrong Turn. The titles also go to AuraDeck as a recognition grammar, so Windows can
 * hear library titles directly.
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var ui = AuraFlix.ui;
    var doc = global.document;
    var LAYER = "search";
    var DEBOUNCE_MS = 280;
    var RECENT_KEY = "auraflix.recentSearches";
    var RECENT_MAX = 6;
    var TITLES_KEY = "auraflix.voiceTitles";          // + server/user: the library's movie & show names (voice matching)
    var TITLES_TTL_MS = 6 * 3600 * 1000;
    var TITLES_MAX = 4000;
    var MIN_CONFIDENCE = 0.3;                          // below this a phrase must match a library title to count
    var REPEAT_GUARD_MS = 1500;                        // Square right after a result = "Done", not a new listen
    // "search for breaking bad" -> "breaking bad": filler a voice query often starts with
    var VOICE_FILLER = /^(?:(?:please|hey|ok|okay)[,\s]+)?(?:search(?:\s+for)?|look\s+(?:for|up)|find(?:\s+me)?|show\s+me|play|watch|put\s+on)\s+(?:(?:the\s+)?(?:movie|film|tv\s+show|show|series)\s+)?/i;
    var VOICE_FILLER_ONLY = /^(?:please|hey|ok|okay|search|look|find|show|play|watch|put)(?:\s+(?:for|me|up|on|the|movie|film|show|series))*$/i;
    var VOICE_ERRORS = {
        no_speech: "Didn\u2019t hear anything. Check the microphone and press the mic to try again.",
        not_understood: "Sorry, didn\u2019t catch that. Try again?",
        no_microphone: "No microphone found \u2014 or Windows blocks it (Settings \u2192 Privacy & security \u2192 Microphone \u2192 Let desktop apps access your microphone).",
        no_recognizer: "Windows has no speech recognizer installed (Settings \u2192 Time & language \u2192 Speech \u2192 add a speech language).",
        unavailable: "Voice search isn\u2019t available on this PC.",
        failed: "Voice search stopped unexpectedly. Try again."
    };

    /** English only: the PC's English variant, otherwise British English. */
    function voiceLang() {
        var l = String(global.navigator.language || "");
        return /^en(-[A-Za-z]{2})?$/.test(l) ? l : "en-GB";
    }
    /** "Rome Rome Rome" / "wrong turn wrong turn": a word or short phrase said (or hypothesised) over and over, once */
    function foldRepeats(t) {
        return t.replace(/\b([\w']+(?:\s+[\w']+){0,2})(?:\s+\1\b)+/gi, "$1");
    }
    function cleanVoice(text, keepRepeats) {
        var t = String(text || "").replace(/[\u201c\u201d"]/g, "").replace(/\s+/g, " ").trim();
        t = t.replace(/[\s.,;:?!\u2026\u3002-]+$/, "").replace(/^[\s.,;:?!-]+/, "").trim();   // "Wrong Turn." -> "Wrong Turn"
        if (!keepRepeats) t = foldRepeats(t);
        var stripped = t.replace(VOICE_FILLER, "");
        return stripped.length >= 2 ? stripped : t;
    }
    // ------------------------------------------------------------------ voice: library title matching
    // Windows' free dictation does not know film titles: "Wrong Turn" comes back as "Rome a ton", "wrong tone"...
    // We compare what was heard with the titles in the user's own Jellyfin library by how they SOUND (a small
    // English phonetic key, non-rhotic so "turn" = "ton", plus close-consonant pairs like m/n, t/d), blended with
    // plain spelling similarity. A clear winner replaces the query; otherwise the transcript is searched as heard.
    var VoiceMatch = (function () {
        var NUMS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
                    "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
        var ROMAN = { ii: "two", iii: "three", iv: "four", vi: "six", vii: "seven", viii: "eight", ix: "nine" };
        var ARTICLES = { the: 1, a: 1, an: 1 };
        // a "phrase" made only of these is a noise burst ("and an", "uh the"), not a title
        var NOISE = { a: 1, an: 1, and: 1, the: 1, of: 1, to: 1, in: 1, on: 1, uh: 1, um: 1, er: 1, erm: 1, ah: 1, oh: 1,
                      hmm: 1, mm: 1, hm: 1, eh: 1, huh: 1, yeah: 1, ok: 1, okay: 1, so: 1, well: 1, i: 1 };
        var SAID = { two: "t", too: "t", to: "t", one: "wn", once: "wns", eight: "At", four: "f", for: "f" };   // spoken like
        // consonant pairs a recognizer confuses: substituting inside one group costs little
        var GROUPS = ["mn", "bp", "dt0", "gkj", "fv0", "sz", "Xjs", "lr", "wv"];
        var GROUP_OF = {};
        GROUPS.forEach(function (g, i) { g.split("").forEach(function (c) { (GROUP_OF[c] = GROUP_OF[c] || []).push(i); }); });

        function norm(s) {
            return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
                .replace(/&/g, " and ").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
        }
        function words(s) {
            return norm(s).split(" ").filter(Boolean).map(function (w) {
                if (/^\d+$/.test(w)) { var n = parseInt(w, 10); return n <= 20 ? NUMS[n] : w; }
                return ROMAN[w] || w;
            });
        }
        function dropArticle(ws) { return ws.length > 1 && ARTICLES[ws[0]] ? ws.slice(1) : ws; }

        /** English sound key of one word: consonant skeleton, vowels folded into one start marker ("A"). */
        function phoneWord(w) {
            if (/^\d+$/.test(w)) return w;
            if (SAID[w]) return SAID[w];
            w = w.replace(/^wr/, "r").replace(/^kn/, "n").replace(/^gn/, "n").replace(/^ps/, "s").replace(/^pn/, "n")
                 .replace(/^wh/, "w").replace(/^x/, "z")
                 .replace(/tch/g, "X").replace(/sch/g, "sk").replace(/ch/g, "X").replace(/sh/g, "X").replace(/ti(?=[ao])/g, "X")
                 .replace(/ph/g, "f").replace(/th/g, "0").replace(/ck/g, "k").replace(/dg(?=[eiy])/g, "j")
                 .replace(/gh(?![aeiouy])/g, "").replace(/gh/g, "g").replace(/ng/g, "n").replace(/mb$/, "m")
                 .replace(/qu/g, "kw").replace(/x/g, "ks").replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/([aeiouy])r+(?![aeiouy])/g, "$1")   // non-rhotic: turn = ton
                 .replace(/h/g, "").replace(/([aeiou])[wy]/g, "$1");
            var lead = /^[aeiouy]/.test(w) ? "A" : "";
            return lead + w.replace(/[aeiouy]/g, "").replace(/(.)\1+/g, "$1");
        }
        function phoneKey(ws) { return ws.map(phoneWord).join("").replace(/(.)\1+/g, "$1"); }

        function subCost(a, b) {
            if (a === b) return 0;
            if (a === "A" || b === "A") return 0.3;
            var ga = GROUP_OF[a], gb = GROUP_OF[b];
            if (ga && gb) for (var i = 0; i < ga.length; i++) if (gb.indexOf(ga[i]) >= 0) return 0.35;
            return 1;
        }
        function indelCost(c) { return c === "A" ? 0.3 : 1; }
        /** weighted Levenshtein distance */
        function dist(a, b, weighted) {
            var m = a.length, n = b.length, prev = new Array(n + 1), cur = new Array(n + 1), i, j;
            prev[0] = 0;
            for (j = 1; j <= n; j++) prev[j] = prev[j - 1] + (weighted ? indelCost(b[j - 1]) : 1);
            for (i = 1; i <= m; i++) {
                cur[0] = prev[0] + (weighted ? indelCost(a[i - 1]) : 1);
                for (j = 1; j <= n; j++) {
                    var s = weighted ? subCost(a[i - 1], b[j - 1]) : (a[i - 1] === b[j - 1] ? 0 : 1);
                    cur[j] = Math.min(prev[j] + (weighted ? indelCost(a[i - 1]) : 1),
                                      cur[j - 1] + (weighted ? indelCost(b[j - 1]) : 1), prev[j - 1] + s);
                }
                var t = prev; prev = cur; cur = t;
            }
            return prev[n];
        }
        function sim(a, b, weighted) {
            var L = Math.max(a.length, b.length);
            return L ? 1 - dist(a, b, weighted) / L : 0;
        }

        /** one comparable form of a word list */
        function form(ws) { return { words: ws, text: ws.join(" "), letters: ws.join(""), key: phoneKey(ws) }; }
        function score(h, t) {
            var phon = sim(h.key, t.key, true), chars = sim(h.letters, t.letters, false);
            var s = 0.8 * phon + 0.2 * chars;
            var L = Math.min(h.key.length, t.key.length);
            if (L <= 3) s -= 0.12;                                           // very short keys match too easily
            var c1 = h.key.replace(/^A/, "").charAt(0), c2 = t.key.replace(/^A/, "").charAt(0);
            s += (c1 && c1 === c2) || (c1 && c2 && subCost(c1, c2) < 1) ? 0.04 : -0.06;   // the first sound carries most
            return Math.min(1, Math.max(chars, s));
        }

        /** titles: [{name, type, year, id}] -> an index built once per library load */
        function build(titles) {
            var seen = {};
            return (titles || []).map(function (t) {
                var ws = dropArticle(words(t.name));
                if (!ws.length) return null;
                var f = form(ws);
                f.title = t;
                var p = [];                                      // leading words: "lord of the rings" for the long title
                for (var n = 1; n < ws.length && n <= 6; n++) p.push(form(ws.slice(0, n)));
                f.prefixes = p;
                return f;
            }).filter(function (f) {
                if (!f) return false;
                var k = f.text + "|" + f.title.type;
                if (seen[k]) return false;
                seen[k] = 1;
                return true;
            });
        }

        /**
         * heard: the cleaned transcript. Returns null (search as heard) or
         * { title: <title obj>, query: "text to search", score, heard }.
         */
        function match(index, heard) {
            if (!index || !index.length) return null;
            var all = words(heard);
            var hw = dropArticle(all);
            if (!hw.length) return null;
            var h = form(hw), i, f;
            for (i = 0; i < index.length; i++) {
                f = index[i];
                // the title as said, only spelt differently ("frozen two" = "Frozen II"): search the real title
                if (f.text === h.text) return { title: f.title, query: f.title.name, score: 1, heard: heard, runnerUp: 0, exact: true };
            }
            for (i = 0; i < index.length; i++) {                // part of a title, spelt right: Jellyfin's search finds it
                f = index[i];
                if (h.letters.length >= 4 && (" " + f.text + " ").indexOf(" " + h.text + " ") >= 0) return null;
            }
            if (all.every(function (w) { return NOISE[w]; })) return null;      // "and an": noise, not a title
            if (h.key.replace(/A/g, "").length < 2) return null;               // too little to go on ("ton" -> "tn" is ok)
            var cand = {};                                       // by what would be searched: one title may come twice
            for (i = 0; i < index.length; i++) {
                f = index[i];
                var s = score(h, f), q = null;
                for (var p = 0; p < f.prefixes.length; p++) {
                    var pf = f.prefixes[p];
                    if (Math.abs(pf.words.length - hw.length) > 1) continue;
                    var ps = score(h, pf) - 0.04;
                    if (ps > s) { s = ps; q = pf; }
                }
                var k = q ? q.text : f.text;
                if (!cand[k] || s > cand[k].score) cand[k] = { score: s, form: f, prefix: q };
            }
            var list = Object.keys(cand).map(function (k) { return cand[k]; }).sort(function (a, b) { return b.score - a.score; });
            var best = list[0], second = list[1] ? list[1].score : 0;
            var qt = function (c) { return c ? (c.prefix ? c.prefix.text : c.form.text) : ""; };
            // "Wrong Turn" vs "Wrong Turn 2": too close to call, but the shorter one is the franchise - search that
            if (list[1] && best.score - second < 0.05) {
                var a = qt(best), b = qt(list[1]);
                if (a.indexOf(b + " ") === 0) { best = list[1]; second = list[2] ? list[2].score : 0; }
                else if (b.indexOf(a + " ") === 0) { second = list[2] ? list[2].score : 0; }
            }
            if (!best || best.score < 0.72 || best.score - second < 0.05) return null;
            var title = best.form.title;
            return { title: title, query: best.prefix ? titleCase(best.prefix.words) : title.name, score: +best.score.toFixed(3),
                     heard: heard, runnerUp: +second.toFixed(3) };
        }
        function titleCase(ws) { return ws.map(function (w) { return w.charAt(0).toUpperCase() + w.slice(1); }).join(" "); }

        /** nothing a title could be: only filler / hesitation words, or under two letters */
        function isNoise(text) {
            var ws = words(text);
            return !ws.length || ws.join("").length < 2 || ws.every(function (w) { return NOISE[w]; });
        }

        return { build: build, match: match, isNoise: isNoise, words: words,
                 phoneKey: function (s) { return phoneKey(dropArticle(words(s))); } };
    })();
    AuraFlix.voiceMatch = VoiceMatch;                  // tests / console

    function loadRecent() {
        try { var v = JSON.parse(global.localStorage.getItem(RECENT_KEY) || "[]"); return Array.isArray(v) ? v : []; }
        catch (e) { return []; }
    }
    function saveRecent(list) {
        try { global.localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX))); } catch (e) { /* storage off */ }
    }

    /** ctx: { client, bridge, nav, details } */
    function Search(ctx) {
        var self = this;
        this.ctx = ctx;
        this.root = doc.getElementById("search");
        this.field = doc.getElementById("search-field");
        this.input = doc.getElementById("search-input");
        this.status = doc.getElementById("search-status");
        this.results = doc.getElementById("search-results");
        this.query = "";
        this.abort = null;
        this.timer = null;
        this.keyboardOpen = false;
        this.mic = doc.getElementById("search-mic");
        this.voicePanel = doc.getElementById("voice-panel");
        this.voice = null;                  // {handle, before, text, done} while listening
        this.voiceInfo = null;
        this.voiceLang = voiceLang();
        this.heardPill = doc.getElementById("voice-heard");
        this.titles = null;                 // {key, at, list: [{name, type, year, id}]}
        this.titleIndex = null;
        this._titlesLoading = null;
        this._voiceEndedAt = 0;
        ctx.bridge.voiceInfo().then(function (info) {
            self.voiceInfo = info || { available: false };
            if (!self.voiceInfo.available) self.mic.classList.add("unavailable");
        }, function () { self.voiceInfo = { available: false }; });
        this.mic.addEventListener("click", function () { self.toggleVoice(); });

        this.field.addEventListener("click", function () { self._activateField(); });
        doc.getElementById("search-clear").addEventListener("click", function () { self.setQuery("", true); self._focusBar(); });
        this.input.addEventListener("input", function () { self._showHeard(null); self.setQuery(self.input.value); });   // desktop typing: live
        this.input.addEventListener("focus", function () { ctx.nav.focusElement(self.field, { scroll: false }); });
    }

    Search.prototype = {
        isOpen: function () { return !this.root.hidden; },

        /** opts.voice: start listening right away (Square on the home screen) instead of opening the keyboard. */
        open: function (originEl, opts) {
            var self = this;
            opts = opts || {};
            if (this.isOpen()) { if (opts.voice) this.startVoice(); return; }
            this.root.hidden = false;
            this.root.scrollTop = 0;
            requestAnimationFrame(function () { self.root.classList.add("open"); });
            this.ctx.nav.pushLayer({
                id: LAYER, root: this.root, scroller: this.root, vAlign: "nearest", homeRow: "s-bar",
                restoreTo: originEl || null,
                onActivate: function (el) {
                    if (el === self.field) { self._activateField(); return true; }
                    return false;
                },
                onSquare: function () { self.toggleVoice(); return true; },           // Square / X: talk
                onBack: function (nav) {
                    if (self.voice) { self.cancelVoice(); return true; }               // B while listening: cancel
                    var cur = nav.current();
                    if (cur && cur.rowId !== "s-bar") { self._focusBar(); return true; }   // results -> search bar
                    self.close();
                    return true;
                },
                onFocus: function (el) {
                    if (el === self.field && !self.ctx.bridge.native) self.input.focus({ preventScroll: true });
                    else if (doc.activeElement === self.input) self.input.blur();
                },
                onOptions: function (el) {                              // Options / Triangle / Y: + My List
                    var item = ui.itemOf(el);
                    if (!item) return;
                    if (self.ctx.onOptions) self.ctx.onOptions(item, el); else self.ctx.details.open(item, el);
                }
            });
            this._render(null);
            this._loadTitles();                                                   // background: for voice matching
            if (this.ctx.bridge.prepareVoice) this.ctx.bridge.prepareVoice(this.voiceLang);   // warm up: no mic yet
            if (opts.voice) {
                this.ctx.nav.focusElement(this.mic, { scroll: false });
                setTimeout(function () { if (self.isOpen()) self.startVoice(); }, 120);
                return;
            }
            // Entering Search = activating the search bar: the keyboard comes up right away (Netflix / PS5 style).
            if (this.ctx.bridge.native && !this.query) setTimeout(function () { if (self.isOpen() && !self.voice) self._openKeyboard(); }, 180);
        },

        close: function () {
            if (!this.isOpen()) return;
            if (this.voice) this.cancelVoice(true);
            this._showHeard(null);
            if (this.abort) this.abort.abort();
            clearTimeout(this.timer);
            this.root.classList.remove("open");
            this.root.hidden = true;
            this.results.replaceChildren();                // drop result posters from memory
            if (doc.activeElement === this.input) this.input.blur();
            if (this.ctx.nav.layer(LAYER)) this.ctx.nav.popLayer(LAYER);
        },

        // ------------------------------------------------------------------ query
        setQuery: function (text, immediate) {
            var self = this;
            var q = String(text || "");
            if (this.input.value !== q) this.input.value = q;
            this.field.classList.toggle("has-text", !!q);
            clearTimeout(this.timer);
            if (q.trim() === this.query.trim() && !immediate) return;
            this.query = q;
            if (immediate) this._run(q);
            else this.timer = setTimeout(function () { self._run(q); }, DEBOUNCE_MS);
        },

        _run: function (q) {
            var self = this;
            var term = q.trim();
            if (this.abort) this.abort.abort();
            if (!term) { this._render(null); return; }
            this.abort = new AbortController();
            var signal = this.abort.signal;
            this.status.textContent = "Searching…";
            this.root.classList.add("busy");
            this.ctx.client.search(term, { signal: signal }).then(function (res) {
                if (signal.aborted) return;
                self.root.classList.remove("busy");
                self._render(res);
            }, function (err) {
                if (err.kind === "aborted") return;
                self.root.classList.remove("busy");
                self.status.textContent = err.message;
            });
        },

        _remember: function (term) {
            term = String(term || "").trim();
            if (!term) return;
            var list = loadRecent().filter(function (t) { return t.toLowerCase() !== term.toLowerCase(); });
            list.unshift(term);
            saveRecent(list);
        },

        // ------------------------------------------------------------------ library titles (voice matching)
        /** Movie & show names of this user's library: memory, then localStorage (6 h), else one light Jellyfin query. */
        _loadTitles: function () {
            var self = this, client = this.ctx.client;
            if (!client || !client.getTitleIndex || !client.isAuthenticated || !client.isAuthenticated()) return Promise.resolve(null);
            var key = TITLES_KEY + ":" + client.serverUrl + ":" + client.userId;
            var fresh = function (c) { return c && c.key === key && Date.now() - c.at < TITLES_TTL_MS && Array.isArray(c.list); };
            if (fresh(this.titles)) return Promise.resolve(this.titles);
            if (this._titlesLoading) return this._titlesLoading;
            var cached = null;
            try { cached = JSON.parse(global.localStorage.getItem(TITLES_KEY) || "null"); } catch (e) { cached = null; }
            if (fresh(cached)) { this._setTitles(cached); return Promise.resolve(cached); }
            this._titlesLoading = client.getTitleIndex({ limit: TITLES_MAX }).then(function (list) {
                var c = { key: key, at: Date.now(), list: list };
                self._setTitles(c);
                try { global.localStorage.setItem(TITLES_KEY, JSON.stringify(c)); } catch (e) { /* full / off: memory only */ }
                return c;
            }, function (err) {
                self.ctx.bridge.log("voice titles: " + ((err && err.message) || err));
                if (cached && cached.key === key) self._setTitles(cached);            // stale beats nothing
                return null;
            }).then(function (c) { self._titlesLoading = null; return c; });
            return this._titlesLoading;
        },

        _setTitles: function (c) {
            this.titles = c;
            this.titleIndex = VoiceMatch.build(c.list);
            // AuraDeck turns these into a speech grammar, so Windows can recognise library titles as such
            var bridge = this.ctx.bridge;
            if (bridge.setVoiceHints) {
                var seen = {}, hints = [];
                c.list.forEach(function (t) {
                    var say = VoiceMatch.words(t.name).join(" ");
                    if (!say || say.length > 60 || seen[say]) return;
                    seen[say] = 1;
                    hints.push({ say: say, title: t.name });
                });
                bridge.setVoiceHints(hints, this.voiceLang);
            }
        },

        // ------------------------------------------------------------------ voice
        toggleVoice: function () {
            if (this.voice) this.finishVoice();
            else if (Date.now() - this._voiceEndedAt < REPEAT_GUARD_MS) return;   // meant "Done": it already finished
            else this.startVoice();
        },

        startVoice: function () {
            var self = this;
            if (this.voice || this.keyboardOpen) return;
            if (this.voiceInfo && !this.voiceInfo.available) {
                ui.toast(this.voiceInfo.reason || VOICE_ERRORS.unavailable, 5000);
                return;
            }
            var v = this.voice = { before: this.query, text: "", heard: false, done: false };
            this._showHeard(null);
            this._voiceUi("starting");
            this.status.textContent = "";
            v.handle = this.ctx.bridge.listen(this.voiceLang, function (ev) { self._onVoice(v, ev); });
            v.watchdog = setTimeout(function () {                                   // nothing at all came back
                if (self.voice === v && !v.heard && !v.listening) self._voiceError(v, "failed");
            }, 9000);
        },

        /** Square while listening: stop and search for what was heard so far. */
        finishVoice: function () {
            var v = this.voice;
            if (!v) return;
            var text = v.text;
            this._endVoice(v);
            if (v.handle) v.handle.stop();
            if (text) this._voiceSearch(text);
            else this.setQuery(v.before, true);
        },

        /** B while listening (or Search closing): stop and put the previous search back. */
        cancelVoice: function (silent) {
            var v = this.voice;
            if (!v) return;
            this._endVoice(v);
            if (v.handle) v.handle.stop();
            if (!silent) { this.setQuery(v.before, true); this.status.textContent = ""; }
        },

        _onVoice: function (v, ev) {
            if (this.voice !== v || v.done) return;
            switch (ev.phase) {
                case "starting":
                    this._voiceUi("starting");
                    break;
                case "listening":
                    v.listening = true;
                    this._voiceUi("listening");
                    break;
                case "level":
                    var lvl = Math.max(0, Math.min(1, (Number(ev.level) || 0) / 100));
                    this.mic.style.setProperty("--lvl", lvl.toFixed(2));
                    this.voicePanel.querySelector(".vp-orb").style.setProperty("--lvl", lvl.toFixed(2));
                    break;
                case "partial":
                    // the latest hypothesis REPLACES what is shown (one buffer, nothing appended)
                    var live = cleanVoice(ev.text);
                    if (!live) break;
                    v.heard = true;
                    this._voiceUi("listening", live);
                    if (VOICE_FILLER_ONLY.test(live)) break;                       // "search for ..." - not a title yet
                    v.text = live;
                    this.setQuery(live);                                            // live results while talking
                    break;
                case "final":
                    // first final phrase: stop listening now and decide what to search
                    this._endVoice(v);
                    if (v.handle) v.handle.stop();
                    this._voiceFinal(v, ev);
                    break;
                case "error":
                    if (v.text && ev.code !== "no_microphone" && !VoiceMatch.isNoise(v.text)) {   // keep what was heard
                        var keep = v.text;
                        this._endVoice(v);
                        this._voiceSearch(keep);
                    } else {
                        this._voiceError(v, ev.code);
                    }
                    break;
                case "end":
                    if (!v.done) {                                                  // ended without a result
                        if (v.text) { var t = v.text; this._endVoice(v); this._voiceSearch(t); }
                        else this._voiceError(v, "no_speech");
                    }
                    break;
            }
        },

        /**
         * A final phrase: clean it, drop noise, match it against the library, search.
         * ev: {text, confidence, lowConfidence, title (recognised through the library grammar), alternatives}
         */
        _voiceFinal: function (v, ev) {
            var conf = typeof ev.confidence === "number" ? ev.confidence : 1;
            var weak = !!ev.lowConfidence || conf < MIN_CONFIDENCE;
            var raw = cleanVoice(ev.text, true), text = cleanVoice(ev.text) || v.text;
            var verdict = null;
            if (ev.grammar === "titles" && weak) {                                  // noise squeezed into a title: not one
                this.ctx.bridge.log("voice: weak library-title guess " + JSON.stringify(ev.text || "") + " (" + conf.toFixed(2) + ") ignored");
                this._voiceError(v, "not_understood");
                return;
            }
            if (ev.title && !weak) {                                                // Windows heard a library title
                verdict = { query: String(ev.title), heard: text || raw, exact: true };
            } else {
                var tries = [raw, text].concat((ev.alternatives || []).map(function (a) { return cleanVoice(a); }));
                for (var i = 0; i < tries.length && !verdict; i++) {
                    if (!tries[i]) continue;
                    var m = VoiceMatch.match(this.titleIndex, tries[i]);
                    if (m) verdict = { query: m.query, heard: text || tries[i], exact: !!m.exact, score: m.score };
                }
            }
            this.ctx.bridge.log("voice: heard " + JSON.stringify(ev.text || "") + " (confidence " + conf.toFixed(2) +
                (weak ? ", low" : "") + ")" + (verdict ? " -> " + JSON.stringify(verdict.query) +
                (verdict.score ? " (match " + verdict.score + ")" : "") : ""));
            if (verdict) { this._voiceSearch(verdict.query, verdict.heard); return; }
            if (!text || weak || VoiceMatch.isNoise(text)) {                        // a cough, "and an", a noise burst
                if (v.text && !weak && !VoiceMatch.isNoise(v.text)) { this._voiceSearch(v.text); return; }
                this._voiceError(v, "not_understood");
                return;
            }
            this._voiceSearch(text);
        },

        /** heard: what was said, when the search is for a library title spelt differently -> the "Heard ... Showing" pill */
        _voiceSearch: function (text, heard) {
            var self = this;
            this.setQuery(text, true);                                              // instant Jellyfin search
            this._remember(text);
            this._showHeard(heard && VoiceMatch.words(heard).join(" ") !== VoiceMatch.words(text).join(" ") ? heard : null, text);
            this._afterResults(function () { if (self.isOpen() && !self.voice) self._focusResults(); });
        },

        _showHeard: function (heard, showing) {
            var pill = this.heardPill;
            if (!pill) return;
            if (!heard) { pill.hidden = true; pill.classList.remove("on"); return; }
            pill.replaceChildren(ui.el("span", "vh-label", "Heard:"), ui.el("q", "vh-heard", heard),
                                 ui.el("span", "vh-arrow", "\u2192"), ui.el("span", "vh-label", "Showing:"), ui.el("b", "vh-title", showing));
            pill.hidden = false;
            requestAnimationFrame(function () { pill.classList.add("on"); });
        },

        _voiceError: function (v, code) {
            var self = this;
            var msg = VOICE_ERRORS[code] || VOICE_ERRORS.failed;
            this._endVoice(v);
            ui.toast(msg, code === "no_microphone" || code === "no_recognizer" ? 8000 : 4000);
            this.ctx.bridge.log("voice search: " + (code || "failed"));
            if (this.query !== v.before) {                                          // partial text searched: undo it
                this.setQuery(v.before, true);
                this._afterResults(function () { if (!self.voice) self.status.textContent = msg; });
            } else {
                this.status.textContent = msg;
            }
        },

        _endVoice: function (v) {
            if (!v.done) this._voiceEndedAt = Date.now();
            var rewarm = !v.done && this.ctx.bridge.prepareVoice, self = this;
            v.done = true;
            if (rewarm) setTimeout(function () { if (self.isOpen() && !self.voice) self.ctx.bridge.prepareVoice(self.voiceLang); }, 600);
            clearTimeout(v.watchdog);
            if (this.voice === v) this.voice = null;
            this._voiceUi(null);
        },

        _voiceUi: function (phase, transcript) {
            var on = !!phase;
            this.mic.classList.toggle("listening", on);
            this.field.classList.toggle("listening", on);
            this.mic.setAttribute("aria-pressed", on ? "true" : "false");
            var panel = this.voicePanel;
            if (on) {
                panel.hidden = false;
                panel.classList.toggle("starting", phase === "starting");
                requestAnimationFrame(function () { panel.classList.add("on"); });
                doc.getElementById("vp-title").textContent = phase === "starting" ? "Starting microphone\u2026" : "Listening\u2026";
                var tr = doc.getElementById("vp-transcript");
                tr.textContent = transcript ? "\u201c" + transcript + "\u201d" : "Say a movie or show";
                tr.classList.toggle("heard", !!transcript);
                if (!transcript && phase === "listening") this.input.placeholder = "Listening\u2026";
            } else {
                panel.classList.remove("on", "starting");
                this.mic.style.setProperty("--lvl", "0");
                this.input.placeholder = "Search movies & shows";
                setTimeout(function () { if (!panel.classList.contains("on")) panel.hidden = true; }, 260);
            }
        },

        // ------------------------------------------------------------------ keyboard
        _activateField: function () {
            if (this.ctx.bridge.native) this._openKeyboard();
            else if (doc.activeElement !== this.input) this.input.focus();
            else if (this.query.trim()) this._focusResults();                // Enter in the box: on to the results
        },

        _openKeyboard: function () {
            var self = this;
            if (this.keyboardOpen) return;
            if (this.voice) this.cancelVoice(true);
            this.keyboardOpen = true;
            var before = this.query;
            this.field.classList.add("typing");
            this.ctx.nav.enabled = false;                                     // the keyboard dialog owns the pad meanwhile
            this._showHeard(null);
            this.ctx.bridge.askTextLive("Search movies & shows", this.query, function (live) {
                self.setQuery(live);                                          // live results behind the keyboard
            }).then(function (r) {
                self.keyboardOpen = false;
                self.ctx.nav.enabled = true;
                self.field.classList.remove("typing");
                if (!self.isOpen()) return;
                if (!r.ok) { self.setQuery(before, true); return; }           // Cancel: back to the previous search
                self.setQuery(r.text, true);
                self._remember(r.text);
                self._afterResults(function () { self._focusResults(); });
            });
        },

        _afterResults: function (fn) {
            var self = this, tries = 0;
            (function wait() {                                                // the final query may still be in flight
                if (!self.root.classList.contains("busy") || ++tries > 40) fn();
                else setTimeout(wait, 100);
            })();
        },

        _focusBar: function () { this.ctx.nav.focusRow("s-bar", { column: 0 }); },

        _focusResults: function () {
            var nav = this.ctx.nav;
            if (!nav.focusRow("s-movies") && !nav.focusRow("s-shows")) this._focusBar();
        },

        // ------------------------------------------------------------------ results
        _render: function (res) {
            var self = this;
            var client = this.ctx.client;
            var host = this.results;
            host.replaceChildren();
            if (!res) {                                                       // no query: recent searches
                var recent = loadRecent();
                this.status.textContent = recent.length ? "" : "Find movies and shows in your Jellyfin library.";
                if (recent.length) {
                    host.appendChild(ui.el("h2", "rail-title search-section", "Recent searches"));
                    var chips = ui.el("div", "search-chips");
                    chips.dataset.navRow = "s-recent";
                    chips.dataset.navScroll = "";
                    recent.forEach(function (term, i) {
                        var chip = ui.el("button", "season-pill search-chip", term);
                        chip.type = "button";
                        chip.tabIndex = -1;
                        chip.dataset.navCol = String(i);
                        chip.dataset.navKey = "recent:" + term;
                        chip.addEventListener("click", function () {
                            self._showHeard(null);
                            self.setQuery(term, true);
                            self._remember(term);
                            self._afterResults(function () { self._focusResults(); });
                        });
                        chips.appendChild(chip);
                    });
                    host.appendChild(chips);
                }
                this.ctx.nav.refresh();
                return;
            }
            var total = res.movies.length + res.shows.length;
            this.status.textContent = total ? total + (total === 1 ? " result" : " results") + " for “" + res.term + "”"
                : "No movies or shows match “" + res.term + "”.";
            var open = function (item, card) { self.ctx.details.open(item, card); };
            [["s-movies", "Movies", res.movies], ["s-shows", "TV Shows", res.shows]].forEach(function (spec) {
                if (!spec[2].length) return;
                var rail = ui.createRail(host, { id: spec[0], title: spec[1], subtitle: String(spec[2].length), kind: "poster" });
                rail.el.classList.add("rail-flush");
                rail.fill(spec[2], client, open);
            });
            this.ctx.nav.refresh();
        }
    };

    AuraFlix.Search = Search;
})(window);
