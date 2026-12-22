(function (g) { var A = g.AuraFlix = g.AuraFlix || {}; (A.builds = A.builds || {})["osk"] = "2026.11.19-2"; })(window);   // build stamp: stale-file check in index.html
/*
 * On-screen keyboard inside the page - typing with a controller (sign-in, PIN, Search).
 *
 * The Python version opens this keyboard as its own window (main.py PS5KeyboardDialog); the Rust (Tauri) version has
 * no second window, so the same keyboard lives here as an overlay. Same layout and controls:
 *
 *   D-pad / stick   move              A / Enter   press the key          B / Esc   cancel
 *   Square / X      delete            Y           Shift                  Start     done
 *   L1 / R1         move the text cursor          R2   space             L3 + R3   clear
 *   A real keyboard types straight in (Enter = done, Backspace, arrows move the selection).
 *
 *   AuraFlix.osk.open({ title, text, onChange }) -> Promise<{ text, ok }>    onChange(text) fires as the text changes
 *   AuraFlix.osk.isOpen()
 *   AuraFlix.osk.padKey(action) -> [key, code, keyCode] | null   the key a pad action means while the keyboard is open
 *
 * Its key listener is registered when this file loads - before the page's navigation and screensaver listeners - so
 * while it is open every key stays inside it.
 */
(function (global) {
    "use strict";
    var AuraFlix = global.AuraFlix = global.AuraFlix || {};
    var doc = global.document;

    var LAYOUTS = {
        abc: [["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
              ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
              ["a", "s", "d", "f", "g", "h", "j", "k", "l", "@", "#"],
              ["z", "x", "c", "v", "b", "n", "m", "-", "?", "!", "/"]],
        sym: [["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
              ["!", "@", "#", "$", "%", "^", "&", "*", "(", ")"],
              ["-", "_", "=", "+", "[", "]", "{", "}", ":", ";"],
              ["\"", "'", ",", ".", "?", "/", "~", "`", "|", "\\"]],
        acc: [["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
              ["\u00e0", "\u00e1", "\u00e2", "\u00e4", "\u00e3", "\u00e5", "\u00e6", "\u00e7", "\u00e8", "\u00e9"],
              ["\u00ea", "\u00eb", "\u00ec", "\u00ed", "\u00ee", "\u00ef", "\u00f1", "\u00f2", "\u00f3", "\u00f4"],
              ["\u00f6", "\u00f5", "\u00f8", "\u0153", "\u00f9", "\u00fa", "\u00fb", "\u00fc", "\u00df", "\u00ff"]]
    };
    // pad actions with a meaning of their own while the keyboard is open (the rest use the normal keys)
    var PAD_KEYS = {
        l1: ["F13", "F13", 124], r1: ["F14", "F14", 125], start: ["F15", "F15", 126], clear: ["F16", "F16", 127],
        options: ["t", "KeyT", 84]
    };

    var root = null, gridEl, fieldEl, titleEl, bCancel, bDone;
    var layout, shift, text, caret, rows, els, sel, cur = null;

    function h(tag, cls, txt) {
        var e = doc.createElement(tag);
        if (cls) e.className = cls;
        if (txt != null) e.textContent = txt;
        return e;
    }
    function hint(btn, glyphText, label) {
        var s = h("span");
        var b = h("b", null, glyphText);
        if (btn) b.setAttribute("data-btn", btn);
        s.appendChild(b);
        s.appendChild(doc.createTextNode(label));
        return s;
    }

    function ensure() {
        if (root) return;
        root = h("div", "osk");
        root.id = "osk";
        root.hidden = true;
        root.setAttribute("role", "dialog");
        var panel = h("div", "osk-panel");
        var head = h("div", "osk-head");
        titleEl = h("div", "osk-title");
        fieldEl = h("div", "osk-field");
        head.appendChild(titleEl);
        head.appendChild(fieldEl);
        gridEl = h("div", "osk-grid");
        var strip = h("div", "osk-strip");
        var hints = h("div", "osk-hints");
        hints.appendChild(hint("confirm", "A", "Select"));
        hints.appendChild(hint("square", "X", "Delete"));
        hints.appendChild(hint("options", "Y", "Shift"));
        var cur1 = hint("lb", "L1", "Move cursor");
        var rb = h("b", null, "R1");
        rb.setAttribute("data-btn", "rb");
        cur1.insertBefore(rb, cur1.lastChild);
        hints.appendChild(cur1);
        hints.appendChild(hint(null, "L3+R3", "Clear"));
        hints.appendChild(hint("back", "B", "Cancel"));
        hints.appendChild(hint("start", "Start", "Done"));
        bCancel = h("div", "osk-btn", "Cancel");
        bDone = h("div", "osk-btn done", "Done");
        strip.appendChild(hints);
        strip.appendChild(bCancel);
        strip.appendChild(bDone);
        panel.appendChild(head);
        panel.appendChild(gridEl);
        panel.appendChild(strip);
        root.appendChild(panel);
        doc.body.appendChild(root);
    }

    function labelOf(k) {
        if (k.ch !== undefined) {
            var s = k.ch;
            return (shift && layout !== "sym" && s.toUpperCase().length === 1) ? s.toUpperCase() : s;
        }
        if (k.id === "mode") return layout === "sym" ? "ABC" : "@#:";
        return k.label;
    }

    function buildRows() {
        var out = LAYOUTS[layout].map(function (r) { return r.map(function (ch) { return { ch: ch }; }); });
        out.push([{ id: "shift", label: "\u2191", w: 1.5, fn: 1 }, { id: "mode", w: 1.5, fn: 1 },
                  { id: "accent", label: "\u00e0", w: 1.3, fn: 1 }, { id: "space", label: "space", w: 6, fn: 1 },
                  { id: "enter", label: "\u21b5", w: 1.5, fn: 1 }, { id: "bksp", label: "\u232b", w: 1.5, fn: 1 }]);
        out.push([{ id: "cancel", el: bCancel }, { id: "done", el: bDone }]);
        return out;
    }

    function build() {
        rows = buildRows();
        els = [];
        gridEl.replaceChildren();
        rows.forEach(function (row, ri) {
            var line = ri < rows.length - 1 ? h("div", "osk-row") : null, rowEls = [];
            row.forEach(function (k, ci) {
                var el = k.el;
                if (!el) {
                    el = h("div", "osk-key" + (k.fn ? " fn" : ""));
                    if (k.w) el.style.flex = k.w + " 1 0";
                    line.appendChild(el);
                }
                el.onmouseenter = function (e) { if (e.isTrusted && (sel.r !== ri || sel.c !== ci)) { sel = { r: ri, c: ci }; paint(); } };
                el.onclick = function () { sel = { r: ri, c: ci }; activate(k); };
                rowEls.push(el);
            });
            if (line) gridEl.appendChild(line);
            els.push(rowEls);
        });
        if (sel.r >= rows.length) sel.r = rows.length - 1;
        if (sel.c >= rows[sel.r].length) sel.c = rows[sel.r].length - 1;
        paint();
    }

    function paint() {
        rows.forEach(function (row, ri) {
            row.forEach(function (k, ci) {
                var el = els[ri][ci];
                var base = k.el ? "osk-btn" + (k.id === "done" ? " done" : "") : "osk-key" + (k.fn ? " fn" : "");
                if (!k.el) {
                    el.textContent = labelOf(k);
                    if ((k.id === "shift" && shift) || (k.id === "accent" && layout === "acc") || (k.id === "mode" && layout === "sym")) base += " on";
                }
                el.className = base + (ri === sel.r && ci === sel.c ? " active" : "");
            });
        });
        renderText();
    }

    function renderText() {
        fieldEl.replaceChildren(doc.createTextNode(text.slice(0, caret)));
        var c = h("span", "osk-caret");
        fieldEl.appendChild(c);
        fieldEl.appendChild(doc.createTextNode(text.slice(caret)));
        try { c.scrollIntoView({ inline: "nearest", block: "nearest" }); } catch (e) { /* old engines */ }
    }

    function changed() {
        renderText();
        if (cur && cur.onChange) { try { cur.onChange(text); } catch (e) { /* the page's problem */ } }
    }
    function insert(s) { text = text.slice(0, caret) + s + text.slice(caret); caret += s.length; changed(); }
    function backspace() { if (caret > 0) { text = text.slice(0, caret - 1) + text.slice(caret); caret--; changed(); } }

    function finish(ok) {
        if (!cur) return;
        var done = cur;
        cur = null;
        root.hidden = true;
        doc.documentElement.classList.remove("osk-open");
        done.resolve({ text: ok ? text : "", ok: ok });
    }

    function activate(k) {
        if (k.ch !== undefined) { insert(labelOf(k)); return; }
        switch (k.id) {
            case "shift": shift = !shift; build(); break;
            case "mode": layout = layout === "sym" ? "abc" : "sym"; build(); break;
            case "accent": layout = layout === "acc" ? "abc" : "acc"; build(); break;
            case "space": insert(" "); break;
            case "enter": case "done": finish(true); break;
            case "bksp": backspace(); break;
            case "cancel": finish(false); break;
        }
    }

    function center(el) { var r = el.getBoundingClientRect(); return r.left + r.width / 2; }
    function move(dr, dc) {
        if (dc) { var n = rows[sel.r].length; sel.c = (sel.c + dc + n) % n; }
        if (dr) {
            var x = center(els[sel.r][sel.c]), nr = (sel.r + dr + rows.length) % rows.length, best = 0, bd = 1e9;
            els[nr].forEach(function (el, i) { var d = Math.abs(center(el) - x); if (d < bd) { bd = d; best = i; } });
            sel = { r: nr, c: best };
        }
        paint();
    }

    // registered at load: runs before every other window key listener of the page
    global.addEventListener("keydown", function (e) {
        if (!cur) return;
        e.stopImmediatePropagation();
        var k = e.key;
        if (k === "ArrowUp") move(-1, 0);
        else if (k === "ArrowDown") move(1, 0);
        else if (k === "ArrowLeft") move(0, -1);
        else if (k === "ArrowRight") move(0, 1);
        else if (k === "Enter") { if (e.isTrusted) finish(true); else activate(rows[sel.r][sel.c]); }   // keyboard Enter = done
        else if (k === "Escape") finish(false);
        else if (k === "Backspace") backspace();
        else if (k === "F13") { caret = Math.max(0, caret - 1); renderText(); }
        else if (k === "F14") { caret = Math.min(text.length, caret + 1); renderText(); }
        else if (k === "F15") finish(true);
        else if (k === "F16") { text = ""; caret = 0; changed(); }
        else if (k === "PageDown") insert(" ");
        else if ((k === "t" || k === "T") && !e.isTrusted) { shift = !shift; build(); }
        else if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) insert(k);
        else return;
        e.preventDefault();
    }, true);
    global.addEventListener("keyup", function (e) { if (cur) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);

    AuraFlix.osk = {
        isOpen: function () { return !!cur; },
        padKey: function (action) { return cur ? (PAD_KEYS[action] || null) : null; },
        open: function (opts) {
            opts = opts || {};
            ensure();
            if (cur) finish(false);                       // a second request replaces the first
            return new Promise(function (resolve) {
                cur = { resolve: resolve, onChange: opts.onChange || null };
                layout = "abc";
                shift = false;
                text = String(opts.text || "");
                caret = text.length;
                sel = { r: 1, c: 0 };
                titleEl.textContent = String(opts.title || "");
                build();
                root.hidden = false;
                doc.documentElement.classList.add("osk-open");
                if (doc.activeElement && doc.activeElement.blur && doc.activeElement !== doc.body) doc.activeElement.blur();
            });
        },
        close: function () { finish(false); },
        state: function () { return cur ? { text: text, caret: caret, layout: layout, shift: shift, sel: sel } : null; }
    };
})(window);
