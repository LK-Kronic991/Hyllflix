(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["profiles"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * "Who's Watching?" - Netflix-style profile switcher.
 *
 * Tiles = GET /Users/Public merged with the profiles saved on this PC (deduplicated by userId), so accounts hidden
 * from Jellyfin's login screen still appear once added. Saved profiles keep their access token (sealed by AuraDeck
 * like the session token), so picking one is instant; otherwise passwordless accounts sign in with an empty password
 * and the rest ask for theirs on the PS5 keyboard.
 *
 *   A        sign in as that profile           Options  sign out / remove from the switcher (server account stays)
 *   + Add Profile:  sign in to an existing account | Quick Connect | create a new Jellyfin profile (admin token)
 *   Auto-Sign In:   next start skips the picker and opens the last profile (switch any time from the top bar)
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var ui = AuraFlix.ui;
    var doc = global.document;
    var el = ui.el;
    var LAYER = "profiles";

    var ICONS = {
        lock: '<svg viewBox="0 0 24 24"><path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 8V7a3 3 0 0 1 6 0v3H9z"/></svg>',
        plus: '<svg viewBox="0 0 24 24"><path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/></svg>',
        user: '<svg viewBox="0 0 24 24"><path d="M12 12a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zm0 2.2c-3.4 0-9 1.7-9 5v1.8h18v-1.8c0-3.3-5.6-5-9-5z"/></svg>',
        key: '<svg viewBox="0 0 24 24"><path d="M7 14a3 3 0 1 1 0-6 3 3 0 0 1 0 6zm5.65-4A6 6 0 1 0 12.65 14H17v3h3v-3h2v-4z"/></svg>',
        phone: '<svg viewBox="0 0 24 24"><path d="M16 1H8a3 3 0 0 0-3 3v16a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V4a3 3 0 0 0-3-3zm-4 21a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm5-5H7V4h10v13z"/></svg>',
        add: '<svg viewBox="0 0 24 24"><path d="M15 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4zm-9-2V7H4v3H1v2h3v3h2v-3h3v-2H6zm9 4c-2.7 0-8 1.3-8 4v2h16v-2c0-2.7-5.3-4-8-4z"/></svg>'
    };

    /**
     * ctx: { client, bridge, nav, onSignedIn(), onExit(), onChangeServer(), onQuickConnect() }
     */
    function Profiles(ctx) {
        this.ctx = ctx;
        this.root = doc.getElementById("profiles");
        this.grid = doc.getElementById("pf-grid");
        this.store = { autoSignIn: false, lastUserId: "", hidden: [], profiles: [], prefs: {} };
        this.tiles = [];                 // merged profiles shown
        this.mode = "grid";              // "grid" | "add"
        this.fromHome = false;
        this.busy = false;
        this.armed = { id: null, at: 0 };
        this.abort = null;
        this.adminProfiles = [];
        var self = this;
        doc.getElementById("pf-auto").addEventListener("click", function () { self.toggleAuto(); });
        doc.getElementById("pf-server").addEventListener("click", function () { self.close(); self.ctx.onChangeServer(); });
        doc.getElementById("pf-add-existing").addEventListener("click", function () { self.addExisting(); });
        doc.getElementById("pf-add-quick").addEventListener("click", function () { self.close(); self.ctx.onQuickConnect(); });
        doc.getElementById("pf-add-create").addEventListener("click", function () { self.createProfile(); });
        doc.getElementById("pf-add-cancel").addEventListener("click", function () { self.setMode("grid"); });
    }

    Profiles.prototype = {
        isOpen: function () { return !this.root.hidden; },

        /** Loads the saved store (used at start-up to decide whether to show the picker at all). */
        loadStore: function () {
            var self = this;
            return this.ctx.bridge.loadProfiles().then(function (s) { self.store = s; return s; }, function () { return self.store; });
        },

        saveStore: function () {
            return this.ctx.bridge.saveProfiles(this.store).then(function (ok) { return ok; }, function () { return false; });
        },

        /** opts: { fromHome: bool, message: string } */
        open: function (opts) {
            opts = opts || {};
            var self = this, nav = this.ctx.nav;
            this.fromHome = !!opts.fromHome && this.ctx.client.isAuthenticated();
            this.root.hidden = false;
            requestAnimationFrame(function () { self.root.classList.add("open"); });
            doc.documentElement.classList.add("screen-profiles");
            doc.getElementById("pf-back-label").textContent = this.fromHome ? "Back" : "Exit";
            this.status(opts.message || "");
            var layer = {
                id: LAYER, root: this.root, homeRow: "pf-grid", vAlign: "nearest",
                onBack: function () { self.back(); return true; },
                onOptions: function (el) { self.removePrompt(el); },
                onActivate: function () { return self.busy; }          // swallow presses while signing in
            };
            if (this.fromHome) nav.pushLayer(layer); else nav.setLayer(layer);
            this.setMode("grid");
            return this.refresh();
        },

        close: function () {
            if (!this.isOpen()) return;
            if (this.abort) this.abort.abort();
            this.root.classList.remove("open");
            this.root.hidden = true;
            doc.documentElement.classList.remove("screen-profiles");
            this.grid.querySelectorAll("img").forEach(function (img) { img.removeAttribute("src"); });
            if (this.ctx.nav.layer(LAYER)) this.ctx.nav.popLayer(LAYER);
        },

        back: function () {
            if (this.busy) return;
            if (this.mode === "add") { this.setMode("grid"); return; }
            if (this.fromHome) { this.close(); return; }
            this.ctx.onExit();
        },

        status: function (text, isError) {
            var n = doc.getElementById("pf-status");
            n.textContent = text || "";
            n.classList.toggle("error", !!isError);
        },

        setMode: function (mode) {
            this.mode = mode;
            doc.getElementById("pf-home").hidden = mode !== "grid";
            doc.getElementById("pf-add").hidden = mode !== "add";
            doc.getElementById("pf-legend-remove").hidden = mode !== "grid";
            doc.getElementById("pf-title").textContent = mode === "add" ? "Add Profile" : "Who's Watching?";
            if (mode === "add") this._renderAdd();
            this.status("");
            this.ctx.nav.refresh();
            this.ctx.nav.focusRow(mode === "add" ? "pf-choices" : "pf-grid");
        },

        // ------------------------------------------------------------------ data
        _saved: function () {
            var sid = this.ctx.client.serverId;
            return this.store.profiles.filter(function (p) { return !sid || !p.serverId || p.serverId === sid; });
        },

        _upsert: function (p) {
            var client = this.ctx.client;
            var list = this.store.profiles;
            var i = list.findIndex(function (x) { return x.userId === p.userId && (!x.serverId || x.serverId === client.serverId); });
            var merged = Object.assign({}, i >= 0 ? list[i] : {}, p, { serverId: client.serverId, serverUrl: client.serverUrl });
            if (i >= 0) list[i] = merged; else list.push(merged);
            this.store.hidden = this.store.hidden.filter(function (id) { return id !== p.userId; });
            return merged;
        },

        refresh: function (focusUserId) {
            var self = this;
            if (this.abort) this.abort.abort();
            var abort = this.abort = new AbortController();
            this._renderGrid(null);
            return Promise.all([
                this.loadStore(),
                this.ctx.client.publicUsers({ signal: abort.signal }).catch(function (err) {
                    if (err.kind === "aborted") return [];
                    console.warn("[HyllFlix] /Users/Public failed:", err.message);
                    if (!self.ctx.relocate) return [];
                    return self.ctx.relocate(err).then(function (moved) {      // the server may have a new address
                        if (!moved || abort.signal.aborted) return [];
                        return self.ctx.client.publicUsers({ signal: abort.signal }).catch(function () { return []; });
                    });
                })
            ]).then(function (res) {
                if (abort.signal.aborted) return;
                var saved = self._saved(), pub = res[1], hidden = self.store.hidden;
                var byId = {}, out = [];
                pub.forEach(function (u) {
                    if (!u || !u.Id || hidden.indexOf(u.Id) >= 0) return;
                    var p = { userId: u.Id, name: u.Name || "", hasPassword: !!(u.HasPassword || u.HasConfiguredPassword),
                              imageTag: u.PrimaryImageTag || "", isPublic: true };
                    byId[u.Id] = p;
                    out.push(p);
                });
                saved.forEach(function (s) {
                    var p = byId[s.userId];
                    if (p) { p.accessToken = s.accessToken || ""; p.saved = true; p.isAdmin = !!s.isAdmin; if (!p.imageTag) p.imageTag = s.imageTag || ""; return; }
                    if (hidden.indexOf(s.userId) >= 0) return;
                    out.push(Object.assign({ isPublic: false, saved: true }, s));
                });
                self.tiles = out;
                self.adminProfiles = out.filter(function (p) { return p.isAdmin && p.accessToken; });
                self._renderGrid(out);
                var focus = focusUserId || self.ctx.client.userId || self.store.lastUserId;
                var tile = focus && self.grid.querySelector('.pf-tile[data-user-id="' + focus + '"]');
                self.ctx.nav.refresh();
                if (tile) self.ctx.nav.focusElement(tile, { scroll: false });
                else self.ctx.nav.focusRow("pf-grid");
            });
        },

        // ------------------------------------------------------------------ render
        _renderGrid: function (list) {
            var self = this, client = this.ctx.client;
            var frag = doc.createDocumentFragment();
            if (!list) {
                for (var k = 0; k < 3; k++) {
                    var sk = el("div", "pf-tile skeleton-tile");
                    sk.appendChild(el("span", "pf-avatar skeleton"));
                    sk.appendChild(el("span", "pf-name skeleton"));
                    frag.appendChild(sk);
                }
                this.grid.replaceChildren(frag);
                return;
            }
            list.forEach(function (p, i) {
                var b = el("button", "pf-tile");
                b.type = "button";
                b.tabIndex = -1;
                b.dataset.navCol = String(i);
                b.dataset.userId = p.userId;
                b.setAttribute("aria-label", p.name);
                var av = el("span", "pf-avatar");
                av.style.setProperty("--pf-color", ui.avatarColor(p.userId));
                av.appendChild(el("span", "pf-initial", (p.name || "?").charAt(0).toUpperCase()));
                var src = client.userImageUrl(p.userId, p.imageTag, 320);
                if (src) {
                    var img = el("img");
                    img.alt = "";
                    img.draggable = false;
                    img.onload = function () { av.classList.add("has-img"); };
                    img.onerror = function () { img.remove(); };
                    img.src = src;
                    av.appendChild(img);
                }
                if (p.hasPassword && !p.accessToken) {
                    var lock = el("span", "pf-lock");
                    lock.innerHTML = ICONS.lock;
                    av.appendChild(lock);
                }
                if (p.userId === client.userId && client.isAuthenticated()) b.classList.add("is-current");
                b.appendChild(av);
                b.appendChild(el("span", "pf-name", p.name));
                b.addEventListener("click", function () { self.select(p); });
                frag.appendChild(b);
            });
            var add = el("button", "pf-tile pf-add-tile");
            add.type = "button";
            add.tabIndex = -1;
            add.dataset.navCol = String(list.length);
            var aav = el("span", "pf-avatar add");
            aav.innerHTML = ICONS.plus;
            add.appendChild(aav);
            add.appendChild(el("span", "pf-name", "Add Profile"));
            add.addEventListener("click", function () { self.setMode("add"); });
            frag.appendChild(add);
            this.grid.replaceChildren(frag);
            this._renderAuto();
        },

        _renderAuto: function () {
            var on = !!this.store.autoSignIn;
            var b = doc.getElementById("pf-auto");
            b.classList.toggle("is-on", on);
            b.setAttribute("aria-pressed", on ? "true" : "false");
            doc.getElementById("pf-auto-state").textContent = on ? "On" : "Off";
        },

        _adminToken: function () {
            var c = this.ctx.client;
            if (c.isAuthenticated() && c.isAdmin()) return c.accessToken;
            var a = this.adminProfiles[0];
            return a ? a.accessToken : "";
        },

        _renderAdd: function () {
            var admin = !!this._adminToken();
            var create = doc.getElementById("pf-add-create");
            create.classList.toggle("is-disabled", !admin);
            create.querySelector(".pf-choice-sub").textContent = admin
                ? "Make a new account on this Jellyfin server"
                : "Needs an administrator profile on this switcher";
            var quick = doc.getElementById("pf-add-quick");
            quick.hidden = true;
            this.ctx.client.quickConnectEnabled().then(function (on) { quick.hidden = !on; });
            this.ctx.nav.refresh();
        },

        // ------------------------------------------------------------------ sign in
        select: function (p) {
            var self = this, client = this.ctx.client;
            if (this.busy) return;
            this.busy = true;
            this.root.classList.add("is-busy");
            var tile = this.grid.querySelector('.pf-tile[data-user-id="' + p.userId + '"]');
            if (tile) tile.classList.add("is-signing-in");
            this.status("Signing in as " + p.name + "…");
            var server = { serverUrl: client.serverUrl, serverId: client.serverId, serverName: client.serverName };
            var previous = client.isAuthenticated() ? client.getSession() : null;     // switching from home: undo on failure
            var previousUser = client.user;
            var password = null;

            function withToken() {
                if (!p.accessToken) return Promise.resolve(false);
                client.setSession(Object.assign({}, server, { userId: p.userId, userName: p.name, accessToken: p.accessToken }));
                return client.validateSession().then(function () { return true; }, function (err) {
                    if (err.kind !== "auth") throw err;
                    p.accessToken = "";                                   // revoked: forget it and sign in again
                    client.setSession(server);
                    return false;
                });
            }
            function askPassword() {
                self.status("");
                return self._ask("Password for " + p.name, "").then(function (r) {
                    if (!r.ok) { var e = new Error("cancelled"); e.kind = "cancelled"; throw e; }
                    password = r.text;
                    self.status("Signing in as " + p.name + "…");
                    return client.authenticateByName(p.name, r.text);
                });
            }
            function withPassword() {
                if (p.hasPassword) return askPassword();
                return client.authenticateByName(p.name, "").catch(function (err) {   // the server says it has one after all
                    if (err.kind !== "auth") throw err;
                    p.hasPassword = true;
                    return askPassword();
                });
            }

            withToken().then(function (ok) { return ok ? null : withPassword(); }).then(function () {
                var u = client.user || {};
                self._upsert({ userId: client.userId, name: client.userName || p.name, accessToken: client.accessToken,
                    hasPassword: p.hasPassword || !!password, imageTag: u.PrimaryImageTag || p.imageTag || "",
                    isAdmin: !!(u.Policy && u.Policy.IsAdministrator) });
                self.store.lastUserId = client.userId;
                return Promise.all([self.saveStore(), self.ctx.bridge.saveSession(client.getSession())]);
            }).then(function () {
                self._done();
                self.close();
                self.ctx.onSignedIn();
            }, function (err) {
                self._done();
                if (previous) { client.setSession(previous); client.user = previousUser; } else if (client.userId !== "" && !client.accessToken) client.clearSession();
                if (err.kind === "cancelled") return;
                self.status(err.kind === "auth" ? "Wrong password for " + p.name + ". Try again." : (err.message || "Could not sign in."), true);
            });
        },

        _done: function () {
            this.busy = false;
            this.root.classList.remove("is-busy");
            this.grid.querySelectorAll(".is-signing-in").forEach(function (t) { t.classList.remove("is-signing-in"); });
        },

        /** PS5 keyboard (AuraDeck) or a prompt (dev browser). The pad belongs to the keyboard meanwhile. */
        _ask: function (title, value) {
            var nav = this.ctx.nav;
            nav.enabled = false;
            return this.ctx.bridge.askText(title, value || "").then(function (r) { nav.enabled = true; return r; },
                function () { nav.enabled = true; return { ok: false, text: "" }; });
        },

        /** After Quick Connect (or any other sign-in done elsewhere): remember the signed-in account. */
        adoptCurrent: function () {
            var c = this.ctx.client;
            if (!c.isAuthenticated()) return Promise.resolve();
            var self = this;
            return this.loadStore().then(function () {
                var u = c.user || {};
                self._upsert({ userId: c.userId, name: c.userName, accessToken: c.accessToken, imageTag: u.PrimaryImageTag || "",
                    hasPassword: !!(u.HasPassword || u.HasConfiguredPassword), isAdmin: c.isAdmin() });
                self.store.lastUserId = c.userId;
                return self.saveStore();
            });
        },

        // ------------------------------------------------------------------ + Add Profile
        addExisting: function () {
            var self = this, client = this.ctx.client;
            if (this.busy) return;
            this._ask("Username", "").then(function (u) {
                var name = (u.text || "").trim();
                if (!u.ok || !name) return null;
                return self._ask("Password for " + name + " (leave empty if none)", "").then(function (pw) {
                    if (!pw.ok) return null;
                    self.busy = true;
                    self.status("Signing in as " + name + "…");
                    return client.authenticateOnly(name, pw.text).then(function (r) {
                        self._upsert({ userId: r.userId, name: r.name, accessToken: r.accessToken, hasPassword: !!pw.text,
                            imageTag: r.user.PrimaryImageTag || "", isAdmin: !!(r.user.Policy && r.user.Policy.IsAdministrator) });
                        return self.saveStore().then(function () { return r; });
                    });
                });
            }).then(function (r) {
                self.busy = false;
                if (!r) return;
                ui.toast(r.name + " was added to Who's Watching?");
                self.setMode("grid");
                return self.refresh(r.userId);
            }, function (err) {
                self.busy = false;
                self.status(err.message || "Could not sign in.", true);
            });
        },

        createProfile: function () {
            var self = this, client = this.ctx.client;
            if (this.busy) return;
            var admin = this._adminToken();
            if (!admin) {
                this.status("Creating a profile needs an administrator. Add an admin account first (Sign In to Existing Account).", true);
                return;
            }
            this._ask("New profile name", "").then(function (u) {
                var name = (u.text || "").trim();
                if (!u.ok || !name) return null;
                return self._ask("Password for " + name + " (optional)", "").then(function (pw) {
                    if (!pw.ok) return null;
                    self.busy = true;
                    self.status("Creating " + name + "…");
                    return client.createUser(name, pw.text, admin).then(function () {
                        return client.authenticateOnly(name, pw.text);
                    }).then(function (r) {
                        self._upsert({ userId: r.userId, name: r.name, accessToken: r.accessToken, hasPassword: !!pw.text,
                            imageTag: "", isAdmin: false });
                        return self.saveStore().then(function () { return r; });
                    });
                });
            }).then(function (r) {
                self.busy = false;
                if (!r) return;
                ui.toast("Profile " + r.name + " created");
                self.setMode("grid");
                return self.refresh(r.userId);
            }, function (err) {
                self.busy = false;
                var msg = err.status === 400 ? "Jellyfin refused that name (it may already be taken)." :
                          err.status === 403 ? "That administrator is not allowed to create profiles." : (err.message || "Could not create the profile.");
                self.status(msg, true);
            });
        },

        // ------------------------------------------------------------------ remove / sign out (Options)
        removePrompt: function (tileEl) {
            if (this.busy || this.mode !== "grid" || !tileEl || !tileEl.dataset.userId) return;
            var p = this.tiles.filter(function (t) { return t.userId === tileEl.dataset.userId; })[0];
            if (!p) return;
            var now = Date.now();
            if (this.armed.id === p.userId && now - this.armed.at < 3000) {
                this.armed = { id: null, at: 0 };
                this.remove(p);
                return;
            }
            this.armed = { id: p.userId, at: now };
            var btn = global.AuraGlyphs ? global.AuraGlyphs.name("options") : "Options";
            ui.toast("Press " + btn + " again to sign out " + p.name + " and remove it from this switcher.", 3000);
        },

        remove: function (p) {
            var self = this, client = this.ctx.client;
            if (p.accessToken) client.logoutToken(p.accessToken);              // revoke this PC's token (best effort)
            this.store.profiles = this.store.profiles.filter(function (x) { return !(x.userId === p.userId && (!x.serverId || x.serverId === client.serverId)); });
            if (p.isPublic && this.store.hidden.indexOf(p.userId) < 0) this.store.hidden.push(p.userId);
            if (this.store.lastUserId === p.userId) this.store.lastUserId = "";
            var current = client.isAuthenticated() && client.userId === p.userId;
            var done = this.saveStore();
            if (current) {                                                     // removed the profile that is signed in
                client.clearSession();
                done = done.then(function () { return self.ctx.bridge.clearSession(); });
                this.fromHome = false;
                doc.getElementById("pf-back-label").textContent = "Exit";
            }
            done.then(function () {
                ui.toast(p.name + " was removed from this switcher (the Jellyfin account is not deleted).", 3500);
                self.refresh();
            });
        },

        // ------------------------------------------------------------------ per-profile AuraFlix settings
        getPref: function (key, fallback) {
            var mine = (this.store.prefs || {})[this.ctx.client.userId] || {};
            return key in mine ? mine[key] : fallback;
        },

        setPref: function (key, value) {
            var uid = this.ctx.client.userId;
            if (!uid) return Promise.resolve(false);
            var self = this;
            return this.loadStore().then(function () {                   // never overwrite what another screen saved
                self.store.prefs = self.store.prefs || {};
                self.store.prefs[uid] = Object.assign({}, self.store.prefs[uid], (function () { var o = {}; o[key] = value; return o; })());
                return self.saveStore();
            });
        },

        toggleAuto: function () {
            this.store.autoSignIn = !this.store.autoSignIn;
            this._renderAuto();
            this.saveStore();
            ui.toast(this.store.autoSignIn ? "Auto-Sign In on: HyllFlix opens your last profile straight away." : "Auto-Sign In off: HyllFlix asks Who's Watching? on start.");
        }
    };

    AuraFlix.Profiles = Profiles;
})(window);
