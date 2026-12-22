(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["player"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * AuraFlix - Play / Resume (Phase 4).
 *
 *   1. resolve what to play (a series or season plays its Next Up / first episode)
 *   2. fresh item (exact resume point) + PlaybackInfo (media source, PlaySessionId, subtitle delivery URLs)
 *   3. direct stream URL of the ORIGINAL file (static=true: no transcoding, every codec reaches the player as-is)
 *   4. hand it to AuraDeck's Python side, which runs MPV / VLC and reports progress to Jellyfin itself
 *   5. a "now playing" layer covers AuraFlix until the player closes, then the home screen refreshes in place
 *
 * In a desktop browser (dev bridge) playback is simulated and the reports are sent from here instead.
 *
 * Up Next (Phase 5): while an episode plays, the next one is prepared (PlaybackInfo, credits position) and handed to
 * AuraDeck (setUpNext). MPV counts down over the credits on its own OSD and rolls straight into it ("next" state).
 * When that cannot happen in the player (VLC, or the episode ended before the credits countdown), the same countdown
 * runs here as a full-screen card: A plays the next episode, B goes back to the series' details.
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var ui = AuraFlix.ui;
    var doc = global.document;
    var LAYER = "player";

    var STATUS = {
        preparing: "Preparing…",
        launching: "Starting the player…",
        playing: "Playing",
        paused: "Paused",
        upnext: "Up next in a moment",
        stillwatching: "Paused \u00b7 Are you still watching?"
    };
    var UPNEXT_LAYER = "upnext";
    var STILL_LAYER = "stillwatching";

    /** What crosses the bridge: no private "_" fields (the full item stays on this side). */
    function wire(payload) {
        var out = {};
        Object.keys(payload).forEach(function (k) { if (k.charAt(0) !== "_") out[k] = payload[k]; });
        return out;
    }

    function subtitleFormat(stream) {
        var c = String(stream.Codec || "").toLowerCase();
        if (c === "subrip") return "srt";
        if (c === "webvtt") return "vtt";
        return c || "srt";
    }

    /**
     * ctx: { client, bridge, nav, onEnded(item, result), onUpNextCancelled(episode), upNextSeconds,
     *        stillWatching() -> {enabled, episodes, minutes, timeoutSeconds}, onStillWatchingNever() }
     */
    function Player(ctx) {
        this.ctx = ctx;
        this.busy = false;
        this.item = null;
        this.payload = null;
        this.upNext = null;                 // prepared payload of the following episode
        this._upNextFor = null;             // item id it was prepared for
        this._countdown = null;
        this._autoCount = 0;                // in-page countdown: episodes in a row that started on their own
        this._still = null;
        this.root = doc.getElementById("player-overlay");
        var self = this;
        ctx.bridge.onPlaybackState(function (st) { self._onState(st); });
        doc.getElementById("btn-stop-playback").addEventListener("click", function () { self.stop(); });
        doc.getElementById("btn-upnext-play").addEventListener("click", function () { self._countdownPlay(); });
        doc.getElementById("btn-upnext-back").addEventListener("click", function () { self._countdownCancel(); });
        doc.getElementById("sw-continue").addEventListener("click", function () { self._stillAnswer("continue"); });
        doc.getElementById("sw-later").addEventListener("click", function () { self._stillAnswer("later"); });
        doc.getElementById("sw-never").addEventListener("click", function () { self._stillAnswer("never"); });
    }

    Player.prototype = {
        // ------------------------------------------------------------------ play
        play: function (item, opts) {
            var self = this;
            opts = opts || {};
            if (this.busy) { ui.toast("Already starting something — one moment."); return Promise.resolve(false); }
            this._clearBlocked();
            this.busy = true;
            this._autoCount = opts.auto ? this._autoCount + 1 : 0;      // pressing Play yourself starts the count again
            this._show(item, "preparing");
            return this._resolve(item).then(function (playable) {
                if (!playable) throw new Error("Nothing to play here yet.");
                var gate = self.ctx.parental ? self.ctx.parental.allow(playable) : Promise.resolve(true);
                return gate.then(function (ok) {                           // Parental Controls: PIN before a locked title
                    if (!ok) { var no = new Error("PIN required"); no.code = "pin_cancelled"; throw no; }
                    return self._prepare(playable, opts);
                });
            }).then(function (payload) {
                self.payload = payload;
                self.upNext = null;
                // always sent, also when off: MPV asks after 3 auto episodes / 2 h idle unless told enabled: false
                if (self.ctx.stillWatching) payload.stillWatching = self.ctx.stillWatching();
                return self.ctx.bridge.play(wire(payload)).then(function (res) {
                    if (!res || !res.ok) {
                        var err = new Error((res && res.message) || "The player could not be started.");
                        err.code = res && res.error;
                        err.info = res;
                        throw err;
                    }
                    self.ctx.bridge.log("playing " + payload.itemId + " with " + res.player);
                    self._prepareUpNext(payload);
                    return true;
                });
            }).catch(function (err) {
                self.busy = false;
                if (err.code === "pin_cancelled") { self._hide(); return false; }   // Circle on the PIN pad: just back
                if (err.code === "blocked" && err.info) {                // Windows refused to run the player: say so and stay
                    self._showBlocked(err.info);
                    return false;
                }
                self._hide();
                ui.toast(err.code === "no_player" ? "No video player found. " + err.message : err.message, 6000);
                return false;
            });
        },

        /** The player overlay becomes an explanation (Windows Application Control / Smart App Control / antivirus
         *  blocked mpv.exe) that stays until OK or Back - instead of a toast that disappears behind the menu. */
        _showBlocked: function (info) {
            var root = this.root;
            if (root.hidden && this.item) this._show(this.item, "preparing");     // normally still open from "Preparing"
            this._error = true;
            this._handoff(false);
            doc.documentElement.classList.remove("player-handoff");
            root.classList.add("np-error");
            this._setStatus("Could not start the player");
            doc.getElementById("np-title").textContent = info.title || "Windows blocked the video player";
            doc.getElementById("np-sub").textContent = info.message || "";
            var list = doc.getElementById("np-steps");
            list.textContent = "";
            (info.steps || []).forEach(function (step) {
                var li = doc.createElement("li");
                li.textContent = step;
                list.appendChild(li);
            });
            list.hidden = !(info.steps && info.steps.length);
            var btn = doc.getElementById("btn-stop-playback");
            btn.textContent = "OK";
            try { this.ctx.nav.focusElement(btn, { scroll: false }); } catch (e) { try { btn.focus(); } catch (e2) {} }
        },

        _clearBlocked: function () {
            if (!this._error) return;
            this._error = false;
            this.root.classList.remove("np-error");
            var list = doc.getElementById("np-steps");
            list.textContent = "";
            list.hidden = true;
            doc.getElementById("btn-stop-playback").textContent = "Stop Playback";
        },

        stop: function () {
            if (this._error) {                                         // OK / Back on the "blocked" explanation
                this._clearBlocked();
                this._hide();
                return;
            }
            if (!this.busy) return;
            this._setStatus("Stopping…");
            this.ctx.bridge.stopPlayback();
        },

        /** Series / season -> the episode to play. */
        _resolve: function (item) {
            var client = this.ctx.client;
            if (item.Type === "Series" || item.Type === "Season") {
                var seriesId = item.Type === "Series" ? item.Id : item.SeriesId;
                return client.getNextUp({ seriesId: seriesId, limit: 1, enableResumable: true }).then(function (list) {
                    if (list[0] && (item.Type === "Series" || list[0].SeasonId === item.Id)) return list[0];
                    return client.getItems({ parentId: item.Id, includeItemTypes: "Episode", recursive: true,
                        sortBy: "ParentIndexNumber,IndexNumber,SortName", sortOrder: "Ascending", limit: 1 })
                        .then(function (r) { return (r.Items || [])[0] || null; });
                });
            }
            if (item.Type === "BoxSet" || item.Type === "CollectionFolder" || item.Type === "Folder") return Promise.resolve(null);
            return Promise.resolve(item);
        },

        _prepare: function (item, opts) {
            var client = this.ctx.client;
            return client.getItem(item.Id).then(function (fresh) {
                var ud = fresh.UserData || {};
                var startTicks = opts.fromStart || ud.Played ? 0 : (ud.PlaybackPositionTicks || 0);
                // Media Segments: the Intro gives MPV its Skip Intro button; the Outro start is where an episode's Up Next
                // countdown begins (the end of an episode is Up Next's job - no Skip Credits)
                var segsP = (fresh.Type === "Episode" || fresh.Type === "Movie") ? client.getMediaSegments(fresh).catch(function () { return []; }) : Promise.resolve([]);
                var creditsP = fresh.Type === "Episode" ? segsP.then(function (segs) { return client.getCreditsTicks(fresh, segs); }).catch(function () { return 0; }) : Promise.resolve(0);
                return Promise.all([client.getPlaybackInfo(fresh.Id, { startTicks: startTicks }), creditsP, segsP]).then(function (both) {
                    var info = both[0], creditsTicks = both[1], segments = both[2] || [];
                    if (info.ErrorCode) throw new Error("Jellyfin refused playback (" + info.ErrorCode + ").");
                    var sources = info.MediaSources || [];
                    if (!sources.length) throw new Error("This title has no playable file.");
                    var src = sources[0];
                    var streamUrl = src.IsRemote && /^https?:\/\//i.test(src.Path || "")
                        ? src.Path                                                    // .strm / remote source: play it directly
                        : client.directStreamUrl(fresh.Id, src.Id, info.PlaySessionId);
                    var subs = (src.MediaStreams || []).filter(function (s) {
                        return s.Type === "Subtitle" && s.IsExternal && s.IsTextSubtitleStream !== false;
                    }).map(function (s) {
                        var url = s.DeliveryUrl ? client.serverUrl + s.DeliveryUrl
                            : client.serverUrl + "/Videos/" + fresh.Id + "/" + src.Id + "/Subtitles/" + s.Index + "/0/Stream." + subtitleFormat(s);
                        if (!/[?&](api_key|ApiKey)=/.test(url)) url += (url.indexOf("?") < 0 ? "?" : "&") + "ApiKey=" + encodeURIComponent(client.accessToken);
                        return { url: url, title: s.DisplayTitle || s.Title || "", lang: s.Language || "" };
                    });
                    var cfg = (client.user && client.user.Configuration) || {};
                    return {
                        itemId: fresh.Id,
                        mediaSourceId: src.Id,
                        playSessionId: info.PlaySessionId || "",
                        streamUrl: streamUrl,
                        container: src.Container || "",
                        title: fresh.Type === "Episode" ? (fresh.SeriesName || fresh.Name) : fresh.Name,
                        subtitle: fresh.Type === "Episode" ? ui.fmt.episodeLabel(fresh) : (fresh.ProductionYear ? String(fresh.ProductionYear) : ""),
                        type: fresh.Type,
                        startTicks: startTicks,
                        runtimeTicks: src.RunTimeTicks || fresh.RunTimeTicks || 0,
                        creditsTicks: creditsTicks || 0,
                        segments: segments.filter(function (x) { return x.type === "Intro"; }),   // Skip Intro only
                        episodeCode: fresh.Type === "Episode" ? ui.fmt.episodeCode(fresh) : "",
                        episodeTitle: fresh.Type === "Episode" ? ui.fmt.episodeTitle(fresh) : "",
                        thumbUrl: client.landscapeUrl(fresh, { maxWidth: 640, quality: 85 }) || "",
                        externalSubs: subs,
                        // Jellyfin's own track names, in file order: the player HUD uses them when they line up with MPV's
                        audioTitles: (src.MediaStreams || []).filter(function (m) { return m.Type === "Audio" && !m.IsExternal; })
                            .map(function (m) { return m.DisplayTitle || m.Title || ""; }),
                        subtitleTitles: (src.MediaStreams || []).filter(function (m) { return m.Type === "Subtitle" && !m.IsExternal; })
                            .map(function (m) { return m.DisplayTitle || m.Title || ""; }),
                        audioLang: cfg.AudioLanguagePreference || "",
                        subLang: cfg.SubtitleLanguagePreference || "",
                        subMode: cfg.SubtitleMode || "",
                        _item: fresh
                    };
                });
            });
        },

        // ------------------------------------------------------------------ state from AuraDeck
        _onState: function (st) {
            if (!st || !st.state) return;
            if (st.state === "next") { this._onNext(st); return; }
            if (this.payload && st.itemId && st.itemId !== this.payload.itemId) return;
            var p = this.payload;
            if (st.state === "upnext") {
                var nx = this.upNext;
                this._setStatus(nx ? "Up next: " + nx.subtitle : STATUS.upnext);
                return;
            }
            if (st.state === "stillwatching") {
                if (st.phase === "open") this._setStatus(STATUS.stillwatching);
                if (st.phase === "answered" && st.choice === "never" && this.ctx.onStillWatchingNever) this.ctx.onStillWatchingNever();
                return;
            }
            if (st.state === "launching" || st.state === "playing" || st.state === "paused") {
                this._setStatus(STATUS[st.state] + (st.player && st.player !== "sim" ? " in " + st.player.toUpperCase() : ""));
                if (st.positionTicks !== undefined && p && p.runtimeTicks) this._setProgress(st.positionTicks / p.runtimeTicks);
                doc.documentElement.classList.toggle("is-playing", st.state !== "launching");
                this._handoff(st.state === "launching");                          // black -> MPV's black window
                if (!this.ctx.bridge.native && p && st.state === "playing" && !p._reportedStart) {     // dev: report from here
                    p._reportedStart = true;
                    this.ctx.client.reportPlaybackStart({ itemId: p.itemId, mediaSourceId: p.mediaSourceId, playSessionId: p.playSessionId, positionTicks: st.positionTicks || 0 }).catch(function () {});
                }
                return;
            }
            if (st.state === "ended" || st.state === "error") {
                var self = this;
                var item = p ? p._item : null;
                var upNext = this.upNext && this._upNextFor === (p && p.itemId) ? this.upNext : null;
                var pending = this._upNextPromise;
                if (!upNext && st.reachedEnd && pending && p && pending.forId === p.itemId && !pending.waited) {
                    // a very short episode ended before its successor was ready: give the lookup a moment
                    pending.waited = true;
                    var timeout = new Promise(function (r) { setTimeout(r, 4000); });
                    Promise.race([pending, timeout]).then(function () { self._onState(st); });
                    return;
                }
                var done = function () {
                    self.busy = false;
                    self.payload = null;
                    self.upNext = null;
                    doc.documentElement.classList.remove("is-playing");
                    self._hide();
                    if (st.state === "error") ui.toast("Playback failed: " + (st.message || "the player closed unexpectedly"), 7000);
                    if (item) self.ctx.onEnded(item, st);
                    if (st.state !== "ended" || !item) return;
                    if (st.stillWatchingTimeout) {                                    // nobody answered: details, PC may sleep
                        ui.toast("Playback stopped \u2014 nobody answered \u201cAre you still watching?\u201d", 6000);
                        self.ctx.onUpNextCancelled(item);
                        return;
                    }
                    if (st.upNextCancelled) self.ctx.onUpNextCancelled(item);          // B over the credits: series details
                    else if (st.reachedEnd && upNext) self._showCountdown(upNext);      // the player could not chain it
                    else if (st.reachedEnd) ui.toast("Finished — marked as watched");
                };
                if (!this.ctx.bridge.native && p && p._reportedStart) {
                    this.ctx.client.reportPlaybackStopped({ itemId: p.itemId, mediaSourceId: p.mediaSourceId, playSessionId: p.playSessionId,
                        positionTicks: st.positionTicks || 0 }).catch(function () {}).then(done);
                } else {
                    done();
                }
            }
        },

        // ------------------------------------------------------------------ Up Next
        _prepareUpNext: function (payload) {
            var self = this;
            if (payload.type !== "Episode" || !payload._item) return;
            var forId = payload.itemId;
            var parental = this.ctx.parental;
            this._upNextPromise = this.ctx.client.getNextEpisode(payload._item).then(function (next) {
                if (!next || !self.payload || self.payload.itemId !== forId) return null;
                if (!parental) return self._prepare(next, { fromStart: false });
                return parental.blocks(next).then(function (locked) {     // never roll into a PIN-locked episode
                    if (locked) { self.ctx.bridge.log("up next skipped: needs the parental PIN"); return null; }
                    return self._prepare(next, { fromStart: false });
                });
            }).then(function (up) {
                if (!up || !self.payload || self.payload.itemId !== forId) return;
                self.upNext = up;
                self._upNextFor = forId;
                if (self.ctx.bridge.setUpNext) self.ctx.bridge.setUpNext(wire(up));
                self.ctx.bridge.log("up next ready: " + up.title + " " + up.subtitle);
            }).catch(function (err) {
                self.ctx.bridge.log("up next unavailable: " + (err && err.message));
            });
            this._upNextPromise.forId = forId;
        },

        /** MPV rolled into the prepared episode. */
        _onNext: function (st) {
            var up = this.upNext;
            if (!up || up.itemId !== st.itemId) return;
            var prev = this.payload;
            this.payload = up;
            this.upNext = null;
            this.item = up._item;
            doc.getElementById("np-title").textContent = up.title;
            doc.getElementById("np-sub").textContent = up.subtitle;
            this._setStatus(STATUS.playing);
            this._setProgress(up.runtimeTicks ? up.startTicks / up.runtimeTicks : 0);
            if (!this.ctx.bridge.native && prev && prev._reportedStart) {         // dev: Python does this in AuraDeck
                this.ctx.client.reportPlaybackStopped({ itemId: prev.itemId, mediaSourceId: prev.mediaSourceId,
                    playSessionId: prev.playSessionId, positionTicks: prev.runtimeTicks }).catch(function () {});
            }
            if (prev && prev._item && this.ctx.onEnded) this.ctx.onEnded(prev._item, { state: "ended", reachedEnd: true, chain: [prev.itemId] });
            this._prepareUpNext(up);                                   // keep the binge going
        },

        /** In-page countdown (VLC, or when the player ended before it could chain). */
        _showCountdown: function (up) {
            var self = this;
            var item = up._item;
            var root = doc.getElementById("upnext");
            var client = this.ctx.client;
            var total = this.ctx.upNextSeconds || 10;
            doc.getElementById("un-series").textContent = up.title;
            doc.getElementById("un-title").textContent = up.subtitle;                     // "S2:E17 · Title", cleaned
            var art = item ? (client.imageUrl(item, "Backdrop", { maxWidth: 1280 }) || client.landscapeUrl(item, { maxWidth: 1280 }) || "") : "";
            doc.getElementById("un-art").style.backgroundImage = art ? 'url("' + art.replace(/"/g, "%22") + '")' : "none";
            var thumb = doc.getElementById("un-thumb");
            thumb.classList.remove("loaded");
            thumb.onload = function () { thumb.classList.add("loaded"); };
            thumb.onerror = function () { thumb.removeAttribute("src"); };
            if (up.thumbUrl) thumb.src = up.thumbUrl; else thumb.removeAttribute("src");
            root.hidden = false;
            requestAnimationFrame(function () { root.classList.add("open"); });
            this.ctx.nav.pushLayer({
                id: UPNEXT_LAYER, root: root,
                onBack: function () { self._countdownCancel(); return true; },
                onOptions: function () {}
            });
            var bar = doc.getElementById("un-bar");
            var num = doc.getElementById("un-count");
            var started = Date.now();
            this._countdown = { up: up, timer: null };
            (function tick() {
                if (!self._countdown) return;
                var left = Math.max(0, total - (Date.now() - started) / 1000);
                num.textContent = String(Math.ceil(left));
                bar.style.width = (100 * (1 - left / total)).toFixed(2) + "%";
                if (left <= 0) { self._countdownPlay(true); return; }
                self._countdown.timer = setTimeout(tick, 100);
            })();
        },

        _closeCountdown: function () {
            var cd = this._countdown;
            if (!cd) return null;
            clearTimeout(cd.timer);
            this._countdown = null;
            var root = doc.getElementById("upnext");
            root.classList.remove("open");
            root.hidden = true;
            doc.getElementById("un-art").style.backgroundImage = "none";
            doc.getElementById("un-thumb").removeAttribute("src");
            if (this.ctx.nav.layer(UPNEXT_LAYER)) this.ctx.nav.popLayer(UPNEXT_LAYER);
            return cd.up;
        },

        /** auto: the countdown ran out on its own (counts towards "Are you still watching?"). */
        _countdownPlay: function (auto) {
            var up = this._closeCountdown();
            if (!up || !up._item) return;
            var sw = this._stillConfig();
            if (auto && sw && this._autoCount + 1 >= sw.episodes) { this._stillAsk(up, sw); return; }
            this.play(up._item, { fromStart: false, auto: !!auto });
        },

        // ------------------------------------------------------------------ "Are you still watching?" (in-page: VLC / dev)
        _stillConfig: function () {
            var sw = this.ctx.stillWatching ? this.ctx.stillWatching() : null;
            return sw && sw.enabled ? sw : null;
        },

        _stillAsk: function (up, sw) {
            var self = this;
            var root = doc.getElementById("stillwatching");
            var item = up._item;
            doc.getElementById("sw-title").textContent = "Are you still watching " + (up.title || "this") + "?";
            doc.getElementById("sw-why").textContent = (this._autoCount + 1) + " episodes would have played in a row.";
            var art = item ? (this.ctx.client.imageUrl(item, "Backdrop", { maxWidth: 1280 }) || "") : "";
            doc.getElementById("sw-art").style.backgroundImage = art ? 'url("' + art.replace(/"/g, "%22") + '")' : "none";
            root.hidden = false;
            requestAnimationFrame(function () { root.classList.add("open"); });
            this.ctx.nav.pushLayer({ id: STILL_LAYER, root: root, homeRow: "sw-actions",
                onBack: function () { self._stillAnswer("continue"); return true; }, onOptions: function () {} });
            var until = Date.now() + (sw.timeoutSeconds || 300) * 1000;
            var stop = doc.getElementById("sw-stop");
            this._still = { up: up, timer: null };
            (function tick() {
                if (!self._still) return;
                var left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
                stop.textContent = "Back to the details in " + Math.floor(left / 60) + ":" + ("0" + left % 60).slice(-2) + " if nobody answers";
                if (left <= 0) {
                    var u = self._stillClose();
                    ui.toast("Stopped \u2014 nobody answered \u201cAre you still watching?\u201d", 6000);
                    if (u && u._item) self.ctx.onUpNextCancelled(u._item);
                    return;
                }
                self._still.timer = setTimeout(tick, 500);
            })();
        },

        _stillClose: function () {
            var st = this._still;
            if (!st) return null;
            clearTimeout(st.timer);
            this._still = null;
            var root = doc.getElementById("stillwatching");
            root.classList.remove("open");
            root.hidden = true;
            doc.getElementById("sw-art").style.backgroundImage = "none";
            if (this.ctx.nav.layer(STILL_LAYER)) this.ctx.nav.popLayer(STILL_LAYER);
            return st.up;
        },

        _stillAnswer: function (choice) {
            var up = this._stillClose();
            if (choice === "never" && this.ctx.onStillWatchingNever) this.ctx.onStillWatchingNever();
            if (choice === "later") ui.toast("We'll ask again after 3 more episodes or 2 hours");
            if (up && up._item) this.play(up._item, { fromStart: false });          // an answer = someone is there: count from 0
        },

        _countdownCancel: function () {
            var up = this._closeCountdown();
            if (up && up._item) this.ctx.onUpNextCancelled(up._item);
        },

        /** Everything off, for leaving AuraFlix. */
        teardown: function () {
            this._closeCountdown();
            this._stillClose();
            if (this.busy) this.ctx.bridge.stopPlayback();
            this.upNext = this.payload = null;
        },

        // ------------------------------------------------------------------ overlay (its own nav layer)
        _show: function (item, status) {
            var self = this;
            var client = this.ctx.client;
            var root = this.root;
            this.item = item;
            doc.getElementById("np-title").textContent = ui.fmt.displayTitle(item);
            doc.getElementById("np-sub").textContent = item.Type === "Episode" ? ui.fmt.episodeLabel(item) : (item.ProductionYear || "");
            var art = client.imageUrl(item, "Backdrop", { maxWidth: 1280, quality: 70 }) || client.landscapeUrl(item, { maxWidth: 1280 });
            doc.getElementById("np-art").style.backgroundImage = art ? 'url("' + art.replace(/"/g, "%22") + '")' : "none";
            this._setProgress(ui.fmt.progressPct(item) / 100);
            this._setStatus(STATUS[status]);
            root.hidden = false;
            requestAnimationFrame(function () { root.classList.add("open"); });
            if (!this.ctx.nav.layer(LAYER)) {
                this.ctx.nav.pushLayer({
                    id: LAYER, root: root,
                    onBack: function () { self.stop(); return true; },          // B = stop (only reachable when AuraDeck has the focus)
                    onOptions: function () {}
                });
            }
        },

        _handoff: function (on) {
            this.root.classList.toggle("handoff", !!on);
            doc.documentElement.classList.toggle("player-handoff", !!on || doc.documentElement.classList.contains("is-playing"));
        },

        _hide: function () {
            var root = this.root;
            this._handoff(false);
            doc.documentElement.classList.remove("player-handoff");
            root.classList.remove("open");
            root.hidden = true;
            doc.getElementById("np-art").style.backgroundImage = "none";
            if (this.ctx.nav.layer(LAYER)) this.ctx.nav.popLayer(LAYER);
        },

        _setStatus: function (text) { doc.getElementById("np-status").textContent = text; },

        _setProgress: function (frac) {
            var f = Math.max(0, Math.min(1, frac || 0));
            doc.getElementById("np-progress").style.width = (f * 100).toFixed(1) + "%";
            doc.getElementById("np-progress").parentNode.hidden = f <= 0;
        }
    };

    AuraFlix.Player = Player;
})(window);
