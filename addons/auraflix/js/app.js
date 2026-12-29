(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["app"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * AuraFlix - app controller: boot, sign-in flow, home screen assembly, input wiring.
 *
 * Every screen is a layer of the spatial navigation engine (spatial-nav.js):
 *   "login"   - the sign-in card (one item per row)
 *   "home"    - topbar -> hero -> rails, Y-scrolling #app
 *   "details" - pushed on top of "home" by details.js
 *
 * Buttons on the home screen:
 *   A / Enter      Continue Watching & Next Up cards play; posters open details; hero buttons do what they say
 *   Triangle / Y   details for the focused title
 *   B / Escape     details -> close; home rails -> back to the hero; hero -> leave AuraFlix
 *   Square / X     Voice Search (opens Search listening)
 *   Films          top-nav tab: every film on the server by genre, sortable, paged poster grid (films.js)
 *   TV Shows       the same for series (films.js, ShowsView)
 *   Collections    top-nav tab + "Collections & Franchises" row -> Franchise Hub (collections.js)
 *
 * Cinematic transitions: the page starts under a black curtain (#af-curtain) that lifts once AuraDeck's XMB -> black
 * fade has finished (liftCurtain), and leaving AuraFlix drops it again before AuraDeck swaps the page out (exitApp).
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var ui = AuraFlix.ui;
    var doc = global.document;
    var $ = function (id) { return doc.getElementById(id); };

    var MAX_GENRE_RAILS = 4;           // per library type
    var RAIL_LIMIT = 24;
    var PARALLEL_REQUESTS = 4;
    var PLAY_ON_SELECT_ROWS = { resume: true, nextup: true };
    var LEAVE_FADE_MS = 340;           // fade to black before AuraDeck takes over (matches .af-curtain in the CSS)

    var state = {
        bridge: null,
        client: null,
        nav: new AuraFlix.SpatialNav(),
        details: null,
        player: null,
        profiles: null,                // "Who's Watching?"
        myList: null,                  // Jellyfin favourites
        myListItems: [],
        stillOffForSession: false,     // "Don't Ask Again" until AuraFlix is left
        homeRails: {},                 // rail id -> {r, title, kind, fetch} for in-place refreshes
        screen: "boot",                // "login" | "home"
        loginStep: "server",
        quickAbort: null,
        homeAbort: null,
        heroItem: null
    };

    // ------------------------------------------------------------------ boot
    function stage(name) { global.__auraflixStage = name; }

    /** First screen is up: hide the start-up screen and tell AuraDeck (it cancels its start-up watchdog). */
    function markBooted(screen) {
        if (global.__auraflixBooted) return;
        global.__auraflixBooted = true;
        stage("ready:" + screen);
        var b = $("boot");
        b.classList.add("done");
        setTimeout(function () { b.hidden = true; }, 400);
        try { state.bridge.booted(screen); } catch (e) { /* dev bridge */ }
        setTimeout(showWhatsNew, 1200);                             // once the start-up fade is done
    }

    /** First start after an update: that release's notes, once. */
    function showWhatsNew() {
        var b = state.bridge;
        if (!b || typeof b.whatsNew !== "function") return;
        b.whatsNew().then(function (w) {
            if (!w || !w.notes) return;
            var go = function () {
                if (state.player && state.player.busy) return;      // never over a film
                askConfirm({ kicker: "What's new", title: "HyllFlix " + w.version, sub: String(w.notes),
                             ok: "Got it", single: true, notes: true });
            };
            if (confirmResolve) setTimeout(go, 4000); else go();
        });
    }

    function boot() {
        state.nav.attach();
        state.nav.bar = $("topbar");                     // Films / TV Shows / Collections keep it as their first row
        stage("bridge");
        AuraFlix.connectBridge().then(function (bridge) {
            state.bridge = bridge;
            liftCurtain();
            stage("device-info");
            return bridge.info();
        }).then(function (info) {
            stage("init");
            state.appVersion = info.version || "";
            if (info.controller && window.AuraGlyphs)          // AuraDeck decides the button glyphs from here on
                AuraGlyphs.set(info.controller.theme, Object.assign({}, info.controller, { source: "host" }));
            state.client = new AuraFlix.JellyfinClient({
                clientName: "HyllFlix", clientVersion: info.version || "0.1.0",
                deviceName: info.deviceName || "HyllFlix", deviceId: info.deviceId
            });
            state.client.onAuthLost(function () {
                if (state.profiles && state.profiles.isOpen()) return;      // the switcher is testing a saved token
                ui.toast("Your Jellyfin session ended. Please sign in again.");
                signOutLocal();
            });
            state.myList = new AuraFlix.MyList({ client: state.client });
            state.myList.onChange(onMyListChange);
            state.details = new AuraFlix.Details({ client: state.client, nav: state.nav, onPlay: onPlay, myList: state.myList });
            // Collections & Franchise Hubs: the hub sits under Details (B from a title's details comes back to the hub)
            state.hub = new AuraFlix.Hub({ client: state.client, nav: state.nav, details: state.details, myList: state.myList });
            state.collections = new AuraFlix.CollectionsView({ client: state.client, nav: state.nav, myList: state.myList, hub: state.hub });
            state.hub.ctx.collections = state.collections;
            state.films = new AuraFlix.FilmsView({ client: state.client, nav: state.nav, details: state.details, myList: state.myList });
            state.shows = new AuraFlix.ShowsView({ client: state.client, nav: state.nav, details: state.details, myList: state.myList });
            state.search = new AuraFlix.Search({ client: state.client, bridge: state.bridge, nav: state.nav, details: state.details,
                onOptions: function (item) { state.myList.toggle(item); } });
            state.profiles = new AuraFlix.Profiles({ client: state.client, bridge: state.bridge, nav: state.nav,
                onSignedIn: function () { showHome(); },
                onExit: confirmExit,
                onChangeServer: function () { showLogin("server"); },
                relocate: function (err) { return relocateServer(err); },
                onQuickConnect: function () { showLogin("user"); startQuickConnect(); } });
            state.parental = new AuraFlix.Parental({ client: state.client, profiles: state.profiles, nav: state.nav });
            state.parental.load();                                         // device-wide PIN + rating level (disk)
            state.player = new AuraFlix.Player({ client: state.client, bridge: state.bridge, nav: state.nav, onEnded: afterPlayback,
                parental: state.parental,
                onUpNextCancelled: function (episode) {                       // "cancel back to the details screen"
                    if (state.screen !== "home") return;
                    var d = state.details, top = d.isOpen() ? d.stack[d.stack.length - 1] : null;
                    if (top && top.Id === (episode.SeriesId || episode.Id)) d.reload();     // already on that show
                    else d.open(episode, null);
                },
                upNextSeconds: 10,
                stillWatching: function () {                                   // per profile, On by default
                    return { enabled: !state.stillOffForSession && state.profiles.getPref("stillWatching", true) !== false,
                             episodes: 3, minutes: 120, timeoutSeconds: 300 };
                },
                onStillWatchingNever: function () { state.stillOffForSession = true; } });
            state.bridge.playerInfo().then(function (info) {
                var secs = info && info.config && info.config.up_next_seconds;
                if (secs) state.player.ctx.upNextSeconds = secs;
            }, function () {});
            if (!state.bridge.native) console.warn("[HyllFlix] development mode: the session token is kept in localStorage");
            stage("load-session");
            return state.bridge.loadSession();
        }).then(function (session) {
            stage("session");
            if (session && session.serverUrl) {
                try { state.client.setSession(session); } catch (e) { session = null; }
            }
            if (!state.client.serverUrl) return showLogin("server");
            // Who's Watching? - unless Auto-Sign In is on and the last profile is still signed in
            return state.profiles.loadStore().then(function (store) {
                if (state.client.isAuthenticated() && store.autoSignIn && store.lastUserId === state.client.userId) return resumeSession();
                return showProfiles();
            });
        }).catch(function (err) {
            console.error("[HyllFlix] start-up failed at stage " + global.__auraflixStage + ": " + (err && (err.stack || err.message) || err));
            try { showLogin("server", String(err && err.message || err)); } catch (e) { markBooted("error"); }
        });
    }

    function resumeSession() {
        stage("validate-session");
        return state.client.validateSession().then(function () {
            persist();                                  // keeps userName / legacyRoutes fresh
            showHome();
        }, function (err) {
            if (err.kind === "auth") {                  // token revoked or expired
                signOutLocal("That profile was signed out. Pick it again to sign in.");
                return;
            }
            return relocateServer(err).then(function (moved) {
                if (moved) return resumeSession();      // found it at its new address
                $("in-server").value = state.client.serverUrl;      // server offline: let the user retry or switch server
                showLogin("server", err.message);
            });
        });
    }

    /**
     * The saved server stopped answering: look for it on the home network in case it moved to a new address (the
     * router gave it another one). Follows the move only if AuraFlix.jf.movedServer finds exactly one safe new address
     * and that address answers, without the sign-in token, with this server's id and name. Resolves true when moved.
     */
    var relocating = null, relocateFailedAt = 0;
    function relocateServer(err) {
        var client = state.client;
        if (!err || (err.kind !== "network" && err.kind !== "timeout")) return Promise.resolve(false);
        if (!state.bridge || !state.bridge.discoverServers || !client.serverUrl || !client.serverId) return Promise.resolve(false);
        if (relocating) return relocating;
        if (Date.now() - relocateFailedAt < 30000) return Promise.resolve(false);      // just looked: don't keep asking
        var oldUrl = client.serverUrl, id = client.serverId, name = client.serverName;
        function no(reason) { state.bridge.log("server move: not followed: " + reason); return false; }
        state.bridge.log("server move: the saved address isn't answering, looking for the server on the network");
        relocating = state.bridge.discoverServers().then(function (found) {
            var r = AuraFlix.jf.movedServer(oldUrl, id, found);
            if (!r.address) return no(r.reason);
            return client.request("GET", "/System/Info/Public", { serverUrl: r.address, auth: false, token: "", timeoutMs: 5000 })
                .then(function (info) {
                    if (!info || info.Id !== id) return no("the new address answered with another server id");
                    if (name && (info.ServerName || "") !== name) return no("the new address answered with another server name");
                    if (client.serverUrl !== oldUrl) return no("the server was changed meanwhile");
                    client.serverUrl = r.address;
                    state.bridge.saveSession(client.getSession());
                    state.bridge.log("server move: followed (same id and name, same network)");
                    ui.toast("Your server moved to a new address: " + r.address);
                    return true;
                }, function (e) { return no("the new address didn't answer (" + e.kind + ")"); });
        }).then(function (moved) {
            relocating = null;
            if (!moved) relocateFailedAt = Date.now();
            return moved;
        }, function (e) {
            relocating = null;
            relocateFailedAt = Date.now();
            return no("discovery failed: " + (e && e.message || e));
        });
        return relocating;
    }

    function persist() {
        return state.bridge.saveSession(state.client.getSession());
    }

    function signOutLocal(message) {
        state.client.clearSession();
        state.bridge.clearSession();
        showProfiles(message);
    }

    /** "Who's Watching?" as its own screen (start-up, after sign-out, after connecting to a server). */
    function showProfiles(message) {
        state.screen = "profiles";
        doc.documentElement.classList.remove("screen-home");
        markBooted("profiles");
        if (state.quickAbort) { state.quickAbort.abort(); state.quickAbort = null; }
        if (state.homeAbort) state.homeAbort.abort();
        if (state.details) state.details.close();
        closeCollections();
        if (state.search) state.search.close();
        if (doc.activeElement && doc.activeElement.blur) doc.activeElement.blur();
        $("login").hidden = true;
        $("app").hidden = true;
        return state.profiles.open({ message: message || "" });
    }

    function signOut() {
        state.client.logout().then(function () {
            state.bridge.clearSession();
            showLogin("user");
        });
    }

    /** Fade in from black: once AuraDeck's own XMB -> black fade is done (it tells us how long that still takes). */
    function liftCurtain() {
        var c = $("af-curtain");
        if (!c || c.classList.contains("lifted")) return;
        var go = function (ms) {
            setTimeout(function () {
                requestAnimationFrame(function () { requestAnimationFrame(function () { c.classList.add("lifted"); }); });
            }, Math.max(0, Number(ms) || 0));
        };
        try { state.bridge.reveal().then(go, function () { go(0); }); } catch (e) { go(0); }
    }

    /** Cancel / OK dialog (Cancel focused; opts.single: just OK, opts.notes: left-aligned text). Its own nav layer: Left / Right between the buttons, Cross presses one,
     *  Circle = Cancel, nothing underneath reacts. opts: { kicker, title, sub, ok, danger } -> Promise<bool> */
    var confirmResolve = null;
    function askConfirm(opts) {
        if (confirmResolve) finishConfirm(false);
        var root = $("confirm-modal");
        $("cm-kicker").textContent = opts.kicker || "HyllFlix";
        $("cm-title").textContent = opts.title || "";
        $("cm-sub").textContent = opts.sub || "";
        $("btn-cm-ok").textContent = opts.ok || "OK";
        $("btn-cm-cancel").hidden = !!opts.single;                  // a notice: one button
        root.classList.toggle("danger", !!opts.danger);
        root.classList.toggle("notes", !!opts.notes);
        root.hidden = false;
        requestAnimationFrame(function () { root.classList.add("open"); });
        state.nav.pushLayer({ id: "confirm-modal", root: root, homeRow: "cm",
            onBack: function () { finishConfirm(false); return true; }, onOptions: function () {} });
        return new Promise(function (resolve) { confirmResolve = resolve; });
    }

    function finishConfirm(value) {
        var root = $("confirm-modal"), resolve = confirmResolve;
        confirmResolve = null;
        if (!root.hidden) { root.classList.remove("open"); root.hidden = true; }
        if (state.nav.layer("confirm-modal")) state.nav.popLayer("confirm-modal");
        if (resolve) resolve(value);
    }

    /** Back on HyllFlix's top level (home, profile picker, first sign-in step): ask first. Leaving because HyllOS asks
     *  (AuraFlix.app.exit) still goes straight to exitApp. */
    function confirmExit() {
        if (state.leaving || confirmResolve) return;
        if (state.player && state.player.busy) { state.player.stop(); return; }    // never leave a player orphaned
        state.bridge.log("exit: asking (Back on the top level)");
        askConfirm({ title: "Exit HyllFlix?", sub: "Are you sure you want to quit HyllFlix?", ok: "Exit" })
            .then(function (ok) { state.bridge.log("exit: " + (ok ? "chosen" : "cancelled")); if (ok) exitApp(); });
    }

    function exitApp() {
        if (state.player && state.player.busy) { state.player.stop(); return; }      // never leave a player orphaned
        if (state.leaving) return;
        state.leaving = true;
        state.nav.enabled = false;                      // no input while fading out and AuraDeck swaps the page out
        var c = $("af-curtain");
        if (c) c.classList.remove("lifted");
        doc.documentElement.classList.add("af-leaving");                // fade to black first...
        setTimeout(function () {
            teardown();                                 // ...then empty the page (nothing visible goes blank on screen)
            state.bridge.exit();
            if (!state.bridge.native) setTimeout(function () {             // dev: nothing takes the page away
                state.nav.enabled = true;
                state.leaving = false;
                doc.documentElement.classList.remove("af-leaving");
                if (c) c.classList.add("lifted");
            }, 300);
        }, LEAVE_FADE_MS);
    }

    // ------------------------------------------------------------------ sign-in
    function showLogin(step, error) {
        state.screen = "login";
        doc.documentElement.classList.remove("screen-home");
        markBooted("login");
        if (state.profiles) state.profiles.close();
        if (state.homeAbort) state.homeAbort.abort();
        if (state.details) state.details.close();
        closeCollections();
        if (state.search) state.search.close();
        $("app").hidden = true;
        $("login").hidden = false;
        setLoginStep(step || "server");
        if (error) setError(step || "server", error);
    }

    function setLoginStep(step) {
        state.loginStep = step;
        doc.querySelectorAll("#login [data-step]").forEach(function (s) { s.hidden = s.dataset.step !== step; });
        ["server", "user", "quick"].forEach(function (s) { setError(s, ""); });
        if (step === "server" && !$("in-server").value && state.client && state.client.serverUrl) $("in-server").value = state.client.serverUrl;
        if (step === "server") discoverServers();
        if (step === "user") {
            $("server-label").textContent = (state.client.serverName || "Jellyfin") + " · " + state.client.serverUrl;
            $("in-pass").value = "";
            $("btn-quick").hidden = true;
            state.client.quickConnectEnabled().then(function (on) { $("btn-quick").hidden = !on; state.nav.refresh(); });
        }
        if (doc.activeElement && doc.activeElement.blur) doc.activeElement.blur();
        state.nav.setLayer({
            id: "login", root: $("login"),
            homeRow: step === "user" && $("in-user").value ? "pass" : null,     // returning user: straight to the password
            onActivate: loginActivate,
            onBack: function () { loginBack(); return true; },
            onFocus: function (el) {
                // desktop browser: the selected field takes real keyboard input right away
                if (!state.bridge.native && el.classList.contains("field")) el.querySelector("input").focus({ preventScroll: true });
            }
        });
    }

    function loginActivate(el) {
        if (!el.classList.contains("field")) return false;          // buttons: normal click
        var input = el.querySelector("input");
        if (state.bridge.native) { editField(input); return true; }
        // desktop keyboard: Enter submits the step from the last box, otherwise moves on
        if (input.id === "in-server") connect();
        else if (input.id === "in-pass") signIn();
        else state.nav.move("down");
        return true;
    }

    function loginBack() {
        if (state.loginStep === "quick") cancelQuickConnect();
        else if (state.loginStep === "user") showProfiles();
        else confirmExit();
    }

    function setError(step, text) {
        var node = $("err-" + step);
        if (node) node.textContent = text || "";
    }

    function busy(button, on, label) {
        if (on) {
            button.dataset.label = button.textContent;
            button.disabled = true;
            button.textContent = label;
        } else {
            button.disabled = false;
            if (button.dataset.label) button.textContent = button.dataset.label;
        }
    }

    /** "Servers on your network" above the address box: the native side asks the home network (Jellyfin's discovery),
     *  each answer becomes a row; picking one fills the address in and connects. Typing an address still works. */
    var discGen = 0;
    function discoverServers() {
        if (!state.bridge.discoverServers) { $("disc").hidden = true; $("btn-rescan").hidden = true; return; }
        var gen = ++discGen, list = $("disc-list"), status = $("disc-status"), rescan = $("btn-rescan");
        $("disc").hidden = false;
        rescan.hidden = false;
        rescan.disabled = true;
        status.textContent = "Looking for servers on your network…";
        list.textContent = "";
        var show = function (found) {
            if (gen !== discGen || state.loginStep !== "server") return;
            found = Array.isArray(found) ? found : [];
            rescan.disabled = false;
            status.textContent = found.length ? "Servers on your network"
                                              : "No servers found on your network. Type the address below.";
            found.forEach(function (f, i) {
                if (!f || typeof f.address !== "string") return;
                var b = doc.createElement("button"), name = doc.createElement("b"), addr = doc.createElement("span");
                b.className = "btn disc-item";
                b.type = "button";
                b.tabIndex = -1;
                b.dataset.navRow = "disc-" + i;
                b.dataset.navCol = "0";
                name.textContent = f.name || "Jellyfin";                   // text only: answers come from the network
                addr.textContent = f.address.replace(/^https?:\/\//i, "");
                b.appendChild(name);
                b.appendChild(addr);
                b.addEventListener("click", function () { $("in-server").value = f.address; connect(); });
                list.appendChild(b);
            });
            var top = state.nav.top();
            if (found.length && top && top.id === "login" && !top.touched) top.homeRow = "disc-0";   // first server selected
            state.nav.refresh();
        };
        state.bridge.discoverServers().then(show, function () { show([]); });
    }

    function connect() {
        var btn = $("btn-connect");
        setError("server", "");
        busy(btn, true, "Connecting…");
        state.client.probeServer($("in-server").value).then(function (info) {
            busy(btn, false);
            $("in-server").value = info.serverUrl;
            var go = function () {
                state.bridge.saveSession({ serverUrl: info.serverUrl, serverId: info.serverId, serverName: info.serverName });
                showProfiles();
            };
            if (!AuraFlix.jf.isUnencryptedInternet(info.serverUrl)) return go();
            askConfirm({ kicker: "Security", title: "This connection isn't encrypted",
                         sub: "This server's address starts with http://, so your password and what you watch cross the internet " +
                              "unencrypted. If your server has an https:// address, use that instead.",
                         ok: "Continue anyway", danger: true })
                .then(function (ok) { if (ok) go(); else state.nav.refresh(); });
        }, function (err) {
            busy(btn, false);
            setError("server", err.message);
            state.nav.refresh();
        });
    }

    function signIn() {
        var btn = $("btn-signin");
        var user = $("in-user").value.trim();
        if (!user) { setError("user", "Enter your username."); state.nav.focusRow("user"); return; }
        busy(btn, true, "Signing in…");
        state.client.authenticateByName(user, $("in-pass").value).then(function () {
            $("in-pass").value = "";                          // the password is never stored anywhere
            busy(btn, false);
            return persist().then(function () { return state.profiles.adoptCurrent(); }).then(showHome);
        }, function (err) {
            busy(btn, false);
            $("in-pass").value = "";
            setError("user", err.message);
            state.nav.focusRow("pass");
        });
    }

    function startQuickConnect() {
        setLoginStep("quick");
        $("qc-code").textContent = "------";
        var abort = new AbortController();
        state.quickAbort = abort;
        state.client.quickConnectInitiate().then(function (qc) {
            if (abort.signal.aborted) return;
            $("qc-code").textContent = qc.code;
            return state.client.quickConnectWait(qc.secret, abort.signal).then(function () {
                state.quickAbort = null;
                return persist().then(function () { return state.profiles.adoptCurrent(); }).then(showHome);
            });
        }).catch(function (err) {
            if (err.kind === "aborted") return;
            setError("quick", err.message);
        });
    }

    function cancelQuickConnect() {
        if (state.quickAbort) state.quickAbort.abort();
        state.quickAbort = null;
        showProfiles();
    }

    /** Text entry inside AuraDeck: the PS5 on-screen keyboard, then straight on to the next row. */
    function editField(input) {
        var label = input.closest(".field").querySelector("span").textContent;
        state.nav.enabled = false;                             // the keyboard dialog owns the pad meanwhile
        state.bridge.askText(label, input.type === "password" ? "" : input.value).then(function (r) {
            state.nav.enabled = true;
            if (r.ok) {
                input.value = r.text;
                state.nav.move("down");
            }
        });
    }

    function wireLogin() {
        $("btn-connect").addEventListener("click", connect);
        $("btn-rescan").addEventListener("click", discoverServers);
        $("btn-signin").addEventListener("click", signIn);
        $("btn-quick").addEventListener("click", startQuickConnect);
        $("btn-quick-cancel").addEventListener("click", cancelQuickConnect);
        $("btn-change-server").addEventListener("click", function () { setLoginStep("server"); });
        $("btn-cm-cancel").addEventListener("click", function () { finishConfirm(false); });
        $("btn-cm-ok").addEventListener("click", function () { finishConfirm(true); });
        doc.querySelectorAll("#login .field input").forEach(function (input) {         // mouse click into a box
            input.addEventListener("focus", function () { state.nav.focusElement(input.closest(".field"), { scroll: false }); });
        });
    }

    // ------------------------------------------------------------------ home
    function limiter(n) {
        var active = 0, queue = [];
        function pump() {
            while (active < n && queue.length) {
                var job = queue.shift();
                active++;
                job.fn().then(job.resolve, job.reject).finally(function () { active--; pump(); });
            }
        }
        return function (fn) {
            return new Promise(function (resolve, reject) { queue.push({ fn: fn, resolve: resolve, reject: reject }); pump(); });
        };
    }

    function shuffle(list) {
        var a = list.slice();
        for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; }
        return a;
    }

    function homeLayer() {
        return {
            id: "home", root: $("app"), scroller: $("app"), homeRow: "hero", topRows: ["topbar", "hero"], lead: [$("topbar")],
            vAlign: "anchor", anchorRatio: 0.15,
            onBack: function (nav) {
                // B bubbles up: from any rail (or the topbar) back to the hero first, then out to the XMB
                var cur = nav.current();
                if (cur && cur.rowId !== "hero" && nav.focusRow("hero")) return true;
                if (cur && cur.rowId !== "hero") {                   // no hero (empty library art): first content row
                    var first = nav.top().rows().filter(function (r) { return r.dataset.navRow !== "topbar"; })[0];
                    if (first && first.dataset.navRow !== cur.rowId && nav.focusRow(first.dataset.navRow)) return true;
                }
                confirmExit();                                      // last step out: ask first
                return true;
            },
            onOptions: function (el) {                              // Options / Triangle / Y: + My List
                var item = ui.itemOf(el) || (el.closest("#hero") ? state.heroItem : null);
                if (item) state.myList.toggle(item);
            },
            onSquare: function () {                                 // Square / X: Voice Search from anywhere on home
                if (state.search) state.search.open($("btn-search"), { voice: true });
                return true;
            }
        };
    }

    function showHome() {
        state.screen = "home";
        doc.documentElement.classList.add("screen-home");
        markBooted("home");
        if (state.quickAbort) { state.quickAbort.abort(); state.quickAbort = null; }
        if (state.homeAbort) state.homeAbort.abort();
        var abort = new AbortController();
        state.homeAbort = abort;
        var signal = abort.signal;
        var client = state.client;
        var nav = state.nav;

        if (doc.activeElement && doc.activeElement.blur) doc.activeElement.blur();
        $("login").hidden = true;
        $("app").hidden = false;
        $("app").scrollTop = 0;
        $("who-name").textContent = client.userName;
        var avatar = $("who-avatar");
        avatar.textContent = (client.userName || "?").charAt(0).toUpperCase();
        avatar.style.background = ui.avatarColor(client.userId);
        var tag = client.user && client.user.PrimaryImageTag;
        if (tag) {
            var pic = new Image();
            pic.onload = function () { avatar.textContent = ""; avatar.style.background = 'center / cover url("' + pic.src.replace(/"/g, "%22") + '")'; };
            pic.src = client.userImageUrl(client.userId, tag, 96);
        }
        state.myList.reset();
        state.myListItems = [];
        var hero = $("hero");
        hero.hidden = false;
        hero.classList.add("loading");
        state.heroItem = null;
        var rails = $("rails");
        rails.replaceChildren();
        state.homeRails = {};
        nav.setLayer(homeLayer());

        var run = limiter(PARALLEL_REQUESTS);
        var opts = { signal: signal };

        function rail(id, title, kind, fetcher, minItems, extra) {
            var r = ui.createRail(rails, Object.assign({ id: id, title: title, kind: kind }, extra));
            state.homeRails[id] = { r: r, title: title, kind: kind, fetch: fetcher, extra: extra };
            return run(fetcher).then(function (items) {
                if (signal.aborted) return [];
                if (!items || items.length < (minItems || 1)) { r.remove(); nav.refresh(); return []; }
                r.fill(items, client, function (item, card) { onCardActivate(id, item, card); });
                nav.refresh();
                return items;
            }, function (err) {
                if (err.kind !== "aborted") console.warn("[HyllFlix] rail '" + title + "' failed:", err.message);
                r.remove();
                nav.refresh();
                return [];
            });
        }

        // Fixed order: rails are placed immediately (skeletons) and filled as each request lands.
        var resumeP = rail("resume", "Continue Watching", "landscape", function () { return client.getResume({}, opts); });
        rail("mylist", "My List", "poster", function () {
            return client.getFavorites(opts).then(function (items) {
                state.myList.seed(items);
                state.myListItems = items.slice();
                return items;
            });
        });
        // Seasonal Spotlight (Halloween / Christmas / Valentine's): only inside its dates, and gone when nothing matches
        var season = AuraFlix.seasonal.activeTheme();
        var seasonalP = season ? rail("seasonal", season.title, "poster", function () {
            return AuraFlix.seasonal.fetchTheme(client, season, opts, run);
        }, 1, { icon: season.icon, className: "rail-seasonal season-" + season.id, subtitle: seasonSubtitle(season) }) : Promise.resolve([]);
        state.season = season;
        rail("nextup", "Next Up", "landscape", function () { return client.getNextUp({}, opts); });
        // "Because You Watched [title]": the latest finished movie / show -> /Items/{id}/Similar (no history or no matches: no row)
        var seed = null;
        rail("because", function () { return "Because You Watched " + (seed ? seed.Name : ""); }, "poster", function () {
            return client.getLastWatched(opts).then(function (item) {
                if (!item) return [];
                seed = item;
                return client.getSimilar(item.Id, 15, opts).then(function (list) {
                    return list.filter(function (i) { return i.Id !== item.Id && (i.Type === "Movie" || i.Type === "Series"); });
                });
            });
        }, 1, { className: "rail-because" });
        // Collections & Franchises (Jellyfin BoxSets): 16:9 franchise cards; one without art borrows its first film's backdrop
        rail("collections", "Collections & Franchises", "collection", function () {
            return client.getCollections({ limit: RAIL_LIMIT }, opts);
        }, 1, { className: "rail-collections" }).then(function (items) {
            var spec = state.homeRails.collections;
            if (items.length && spec && spec.r.el.isConnected) AuraFlix.collections.fillMissingArt(spec.r.el, client, signal);
        });

        client.getViews().then(function (views) {
            if (signal.aborted) return;
            var movieLibs = views.filter(function (v) { return v.CollectionType === "movies"; });
            var showLibs = views.filter(function (v) { return v.CollectionType === "tvshows"; });
            var latestPs = [];

            movieLibs.concat(showLibs).forEach(function (lib) {
                var type = lib.CollectionType === "movies" ? "Movies" : "TV Shows";
                var title = movieLibs.length + showLibs.length > 2 ? "Recently Added in " + lib.Name : "Recently Added " + type;
                latestPs.push(rail("latest-" + lib.Id, title, "poster", function () {
                    return client.getLatest(lib.Id, { limit: RAIL_LIMIT }, opts);
                }));
            });

            pickHero(latestPs, resumeP, signal, season, seasonalP);

            // Movie genre rails come before TV genre rails: their placeholders are created in this order up front.
            function genreRails(libs, itemType, label) {
                var slots = [];
                libs.forEach(function (lib) {
                    var host = ui.el("div", "rail-group");
                    rails.appendChild(host);
                    slots.push(run(function () { return client.getGenres(lib.Id, itemType, opts); }).then(function (genres) {
                        if (signal.aborted) return;
                        shuffle(genres).slice(0, MAX_GENRE_RAILS).forEach(function (g) {
                            var r = ui.createRail(host, { id: "genre-" + lib.Id + "-" + g.Id, title: g.Name + " " + label, kind: "poster" });
                            run(function () {
                                return client.getItems({ parentId: lib.Id, genreIds: g.Id, includeItemTypes: itemType, recursive: true,
                                    sortBy: "Random", limit: RAIL_LIMIT, enableTotalRecordCount: false }, opts)
                                    .then(function (res) { return res.Items || []; });
                            }).then(function (items) {
                                if (signal.aborted) return;
                                if (items.length < 3) { r.remove(); nav.refresh(); return; }
                                r.fill(items, client, function (item, card) { onCardActivate(r.el.dataset.navRow, item, card); });
                                nav.refresh();
                            }, function () { r.remove(); nav.refresh(); });
                        });
                    }, function () { host.remove(); }));
                });
                return slots;
            }
            genreRails(movieLibs, "Movie", "Movies");
            genreRails(showLibs, "Series", "TV Shows");

            if (!movieLibs.length && !showLibs.length) {
                rails.appendChild(ui.el("p", "empty-note", "No movie or TV libraries are shared with " + client.userName + "."));
            }
        }, function (err) {
            if (err.kind === "aborted") return;
            ui.toast(err.message, 5000);
            ui.renderHero(null, client);
            nav.refresh();
        });
    }

    /** Hero: a random unwatched recent movie/show with a backdrop, else the first in-progress item, else nothing. */
    function pickHero(latestPs, resumeP, signal, season, seasonalP) {
        var seasonalHero = null;
        Promise.all(latestPs).then(function (lists) {
            if (signal.aborted) return;
            // In season, usually (HERO_CHANCE) one of the top two seasonal titles with artwork - waited for 3 s at most
            if (season && Math.random() < AuraFlix.seasonal.HERO_CHANCE) {
                var timeout = new Promise(function (r) { setTimeout(function () { r([]); }, 3000); });
                return Promise.race([seasonalP, timeout]).then(function (items) {
                    var art = (items || []).filter(function (i) { return i.BackdropImageTags && i.BackdropImageTags.length; }).slice(0, 2);
                    if (art.length) { seasonalHero = art[Math.floor(Math.random() * art.length)]; return seasonalHero; }
                    return regular(lists);
                });
            }
            return regular(lists);
        }).then(function (item) {
            if (signal.aborted) return;
            state.heroItem = item;
            ui.renderHero(item, state.client, {
                onPlay: onPlay,
                onDetails: function (it) { state.details.open(it, doc.querySelector("#hero .btn-ghost")); }
            });
            var heroMeta = doc.querySelector("#hero .hero-meta");
            if (item && heroMeta && seasonalHero === item) {               // "Holiday Favorite" chip on a seasonal hero
                var chip = ui.el("span", "seasonal-chip season-" + season.id);
                chip.innerHTML = season.icon;                              // static icon markup only
                chip.appendChild(doc.createTextNode(season.short));
                heroMeta.insertBefore(chip, heroMeta.firstChild);
            }
            if (item && heroMeta) ui.loadTechBadges(heroMeta, item, state.client, signal);      // 4K · HDR · 5.1 on the banner
            state.nav.refresh();
        });

        function regular(lists) {
            var pool = [].concat.apply([], lists).filter(function (i) { return i.BackdropImageTags && i.BackdropImageTags.length; });
            var fresh = pool.filter(function (i) { return !(i.UserData && i.UserData.Played); });
            var pick = shuffle(fresh.length ? fresh : pool)[0];
            if (pick) return pick;
            return resumeP.then(function (resume) { return resume[0] || null; });
        }
    }

    function seasonSubtitle(season) {
        var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        return "Seasonal Spotlight \u00b7 until " + months[season.to[0] - 1] + " " + season.to[1];
    }

    // ------------------------------------------------------------------ actions
    function onCardActivate(rowId, item, card) {
        if (item.Type === "BoxSet") state.hub.open(item, card);                 // a collection (its row, or My List)
        else if (PLAY_ON_SELECT_ROWS[rowId]) onPlay(item, { fromStart: false });
        else state.details.open(item, card);
    }

    function closeCollections() {
        if (state.hub) state.hub.close();
        if (state.collections) state.collections.close();
        if (state.films) state.films.close();
        if (state.shows) state.shows.close();
    }

    /** My List changed (any screen): the home row follows live - added titles go to the front. */
    function onMyListChange(id, fav) {
        if (state.screen !== "home" || !state.homeRails.mylist) return;
        var client = state.client, nav = state.nav, spec = state.homeRails.mylist;
        var signal = state.homeAbort ? state.homeAbort.signal : null;
        function render() {
            var items = state.myListItems;
            if (!items.length) { spec.r.remove(); nav.refresh(); return; }
            if (!spec.r.el.isConnected) {                          // the row was empty: put it back under Continue Watching
                spec.r = ui.createRail($("rails"), { id: "mylist", title: spec.title, kind: spec.kind });
                var resume = state.homeRails.resume && state.homeRails.resume.r.el;
                var rails = $("rails");
                rails.insertBefore(spec.r.el, resume && resume.isConnected ? resume.nextSibling : rails.firstChild);
            }
            spec.r.fill(items, client, function (it, card) { onCardActivate("mylist", it, card); });
            nav.refresh();
        }
        if (!fav) {
            state.myListItems = state.myListItems.filter(function (i) { return i.Id !== id; });
            render();
            return;
        }
        if (state.myListItems.some(function (i) { return i.Id === id; })) return;
        client.getItem(id).then(function (full) {
            if (signal && signal.aborted) return;
            if (state.myListItems.some(function (i) { return i.Id === id; })) return;
            state.myListItems.unshift(full);
            render();
        }, function () {});
    }

    function onPlay(item, opts) {
        state.player.play(item, opts || {});
    }

    /**
     * Back from the player: the Stopped report is already on the server (Python waits for it before saying "ended"),
     * so Continue Watching / Next Up and the played title's cards are refreshed in place - no page reload, the focus
     * stays where it was (or moves to the neighbour if the title left Continue Watching).
     */
    function afterPlayback(item, result) {
        if (state.screen !== "home") return;
        var client = state.client, nav = state.nav, rails = $("rails");
        var signal = state.homeAbort ? state.homeAbort.signal : null;
        ["resume", "nextup"].forEach(function (id) {
            var spec = state.homeRails[id];
            if (!spec) return;
            spec.fetch().then(function (items) {
                if (signal && signal.aborted) return;
                if (!items.length) { spec.r.remove(); nav.refresh(); return; }
                if (!spec.r.el.isConnected) {                          // the rail was empty before: put it back in place
                    spec.r = ui.createRail(rails, { id: id, title: spec.title, kind: spec.kind });
                    var resume = state.homeRails.resume && state.homeRails.resume.r.el;
                    var anchor = id === "nextup" && resume && resume.isConnected ? resume.nextSibling : rails.firstChild;
                    rails.insertBefore(spec.r.el, anchor);
                }
                spec.r.fill(items, client, function (it, card) { onCardActivate(id, it, card); });
                nav.refresh();
            }, function () {});
        });
        var ids = ((result && result.chain) || [item.Id]).slice();
        if (ids.indexOf(item.Id) < 0) ids.push(item.Id);
        if (item.SeriesId) ids.push(item.SeriesId);
        ids.filter(Boolean).forEach(function (id) {
            client.getItem(id).then(function (fresh) {
                if (signal && signal.aborted) return;
                doc.querySelectorAll('#rails .rail:not([data-nav-row="resume"]):not([data-nav-row="nextup"]) .card[data-item-id="' + id + '"]')
                    .forEach(function (card) { ui.replaceCard(card, fresh, client); });
                if (state.hub) state.hub.refreshItem(fresh);                    // watched tick on the Franchise Hub too
                if (state.films) state.films.refreshItem(fresh);                // ... and on the Films grid
                if (state.shows) state.shows.refreshItem(fresh);                // ... and the TV Shows grid
                nav.refresh();
            }, function () {});
        });
        if (state.details) state.details.reload();
    }

    // ------------------------------------------------------------------ wiring
    function wireApp() {
        // the bar also shows over Films / TV Shows / Collections: going somewhere else from there closes that screen first
        var leaveBrowse = function (keep) {
            ["films", "shows", "collections"].forEach(function (k) {
                var v = state[k];
                if (v && v !== keep && v.isOpen()) v.close();
            });
        };
        $("btn-search").addEventListener("click", function () { leaveBrowse(); if (state.search) state.search.open($("btn-search")); });
        $("btn-films").addEventListener("click", function () { leaveBrowse(state.films); if (state.films) state.films.open($("btn-films")); });
        $("btn-shows").addEventListener("click", function () { leaveBrowse(state.shows); if (state.shows) state.shows.open($("btn-shows")); });
        $("btn-collections").addEventListener("click", function () {
            leaveBrowse(state.collections);
            if (state.collections) state.collections.open($("btn-collections"));
        });
        $("btn-settings").addEventListener("click", openSettings);
        $("st-still").addEventListener("click", function () {
            var on = state.profiles.getPref("stillWatching", true) === false;       // flip
            state.profiles.setPref("stillWatching", on).then(function () { renderSettings(); });
            if (on) state.stillOffForSession = false;                             // switching it on again re-arms it now
            renderSettings(on);
            ui.toast(on ? "We'll check that someone is still watching." : "HyllFlix won't ask \u201cAre you still watching?\u201d anymore.");
        });
        $("st-saver").addEventListener("click", function () { stepSaver(1, true); });              // Cross: next choice
        $("st-pc-level").addEventListener("click", function () { stepLevel(1, true); });          // Cross: next level
        $("st-pc-unrated").addEventListener("click", function () {
            var p = state.parental;
            unlockSettings().then(function (ok) {
                if (!ok) return;
                var on = !p.unratedLocked();
                return p.setUnrated(on).then(function () {
                    renderSettings();
                    ui.toast(on ? "Unrated titles now need the PIN too." : "Unrated titles play without the PIN.");
                });
            });
        });
        $("st-pc-pin").addEventListener("click", function () {
            var p = state.parental;
            unlockSettings().then(function (ok) {
                if (!ok) return false;
                return p.createFlow();
            }).then(function (made) {
                if (!made) return;
                return p.setLevel(p.level().id).then(function () { ui.toast("Parental Controls PIN changed."); });
            });
        });
        $("st-reset").addEventListener("click", clearPersonalDataFlow);
        $("st-update").addEventListener("click", onUpdateRow);
        $("st-report").addEventListener("click", reportProblem);
        $("st-logs").addEventListener("click", function () { state.bridge.openLogs(); });
        $("btn-profile").addEventListener("click", function () {         // Who's Watching? over the home screen
            leaveBrowse();
            if (state.profiles) state.profiles.open({ fromHome: true });
        });
        var app = $("app"), bar = $("topbar");
        app.addEventListener("scroll", function () { bar.classList.toggle("solid", app.scrollTop > 40); }, { passive: true });
        doc.documentElement.classList.add("using-pad");    // AuraDeck is pad-first; the first mouse move switches
    }

    // ------------------------------------------------------------------ settings (per profile)
    function renderSettings(forceOn) {
        var on = typeof forceOn === "boolean" ? forceOn : state.profiles.getPref("stillWatching", true) !== false;
        var row = $("st-still");
        row.classList.toggle("is-on", on);
        row.setAttribute("aria-pressed", on ? "true" : "false");
        $("st-still-state").textContent = on ? "On" : "Off";
        $("st-still-note").hidden = !(on && state.stillOffForSession);
        $("st-sub").textContent = "For " + (state.client.userName || "this profile") + " on this PC";
        var mins = saverMinutes();
        $("st-saver-state").textContent = mins ? mins + " min" : "Off";
        $("st-saver").classList.toggle("is-on", mins > 0);
        $("st-saver-desc").textContent = mins
            ? "Show artwork from your library after " + mins + " minutes without pressing anything"
            : "The screen stays as it is when you leave HyllFlix idle";
        var p = state.parental;
        if (!p) return;
        var lvl = p.level(), active = p.active();
        $("st-pc-level-state").textContent = lvl.label;
        $("st-pc-level").classList.toggle("is-on", active);
        $("st-pc-level-desc").textContent = active
            ? "A PIN is needed to play titles rated " + lvl.label + (p.unratedLocked() ? ", and Unrated titles" : "")
            : "Nothing is locked. Choose a rating to set a 4-digit PIN.";
        var un = $("st-pc-unrated"), unOn = p.unratedLocked();
        un.hidden = !active;
        un.classList.toggle("is-on", unOn);
        un.setAttribute("aria-pressed", unOn ? "true" : "false");
        $("st-pc-unrated-state").textContent = unOn ? "On" : "Off";
        $("st-pc-pin").hidden = !active;
        renderUpdate();
        renderHelp();
    }

    // ------------------------------------------------------------------ updates (Rust HyllFlix: GitHub releases)
    // idle -> checking -> latest | ready -> downloading -> installing (HyllFlix closes, the installer opens it again)
    /** Help & Feedback rows (native app only). */
    function renderHelp() {
        var ok = !!(state.bridge && typeof state.bridge.reportProblem === "function");
        $("st-help-head").hidden = $("st-report").hidden = $("st-logs").hidden = !ok;
    }

    /** Report a Problem: versions and screen only (no server address, account or titles), then GitHub in the browser. */
    function reportProblem() {
        var row = $("st-report"), st = $("st-report-state");
        if (row.disabled) return;
        row.disabled = true;
        st.textContent = "…";
        var dpr = global.devicePixelRatio || 1;
        var page = { screen: Math.round(screen.width * dpr) + "x" + Math.round(screen.height * dpr) + " @" + dpr + "x", server: "" };
        var withServer = state.client && state.client.serverUrl
            ? state.client.request("GET", "/System/Info/Public", { auth: false, timeoutMs: 3000 })
                .then(function (i) { page.server = (i && i.Version) || ""; }, function () {})
            : Promise.resolve();
        withServer.then(function () { return state.bridge.reportProblem(page); }).then(function (r) {
            st.textContent = r && r.copied ? "Details copied" : "Opened";
            $("st-report-desc").textContent = r && r.copied
                ? "Details copied: paste them into the report in your browser (Ctrl+V)"
                : "Couldn't copy the details: describe your PC in the report instead";
        }, function () {
            st.textContent = "Failed";
        }).then(function () { row.disabled = false; });
    }

    var upd = { phase: "idle", info: null, error: "", got: 0, total: 0 };

    function renderUpdate() {
        var b = state.bridge, row = $("st-update");
        var ok = !!(b && typeof b.checkUpdate === "function");
        $("st-upd-head").hidden = row.hidden = !ok;
        $("st-update-bar").hidden = true;
        if (!ok) return;
        var cur = (upd.info && upd.info.current) || state.appVersion || "";
        var next = upd.info && upd.info.version;
        var title = "Check For Updates", desc = cur ? "You have HyllFlix " + cur : "", st = "";
        if (upd.phase === "checking") st = "Checking\u2026";
        else if (upd.phase === "latest") { desc = "HyllFlix " + cur + " is the newest version"; st = "Up to date"; }
        else if (upd.phase === "ready") {
            var note = String(upd.info.notes || "").split(/\r?\n/).filter(Boolean)[0] || "A new version is ready";
            title = "Install HyllFlix " + next;
            desc = note + " \u00b7 HyllFlix restarts to finish";
            st = "New";
        } else if (upd.phase === "downloading" || upd.phase === "installing") {
            var pct = upd.total ? Math.min(100, Math.round(upd.got * 100 / upd.total)) : 0;
            title = upd.phase === "installing" ? "Installing HyllFlix " + next : "Downloading HyllFlix " + next;
            desc = upd.phase === "installing" ? "HyllFlix will close and open again by itself"
                 : (upd.total ? (upd.got / 1048576).toFixed(1) + " of " + (upd.total / 1048576).toFixed(1) + " MB" : "Starting\u2026");
            st = upd.phase === "installing" ? "" : pct + "%";
            var bar = $("st-update-bar");
            bar.hidden = false;
            bar.firstElementChild.style.width = (upd.phase === "installing" ? 100 : pct) + "%";
        } else if (upd.phase === "error") { desc = upd.error; st = "Try again"; }
        $("st-update-title").textContent = title;
        $("st-update-desc").textContent = desc;
        $("st-update-state").textContent = st;
        row.classList.toggle("is-new", upd.phase === "ready");
        row.classList.toggle("is-error", upd.phase === "error");
    }

    function onUpdateRow() {
        if (upd.phase === "checking" || upd.phase === "downloading" || upd.phase === "installing") return;
        if (upd.phase === "ready") return installUpdate();
        upd.phase = "checking";
        renderUpdate();
        state.bridge.checkUpdate().then(function (info) {
            upd.info = info;
            upd.phase = info && info.available ? "ready" : "latest";
            renderUpdate();
        }, function (e) {
            upd.phase = "error";
            upd.error = String((e && e.message) || e || "Couldn't check for updates.");
            renderUpdate();
        });
    }

    function installUpdate() {
        var v = upd.info.version;
        askConfirm({ kicker: "Updates", title: "Install HyllFlix " + v + "?", ok: "Install",
                     sub: "HyllFlix downloads the update, closes, installs it and opens again by itself. " +
                          "It takes about a minute. You stay signed in." })
            .then(function (ok) {
                if (!ok) return;
                upd.phase = "downloading"; upd.got = 0; upd.total = 0;
                renderUpdate();
                state.bridge.installUpdate(function (ev) {
                    if (ev.phase === "download") { upd.got = ev.got || 0; upd.total = ev.total || 0; }
                    else if (ev.phase === "installing") upd.phase = "installing";
                    else if (ev.phase === "error") { upd.phase = "error"; upd.error = ev.message || "Update failed."; }
                    renderUpdate();
                }).catch(function (e) {
                    upd.phase = "error";
                    upd.error = String((e && e.message) || e || "Update failed.");
                    renderUpdate();
                });
            });
    }

    /** Left / Right (wrap = false) or Cross (wrap = true) on "Screensaver": Off / 2 / 5 / 10 minutes. */
    function stepSaver(dir, wrap) {
        var list = SAVER_CHOICES, i = list.indexOf(saverMinutes()), j = i + dir;
        if (wrap) j = (j + list.length) % list.length;
        if (j < 0 || j >= list.length) return;
        state.profiles.setPref("saverMinutes", list[j]).then(function () { renderSettings(); });
        $("st-saver-state").textContent = list[j] ? list[j] + " min" : "Off";
    }

    // ------------------------------------------------------------------ Parental Controls (settings side)
    var settingsUnlocked = false;              // the PIN was entered once since Settings opened: no asking again

    function unlockSettings() {
        var p = state.parental;
        if (settingsUnlocked || !p.hasPin()) return Promise.resolve(true);
        return p.verifyFlow("Enter the PIN to change Parental Controls.").then(function (ok) {
            if (ok) settingsUnlocked = true;
            return ok;
        });
    }

    /** Left / Right (wrap = false) or Cross (wrap = true) on "Require PIN For". Off removes the PIN. */
    function stepLevel(dir, wrap) {
        var p = state.parental, levels = AuraFlix.Parental.LEVELS;
        var ids = levels.map(function (l) { return l.id; });
        var i = ids.indexOf(p.level().id), j = i + dir;
        if (wrap) j = (j + ids.length) % ids.length;
        if (j < 0 || j >= ids.length) return;
        var target = levels[j];
        var go = p.hasPin() ? unlockSettings()
            : (target.id === "off" ? Promise.resolve(false) : p.createFlow().then(function (ok) { if (ok) settingsUnlocked = true; return ok; }));
        go.then(function (ok) {
            if (!ok) return;
            return p.setLevel(target.id).then(function () {
                renderSettings();
                ui.toast(target.id === "off" ? "Parental Controls off - the PIN has been removed."
                                             : "A PIN is now needed to play titles rated " + target.label + ".");
            });
        });
    }

    /** Settings -> Clear Personal Data: confirm, the PIN if one is set, then sign every profile out and start fresh. */
    function clearPersonalDataFlow() {
        askConfirm({ kicker: "Personal Data", title: "Clear Personal Data?", danger: true, ok: "Clear",
                     sub: "This signs out every profile on this PC, forgets the server, and resets HyllFlix settings " +
                          "and Parental Controls. Your Jellyfin server and its library are not touched." })
            .then(function (ok) { return ok && unlockSettings(); })
            .then(function (ok) { if (ok) clearPersonalData(); });
    }

    function clearPersonalData() {
        var p = state.profiles;
        closeSettings();
        state.client.logout().catch(function () {})
            .then(function () { return state.parental.clear(); })
            .then(function () {
                p.store = { autoSignIn: false, lastUserId: "", hidden: [], profiles: [], prefs: {} };
                return p.saveStore();                    // HyllOS also forgets each profile's sealed sign-in
            })
            .then(function () { state.client.clearSession(); return state.bridge.clearSession(); })
            .catch(function (e) { state.bridge.log("clear personal data: " + (e && e.message)); })
            .then(function () {
                try { global.localStorage.clear(); } catch (e) {}
                state.stillOffForSession = false;
                showLogin("server");
                ui.toast("Personal data cleared. Connect to your server to start again.", 6000);
            });
    }

    function openSettings() {
        var root = $("settings");
        renderSettings();
        root.hidden = false;
        requestAnimationFrame(function () { root.classList.add("open"); });
        settingsUnlocked = false;
        state.nav.pushLayer({ id: "settings", root: root, homeRow: "st-still",
            onBack: function () { closeSettings(); return true; }, onOptions: function () {},
            onKey: function (action, el) {                                  // Left / Right on "Require PIN For" / "Screensaver"
                if (el && el.id === "st-pc-level" && (action === "left" || action === "right")) {
                    stepLevel(action === "right" ? 1 : -1, false);
                    return true;
                }
                if (el && el.id === "st-saver" && (action === "left" || action === "right")) {
                    stepSaver(action === "right" ? 1 : -1, false);
                    return true;
                }
                return false;
            } });
    }

    function closeSettings() {
        var root = $("settings");
        if (root.hidden) return;
        root.classList.remove("open");
        root.hidden = true;
        settingsUnlocked = false;
        if (state.nav.layer("settings")) state.nav.popLayer("settings");
    }

    // ------------------------------------------------------------------ teardown (Phase 5)
    /**
     * Leaving AuraFlix. AuraDeck destroys this page's renderer right after, which frees everything for certain; this
     * makes the last seconds quiet: no request still running, no timer firing, no listener, no decoded image.
     */
    function teardown() {
        if (state.homeAbort) state.homeAbort.abort();
        if (state.quickAbort) state.quickAbort.abort();
        if (state.player) state.player.teardown();
        if (state.details) state.details.close();
        closeCollections();
        if (state.search) state.search.close();
        if (state.profiles) state.profiles.close();
        closeSettings();
        finishConfirm(false);
        if (state.parental) state.parental.teardown();
        saverStop(false);
        clearInterval(saver.checkTimer);
        global.removeEventListener("keydown", saverOnKey, true);
        state.nav.detach();
        doc.removeEventListener("visibilitychange", onVisibility);
        global.removeEventListener("freeze", onFreeze);
        global.removeEventListener("resume", onResume);
        doc.querySelectorAll("img").forEach(function (img) { img.removeAttribute("src"); });          // drop decoded bitmaps
        doc.querySelectorAll("[style*='background-image']").forEach(function (n) { n.style.backgroundImage = "none"; });
        $("rails").replaceChildren();
        $("hero-content").replaceChildren();
        state.homeRails = {};
        state.heroItem = null;
        state.bridge.log("teardown done");
    }

    // ------------------------------------------------------------------ page lifecycle (Phase 5)
    /**
     * AuraDeck freezes this page while it hides behind a player (hide_launcher) and Chromium fires visibilitychange
     * when the window is hidden or minimised. Nothing must be lost across that: on the way back, anything that may have
     * changed meanwhile (resume points, Next Up) is refreshed, and a session revoked meanwhile sends you to sign-in.
     */
    var hiddenAt = 0;
    var STALE_AFTER_MS = 5 * 60 * 1000;
    function onHidden(reason) {
        if (!hiddenAt) hiddenAt = Date.now();
        state.bridge.log("page " + reason);
    }
    function onShown(reason) {
        var away = hiddenAt ? Date.now() - hiddenAt : 0;
        hiddenAt = 0;
        state.bridge.log("page " + reason + " after " + Math.round(away / 1000) + " s");
        if (away < STALE_AFTER_MS || state.screen !== "home" || (state.player && state.player.busy)) return;
        state.client.validateSession().then(function () {
            afterPlayback({ Id: "" }, { chain: [] });                    // refresh Continue Watching / Next Up in place
        }, function (err) {
            if (err.kind === "auth") signOutLocal("Please sign in again.");
            else relocateServer(err).then(function (moved) { if (moved) afterPlayback({ Id: "" }, { chain: [] }); });
        });
    }
    function onVisibility() { if (doc.visibilityState === "hidden") onHidden("hidden"); else onShown("visible"); }
    function onFreeze() { onHidden("frozen"); }
    function onResume() { onShown("resumed"); }

    // ------------------------------------------------------------------ AuraDeck hooks that also call into this page
    global.showPSToast = function (title, description) {                // pad connected / disconnected, trophies ...
        ui.toast(description ? title + " \u2014 " + description : title, 3500);
    };
    // ------------------------------------------------------------------ idle screensaver: the library's artwork
    // After a few idle minutes on the home screen (Settings > Screensaver: Off / 2 / 5 / 10 min, per profile), full-screen
    // backdrops of random films and shows drift and cross-fade, with the title's logo, year and rating and a clock.
    // Any key, pad press, click or wheel brings HyllFlix back exactly as it was - that press does nothing else -
    // except Cross / A / Enter, which opens the title on screen. Never during playback.
    var SAVER_CHOICES = [0, 2, 5, 10];            // minutes, 0 = Off
    var SAVER_DEFAULT = 5;
    var SAVER_SLIDE_MS = 10000;                   // each picture
    var SAVER_FADE_MS = 1600;                     // cross-fade (matches .fs-slide in the CSS)
    var SAVER_POOL_SIZE = 60;
    var SAVER_POOL_TTL_MS = 30 * 60 * 1000;       // a fresh random pick every half hour
    var SAVER_WAKE_GRACE_MS = 450;                // a held d-pad's auto-repeat after waking is swallowed too
    var SAVER_NO_START = { player: true, upnext: true, stillwatching: true, trailer: true };            // top layers: never start
    var SAVER_NO_VIEW = { confirm: true, pin: true, player: true, upnext: true, stillwatching: true, settings: true, profiles: true, trailer: true };

    var saver = { on: false, lastActivity: Date.now(), checkTimer: null, slideTimer: null, clockTimer: null,
                  pool: [], poolAt: 0, poolUser: "", index: 0, front: 0, current: null, logoImg: null, wokeAt: 0, gen: 0, testMs: 0 };

    function saverMinutes() {
        var m = state.profiles && state.client && state.client.userId ? state.profiles.getPref("saverMinutes", SAVER_DEFAULT) : SAVER_DEFAULT;
        return SAVER_CHOICES.indexOf(m) >= 0 ? m : SAVER_DEFAULT;
    }

    function saverTopLayer() {
        var top = state.nav && state.nav.top && state.nav.top();
        return (top && top.id) || "";
    }

    function saverPlaying() {
        var cls = doc.documentElement.classList;
        return !!(state.player && state.player.busy) || cls.contains("is-playing") || cls.contains("player-handoff");
    }

    /** Every few seconds: start once the idle time has passed. Playback, the on-screen keyboard and a hidden page count
     *  as activity (no screensaver right after a film, or the moment the keyboard closes). */
    function saverTextOpen() {
        try { return !!(state.bridge && state.bridge.textOpen && state.bridge.textOpen()); } catch (e) { return false; }
    }

    function saverCheck() {
        if (saver.on) return;
        var now = Date.now();
        if (state.screen !== "home" || saverPlaying() || SAVER_NO_START[saverTopLayer()] ||
            doc.visibilityState !== "visible" || saverTextOpen()) {
            saver.lastActivity = now;
            return;
        }
        var idleMs = saver.testMs || saverMinutes() * 60000;
        if (idleMs > 0 && now - saver.lastActivity >= idleMs) saverStart();
    }

    function saverLoadPool() {
        var client = state.client;
        if (!client || !client.userId) return Promise.resolve([]);
        if (saver.pool.length && saver.poolUser === client.userId && Date.now() - saver.poolAt < SAVER_POOL_TTL_MS) {
            return Promise.resolve(saver.pool);
        }
        return client.getItems({ includeItemTypes: "Movie,Series", recursive: true, sortBy: "Random", imageTypes: "Backdrop",
                                 limit: SAVER_POOL_SIZE }).then(function (res) {
            var items = ((res && res.Items) || []).filter(function (it) { return !!client.imageUrl(it, "Backdrop"); });
            var p = state.parental;                       // locked titles (Parental Controls) never show up here
            return Promise.all(items.map(function (it) {
                return p && p.active() ? p.blocks(it).then(function (b) { return b ? null : it; }, function () { return null; }) : it;
            }));
        }).then(function (items) {
            items = items.filter(Boolean);
            for (var i = items.length - 1; i > 0; i--) {      // the server's random order, shuffled once more
                var j = Math.floor(Math.random() * (i + 1)), t = items[i]; items[i] = items[j]; items[j] = t;
            }
            saver.pool = items;
            saver.poolAt = Date.now();
            saver.poolUser = client.userId;
            saver.index = 0;
            return items;
        });
    }

    function saverStart() {
        var el = $("flix-saver");
        saver.on = true;
        var gen = ++saver.gen;
        el.classList.toggle("no-art", true);
        el.hidden = false;
        requestAnimationFrame(function () { el.classList.add("on"); });
        saverClockTick();
        clearInterval(saver.clockTimer);
        saver.clockTimer = setInterval(saverClockTick, 10000);
        saverLoadPool().then(function (pool) {
            if (gen !== saver.gen || !saver.on) return;
            if (!pool.length) return;                     // nothing with artwork: the logo + clock screen stays
            saverNext(gen);
        }, function (err) {
            try { state.bridge.log("screensaver: could not load artwork: " + (err && err.message)); } catch (e) { /* dev */ }
        });
        try { state.bridge.log("screensaver on"); } catch (e) { /* dev bridge */ }
    }

    /** Preload the next backdrop (and its logo), then cross-fade to it. */
    function saverNext(gen) {
        if (gen !== saver.gen || !saver.on || !saver.pool.length) return;
        var client = state.client;
        var item = saver.pool[saver.index % saver.pool.length];
        saver.index++;
        var w = Math.min(3840, Math.round((global.screen && global.screen.width || 1920) * (global.devicePixelRatio || 1)));
        var src = client.imageUrl(item, "Backdrop", { maxWidth: w, quality: 85 });
        var logo = client.imageUrl(item, "Logo", { maxWidth: 800 });
        var img = new Image();
        var settled = false;
        function show(ok) {
            if (settled) return;
            settled = true;
            if (gen !== saver.gen || !saver.on) return;
            if (!ok) { saver.slideTimer = setTimeout(function () { saverNext(gen); }, 300); return; }   // a broken image: skip it
            saverShow(item, src, logo, saver.logoImg);
            saver.slideTimer = setTimeout(function () { saverNext(gen); }, SAVER_SLIDE_MS);
        }
        img.onload = function () { show(true); };
        img.onerror = function () { show(false); };
        setTimeout(function () { show(img.complete && img.naturalWidth > 0); }, 15000);           // a server that never answers
        img.src = src;
        var logoImg = null;
        if (logo) { logoImg = new Image(); logoImg.src = logo; }
        saver.logoImg = logoImg;
    }

    function saverShow(item, src, logo, logoImg) {
        var el = $("flix-saver");
        var slides = [$("fs-a"), $("fs-b")];
        var next = slides[1 - saver.front], prev = slides[saver.front];
        saver.front = 1 - saver.front;
        next.style.backgroundImage = 'url("' + src.replace(/"/g, "%22") + '")';
        next.className = "fs-slide kb-" + (1 + Math.floor(Math.random() * 4));
        void next.offsetWidth;                             // restart the drift animation
        next.classList.add("show");
        prev.classList.remove("show");
        el.classList.remove("no-art");
        saver.current = item;

        var info = $("fs-info");
        info.classList.remove("show");
        setTimeout(function () {
            if (saver.current !== item) return;
            var logoEl = $("fs-logo"), titleEl = $("fs-title");
            function useLogo() {
                logoEl.src = logo;
                logoEl.alt = item.Name || "";
                logoEl.hidden = false;
                titleEl.hidden = true;
            }
            logoEl.hidden = true;                          // the title's name unless its logo really loaded
            logoEl.removeAttribute("src");
            titleEl.hidden = false;
            titleEl.textContent = item.Name || "";
            if (logoImg && logoImg.complete && logoImg.naturalWidth > 0) useLogo();
            else if (logoImg && !logoImg.complete) {
                logoImg.onload = function () { if (saver.current === item && logoImg.naturalWidth > 0) useLogo(); };
            }
            var meta = [];
            if (item.ProductionYear) meta.push(item.ProductionYear);
            if (item.OfficialRating) meta.push(item.OfficialRating);
            meta.push(item.Type === "Series" ? "Series" : "Film");
            $("fs-meta").textContent = meta.join("  \u00b7  ");
            $("fs-hint").hidden = !!SAVER_NO_VIEW[saverTopLayer()];
            info.classList.add("show");
        }, Math.round(SAVER_FADE_MS / 2));
    }

    function saverClockTick() {
        $("fs-clock").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }

    /** Back to HyllFlix. view = open the title that was on screen. */
    function saverStop(view) {
        if (!saver.on) return;
        var item = saver.current;
        saver.on = false;
        saver.gen++;
        saver.wokeAt = Date.now();
        saver.lastActivity = saver.wokeAt;
        clearTimeout(saver.slideTimer);
        clearInterval(saver.clockTimer);
        var el = $("flix-saver");
        el.classList.remove("on");
        setTimeout(function () {
            if (saver.on) return;
            el.hidden = true;
            $("fs-a").className = "fs-slide";
            $("fs-b").className = "fs-slide";
            $("fs-a").style.backgroundImage = "";
            $("fs-b").style.backgroundImage = "";
            $("fs-info").classList.remove("show");
        }, 900);
        saver.current = null;
        if (view && item && state.details && !SAVER_NO_VIEW[saverTopLayer()]) {
            state.details.open(item, doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null);
        }
    }

    /** Any input. While the screensaver is up (or just closed) a key does nothing else. */
    function saverOnKey(e) {
        if (saver.on) {
            e.preventDefault();
            e.stopImmediatePropagation();
            saverStop(e.key === "Enter" && !e.repeat);
            return;
        }
        if (Date.now() - saver.wokeAt < SAVER_WAKE_GRACE_MS) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }
        saver.lastActivity = Date.now();
    }

    function saverOnPointer(e) {
        if (e.type === "mousemove" && e.movementX === 0 && e.movementY === 0) return;   // layout-only "moves"
        if (saver.on) {
            if (e.type !== "mousemove") { e.preventDefault(); e.stopPropagation(); }
            saverStop(false);
            return;
        }
        saver.lastActivity = Date.now();
    }

    // registered before SpatialNav.attach() (boot): window capture listeners run in order, so ours sees each key first
    global.addEventListener("keydown", saverOnKey, true);
    ["mousemove", "mousedown", "wheel", "touchstart"].forEach(function (t) {
        global.addEventListener(t, saverOnPointer, { capture: true, passive: t !== "mousedown" });
    });
    saver.checkTimer = setInterval(saverCheck, 3000);

    var saverApi = {
        poke: function () { if (!saver.on) saver.lastActivity = Date.now(); },        // HyllFlix: pad activity (sticks too)
        start: function () { if (!saver.on) saverStart(); },
        stop: function () { saverStop(false); },
        test: function (seconds) { saver.testMs = Math.max(0, seconds || 0) * 1000; saver.lastActivity = Date.now(); },
        isOn: function () { return saver.on; },
        choices: SAVER_CHOICES,
        minutes: saverMinutes
    };

    AuraFlix.app = { state: state, showHome: showHome, signOut: signOut, exit: exitApp, teardown: teardown, saver: saverApi };

    wireLogin();
    wireApp();
    doc.addEventListener("visibilitychange", onVisibility);
    global.addEventListener("freeze", onFreeze);
    global.addEventListener("resume", onResume);
    boot();
})(window);
