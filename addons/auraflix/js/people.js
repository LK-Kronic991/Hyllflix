(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["people"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * "Appears In - [Person Name]": opened from a Cast & Crew card on the details screen.
 * Everything on this server with that person: GET /Users/{userId}/Items?PersonIds={id}&Recursive=true&IncludeItemTypes=Movie,Series
 * (Movies and TV Shows rows). A opens the title's details (B from there comes back to the title you started on),
 * Options adds it to My List, B closes.
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var ui = AuraFlix.ui;
    var doc = global.document;
    var el = ui.el;
    var LAYER = "person";

    /** ctx: { client, nav, myList, onOpenItem(item) } */
    function PersonView(ctx) {
        this.ctx = ctx;
        this.root = doc.getElementById("person");
        this.abort = null;
        var self = this;
        this.root.addEventListener("click", function (e) { if (e.target === self.root || e.target.classList.contains("person-scrim")) self.close(); });
    }

    PersonView.prototype = {
        isOpen: function () { return !this.root.hidden; },

        /** person: {Id, Name, PrimaryImageTag}; roles: ["Director", "Mara Quinn"] (what they did in the title you came from) */
        open: function (person, roles, originEl) {
            var self = this, client = this.ctx.client, nav = this.ctx.nav;
            if (this.abort) this.abort.abort();
            var abort = this.abort = new AbortController();
            var signal = abort.signal;
            this.root.hidden = false;
            this.root.scrollTop = 0;
            requestAnimationFrame(function () { self.root.classList.add("open"); });

            var panel = el("div", "person-panel");
            panel.setAttribute("role", "dialog");
            panel.setAttribute("aria-label", "Appears in: " + person.Name);
            var head = el("div", "person-head");
            var photo = ui.createPersonCard(person, client, "").querySelector(".pc-photo");
            photo.classList.add("pc-photo-lg");
            head.appendChild(photo);
            var info = el("div", "person-info");
            info.appendChild(el("div", "person-kicker", "Appears In"));
            info.appendChild(el("h1", "person-name", person.Name || ""));
            if (roles && roles.length) info.appendChild(el("div", "person-roles", roles.join(" · ")));
            var count = el("div", "person-count", "Looking through your library…");
            info.appendChild(count);
            var bio = el("p", "person-bio");
            bio.hidden = true;
            info.appendChild(bio);
            head.appendChild(info);
            panel.appendChild(head);
            var body = el("div", "person-body");
            panel.appendChild(body);
            this.root.replaceChildren(el("div", "person-scrim"), panel);

            var movies = ui.createRail(body, { id: "p-movies", title: "Movies", kind: "poster" });
            var shows = ui.createRail(body, { id: "p-shows", title: "TV Shows", kind: "poster" });
            movies.el.classList.add("rail-flush");
            shows.el.classList.add("rail-flush");

            if (!nav.layer(LAYER)) {
                nav.pushLayer({
                    id: LAYER, root: this.root, scroller: this.root, vAlign: "nearest", restoreTo: originEl || null,
                    onBack: function () { self.close(); return true; },
                    onOptions: function (node) {
                        var item = ui.itemOf(node);
                        if (item && self.ctx.myList) self.ctx.myList.toggle(item);
                    }
                });
            } else {
                nav.refresh();
            }

            client.getItem(person.Id, { signal: signal }).then(function (full) {      // a short bio, when the server has one
                if (signal.aborted || !full) return;
                var bits = [];
                if (full.PremiereDate) bits.push("Born " + new Date(full.PremiereDate).getFullYear());
                if (full.ProductionLocations && full.ProductionLocations[0]) bits.push(full.ProductionLocations[0]);
                if (full.Overview) { bio.textContent = full.Overview; bio.hidden = false; }
                if (bits.length) info.insertBefore(el("div", "person-facts", bits.join(" · ")), count);
            }, function () {});

            client.getPersonItems(person.Id, { signal: signal }).then(function (items) {
                if (signal.aborted) return;
                var m = items.filter(function (i) { return i.Type === "Movie"; });
                var s = items.filter(function (i) { return i.Type === "Series"; });
                var open = function (item) { self.close(); self.ctx.onOpenItem(item); };
                if (m.length) movies.fill(m, client, open); else movies.remove();
                if (s.length) shows.fill(s, client, open); else shows.remove();
                count.textContent = items.length
                    ? items.length + (items.length === 1 ? " title" : " titles") + " on your server"
                    : "Nothing with " + person.Name + " on your server yet.";
                nav.refresh();
            }, function (err) {
                if (err.kind === "aborted") return;
                movies.remove();
                shows.remove();
                count.textContent = err.message;
                nav.refresh();
            });
        },

        close: function () {
            if (!this.isOpen()) return;
            if (this.abort) this.abort.abort();
            this.root.classList.remove("open");
            this.root.hidden = true;
            this.root.querySelectorAll("img").forEach(function (img) { img.removeAttribute("src"); });
            this.root.replaceChildren();
            if (this.ctx.nav.layer(LAYER)) this.ctx.nav.popLayer(LAYER);
        }
    };

    AuraFlix.PersonView = PersonView;
})(window);
