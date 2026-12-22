(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["seasonal"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * Seasonal Spotlight: a date-aware row on the home screen (and a weighted hero pick).
 *
 *   Oct 1  - Oct 31   Halloween & Horror Picks        genres Horror, Thriller + Halloween / Haunted / Spooky / Monster
 *   Nov 15 - Dec 31   Christmas & Holiday Favorites   genres Holiday, Christmas + Christmas / Holiday / Santa / Elf /
 *                                                     Grinch / Snow / Winter (titles), festive words in overviews
 *   Feb 1  - Feb 14   Valentine's & Romance           genre Romance + Valentine / Love (titles)
 *
 * Jellyfin's searchTerm only looks at titles, so overview matches come from a scan of the genres festive films usually
 * hide in (Comedy, Family, Animation ...). Every hit is scored - title keyword 3, overview keyword 2, core genre 2,
 * side genre (Thriller) 1 - so the best matches lead the row. Outside the windows, or with no matches, there is no row.
 *
 * Testing another date: window.__auraflixToday = "2026-10-12" before the home screen loads (or AuraFlix.seasonal.now).
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;

    var ICONS = {
        pumpkin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12.6 4.2c.4-1 1.3-1.7 2.4-1.9l.3 1.2c-.6.1-1.1.5-1.3 1 3.7.2 6.8 3.7 6.8 8.1 0 4.5-3.2 8.2-7.2 8.2-.6 0-1.1-.1-1.6-.2-.5.1-1 .2-1.6.2-4 0-7.2-3.7-7.2-8.2 0-4.5 3.2-8.2 7.2-8.2.6 0 1.1.1 1.6.2zM8 10.5 6.8 13h2.5zm8 0L14.7 13h2.5zM7.5 15.5c1 1.6 2.7 2.5 4.5 2.5s3.5-.9 4.5-2.5l-1.4.4-.6.9-.8-.7-1.7.4-1.7-.4-.8.7-.6-.9z"/></svg>',
        snowflake: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 2h2v4.6l2.6-2.6 1.4 1.4L13 9.4V11h1.6l4-4 1.4 1.4-2.6 2.6H22v2h-4.6l2.6 2.6-1.4 1.4-4-4H13v1.6l4 4-1.4 1.4-2.6-2.6V22h-2v-4.6l-2.6 2.6L7 18.6l4-4V13H9.4l-4 4L4 15.6 6.6 13H2v-2h4.6L4 8.4 5.4 7l4 4H11V9.4l-4-4L8.4 4 11 6.6z"/></svg>',
        heart: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.4 10.6 20C5.4 15.4 2 12.3 2 8.5 2 5.4 4.4 3 7.5 3c1.7 0 3.4.8 4.5 2.1C13.1 3.8 14.8 3 16.5 3 19.6 3 22 5.4 22 8.5c0 3.8-3.4 6.9-8.6 11.5z"/></svg>'
    };

    var THEMES = [
        { id: "halloween", from: [10, 1], to: [10, 31], title: "Halloween & Horror Picks", short: "Halloween Pick", icon: ICONS.pumpkin,
          genres: ["Horror"], sideGenres: ["Thriller"],
          titleWords: ["halloween", "haunted", "haunting", "spooky", "monster", "monsters"],
          overviewWords: ["halloween", "haunted", "haunting", "spooky", "trick-or-treat", "ghost"],
          scanGenres: ["Comedy", "Family", "Animation", "Fantasy"] },
        { id: "holiday", from: [11, 15], to: [12, 31], title: "Christmas & Holiday Favorites", short: "Holiday Favorite", icon: ICONS.snowflake,
          genres: ["Holiday", "Christmas"], sideGenres: [],
          titleWords: ["christmas", "xmas", "holiday", "holidays", "santa", "elf", "elves", "grinch", "snow", "winter", "noel", "mistletoe"],
          // overviews: festive words only - "snow" / "winter" in a synopsis would pull in every mountain thriller
          overviewWords: ["christmas", "xmas", "santa", "santa claus", "elf", "elves", "grinch", "north pole", "christmas eve", "holiday season", "reindeer"],
          scanGenres: ["Comedy", "Family", "Animation", "Romance", "Fantasy", "Kids", "Children"] },
        { id: "valentine", from: [2, 1], to: [2, 14], title: "Valentine's & Romance", short: "Valentine's Pick", icon: ICONS.heart,
          genres: ["Romance"], sideGenres: [],
          titleWords: ["valentine", "valentines", "love"],
          overviewWords: ["valentine's day", "valentine"],
          scanGenres: [] }
    ];

    var ROW_LIMIT = 24;
    var SCAN_LIMIT = 300;               // overview scan: how many titles from the scan genres are read
    var KEYWORD_LIMIT = 20;             // per title keyword search
    var SIDE_GENRE_MAX = 6;             // titles that only match a side genre (Thriller in October)

    function today() {
        var forced = global.__auraflixToday;
        if (forced) {
            var m = String(forced).match(/^(\d{4})-(\d{2})-(\d{2})/);
            if (m) return new Date(+m[1], +m[2] - 1, +m[3], 12);
        }
        return new Date();
    }

    /** The theme whose window contains `date` (local calendar date), or null. */
    function activeTheme(date) {
        date = date || seasonal.now();
        var md = (date.getMonth() + 1) * 100 + date.getDate();
        for (var i = 0; i < THEMES.length; i++) {
            var t = THEMES[i];
            if (md >= t.from[0] * 100 + t.from[1] && md <= t.to[0] * 100 + t.to[1]) return t;
        }
        return null;
    }

    function wordRe(words) {
        var esc = words.map(function (w) { return w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"); });
        return new RegExp("(^|[^a-z0-9])(" + esc.join("|") + ")(?=$|[^a-z0-9])", "i");
    }

    function hasGenre(item, list) {
        var lower = list.map(function (g) { return g.toLowerCase(); });
        return (item.Genres || []).some(function (g) { return lower.indexOf(String(g).toLowerCase()) >= 0; });
    }

    function score(item, theme) {
        var s = 0;
        if (wordRe(theme.titleWords).test(item.Name || "")) s += 3;
        var text = [item.Overview || ""].concat(item.Taglines || [], item.Tags || []).join(" ");
        if (theme.overviewWords.length && wordRe(theme.overviewWords).test(text)) s += 2;
        if (hasGenre(item, theme.genres)) s += 2;
        else if (theme.sideGenres.length && hasGenre(item, theme.sideGenres)) s += 1;
        return s;
    }

    /**
     * Matching titles for the theme, best first. Resolves with [] on any failure (the row just stays away).
     * run: the home screen's request limiter, so the extra queries queue behind the core rows.
     */
    function fetchTheme(client, theme, opts, run) {
        run = run || function (fn) { return fn(); };
        var types = "Movie,Series";
        var base = { recursive: true, includeItemTypes: types, enableTotalRecordCount: false };
        var q = [];
        function query(extra) {
            q.push(run(function () {
                return client.getItems(Object.assign({}, base, extra), opts).then(function (r) { return (r && r.Items) || []; }, function () { return []; });
            }));
        }
        // 1. the theme's genres (Jellyfin takes a pipe-separated list) and tags
        query({ genres: theme.genres.concat(theme.sideGenres).join("|"), sortBy: "Random", limit: 80 });
        query({ tags: theme.genres.concat(theme.titleWords.slice(0, 4)).join("|"), limit: 40 });
        // 2. title keywords
        theme.titleWords.forEach(function (w) { query({ searchTerm: w, limit: KEYWORD_LIMIT }); });
        // 3. overview scan in the genres festive films are usually filed under
        if (theme.scanGenres.length) query({ genres: theme.scanGenres.join("|"), limit: SCAN_LIMIT, fields: "Overview,Genres,Tags,Taglines,ProductionYear,ImageTags,BackdropImageTags,CommunityRating,OfficialRating,RunTimeTicks,ChildCount" });

        return Promise.all(q).then(function (lists) {
            var seen = {}, out = [];
            [].concat.apply([], lists).forEach(function (it) {
                if (!it || !it.Id || seen[it.Id] || (it.Type !== "Movie" && it.Type !== "Series")) return;
                seen[it.Id] = true;
                var s = score(it, theme);
                if (s > 0) out.push({ item: it, s: s, r: Math.random() });
            });
            out.sort(function (a, b) { return b.s - a.s || a.r - b.r; });
            var sideOnly = 0;                                  // a plain Thriller is a weak match: a few at the end, not a shelf of them
            out = out.filter(function (x) { return x.s > 1 || ++sideOnly <= SIDE_GENRE_MAX; });
            return out.slice(0, ROW_LIMIT).map(function (x) { return x.item; });
        }, function () { return []; });
    }

    var seasonal = {
        THEMES: THEMES,
        now: today,
        activeTheme: activeTheme,
        fetchTheme: fetchTheme,
        score: score,
        HERO_CHANCE: 2 / 3              // how often the hero shows one of the top two seasonal titles while a season runs
    };
    AuraFlix.seasonal = seasonal;
})(window);
