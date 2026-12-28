(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["collections"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * Collections & Franchise Hubs (Disney+ style), from Jellyfin collections (BoxSets).
 *
 *   Collections tab   top-nav "Collections": every collection on the server, a grid of 16:9 franchise cards
 *                     (GET /Users/{userId}/Items?IncludeItemTypes=BoxSet&Recursive=true&Fields=...,ChildCount).
 *   Franchise Hub     opened from any collection card (home row, Collections tab, My List): a full-bleed banner (the
 *                     collection's own backdrop, else the backdrop of its earliest film that has one), title or logo,
 *                     overview, a movie-count badge and the years it spans, then every title inside (ParentId={id})
 *                     in release order - PremiereDate, ProductionYear as the fallback - each with its year on the card.
 *
 * Pad: D-pad moves through the grid / along the hub rail, A opens a title's details (B from there comes back to the
 * hub, on the same card), Options adds the focused title or collection to My List, B closes the hub (back to where it
 * was opened from) and then the Collections tab (back to the top bar).
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var ui = AuraFlix.ui;
    var jf = AuraFlix.jf;
    var doc = global.document;
    var el = ui.el;
    var GRID_COLS = 4;
    var ART_PARALLEL = 3;

    function pxFor(vw) {
        var dpr = Math.min(global.devicePixelRatio || 1, 2);
        return Math.ceil((global.innerWidth * vw / 100) * dpr / 50) * 50;
    }

    function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

    /** The first title (release order) that has a backdrop - a collection without art of its own borrows it. */
    function firstBackdropItem(items) {
        for (var i = 0; i < items.length; i++) {
            if (items[i].BackdropImageTags && items[i].BackdropImageTags.length) return items[i];
        }
        return null;
    }

    /**
     * Collection cards without a Thumb / Backdrop of their own (.needs-art): give each the backdrop of its earliest
     * film. One small request per such collection, a few at a time; cached in the client for the hub.
     */
    function fillMissingArt(host, client, signal) {
        var cards = Array.prototype.slice.call(host.querySelectorAll(".card.collection.needs-art"));
        var next = 0;
        function worker() {
            if (next >= cards.length || (signal && signal.aborted)) return Promise.resolve();
            var card = cards[next++];
            var item = ui.itemOf(card);
            if (!item) return worker();
            return client.getCollectionItems(item.Id, { signal: signal }).then(function (items) {
                if (signal && signal.aborted) return;
                var art = firstBackdropItem(items);
                if (art) ui.setCardArt(card, client.imageUrl(art, "Backdrop", { maxWidth: pxFor(24), quality: 85 }));
                else card.classList.remove("needs-art");
            }, function () { /* keep the name-only card */ }).then(worker);
        }
        var workers = [];
        for (var i = 0; i < ART_PARALLEL; i++) workers.push(worker());
        return Promise.all(workers);
    }

    function legend(on) { doc.documentElement.classList.toggle("af-collections", !!on); }

    // =================================================================== Franchise Hub
    /** ctx: { client, nav, details, myList } */
    function Hub(ctx) {
        this.ctx = ctx;
        this.root = doc.getElementById("hub");
        this.abort = null;
        this.item = null;
    }

    Hub.prototype = {
        isOpen: function () { return !this.root.hidden; },

        open: function (collection, originEl) {
            var self = this, client = this.ctx.client, nav = this.ctx.nav;
            if (this.abort) this.abort.abort();
            var abort = this.abort = new AbortController();
            var signal = abort.signal;
            this.item = collection;
            legend(true);
            this.root.hidden = false;
            this.root.scrollTop = 0;
            requestAnimationFrame(function () { self.root.classList.add("open"); });

            // ---- banner + head
            var banner = el("div", "hub-banner");
            var head = el("header", "hub-head");
            head.appendChild(el("div", "hub-kicker", "Collection"));
            var title = el("h1", "hub-title", collection.Name || "");
            head.appendChild(title);
            var logo = client.imageUrl(collection, "Logo", { maxWidth: pxFor(30), quality: 90, allowParent: false });
            if (logo) {
                var lg = el("img", "hub-logo");
                lg.alt = collection.Name || "";
                lg.onload = function () { title.replaceWith(lg); };
                lg.src = logo;
            }
            var meta = el("div", "hub-meta");
            var count = el("span", "hub-badge hub-count", collection.ChildCount ? plural(collection.ChildCount, "Title", "Titles") : "…");
            meta.appendChild(count);
            head.appendChild(meta);
            if (collection.Overview) head.appendChild(el("p", "hub-overview", collection.Overview));
            var body = el("div", "hub-body");
            this.root.replaceChildren(banner, head, body);
            this._setBanner(banner, collection);

            var rail = ui.createRail(body, {
                id: "hub-items", title: "In Release Order", kind: "poster", className: "rail-flush hub-rail",
                decorate: function (card, item, index) {
                    var y = jf.releaseYear(item);
                    var chip = el("span", "rel-chip");
                    chip.appendChild(el("b", null, String(index + 1)));
                    if (y) chip.appendChild(doc.createTextNode(String(y)));
                    card.appendChild(chip);
                }
            });

            if (!nav.layer("hub")) {
                nav.pushLayer({
                    id: "hub", root: this.root, scroller: this.root, homeRow: "hub-items", vAlign: "nearest",
                    restoreTo: originEl || null,
                    onBack: function () { self.close(); return true; },
                    onOptions: function (node) {
                        var it = ui.itemOf(node);
                        if (it && self.ctx.myList) self.ctx.myList.toggle(it);
                    }
                });
            } else {
                nav.refresh();
            }

            client.getCollectionItems(collection.Id, { signal: signal }).then(function (items) {
                if (signal.aborted) return;
                if (!items.length) {
                    rail.remove();
                    body.appendChild(el("p", "empty-note", "Nothing in this collection is shared with you yet."));
                    count.textContent = "0 Titles";
                    nav.refresh();
                    return;
                }
                var movies = items.filter(function (i) { return i.Type === "Movie" || i.Type === "Video"; }).length;
                var shows = items.length - movies;
                count.textContent = movies ? plural(movies, "Movie", "Movies") : plural(shows, "Show", "Shows");
                if (movies && shows) meta.appendChild(el("span", "hub-badge", plural(shows, "Show", "Shows")));
                var years = items.map(jf.releaseYear).filter(Boolean);
                if (years.length) {
                    var lo = Math.min.apply(null, years), hi = Math.max.apply(null, years);
                    meta.appendChild(el("span", "hub-years", lo === hi ? String(lo) : lo + " – " + hi));
                }
                if (!(collection.BackdropImageTags && collection.BackdropImageTags.length)) {
                    var art = firstBackdropItem(items);                       // no backdrop of its own: the earliest film's
                    if (art) self._setBanner(banner, art);
                }
                rail.fill(items, client, function (item, card) { self.ctx.details.open(item, card); });
                nav.refresh();
            }, function (err) {
                if (err.kind === "aborted") return;
                rail.remove();
                body.appendChild(el("p", "empty-note", err.message));
                nav.refresh();
            });
        },

        _setBanner: function (banner, item) {
            var client = this.ctx.client;
            var src = client.imageUrl(item, "Backdrop", { maxWidth: Math.min(pxFor(100), 2560), quality: 85, allowParent: false });
            if (!src) return false;
            var pre = new Image();
            pre.onload = function () {
                if (!banner.isConnected) return;
                banner.style.backgroundImage = 'url("' + src.replace(/"/g, "%22") + '")';
                banner.classList.add("ready");
            };
            pre.src = src;
            return true;
        },

        /** A title's watched state / My List changed while the hub is open: swap its card. */
        refreshItem: function (item) {
            if (!this.isOpen() || !item) return;
            var card = this.root.querySelector('.card[data-item-id="' + item.Id + '"]');
            if (!card) return;
            var chip = card.querySelector(".rel-chip");
            var fresh = ui.replaceCard(card, item, this.ctx.client);
            if (chip) fresh.appendChild(chip);
        },

        close: function () {
            if (!this.isOpen()) return;
            if (this.abort) this.abort.abort();
            this.root.classList.remove("open");
            this.root.hidden = true;
            this.root.querySelectorAll("img").forEach(function (img) { img.removeAttribute("src"); });
            this.root.replaceChildren();
            this.item = null;
            if (this.ctx.nav.layer("hub")) this.ctx.nav.popLayer("hub");
            if (!this.ctx.collections || !this.ctx.collections.isOpen()) legend(false);
        }
    };

    // =================================================================== Collections tab
    /** ctx: { client, nav, myList, hub } */
    function CollectionsView(ctx) {
        this.ctx = ctx;
        this.root = doc.getElementById("collections");
        this.abort = null;
    }

    CollectionsView.prototype = {
        isOpen: function () { return !this.root.hidden; },

        open: function (originEl) {
            var self = this, client = this.ctx.client, nav = this.ctx.nav;
            if (this.isOpen()) return;
            var abort = this.abort = new AbortController();
            var signal = abort.signal;
            legend(true);
            this.root.hidden = false;
            this.root.scrollTop = 0;
            requestAnimationFrame(function () { self.root.classList.add("open"); });

            var head = el("header", "colls-head");
            head.appendChild(el("div", "hub-kicker", "Browse"));
            head.appendChild(el("h1", "colls-title", "Collections"));
            var sub = el("p", "colls-sub", "Loading your franchises…");
            head.appendChild(sub);
            var grid = el("div", "colls-grid");
            for (var r = 0; r < 2; r++) {                                   // skeleton rows while it loads
                var row = el("div", "colls-row");
                for (var c = 0; c < GRID_COLS; c++) {
                    var sk = el("div", "card skeleton landscape collection");
                    sk.setAttribute("aria-hidden", "true");
                    row.appendChild(sk);
                }
                grid.appendChild(row);
            }
            this.root.replaceChildren(head, grid);

            nav.pushLayer({
                id: "collections", root: this.root, scroller: this.root, homeRow: "cg-0", vAlign: "nearest",
                lead: nav.bar ? [nav.bar] : null, topRows: ["topbar"],          // the top bar stays: Up reaches it
                memory: AuraFlix.ui.barMemory ? AuraFlix.ui.barMemory("btn-collections") : {},
                restoreTo: originEl || null,
                onBack: function () { self.close(); return true; },
                onOptions: function (node) {
                    var it = ui.itemOf(node);
                    if (it && self.ctx.myList) self.ctx.myList.toggle(it);
                }
            });

            client.getCollections({}, { signal: signal }).then(function (list) {
                if (signal.aborted) return;
                grid.replaceChildren();
                if (!list.length) {
                    sub.textContent = "No collections on this server yet. In Jellyfin, add movies to a collection (or turn on " +
                                      "automatic collections for a movie library) and they show up here.";
                    nav.refresh();
                    return;
                }
                sub.textContent = plural(list.length, "collection", "collections");
                for (var i = 0; i < list.length; i += GRID_COLS) {
                    var rowEl = el("div", "colls-row");
                    rowEl.dataset.navRow = "cg-" + (i / GRID_COLS);
                    rowEl.setAttribute("role", "list");
                    list.slice(i, i + GRID_COLS).forEach(function (item, j) {
                        var card = ui.createCard(item, client, "collection");
                        card.dataset.navCol = String(j);
                        card.setAttribute("role", "listitem");
                        card.addEventListener("click", function () { self.ctx.hub.open(item, card); });
                        rowEl.appendChild(card);
                    });
                    grid.appendChild(rowEl);
                }
                nav.refresh();
                fillMissingArt(grid, client, signal);
            }, function (err) {
                if (err.kind === "aborted") return;
                grid.replaceChildren();
                sub.textContent = err.message;
                nav.refresh();
            });
        },

        close: function () {
            if (!this.isOpen()) return;
            if (this.ctx.hub && this.ctx.hub.isOpen()) this.ctx.hub.close();
            if (this.abort) this.abort.abort();
            this.root.classList.remove("open");
            this.root.hidden = true;
            this.root.querySelectorAll("img").forEach(function (img) { img.removeAttribute("src"); });
            this.root.replaceChildren();
            if (this.ctx.nav.layer("collections")) this.ctx.nav.popLayer("collections");
            legend(false);
        }
    };

    AuraFlix.collections = { fillMissingArt: fillMissingArt, firstBackdropItem: firstBackdropItem };
    AuraFlix.Hub = Hub;
    AuraFlix.CollectionsView = CollectionsView;
})(window);
