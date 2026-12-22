(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["mylist"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * AuraFlix "My List" = Jellyfin favourites.
 *
 *   toggle(item)    + My List / remove (Options / Triangle / Y on any card, or the pill on the details screen)
 *   has(item)       known state (seeded from the My List row, else the item's own UserData.IsFavorite)
 *   onChange(fn)    fn(itemId, isFavorite, item) - the home row and the details pill update live
 *
 * Episodes and seasons go on the list as their show (that is what Netflix keeps on My List too).
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix;
    var ui = AuraFlix.ui;

    function MyList(ctx) {
        this.ctx = ctx;                 // { client }
        this.state = {};                // itemId -> true / false (what the server last said)
        this.pending = {};
        this.listeners = [];
    }

    MyList.prototype = {
        reset: function () { this.state = {}; this.pending = {}; },

        seed: function (items) {
            var self = this;
            (items || []).forEach(function (it) { self.state[it.Id] = true; });
        },

        /** What goes on the list for this card: the show for an episode / season. */
        target: function (item) {
            if (!item) return null;
            if ((item.Type === "Episode" || item.Type === "Season") && item.SeriesId) {
                return { Id: item.SeriesId, Name: item.SeriesName || item.Name, Type: "Series" };
            }
            return item;
        },

        has: function (item) {
            var t = this.target(item);
            if (!t) return false;
            if (t.Id in this.state) return this.state[t.Id];
            return !!(t.UserData && t.UserData.IsFavorite);
        },

        onChange: function (fn) { this.listeners.push(fn); },

        toggle: function (item) {
            var self = this;
            var t = this.target(item);
            if (!t || !t.Id) return Promise.resolve(null);
            if (t.Type && ["Movie", "Series", "Video", "BoxSet", "MusicVideo"].indexOf(t.Type) < 0) {
                ui.toast("Only movies and shows can go on My List.");
                return Promise.resolve(null);
            }
            if (this.pending[t.Id]) return this.pending[t.Id];
            var want = !this.has(t);
            var name = ui.fmt.displayTitle(t) || "This title";
            var p = this.ctx.client.setFavorite(t.Id, want).then(function (data) {
                var fav = data && typeof data.IsFavorite === "boolean" ? data.IsFavorite : want;
                self.state[t.Id] = fav;
                if (item.UserData) item.UserData.IsFavorite = fav;
                ui.toast(fav ? "✓  " + name + " added to My List" : name + " removed from My List");
                self.listeners.forEach(function (fn) { try { fn(t.Id, fav, t); } catch (e) { console.error(e); } });
                return fav;
            }, function (err) {
                ui.toast(err.message || "Could not update My List.", 4000);
                return null;
            });
            this.pending[t.Id] = p;
            p.finally(function () { delete self.pending[t.Id]; });
            return p;
        }
    };

    AuraFlix.MyList = MyList;
})(window);
