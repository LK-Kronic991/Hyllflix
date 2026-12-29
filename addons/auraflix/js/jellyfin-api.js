(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["jellyfin-api"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * AuraFlix - Jellyfin API client (Phase 1)
 *
 * Classic script (no ES modules): AuraDeck loads add-ons from file://, where Chromium refuses module scripts.
 * Everything hangs off window.AuraFlix.
 *
 * Covers:
 *   - server probing, username/password login, Quick Connect login, logout, session validation
 *   - libraries, items, resume, next up, latest, genres, single item
 *   - poster / backdrop / logo / thumb URLs (with parent fallbacks for episodes)
 *   - playback reporting: /Sessions/Playing, /Sessions/Playing/Progress, /Sessions/Playing/Stopped
 *
 * Routes: Jellyfin 10.9+ takes the user as a ?userId= query parameter (/Items, /UserItems/Resume, /UserViews ...).
 * The older /Users/{userId}/... paths still answer on current servers but are deprecated, so the client calls the
 * modern route first and falls back to the legacy one once if the server answers 404 (servers older than 10.9).
 */
(function (global) {
    "use strict";

    var AuraFlix = global.AuraFlix = global.AuraFlix || {};

    var TICKS_PER_SECOND = 10000000;
    var SEGMENT_TYPES = ["Intro", "Outro"];      // Intro: the Skip Intro button. Outro: where the Up Next countdown starts
    var DEFAULT_TIMEOUT_MS = 15000;

    // Fields the UI needs on every list item; asking for exactly these keeps responses small.
    var CARD_FIELDS = [
        "Overview", "Genres", "ProductionYear", "OfficialRating", "CommunityRating", "RunTimeTicks",
        "PrimaryImageAspectRatio", "ImageTags", "BackdropImageTags", "ParentBackdropImageTags",
        "ParentBackdropItemId", "ParentLogoItemId", "ParentLogoImageTag", "ParentThumbItemId", "ParentThumbImageTag",
        "SeriesPrimaryImageTag", "ChildCount", "RecursiveItemCount", "DateCreated", "MediaSourceCount"
    ].join(",");

    // ------------------------------------------------------------------ release order (Franchise Hubs)
    /**
     * When a title came out, for sorting: PremiereDate (exact day) when the server has it, else the middle of its
     * ProductionYear (so a dated film from March of that year still comes first, one from November after it), else last.
     */
    function releaseTime(item) {
        var t = item && item.PremiereDate ? Date.parse(item.PremiereDate) : NaN;
        if (!isNaN(t)) return t;
        if (item && item.ProductionYear) return Date.UTC(item.ProductionYear, 6, 1);
        return Infinity;
    }

    /** Oldest first. Same day (or year-only twins): natural name order, so "Part 1" comes before "Part 2". */
    function chronological(items) {
        return items.map(function (it, i) { return { it: it, t: releaseTime(it), i: i }; }).sort(function (a, b) {
            if (a.t !== b.t) return a.t < b.t ? -1 : 1;
            var n = String(a.it.SortName || a.it.Name || "").localeCompare(String(b.it.SortName || b.it.Name || ""), undefined,
                { numeric: true, sensitivity: "base" });
            return n || a.i - b.i;
        }).map(function (x) { return x.it; });
    }

    function releaseYear(item) {
        if (item && item.PremiereDate) {
            var y = new Date(item.PremiereDate).getUTCFullYear();
            if (y > 1800) return y;
        }
        return (item && item.ProductionYear) || 0;
    }

    // ------------------------------------------------------------------ errors
    function JellyfinError(message, kind, status, detail) {
        var err = new Error(message);
        err.name = "JellyfinError";
        err.kind = kind;            // "network" | "timeout" | "auth" | "notfound" | "server" | "aborted"
        err.status = status || 0;
        err.detail = detail || "";
        Object.setPrototypeOf(err, JellyfinError.prototype);
        return err;
    }
    JellyfinError.prototype = Object.create(Error.prototype);
    JellyfinError.prototype.constructor = JellyfinError;

    function kindForStatus(status) {
        if (status === 401 || status === 403) return "auth";
        if (status === 404) return "notfound";
        return "server";
    }

    // ------------------------------------------------------------------ helpers
    function buildQuery(params) {
        if (!params) return "";
        var parts = [];
        Object.keys(params).forEach(function (key) {
            var value = params[key];
            if (value === undefined || value === null || value === "") return;
            if (Array.isArray(value)) {
                if (!value.length) return;
                value = value.join(",");
            }
            parts.push(encodeURIComponent(key) + "=" + encodeURIComponent(String(value)));
        });
        return parts.length ? "?" + parts.join("&") : "";
    }

    // The Authorization header is a comma separated list of Key="Value" pairs: keep quotes and commas out of values.
    function headerValue(value) {
        return String(value == null ? "" : value).replace(/["\\,\r\n]/g, " ").trim() || "Unknown";
    }

    function randomId() {
        if (global.crypto && global.crypto.randomUUID) return global.crypto.randomUUID().replace(/-/g, "");
        var s = "";
        for (var i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
        return s;
    }

    /**
     * Turn what a user types into a base URL:
     *   "192.168.1.20"          -> "http://192.168.1.20:8096"
     *   "media.example.com"     -> "http://media.example.com:8096"
     *   "https://jf.example.com/" -> "https://jf.example.com"
     *   "http://host:8096/jellyfin" (reverse-proxy base path) is kept.
     * The default port is only added when the user typed neither a scheme nor a port.
     */
    function normalizeServerUrl(input) {
        var raw = String(input || "").trim();
        if (!raw) throw JellyfinError("Enter the address of your Jellyfin server.", "network");
        var hadScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);
        if (!hadScheme) raw = "http://" + raw;
        var url;
        try {
            url = new URL(raw);
        } catch (e) {
            throw JellyfinError("That does not look like a server address.", "network");
        }
        if (url.protocol !== "http:" && url.protocol !== "https:") {
            throw JellyfinError("The server address must start with http:// or https://", "network");
        }
        if (!hadScheme && !url.port) url.port = "8096";
        var path = url.pathname.replace(/\/+$/, "").replace(/\/web(\/index\.html)?$/i, "");   // pasted web-UI links
        return url.protocol + "//" + url.host + path;
    }

    /** true for a plain http:// address that is not on the home network: the password and everything else would
     *  cross the internet unencrypted. Home-network names and addresses, and private tunnels (Tailscale), are fine. */
    function isUnencryptedInternet(serverUrl) {
        var url;
        try { url = new URL(serverUrl); } catch (e) { return false; }
        if (url.protocol !== "http:") return false;
        var h = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        if (h.indexOf(":") >= 0) {                                              // IPv6
            return !(h === "::1" || /^f[cd]/.test(h) || /^fe[89ab]/.test(h));
        }
        var ip = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
        if (ip) {
            var a = +ip[1], b = +ip[2];
            return !(a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
                     (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127));   // last: Tailscale / CGNAT
        }
        if (h.indexOf(".") < 0) return false;                                   // a bare PC name on the network
        return !/\.(localhost|local|lan|home|internal|home\.arpa|ts\.net)$/.test(h);
    }

    /** [a, b, c, d] for a home-network IPv4 address (10.x, 172.16-31.x, 192.168.x), else null. */
    function homeIPv4(host) {
        var m = String(host || "").match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
        if (!m) return null;
        var o = [+m[1], +m[2], +m[3], +m[4]];
        if (o.some(function (n) { return n > 255; })) return null;
        return (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168)) ? o : null;
    }

    /**
     * The saved server no longer answers: has it moved to a new address on the home network? `found` is what server
     * discovery heard ([{id, address, name}]). Returns {address} for exactly one safe new address, else {reason}.
     * Rules: only a server saved by a home-network IP address follows a move, only to another home-network IP address
     * on the same network (same first three numbers), with the same http / https, and only when every answer with this
     * server's id agrees on that one address (two different answers for one id = someone else is answering too).
     * The new address is checked again (id and name) before anything is sent to it.
     */
    function movedServer(savedUrl, savedId, found) {
        var old;
        try { old = new URL(savedUrl); } catch (e) { return { reason: "the saved address is not valid" }; }
        var oldIp = homeIPv4(old.hostname);
        if (!oldIp) return { reason: "the saved address is not a home-network IP address" };
        if (!savedId) return { reason: "the saved server has no id" };
        var addresses = [];
        (found || []).forEach(function (f) {
            if (!f || f.id !== savedId) return;
            var a;
            try { a = normalizeServerUrl(f.address); } catch (e) { a = String(f.address); }
            if (addresses.indexOf(a) < 0) addresses.push(a);
        });
        if (!addresses.length) return { reason: "the server did not answer on this network" };
        if (addresses.length > 1) return { reason: addresses.length + " different addresses answered for this server" };
        var url = new URL(addresses[0]);
        if (addresses[0] === normalizeServerUrl(savedUrl)) return { reason: "the server answered at its saved address" };
        if (url.protocol !== old.protocol) return { reason: "the new address uses " + url.protocol + " instead of " + old.protocol };
        var ip = homeIPv4(url.hostname);
        if (!ip) return { reason: "the new address is not a home-network IP address" };
        if (ip[0] !== oldIp[0] || ip[1] !== oldIp[1] || ip[2] !== oldIp[2]) return { reason: "the new address is on another network" };
        return { address: addresses[0] };
    }

    function ticksToSeconds(ticks) { return (ticks || 0) / TICKS_PER_SECOND; }
    function secondsToTicks(seconds) { return Math.round((seconds || 0) * TICKS_PER_SECOND); }

    // ------------------------------------------------------------------ client
    /**
     * @param {object} opts
     * @param {string} opts.clientName     shown in Jellyfin's dashboard (default "AuraFlix")
     * @param {string} opts.clientVersion
     * @param {string} opts.deviceName     e.g. the PC's name
     * @param {string} opts.deviceId       MUST stay the same across launches, or every login creates a new device
     */
    function JellyfinClient(opts) {
        opts = opts || {};
        this.clientName = opts.clientName || "HyllFlix";
        this.clientVersion = opts.clientVersion || "0.1.0";
        this.deviceName = opts.deviceName || "HyllFlix";
        this.deviceId = opts.deviceId || randomId();
        this.timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
        this.serverUrl = "";
        this.userId = "";
        this.userName = "";
        this.serverId = "";
        this.serverName = "";
        this.accessToken = "";
        this._legacyRoutes = false;          // flipped once a modern route 404s
        this._onAuthLost = [];
    }

    JellyfinClient.prototype = {
        // ---------------- session state
        setSession: function (s) {
            s = s || {};
            this.serverUrl = s.serverUrl ? normalizeServerUrl(s.serverUrl) : "";
            this.userId = s.userId || "";
            this.userName = s.userName || "";
            this.serverId = s.serverId || "";
            this.serverName = s.serverName || "";
            this.accessToken = s.accessToken || "";
            this._legacyRoutes = !!s.legacyRoutes;
        },

        getSession: function () {
            return {
                serverUrl: this.serverUrl, userId: this.userId, userName: this.userName,
                serverId: this.serverId, serverName: this.serverName, accessToken: this.accessToken,
                legacyRoutes: this._legacyRoutes
            };
        },

        isAuthenticated: function () { return !!(this.serverUrl && this.userId && this.accessToken); },

        clearSession: function () {
            this.userId = this.userName = this.accessToken = "";
        },

        /** Called with the error when the server rejects the stored token (expired / revoked from the dashboard). */
        onAuthLost: function (fn) { this._onAuthLost.push(fn); },

        /** token: undefined = this session's token, "" = none, any other string = that token (admin / other profile). */
        authorizationHeader: function (token) {
            var h = 'MediaBrowser Client="' + headerValue(this.clientName) + '", Device="' + headerValue(this.deviceName) +
                '", DeviceId="' + headerValue(this.deviceId) + '", Version="' + headerValue(this.clientVersion) + '"';
            var t = token === undefined ? this.accessToken : token;
            if (t) h += ', Token="' + headerValue(t) + '"';
            return h;
        },

        // ---------------- transport
        /**
         * @returns {Promise<any>} parsed JSON, or null for empty (204) responses
         */
        request: function (method, path, options) {
            options = options || {};
            var self = this;
            var base = options.serverUrl || this.serverUrl;
            if (!base) return Promise.reject(JellyfinError("No Jellyfin server configured.", "network"));
            var url = base + path + buildQuery(options.query);
            // auth: false = a request that needs no sign-in: it never carries the token (it may be going to an address the
            // user just typed, or one the network suggested)
            var token = options.token !== undefined ? options.token : (options.auth === false ? "" : undefined);
            var headers = { "Accept": "application/json", "Authorization": this.authorizationHeader(token) };
            var body;
            if (options.body !== undefined) {
                headers["Content-Type"] = "application/json";
                body = JSON.stringify(options.body);
            }

            var controller = new AbortController();
            var timedOut = false;
            var timer = setTimeout(function () { timedOut = true; controller.abort(); }, options.timeoutMs || this.timeoutMs);
            if (options.signal) {
                if (options.signal.aborted) controller.abort();
                else options.signal.addEventListener("abort", function () { controller.abort(); }, { once: true });
            }

            return fetch(url, { method: method, headers: headers, body: body, signal: controller.signal, cache: "no-store" })
                .then(function (res) {
                    clearTimeout(timer);
                    if (!res.ok) {
                        return res.text().then(function (text) {
                            var err = JellyfinError(
                                res.status === 401 ? "Your Jellyfin session has expired. Please sign in again." :
                                    "Jellyfin answered " + res.status + " for " + method + " " + path,
                                kindForStatus(res.status), res.status, (text || "").slice(0, 300));
                            if (res.status === 401 && options.auth !== false && options.token === undefined && self.accessToken) {
                                self._onAuthLost.forEach(function (fn) { try { fn(err); } catch (e) { /* listener bug */ } });
                            }
                            throw err;
                        });
                    }
                    if (res.status === 204) return null;
                    var type = res.headers.get("Content-Type") || "";
                    if (type.indexOf("json") === -1) return res.text().then(function (t) { return t || null; });
                    return res.json();
                })
                .catch(function (err) {             // connect errors and aborts/timeouts while the body is still streaming
                    clearTimeout(timer);
                    if (err instanceof JellyfinError) throw err;
                    if (timedOut) throw JellyfinError("The Jellyfin server did not answer in time.", "timeout");
                    if (err && err.name === "AbortError") throw JellyfinError("Request cancelled.", "aborted");
                    throw JellyfinError("Could not reach the Jellyfin server. Check the address and that the server is running.",
                        "network", 0, String(err && err.message || err));
                });
        },

        get: function (path, query, options) {
            return this.request("GET", path, Object.assign({}, options, { query: query }));
        },

        post: function (path, body, options) {
            return this.request("POST", path, Object.assign({}, options, { body: body === undefined ? {} : body }));
        },

        /** Modern route (userId as query) first; one fallback to the legacy /Users/{id}/... route on 404. */
        _userGet: function (modernPath, legacyPath, query, options) {
            var self = this;
            var withUser = Object.assign({ userId: this.userId }, query);
            if (this._legacyRoutes) return this.get(legacyPath, query, options);
            return this.get(modernPath, withUser, options).catch(function (err) {
                if (err.kind !== "notfound") throw err;
                self._legacyRoutes = true;
                return self.get(legacyPath, query, options);
            });
        },

        _requireUser: function () {
            if (!this.isAuthenticated()) throw JellyfinError("Not signed in.", "auth", 401);
        },

        // ---------------- server + authentication
        /** Public info, no auth needed. Use it to validate an address before asking for credentials. */
        probeServer: function (input) {
            var self = this;
            var base = normalizeServerUrl(input);
            return this.request("GET", "/System/Info/Public", { serverUrl: base, auth: false, timeoutMs: 8000 })
                .then(function (info) {
                    if (!info || !info.Id) throw JellyfinError("That address answered, but it is not a Jellyfin server.", "server");
                    self.serverUrl = base;
                    self.serverId = info.Id;
                    self.serverName = info.ServerName || "Jellyfin";
                    return { serverUrl: base, serverId: info.Id, serverName: self.serverName, version: info.Version || "" };
                });
        },

        _adoptAuthResult: function (result) {
            if (!result || !result.AccessToken || !result.User) {
                throw JellyfinError("Jellyfin did not return a session token.", "auth");
            }
            this.accessToken = result.AccessToken;
            this.userId = result.User.Id;
            this.userName = result.User.Name || "";
            this.user = result.User;                          // includes Configuration (audio / subtitle preferences)
            this.serverId = result.ServerId || this.serverId;
            return this.getSession();
        },

        /** POST /Users/AuthenticateByName. The password is sent once and never kept. */
        authenticateByName: function (username, password) {
            var self = this;
            if (!this.serverUrl) return Promise.reject(JellyfinError("Choose a server first.", "network"));
            this.accessToken = "";
            return this.post("/Users/AuthenticateByName", { Username: String(username || ""), Pw: String(password || "") }, { auth: false })
                .then(function (r) { return self._adoptAuthResult(r); })
                .catch(function (err) {
                    if (err.kind === "auth") err.message = "Wrong username or password.";
                    throw err;
                });
        },

        /** Same as authenticateByName but leaves this client's session alone (adding a profile to the switcher). */
        authenticateOnly: function (username, password) {
            if (!this.serverUrl) return Promise.reject(JellyfinError("Choose a server first.", "network"));
            var self = this;
            return this.post("/Users/AuthenticateByName", { Username: String(username || ""), Pw: String(password || "") }, { auth: false, token: "" })
                .then(function (r) {
                    if (!r || !r.AccessToken || !r.User) throw JellyfinError("Jellyfin did not return a session token.", "auth");
                    return { userId: r.User.Id, name: r.User.Name || username, accessToken: r.AccessToken, user: r.User,
                             serverId: r.ServerId || self.serverId };
                })
                .catch(function (err) {
                    if (err.kind === "auth") err.message = "Wrong username or password.";
                    throw err;
                });
        },

        // ---------------- "Who's Watching?" profiles
        /** GET /Users/Public: the accounts shown on the server's login screen (no token needed). */
        publicUsers: function (options) {
            return this.get("/Users/Public", null, Object.assign({ auth: false, token: "", timeoutMs: 8000 }, options))
                .then(function (r) { return Array.isArray(r) ? r : []; });
        },

        /** GET /Users/{id}/Images/Primary (public, no token). "" when the user has no picture. */
        userImageUrl: function (userId, tag, size) {
            if (!this.serverUrl || !userId || !tag) return "";
            return this.serverUrl + "/Users/" + userId + "/Images/Primary" + buildQuery({ tag: tag, maxWidth: size || 300, quality: 90 });
        },

        isAdmin: function () { return !!(this.user && this.user.Policy && this.user.Policy.IsAdministrator); },

        /** POST /Users/New with an administrator's token, then POST /Users/{id}/Password when a password was given. */
        createUser: function (name, password, adminToken) {
            var self = this;
            return this.post("/Users/New", { Name: String(name || "") }, { token: adminToken }).then(function (user) {
                if (!user || !user.Id) throw JellyfinError("Jellyfin did not create the profile.", "server");
                if (!password) return user;
                return self.post("/Users/" + user.Id + "/Password", { CurrentPw: "", CurrentPassword: "", NewPw: String(password), ResetPassword: false },
                    { token: adminToken }).then(function () { return user; });
            });
        },

        /** Revokes another profile's token (Sign Out on the switcher). Best effort. */
        logoutToken: function (token) {
            if (!token) return Promise.resolve();
            return this.post("/Sessions/Logout", undefined, { token: token, timeoutMs: 5000 }).then(function () {}, function () {});
        },

        // ---- Quick Connect: the TV-style login (a code you approve from the phone / web app). Best fit for a gamepad.
        quickConnectEnabled: function () {
            return this.get("/QuickConnect/Enabled", null, { auth: false })
                .then(function (v) { return v === true || v === "true"; })
                .catch(function () { return false; });
        },

        /** @returns {Promise<{code:string, secret:string}>} */
        quickConnectInitiate: function () {
            var self = this;
            this.accessToken = "";
            return this.post("/QuickConnect/Initiate", undefined, { auth: false })
                .catch(function (err) {                       // servers before 10.9 used GET
                    if (err.status === 404 || err.status === 405) return self.get("/QuickConnect/Initiate", null, { auth: false });
                    throw err;
                })
                .then(function (r) { return { code: r.Code, secret: r.Secret }; });
        },

        /** @returns {Promise<boolean>} true once the user approved the code */
        quickConnectCheck: function (secret) {
            return this.get("/QuickConnect/Connect", { secret: secret }, { auth: false })
                .then(function (r) { return !!(r && r.Authenticated); });
        },

        quickConnectAuthenticate: function (secret) {
            var self = this;
            return this.post("/Users/AuthenticateWithQuickConnect", { Secret: secret }, { auth: false })
                .then(function (r) { return self._adoptAuthResult(r); });
        },

        /** Polls until approved, cancelled (signal) or expired. */
        quickConnectWait: function (secret, signal, intervalMs) {
            var self = this;
            intervalMs = intervalMs || 2500;
            return new Promise(function (resolve, reject) {
                var timer = null;
                function stop(err) { clearTimeout(timer); reject(err); }
                if (signal) signal.addEventListener("abort", function () { stop(JellyfinError("Cancelled.", "aborted")); }, { once: true });
                (function tick() {
                    if (signal && signal.aborted) return;
                    self.quickConnectCheck(secret).then(function (ok) {
                        if (signal && signal.aborted) return;
                        if (ok) self.quickConnectAuthenticate(secret).then(resolve, reject);
                        else timer = setTimeout(tick, intervalMs);
                    }, function (err) {
                        if (err.kind === "notfound") stop(JellyfinError("The code expired. Start again.", "auth", 404));
                        else timer = setTimeout(tick, intervalMs * 2);         // transient: keep trying
                    });
                })();
            });
        },

        /** Confirms the stored token still works; resolves with the user DTO. */
        validateSession: function () {
            this._requireUser();
            var self = this;
            return this.get("/Users/Me").then(function (user) {
                if (user && user.Name) self.userName = user.Name;
                self.user = user || null;
                return user;
            });
        },

        /** Revokes the token on the server (best effort) and forgets it locally. */
        logout: function () {
            var self = this;
            var done = function () { self.clearSession(); };
            if (!this.accessToken) { done(); return Promise.resolve(); }
            return this.post("/Sessions/Logout", undefined, { timeoutMs: 5000 }).then(done, done);
        },

        // ---------------- library data
        getViews: function () {
            this._requireUser();
            return this._userGet("/UserViews", "/Users/" + this.userId + "/Views", {})
                .then(function (r) { return (r && r.Items) || []; });
        },

        /** Generic item query (GET /Items). Returns {Items, TotalRecordCount}. */
        getItems: function (query, options) {
            this._requireUser();
            var q = Object.assign({ fields: CARD_FIELDS, enableImageTypes: "Primary,Backdrop,Logo,Thumb", imageTypeLimit: 1 }, query);
            return this._userGet("/Items", "/Users/" + this.userId + "/Items", q, options);
        },

        getItem: function (itemId, options) {
            this._requireUser();
            return this._userGet("/Items/" + itemId, "/Users/" + this.userId + "/Items/" + itemId, {}, options);
        },

        /** Continue Watching. */
        getResume: function (query, options) {
            this._requireUser();
            var q = Object.assign({ limit: 24, mediaTypes: "Video", fields: CARD_FIELDS, enableImageTypes: "Primary,Backdrop,Thumb,Logo",
                imageTypeLimit: 1, enableTotalRecordCount: false }, query);
            return this._userGet("/UserItems/Resume", "/Users/" + this.userId + "/Items/Resume", q, options)
                .then(function (r) { return (r && r.Items) || []; });
        },

        getNextUp: function (query, options) {
            this._requireUser();
            var q = Object.assign({ userId: this.userId, limit: 24, fields: CARD_FIELDS, enableImageTypes: "Primary,Backdrop,Thumb",
                imageTypeLimit: 1, enableTotalRecordCount: false, disableFirstEpisode: false }, query);
            return this.get("/Shows/NextUp", q, options).then(function (r) { return (r && r.Items) || []; });
        },

        /** Recently added (series are grouped, so new episodes show the show once). */
        getLatest: function (parentId, query, options) {
            this._requireUser();
            var q = Object.assign({ parentId: parentId, limit: 24, fields: CARD_FIELDS, enableImageTypes: "Primary,Backdrop,Logo,Thumb",
                imageTypeLimit: 1, groupItems: true }, query);
            return this._userGet("/Items/Latest", "/Users/" + this.userId + "/Items/Latest", q, options)
                .then(function (r) { return Array.isArray(r) ? r : ((r && r.Items) || []); });
        },

        getGenres: function (parentId, includeItemTypes, options) {
            this._requireUser();
            return this.get("/Genres", { userId: this.userId, parentId: parentId, includeItemTypes: includeItemTypes,
                sortBy: "SortName", recursive: true, enableTotalRecordCount: false }, options)
                .then(function (r) { return (r && r.Items) || []; });
        },

        // ---------------- details screen
        /** Write with the same modern-route-first / legacy-fallback rule as _userGet. */
        _userWrite: function (method, modernPath, legacyPath) {
            var self = this;
            if (this._legacyRoutes) return this.request(method, legacyPath);
            return this.request(method, modernPath, { query: { userId: this.userId } }).catch(function (err) {
                if (err.kind !== "notfound") throw err;
                self._legacyRoutes = true;
                return self.request(method, legacyPath);
            });
        },

        getSeasons: function (seriesId, options) {
            this._requireUser();
            return this.get("/Shows/" + seriesId + "/Seasons", { userId: this.userId, fields: "ImageTags,ChildCount",
                enableUserData: true }, options).then(function (r) { return (r && r.Items) || []; });
        },

        getEpisodes: function (seriesId, seasonId, options) {
            this._requireUser();
            return this.get("/Shows/" + seriesId + "/Episodes", { userId: this.userId, seasonId: seasonId,
                fields: CARD_FIELDS, enableImageTypes: "Primary,Backdrop,Thumb", imageTypeLimit: 1, enableUserData: true }, options)
                .then(function (r) { return (r && r.Items) || []; });
        },

        getSimilar: function (itemId, limit, options) {
            this._requireUser();
            return this.get("/Items/" + itemId + "/Similar", { userId: this.userId, limit: limit || 16, fields: CARD_FIELDS }, options)
                .then(function (r) { return (r && r.Items) || []; });
        },

        /**
         * Every movie & show name in the library, as light as Jellyfin allows (no images, no extra fields) - Voice
         * Search matches what it heard against these. Resolves with [{name, original, type, year, id}].
         */
        getTitleIndex: function (opts, options) {
            this._requireUser();
            opts = opts || {};
            return this._userGet("/Items", "/Users/" + this.userId + "/Items", {
                recursive: true, includeItemTypes: "Movie,Series", sortBy: "SortName", sortOrder: "Ascending",
                fields: "OriginalTitle", enableImages: false, enableUserData: false, enableTotalRecordCount: false,
                limit: opts.limit || 4000
            }, options).then(function (r) {
                return ((r && r.Items) || []).filter(function (i) { return i && i.Name; }).map(function (i) {
                    var t = { name: String(i.Name), type: i.Type, year: i.ProductionYear || 0, id: i.Id };
                    if (i.OriginalTitle && i.OriginalTitle !== i.Name) t.original = String(i.OriginalTitle);
                    return t;
                });
            });
        },

        /**
         * Search movies and shows: GET /Items?userId&searchTerm&recursive=true&includeItemTypes=Movie,Series.
         * Resolves with { movies: [...], shows: [...] } (server relevance order kept).
         */
        search: function (term, options) {
            this._requireUser();
            var q = String(term || "").trim();
            if (!q) return Promise.resolve({ movies: [], shows: [], term: "" });
            return this.getItems({ searchTerm: q, recursive: true, includeItemTypes: "Movie,Series", limit: 60,
                enableTotalRecordCount: false }, options).then(function (r) {
                var items = (r && r.Items) || [];
                return {
                    term: q,
                    movies: items.filter(function (i) { return i.Type === "Movie"; }),
                    shows: items.filter(function (i) { return i.Type === "Series"; })
                };
            });
        },

        /** The episode after `episode` in series order (crosses into the next season), or null. */
        getNextEpisode: function (episode, options) {
            this._requireUser();
            if (!episode || !episode.SeriesId) return Promise.resolve(null);
            return this.get("/Shows/" + episode.SeriesId + "/Episodes", { userId: this.userId, startItemId: episode.Id, limit: 2,
                fields: CARD_FIELDS, enableImageTypes: "Primary,Backdrop,Thumb", imageTypeLimit: 1, enableUserData: true }, options)
                .then(function (r) {
                    var items = (r && r.Items) || [];
                    var i = items.findIndex(function (x) { return x.Id === episode.Id; });
                    return items[i >= 0 ? i + 1 : 1] || null;
                });
        },

        /**
         * Media Segments of an item that AuraFlix uses: [{type: "Intro"|"Outro", startTicks, endTicks}], sorted.
         * Intro -> Skip Intro in MPV; Outro -> where the Up Next countdown starts (there is no Skip Credits).
         * Jellyfin 10.10+ GET /MediaSegments/{itemId} (filled by a segment provider such as the Intro Skipper plugin);
         * /Items/{itemId}/MediaSegments is tried when that route is missing, and segments already carried in the item's
         * metadata (MediaSegments) are used without a request. [] when the server has none (older server, no provider).
         * Cached per item, so Up Next and the play request never ask twice.
         */
        getMediaSegments: function (item) {
            this._requireUser();
            var self = this;
            if (!item || !item.Id) return Promise.resolve([]);
            var runtime = item.RunTimeTicks || 0;
            var cache = this._segCache || (this._segCache = {});
            if (cache[item.Id]) return cache[item.Id];
            var norm = function (list) {
                return (list || []).map(function (x) {
                    return { type: String(x.Type || ""), startTicks: Math.max(0, Number(x.StartTicks) || 0), endTicks: Math.max(0, Number(x.EndTicks) || 0) };
                }).filter(function (x) {
                    if (SEGMENT_TYPES.indexOf(x.type) < 0) return false;
                    if (runtime && x.endTicks > runtime) x.endTicks = runtime;
                    return x.endTicks - x.startTicks >= 3 * TICKS_PER_SECOND;            // too short to mean anything
                }).sort(function (a, b) { return a.startTicks - b.startTicks; });
            };
            var p;
            if (Array.isArray(item.MediaSegments)) {
                p = Promise.resolve(norm(item.MediaSegments));
            } else {
                p = this.get("/MediaSegments/" + item.Id, null, { timeoutMs: 5000 }).catch(function (err) {
                    if (err && (err.status === 404 || err.status === 405)) return self.get("/Items/" + item.Id + "/MediaSegments", null, { timeoutMs: 4000 });
                    throw err;
                }).then(function (r) { return norm((r && r.Items) || (Array.isArray(r) ? r : [])); },
                        function () { delete cache[item.Id]; return []; });  // pre-10.10 server / no provider: no buttons
            }
            cache[item.Id] = p;
            if (Object.keys(cache).length > 40) delete cache[Object.keys(cache)[0]];
            return p;
        },

        /**
         * Where the credits start, in ticks (0 = unknown). Jellyfin 10.10+ Media Segments ("Outro", filled by e.g. the
         * Intro Skipper plugin) first, then a chapter called credits / outro / end, else 0 (the player uses the last 30 s).
         * segments: the result of getMediaSegments (optional - fetched when left out).
         */
        getCreditsTicks: function (item, segments) {
            this._requireUser();
            var runtime = item.RunTimeTicks || 0;
            var sane = function (t) { return t > runtime * 0.5 && t < runtime - 2 * TICKS_PER_SECOND ? t : 0; };
            var fromChapters = function () {
                var ch = (item.Chapters || []).filter(function (c) { return /credits|outro|^end\b|ending/i.test(c.Name || ""); });
                return ch.length ? sane(ch[ch.length - 1].StartPositionTicks || 0) : 0;
            };
            return (segments ? Promise.resolve(segments) : this.getMediaSegments(item)).then(function (segs) {
                var outro = segs.filter(function (x) { return x.type === "Outro"; }).pop();
                return (outro && sane(outro.startTicks)) || fromChapters();
            }, function () { return fromChapters(); });
        },

        // ---------------- My List (Jellyfin favourites)
        /** POST / DELETE /Users/{userId}/FavoriteItems/{itemId} (10.9+: /UserFavoriteItems/{itemId}?userId). Resolves with UserData. */
        setFavorite: function (itemId, favorite) {
            this._requireUser();
            return this._userWrite(favorite ? "POST" : "DELETE", "/UserFavoriteItems/" + itemId, "/Users/" + this.userId + "/FavoriteItems/" + itemId);
        },

        /** GET /Users/{userId}/Items?Filters=IsFavorite&Recursive=true (movies and shows). */
        getFavorites: function (options) {
            return this.getItems({ filters: "IsFavorite", recursive: true, includeItemTypes: "Movie,Series", sortBy: "SortName",
                limit: 100, enableTotalRecordCount: false }, options).then(function (r) { return (r && r.Items) || []; });
        },

        // ---------------- Cast & Crew
        /** GET /Items/{personId}/Images/Primary - "" when the person has no photo. */
        personImageUrl: function (person, size) {
            if (!this.serverUrl || !person || !person.Id || !person.PrimaryImageTag) return "";
            return this.serverUrl + "/Items/" + person.Id + "/Images/Primary" + buildQuery({ tag: person.PrimaryImageTag, maxWidth: size || 240, quality: 90 });
        },

        /** Everything on this server the person appears in: /Users/{userId}/Items?PersonIds=...&Recursive=true (movies, shows). */
        getPersonItems: function (personId, options) {
            return this.getItems({ personIds: personId, recursive: true, includeItemTypes: "Movie,Series",
                sortBy: "ProductionYear,SortName", sortOrder: "Descending", limit: 200, enableTotalRecordCount: false }, options)
                .then(function (r) { return (r && r.Items) || []; });
        },

        // ---------------- Collections & Franchise Hubs (Jellyfin BoxSets)
        /**
         * Every collection on the server: /Users/{userId}/Items?IncludeItemTypes=BoxSet&Recursive=true
         * (Fields include PrimaryImageAspectRatio, BackdropImageTags, Overview, ChildCount). Empty collections are left out.
         * query: extra parameters (limit, sortBy ...). Sorted by name unless asked otherwise.
         */
        getCollections: function (query, options) {
            return this.getItems(Object.assign({ includeItemTypes: "BoxSet", recursive: true, sortBy: "SortName", sortOrder: "Ascending",
                enableImageTypes: "Primary,Backdrop,Thumb,Logo", limit: 200, enableTotalRecordCount: false }, query), options)
                .then(function (r) {
                    return ((r && r.Items) || []).filter(function (c) { return c.Type === "BoxSet" && c.ChildCount !== 0; });
                });
        },

        /**
         * What is inside a collection (ParentId={boxSetId}): movies (and any shows), in release order - sorted here, by
         * PremiereDate with ProductionYear as the fallback (see chronological). Cached for a minute per collection: the
         * home row's artwork fallback and the hub ask for the same list.
         */
        getCollectionItems: function (boxSetId, options) {
            this._requireUser();
            var cache = this._collCache || (this._collCache = {});
            var hit = cache[boxSetId];
            if (hit && Date.now() - hit.at < 60000) return hit.p;
            var p = this.getItems({ parentId: boxSetId, sortBy: "PremiereDate,ProductionYear,SortName", sortOrder: "Ascending",
                enableImageTypes: "Primary,Backdrop,Thumb,Logo", limit: 300, enableTotalRecordCount: false }, options)
                .then(function (r) {
                    return chronological(((r && r.Items) || []).filter(function (i) {
                        return i.Type === "Movie" || i.Type === "Series" || i.Type === "Video";
                    }));
                });
            cache[boxSetId] = { at: Date.now(), p: p };
            p.catch(function () { if (cache[boxSetId] && cache[boxSetId].p === p) delete cache[boxSetId]; });
            return p;
        },

        // ---------------- "Because You Watched"
        /**
         * The movie or show watched most recently: Filters=IsPlayed&SortBy=DatePlayed (Movie,Series), and - because a show only
         * counts as played once every episode is - the latest played episode's show too. The newer of the two wins.
         */
        getLastWatched: function (options) {
            this._requireUser();
            var self = this;
            var q = { filters: "IsPlayed", sortBy: "DatePlayed", sortOrder: "Descending", limit: 1, recursive: true, enableTotalRecordCount: false };
            var when = function (it) { return Date.parse((it && it.UserData && it.UserData.LastPlayedDate) || "") || 0; };
            var first = function (r) { return ((r && r.Items) || [])[0] || null; };
            return Promise.all([
                this.getItems(Object.assign({ includeItemTypes: "Movie,Series" }, q), options).then(first, function () { return null; }),
                this.getItems(Object.assign({ includeItemTypes: "Episode" }, q), options).then(first, function () { return null; })
            ]).then(function (r) {
                var title = r[0], ep = r[1];
                if (ep && ep.SeriesId && (!title || when(ep) > when(title))) {
                    return self.getItem(ep.SeriesId, options).catch(function () { return title; });
                }
                return title;
            });
        },

        // ---------------- technical info (4K / HDR / 5.1 badges)
        /** The item with MediaStreams / MediaSources. A show uses its first episode (shows have no streams themselves). */
        getTechItem: function (item, options) {
            this._requireUser();
            if (!item) return Promise.resolve(null);
            if ((item.MediaStreams && item.MediaStreams.length) || (item.MediaSources && item.MediaSources.length)) return Promise.resolve(item);
            var fields = "MediaStreams,MediaSources";
            if (item.Type === "Series" || item.Type === "Season") {
                var seriesId = item.Type === "Season" ? item.SeriesId : item.Id;
                return this.get("/Shows/" + seriesId + "/Episodes", Object.assign({ userId: this.userId, limit: 1, fields: fields },
                    item.Type === "Season" ? { seasonId: item.Id } : {}), options).then(function (r) { return ((r && r.Items) || [])[0] || null; });
            }
            if (item.Type !== "Movie" && item.Type !== "Episode" && item.Type !== "Video") return Promise.resolve(null);
            return this._userGet("/Items/" + item.Id, "/Users/" + this.userId + "/Items/" + item.Id, { fields: fields }, options);
        },

        /** Mark watched / unwatched. Resolves with the new UserData. */
        setPlayed: function (itemId, played) {
            this._requireUser();
            var method = played ? "POST" : "DELETE";
            return this._userWrite(method, "/UserPlayedItems/" + itemId, "/Users/" + this.userId + "/PlayedItems/" + itemId);
        },

        // ---------------- images
        /**
         * Image URL for an item, falling back to its series / parent the way Jellyfin's own clients do.
         * type: "Primary" | "Backdrop" | "Logo" | "Thumb". Returns "" when the item has no such image.
         * Size it to what is on screen (maxWidth / fillHeight): full-size posters waste RAM in a long rail.
         */
        imageUrl: function (item, type, opts) {
            if (!item || !this.serverUrl) return "";
            opts = opts || {};
            var ref = this._imageRef(item, type || "Primary", opts.allowParent !== false);
            if (!ref) return "";
            var path = "/Items/" + ref.id + "/Images/" + ref.type + (ref.type === "Backdrop" ? "/" + (opts.index || 0) : "");
            return this.serverUrl + path + buildQuery({
                tag: ref.tag, maxWidth: opts.maxWidth, maxHeight: opts.maxHeight, fillWidth: opts.fillWidth,
                fillHeight: opts.fillHeight, quality: opts.quality || 90
            });
        },

        _imageRef: function (item, type, allowParent) {
            var tags = item.ImageTags || {};
            switch (type) {
                case "Backdrop":
                    if (item.BackdropImageTags && item.BackdropImageTags.length) return { id: item.Id, type: "Backdrop", tag: item.BackdropImageTags[0] };
                    if (allowParent && item.ParentBackdropItemId && item.ParentBackdropImageTags && item.ParentBackdropImageTags.length) {
                        return { id: item.ParentBackdropItemId, type: "Backdrop", tag: item.ParentBackdropImageTags[0] };
                    }
                    return null;
                case "Logo":
                    if (tags.Logo) return { id: item.Id, type: "Logo", tag: tags.Logo };
                    if (allowParent && item.ParentLogoItemId && item.ParentLogoImageTag) return { id: item.ParentLogoItemId, type: "Logo", tag: item.ParentLogoImageTag };
                    return null;
                case "Thumb":
                    if (tags.Thumb) return { id: item.Id, type: "Thumb", tag: tags.Thumb };
                    if (allowParent && item.ParentThumbItemId && item.ParentThumbImageTag) return { id: item.ParentThumbItemId, type: "Thumb", tag: item.ParentThumbImageTag };
                    return null;
                default:                                   // Primary; episodes fall back to the series poster
                    if (tags.Primary) return { id: item.Id, type: "Primary", tag: tags.Primary };
                    if (allowParent && item.SeriesId && item.SeriesPrimaryImageTag) return { id: item.SeriesId, type: "Primary", tag: item.SeriesPrimaryImageTag };
                    if (allowParent && item.AlbumId && item.AlbumPrimaryImageTag) return { id: item.AlbumId, type: "Primary", tag: item.AlbumPrimaryImageTag };
                    return null;
            }
        },

        /** Landscape art for Continue Watching cards: episode still -> thumb -> backdrop. */
        landscapeUrl: function (item, opts) {
            if (item.Type === "Episode" && item.ImageTags && item.ImageTags.Primary) return this.imageUrl(item, "Primary", Object.assign({ allowParent: false }, opts));
            return this.imageUrl(item, "Thumb", opts) || this.imageUrl(item, "Backdrop", opts);
        },

        // ---------------- playback reporting
        /**
         * info: { itemId, mediaSourceId, playSessionId, positionTicks, isPaused, audioStreamIndex, subtitleStreamIndex,
         *         playMethod ("DirectPlay" by default - the external player reads the original file) }
         */
        _playbackBody: function (info) {
            if (!info || !info.itemId) throw JellyfinError("Playback report without an itemId.", "server");
            return {
                ItemId: info.itemId,
                MediaSourceId: info.mediaSourceId || info.itemId,
                PlaySessionId: info.playSessionId || undefined,
                PositionTicks: Math.max(0, Math.round(info.positionTicks || 0)),
                IsPaused: !!info.isPaused,
                IsMuted: !!info.isMuted,
                CanSeek: true,
                PlayMethod: info.playMethod || "DirectPlay",
                AudioStreamIndex: info.audioStreamIndex,
                SubtitleStreamIndex: info.subtitleStreamIndex,
                VolumeLevel: info.volumeLevel === undefined ? 100 : info.volumeLevel
            };
        },

        reportPlaybackStart: function (info) {
            this._requireUser();
            return this.post("/Sessions/Playing", this._playbackBody(info));
        },

        reportPlaybackProgress: function (info) {
            this._requireUser();
            var body = this._playbackBody(info);
            body.EventName = info.eventName || "TimeUpdate";      // "Pause" / "Unpause" / "TimeUpdate" ...
            return this.post("/Sessions/Playing/Progress", body);
        },

        /** Sends the final position: Jellyfin marks the item played past ~90% and stores the resume point otherwise. */
        reportPlaybackStopped: function (info) {
            this._requireUser();
            var body = this._playbackBody(info);
            delete body.IsPaused; delete body.CanSeek; delete body.PlayMethod; delete body.IsMuted; delete body.VolumeLevel;
            return this.post("/Sessions/Playing/Stopped", body);
        },

        /**
         * PlaybackInfo: the media sources of an item and a PlaySessionId. The device profile says "direct play
         * everything, never transcode" - the external player decodes any container/codec - and lists text subtitle
         * formats as External so the server hands out their DeliveryUrl.
         */
        getPlaybackInfo: function (itemId, opts) {
            this._requireUser();
            opts = opts || {};
            var subs = ["srt", "subrip", "ass", "ssa", "vtt", "webvtt", "sub", "smi"].map(function (f) { return { Format: f, Method: "External" }; });
            return this.post("/Items/" + itemId + "/PlaybackInfo", {
                UserId: this.userId,
                MediaSourceId: opts.mediaSourceId || undefined,
                StartTimeTicks: opts.startTicks || 0,
                EnableDirectPlay: true, EnableDirectStream: true, EnableTranscoding: false,
                AllowVideoStreamCopy: true, AllowAudioStreamCopy: true, AutoOpenLiveStream: true,
                DeviceProfile: { Name: "HyllFlix external player", MaxStreamingBitrate: 2000000000, MaxStaticBitrate: 2000000000,
                    DirectPlayProfiles: [{ Type: "Video" }, { Type: "Audio" }],
                    TranscodingProfiles: [], CodecProfiles: [], ContainerProfiles: [], SubtitleProfiles: subs }
            }, { query: { userId: this.userId } });
        },

        /** Original-file stream URL (no transcoding). The token is in the URL because MPV/VLC cannot send our header. */
        directStreamUrl: function (itemId, mediaSourceId, playSessionId) {
            return this.serverUrl + "/Videos/" + itemId + "/stream" + buildQuery({
                static: true, mediaSourceId: mediaSourceId || itemId, playSessionId: playSessionId,
                deviceId: this.deviceId, ApiKey: this.accessToken
            });
        }
    };

    AuraFlix.JellyfinClient = JellyfinClient;
    AuraFlix.JellyfinError = JellyfinError;
    AuraFlix.jf = {
        normalizeServerUrl: normalizeServerUrl,
        isUnencryptedInternet: isUnencryptedInternet,
        movedServer: movedServer,
        buildQuery: buildQuery,
        ticksToSeconds: ticksToSeconds,
        secondsToTicks: secondsToTicks,
        TICKS_PER_SECOND: TICKS_PER_SECOND,
        CARD_FIELDS: CARD_FIELDS,
        chronological: chronological,
        releaseYear: releaseYear
    };
})(window);
