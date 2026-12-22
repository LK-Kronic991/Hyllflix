(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["ui"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * AuraFlix - Netflix-style views (Phase 2): hero banner, horizontal rails, cards, skeletons, toast.
 * DOM is built with textContent only: titles and overviews come from the server and are never parsed as HTML.
 *
 * Phase 3 hook points: every rail is <section class="rail" data-nav-row> with its cards in .rail-track,
 * every card/button is focusable (tabindex) and gets .is-focused from the spatial engine.
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix = global.AuraFlix || {};
    var doc = global.document;

    var ICONS = {
        play: '<svg viewBox="0 0 24 24"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l10.6-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>',
        info: '<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z"/></svg>',
        check: '<svg viewBox="0 0 24 24"><path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>'
    };
    var SKELETON_CARDS = 9;
    var cardItems = new WeakMap();          // card element -> item (no JSON in the DOM)
    var cardHandlers = new WeakMap();       // card element -> activate callback

    function el(tag, className, text) {
        var node = doc.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }

    // ------------------------------------------------------------------ formatting
    function runtime(ticks) {
        var mins = Math.round(AuraFlix.jf.ticksToSeconds(ticks) / 60);
        if (!mins) return "";
        var h = Math.floor(mins / 60), m = mins % 60;
        return h ? h + "h " + (m ? m + "m" : "") : m + "m";
    }

    function remaining(item) {
        var ud = item.UserData || {};
        if (!item.RunTimeTicks || !ud.PlaybackPositionTicks) return "";
        var left = runtime(item.RunTimeTicks - ud.PlaybackPositionTicks);
        return left ? left.trim() + " left" : "";
    }

    function progressPct(item) {
        var ud = item.UserData || {};
        if (ud.PlayedPercentage) return Math.max(0, Math.min(100, ud.PlayedPercentage));
        if (ud.PlaybackPositionTicks && item.RunTimeTicks) return Math.min(100, (ud.PlaybackPositionTicks / item.RunTimeTicks) * 100);
        return 0;
    }

    var SEP = "[\\s._:|\\-\u2013\u2014\u00B7]";
    function escapeRe(t) { return String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

    /**
     * Episode names often repeat what the code already says: "Regular Show S02E17", "S02E17 - The Thing",
     * "Regular.Show.2x17", "Episode 17". Strips the series name, SxxEyy / 2x17 / "Episode N" tokens and stray separators.
     * Returns "" when nothing but the code was there.
     */
    function cleanEpisodeName(name, seriesName, season, episode) {
        var n = String(name || "").trim();
        if (!n) return "";
        if (n.indexOf(" ") < 0 && /[._]/.test(n)) {                                    // file-name style: "Show.S02E17.720p.WEB"
            n = n.replace(/[._]+/g, " ")
                 .replace(/\s\b(?:\d{3,4}p|[xh]\s?26[45]|hevc|web(?:[\s-]?(?:dl|rip))?|blu-?ray|bdrip|hdtv|dvdrip|proper|repack)\b.*$/i, "");
        }
        if (seriesName) {
            var series = String(seriesName).trim();
            var loose = escapeRe(series).replace(/\\? /g, SEP + "+");                    // "Regular Show" ~ "Regular.Show"
            n = n.replace(new RegExp("^" + loose + SEP + "*", "i"), "");
        }
        n = n.replace(/\bS\d{1,3}\s*[._-]?\s*E\d{1,4}(?:\s*-?\s*E\d{1,4})*\b/gi, " ")
             .replace(/\b\d{1,2}x\d{1,3}\b/g, " ")
             .replace(/^(?:episode|ep\.?)\s*\d+\b/i, " ");
        if (episode != null) n = n.replace(new RegExp("^0*" + episode + "\\b" + SEP + "+"), "");   // "17 - Title"
        n = n.replace(new RegExp("^" + SEP + "+|" + SEP + "+$", "g"), "").replace(/\s{2,}/g, " ").trim();
        return n;
    }

    function episodeCode(item) {
        var s = item.ParentIndexNumber, e = item.IndexNumber;
        return (s != null ? "S" + s : "") + (e != null ? (s != null ? ":" : "") + "E" + e : "");
    }

    function episodeTitle(item) {
        return cleanEpisodeName(item.Name, item.SeriesName, item.ParentIndexNumber, item.IndexNumber);
    }

    /** "S2:E17 · The Thing", or just "S2:E17" when the name only repeated the code. */
    function episodeLabel(item) {
        if (item.Type !== "Episode") return "";
        var code = episodeCode(item), title = episodeTitle(item);
        if (code && title) return code + " \u00B7 " + title;
        return code || title || (item.Name || "");
    }

    function displayTitle(item) {
        return item.Type === "Episode" ? (item.SeriesName || item.Name || "") : (item.Name || "");
    }

    function metaTags(item) {
        var out = [];
        if (item.CommunityRating) out.push({ cls: "match", text: "★ " + item.CommunityRating.toFixed(1) });
        if (item.ProductionYear) out.push({ text: String(item.ProductionYear) });
        if (item.OfficialRating) out.push({ cls: "tag", text: item.OfficialRating });
        if (item.Type === "Series" && item.ChildCount) out.push({ text: item.ChildCount + (item.ChildCount === 1 ? " Season" : " Seasons") });
        else if (item.RunTimeTicks) out.push({ text: runtime(item.RunTimeTicks) });
        (item.Genres || []).slice(0, 3).forEach(function (g) { out.push({ text: g }); });
        return out;
    }

    // ------------------------------------------------------------------ technical badges (4K, Dolby Vision, 5.1 ...)
    /** [{text, cls}] from the primary video stream and the default audio stream. Empty without MediaStreams. */
    function techBadges(item) {
        if (!item) return [];
        var streams = item.MediaStreams;
        if (!(streams && streams.length) && item.MediaSources && item.MediaSources[0]) streams = item.MediaSources[0].MediaStreams;
        streams = streams || [];
        var video = streams.filter(function (s) { return s.Type === "Video" && !s.IsExternal; })[0];
        var audios = streams.filter(function (s) { return s.Type === "Audio"; });
        var audio = audios.filter(function (s) { return s.IsDefault; })[0] || audios[0];
        var out = [];
        if (video) {
            var w = video.Width || 0, h = video.Height || 0;
            if (w >= 3800 || h >= 2100) out.push({ text: "4K", cls: "uhd" });
            else if (w >= 1900 || h >= 1060) out.push({ text: "1080p" });
            else if (w >= 1260 || h >= 700) out.push({ text: "HD" });
            else if (w > 0) out.push({ text: "SD" });
            var range = String(video.VideoRangeType || "").toUpperCase();
            if (range.indexOf("DOVI") >= 0) out.push({ text: "Dolby Vision", cls: "dv" });
            else if (range.indexOf("HDR10PLUS") >= 0 || range.indexOf("HDR10+") >= 0) out.push({ text: "HDR10+", cls: "hdr" });
            else if (String(video.VideoRange || "").toUpperCase() === "HDR" || range.indexOf("HDR") >= 0 || range === "HLG") out.push({ text: "HDR", cls: "hdr" });
        }
        if (audio) {
            var label = [audio.Profile, audio.DisplayTitle, audio.Title].join(" ");
            var ch = audio.Channels || 0;
            if (/atmos/i.test(label)) out.push({ text: "Atmos", cls: "atmos" });
            else if (ch >= 8) out.push({ text: "7.1" });
            else if (ch >= 6) out.push({ text: "5.1" });
            else if (ch === 2) out.push({ text: "Stereo" });
            else if (ch === 1) out.push({ text: "Mono" });
        }
        return out;
    }

    function renderTechBadges(host, item) {
        host.replaceChildren();
        techBadges(item).forEach(function (b) { host.appendChild(el("span", "tech" + (b.cls ? " " + b.cls : ""), b.text)); });
        host.hidden = !host.firstChild;
        return host;
    }

    var techCache = new Map();
    /** Appends a badge strip to `parent` and fills it once the streams are known (one request per title, cached). */
    function loadTechBadges(parent, item, client, signal) {
        var host = el("span", "tech-badges");
        host.hidden = true;
        parent.appendChild(host);
        if (!item || !client) return host;
        var key = item.Id;
        var p = techCache.get(key);
        if (!p) {
            p = client.getTechItem(item).then(function (full) { return full ? techBadges(full) : []; }, function () { techCache.delete(key); return []; });
            techCache.set(key, p);
        }
        p.then(function (badges) {
            if (signal && signal.aborted) return;
            badges.forEach(function (b) { host.appendChild(el("span", "tech" + (b.cls ? " " + b.cls : ""), b.text)); });
            host.hidden = !badges.length;
        });
        return host;
    }

    // ------------------------------------------------------------------ people (Cast & Crew)
    function initials(name) {
        var parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
        var a = parts[0] ? parts[0].charAt(0) : "?", b = parts.length > 1 ? parts[parts.length - 1].charAt(0) : "";
        return (a + b).toUpperCase();
    }

    /** Round headshot (monogram until / unless the photo loads), name, character or job. */
    function createPersonCard(person, client, role) {
        var card = el("button", "person-card");
        card.type = "button";
        card.tabIndex = -1;
        card.setAttribute("aria-label", person.Name + (role ? ", " + role : ""));
        var photo = el("span", "pc-photo");
        photo.style.setProperty("--pf-color", avatarColor(person.Id || person.Name));
        photo.appendChild(el("span", "pc-mono", initials(person.Name)));
        var src = client.personImageUrl(person, pxFor(8));
        if (src) {
            var img = el("img");
            img.alt = "";
            img.decoding = "async";
            img.loading = "lazy";
            img.draggable = false;
            img.addEventListener("load", function () { photo.classList.add("has-img"); }, { once: true });
            img.addEventListener("error", function () { img.remove(); }, { once: true });
            img.src = src;
            photo.appendChild(img);
        }
        card.appendChild(photo);
        card.appendChild(el("span", "pc-name", person.Name || ""));
        if (role) card.appendChild(el("span", "pc-role", role));
        return card;
    }

    // ------------------------------------------------------------------ profile avatars
    var AVATAR_COLORS = ["#e50914", "#2f80ed", "#f2994a", "#27ae60", "#9b51e0", "#eb5757", "#00b8a9", "#f2c94c"];
    function avatarColor(id) {
        var h = 0;
        String(id || "").split("").forEach(function (c) { h = (h * 31 + c.charCodeAt(0)) >>> 0; });
        return AVATAR_COLORS[h % AVATAR_COLORS.length];
    }

    // Pixel width to request: what the card really occupies on this screen (avoids decoding 2000px posters for 215px cards).
    function pxFor(vw) {
        var dpr = Math.min(global.devicePixelRatio || 1, 2);
        return Math.ceil((global.innerWidth * vw / 100) * dpr / 50) * 50;
    }

    // ------------------------------------------------------------------ toast
    var toastTimer = null;
    function toast(text, ms) {
        var t = doc.getElementById("toast");
        t.textContent = text;
        t.classList.add("show");
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { t.classList.remove("show"); }, ms || 3200);
    }

    // ------------------------------------------------------------------ cards
    /**
     * kind: "poster" (2:3) | "landscape" (16:9 with caption + progress) | "collection" (16:9 franchise card)
     */
    function createCard(item, client, kind) {
        if (kind === "collection") return createCollectionCard(item, client);
        var card = el("button", "card" + (kind === "landscape" ? " landscape" : ""));
        card.type = "button";
        card.tabIndex = -1;                       // Phase 3 moves focus programmatically; no Tab-key trap
        card.dataset.itemId = item.Id;
        card.setAttribute("aria-label", displayTitle(item));
        cardItems.set(card, item);

        card.appendChild(el("div", "skeleton skeleton-fill"));
        card.appendChild(el("div", "fallback", displayTitle(item)));

        var src = kind === "landscape"
            ? client.landscapeUrl(item, { maxWidth: pxFor(20.5), quality: 85 })
            : client.imageUrl(item, "Primary", { maxWidth: pxFor(11.2), quality: 85 });
        if (src) {
            var img = el("img");
            img.alt = "";
            img.decoding = "async";
            img.loading = "lazy";
            img.draggable = false;
            img.addEventListener("load", function () { img.classList.add("loaded"); card.classList.add("has-art"); }, { once: true });
            img.addEventListener("error", function () { img.remove(); card.classList.add("art-failed"); }, { once: true });
            img.src = src;
            card.appendChild(img);
        } else {
            card.classList.add("art-failed");
        }

        var ud = item.UserData || {};
        if (kind === "landscape") {
            var cap = el("div", "caption");
            cap.appendChild(el("div", "t", displayTitle(item)));
            var sub = item.Type === "Episode" ? episodeLabel(item) : [item.ProductionYear, remaining(item)].filter(Boolean).join(" · ");
            if (sub) cap.appendChild(el("div", "s", sub));
            card.appendChild(cap);
            card.classList.add("has-caption");
        }

        var pct = progressPct(item);
        if (pct > 0 && pct < 100 && !ud.Played) {
            var bar = el("div", "progress");
            var fill = el("i");
            fill.style.width = pct.toFixed(1) + "%";
            bar.appendChild(fill);
            card.appendChild(bar);
        }

        if (ud.Played) {
            var b = el("span", "badge watched");
            b.innerHTML = ICONS.check;                       // static markup, no server data
            b.title = "Watched";
            card.appendChild(b);
            card.classList.add("played");
        } else if (item.Type === "Series" && ud.UnplayedItemCount) {
            card.appendChild(el("span", "badge", ud.UnplayedItemCount > 99 ? "99+" : String(ud.UnplayedItemCount)));
        }
        return card;
    }

    // ------------------------------------------------------------------ collection (franchise) cards
    /**
     * 16:9 franchise card for a Jellyfin BoxSet: the collection's Thumb / Backdrop (or, set later with setCardArt, the
     * backdrop of its first film), its logo or name over a frosted strip, and how many titles it holds.
     */
    function createCollectionCard(item, client) {
        var card = el("button", "card landscape collection");
        card.type = "button";
        card.tabIndex = -1;
        card.dataset.itemId = item.Id;
        card.setAttribute("aria-label", (item.Name || "") + (item.ChildCount ? ", " + item.ChildCount + " titles" : ""));
        cardItems.set(card, item);
        card.appendChild(el("div", "skeleton skeleton-fill"));
        card.appendChild(el("div", "fallback coll-fallback"));
        var src = client.imageUrl(item, "Thumb", { maxWidth: pxFor(24), quality: 85 }) ||
                  client.imageUrl(item, "Backdrop", { maxWidth: pxFor(24), quality: 85 });
        if (src) setCardArt(card, src);
        else card.classList.add("art-failed", "needs-art");
        card.appendChild(el("div", "coll-scrim"));
        var cap = el("div", "coll-cap");
        var name = el("div", "coll-name", item.Name || "");
        cap.appendChild(name);
        var logo = client.imageUrl(item, "Logo", { maxWidth: pxFor(14), quality: 90, allowParent: false });
        if (logo) {                                          // the franchise logo replaces the name once it loads
            var lg = el("img", "coll-logo");
            lg.alt = item.Name || "";
            lg.decoding = "async";
            lg.draggable = false;
            lg.addEventListener("load", function () { name.replaceWith(lg); }, { once: true });
            lg.src = logo;
        }
        if (item.ChildCount) cap.appendChild(el("span", "coll-count", item.ChildCount + (item.ChildCount === 1 ? " title" : " titles")));
        card.appendChild(cap);
        return card;
    }

    /** (Re)sets a card's artwork - e.g. a collection with no art of its own gets its first film's backdrop. */
    function setCardArt(card, src) {
        if (!card || !src) return;
        var old = card.querySelector("img.card-art");
        if (old) old.remove();
        var img = el("img", "card-art");
        img.alt = "";
        img.decoding = "async";
        img.loading = "lazy";
        img.draggable = false;
        img.addEventListener("load", function () {
            img.classList.add("loaded");
            card.classList.add("has-art");
            card.classList.remove("art-failed", "needs-art");
        }, { once: true });
        img.addEventListener("error", function () { img.remove(); card.classList.add("art-failed"); }, { once: true });
        img.src = src;
        var fb = card.querySelector(".fallback");
        if (fb && fb.nextSibling) card.insertBefore(img, fb.nextSibling); else card.appendChild(img);
    }

    function skeletonCard(kind) {
        var card = el("div", "card skeleton" + (kind === "poster" ? "" : " landscape"));
        card.setAttribute("aria-hidden", "true");
        return card;
    }

    // ------------------------------------------------------------------ rails
    /**
     * Creates a rail with skeleton cards right away (so the page layout never jumps), filled later.
     * @returns {{el: HTMLElement, fill: function(items, client), remove: function()}}
     */
    function createRail(container, opts) {
        var kind = opts.kind || "poster";
        var section = el("section", "rail" + (opts.className ? " " + opts.className : ""));
        section.dataset.navRow = opts.id;
        section.dataset.kind = kind;
        var title = el("h2", "rail-title skeleton");
        section.appendChild(title);
        var track = el("div", "rail-track");
        track.setAttribute("role", "list");
        for (var i = 0; i < SKELETON_CARDS; i++) track.appendChild(skeletonCard(kind));
        section.appendChild(track);
        container.appendChild(section);

        return {
            el: section,
            fill: function (items, client, onActivate) {
                title.classList.remove("skeleton");
                title.textContent = typeof opts.title === "function" ? opts.title() : opts.title;     // a function: known only once loaded
                if (opts.icon) {                                        // e.g. the seasonal row's badge
                    var badge = el("span", "rail-icon");
                    badge.innerHTML = opts.icon;                        // static icon markup only
                    title.insertBefore(badge, title.firstChild);
                }
                if (opts.subtitle) title.appendChild(el("small", null, opts.subtitle));
                var frag = doc.createDocumentFragment();
                items.forEach(function (item, index) {
                    var card = createCard(item, client, kind);
                    if (opts.decorate) opts.decorate(card, item, index);       // e.g. the hub's release-year chip
                    card.dataset.navCol = String(index);
                    card.setAttribute("role", "listitem");
                    cardHandlers.set(card, onActivate);
                    card.addEventListener("click", function () { onActivate(item, card); });
                    frag.appendChild(card);
                });
                track.replaceChildren(frag);
            },
            remove: function () { section.remove(); }
        };
    }

    // ------------------------------------------------------------------ hero
    function renderHero(item, client, handlers) {
        var hero = doc.getElementById("hero");
        var content = doc.getElementById("hero-content");
        var backdrop = doc.getElementById("hero-backdrop");
        hero.classList.remove("loading");
        content.replaceChildren();
        if (!item) {
            hero.hidden = true;
            return;
        }
        hero.hidden = false;

        var bg = client.imageUrl(item, "Backdrop", { maxWidth: Math.min(pxFor(100), 2560), quality: 85 });
        backdrop.classList.remove("ready");
        if (bg) {
            var pre = new Image();
            pre.onload = function () { backdrop.style.backgroundImage = 'url("' + bg.replace(/"/g, "%22") + '")'; backdrop.classList.add("ready"); };
            pre.src = bg;
        }

        var logo = client.imageUrl(item, "Logo", { maxWidth: pxFor(28), quality: 90 });
        var heading = el("h1", "hero-title", item.Type === "Episode" ? (item.SeriesName || item.Name) : item.Name);
        content.appendChild(heading);
        if (logo) {                                            // swap the text title for the logo once it actually loads
            var img = el("img", "hero-logo");
            img.alt = item.Name || "";
            img.onload = function () { heading.replaceWith(img); };
            img.src = logo;
        }

        var meta = el("div", "hero-meta");
        metaTags(item).forEach(function (m) { meta.appendChild(el("span", m.cls || "", m.text)); });
        content.appendChild(meta);

        if (item.Overview) content.appendChild(el("p", "hero-overview", item.Overview));

        var actions = el("div", "hero-actions");
        var resumeable = progressPct(item) > 0 && !(item.UserData || {}).Played;
        var play = el("button", "btn btn-play");
        play.type = "button";
        play.tabIndex = -1;
        play.dataset.navCol = "0";
        play.innerHTML = ICONS.play;
        play.appendChild(doc.createTextNode(resumeable ? "Resume" : "Play"));
        play.addEventListener("click", function () { handlers.onPlay(item); });

        var details = el("button", "btn btn-ghost");
        details.type = "button";
        details.tabIndex = -1;
        details.dataset.navCol = "1";
        details.innerHTML = ICONS.info;
        details.appendChild(doc.createTextNode("Details"));
        details.addEventListener("click", function () { handlers.onDetails(item); });

        actions.appendChild(play);
        actions.appendChild(details);
        content.appendChild(actions);

        if (resumeable) {
            var bar = el("div", "progress hero-progress");
            var fill = el("i");
            fill.style.width = progressPct(item).toFixed(1) + "%";
            bar.appendChild(fill);
            content.appendChild(bar);
        }
    }

    /** Swap a card for a fresh one (new watched state / progress); position, row and click handler stay. */
    function replaceCard(old, item, client) {
        var kind = old.classList.contains("collection") ? "collection" : old.classList.contains("landscape") ? "landscape" : "poster";
        var card = createCard(item, client, kind);
        card.dataset.navCol = old.dataset.navCol;
        card.setAttribute("role", "listitem");
        var handler = cardHandlers.get(old);
        if (handler) {
            cardHandlers.set(card, handler);
            card.addEventListener("click", function () { handler(item, card); });
        }
        old.replaceWith(card);
        return card;
    }

    AuraFlix.ui = {
        replaceCard: replaceCard,
        el: el,
        toast: toast,
        createCard: createCard,
        createRail: createRail,
        setCardArt: setCardArt,
        renderHero: renderHero,
        techBadges: techBadges,
        renderTechBadges: renderTechBadges,
        loadTechBadges: loadTechBadges,
        avatarColor: avatarColor,
        createPersonCard: createPersonCard,
        initials: initials,
        itemOf: function (card) { return cardItems.get(card); },
        fmt: { runtime: runtime, remaining: remaining, progressPct: progressPct, episodeLabel: episodeLabel, displayTitle: displayTitle,
               episodeCode: episodeCode, episodeTitle: episodeTitle, cleanEpisodeName: cleanEpisodeName }
    };
})(window);
