(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["details"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * AuraFlix - details screen (opened with A on a poster, Triangle on any title, or the hero's Details button).
 * It is its own navigation layer: B closes it (or goes back to the previous title after "More Like This"),
 * and focus returns to the card that opened it.
 *
 * Rows: actions (Play / Resume, Start Over, Mark Watched) -> seasons -> episodes -> More Like This
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var ui = AuraFlix.ui;
    var doc = global.document;
    var el = ui.el;
    var LAYER = "details";
    var SEASON_DEBOUNCE_MS = 280;

    var ICONS = {
        play: '<svg viewBox="0 0 24 24"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l10.6-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>',
        restart: '<svg viewBox="0 0 24 24"><path d="M12 5V2L7 6l5 4V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7z"/></svg>',
        check: '<svg viewBox="0 0 24 24"><path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>',
        plus: '<svg viewBox="0 0 24 24"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>',
        film: '<svg viewBox="0 0 24 24"><path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm0 2v2h2V6H4zm14 0v2h2V6h-2zM4 10v4h2v-4H4zm14 0v4h2v-4h-2zM4 16v2h2v-2H4zm14 0v2h2v-2h-2zM10 8.5v7l5.5-3.5z"/></svg>',
        eye: '<svg viewBox="0 0 24 24"><path d="M12 5C6.5 5 2.7 9.1 1.5 12c1.2 2.9 5 7 10.5 7s9.3-4.1 10.5-7C21.3 9.1 17.5 5 12 5zm0 11.5a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9zm0-2.3a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z"/></svg>'
    };

    function button(cls, icon, label, col) {
        var b = el("button", "btn " + cls);
        b.type = "button";
        b.tabIndex = -1;
        b.dataset.navCol = String(col);
        b.innerHTML = icon;                                   // static icon markup only
        b.appendChild(doc.createTextNode(label));
        return b;
    }

    // ------------------------------------------------------------------ trailers
    // The server lists YouTube trailers for most titles (RemoteTrailers). They play in YouTube's own embedded player
    // (the privacy-enhanced youtube-nocookie.com one), fullscreen over the details, driven through its postMessage
    // interface: no YouTube script runs in this page. Trailers stored on the server (local trailers) play in mpv.
    var YT = "https://www.youtube-nocookie.com";
    var TRAILER_LAYER = "trailer";
    var TRAILER_LOAD_MS = 15000;

    function youTubeId(url) {
        try {
            var u = new URL(url), host = u.hostname.replace(/^(www\.|m\.)/, ""), id = null;
            if (host === "youtu.be") id = u.pathname.slice(1);
            else if (host === "youtube.com" || host === "youtube-nocookie.com") {
                id = u.searchParams.get("v") || (u.pathname.match(/^\/(?:embed|shorts)\/([^/?#]+)/) || [])[1];
            }
            return id && /^[\w-]{11}$/.test(id) ? id : null;
        } catch (e) { return null; }
    }

    function trailerIds(item) {
        var ids = [];
        (item.RemoteTrailers || []).forEach(function (t) {
            var id = youTubeId(t && t.Url);
            if (id && ids.indexOf(id) < 0) ids.push(id);
        });
        return ids;
    }

    function Trailer(nav) {
        this.nav = nav;
        this.root = null;
        this.onMessage = null;
    }

    Trailer.prototype = {
        isOpen: function () { return !!this.root; },

        /** ids: YouTube video ids, best first; one that refuses to play (embedding off, removed) moves on to the next. */
        play: function (title, ids) {
            var self = this;
            if (this.isOpen() || !ids.length) return;
            var root = this.root = el("section", "trailer");
            var frame = el("iframe", "trailer-frame");
            frame.tabIndex = -1;
            frame.title = "Trailer";
            frame.setAttribute("allow", "autoplay; encrypted-media");
            frame.referrerPolicy = "strict-origin-when-cross-origin";     // YouTube refuses embeds that send no referrer
            var bar = el("div", "trailer-bar");
            bar.appendChild(el("div", "trailer-title", title + " \u00b7 Trailer"));
            this.msg = el("div", "trailer-msg", "Loading trailer\u2026");
            root.replaceChildren(frame, this.msg, bar);
            root.addEventListener("click", function () { self._toggle(); });
            doc.body.appendChild(root);
            requestAnimationFrame(function () { root.classList.add("open"); });

            this.frame = frame;
            this.ids = ids.slice();
            this.state = -1;
            this.time = 0;
            this.duration = 0;
            this.onMessage = function (e) { self._message(e); };
            global.addEventListener("message", this.onMessage);
            frame.addEventListener("load", function () { self._post({ event: "listening", id: "hyllflix", channel: "widget" }); });
            this.nav.pushLayer({
                id: TRAILER_LAYER, root: root,
                onKey: function (action) { self._key(action); return true; }     // every button belongs to the trailer
            });
            this._next();
        },

        _next: function () {
            var id = this.ids.shift();
            if (!id) { ui.toast("This trailer can't be played here"); this.close(); return; }
            var self = this;
            this.playing = false;
            this.state = -1;
            this.time = this.duration = 0;
            this.msg.hidden = false;
            this.frame.src = YT + "/embed/" + id + "?autoplay=1&controls=0&rel=0&iv_load_policy=3&playsinline=1&fs=0&disablekb=1" +
                "&enablejsapi=1&origin=" + encodeURIComponent(global.location.origin);
            clearTimeout(this.loadTimer);
            this.loadTimer = setTimeout(function () {
                if (!self.playing && self.isOpen()) { ui.toast("The trailer didn't load. Check the internet connection"); self.close(); }
            }, TRAILER_LOAD_MS);
        },

        _post: function (msg) {
            try { this.frame.contentWindow.postMessage(JSON.stringify(msg), YT); } catch (e) { /* closed */ }
        },
        _command: function (func, args) { this._post({ event: "command", func: func, args: args || [], id: "hyllflix", channel: "widget" }); },

        _message: function (e) {
            if (e.origin !== YT || !this.frame || e.source !== this.frame.contentWindow) return;
            var m;
            try { m = typeof e.data === "string" ? JSON.parse(e.data) : e.data; } catch (x) { return; }
            if (!m || typeof m !== "object") return;
            if (m.event === "onError") { this._next(); return; }                      // 100 / 101 / 150 / 153: try the next one
            var info = m.info && typeof m.info === "object" ? m.info : null;
            var st = m.event === "onStateChange" ? m.info : info && typeof info.playerState === "number" ? info.playerState : null;
            if (info && typeof info.currentTime === "number") this.time = info.currentTime;
            if (info && typeof info.duration === "number" && info.duration > 0) this.duration = info.duration;
            if (typeof st !== "number" || st === this.state) return;
            this.state = st;
            if (st === 1 && !this.playing) { this.playing = true; this.msg.hidden = true; clearTimeout(this.loadTimer); }
            if (st === 0) this.close();                                              // ended
            this.root.classList.toggle("paused", st === 2);
        },

        _toggle: function () { this._command(this.state === 1 ? "pauseVideo" : "playVideo"); },

        _key: function (action) {
            if (action === "back" || action === "square") this.close();
            else if (action === "activate" || action === "options") this._toggle();
            else if (action === "left" || action === "right") {
                var to = Math.max(0, this.time + (action === "left" ? -10 : 10));
                if (this.duration && to >= this.duration - 1) { this.close(); return; }       // skipping past the end: done
                this._command("seekTo", [to, true]);
                this.time = to;
            }
        },

        close: function () {
            if (!this.root) return;
            clearTimeout(this.loadTimer);
            global.removeEventListener("message", this.onMessage);
            this.frame.src = "about:blank";                                           // stops the sound at once
            this.root.remove();
            this.root = this.frame = null;
            if (this.nav.layer(TRAILER_LAYER)) this.nav.popLayer(TRAILER_LAYER);
        }
    };

    /**
     * ctx: { client, nav, onPlay(item, {fromStart}), myList }
     */
    function Details(ctx) {
        this.ctx = ctx;
        var self = this;
        if (ctx.myList) ctx.myList.onChange(function (id, fav) {        // the pill follows changes made anywhere
            var top = self.isOpen() && self.stack[self.stack.length - 1];
            if (!top || top.Id !== id || !self.panel) return;
            var pill = self.panel.querySelector(".btn-mylist");
            if (pill) self._myListLabel(pill, fav);
        });
        this.root = doc.getElementById("details");
        this.trailer = new Trailer(ctx.nav);
        this.panel = null;
        this.stack = [];                 // titles opened through "More Like This" (B walks back through them)
        this.abort = null;
        this.seasonTimer = null;
        this.person = AuraFlix.PersonView ? new AuraFlix.PersonView({ client: ctx.client, nav: ctx.nav, myList: ctx.myList,
            onOpenItem: function (item) { self.open(item); } }) : null;     // "Appears In" (Cast & Crew)
    }

    Details.prototype = {
        isOpen: function () { return !this.root.hidden; },

        open: function (item, originEl) {
            var self = this;
            var nav = this.ctx.nav;
            if (!this.isOpen()) {
                this.stack = [];
                this.root.hidden = false;
                requestAnimationFrame(function () { self.root.classList.add("open"); });
                nav.pushLayer({
                    id: LAYER, root: this.root, scroller: this.root, vAlign: "nearest", homeRow: "d-actions",
                    restoreTo: originEl || null,
                    onBack: function () { self.back(); return true; },
                    onOptions: function (el) {                      // Options: + My List (a card in a rail, else this title)
                        var item = ui.itemOf(el) || self.stack[self.stack.length - 1];
                        if (item && self.ctx.myList) self.ctx.myList.toggle(item);
                    },
                    onFocus: function (focused, row) { self._onFocus(focused, row); }
                });
            }
            this.stack.push(item);
            this._render(item);
        },

        /** Re-render the title on screen (after playback: new resume point / watched state). */
        reload: function () {
            if (this.isOpen() && this.stack.length) this._render(this.stack[this.stack.length - 1]);
        },

        back: function () {
            this.stack.pop();
            if (this.stack.length) {
                this._render(this.stack[this.stack.length - 1]);
            } else {
                this.close();
            }
        },

        close: function () {
            if (!this.isOpen()) return;
            this.trailer.close();
            if (this.abort) this.abort.abort();
            clearTimeout(this.seasonTimer);
            if (this.person) this.person.close();
            this.root.classList.remove("open");
            this.root.hidden = true;
            this.root.replaceChildren();           // drop the DOM and its images: nothing lingers in memory
            this.panel = null;
            this.stack = [];
            this.ctx.nav.popLayer(LAYER);
        },

        // ------------------------------------------------------------------ render
        _render: function (stub) {
            var self = this;
            var client = this.ctx.client;
            if (this.abort) this.abort.abort();
            this.abort = new AbortController();
            var signal = this.abort.signal;
            clearTimeout(this.seasonTimer);
            var layer = this.ctx.nav.layer(LAYER);
            if (layer) { layer.el = null; layer.rowId = null; layer.rowIndex = 0; layer.memory = {}; layer.touched = false; }  // new title: start on Play
            this.root.scrollTop = 0;

            var panel = el("div", "details-panel");
            panel.setAttribute("role", "dialog");
            panel.setAttribute("aria-label", ui.fmt.displayTitle(stub));
            this.panel = panel;
            this.root.replaceChildren(el("div", "details-scrim"), panel);
            this.root.firstChild.addEventListener("click", function () { self.close(); });

            // header (rendered from what we have, completed when the full item arrives)
            var head = el("div", "details-head");
            var art = el("div", "details-art");
            head.appendChild(art);
            var info = el("div", "details-info");
            head.appendChild(info);
            panel.appendChild(head);
            var body = el("div", "details-body");
            panel.appendChild(body);
            this._header(stub, art, info);

            // Episodes open their series' details (Netflix behaviour), with that episode's season preselected.
            var targetId = stub.Type === "Episode" && stub.SeriesId ? stub.SeriesId : stub.Id;
            var preselectSeason = stub.Type === "Episode" ? stub.SeasonId || stub.ParentId : null;

            client.getItem(targetId, { signal: signal }).then(function (item) {
                if (signal.aborted) return;
                self.stack[self.stack.length - 1] = item;
                self._header(item, art, info);
                if (item.Type === "Series") self._series(item, body, signal, preselectSeason);
                self._similar(item, body, signal);
                self._cast(item, body);
            }).catch(function (err) {
                if (err.kind === "aborted") return;
                info.appendChild(el("p", "login-error", err.message));
                self.ctx.nav.refresh();
            });
            this.ctx.nav.refresh();
        },

        _header: function (item, art, info) {
            var self = this;
            var client = this.ctx.client;
            var nav = this.ctx.nav;
            var cur = nav.top() && nav.top().id === LAYER ? nav.top().el : null;
            var prevKey = cur && cur.closest("[data-nav-row]") && cur.closest("[data-nav-row]").dataset.navRow === "d-actions" ? cur.dataset.navCol : null;

            var bg = client.imageUrl(item, "Backdrop", { maxWidth: Math.min(1920, Math.ceil(global.innerWidth * 0.8 * (global.devicePixelRatio || 1))), quality: 85 });
            if (bg && art.dataset.src !== bg) {
                art.dataset.src = bg;
                var pre = new Image();
                pre.onload = function () { art.style.backgroundImage = 'url("' + bg.replace(/"/g, "%22") + '")'; art.classList.add("ready"); };
                pre.src = bg;
            }

            info.replaceChildren();
            var title = el("h1", "details-title", item.Type === "Episode" ? (item.SeriesName || item.Name) : item.Name);
            info.appendChild(title);
            var logo = client.imageUrl(item, "Logo", { maxWidth: Math.ceil(global.innerWidth * 0.3), quality: 90 });
            if (logo) {
                var img = el("img", "details-logo");
                img.alt = item.Name || "";
                img.onload = function () { if (title.isConnected) title.replaceWith(img); };
                img.src = logo;
            }

            var meta = el("div", "hero-meta");
            if (item.CommunityRating) meta.appendChild(el("span", "match", "★ " + item.CommunityRating.toFixed(1)));
            if (item.ProductionYear) meta.appendChild(el("span", "", String(item.ProductionYear)));
            if (item.OfficialRating) meta.appendChild(el("span", "tag", item.OfficialRating));
            if (item.Type === "Series" && item.ChildCount) meta.appendChild(el("span", "", item.ChildCount + (item.ChildCount === 1 ? " Season" : " Seasons")));
            else if (item.RunTimeTicks) meta.appendChild(el("span", "", ui.fmt.runtime(item.RunTimeTicks)));
            if (ui.fmt.remaining(item)) meta.appendChild(el("span", "", ui.fmt.remaining(item)));
            info.appendChild(meta);
            if (item.UserData) ui.loadTechBadges(meta, item, client, this.abort && this.abort.signal);   // 4K · Dolby Vision · Atmos

            if (item.Taglines && item.Taglines[0]) info.appendChild(el("p", "details-tagline", item.Taglines[0]));
            if (item.Overview) info.appendChild(el("p", "details-overview", item.Overview));
            var extra = [];
            if (item.Genres && item.Genres.length) extra.push(["Genres", item.Genres.slice(0, 4).join(", ")]);
            var cast = (item.People || []).filter(function (p) { return p.Type === "Actor"; }).slice(0, 4).map(function (p) { return p.Name; });
            if (cast.length) extra.push(["Cast", cast.join(", ")]);
            if (extra.length) {
                var dl = el("div", "details-facts");
                extra.forEach(function (f) { var line = el("div"); line.appendChild(el("span", "", f[0] + ": ")); line.appendChild(doc.createTextNode(f[1])); dl.appendChild(line); });
                info.appendChild(dl);
            }

            // ---- actions row
            var actions = el("div", "details-actions");
            actions.dataset.navRow = "d-actions";
            var ud = item.UserData || {};
            var resumable = ui.fmt.progressPct(item) > 0 && !ud.Played && item.Type !== "Series";
            var play = button("btn-play", ICONS.play, resumable ? "Resume" : "Play", 0);
            play.addEventListener("click", function () { self._play(item, false, play); });
            actions.appendChild(play);
            if (resumable) {
                var restart = button("btn-ghost", ICONS.restart, "Start Over", 1);
                restart.addEventListener("click", function () { self.ctx.onPlay(item, { fromStart: true }); });
                actions.appendChild(restart);
            }
            var col = resumable ? 2 : 1;
            var ytIds = trailerIds(item);
            if (ytIds.length || item.LocalTrailerCount > 0) {
                var trailer = button("btn-ghost btn-trailer", ICONS.film, "Trailer", col++);
                trailer.addEventListener("click", function () { self._playTrailer(item, ytIds); });
                actions.appendChild(trailer);
            }
            if (this.ctx.myList && item.Type !== "Episode") {
                var mine = button("btn-ghost btn-mylist", ICONS.plus, "My List", col++);
                this._myListLabel(mine, this.ctx.myList.has(item));
                mine.addEventListener("click", function () {
                    mine.disabled = true;
                    self.ctx.myList.toggle(item).finally(function () { mine.disabled = false; });
                });
                actions.appendChild(mine);
            }
            var watched = button("btn-ghost", ud.Played ? ICONS.check : ICONS.eye, ud.Played ? "Watched" : "Mark Watched", col);
            watched.classList.toggle("is-on", !!ud.Played);
            watched.addEventListener("click", function () { self._toggleWatched(item, watched); });
            actions.appendChild(watched);
            info.appendChild(actions);
            if (item.Type === "Series") this._seriesPlayLabel(item, play);

            nav.refresh();
            if (prevKey !== null) {                                // keep the same button focused across the re-render
                var keep = actions.querySelector('[data-nav-col="' + prevKey + '"]');
                if (keep) nav.focusElement(keep, { scroll: false });
            }
        },

        /** A trailer stored on the server plays in mpv like a film; otherwise the YouTube ones play here. */
        _playTrailer: function (item, ytIds) {
            var self = this, client = this.ctx.client;
            if (item.LocalTrailerCount > 0) {
                client.get("/Items/" + item.Id + "/LocalTrailers", { userId: client.userId }).then(function (list) {
                    var t = Array.isArray(list) ? list[0] : null;
                    if (t) self.ctx.onPlay(t, { fromStart: true });
                    else if (ytIds.length) self.trailer.play(item.Name, ytIds);
                }, function () { if (ytIds.length) self.trailer.play(item.Name, ytIds); });
                return;
            }
            this.trailer.play(item.Name, ytIds);
        },

        _myListLabel: function (btn, inList) {
            btn.innerHTML = inList ? ICONS.check : ICONS.plus;               // static icon markup only
            btn.appendChild(doc.createTextNode(inList ? "In My List" : "My List"));
            btn.classList.toggle("is-on", !!inList);
            btn.setAttribute("aria-pressed", inList ? "true" : "false");
        },

        /** Series "Play": the next episode to watch (Next Up), else the first episode. */
        _seriesPlayLabel: function (series, playBtn) {
            var client = this.ctx.client;
            var signal = this.abort.signal;
            client.getNextUp({ seriesId: series.Id, limit: 1, enableResumable: true }, { signal: signal }).then(function (list) {
                var ep = list[0];
                if (!ep || signal.aborted) return;
                playBtn._episode = ep;
                var resumable = ui.fmt.progressPct(ep) > 0;
                var code = (ep.ParentIndexNumber != null ? "S" + ep.ParentIndexNumber + ":" : "") + (ep.IndexNumber != null ? "E" + ep.IndexNumber : "");
                playBtn.lastChild.textContent = (resumable ? "Resume " : "Play ") + code;
            }, function () { /* keep "Play" */ });
        },

        _play: function (item, fromStart, btn) {
            this.ctx.onPlay(btn && btn._episode ? btn._episode : item, { fromStart: fromStart });
        },

        _toggleWatched: function (item, btn) {
            var client = this.ctx.client;
            var nowPlayed = !(item.UserData && item.UserData.Played);
            btn.disabled = true;
            client.setPlayed(item.Id, nowPlayed).then(function (data) {
                item.UserData = Object.assign({}, item.UserData, data || {}, { Played: nowPlayed });
                btn.innerHTML = nowPlayed ? ICONS.check : ICONS.eye;
                btn.appendChild(doc.createTextNode(nowPlayed ? "Watched" : "Mark Watched"));
                btn.classList.toggle("is-on", nowPlayed);
                ui.toast(nowPlayed ? "Marked as watched" : "Marked as unwatched");
            }, function (err) {
                ui.toast(err.message, 4000);
            }).finally(function () { btn.disabled = false; });
        },

        // ------------------------------------------------------------------ series
        _series: function (series, body, signal, preselectSeason) {
            var self = this;
            var client = this.ctx.client;
            var seasonsRow = el("div", "season-pills");
            seasonsRow.dataset.navRow = "d-seasons";
            seasonsRow.dataset.navScroll = "";
            var epHost = el("div", "details-episodes");
            body.appendChild(seasonsRow);
            body.appendChild(epHost);

            client.getSeasons(series.Id, { signal: signal }).then(function (seasons) {
                if (signal.aborted) return;
                if (!seasons.length) { epHost.appendChild(el("p", "empty-note", "No episodes yet.")); return; }
                var startIdx = 0;
                seasons.forEach(function (s, i) {
                    if (s.Id === preselectSeason) startIdx = i;
                    var pill = el("button", "season-pill", s.Name || ("Season " + (s.IndexNumber || i + 1)));
                    pill.type = "button";
                    pill.tabIndex = -1;
                    pill.dataset.navCol = String(i);
                    pill.dataset.navKey = s.Id;
                    pill._season = s;
                    pill.addEventListener("click", function () {
                        self._loadSeason(series, s, epHost, signal, pill);
                        self.ctx.nav.move("down");                       // A on a season: straight into its episodes
                    });
                    seasonsRow.appendChild(pill);
                });
                self._loadSeason(series, seasons[startIdx], epHost, signal, seasonsRow.children[startIdx]);
                self.ctx.nav.refresh();
            }, function (err) {
                if (err.kind !== "aborted") epHost.appendChild(el("p", "empty-note", err.message));
            });
        },

        _loadSeason: function (series, season, host, signal, pill) {
            var self = this;
            if (host.dataset.season === season.Id) return;
            host.dataset.season = season.Id;
            Array.prototype.forEach.call(pill.parentNode.children, function (p) { p.classList.toggle("is-selected", p === pill); });
            host.replaceChildren();
            var rail = ui.createRail(host, { id: "d-episodes", title: season.Name || "Episodes", kind: "landscape" });
            rail.el.classList.add("rail-flush");
            this.ctx.client.getEpisodes(series.Id, season.Id, { signal: signal }).then(function (eps) {
                if (signal.aborted || host.dataset.season !== season.Id) return;
                if (!eps.length) { rail.remove(); host.appendChild(el("p", "empty-note", "No episodes in this season.")); return; }
                rail.fill(eps, self.ctx.client, function (ep) { self.ctx.onPlay(ep, { fromStart: false }); });
                self.ctx.nav.refresh();
            }, function (err) {
                if (err.kind !== "aborted") { rail.remove(); host.appendChild(el("p", "empty-note", err.message)); }
            });
        },

        _onFocus: function (focused, row) {
            // Netflix-style: resting on a season pill for a moment shows its episodes, no button press needed.
            if (row.dataset.navRow !== "d-seasons" || !focused._season) return;
            var self = this;
            clearTimeout(this.seasonTimer);
            this.seasonTimer = setTimeout(function () {
                var series = self.stack[self.stack.length - 1];
                var host = self.root.querySelector(".details-episodes");
                if (series && host && self.abort) self._loadSeason(series, focused._season, host, self.abort.signal, focused);
            }, SEASON_DEBOUNCE_MS);
        },

        // ------------------------------------------------------------------ cast & crew
        /** Actors (with their character) first, then directors / creators / writers / producers. One card per person. */
        _people: function (item) {
            var CREW = { Director: 1, Creator: 2, Writer: 3, Producer: 4 };
            var byKey = {}, cast = [], crew = [];
            (item.People || []).forEach(function (p) {
                if (!p || !p.Name) return;
                var actor = p.Type === "Actor" || p.Type === "GuestStar";
                if (!actor && !CREW[p.Type]) return;                          // composers, sound ... stay off the row
                var role = actor ? (p.Role || (p.Type === "GuestStar" ? "Guest Star" : "")) : p.Type;
                var key = p.Id || p.Name;
                var known = byKey[key];
                if (known) { if (role && known.roles.indexOf(role) < 0) known.roles.push(role); return; }
                var entry = { person: p, roles: role ? [role] : [], rank: actor ? 0 : CREW[p.Type] };
                byKey[key] = entry;
                (actor ? cast : crew).push(entry);
            });
            crew.sort(function (a, b) { return a.rank - b.rank; });
            var producers = 0;
            crew = crew.filter(function (c) { return c.rank < 4 || ++producers <= 2; });
            return cast.slice(0, 24).concat(crew.slice(0, 8));
        },

        _cast: function (item, body) {
            var self = this, client = this.ctx.client;
            var list = this._people(item);
            if (!list.length) return;
            var section = el("section", "rail rail-flush rail-people");
            section.dataset.navRow = "d-cast";
            section.dataset.kind = "person";
            section.appendChild(el("h2", "rail-title", "Cast & Crew"));
            var track = el("div", "rail-track");
            track.setAttribute("role", "list");
            list.forEach(function (entry, i) {
                var card = ui.createPersonCard(entry.person, client, entry.roles.join(", "));
                card.dataset.navCol = String(i);
                card.setAttribute("role", "listitem");
                card.addEventListener("click", function () {
                    if (!entry.person.Id) { ui.toast("Jellyfin has no page for " + entry.person.Name + "."); return; }
                    if (self.person) self.person.open(entry.person, entry.roles, card);
                });
                track.appendChild(card);
            });
            section.appendChild(track);
            var similar = body.querySelector(".details-similar");          // below the episodes, above More Like This
            body.insertBefore(section, similar || null);
            this.ctx.nav.refresh();
        },

        // ------------------------------------------------------------------ more like this
        _similar: function (item, body, signal) {
            var self = this;
            var host = el("div", "details-similar");
            body.appendChild(host);
            var rail = ui.createRail(host, { id: "d-similar", title: "More Like This", kind: "poster" });
            rail.el.classList.add("rail-flush");
            this.ctx.client.getSimilar(item.Id, 16, { signal: signal }).then(function (list) {
                if (signal.aborted) return;
                if (!list.length) { rail.remove(); self.ctx.nav.refresh(); return; }
                rail.fill(list, self.ctx.client, function (similar) {
                    self.open(similar);                              // pushes onto the stack; B comes back here
                });
                self.ctx.nav.refresh();
            }, function () { rail.remove(); self.ctx.nav.refresh(); });
        }
    };

    AuraFlix.Details = Details;
})(window);
