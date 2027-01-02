// Gridbook's canvas, selection and formula controls, adapted for a BI report.
// The source matrix stays intact. Only manual changes go into the report.
(() => {
    "use strict";
    const root = document.getElementById("bi-sheet");
    if (!root) return;

    const $ = id => root.querySelector("#sheet-" + id);
    const canvas = $("grid"), ctx = canvas.getContext("2d"), scroll = $("scroll");
    const editor = $("editor"), bar = $("formula"), name = $("name");
    const tools = root.querySelectorAll("[data-style]");
    const { HyperFormula } = window;
    const ROWS = 10001, COLS = window.BIFormulaEngine.maxColumns, MAX_CELLS = 100000;
    const HEADER = 26, GUTTER = 48;
    let zoom = 1, rowHeight = 26, baseWidths;
    const numbers = {
        number: new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        currency: new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }),
        percent: new Intl.NumberFormat("en-IN", { style: "percent", minimumFractionDigits: 2 }),
    };
    const letters = i => (i >= 26 ? letters(Math.floor(i / 26) - 1) : "") + String.fromCharCode(65 + i % 26);
    const columns = Array.from({ length: COLS }, (_, index) => letters(index));
    const columnIndex = new Map(columns.map((label, index) => [label, index]));
    const address = (row, col) => columns[col] + (row + 1);
    let sheets = [], active = 0, sheetId = 0, defaults = {};
    const position = (row, col) => ({ sheet: sheetId, row, col });
    let origin = position(0, 0);
    let source = [], changes = { cells: {}, styles: {} }, engine, editable = false, notify;
    let anchor = origin, cursor = origin, edit, drag, preview;
    let undo = [], redo = [], frame, widths, offsets, copied;
    const status = text => { $("status").textContent = text; };

    const tabs = [...root.querySelectorAll('.sheet-ribbon [role="tab"]')];
    const selectedTab = () => tabs.find(tab => tab.getAttribute("aria-selected") === "true");
    function showTab(target, expanded = true) {
        for (const tab of tabs) {
            const chosen = tab === target;
            tab.tabIndex = chosen ? 0 : -1;
            tab.setAttribute("aria-selected", String(chosen));
            const panel = document.getElementById(tab.getAttribute("aria-controls"));
            panel.hidden = !chosen || !expanded;
        }
        const label = expanded ? "Collapse ribbon" : "Expand ribbon";
        $("fold").title = label + " (Ctrl+F1)";
        $("fold").setAttribute("aria-label", label);
        $("fold").setAttribute("aria-expanded", String(expanded));
    }
    for (const tab of tabs) {
        tab.onclick = () => showTab(tab);
        tab.onkeydown = event => {
            const visible = tabs.filter(node => !node.hidden);
            const i = visible.indexOf(tab), n = visible.length;
            const index = {ArrowLeft:(i+n-1)%n, ArrowRight:(i+1)%n, Home:0, End:n-1}[event.key];
            if (index == null) return;
            event.preventDefault();
            showTab(visible[index]);
            visible[index].focus();
        };
    }
    $("fold").onclick = () => showTab(selectedTab(), $("fold").getAttribute("aria-expanded") === "false");
    root.addEventListener("keydown", event => {
        if (event.ctrlKey && event.key === "F1" && !root.querySelector("dialog[open]")) {
            event.preventDefault();
            $("fold").click();
        }
    });

    function parse(text) {
        const parts = /^([A-Z]{1,3})([1-9]\d{0,4})$/.exec(text);
        if (!parts || Number(parts[2]) > ROWS) return null;
        const col = columnIndex.get(parts[1]);
        return col == null ? null : position(Number(parts[2]) - 1, col);
    }

    function range(a = anchor, b = cursor) {
        return {
            top: Math.min(a.row, b.row), bottom: Math.max(a.row, b.row),
            left: Math.min(a.col, b.col), right: Math.max(a.col, b.col),
        };
    }

    function rangeName(area = range()) {
        const from = address(area.top, area.left), to = address(area.bottom, area.right);
        return from === to ? from : from + ":" + to;
    }

    function checkShape(rows, cols) {
        if (rows > ROWS || cols > COLS || (rows - 1) * cols > MAX_CELLS) {
            throw new RangeError("Use up to 10,000 data rows, 1,000 columns and 100,000 data cells. Select fewer columns or reduce the batch size.");
        }
    }

    function extent(state, rows = 1, cols = 1) {
        for (const entries of [state.cells || {}, state.styles || {}]) {
            for (const key of Object.keys(entries)) {
                const cell = parse(key);
                if (!cell) throw new RangeError("Invalid cell address.");
                rows = Math.max(rows, cell.row + 1);
                cols = Math.max(cols, cell.col + 1);
            }
        }
        return { rows, cols };
    }

    function validate(matrix, state) {
        const { rows, cols } = extent(state, matrix.length, matrix[0]?.length || 0);
        checkShape(rows, cols);
        if (new Blob([JSON.stringify(state)]).size > 4 * 1024 ** 2) {
            throw new RangeError("Workbook edits exceed 4 MB. Reduce the number of changes.");
        }
    }

    // HyperFormula normally infers types for strings. Query text must remain
    // text even when it resembles a formula, date, boolean or account number.
    function literal(value) {
        return typeof value === "string" && value !== "" ? "'" + value : value ?? null;
    }

    let input;

    function contents({ name, matrix, state }, editInput) {
        const data = matrix.map(row => row.map(literal));
        for (const [key, value] of Object.entries(state.cells)) {
            const { row, col } = parse(key);
            while (data.length <= row) data.push([]);
            data[row][col] = editInput(value, name + "!" + key);
        }
        return data;
    }

    function build(tabs, labels = window.BIParameters?.labels()) {
        const editInput = window.BIFormulaEngine.editInput(labels);
        const data = Object.fromEntries(tabs.map(tab => [tab.name, contents(tab, editInput)]));
        const next = window.BIFormulaEngine(data);
        input = editInput;
        return next;
    }

    function raw({ row, col }) {
        return changes.cells[address(row, col)] ?? source[row]?.[col] ?? "";
    }

    function styleAt({ row, col }) {
        const key = address(row, col), style = changes.styles[key];
        return defaults[key] && !style?.plain ? { ...defaults[key], ...style } : style || {};
    }

    function isHeader(row, value, style) {
        return row === 0 && !style.plain && value != null && value !== "";
    }

    function values(index = active) {
        if (!engine || !sheets[index]) return [];
        return trimValues(engine.getSheetValues(sheets[index].id));
    }

    function cellOrigin(index, key, trace = false) {
        const tab = sheets[index], cell = { ...parse(key), sheet: tab.id };
        const edited = Object.hasOwn(tab.state.cells, key);
        const formula = engine.doesCellHaveFormula(cell) || engine.isCellPartOfArray(cell)
            || (edited && window.BIFormulaEngine.isParameterFormula(tab.state.cells[key]));
        const info = { edited, formula, references: [] };
        if (!trace || !formula) return info;
        info.expression = tab.state.cells[key] ?? "Array formula result";
        // Use the engine's parsed references, including quoted names and
        // absolute ranges. Numeric sheet names can reorder engine IDs.
        for (const precedent of engine.getCellPrecedents(cell)) {
            const { start = precedent, end = precedent } = precedent;
            const sheet = sheets.findIndex(tab => tab.id === start.sheet);
            if (sheet < 0 || !columns[start.col] || start.row >= ROWS) continue;
            const area = range(start, { row: Math.min(end.row, ROWS - 1), col: Math.min(end.col, COLS - 1) });
            info.references.push({ sheet, address: rangeName(area) });
        }
        return info;
    }

    function trimValues(rows, height = 0, width = 0) {
        // References to remote empty cells can increase the engine's dimensions.
        // Keep spill results and internal gaps, trim only the empty outer edges.
        rows.forEach((row, r) => {
            row.forEach((value, c) => {
                if (value == null || value === "") return;
                if (typeof value === "object") row[c] = value.value;
                width = Math.max(width, c + 1);
                height = Math.max(height, r + 1);
            });
        });
        checkShape(height, width);
        return Array.from({ length: height }, (_, r) => {
            const row = rows[r] || [];
            while (row.length < width) row.push(null);
            return row.slice(0, width);
        });
    }

    function spillEnd(cell, rows) {
        // FILTER and UNIQUE reserve room for all input rows. Only null is
        // unused space here, since an array can return empty strings too.
        const { end } = engine.arrayMapping.getArrayByCorner(cell).getRange();
        let { row, col } = cell;
        for (let r = cell.row; r <= end.row; r++) {
            for (let c = cell.col; c <= end.col; c++) {
                if (rows[r]?.[c] == null) continue;
                row = r;
                col = Math.max(col, c);
            }
        }
        return { row, col };
    }

    function exportData(index = active) {
        const { id, name, state } = sheets[index];
        const rows = engine.getSheetValues(id), formulas = {}, spills = {};
        let height = 1, width = 1;
        // Only edits can introduce formulas. Ask the live engine so quoted
        // text, imported values and spill results stay literal.
        for (const key of Object.keys(state.cells)) {
            const cell = { ...parse(key), sheet: id };
            if (!engine.doesCellHaveFormula(cell)) continue;
            const formula = engine.getCellFormula(cell);
            // A parse error can also appear in cells referencing the bad formula.
            const error = rows[cell.row]?.[cell.col]?.type === "ERROR";
            if (!formula?.startsWith("=") || (error && !engine.validateFormula(formula))) {
                throw new Error("Check the formula in " + name + "!" + key + " or choose Excel · Values only.");
            }
            formulas[key] = formula;
            let end = cell;
            if (engine.isCellPartOfArray(cell)) {
                end = spillEnd(cell, rows);
                spills[key] = key + ":" + address(end.row, end.col);
            }
            height = Math.max(height, end.row + 1);
            width = Math.max(width, end.col + 1);
        }
        return { values: trimValues(rows, height, width), formulas, spills };
    }

    function load(matrix, state, canEdit, onChange) {
        loadBook([{ name: "Sheet1", matrix, state }], 0, canEdit, onChange);
    }

    // One engine keeps references between tabs live. Retain each tab's own
    // input, selection, scroll position and history when switching views.
    function loadBook(tabs, index, canEdit, onChange) {
        const prepared = tabs.map(({ name, matrix, state, defaults = {} }) => {
            const saved = structuredClone({ cells: state?.cells || {}, styles: state?.styles || {} });
            validate(matrix, saved);
            return { name, matrix, state: saved, defaults };
        });
        const labels = window.BIParameters?.labels() || {};
        const next = build(prepared, labels);
        $("parameter-group").hidden = !canEdit || !Object.keys(labels).length;
        $("parameter").replaceChildren(new Option("Insert parameter", ""),
            ...Object.entries(labels).map(([key, text]) => new Option(
                (window.BIParameters.displayName?.(key) || ":"+key) + "  ·  " + text, key)));
        // Numeric names can change property enumeration order.
        for (const tab of prepared) tab.id = next.getSheetId(tab.name);
        engine?.destroy();
        engine = next;
        sheets = prepared;
        editable = Boolean(canEdit);
        notify = onChange;
        bar.readOnly = !editable;
        bar.placeholder = editable ? "Enter a value or formula, such as =SUM(B2:B10)" : "Read only";
        $("tab-data").hidden = !editable || !window.BIBooks;
        if (selectedTab().hidden) showTab($("tab-home"));
        root.querySelectorAll("#sheet-home-panel :is(button, select, input), [data-summary]").forEach(control => {
            control.disabled = !editable && control !== $("copy");
        });
        activate(index, true);
    }

    function activate(index, initial = false) {
        if (!sheets[index]) return false;
        if (!initial) {
            if (!finish()) return false;
            sheets[active].view = { undo, redo, anchor, cursor, left: scroll.scrollLeft, top: scroll.scrollTop };
        }
        active = index;
        const tab = sheets[index], view = tab.view;
        sheetId = tab.id;
        source = tab.matrix;
        changes = tab.state;
        defaults = tab.defaults;
        undo = view?.undo || [];
        redo = view?.redo || [];
        origin = position(0, 0);
        anchor = view?.anchor || origin;
        cursor = view?.cursor || origin;
        edit = drag = preview = copied = null;
        $("cancel").disabled = $("accept").disabled = true;
        editor.hidden = true;
        // Size the grid for the viewport, never allocate a 10,001-row bitmap.
        const hasTables = Object.keys(defaults).length > 0;
        const used = engine.getSheetDimensions(sheetId).width;
        baseWidths = columns.map((_, col) => {
            let longest = 0;
            for (let row = 0; col < used && row < Math.min(50, source.length); row++) {
                // Use the displayed result rather than the length of a formula.
                const value = engine.getCellValue(position(row, col));
                longest = Math.max(longest, String(value?.value ?? value ?? "").length);
            }
            return Math.max(hasTables ? 88 : 124, Math.min(280, longest * 8 + 20));
        });
        sizeGrid();
        scroll.scrollTop = view?.top || 0;
        scroll.scrollLeft = view?.left || 0;
        update();
        resize();
        return true;
    }

    function sizeGrid() {
        rowHeight = Math.round(26 * zoom);
        widths = baseWidths.map(w => Math.round(w * zoom));
        offsets = [GUTTER];
        for (const width of widths) offsets.push(offsets.at(-1) + width);
        $("space").style.width = offsets[COLS] + "px";
        $("space").style.height = HEADER + ROWS * rowHeight + "px";
        $("editor").style.fontSize = 11 * zoom + "pt";
    }
    function setZoom(percent, event) {
        if (!engine) return;
        const slider = $("zoom");
        slider.value = percent;
        // The grid has fixed row/column headers and independently rounded
        // column widths. Anchor to a fraction of a cell, not the canvas size.
        const rect = canvas.getBoundingClientRect();
        const x = event ? Math.max(GUTTER, event.clientX - rect.left) : GUTTER;
        const y = event ? Math.max(0, event.clientY - rect.top - HEADER) : 0;
        const row = (scroll.scrollTop + y) / rowHeight;
        const left = scroll.scrollLeft + x;
        const col = Math.min(COLS - 1, offsets.findLastIndex(offset => offset <= left));
        const fraction = (left - offsets[col]) / widths[col];
        zoom = slider.valueAsNumber / 100;
        $("scale").value = slider.value + "%";
        $("out").disabled = slider.value === slider.min;
        $("in").disabled = slider.value === slider.max;
        sizeGrid();
        scroll.scrollTop = row * rowHeight - y;
        scroll.scrollLeft = offsets[col] + fraction * widths[col] - x;
        if (edit === editor) placeEditor();
        schedule();
    }
    BIReportZoom.listen(scroll, (direction, event) =>
        setZoom(direction ? $("zoom").valueAsNumber + direction * 10 : 100, event));
    $("zoom").oninput = () => setZoom($("zoom").value);
    $("in").onclick = () => setZoom($("zoom").valueAsNumber + 10);
    $("out").onclick = () => setZoom($("zoom").valueAsNumber - 10);
    $("reset-zoom").onclick = () => setZoom(100);
    $("lines").onchange = $("show-formulas").onchange = schedule;
    $("first").onclick = () => select(origin);
    $("last").onclick = () => select(used());

    const state = (index = active) => structuredClone(sheets[index]?.state || changes);

    // Use the parser to rewrite actual references without replacing matching
    // text in strings, escaped sheet names or SQL values.
    function renamedStates(index, title) {
        const tab = sheets[index], result = sheets.map((_, i) => state(i));
        const formulas = [];
        for (const [i, { cells }] of result.entries()) {
            for (const [key, value] of Object.entries(cells)) {
                if (typeof value !== "string" || !value.startsWith("=") || !value.includes("!")) continue;
                const cell = { ...parse(key), sheet: sheets[i].id };
                formulas.push({ cells, key, cell, before: engine.getCellFormula(cell) });
            }
        }
        engine.renameSheet(tab.id, title);
        try {
            for (const { cells, key, cell, before } of formulas) {
                const after = engine.getCellFormula(cell);
                if (after && after !== before) cells[key] = after;
            }
        } finally {
            engine.renameSheet(tab.id, tab.name);
        }
        return result;
    }

    // A paste, fill, clear or format operation is one undoable change.
    function apply(action, backward = false) {
        const { kind, items } = action, entries = changes[kind];
        let partial = false;
        function write(reverse) {
            for (const item of items) {
                const value = reverse ? item.before : item.after;
                if (value === undefined) delete entries[item.key];
                else entries[item.key] = value;
            }
        }
        write(backward);
        try {
            validate(source, changes);
            if (kind === "cells") {
                if (items.length > 500) {
                    const next = build(sheets);
                    engine.destroy();
                    engine = next;
                } else {
                    partial = true;
                    engine.batch(() => {
                        for (const { key } of items) {
                            const cell = parse(key);
                            const value = input(entries[key], sheets[active].name + "!" + key);
                            engine.setCellContents(cell, key in entries ? value : literal(source[cell.row]?.[cell.col]));
                        }
                    });
                }
                copied = null;
            }
        } catch (error) {
            write(!backward);
            // A failed batch can already have applied some of its edits.
            if (partial) {
                engine.destroy();
                engine = build(sheets);
            }
            status(error.message);
            return false;
        }
        return true;
    }

    function change(kind, area, transform) {
        if (!editable) return false;
        const items = [];
        try {
            checkShape(area.bottom + 1, area.right + 1);
            for (let row = area.top; row <= area.bottom; row++) {
                for (let col = area.left; col <= area.right; col++) {
                    const key = address(row, col), before = changes[kind][key];
                    let after = transform(row, col, before);
                    if (kind === "cells") {
                        if (typeof after === "string" && after.length > 32767 && [...after].length > 32767) {
                            throw new RangeError("Use up to 32,767 characters in each cell.");
                        }
                        if (String(after) === String(source[row]?.[col] ?? "")) after = undefined;
                    }
                    if (after !== before) items.push({ key, before, after });
                }
            }
        } catch (error) {
            status(error.message);
            return false;
        }
        if (!items.length) return true;
        const action = { kind, items };
        if (!apply(action)) return false;
        undo.push(action);
        let size = 0;
        for (let i = undo.length - 1; i >= 0; i--) {
            size += undo[i].items.length;
            if (undo.length - i > 60 || size > 150000) {
                undo.splice(0, i + 1);
                break;
            }
        }
        redo = [];
        update();
        notify?.();
        return true;
    }

    function history(backward) {
        const from = backward ? undo : redo, to = backward ? redo : undo;
        if (!editable || !from.length || !apply(from.at(-1), backward)) return;
        to.push(from.pop());
        update();
        status(backward ? "Undone" : "Redone");
        notify?.();
    }

    function schedule() {
        if (!frame) frame = requestAnimationFrame(draw);
    }

    function resize() {
        if (!engine || !scroll.clientWidth || !scroll.clientHeight) return;
        const ratio = window.devicePixelRatio || 1;
        canvas.width = Math.ceil(scroll.clientWidth * ratio);
        canvas.height = Math.ceil(scroll.clientHeight * ratio);
        canvas.style.width = scroll.clientWidth + "px";
        canvas.style.height = scroll.clientHeight + "px";
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        schedule();
    }

    function contrastingText(fill, fallback) {
        if (!/^#[0-9a-f]{6}$/i.test(fill)) return fallback;
        const [r, g, b] = fill.slice(1).match(/../g).map(pair => parseInt(pair, 16));
        return .299 * r + .587 * g + .114 * b > 145 ? "#18232f" : "#fff";
    }

    function draw() {
        frame = null;
        if (!engine || !scroll.clientWidth) return;
        const w = scroll.clientWidth, h = scroll.clientHeight;
        const css = getComputedStyle(root);
        const color = key => css.getPropertyValue("--" + key).trim();
        const bg = color("surface"), head = color("surface-soft"), line = color("line");
        const ink = color("ink"), muted = color("muted"), accent = color("bi-accent") || color("blue");
        const focus = accent, tint = color("bi-tint") || color("workspace-tint");
        const showFormulas = $("show-formulas").checked, gridlines = $("lines").checked;
        const left = scroll.scrollLeft, top = scroll.scrollTop;
        const firstRow = Math.floor(top / rowHeight);
        const lastRow = Math.min(ROWS - 1, Math.floor((top + h - HEADER) / rowHeight));
        const firstCol = widths.findIndex((_, col) => offsets[col + 1] > left + GUTTER);
        const area = range(), highlight = preview || area;
        const x = c => Math.round(offsets[c] - left);
        const y = r => Math.round(HEADER + r * rowHeight - top);
        function fill(color, x, y, width, height) {
            ctx.fillStyle = color;
            ctx.fillRect(x, y, width, height);
        }

        fill(bg, 0, 0, w, h);
        ctx.textBaseline = "middle";
        for (let row = firstRow; row <= lastRow; row++) {
            for (let col = firstCol; col < COLS && x(col) < w; col++) {
                const cell = position(row, col), style = styleAt(cell);
                const value = showFormulas && window.BIFormulaEngine.isParameterFormula(raw(cell)) ? raw(cell) :
                    showFormulas && engine.doesCellHaveFormula(cell) ? engine.getCellFormula(cell) : engine.getCellValue(cell);
                const header = isHeader(row, value, style);
                const width = widths[col], px = x(col), py = y(row);
                if (style.fill || header) fill(style.fill || tint, px, py, width, rowHeight);
                if ((row !== anchor.row || col !== anchor.col) && row >= highlight.top && row <= highlight.bottom && col >= highlight.left && col <= highlight.right) {
                    ctx.globalAlpha = .11;
                    fill(accent, px, py, width, rowHeight);
                    ctx.globalAlpha = 1;
                }
                if (gridlines) {
                    fill(line, px + width - 1, py, 1, rowHeight);
                    fill(line, px, py + rowHeight - 1, width, 1);
                }
                if (value == null || value === "") continue;
                const numeric = typeof value === "number", error = typeof value === "object";
                const format = Object.hasOwn(numbers, style.format) ? numbers[style.format] : null;
                const text = numeric && format ? format.format(value) : String(error ? value.value : value);
                const align = style.align || (numeric ? "right" : "left");
                const bold = style.bold ?? header;
                const font = style.font || "Segoe UI", size = (style.size || 11) * zoom;
                ctx.save();
                ctx.beginPath();
                ctx.rect(px + 6, py, width - 12, rowHeight - 1);
                ctx.clip();
                ctx.font = (style.italic ? "italic " : "") + (bold ? "600 " : "") + size + 'pt "' + font + '", sans-serif';
                ctx.fillStyle = style.color || contrastingText(style.fill, error ? "#d14343" : ink);
                ctx.textAlign = align;
                const textX = px + (align === "right" ? width - 8 : align === "center" ? width / 2 : 8);
                ctx.fillText(text, textX, py + rowHeight / 2);
                if (style.underline) {
                    const length = ctx.measureText(text).width;
                    const start = textX - length * (align === "right" ? 1 : align === "center" ? .5 : 0);
                    ctx.fillRect(start, py + rowHeight - 6, length, 1);
                }
                ctx.restore();
            }
        }
        function outline(rect, color) {
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.strokeRect(x(rect.left) + 1, y(rect.top) + 1,
                x(rect.right + 1) - x(rect.left) - 2, (rect.bottom - rect.top + 1) * rowHeight - 2);
        }
        outline(area, accent);
        if (preview) outline(preview, focus);

        // Repaint the frozen headings last, covering partially visible cells.
        fill(head, 0, 0, w, HEADER);
        fill(head, 0, 0, GUTTER, h);
        ctx.font = '600 11px "Segoe UI", sans-serif';
        ctx.textAlign = "center";
        for (let col = firstCol; col < COLS && x(col) < w; col++) {
            const active = col >= highlight.left && col <= highlight.right;
            if (active) fill(tint, x(col), 0, widths[col], HEADER);
            fill(line, x(col + 1) - 1, 0, 1, HEADER);
            ctx.fillStyle = active ? focus : muted;
            ctx.fillText(columns[col], x(col) + widths[col] / 2, HEADER / 2);
        }
        for (let row = firstRow; row <= lastRow; row++) {
            const active = row >= highlight.top && row <= highlight.bottom;
            if (active) fill(tint, 0, y(row), GUTTER, rowHeight);
            fill(line, 0, y(row + 1) - 1, GUTTER, 1);
            ctx.fillStyle = active ? focus : muted;
            ctx.fillText(row + 1, GUTTER / 2, y(row) + rowHeight / 2);
        }
        fill(head, 0, 0, GUTTER, HEADER);
        fill(line, GUTTER - 1, 0, 1, h);
        fill(line, 0, HEADER - 1, w, 1);
        fill(accent, Math.max(x(highlight.left), GUTTER), HEADER - 2,
            Math.max(0, x(highlight.right + 1) - Math.max(x(highlight.left), GUTTER)), 2);
        fill(accent, GUTTER - 2, Math.max(y(highlight.top), HEADER), 2,
            Math.max(0, y(highlight.bottom + 1) - Math.max(y(highlight.top), HEADER)));
    }

    function update() {
        const area = range(), cellStyle = styleAt(anchor);
        name.value = rangeName(area);
        if (!edit) bar.value = raw(anchor);
        const value = engine.getCellValue(anchor);
        const size = (area.bottom - area.top + 1) * (area.right - area.left + 1);
        let summary = size > 1 ? size.toLocaleString() + " cells selected" : "";
        if (size > 1 && size <= 5000) {
            let sum = 0, count = 0;
            for (let r = area.top; r <= area.bottom; r++) {
                for (let c = area.left; c <= area.right; c++) {
                    const number = engine.getCellValue(position(r, c));
                    if (typeof number === "number") {
                        sum += number;
                        count++;
                    }
                }
            }
            if (count) summary += "   ·   Sum " + sum.toLocaleString() + "   ·   Average " + (sum / count).toLocaleString();
        }
        $("summary").textContent = summary || (value?.message || "");
        status(editable ? "Ready" : "Read only");
        root.dispatchEvent(new CustomEvent("bi-sheet-selection", { detail: { index: active, area } }));
        $("undo").disabled = !editable || !undo.length;
        $("redo").disabled = !editable || !redo.length;
        for (const control of tools) {
            const key = control.dataset.style;
            const current = cellStyle[key];
            if (control.tagName === "BUTTON") {
                const pressed = key === "align" ? current === control.value :
                    current ?? (key === "bold" && isHeader(anchor.row, value, cellStyle));
                control.setAttribute("aria-pressed", Boolean(pressed));
            } else if (control.type === "color") {
                control.value = current || (key === "fill" ? "#fff3c4" : "#1c4d33");
                control.parentElement.style.setProperty("--swatch", control.value);
            } else {
                control.value = current || (key === "size" ? 11 : "");
            }
        }
        schedule();
    }

    function reveal({ row, col }) {
        const x = offsets[col], y = HEADER + row * rowHeight;
        if (x < scroll.scrollLeft + GUTTER) scroll.scrollLeft = x - GUTTER;
        else if (x + widths[col] > scroll.scrollLeft + scroll.clientWidth) {
            scroll.scrollLeft = Math.min(x - GUTTER, x + widths[col] - scroll.clientWidth);
        }
        if (y < scroll.scrollTop + HEADER) scroll.scrollTop = y - HEADER;
        else if (y + rowHeight > scroll.scrollTop + scroll.clientHeight) {
            scroll.scrollTop = y + rowHeight - scroll.clientHeight;
        }
    }

    function select(start, end = start, show = true) {
        anchor = start;
        cursor = end;
        if (show) reveal(end);
        update();
    }

    function used() {
        const { width, height } = engine.getSheetDimensions(sheetId);
        return position(Math.max(0, height - 1), Math.max(0, width - 1));
    }

    function move(row, col, extend = false) {
        const next = position(Math.min(ROWS - 1, Math.max(row, 0)), Math.min(COLS - 1, Math.max(col, 0)));
        select(extend ? anchor : next, next);
    }

    name.addEventListener("focus", () => name.select());
    name.addEventListener("keydown", event => {
        if (event.key === "Escape") scroll.focus();
        if (event.key !== "Enter") return;
        event.preventDefault();
        const cells = name.value.toUpperCase().trim().split(":").map(parse);
        if (cells.length > 2 || cells.includes(null)) {
            status("Enter an address between A1 and " + address(ROWS - 1, COLS - 1) + ".");
            name.select();
            return;
        }
        select(...cells);
        scroll.focus({ preventScroll: true });
    });
    name.addEventListener("blur", () => { name.value = rangeName(); });

    function placeEditor() {
        Object.assign(editor.style, {
            left: offsets[anchor.col] + "px", top: HEADER + anchor.row * rowHeight + "px",
            width: widths[anchor.col] + "px", height: rowHeight + "px",
        });
    }

    function begin(seed = null) {
        if (!editable || !engine) return;
        select(anchor);
        edit = editor;
        $("cancel").disabled = $("accept").disabled = false;
        editor.value = bar.value = seed ?? raw(anchor);
        placeEditor();
        editor.hidden = false;
        editor.focus({ preventScroll: true });
        if (seed == null) editor.select();
        else editor.setSelectionRange(editor.value.length, editor.value.length);
        status("Editing");
    }

    function finish(commit = true) {
        if (!edit) return true;
        const value = edit.value;
        edit = preview = drag = null;
        $("cancel").disabled = $("accept").disabled = true;
        editor.hidden = true;
        update();
        if (commit && value !== String(raw(anchor)).replace(/\r\n?/g, "\n")) {
            return change("cells", range(anchor, anchor), () => value);
        }
        return true;
    }

    bar.addEventListener("focus", () => {
        if (!editable) return;
        edit = bar;
        $("cancel").disabled = $("accept").disabled = false;
        editor.hidden = true;
        status("Editing");
    });

    $("parameter").onchange = () => {
        const key = $("parameter").value;
        $("parameter").value = "";
        if (!key || !editable || !finish()) return;
        const current = raw(anchor);
        // Offer the edit for review, particularly when a cell already contains data.
        bar.focus();
        bar.value = typeof current === "string" && current && !/^[=']/.test(current)
            ? current + (/\s$/.test(current) ? "" : " ") + ":" + key : '=REPORTPARAM("' + key + '")';
        bar.setSelectionRange(bar.value.length, bar.value.length);
        status("Press Enter to insert the parameter or Esc to cancel.");
    };

    for (const id of ["accept", "cancel"]) {
        // Keep focus in the editor until the user explicitly accepts or cancels.
        $(id).onpointerdown = event => event.preventDefault();
        $(id).onclick = () => {
            finish(id === "accept");
            scroll.focus({ preventScroll:true });
        };
    }
    for (const control of [bar, editor]) {
        control.addEventListener("input", () => {
            if (control === editor) bar.value = editor.value;
            preview = null;
            schedule();
        });
        control.addEventListener("blur", event => {
            if (event.relatedTarget !== bar && event.relatedTarget !== editor && edit === control) finish();
        });
        control.addEventListener("keydown", event => {
            if (event.isComposing || !["Enter", "Tab", "Escape"].includes(event.key)) return;
            if (control === bar && event.key === "Tab") return;
            event.preventDefault();
            const accepted = finish(event.key !== "Escape");
            scroll.focus({ preventScroll: true });
            if (!accepted) return;
            const step = event.shiftKey ? -1 : 1;
            if (event.key === "Tab") move(anchor.row, anchor.col + step);
            else if (event.key === "Enter" && control === editor) move(anchor.row + step, anchor.col);
        });
    }

    function cellAt(event) {
        const rect = canvas.getBoundingClientRect();
        const x = event.clientX - rect.left, y = event.clientY - rect.top;
        const row = Math.min(ROWS - 1, Math.floor((scroll.scrollTop + Math.max(0, y - HEADER)) / rowHeight));
        const column = widths.findIndex((_, col) => offsets[col + 1] > scroll.scrollLeft + Math.max(GUTTER, x));
        return { cell: position(row, column < 0 ? COLS - 1 : column), rowHeader: x < GUTTER, colHeader: y < HEADER };
    }

    function point(cell) {
        if (drag.formula) {
            preview = range(drag.start, cell);
            const text = rangeName(preview);
            edit.value = bar.value = drag.before + text + drag.after;
            const end = drag.before.length + text.length;
            edit.setSelectionRange(end, end);
            schedule();
        } else if (drag.colHeader) {
            select(anchor, position(used().row, cell.col), false);
        } else if (drag.rowHeader) {
            select(anchor, position(cell.row, used().col), false);
        } else {
            select(anchor, cell, false);
        }
    }

    canvas.addEventListener("pointerdown", event => {
        if (!engine || event.button !== 0) return;
        event.preventDefault();
        const { cell, rowHeader, colHeader } = cellAt(event);
        if (edit?.value.startsWith("=") && /[=,(+\-*/^&<>:]\s*$/.test(edit.value.slice(0, edit.selectionStart))) {
            drag = { formula: true, start: cell, before: edit.value.slice(0, edit.selectionStart), after: edit.value.slice(edit.selectionEnd) };
        } else {
            if (!finish()) return;
            scroll.focus({ preventScroll: true });
            if (rowHeader && colHeader) {
                select(origin, used(), false);
                return;
            }
            drag = { rowHeader, colHeader };
            if (!event.shiftKey) anchor = position(colHeader ? 0 : cell.row, rowHeader ? 0 : cell.col);
        }
        canvas.setPointerCapture(event.pointerId);
        point(cell);
    });
    canvas.addEventListener("pointermove", event => {
        if (!drag) return;
        const { cell } = cellAt(event);
        point(cell);
        reveal(cell);
    });
    canvas.addEventListener("lostpointercapture", () => { drag = null; });
    canvas.addEventListener("dblclick", event => {
        const { rowHeader, colHeader } = cellAt(event);
        if (!edit && !rowHeader && !colHeader) begin();
    });

    function applyStyle(key, value) {
        let cleared = false;
        const success = change("styles", range(), (row, col, before) => {
            if (key === "clear") {
                // Deleting an override alone would restore generated table and
                // first-row formatting on redraw, refresh or Excel download.
                if (before?.plain && Object.keys(before).length === 1) return before;
                const generated = defaults[address(row, col)] || row === 0 &&
                    (before || isHeader(row, engine.getCellValue(position(row, col)), {}));
                if (generated || before) cleared = true;
                return generated ? { plain: true } : undefined;
            }
            const style = { ...before, [key]: value };
            const defaultBold = !style.plain && (row === 0 || defaults[address(row, col)]?.bold);
            if (value === "" || value === false && (key !== "bold" || !defaultBold)) delete style[key];
            return Object.keys(style).length ? style : undefined;
        });
        if (success && key === "clear") {
            status(cleared ? "Formatting cleared · " + rangeName() : "No formatting to clear");
        }
        scroll.focus({ preventScroll: true });
    }

    function fillData(start, end, target) {
        const rows = engine.getFillRangeData({start, end}, target, true);
        // HyperFormula sees resolved parameter text. Preserve the editable
        // template while letting the engine translate native cell references.
        const cells = sheets.find(tab => tab.id === start.sheet).state.cells;
        for (let r = 0; r < rows.length; r++) {
            const row = start.row + (r % (end.row - start.row + 1));
            for (let c = 0; c < rows[r].length; c++) {
                const template = cells[address(row, start.col + c)];
                if (typeof template === "string" &&
                    (!template.startsWith("=") || window.BIFormulaEngine.isParameterFormula(template))) {
                    rows[r][c] = template;
                }
            }
        }
        return rows;
    }

    function fillDown() {
        const area = range();
        if (area.top === area.bottom) {
            status("Select the source row and the cells to fill below it.");
            return;
        }
        if (area.bottom * (area.right + 1) > MAX_CELLS) {
            status("Select up to 100,000 data cells.");
            return;
        }
        const start = position(area.top, area.left), end = position(area.top, area.right);
        const target = { start: position(area.top + 1, area.left), end: position(area.bottom, area.right) };
        const data = fillData(start, end, target);
        change("cells", { ...area, top: area.top + 1 }, (row, col) => {
            const value = data[row - area.top - 1][col - area.left];
            return value ?? "";
        });
    }

    function sum(fn = "SUM") {
        const { top, bottom, left, right } = range();
        if (top !== bottom || left !== right) {
            const row = bottom + 1;
            if (row >= ROWS || Array.from({ length: right - left + 1 }, (_, i) => raw(position(row, left + i))).some(v => v !== "")) {
                status("Leave a blank row beneath the selection for totals.");
                return;
            }
            const success = change("cells", { top: row, bottom: row, left, right }, (_, c) =>
                "=" + fn + "(" + address(top, c) + ":" + address(bottom, c) + ")");
            if (success) select(position(row, left), position(row, right));
        } else if (top > 0 && raw(anchor) === "") {
            let first = top - 1;
            while (first > 0 && typeof engine.getCellValue(position(first - 1, left)) === "number") first--;
            change("cells", range(), () => "=" + fn + "(" + address(first, left) + ":" + address(top - 1, left) + ")");
        } else {
            status("Select a range or a blank cell below the column to total.");
        }
    }

    for (const control of tools) {
        const key = control.dataset.style;
        if (control.tagName === "BUTTON") {
            control.addEventListener("click", () => {
                const pressed = control.getAttribute("aria-pressed") === "true";
                applyStyle(key, key === "align" ? (pressed ? "" : control.value) : !pressed);
            });
        } else {
            control.addEventListener("change", () => applyStyle(key, key === "size" ? Number(control.value) : control.value));
        }
    }

    for (const button of root.querySelectorAll("[data-summary]")) {
        button.onclick = () => {
            sum(button.dataset.summary);
            scroll.focus({ preventScroll:true });
        };
    }
    for (const [id, action] of Object.entries({
        undo: () => history(true), redo: () => history(false), sum,
        clear: () => applyStyle("clear"), fill: fillDown,
    })) {
        $(id).addEventListener("click", () => {
            action();
            scroll.focus({ preventScroll: true });
        });
    }

    scroll.addEventListener("keydown", event => {
        if (!engine || edit || event.isComposing || event.target !== scroll) return;
        const { key, shiftKey } = event;
        const ctrl = event.ctrlKey || event.metaKey;
        const { row, col } = cursor;
        if (ctrl && key.length === 1) {
            const style = { b: "bold", i: "italic", u: "underline" }[key.toLowerCase()];
            if (key.toLowerCase() === "a") select(origin, used(), false);
            else if (!editable) return;
            else if (style) root.querySelector('[data-style="' + style + '"]').click();
            else if (key.toLowerCase() === "z") history(!shiftKey);
            else if (key.toLowerCase() === "y") history(false);
            else if (key.toLowerCase() === "d") fillDown();
            else return;
        } else if (key === "ArrowLeft") move(row, ctrl ? 0 : col - 1, shiftKey);
        else if (key === "ArrowRight") move(row, ctrl ? used().col : col + 1, shiftKey);
        else if (key === "ArrowUp") move(ctrl ? 0 : row - 1, col, shiftKey);
        else if (key === "ArrowDown") move(ctrl ? used().row : row + 1, col, shiftKey);
        else if (key === "Home") move(ctrl ? 0 : row, 0, shiftKey);
        else if (key === "End") move(ctrl ? used().row : row, used().col, shiftKey);
        else if (key === "PageUp" || key === "PageDown") {
            move(row + (key === "PageUp" ? -1 : 1) * Math.floor((scroll.clientHeight - HEADER) / rowHeight), col, shiftKey);
        } else if (key === "Tab" && shiftKey && col === 0) return;
        else if (key === "Tab") move(row, col + (shiftKey ? -1 : 1));
        else if (key === "Escape") select(anchor);
        else if (key === "Enter" || key === "F2") begin();
        else if (key === "Delete" || key === "Backspace") change("cells", range(), () => "");
        else if (key.length === 1 && !event.altKey) begin(key);
        else return;
        event.preventDefault();
    });

    // Preserve tabs, quotes and multiline cells in spreadsheet clipboard text.
    function clipboardText() {
        const { top, bottom, left, right } = range(), rows = [];
        if ((bottom - top + 1) * (right - left + 1) > MAX_CELLS + COLS) {
            status("Copy up to 100,000 data cells at a time.");
            return null;
        }
        for (let row = top; row <= bottom; row++) {
            const fields = [];
            for (let col = left; col <= right; col++) {
                const key = address(row, col);
                let text = String(raw(position(row, col)));
                if (!(key in changes.cells) && /^[=+\-@']/.test(text) && typeof source[row]?.[col] === "string") {
                    text = "'" + text;
                }
                fields.push(/[\t\r\n"]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text);
            }
            rows.push(fields.join("\t"));
        }
        const text = rows.join("\n");
        copied = { text, start: position(top, left), end: position(bottom, right) };
        return text;
    }

    function parseTable(text) {
        const rows = [[]];
        let quoted = false, field = "";
        text = text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if (quoted && char === '"' && text[i + 1] === '"') {
                field += '"';
                i++;
            } else if (char === '"' && (quoted || !field)) {
                quoted = !quoted;
            } else if (!quoted && (char === "\t" || char === "\n")) {
                rows.at(-1).push(field);
                field = "";
                if (char === "\n") rows.push([]);
            } else field += char;
        }
        rows.at(-1).push(field);
        return rows;
    }

    function paste(text) {
        if (!editable || !text) return;
        if (text.length > 4 * 1024 ** 2) {
            status("Paste up to 4 MB at a time.");
            return;
        }
        const { top, left } = range();
        let rows;
        if (copied?.text === text || copied?.text === text.replace(/\r\n/g, "\n")) {
            // Local copies use the engine's relative/absolute reference rules
            // and preserve the original cell types, including query text.
            const { start, end } = copied;
            const target = {
                start: position(top, left),
                end: position(top + end.row - start.row, left + end.col - start.col),
            };
            if (target.end.row >= ROWS || target.end.col >= COLS) {
                status("Paste within the workbook boundaries.");
                return;
            }
            rows = fillData(start, end, target);
        } else {
            rows = parseTable(text);
        }
        const bottom = top + rows.length - 1;
        const right = left + rows.reduce((max, row) => Math.max(max, row.length), 0) - 1;
        if (change("cells", { top, bottom, left, right }, (r, c) => rows[r - top][c - left] ?? "")) {
            select(position(top, left), position(bottom, right), false);
            status("Pasted");
        }
    }

    scroll.addEventListener("copy", event => {
        if (edit || !engine) return;
        event.preventDefault();
        const text = clipboardText();
        if (text === null) return;
        event.clipboardData.setData("text/plain", text);
        status("Copied");
    });
    scroll.addEventListener("paste", event => {
        if (edit || !engine) return;
        event.preventDefault();
        paste(event.clipboardData.getData("text/plain"));
    });
    $("copy").addEventListener("click", async () => {
        scroll.focus({ preventScroll: true });
        const text = clipboardText();
        if (text === null) return;
        try {
            await navigator.clipboard.writeText(text);
            status("Copied");
        } catch {
            status("Use Ctrl+C to copy the selection.");
        }
    });
    $("paste").addEventListener("click", async () => {
        scroll.focus({ preventScroll: true });
        const current = engine, index = active;
        try {
            const text = await navigator.clipboard.readText();
            if (current === engine && index === active) paste(text);
        } catch {
            status("Use Ctrl+V to paste into the selection.");
        }
    });

    // Use the calculation engine's own catalog. Internal operators are not formulas.
    const help = {
        VLOOKUP:["value, table, column, [approximate]","Search the first column of a table and return a value from the same row. Use FALSE for an exact match.","=VLOOKUP(A2,Detail!A2:D100,3,FALSE)"],
        XLOOKUP:["value, lookup_range, result_range, [if_missing]","Find a matching record and return a value from another column.","=XLOOKUP(A2,B2:B20,C2:C20)"],
        HLOOKUP:["value, table, row, [approximate]","Find a value across the first row of a table.","=HLOOKUP(B1,A1:D5,2,FALSE)"],
        TRIM:["text","Remove leading and trailing spaces and keep one space between words.","=TRIM(A2)"],
        CLEAN:["text","Remove non-printing characters from text.","=CLEAN(A2)"],
        TEXTJOIN:["delimiter, ignore_empty, text1, …","Join values with a separator.",'=TEXTJOIN(", ",TRUE,A2:A6)'],
        CONCAT:["text1, …","Combine text and values from multiple cells.","=CONCAT(A2:C2)"],
        SUM:["number1, …","Add numbers from cells or ranges.","=SUM(B2:B20)"],
        SUMIF:["range, criterion, [sum_range]","Add numbers for matching records.",'=SUMIF(A2:A20,"East",B2:B20)'],
        SUMIFS:["sum_range, range1, criterion1, …","Add numbers that satisfy all conditions.",'=SUMIFS(C2:C20,A2:A20,"East",B2:B20,">0")'],
        AVERAGE:["number1, …","Return the arithmetic mean of numeric values.","=AVERAGE(B2:B20)"],
        AVERAGEIFS:["average_range, range1, criterion1, …","Average numbers that satisfy all conditions.",'=AVERAGEIFS(C2:C20,B2:B20,">0")'],
        COUNTIF:["range, criterion","Count records matching one condition.",'=COUNTIF(A2:A20,"Approved")'],
        COUNTIFS:["range1, criterion1, …","Count records matching all conditions.",'=COUNTIFS(A2:A20,"Approved",B2:B20,">0")'],
        IF:["test, if_true, if_false","Return a different result for each outcome of a test.",'=IF(B2>0,"Credit","Debit")'],
        IFERROR:["value, fallback","Show an alternative if a formula fails.","=IFERROR(B2/C2,0)"],
        INDEX:["range, row, [column]","Read a cell by its position in a range.","=INDEX(B2:D9,3,2)"],
        MATCH:["value, range, [match_type]","Return the position of a value. Use 0 for an exact match.","=MATCH(A2,B2:B20,0)"],
        FILTER:["range, condition1, …","Return only rows or columns that meet the conditions.","=FILTER(A2:C20,C2:C20>0)"],
        UNIQUE:["range","Return distinct rows from a range.","=UNIQUE(A2:B20)"],
        SORT:["range, [index], [order]","Sort a range by a selected column.","=SORT(A2:C20,2,1)"],
        ROUND:["number, digits","Round a number to the chosen precision.","=ROUND(B2,2)"],
        DATE:["year, month, day","Create a date from year, month and day.","=DATE(2026,12,21)"],
        TODAY:["","Return the current date.","=TODAY()"],
        LEFT:["text, [length]","Extract characters from the beginning of a string.","=LEFT(A2,3)"],
        RIGHT:["text, [length]","Extract characters from the end of a string.","=RIGHT(A2,3)"],
        MID:["text, start, length","Extract a substring from a position.","=MID(A2,2,3)"],
        TEXT:["value, format","Display a number or date in a chosen format.",'=TEXT(A2,"dd-mm-yyyy")']
    };
    const categories = [
        ["Lookup & arrays",/^(ADDRESS|ARRAY|CHOOSE|COLUMN|FILTER|FORMULATEXT|HLOOKUP|HSTACK|HYPERLINK|INDEX|MATCH|OFFSET|ROW|SEQUENCE|SHEET|SORT|TRANSPOSE|UNIQUE|VLOOKUP|VSTACK|XLOOKUP)/],
        ["Text",/^(CHAR|CLEAN|CODE|CONCAT|EXACT|FIND|LEFT|LEN|LOWER|MID|PROPER|REPLACE|REPT|RIGHT|SEARCH|SPLIT|SUBSTITUTE|T$|TEXT|TRIM|UNIC|UPPER|VALUE)/],
        ["Date & time",/^(DATE|DAY|EDATE|EOMONTH|HOUR|ISOWEEK|MINUTE|MONTH|NETWORKDAYS|NOW|SECOND|TIME|TODAY|WEEK|WORKDAY|YEAR)/],
        ["Logical & information",/^(AND|FALSE|IF|IS|NA$|NOT|OR$|SWITCH|TRUE|XOR|VERSION)/],
        ["Statistics",/^(AVE|BETA|BINOM|CHI|CONFIDENCE|CORREL|COUNT|COVAR|DEVSQ|EXPON|F\.|FISHER|GAMMA|GEOMEAN|LARGE|LOGNORM|MAX|MEDIAN|MIN|NORM|PEARSON|PERCENTILE|POISSON|QUARTILE|SKEW|SLOPE|SMALL|STDEV|T\.|VAR|Z\.)/],
        ["Financial",/^(CUM|DB$|DDB|DOLLAR|EFFECT|FV|IPMT|IRR|ISPMT|MIRR|NOMINAL|NPER|NPV|PMT|PPMT|PV|RATE|SLN|SYD|TBILL|XIRR|XNPV)/],
        ["Math & other",/.*/]
    ];
    const category = fn=>categories.find(([,pattern])=>pattern.test(fn))[0];
    const catalog = () => [...new Set([...engine.getRegisteredFunctionNames(), "OFFSET"])]
        .filter(fn=>!fn.startsWith("HF.")).sort();
    $("category").replaceChildren(new Option("All categories",""),...categories.map(([title])=>new Option(title,title)));
    let picked, matches=[], hintIndex=0;
    const hints=$("suggestions");
    function describe(fn) {
        const box=$("description");
        box.replaceChildren();
        picked=fn;
        $("insert").disabled=!fn;
        if(!fn) {box.textContent="Try a function name or a different category.";return;}
        function line(tag,text) {
            const node=document.createElement(tag);
            node.textContent=text;
            box.append(node);
        }
        line("h3",fn);
        line("p",category(fn));
        const [args,explanation,example]=help[fn]||[];
        let params=args;
        if(params===undefined){
            const meta=HyperFormula.getFunctionPlugin(fn)?.implementedFunctions?.[fn];
            params=meta?.parameters?.map((p,i)=>{
                const title=(p.argumentType||"value").toLowerCase()+" "+(i+1);
                return p.optionalArg || "defaultValue" in p ? "["+title+"]" : title;
            }).join(", ") ?? "…";
            if(meta?.repeatLastArgs) params+=", …";
        }
        line("code","="+fn+"("+params+")");
        if(explanation) line("p",explanation);
        if(example) {line("strong","Example");line("samp",example);}
        for(const b of $("results").children) b.setAttribute("aria-pressed",String(b.textContent===fn));
    }
    function insert(fn) {
        if(!editable || !fn) return;
        $("picker").close();
        const selected=range();
        const multiple=selected.top!==selected.bottom || selected.left!==selected.right;
        let arg="";
        if(multiple && selected.bottom+1<ROWS && raw(position(selected.bottom+1,selected.left))===""){
            arg=rangeName(selected);
            select(position(selected.bottom+1,selected.left));
        }
        bar.focus();
        bar.value="="+fn+"("+arg+")";
        bar.setSelectionRange(bar.value.length-1,bar.value.length-1);
        status(help[fn] ? fn+"("+help[fn][0]+")" : "Enter arguments, then press Enter.");
    }
    function search(){
        const term=$("search").value.toUpperCase().trim(), filter=$("category").value;
        const names=catalog().filter(fn=>(!filter||category(fn)===filter) &&
            (fn.includes(term)||help[fn]?.[1].toUpperCase().includes(term)))
            .sort((a,b)=>Number(b===term)-Number(a===term)||Number(b.startsWith(term))-Number(a.startsWith(term)));
        $("count").textContent=names.length+" functions available";
        $("results").replaceChildren(...names.map(fn=>{
            const button=document.createElement("button");
            button.type="button";
            button.textContent=fn;
            button.onclick=()=>describe(fn);
            button.ondblclick=()=>insert(fn);
            return button;
        }));
        $("results").scrollTop=0;
        describe(names[0]);
    }
    function showFunctions(filter = "") {
        $("picker-title").textContent=editable ? "Insert function" : "Available functions";
        $("insert").hidden=!editable;
        $("search").value="";
        $("category").value=filter;
        search();
        $("picker").showModal();
    }
    $("functions").onclick=()=>showFunctions();
    for (const button of root.querySelectorAll("[data-functions]")) {
        button.onclick=()=>showFunctions(button.dataset.functions);
    }
    $("insert").onclick=()=>insert(picked);
    $("search").oninput=$("category").onchange=search;
    $("search").onkeydown=e=>{if(e.key==="Enter") {e.preventDefault();insert(picked);}};
    $("dismiss").onclick=()=>$("picker").close();
    root.addEventListener("keydown",event=>{
        if(event.shiftKey && event.key==="F3" && !$("picker").open) {
            event.preventDefault();
            $("functions").click();
        }
    });
    function suggest(control) {
        const before=control.value.slice(0,control.selectionStart);
        const token=before.startsWith("=") && before.match(/(?:^|[=,(+\-*/^&<>])\s*([A-Z][A-Z0-9.]*)$/i);
        matches=token ? catalog().filter(fn=>fn.startsWith(token[1].toUpperCase())).slice(0,6) : [];
        hints.hidden=!matches.length;
        hintIndex=0;
        hints.replaceChildren(...matches.map((fn,i)=>{
            const button=document.createElement("button");
            button.setAttribute("aria-selected",String(i===0));
            button.setAttribute("role","option");
            const title=document.createElement("strong"), description=document.createElement("span");
            title.textContent=fn;
            description.textContent=help[fn]?.[1]||category(fn);
            button.append(title,description);
            button.onmousedown=e=>e.preventDefault();
            button.onclick=()=>{
                if(document.activeElement!==control) return;
                const at=control.selectionStart;
                const hasArguments=control.value[at]==="(";
                control.setRangeText(fn+(hasArguments?"":"()"),at-token[1].length,at,"end");
                const caret=control.selectionStart+(hasArguments?1:-1);
                control.setSelectionRange(caret,caret);
                control.dispatchEvent(new Event("input"));
                if(help[fn]) status(fn+"("+help[fn][0]+")");
            };
            return button;
        }));
    }
    for(const control of [bar,editor]){
        control.addEventListener("input",()=>suggest(control));
        control.addEventListener("blur",()=>{hints.hidden=true;});
        control.addEventListener("keydown",e=>{
            if(hints.hidden) return;
            if(!["ArrowDown","ArrowUp","Tab","Escape"].includes(e.key)) return;
            e.preventDefault();e.stopImmediatePropagation();
            if(e.key==="Escape") {hints.hidden=true;return;}
            if(e.key==="Tab") return hints.children[hintIndex].click();
            hintIndex=(hintIndex+(e.key==="ArrowUp"?-1:1)+matches.length)%matches.length;
            [...hints.children].forEach((b,i)=>b.setAttribute("aria-selected",String(hintIndex===i)));
        },true);
    }

    scroll.addEventListener("scroll", schedule);
    new ResizeObserver(resize).observe(scroll);
    new MutationObserver(schedule).observe(document.documentElement, {
        attributes: true, attributeFilter: ["data-theme"],
    });
    window.BISheet = {
        load, state, values, exportData, resize, finish, loadBook, activate, renamedStates, cellOrigin,
        parse, address, letters, maxColumns: COLS, checkShape, extent, selection: () => rangeName().split(":")[0],
        selectionRange: () => rangeName(),
        goTo(key) {
            const cells = key.split(":").map(parse);
            if (cells.length > 2 || cells.includes(null) || !finish()) return false;
            select(cells[0], cells[1], false);
            reveal(cells[0]);
            return true;
        },
    };
})();
