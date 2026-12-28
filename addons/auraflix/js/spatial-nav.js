(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["spatial-nav"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * AuraFlix - Gamepad spatial navigation engine (Phase 3)
 *
 * Model: a stack of LAYERS (home screen, details modal, sign-in card). Only the top layer receives input.
 * A layer is a grid of ROWS ([data-nav-row]) in DOM order; each row holds ITEMS ([data-nav-col], or the row itself
 * when it carries data-nav-col). Rows and items are re-read on every key press, so rails that fill in late, empty
 * rails that get removed and skeletons that turn into cards never leave the focus pointing at a dead element.
 *
 *   currentRow / currentColumn   index of the focused row / item in the active layer
 *   per-row memory               coming back to a row restores the item you left it on (Netflix behaviour)
 *
 * Input: AuraDeck's GamepadManager turns the pad into KeyboardEvents (main.py PAD_KEYMAP) dispatched on
 * document.activeElement. Those events are untrusted, so the browser runs no default action for them; real
 * keyboard events would, so every handled key is preventDefault()-ed (no native scrolling, no double "click").
 *
 *   D-pad / L1 R1 -> Arrow keys      move
 *   Cross / A     -> Enter           activate
 *   Circle / B    -> Escape          back (layer decides: close modal, jump to top, leave AuraFlix)
 *   Square        -> F17 (AuraFlix)  layer's onSquare (Voice Search on home / Search), else back
 *                    Backspace       (older AuraDeck bridge / real keyboard) back
 *   Triangle / Y  -> "t"             options (details for the focused title)
 *   L2 / R2       -> PageUp/PageDown jump a screen-width along the row
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix = global.AuraFlix || {};
    var doc = global.document;

    var ROW_SEL = "[data-nav-row]";
    var ITEM_SEL = "[data-nav-col]";
    var TARGET_TTL_MS = 900;          // how long a smooth-scroll target is trusted over the live scroll position

    var KEYMAP = {
        ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down",
        Enter: "activate", NumpadEnter: "activate", " ": "activate",
        Escape: "back", Backspace: "back", BrowserBack: "back", GoBack: "back", F17: "square",
        t: "options", T: "options", ContextMenu: "options",
        PageUp: "pageLeft", PageDown: "pageRight", Home: "rowStart", End: "rowEnd"
    };

    function visible(el) {
        if (!el || !el.isConnected || el.hidden) return false;
        if (el.offsetParent === null && getComputedStyle(el).position !== "fixed") return false;
        return true;
    }

    function usable(el) {
        return visible(el) && !el.disabled && el.getAttribute("aria-disabled") !== "true";
    }

    function itemsOf(row) {
        if (row.matches(ITEM_SEL)) return usable(row) ? [row] : [];
        return Array.prototype.filter.call(row.querySelectorAll(ITEM_SEL), function (el) {
            return usable(el) && el.closest(ROW_SEL) === row;           // ignore items of nested rows
        });
    }

    function keyOf(el) {
        return el ? (el.dataset.navKey || el.dataset.itemId || el.dataset.navCol || "") : "";
    }

    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

    function isTextInput(el) {
        return el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !/^(button|submit|checkbox|radio|range)$/i.test(el.type)));
    }

    // ------------------------------------------------------------------ scrolling helpers
    function scrollTarget(el, axis) {
        var t = el["_navTarget" + axis];
        if (t && Date.now() - t.at < TARGET_TTL_MS) return t.value;
        return axis === "X" ? el.scrollLeft : el.scrollTop;
    }

    function scrollTo(el, axis, value, smooth) {
        var max = axis === "X" ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
        value = Math.round(clamp(value, 0, Math.max(0, max)));
        if (Math.abs(value - scrollTarget(el, axis)) < 1) return;
        el["_navTarget" + axis] = { value: value, at: Date.now() };
        var opts = { behavior: smooth ? "smooth" : "auto" };
        opts[axis === "X" ? "left" : "top"] = value;
        el.scrollTo(opts);
    }

    /** Keeps `item` inside the horizontal scroller with a peek of its neighbour on each side. */
    function revealX(track, item, smooth) {
        if (!track || track.scrollWidth <= track.clientWidth + 1) return;
        var cs = getComputedStyle(track);
        var pad = parseFloat(cs.paddingLeft) || 0;
        var peek = item.offsetWidth * 0.35;
        var left = item.offsetLeft, right = left + item.offsetWidth;   // layout position: immune to running scrolls/zoom
        var current = scrollTarget(track, "X");
        var target = current;
        if (left - pad - peek < current) target = left - pad - peek;
        else if (right + pad + peek > current + track.clientWidth) target = right + pad + peek - track.clientWidth;
        if (item === itemsOf(item.closest(ROW_SEL))[0]) target = 0;      // first item: snap fully home
        scrollTo(track, "X", target, smooth);
    }

    function topWithin(el, scroller) {
        return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    }

    // ------------------------------------------------------------------ layer
    function Layer(opts) {
        this.id = opts.id;
        this.root = opts.root;
        this.scroller = opts.scroller || null;          // vertical scroller of this layer
        this.homeRow = opts.homeRow || null;            // preferred first row ("hero")
        this.vAlign = opts.vAlign || "anchor";          // "anchor": focused row sits at anchorRatio; "nearest": just keep it visible
        this.anchorRatio = opts.anchorRatio === undefined ? 0.2 : opts.anchorRatio;
        this.topRows = opts.topRows || [];              // rows that scroll the layer all the way to the top
        this.onActivate = opts.onActivate || null;      // (el, nav) -> true if handled
        this.onBack = opts.onBack || null;              // (nav) -> true if handled
        this.onOptions = opts.onOptions || null;        // (el, nav)
        this.onSquare = opts.onSquare || null;          // (el, nav) -> true if handled (else Square = back)
        this.onFocus = opts.onFocus || null;            // (el, rowEl, nav)
        this.onKey = opts.onKey || null;                // (action, el, nav) -> true if handled (e.g. PIN pad: up / down = digit)
        this.rowId = null;
        this.memory = opts.memory || {};                // rowId -> {key, index} (a layer may start with some, e.g. its bar button)
        this.el = null;
        this.rowIndex = 0;                              // last row index, used when the focused row disappears
        this.touched = false;                           // user moved since the layer opened
        this.restoreTo = opts.restoreTo || null;        // element to re-focus on the layer below when this one closes
        this.lead = opts.lead || [];                    // rows outside root that come first (the top bar)
    }

    /** In this layer: inside its root, or in one of its lead rows (the top bar). */
    Layer.prototype.contains = function (el) {
        return !!el && (this.root.contains(el) || this.lead.some(function (row) { return row.contains(el); }));
    };

    Layer.prototype.rows = function () {
        var usable = function (row) { return visible(row) && itemsOf(row).length > 0; };
        return this.lead.filter(usable).concat(Array.prototype.filter.call(this.root.querySelectorAll(ROW_SEL), usable));
    };

    // ------------------------------------------------------------------ engine
    function SpatialNav(opts) {
        opts = opts || {};
        this.layers = [];
        this.enabled = true;
        this.mode = "pad";                              // "pad" | "mouse": who owns the focus ring
        this.onMove = opts.onMove || null;              // (direction, moved:boolean) e.g. for sounds
        this.currentRow = -1;
        this.currentColumn = -1;
        this._lastPointer = null;
        var self = this;
        this._onKey = function (e) { self.handleKey(e); };
        this._onPointer = function (e) { self._pointer(e); };
        this._onWheel = function () { self._setMode("mouse"); };
    }

    SpatialNav.prototype = {
        attach: function () {
            global.addEventListener("keydown", this._onKey, true);          // capture: runs before any other handler
            doc.addEventListener("mousemove", this._onPointer, { passive: true });
            doc.addEventListener("wheel", this._onWheel, { passive: true });
            return this;
        },

        detach: function () {
            global.removeEventListener("keydown", this._onKey, true);
            doc.removeEventListener("mousemove", this._onPointer);
            doc.removeEventListener("wheel", this._onWheel);
            this.layers.forEach(function (l) { if (l.el) l.el.classList.remove("is-focused"); });
            this.layers = [];
        },

        // ---------------- layers
        top: function () { return this.layers[this.layers.length - 1] || null; },

        layer: function (id) {
            for (var i = 0; i < this.layers.length; i++) if (this.layers[i].id === id) return this.layers[i];
            return null;
        },

        /** Replaces the whole stack with one layer (switching screens). */
        setLayer: function (opts) {
            this.layers.forEach(function (l) { if (l.el) l.el.classList.remove("is-focused"); });
            this.layers = [];
            return this.pushLayer(opts);
        },

        pushLayer: function (opts) {
            var below = this.top();
            if (below && below.el) below.el.classList.remove("is-focused");
            var layer = new Layer(opts);
            if (below && !layer.restoreTo) layer.restoreTo = below.el;
            this.layers.push(layer);
            this.refresh();
            return layer;
        },

        popLayer: function (id) {
            var layer = id ? this.layer(id) : this.top();
            if (!layer) return;
            var wasTop = layer === this.top();
            if (layer.el) layer.el.classList.remove("is-focused");
            this.layers.splice(this.layers.indexOf(layer), 1);
            if (!wasTop) return;
            var below = this.top();
            if (!below) return;
            if (layer.restoreTo && layer.restoreTo.isConnected && below.contains(layer.restoreTo)) {
                this.focusElement(layer.restoreTo, { scroll: false });
            } else {
                below.el = null;
                this.refresh();
            }
        },

        // ---------------- queries
        current: function () {
            var l = this.top();
            return l ? { layer: l.id, rowId: l.rowId, row: this.currentRow, column: this.currentColumn, el: l.el } : null;
        },

        // ---------------- focus
        /** Re-validates focus after DOM changes. Call it whenever rows are added, filled or removed. */
        refresh: function () {
            var l = this.top();
            if (!l) return;
            var rows = l.rows();
            if (!rows.length) { this._clear(l); return; }

            // Untouched layer: follow the preferred home row as soon as it has something focusable (hero renders late).
            if (!l.touched && l.homeRow) {
                var home = rows.filter(function (r) { return r.dataset.navRow === l.homeRow; })[0];
                if (home && (!l.el || l.rowId !== l.homeRow)) { this._focusIn(l, home, 0, { scroll: true, smooth: false }); return; }
            }
            if (l.el && l.el.isConnected && usable(l.el) && l.contains(l.el)) {
                this._sync(l);                               // still valid: only indices may have shifted
                return;
            }
            // Focus was lost (row removed, items replaced): same row id if it still exists, else the nearest row.
            var row = rows.filter(function (r) { return r.dataset.navRow === l.rowId; })[0];
            if (!row) row = l.rowId === null ? rows[0] : (rows[clamp(l.rowIndex, 0, rows.length - 1)] || rows[0]);
            var mem = l.memory[row.dataset.navRow];
            this._focusIn(l, row, mem ? mem.index : 0, { scroll: true, smooth: false, key: mem && mem.key });
        },

        focusRow: function (rowId, opts) {
            var l = this.top();
            if (!l) return false;
            var row = l.rows().filter(function (r) { return r.dataset.navRow === rowId; })[0];
            if (!row) return false;
            var mem = l.memory[rowId];
            this._focusIn(l, row, opts && opts.column !== undefined ? opts.column : (mem ? mem.index : 0),
                Object.assign({ scroll: true, smooth: true, key: mem && mem.key }, opts));
            return true;
        },

        focusElement: function (el, opts) {
            var l = this.top();
            if (!l || !el || !l.contains(el)) return false;
            var row = el.closest(ROW_SEL);
            if (!row) return false;
            var idx = itemsOf(row).indexOf(el);
            if (idx < 0) return false;
            this._focusIn(l, row, idx, Object.assign({ scroll: true, smooth: true }, opts));
            return true;
        },

        _focusIn: function (l, row, index, opts) {
            opts = opts || {};
            var items = itemsOf(row);
            if (!items.length) return;
            var el = null;
            if (opts.key) el = items.filter(function (i) { return keyOf(i) === opts.key; })[0] || null;
            if (!el) el = items[clamp(index, 0, items.length - 1)];

            if (l.el && l.el !== el) l.el.classList.remove("is-focused");
            var prevRow = l.el && l.el.closest(ROW_SEL);
            if (prevRow && prevRow !== row) prevRow.classList.remove("is-active-row");
            l.el = el;
            l.rowId = row.dataset.navRow;
            row.classList.add("is-active-row");
            el.classList.add("is-focused");
            this._sync(l);
            if (doc.activeElement !== el && !(isTextInput(doc.activeElement) && el.contains(doc.activeElement))) {
                try { el.focus({ preventScroll: true }); } catch (e) { /* not focusable: the class is enough */ }
            }
            if (opts.scroll !== false) this._reveal(l, row, el, opts.smooth !== false);
            if (l.onFocus) l.onFocus(el, row, this);
        },

        _sync: function (l) {
            var rows = l.rows();
            var row = l.el.closest(ROW_SEL);
            this.currentRow = l.rowIndex = Math.max(0, rows.indexOf(row));
            this.currentColumn = itemsOf(row).indexOf(l.el);
            l.memory[l.rowId] = { key: keyOf(l.el), index: this.currentColumn };
        },

        _clear: function (l) {
            if (l.el) l.el.classList.remove("is-focused");
            l.el = null;
            this.currentRow = this.currentColumn = -1;
        },

        _reveal: function (l, row, el, smooth) {
            var track = el.closest("[data-nav-scroll], .rail-track");
            if (track && row.contains(track)) revealX(track, el, smooth);
            var sc = l.scroller;
            if (!sc) return;
            var id = row.dataset.navRow;
            if (id === l.homeRow || l.topRows.indexOf(id) >= 0) { scrollTo(sc, "Y", 0, smooth); return; }
            var top = topWithin(row, sc);
            if (l.vAlign === "anchor") {
                scrollTo(sc, "Y", top - sc.clientHeight * l.anchorRatio, smooth);
            } else {
                var cur = scrollTarget(sc, "Y"), margin = sc.clientHeight * 0.08, h = row.offsetHeight;
                if (top - margin < cur) scrollTo(sc, "Y", top - margin, smooth);
                else if (top + h + margin > cur + sc.clientHeight) scrollTo(sc, "Y", top + h + margin - sc.clientHeight, smooth);
            }
        },

        // ---------------- movement
        move: function (dir) {
            var l = this.top();
            if (!l) return false;
            l.touched = true;
            if (!l.el || !l.el.isConnected) { this.refresh(); return !!l.el; }
            var rows = l.rows();
            var row = l.el.closest(ROW_SEL);
            var r = rows.indexOf(row);
            var items = itemsOf(row);
            var c = items.indexOf(l.el);
            if (r < 0 || c < 0) { this.refresh(); return false; }

            if (dir === "left" || dir === "right" || dir === "pageLeft" || dir === "pageRight" || dir === "rowStart" || dir === "rowEnd") {
                var step = dir === "left" ? -1 : dir === "right" ? 1 : 0;
                if (dir === "pageLeft" || dir === "pageRight") {
                    var per = Math.max(1, Math.floor((row.querySelector(".rail-track") || row).clientWidth / Math.max(1, l.el.offsetWidth)) - 1);
                    step = dir === "pageLeft" ? -per : per;
                }
                var target = dir === "rowStart" ? 0 : dir === "rowEnd" ? items.length - 1 : clamp(c + step, 0, items.length - 1);
                if (target === c) { this._bump(l.el, step < 0 ? "left" : "right"); return false; }
                this._focusIn(l, row, target, { smooth: true });
                return true;
            }

            var dr = dir === "up" ? -1 : 1;
            var nr = r + dr;
            if (nr < 0 || nr >= rows.length) { this._bump(l.el, dir); return false; }
            var next = rows[nr];
            var mem = l.memory[next.dataset.navRow];
            var col = mem ? mem.index : this._nearestColumn(l.el, next);
            this._focusIn(l, next, col, { smooth: true, key: mem && mem.key });
            return true;
        },

        /** First visit to a row: the item visually closest to the current one (e.g. hero buttons -> cards below). */
        _nearestColumn: function (from, row) {
            var items = itemsOf(row);
            var x = from.getBoundingClientRect().left;
            var best = 0, bestD = Infinity;
            for (var i = 0; i < items.length; i++) {
                var rect = items[i].getBoundingClientRect();
                if (rect.right < 0 || rect.left > global.innerWidth) continue;      // only what is on screen
                var d = Math.abs(rect.left - x);
                if (d < bestD) { bestD = d; best = i; }
            }
            return best;
        },

        _bump: function (el, dir) {
            el.classList.remove("nav-bump-left", "nav-bump-right", "nav-bump-up", "nav-bump-down");
            void el.offsetWidth;                                                  // restart the animation
            el.classList.add("nav-bump-" + dir);
            setTimeout(function () { el.classList.remove("nav-bump-" + dir); }, 260);
        },

        activate: function () {
            var l = this.top();
            if (!l || !l.el) return;
            l.touched = true;
            if (l.onActivate && l.onActivate(l.el, this)) return;
            l.el.click();
        },

        back: function () {
            var l = this.top();
            if (!l) return;
            if (l.onBack && l.onBack(this)) return;
            if (this.layers.length > 1) this.popLayer();
        },

        options: function () {
            var l = this.top();
            if (l && l.el && l.onOptions) l.onOptions(l.el, this);
        },

        /** Pad Square / X (F17 from AuraDeck). Layers may claim it (Voice Search); otherwise it keeps meaning "back". */
        square: function () {
            var l = this.top();
            if (!l) return;
            if (l.onSquare && l.onSquare(l.el, this)) return;
            if (this.onSquare && this.onSquare(l, this)) return;
            this.back();
        },

        // ---------------- input
        handleKey: function (e) {
            if (!this.enabled || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
            var action = KEYMAP[e.key];
            if (!action || !this.top()) return;

            // Real typing in a text box (dev mode / physical keyboard): keep caret keys, Backspace and letters.
            var active = doc.activeElement;
            if (isTextInput(active)) {
                if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Backspace" || e.key === " " ||
                    e.key === "Home" || e.key === "End" || action === "options") return;
            } else if (e.key === " " && e.isTrusted === false) {
                return;
            }

            e.preventDefault();                 // no native scrolling, no native button activation (would double-fire)
            e.stopPropagation();
            this._setMode("pad");
            var top = this.top();
            if (top.onKey && top.onKey(action, top.el, this)) return;
            switch (action) {
                case "activate": this.activate(); break;
                case "back": this.back(); break;
                case "options": this.options(); break;
                case "square": this.square(); break;
                default:
                    var moved = this.move(action);
                    if (this.onMove) this.onMove(action, moved);
            }
        },

        _pointer: function (e) {
            var p = this._lastPointer;
            this._lastPointer = { x: e.clientX, y: e.clientY };
            if (!p || (Math.abs(p.x - e.clientX) + Math.abs(p.y - e.clientY)) < 3) return;   // scroll under a resting cursor is not a move
            this._setMode("mouse");
            var l = this.top();
            var t = e.target && e.target.closest ? e.target.closest(ITEM_SEL) : null;
            if (l && t && t !== l.el && l.contains(t) && usable(t)) {
                l.touched = true;
                this.focusElement(t, { scroll: false });
            }
        },

        _setMode: function (mode) {
            if (this.mode === mode) return;
            this.mode = mode;
            doc.documentElement.classList.toggle("using-pad", mode === "pad");
            doc.documentElement.classList.toggle("using-mouse", mode === "mouse");
        }
    };

    AuraFlix.SpatialNav = SpatialNav;
    AuraFlix.navUtil = { itemsOf: itemsOf, visible: visible, KEYMAP: KEYMAP };
})(window);
