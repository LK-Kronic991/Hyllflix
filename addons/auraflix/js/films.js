(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["films"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * Films and TV Shows: every film / series on the Jellyfin server, by genre. One BrowseView class, two screens
 * (AuraFlix.FilmsView, AuraFlix.ShowsView) that differ only in their KINDS entry below.
 *
 *   top-nav "Films"   a row of genre pills - All Films, then every genre the server has for films
 *                     (GET /Genres?IncludeItemTypes=Movie&Recursive=true) - a Sort button (A-Z / Newest / Recently Added /
 *                     Top Rated) and a poster grid of the films in the chosen genre
 *                     (GET /Items?IncludeItemTypes=Movie&Recursive=true&GenreIds=...&SortBy=...&StartIndex=...&Limit=...).
 *                     The grid loads PAGE_SIZE films at a time and fetches the next page as it scrolls near the end, so a
 *                     library of thousands is all reachable without loading it all up front.
 *
 * Pad: D-pad moves (Left / Right along the pills, Down into the grid), A on a pill shows that genre, A on a poster opens
 * its details (B from there comes back to the same poster), Options adds the focused film to My List, B closes Films.
 * The chosen genre and sort are kept until HyllFlix is closed.
 *
 *   top-nav "TV Shows"  the same for series (IncludeItemTypes=Series); "Recently Added" there sorts by the newest
 *                       episode added (DateLastContentAdded), so a show that just got a new season comes first.
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var ui = AuraFlix.ui;
    var doc = global.document;
    var el = ui.el;
    var COLS = 8;
    var PAGE_SIZE = 120;                      // a multiple of COLS: every page ends on a full row
    var KINDS = {
        films: {
            rootId: "films", layer: "films", barBtn: "btn-films", itemType: "Movie", title: "Films", allLabel: "All Films",
            one: "film", many: "films", loading: "Loading your films\u2026",
            emptyGenre: "No films in this genre are shared with you.", empty: "No films on this server are shared with you yet.",
            genreTitle: function (name) { return name + " Films"; },
            sorts: [
                { id: "az", label: "A\u2013Z", sortBy: "SortName", sortOrder: "Ascending" },
                { id: "new", label: "Newest", sortBy: "PremiereDate,ProductionYear,SortName", sortOrder: "Descending" },
                { id: "added", label: "Recently Added", sortBy: "DateCreated,SortName", sortOrder: "Descending" },
                { id: "rated", label: "Top Rated", sortBy: "CommunityRating,SortName", sortOrder: "Descending" }
            ]
        },
        shows: {
            rootId: "shows", layer: "shows", barBtn: "btn-shows", itemType: "Series", title: "TV Shows", allLabel: "All Shows",
            one: "show", many: "shows", loading: "Loading your shows\u2026",
            emptyGenre: "No shows in this genre are shared with you.", empty: "No shows on this server are shared with you yet.",
            genreTitle: function (name) { return name + " Shows"; },
            sorts: [
                { id: "az", label: "A\u2013Z", sortBy: "SortName", sortOrder: "Ascending" },
                { id: "new", label: "Newest", sortBy: "PremiereDate,ProductionYear,SortName", sortOrder: "Descending" },
                { id: "added", label: "Recently Added", sortBy: "DateLastContentAdded,SortName", sortOrder: "Descending" },
                { id: "rated", label: "Top Rated", sortBy: "CommunityRating,SortName", sortOrder: "Descending" }
            ]
        }
    };

    /** ctx: { client, nav, details, myList }; kind: "films" | "shows" */
    /** Up into the top bar lands on the screen's own button (Films / TV Shows / Collections). */
    function barMemory(id) {
        var b = doc.getElementById(id);
        return b ? { topbar: { key: b.dataset.navCol, index: Number(b.dataset.navCol) } } : {};
    }
    ui.barMemory = barMemory;

    function BrowseView(ctx, kind) {
        var k = this.kind = KINDS[kind] || KINDS.films;
        this.ctx = ctx;
        this.root = doc.getElementById(k.rootId);
        this.abort = null;          // whole screen (genres)
        this.listAbort = null;      // the current grid
        this.genreId = "";          // "" = All Films / All Shows (kept for the session)
        this.sort = k.sorts[0];
        this.genres = null;
        this.total = 0;
        this.loaded = 0;
        this.loading = false;
        this.observer = null;
        this.pageSize = PAGE_SIZE;  // (a test can make it smaller)
    }

    BrowseView.prototype = {
        _count: function (n) { return n.toLocaleString() + " " + (n === 1 ? this.kind.one : this.kind.many); },

        isOpen: function () { return !this.root.hidden; },

        open: function (originEl) {
            var self = this, nav = this.ctx.nav;
            if (this.isOpen()) return;
            this.abort = new AbortController();
            this.root.hidden = false;
            this.root.scrollTop = 0;
            requestAnimationFrame(function () { self.root.classList.add("open"); });

            var head = el("header", "colls-head films-head");
            head.appendChild(el("div", "hub-kicker", "Browse"));
            this.titleEl = el("h1", "colls-title", this.kind.title);
            head.appendChild(this.titleEl);
            this.subEl = el("p", "colls-sub", this.kind.loading);
            head.appendChild(this.subEl);

            var tools = el("div", "films-tools");
            tools.dataset.navRow = this.kind.layer + "-genres";
            tools.dataset.navScroll = "";
            this.toolsEl = tools;
            this.sortBtn = this._pill("Sort: " + this.sort.label, "films-sort", function () { self._nextSort(); });
            this.sortBtn.dataset.navKey = "sort";
            tools.appendChild(this.sortBtn);
            tools.appendChild(el("span", "films-divider"));
            this.allPill = this._genrePill({ Id: "", Name: this.kind.allLabel });
            tools.appendChild(this.allPill);

            this.grid = el("div", "films-grid");
            this.sentinel = el("div", "films-sentinel");
            this.root.replaceChildren(head, tools, this.grid, this.sentinel);

            nav.pushLayer({
                id: this.kind.layer, root: this.root, scroller: this.root, homeRow: this.kind.layer + "-genres", vAlign: "nearest",
                lead: nav.bar ? [nav.bar] : null, topRows: ["topbar"],          // the top bar stays: Up reaches it
                memory: barMemory(this.kind.barBtn),                            // ... on this screen's own button
                restoreTo: originEl || null,
                onBack: function () { self.close(); return true; },
                onOptions: function (node) {
                    var it = ui.itemOf(node);
                    if (it && self.ctx.myList) self.ctx.myList.toggle(it);
                }
            });

            this._loadGenres();
            this._loadList(true);
            this._watchEnd();
        },

        _pill: function (text, cls, onClick) {
            var b = el("button", "season-pill films-pill" + (cls ? " " + cls : ""), text);
            b.type = "button";
            b.tabIndex = -1;
            b.addEventListener("click", onClick);
            return b;
        },

        _genrePill: function (genre) {
            var self = this;
            var b = this._pill(genre.Name, "", function () { self._choose(genre); });
            b.dataset.genreId = genre.Id;
            b.dataset.navKey = "genre:" + (genre.Id || "all");
            if (genre.Id === this.genreId) b.classList.add("active");
            return b;
        },

        _numberCols: function () {
            Array.prototype.forEach.call(this.toolsEl.querySelectorAll("button"), function (b, i) { b.dataset.navCol = String(i); });
        },

        _loadGenres: function () {
            var self = this, client = this.ctx.client, signal = this.abort.signal;
            var got = this.genres ? Promise.resolve(this.genres)
                : client.getGenres(undefined, this.kind.itemType, { signal: signal });
            got.then(function (genres) {
                if (signal.aborted) return;
                self.genres = genres;
                genres.forEach(function (gn) { self.toolsEl.appendChild(self._genrePill(gn)); });
                self._numberCols();
                if (self.genreId && !genres.some(function (gn) { return gn.Id === self.genreId; })) self._choose({ Id: "", Name: self.kind.allLabel });
                self._markActive();
                self.ctx.nav.refresh();
            }, function (err) {
                if (err.kind === "aborted") return;
                self._numberCols();
                self.ctx.nav.refresh();
                ui.toast("Could not load the " + self.kind.one + " genres: " + err.message, 5000);
            });
            this._numberCols();
        },

        _markActive: function () {
            var id = this.genreId;
            Array.prototype.forEach.call(this.toolsEl.querySelectorAll("[data-genre-id]"), function (b) {
                b.classList.toggle("active", b.dataset.genreId === id);
            });
            var name = id ? ((this.genres || []).filter(function (gn) { return gn.Id === id; })[0] || {}).Name : "";
            this.titleEl.textContent = name ? this.kind.genreTitle(name) : this.kind.title;
        },

        _choose: function (genre) {
            if (genre.Id === this.genreId && this.loaded) return;
            this.genreId = genre.Id;
            this._markActive();
            this._loadList(true);
        },

        _nextSort: function () {
            var sorts = this.kind.sorts;
            this.sort = sorts[(sorts.indexOf(this.sort) + 1) % sorts.length];
            this.sortBtn.textContent = "Sort: " + this.sort.label;
            this._loadList(true);
        },

        /** reset = a new genre / sort: start again from the top. Otherwise the next page is appended. */
        _loadList: function (reset) {
            var self = this, client = this.ctx.client, nav = this.ctx.nav;
            if (reset) {
                if (this.listAbort) this.listAbort.abort();
                this.listAbort = new AbortController();
                this.loaded = 0;
                this.total = 0;
                this.loading = false;
                this.grid.replaceChildren();
                for (var r = 0; r < 2; r++) {                                 // skeleton rows while it loads
                    var row = el("div", "films-row skeleton-row");
                    for (var c = 0; c < COLS; c++) {
                        var sk = el("div", "card skeleton");
                        sk.setAttribute("aria-hidden", "true");
                        row.appendChild(sk);
                    }
                    this.grid.appendChild(row);
                }
                this.subEl.textContent = "Loading\u2026";
                nav.refresh();
            }
            if (this.loading) return;
            if (!reset && this.loaded >= this.total) return;
            this.loading = true;
            var signal = this.listAbort.signal;
            var query = { includeItemTypes: this.kind.itemType, recursive: true, sortBy: this.sort.sortBy, sortOrder: this.sort.sortOrder,
                          startIndex: this.loaded, limit: this.pageSize, enableTotalRecordCount: true };
            if (this.genreId) query.genreIds = this.genreId;
            client.getItems(query, { signal: signal }).then(function (res) {
                if (signal.aborted) return;
                self.loading = false;
                var items = (res && res.Items) || [];
                if (reset) self.grid.replaceChildren();
                self.total = typeof (res && res.TotalRecordCount) === "number" ? res.TotalRecordCount : self.loaded + items.length;
                self._append(items);
                self.loaded += items.length;
                if (items.length < self.pageSize) self.total = self.loaded;       // the server ran out early: that is all
                self.subEl.textContent = self.total ? self._count(self.total) + " \u00b7 " + self.sort.label
                    : (self.genreId ? self.kind.emptyGenre : self.kind.empty);
                nav.refresh();
                self._checkEnd();
            }, function (err) {
                self.loading = false;
                if (err.kind === "aborted") return;
                if (reset) self.grid.replaceChildren();
                self.subEl.textContent = err.message;
                nav.refresh();
            });
        },

        _append: function (items) {
            var self = this, client = this.ctx.client;
            var rows = this.grid.querySelectorAll(".films-row:not(.skeleton-row)");
            var last = rows[rows.length - 1];
            var rowIndex = rows.length;
            items.forEach(function (item) {
                if (!last || last.children.length >= COLS) {
                    last = el("div", "films-row");
                    last.dataset.navRow = self.kind.layer + "-" + (rowIndex++);
                    last.setAttribute("role", "list");
                    self.grid.appendChild(last);
                }
                var card = ui.createCard(item, client);
                card.dataset.navCol = String(last.children.length);
                card.setAttribute("role", "listitem");
                card.addEventListener("click", function () { self.ctx.details.open(item, card); });
                last.appendChild(card);
            });
        },

        /** Next page as the end of the grid comes near (pad focus scrolls it into view, so does the mouse wheel). */
        _watchEnd: function () {
            var self = this;
            if (!("IntersectionObserver" in global)) return;
            this.observer = new IntersectionObserver(function (entries) {
                if (entries.some(function (e) { return e.isIntersecting; })) self._loadList(false);
            }, { root: this.root, rootMargin: "0px 0px 120% 0px" });
            this.observer.observe(this.sentinel);
        },

        _checkEnd: function () {
            if (this.loaded >= this.total || !this.sentinel) return;
            var r = this.sentinel.getBoundingClientRect();
            if (r.top < global.innerHeight * 2.2) this._loadList(false);        // still near the end after this page
        },

        /** A title's watched state / My List changed while the screen is open: swap its card. */
        refreshItem: function (item) {
            if (!this.isOpen() || !item) return;
            var self = this;
            var card = this.root.querySelector('.card[data-item-id="' + item.Id + '"]');
            if (!card) return;
            var fresh = ui.replaceCard(card, item, this.ctx.client);
            fresh.addEventListener("click", function () { self.ctx.details.open(item, fresh); });
        },

        close: function () {
            if (!this.isOpen()) return;
            if (this.abort) this.abort.abort();
            if (this.listAbort) this.listAbort.abort();
            if (this.observer) { this.observer.disconnect(); this.observer = null; }
            this.root.classList.remove("open");
            this.root.hidden = true;
            this.root.querySelectorAll("img").forEach(function (img) { img.removeAttribute("src"); });
            this.root.replaceChildren();
            this.loaded = 0;
            this.total = 0;
            this.loading = false;
            if (this.ctx.nav.layer(this.kind.layer)) this.ctx.nav.popLayer(this.kind.layer);
        }
    };

    AuraFlix.BrowseView = BrowseView;
    AuraFlix.FilmsView = function (ctx) { return new BrowseView(ctx, "films"); };
    AuraFlix.ShowsView = function (ctx) { return new BrowseView(ctx, "shows"); };
})(window);
