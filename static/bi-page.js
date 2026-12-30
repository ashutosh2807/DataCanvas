(() => {
    "use strict";

    const root = document.getElementById("bi-page");
    if (!root) return;
    const $ = (selector) => root.querySelector(selector);
    const grid = $(".bp-grid");
    const panel = $(".bp-panel");
    const fields = $(".bp-fields");
    const filterSelect = $(".bp-filter select");
    const tooltip = $(".bp-tooltip");
    const rowHeight = 48, gap = 14;
    root.style.setProperty("--bp-row", rowHeight + "px");
    root.style.setProperty("--bp-gap", gap + "px");
    // Older pages store vertical columns as "bar". Keep those drawings unchanged.
    const charts = { bar: "Column chart", horizontal: "Bar chart", line: "Line chart", area: "Area chart", pie: "Pie chart", donut: "Donut chart" };
    const circular = type => type === "pie" || type === "donut";
    const typeNames = { kpi: "KPI", ...charts, table: "Table", text: "Text" };
    const aggregates = { sum: "Sum", average: "Average", count: "Count", min: "Minimum", max: "Maximum" };
    const formats = { number: "Number", compact: "Compact", percent: "Percent", USD: "USD", EUR: "EUR", GBP: "GBP", INR: "INR" };
    const palette = ["#22826b", "#4775c5", "#9471c7", "#db9034", "#d4695b", "#4299b3"];
    const seriesColors = item => [item.color, ...palette.filter(c => c !== item.color.toLowerCase()), "#b45385", "#728d3d", "#987456"];
    const multi = type => Object.hasOwn(charts, type) && !circular(type);
    const seriesColumns = item => [item.value, ...(item.extraValues || [])];
    const maxSeries = 8;
    const tracks = new WeakMap();
    const paths = {
        kpi: "M3 5h18v14H3z M8 10v4 M15 9l-4 6 M12 9h.01 M15 15h.01",
        bar: "M4 20V9h3v11z M11 20V4h3v16z M18 20v-7h3v7z",
        horizontal: "M4 4h13v3H4z M4 11h16v3H4z M4 18h9v3H4z",
        line: "M3 4v16h18 M6 15l5-6 4 3 6-7",
        area: "M3 4v16h18 M6 17v-3l5-6 4 3 6-7v13z",
        pie: "M10 3a9 9 0 1 0 11 11H10z M14 3v7h7a9 9 0 0 0-7-7z",
        donut: "M10 3a9 9 0 1 0 11 11h-5a4 4 0 1 1-6-6z M14 3v7h7a9 9 0 0 0-7-7z",
        table: "M3 4h18v16H3z M3 9h18 M3 14h18 M10 9v11",
        text: "M4 8V5h16v3 M12 5v14 M9 19h6",
        undo: "M4 11h11a5 5 0 0 1 0 10h-5 M9 6l-5 5 5 5",
        redo: "M20 11H9a5 5 0 0 0 0 10h5 M15 6l5 5-5 5",
        settings: "M3 7h3m5 0h10M3 17h10m5 0h3 M6 7a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0 M13 17a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0",
        close: "M5 5l14 14 M5 19L19 5",
        resize: "M8 20L20 8m-5 12 5-5",
        edit: "M15 5l4 4m-16 12 5-1L21 7l-4-4L4 16z",
        view: "M2 12q10-16 20 0-10 16-20 0z M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
    };
    function icon(name) {
        return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
    }
    for (const button of root.querySelectorAll("button")) {
        const { mode, add, action } = button.dataset;
        button.insertAdjacentHTML("afterbegin", icon(mode || add || action));
    }

    let matrix = [], headers = [], metrics = [], dimension = 0, tables = [];
    let page, canEdit, editing, selected = -1, filter = "", onChange, projection;
    const published = item => projection?.[page.widgets.indexOf(item)];
    let undo = [], redo = [], drag = null, theme, noticeTimer;
    const viewSorts = new Map();
    const clone = (value) => JSON.parse(JSON.stringify(value));
    const state = () => clone(page);
    const clamp = (n, low, high) => Math.max(low, Math.min(n, high));
    const integer = (value, fallback, low, high) => Number.isInteger(value) ? clamp(value, low, high) : fallback;
    const str = (s, len = 128) => String(s ?? "").slice(0, len).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
    const escape = (s) => String(s ?? "").replace(/[<>&"']/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" })[c]);
    const columnName = (i) => (i > 25 ? columnName(Math.floor(i / 26) - 1) : "") + String.fromCharCode(65 + i % 26);
    const columnIndex = (s) => [...s.toUpperCase()].reduce((i, c) => i * 26 + c.charCodeAt(0) - 64, 0) - 1;
    const header = (col, row = 0) => str(matrix[row]?.[col]).trim() || `Column ${columnName(col)}`;
    const numeric = (s) => {
        if (s == null || typeof s === "boolean" || !String(s).trim()) return null;
        const n = Number(s);
        return Number.isFinite(n) ? n : null;
    };
    const numberFormats = Object.fromEntries(Object.keys(formats).map(k => {
        const opts = k === "compact" ? { notation: "compact" } : k === "percent" ? { style: "percent" } :
            k === "number" ? {} : { style: "currency", currency: k };
        return [k, new Intl.NumberFormat("en-US", { ...opts, minimumFractionDigits: 0, maximumFractionDigits: k === "compact" ? 1 : 2 })];
    }));
    const format = (value, style = "number") => Number.isFinite(value) ? numberFormats[style].format(value) : "—";

    // All bindings use absolute column indexes. The first row of a range contains its headers.
    function parseRange(value) {
        if (!value) return { left: 0, right: Math.max(0, headers.length - 1), top: 0, end: matrix.length };
        const m = /^([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(value);
        if (!m) return null;
        const left = columnIndex(m[1]), right = columnIndex(m[3]), top = +m[2] - 1, end = +m[4];
        if (left > right || right > 16383 || top >= end - 1 || end > 1048576) return null;
        return { left, right, top, end };
    }

    function tableRanges() {
        const sheet = Number($(".bp-source")?.value || 0);
        const choices = (window.BIBooks?.bindings() || []).filter(spec =>
            spec.sheet === sheet && spec.kind === "table" && !spec.error && spec.range && parseRange(spec.range));
        if (choices.length) return choices;
        // Static sheets may start below a title or spacer. Offer the detected
        // heading row as a range, and always leave the range editable.
        const top = matrix.findIndex(row => row?.filter(v => String(v ?? "").trim()).length > 1);
        if (top <= 0 || top >= matrix.length - 1) return [];
        const cols = headers.flatMap((_, i) => String(matrix[top][i] ?? "").trim() ? [columnName(i)] : []);
        return [{ title: "Detected headings", range: `${cols[0]}${top+1}:${cols.at(-1)}${matrix.length}` }];
    }

    function chartColumns(range) {
        const columns = headers.flatMap((_, i) => i >= range.left && i <= range.right ? [i] : []);
        const sample = matrix.slice(range.top + 1, range.end);
        const numbers = columns.filter(i => sample.some(row => numeric(row?.[i]) !== null));
        const group = columns.find(i => !numbers.includes(i) && String(matrix[range.top]?.[i] ?? "").trim()) ?? columns[0] ?? 0;
        const value = numbers.find(i => i !== group) ?? numbers[0] ?? group;
        return { numbers, group, value };
    }

    function chartDefaults(range = tables[0]?.range || "") {
        const { group, value, numbers } = chartColumns(parseRange(range));
        return { range, group, value, aggregate: numbers.length ? "sum" : "count" };
    }

    function widget(source) {
        const type = Object.hasOwn(typeNames, source.type) ? String(source.type) : "table";
        const chart = Object.hasOwn(charts, type);
        const w = integer(source.w, type === "kpi" ? 4 : 6, 3, 12);
        const h = integer(source.h, chart || type === "table" ? 6 : 3, chart || type === "table" ? 4 : 3, 20);
        const result = {
            type, w, h, x: integer(source.x, 0, 0, 12 - w), y: integer(source.y, 0, 0, 1200),
            title: str(source.title), color: /^#[a-f0-9]{6}$/i.test(source.color) ? String(source.color) : palette[0],
        };
        if (type === "text") {
            result.text = str(source.text ?? "Write a note about the data.", 3000);
            result.size = integer(source.size, 15, 10, 48);
            return result;
        }
        result.range = str(source.range, 20);
        if (type === "table") return result;
        const range = parseRange(result.range);
        result.value = integer(source.value, metrics[0] ?? 0, 0, 16383);
        result.group = integer(source.group, dimension, 0, 16383);
        if (range && result.range) {
            result.value = clamp(result.value, range.left, range.right);
            result.group = clamp(result.group, range.left, range.right);
        }
        if (multi(type) && Array.isArray(source.extraValues)) {
            const extras = source.extraValues.filter(i => Number.isInteger(i) && i !== result.group &&
                i !== result.value && i >= (range?.left ?? 0) && i <= (range?.right ?? 16383));
            if (extras.length) result.extraValues = [...new Set(extras)].slice(0, maxSeries - 1);
        }
        result.aggregate = Object.hasOwn(aggregates, source.aggregate) ? String(source.aggregate) : metrics.length ? "sum" : "count";
        result.format = Object.hasOwn(formats, source.format) ? String(source.format) : "number";
        return result;
    }

    function defaultPage() {
        const selectedMetrics = metrics.length ? metrics.slice(0, 3) : [0];
        const widgets = selectedMetrics.map((value, i) =>
            widget({ type: "kpi", value, x: 12 * i / selectedMetrics.length, w: 12 / selectedMetrics.length, color: palette[i] }));
        const defaults = chartDefaults();
        widgets.push(widget({ type: "bar", y: 3, w: 7, ...defaults }));
        widgets.push(widget({ type: "donut", y: 3, x: 7, w: 5, color: palette[1], ...defaults,
            value: chartColumns(parseRange(defaults.range)).numbers.at(-1) ?? defaults.value }));
        widgets.push(widget({ type: "table", y: 9, w: 12 }));
        return { title: "Performance overview", subtitle: "", filter: dimension, widgets };
    }

    // Pin the widget being moved, then push only overlapping widgets down.
    function arrange(widgets, pinned) {
        const placed = pinned ? [pinned] : [];
        for (const item of widgets.filter(w => w !== pinned).sort((a, b) => a.y - b.y || a.x - b.x)) {
            let hit;
            while ((hit = placed.find(other => item.x < other.x + other.w && item.x + item.w > other.x &&
                item.y < other.y + other.h && item.y + item.h > other.y))) {
                item.y = hit.y + hit.h;
            }
            placed.push(item);
        }
    }

    function load(data, saved, editable, notify, reset = false, presentation = null) {
        projection = presentation;
        matrix = Array.isArray(data) ? data : [];
        const columns = matrix.reduce((n, row) => Math.max(n, row?.length || 0), 0);
        headers = Array.from({ length: columns }, (_, i) => header(i));
        tables = editable ? tableRanges() : [];
        const sample = matrix.slice(1, 101);
        metrics = headers.map((_, i) => i).filter(i => sample.some(r => numeric(r?.[i]) !== null));
        dimension = Math.max(0, headers.findIndex((_, i) => !metrics.includes(i)));
        const next = Array.isArray(saved?.widgets) ? {
            title: str(saved.title), subtitle: str(saved.subtitle, 240), filter: integer(saved.filter, -1, -1, 16383),
            widgets: saved.widgets.slice(0, 60).filter(Boolean).map(widget),
        } : defaultPage();
        arrange(next.widgets);
        const same = !reset && page && JSON.stringify(next) === JSON.stringify(page);
        if (!same || canEdit !== !!editable) {
            undo = [];
            redo = [];
            editing = !!editable;
            filter = "";
            viewSorts.clear();
            $(".bp-scroll").scrollTo(0, 0);
            $(".bp-message").hidden = true;
            page = next;
        }
        canEdit = !!editable;
        onChange = notify;
        drag = null;
        select(-1);
        rebuildFilter();
        render();
    }

    function rowsFor(range) {
        const rows = [];
        for (let i = range.top + 1; i < Math.min(range.end, matrix.length); i++) {
            const row = matrix[i];
            if (!row || (filter && String(row[page.filter] ?? "") !== filter)) continue;
            if (row.some((v, col) => col >= range.left && col <= range.right && v != null && v !== "")) rows.push(row);
        }
        return rows;
    }

    function aggregate(values, method) {
        switch (method) {
            case "count": return values.length;
            case "min": return values.reduce((a, b) => Math.min(a, b), Infinity);
            case "max": return values.reduce((a, b) => Math.max(a, b), -Infinity);
            default: return values.reduce((a, b) => a + b, 0) / (method === "average" ? values.length : 1);
        }
    }

    function seriesFor(rows, item) {
        const groups = new Map(), values = [], cols = seriesColumns(item);
        for (const row of rows) {
            const key = String(row[item.group] ?? "") || "(Blank)";
            for (let i = 0; i < cols.length; i++) {
                const raw = row[cols[i]];
                const value = item.aggregate === "count" && raw != null && raw !== "" ? 1 : numeric(raw);
                if (value == null) continue;
                if (item.type === "kpi") { values.push(value); continue; }
                if (!groups.has(key)) groups.set(key, Array.from(cols, () => []));
                groups.get(key)[i].push(value);
            }
        }
        // Match on the category, never on a compacted row index. A missing
        // measurement leaves a gap instead of moving the next day's value.
        const points = Array.from(groups, ([name, group]) => {
            const series = group.map(col => col.length ? aggregate(col, item.aggregate) : null);
            return { name, value: series[0], series };
        });
        return { values, points };
    }


    const measurer = document.createElement("canvas").getContext("2d");
    function fit(value, width, size, weight) {
        const full = str(value, 2048);
        measurer.font = `${weight} ${size}px "Segoe UI", sans-serif`;
        if (measurer.measureText(full).width <= width) return full;
        let left = 0, right = full.length;
        while (left < right) {
            const mid = Math.ceil((left + right) / 2);
            if (measurer.measureText(full.slice(0, mid) + "…").width <= width) left = mid;
            else right = mid - 1;
        }
        return full.slice(0, left) + "…";
    }
    function text(x, y, value, width, size = 12, color = theme.ink, weight = 400, anchor = "start") {
        const shortened = fit(value, width, size, weight);
        const tip = shortened !== String(value) ? `<title>${escape(str(value, 2048))}</title>` : "";
        return `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" font-weight="${weight}" text-anchor="${anchor}">${tip}${escape(shortened)}</text>`;
    }
    const rect = (x, y, w, h, fill, radius = 0) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" rx="${radius}"/>`;
    const line = (x, y, x2, y2, color = theme.line) => `<path d="M${x} ${y}L${x2} ${y2}" stroke="${color}"/>`;
    const center = (width, height, value) => text(width / 2, height / 2 + 14, value, width - 32, 13, theme.muted, 400, "middle");

    function titleFor(item) {
        if (item.title) return item.title;
        if (item.type === "table") return "Data breakdown";
        if (item.type === "text") return "";
        const top = parseRange(item.range)?.top;
        if (item.extraValues?.length) return `${1 + item.extraValues.length} series by ${header(item.group, top)}`;
        const value = published(item)?.metric || header(item.value, top);
        const label = item.aggregate === "sum" ? value : `${aggregates[item.aggregate]} of ${value}`;
        return item.type === "kpi" ? label : `${label} by ${published(item)?.dimension || header(item.group, top)}`;
    }

    function kpi(item, w, h, values) {
        const amount = format(published(item)?.amount ?? aggregate(values, item.aggregate), item.format);
        const spark = !projection && w > 260 && amount.length <= 12 && values.length > 1;
        const valueWidth = w - 36 - (spark ? w * .33 : 0);
        const size = clamp(valueWidth / Math.max(1, amount.length * .56), 17, Math.min(36, h * .28));
        let out = rect(18, 19, 8, 8, item.color, 3) + text(34, 28, titleFor(item), w - 56, 13, theme.muted, 600);
        out += text(18, h / 2 + size * .48, amount, valueWidth, size, theme.ink, 650);
        out += text(18, h - 16, `${aggregates[item.aggregate]}  ·  ${format(values.length)} ${values.length === 1 ? "value" : "values"}`, valueWidth, 11, theme.muted);
        if (spark) {
            const samples = values.filter((_, i) => i % Math.ceil(values.length / 80) === 0);
            const min = Math.min(...samples), max = Math.max(...samples), start = w * .66, length = w - start - 18;
            const points = samples.map((v, i) => `${start + length * i / (samples.length - 1)},${h * (.74 - (max === min ? .16 : .32 * (v - min) / (max - min)))}`);
            out += `<polygon points="${start},${h * .82} ${points.join(" ")} ${start + length},${h * .82}" fill="${item.color}" opacity=".09"/>`;
            out += `<polyline points="${points.join(" ")}" fill="none" stroke="${item.color}" stroke-width="2.3" stroke-linejoin="round" stroke-linecap="round"/>`;
        }
        return out;
    }

    function mark(item,name,value,percent="") {
        const metric=published(item)?.metric || header(item.value,parseRange(item.range)?.top);
        const info=aggregates[item.aggregate]+" of "+metric+" · "+format(value,item.format)+percent;
        return `<g tabindex="0" role="img" class="bp-point" data-name="${escape(name)}" data-value="${escape(info)}" aria-label="${escape(name+", "+info)}">`;
    }

    // The interactive target covers the entire plot. One moving guide and
    // one SVG path per series keep the DOM independent of the row count.
    function plot(item, w, h, points, tile) {
        const sideways = item.type === "horizontal";
        const bars = sideways || item.type === "bar";
        const columns = published(item) ? [item.value] : seriesColumns(item);
        const names = columns.map(i => published(item)?.metric || header(i, parseRange(item.range)?.top));
        const colors = seriesColors(item);
        const legendCols = Math.max(1, Math.min(names.length, Math.floor((w - 26) / 96)));
        const legendHeight = names.length === 1 ? 0 : Math.ceil(names.length / legendCols) * 18;
        const left = sideways ? Math.min(108, w * .31) : 56;
        const right = w - 15, bottom = h - 30, top = 49 + legendHeight;
        if (bottom - top < 42 || right - left < 48) return center(w, h, "Enlarge this chart");
        let out = "";
        if (legendHeight) {
            const width = (w - 28) / legendCols;
            names.forEach((label, i) => {
                const x = 16 + (i % legendCols) * width, y = 48 + 18 * Math.floor(i / legendCols);
                out += rect(x, y - 8, 9, 9, colors[i], 2) + text(x + 14, y, label, width - 20, 11, theme.ink, 500);
            });
        }

        let scale = 0, min = 0, max = 0;
        for (const point of points) {
            for (const v of point.series || [point.value]) {
                if (v == null) continue;
                if (!Number.isFinite(v)) return center(w, h, "Check the numeric values");
                scale = Math.max(scale, Math.abs(v));
                min = Math.min(min, v);
                max = Math.max(max, v);
            }
        }
        scale ||= 1;
        const low = min / scale, high = max / scale || (min === 0 ? 1 : 0);
        const length = sideways ? bottom - top : right - left;
        const step = length / points.length;
        const category = i => (sideways ? top : left) + (i + .5) * step;
        const axis = v => {
            const ratio = (v / scale - low) / (high - low);
            return sideways ? left + ratio * (right - left) : bottom - ratio * (bottom - top);
        };
        const zero = axis(0);
        const ticks = clamp(Math.floor((sideways ? right - left : bottom - top) / (sideways ? 72 : 32)), 1, 5);
        for (let i = 0; i <= ticks; i++) {
            const v = (low + (high - low) * i / ticks) * scale, pos = axis(v);
            const label = format(v, item.format === "percent" ? "percent" : "compact");
            if (sideways) {
                out += line(pos, top, pos, bottom);
                out += text(pos, h - 10, label, 56, 11, theme.muted, 400, i === ticks ? "end" : "middle");
            } else {
                out += line(left, pos, right, pos);
                out += text(left - 7, pos + 4, label, left - 12, 11, theme.muted, 400, "end");
            }
        }
        const captions = Math.min(points.length, Math.max(1, Math.floor(length / (sideways ? 21 : 84))));
        for (let i = 0; i < captions; i++) {
            const index = Math.round(i * (points.length - 1) / Math.max(1, captions - 1));
            const pos = category(index), name = points[index].name;
            if (sideways) out += text(left - 8, pos + 4, name, left - 14, 11, theme.muted, 400, "end");
            else {
                const room = length / captions;
                const x = clamp(pos, left + room / 2, right - room / 2);
                out += text(x, h - 10, name, room - 4, 11, theme.muted, 400, "middle");
            }
        }

        const f = n => Math.round(n * 1000) / 1000;
        const groupWidth = Math.min(82, step * .82), band = groupWidth / names.length;
        const details = names.length === 1 && step >= (sideways ? 21 : 56);
        for (let s = 0; s < names.length; s++) {
            let d = "", fill = "", start = null, last;
            const close = () => {
                if (start !== null && item.type === "area") fill += "L" + last + " " + f(zero) + "Z";
                if (start !== null && start === last && step <= 8) d += "h.01";
                start = null;
            };
            for (let i = 0; i < points.length; i++) {
                const p = points[i], value = p.series ? p.series[s] : p.value;
                if (value == null) { close(); continue; }
                const a = f(category(i)), v = f(axis(value));
                if (bars) {
                    const edge = f(a - groupWidth / 2 + (s + .05) * band);
                    const extent = f(Math.abs(v - zero)), width = f(band * .9), origin = f(Math.min(v, zero));
                    d += sideways ? "M" + origin + " " + edge + "h" + extent + "v" + width + "h-" + extent + "Z"
                                  : "M" + edge + " " + origin + "h" + width + "v" + extent + "h-" + width + "Z";
                } else {
                    const pair = a + " " + v;
                    d += (start === null ? "M" : "L") + pair;
                    if (item.type === "area") fill += (start === null ? "M" + a + " " + f(zero) : "") + "L" + pair;
                    start ??= a;
                    last = a;
                    if (step > 8) out += '<circle cx="' + a + '" cy="' + v + '" r="3" fill="' + colors[s] + '"/>';
                }
                if (details) {
                    const label = format(value, item.format);
                    if (sideways) {
                        const nearRight = v > right - 62;
                        out += text(v + (nearRight ? -5 : 5), a + 4, label, 58, 11, theme.ink, 600, nearRight ? "end" : "start");
                    } else out += text(a, v + (value < 0 ? 13 : -6), label, step - 4, 11, theme.ink, 600, "middle");
                }
            }
            close();
            if (fill) out += '<path d="' + fill + '" fill="' + colors[s] + '" opacity=".14"/>';
            out += '<path d="' + d + '" ' + (bars ? 'fill="' + colors[s] + '"' :
                'stroke="' + colors[s] + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none"') + '/>';
        }
        if (tile) {
            tracks.set(tile, { item, points, names, sideways, step, index: 0 });
            out += '<g class="bp-point bp-track" tabindex="0" role="slider" aria-label="Compare by ' +
                escape(published(item)?.dimension || header(item.group, parseRange(item.range)?.top)) + '" aria-valuemin="1" aria-valuemax="' +
                points.length + '" aria-valuenow="1" data-count="' + points.length + '">' +
                rect(left, top, right - left, bottom - top, "transparent") +
                '<path d="' + (sideways ? "M" + left + " " + top + "H" + right : "M" + left + " " + top + "V" + bottom) +
                '" stroke="' + theme.ink + '" stroke-dasharray="3 3" pointer-events="none"/></g>';
        }
        return out;
    }

    function donut(item, w, h, points) {
        const total = points.reduce((sum, p) => sum + p.value, 0);
        if (!total || points.some(p => p.value < 0)) return center(w, h, "Requires positive values");
        const colors = [item.color, ...palette.filter(c => c !== item.color)];
        const limit = Math.max(1,Math.min(colors.length, Math.floor((h - 48) / 22)));
        const slices = points.slice(0, limit);
        if (points.length > limit) slices[limit - 1] = { name: "Other", value: points.slice(limit - 1).reduce((s, p) => s + p.value, 0) };
        const cx = w * .255, cy = h / 2 + 14, r = Math.min(w * .17, (h - 62) * .385);
        let portion = 0, out = "";
        slices.forEach(({ name, value }, i) => {
            const frac = value / total;
            out += mark(item,name,value," ("+(frac*100).toFixed(1)+"%)");
            if(frac>0) {
                const path=BICharts.wedgePath([cx,cy,r*1.19,r*1.19,portion*360,frac*360,item.type==="pie"?0:.68]);
                out+=`<path d="${path}" fill="${colors[i]}" stroke="${theme.surface}" stroke-width="1"/>`;
            }
            const y = cy + (i - (slices.length - 1) / 2) * 22;
            out += rect(w * .51, y - 4, 8, 8, colors[i], 3);
            out += text(w * .51 + 14, y + 4, name, w * .49 - 76, 12, theme.muted);
            out += text(w - 16, y + 4, `${(frac * 100).toFixed(1)}%`, 47, 12, theme.ink, 600, "end") + "</g>";
            portion += frac;
        });
        if (r > 38 && item.type==="donut") {
            out += text(cx, cy - 4, "Total", r * 1.5, 11, theme.muted, 400, "middle");
            out += text(cx, cy + 15, format(total, item.format), r * 1.5, 15, theme.ink, 650, "middle");
        }
        return out;
    }

    function table(item, w, h, rows, range) {
        const sort = viewSorts.get(item);
        if (sort) {
            rows.sort((a, b) => {
                const aNum = numeric(a[sort.col]), bNum = numeric(b[sort.col]);
                const diff = aNum !== null && bNum !== null ? aNum - bNum :
                    String(a[sort.col] ?? "").localeCompare(String(b[sort.col] ?? ""), undefined, { numeric: true });
                return sort.dir * diff;
            });
        }
        const count = published(item)?.headings?.length ?? Math.min(headers.length - range.left, range.right - range.left + 1);
        const numCols = Math.min(count, Math.max(1, Math.floor(w / 86)));
        const numRows = Math.min(rows.length, Math.floor((h - 83) / 26));
        const width = (w - 32) / numCols, rowH = Math.min(36, (h - 82) / numRows);
        const total = published(item)?.count ?? rows.length;
        const info = [numRows === total ? `${format(rows.length)} rows` : `First ${numRows} of ${format(total)} rows`];
        if (numCols < count) info.push(`${numCols} of ${count} columns`);
        let out = text(w - 18, 28, info.join(" · "), w * .54, 11, theme.muted, 400, "end");
        out += rect(12, 42, w - 24, 30, theme.soft, 5);
        for (let i = 0; i < numRows - 1; i++) out += line(18, 72 + (i + 1) * rowH, w - 18, 72 + (i + 1) * rowH);
        for (let i = 0; i < numCols; i++) {
            const col = range.left + i, right = rows.slice(0, 10).some(row => numeric(row[col]) !== null);
            const x = 16 + i * width + (right ? width - 6 : 6), anchor = right ? "end" : "start";
            const label = (published(item)?.headings[col] || header(col, range.top)) + (sort?.col === col ? (sort.dir > 0 ? " ↑" : " ↓") : "");
            out += `<g role="button" tabindex="0" data-sort="${col}" aria-label="Sort by ${escape(label)}">`;
            out += rect(16 + width * i, 42, width, 30, "transparent");
            out += text(x, 62, label, width - 12, 12, theme.muted, 600, anchor) + "</g>";
            for (let j = 0; j < numRows; j++) {
                const value = rows[j][col];
                out += text(x, 77 + (j + .5) * rowH, typeof value === "number" ? format(value) : str(value, 2048), width - 12, 12, theme.ink, 400, anchor);
            }
        }
        return out;
    }

    function note(item, w, h) {
        let out = "", y = item.title ? 48 + item.size : 18 + item.size;
        for (const paragraph of item.text.split("\n")) {
            let rest = paragraph;
            do {
                if (y > h - 10) return out;
                const part = fit(rest, w - 36, item.size, 400);
                let cut = part === rest ? rest.length : Math.max(1, part.lastIndexOf(" ") > 0 ? part.lastIndexOf(" ") : part.length - 1);
                if (rest.length > cut && y + item.size * 1.45 > h - 10) cut = rest.length;
                out += text(18, y, rest.slice(0, cut), w - 36, item.size, theme.ink);
                rest = rest.slice(cut).trimStart();
                y += item.size * 1.45;
            } while (rest);
        }
        return out;
    }

    function graphics(item, w, h, tile) {
        const titleWidth = item.type === "table" ? w * .42 : w - 64;
        const title = rect(18, 16, 4, 16, item.color, 2) + text(31, 29, titleFor(item), titleWidth, 15, theme.ink, 650);
        if (item.type === "text") return (item.title ? title : "") + note(item, w, h);
        const range = parseRange(item.range);
        if (!range) return title + center(w, h, "Check the sheet range");
        const display = published(item);
        if (display) {
            if (!display.count) return title + center(w,h,"No matching rows");
            if (item.type === "table") return title + table(item,w,h,display.rows.slice(),{left:0,top:0});
            if (item.type === "kpi") return kpi(item,w,h,{length:display.count});
            return title + (circular(item.type) ? donut(item,w,h,display.points) : plot(item,w,h,display.points,tile));
        }
        const rows = rowsFor(range);
        if (rows.length && item.type === "table") return title + table(item, w, h, rows, range);
        const { points, values } = seriesFor(rows, item);
        if (!values.length && !points.length) return title + center(w, h, rows.length ? "No numeric values" : "No matching rows");
        if (item.type === "kpi") return kpi(item, w, h, values);
        return title + (circular(item.type) ? donut(item, w, h, points) : plot(item, w, h, points, tile));
    }


    function colors() {
        const css = getComputedStyle(root);
        const read = key => css.getPropertyValue("--" + key).trim();
        return { ink: read("ink"), muted: read("muted"), line: read("line"), paper: read("paper"), surface: read("surface"), soft: read("surface-soft") };
    }

    function draw(tile) {
        const item = page.widgets[tile.dataset.index], w = tile.clientWidth, h = tile.clientHeight;
        if (!item || !w || !h) return;
        const label = titleFor(item) || typeNames[item.type];
        tile.setAttribute("aria-label", label);
        tile.querySelector(".bp-configure").setAttribute("aria-label", `Configure ${label}`);
        tile.querySelector("svg").innerHTML = graphics(item, w, h, tile);
    }

    function resize() {
        if (!page || !grid.clientWidth) return;
        BICharts.hide();
        theme = colors();
        for (const tile of grid.children) draw(tile);
    }

    function place(tile, item) {
        tile.style.gridColumn = `${item.x + 1} / span ${item.w}`;
        tile.style.gridRow = `${item.y + 1} / span ${item.h}`;
        tile.style.order = item.y * 12 + item.x;
    }

    function rebuildFilter() {
        $(".bp-filter").hidden = page.filter < 0 || !headers[page.filter];
        if ($(".bp-filter").hidden) { filter = ""; return; }
        $(".bp-filter span").textContent = headers[page.filter];
        const values = new Set(matrix.slice(1).map(row => String(row?.[page.filter] ?? "")).filter(Boolean));
        if (!values.has(filter)) filter = "";
        const options = [new Option("All values", "")];
        for (const value of values) options.push(new Option(str(value), value));
        filterSelect.replaceChildren(...options);
        filterSelect.value = filter;
    }

    function render() {
        root.classList.toggle("bp-editing", editing);
        $(".bp-bar").hidden = !canEdit;
        $('[data-mode="edit"]').setAttribute("aria-pressed", editing);
        $('[data-mode="view"]').setAttribute("aria-pressed", !editing);
        $('[data-action="undo"]').disabled = !undo.length;
        $('[data-action="redo"]').disabled = !redo.length;
        $(".bp-empty").hidden = !!page.widgets.length;
        $(".bp-empty").textContent = editing ? "Choose a widget in the toolbar to start your dashboard." : "This dashboard has no widgets.";
        $(".bp-heading h2").textContent = page.title;
        $(".bp-heading p").textContent = page.subtitle;
        grid.replaceChildren(...page.widgets.map((item, i) => {
            const tile = document.createElement("article");
            tile.className = "bp-tile";
            tile.classList.toggle("bp-selected", i === selected);
            tile.dataset.index = i;
            place(tile, item);
            tile.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" font-family="Segoe UI, sans-serif"></svg>
                <button type="button" class="bp-configure" title="Configure widget">${icon("settings")}</button>
                <button type="button" class="bp-resize" title="Drag to resize" aria-label="Resize widget" tabindex="-1">${icon("resize")}</button>`;
            return tile;
        }));
        resize();
    }

    function message(value) {
        const notice = $(".bp-message");
        notice.hidden = false;
        notice.textContent = value;
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => notice.hidden = true, 3500);
    }

    function commit(before) {
        if (JSON.stringify(before) === JSON.stringify(page)) return;
        undo.push(before);
        if (undo.length > 50) undo.shift();
        redo = [];
        render();
        onChange?.(state());
    }

    function history(source, target) {
        if (!source.length) return;
        target.push(state());
        page = source.pop();
        select(-1);
        viewSorts.clear();
        rebuildFilter();
        render();
        onChange?.(state());
    }

    function add(type, source) {
        if (page.widgets.length >= 60) return message("This page already has 60 widgets.");
        const before = state(), item = widget(source || { type, ...(Object.hasOwn(charts,type)?chartDefaults():{}) });
        item.x = 0;
        item.y = 0;
        for (let y = 0; y <= 1200; y++) {
            let found = false;
            for (let x = 0; x + item.w <= 12; x++) {
                if (page.widgets.every(other => other.x >= x + item.w || other.x + other.w <= x || other.y >= y + item.h || other.y + other.h <= y)) {
                    item.x = x; item.y = y; found = true; break;
                }
            }
            if (found) break;
        }
        page.widgets.push(item);
        commit(before);
        select(page.widgets.length - 1);
        grid.children[selected]?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    function select(i) {
        selected = i;
        panel.hidden = i === -1;
        for (const tile of grid.children) tile.classList.toggle("bp-selected", +tile.dataset.index === i);
        if (panel.hidden) return;
        const item = page.widgets[i], record = item || page;
        $(".bp-panel-title strong").textContent = item ? `${typeNames[item.type]} settings` : "Page settings";
        const input = (key, label, max = 128, placeholder = "") =>
            `<label>${label}<input data-field="${key}" maxlength="${max}" value="${escape(record[key])}" placeholder="${escape(placeholder)}"></label>`;
        const number = (key, label, min, max) =>
            `<label>${label}<input data-field="${key}" type="number" min="${min}" max="${max}" value="${record[key]}"></label>`;
        const dropdown = (key, label, opts, current = record[key]) => `<label>${label}<select data-field="${key}">${Object.entries(opts).map(([value, label]) =>
            `<option value="${value}" ${String(current) === value ? "selected" : ""}>${escape(label)}</option>`).join("")}</select></label>`;
        const columns = (range) => Object.fromEntries(headers.flatMap((_, i) =>
            !range || i >= range.left && i <= range.right ? [[i, `${columnName(i)} · ${header(i, range?.top)}`]] : []));
        let content = input("title", item ? "Widget title" : "Page title", 128, item ? titleFor(item) : "");
        if (!item) {
            content += input("subtitle", "Subtitle", 240) + dropdown("filter", "Filter by", { ...columns(), "-1": "No filter" });
            content += "<small>The filter applies to all data widgets. Viewers can change the selection without editing the page.</small>";
        } else {
            content += dropdown("type", "Widget type", typeNames);
            if (item.type === "text") {
                content += `<label>Text<textarea data-field="text" rows="5" maxlength="3000">${escape(item.text)}</textarea></label>`;
                content += number("size", "Text size", 10, 48);
            } else {
                const range = parseRange(item.range);
                if(tables.length && Object.hasOwn(charts,item.type)) {
                    const choices=tables.map((s,i)=>`<option value="${i}" ${item.range===s.range?"selected":""}>${escape(s.title+" · "+s.range)}</option>`);
                    content+='<label>Workbook table<select data-field="source"><option value="">Custom range</option>'+
                        '<option value="all" '+(!item.range?"selected":"")+'>Whole worksheet</option>'+choices.join("")+'</select></label>';
                }
                content += input("range", "Sheet range", 20, "Entire sheet") + '<small class="bp-hint">Include headers, e.g. A1:D10. Leave blank to include all rows and columns.</small>';
                if (item.type !== "table") {
                    const opts = columns(range);
                    const round=circular(item.type), swapped=item.type==="horizontal";
                    const selected = seriesColumns(item), colors = seriesColors(item);
                    const available = current => Object.fromEntries(Object.entries(opts).filter(([key]) =>
                        +key === current || !selected.includes(+key) && +key !== item.group));
                    if (item.type !== "kpi") content += dropdown("group", round?"Slice labels":swapped?"Y axis · Category":"X axis · Category",
                        multi(item.type) && selected.length > 1 ? available(item.group) : opts);
                    if (!multi(item.type)) content += dropdown("value", round ? "Slice values" : "Value column", opts);
                    else {
                        selected.forEach((col, i) => {
                            const label = i ? "Series " + (i + 1) : swapped ? "X axis · Value" : "Y axis · Value";
                            content += `<div class="bp-series" style="--series:${colors[i]}">` +
                                dropdown(i ? "series-" + i : "value", label, available(col), col) +
                                (i ? `<button type="button" data-action="remove-series" data-series="${i}" aria-label="Remove series ${i+1}">${icon("close")}</button>` : "") + "</div>";
                        });
                        if (selected.length < maxSeries) {
                            const numbers = chartColumns(range).numbers;
                            const next = Object.keys(available()).find(key => item.aggregate === "count" || numbers.includes(+key));
                            content += `<button type="button" data-action="add-series" ${next ? 'data-column="' + next + '"' : 'disabled'}>+ Add series</button>`;
                            if (!next) content += "<small>Extend the sheet range to include another value column.</small>";
                        }
                    }
                    content += `<div class="bp-pair">${dropdown("aggregate", "Calculate", aggregates)}${dropdown("format", "Format", formats)}</div>`;
                }
            }
            content += `<div class="bp-colors" role="group" aria-label="Accent color">${palette.map(c =>
                `<button type="button" data-color="${c}" style="--swatch:${c}" aria-label="Use ${c}" aria-pressed="${item.color === c}"></button>`).join("")}
                <input type="color" data-field="color" aria-label="Custom color" value="${item.color}"></div>`;
            const minH = ["kpi", "text"].includes(item.type) ? 3 : 4;
            content += `<div class="bp-pair">${number("w", "Width", 3, 12)}${number("h", "Height", minH, 20)}</div>`;
            content += `<div class="bp-pair">${number("x", "Column offset", 0, 12 - item.w)}${number("y", "Row offset", 0, 1200)}</div>`;
            content += '<div class="bp-buttons"><button type="button" data-action="duplicate">Duplicate</button><button type="button" data-action="remove">Delete</button></div>';
        }
        fields.innerHTML = content;
    }

    function update(key, value) {
        if (!editing) return;
        const before = state(), item = page.widgets[selected];
        if (item) {
            let patch = {[key]: value};
            if (key === "range" && Object.hasOwn(charts,item.type)) {
                const range = parseRange(value);
                if (range.top !== parseRange(item.range)?.top || [item.group, item.value].some(i => i < range.left || i > range.right)) {
                    patch = { ...chartDefaults(value), extraValues: [] };
                }
            }
            const changed = widget({ ...item, ...patch });
            page.widgets[selected] = changed;
            viewSorts.delete(item);
            arrange(page.widgets, changed);
        } else {
            page[key] = value;
            if (key === "filter") {
                filter = "";
                rebuildFilter();
            }
        }
        commit(before);
        if (!["text", "title", "subtitle"].includes(key)) select(selected);
    }

    fields.addEventListener("input", event => {
        const key = event.target.dataset.field;
        if (["text", "title", "subtitle"].includes(key)) update(key, event.target.value);
    });
    fields.addEventListener("change", event => {
        const input = event.target, key = input.dataset.field;
        if (!key || ["text", "title", "subtitle"].includes(key)) return;
        let value = input.value;
        if(key==="source") {
            if(value==="") return fields.querySelector('[data-field="range"]').focus();
            if(value==="all") return update("range","");
            return update("range",tables[Number(value)].range);
        }
        if (key === "range") {
            value = value.toUpperCase().trim();
            if (!parseRange(value)) {
                input.setAttribute("aria-invalid", "true");
                $(".bp-hint").classList.add("bp-error");
                $(".bp-hint").textContent = "Enter two cell addresses, e.g. B2:D10. The first row must contain headers.";
                return;
            }
        }
        if (key.startsWith("series-")) {
            const extras = page.widgets[selected].extraValues.slice();
            extras[Number(key.slice(7)) - 1] = Number(value);
            return update("extraValues", extras);
        }
        if (input.type === "number" || ["value", "group", "filter"].includes(key)) value = Number(value);
        update(key, value);
    });

    function sortRows(el) {
        const tile = el.closest(".bp-tile"), item = page.widgets[tile.dataset.index], col = +el.dataset.sort;
        const sort = viewSorts.get(item);
        viewSorts.set(item, { col, dir: sort?.col === col ? -sort.dir : 1 });
        draw(tile);
    }

    filterSelect.addEventListener("change", () => { filter = filterSelect.value; resize(); });
    root.addEventListener("click", event => {
        const sort = event.target.closest("[data-sort]");
        if (sort) return sortRows(sort);
        if (!canEdit) return;
        const button = event.target.closest("button");
        const mode = button?.dataset.mode;
        if (mode) {
            editing = mode === "edit";
            select(-1);
            return render();
        }
        if (!editing) return;
        const tile = event.target.closest(".bp-tile");
        if (tile) return select(+tile.dataset.index);
        if (!button) {
            if (event.target.closest(".bp-scroll")) select(-1);
            return;
        }
        if (button.dataset.add) return add(button.dataset.add);
        if (button.dataset.color) return update("color", button.dataset.color);
        switch (button.dataset.action) {
            case "settings": select(-2); break;
            case "close": select(-1); break;
            case "undo": history(undo, redo); break;
            case "redo": history(redo, undo); break;
            case "duplicate": add(null, page.widgets[selected]); break;
            case "add-series": {
                const extras = [...(page.widgets[selected].extraValues || []), Number(button.dataset.column)];
                update("extraValues", extras);
                fields.querySelector(`[data-field="series-${extras.length}"]`)?.focus();
                break;
            }
            case "remove-series":
                update("extraValues", page.widgets[selected].extraValues.filter((_, i) => i + 1 !== Number(button.dataset.series)));
                break;
            case "remove": {
                const before = state();
                viewSorts.delete(page.widgets[selected]);
                page.widgets.splice(selected, 1);
                select(-1);
                commit(before);
                break;
            }
        }
    });
    root.addEventListener("keydown", event => {
        const sort = event.target.closest("[data-sort]");
        if (sort && ["Enter", " "].includes(event.key)) {
            event.preventDefault();
            sortRows(sort);
        }
        if (event.key === "Escape") select(-1);
    });

    function inspect(event) {
        const point = event.target.closest(".bp-point");
        if (!point || drag?.moved) return BICharts.hide();
        const track = tracks.get(point.closest(".bp-tile"));
        if (!track) return BICharts.show(point, point.dataset.name, point.dataset.value, event.type==="focusin" ? null : event);
        const {item, points, names, sideways, step} = track;
        const box = point.firstElementChild.getBoundingClientRect();
        let pos = track.index;
        if (event.type === "keydown") {
            const target = { ArrowRight:pos+1, ArrowDown:pos+1, ArrowLeft:pos-1, ArrowUp:pos-1, Home:0, End:points.length-1 };
            if (!Object.hasOwn(target, event.key)) return;
            event.preventDefault();
            pos = target[event.key];
        } else if (event.type !== "focusin") {
            const fraction = sideways ? (event.clientY - box.top) / box.height : (event.clientX - box.left) / box.width;
            pos = Math.floor(fraction * points.length);
        }
        track.index = clamp(pos, 0, points.length - 1);
        const {name, series, value} = points[track.index];
        const details = names.map((label, i) => aggregates[item.aggregate] + " of " + label + " · " +
            format(series ? series[i] : value, item.format)).join("\n");
        const offset = step * (track.index + .5);
        point.lastElementChild.setAttribute("transform", sideways ? "translate(0," + offset + ")" : "translate(" + offset + ",0)");
        point.setAttribute("aria-valuenow", track.index + 1);
        point.setAttribute("aria-valuetext", name + ", " + details);
        const cursor = event.type.startsWith("pointer") ? event : {
            clientX: box.left + (sideways ? box.width / 2 : offset),
            clientY: box.top + (sideways ? offset : box.height / 2),
        };
        BICharts.show(point, name, details, cursor);
    }
    grid.addEventListener("pointermove",inspect);
    grid.addEventListener("focusin",inspect);
    grid.addEventListener("keydown", event => { if (event.target.closest(".bp-track")) inspect(event); });
    grid.addEventListener("focusout",BICharts.hide);
    grid.addEventListener("pointerleave",BICharts.hide);
    grid.addEventListener("pointerdown", event => {
        if(event.pointerType==="touch") inspect(event);
        const tile = event.target.closest(".bp-tile");
        if (!editing || !tile || event.button || !event.isPrimary || getComputedStyle(grid).getPropertyValue("--bp-stack") ||
            event.target.closest("[data-sort], .bp-configure")) return;
        const scroller = $(".bp-scroll");
        drag = {
            tile, id: event.pointerId, index: +tile.dataset.index, before: state(),
            resize: !!event.target.closest(".bp-resize"), moved: false,
            step: (grid.clientWidth + gap) / 12, x: event.clientX, y: event.clientY + scroller.scrollTop,
        };
        tile.setPointerCapture(event.pointerId);
    });

    grid.addEventListener("pointermove", event => {
        if (!drag || event.pointerId !== drag.id) return;
        const scroller = $(".bp-scroll"), box = scroller.getBoundingClientRect();
        if (event.clientY > box.bottom - 22) scroller.scrollTop += 12;
        else if (event.clientY < box.top + 22) scroller.scrollTop -= 12;
        const dx = Math.round((event.clientX - drag.x) / drag.step);
        const dy = Math.round((event.clientY + scroller.scrollTop - drag.y) / rowHeight);
        if (!dx && !dy && !drag.moved) return;
        drag.moved = true;
        const items = drag.before.widgets.map(w => ({ ...w })), item = items[drag.index];
        if (drag.resize) {
            item.w = clamp(item.w + dx, 3, 12 - item.x);
            item.h = clamp(item.h + dy, ["kpi", "text"].includes(item.type) ? 3 : 4, 20);
        } else {
            item.x = clamp(item.x + dx, 0, 12 - item.w);
            item.y = clamp(item.y + dy, 0, 1200);
        }
        arrange(items, item);
        drag.items = items;
        drag.tile.classList.add("bp-moving");
        items.forEach((w, i) => place(grid.children[i], w));
    });

    function endDrag(event) {
        if (!drag || drag.id !== event.pointerId) return;
        const current = drag;
        drag = null;
        if (!current.moved) return;
        current.tile.classList.remove("bp-moving");
        if (event.type !== "pointerup") return render();
        Object.assign(page.widgets, current.items);
        viewSorts.clear();
        select(current.index);
        commit(current.before);
    }
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) grid.addEventListener(name, endDrag);
    new ResizeObserver(resize).observe(grid);
    new MutationObserver(resize).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });


    // Render the same SVG used on screen into a self-contained page, even when
    // the dashboard tab is hidden. Never include editor controls or hidden data.
    async function snapshot() {
        theme = colors();
        const width = 1296, step = (width - 72 + gap) / 12;
        const top = page.subtitle ? 106 : 84;
        const height = top + 30 + Math.max(1, ...page.widgets.map(w => (w.y + w.h) * rowHeight - gap));
        const scale = Math.min(2, 16384 / height, Math.sqrt(32e6 / (width * height)));
        if (scale < .5) throw new Error("This page is too tall to export. Move widgets closer together or reduce their heights.");
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(width * scale);
        canvas.height = Math.ceil(height * scale);
        let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}" viewBox="0 0 ${width} ${height}" font-family="Segoe UI, sans-serif">`;
        svg += rect(0, 0, width, height, theme.paper) + text(36, 56, page.title, width - 400, 26, theme.ink, 650);
        if (page.subtitle) svg += text(36, 81, page.subtitle, width - 72, 13, theme.muted);
        if (filter) svg += text(width - 36, 54, `${headers[page.filter]} · ${filter}`, 310, 14, theme.muted, 500, "end");
        for (const item of page.widgets) {
            const x = 36 + item.x * step, y = top + item.y * rowHeight, w = item.w * step - gap, h = item.h * rowHeight - gap;
            svg += `<svg x="${x}" y="${y}" width="${w}" height="${h}">`;
            svg += rect(0, 0, w, h, theme.line, 12) + rect(1, 1, w - 2, h - 2, theme.surface, 11);
            svg += graphics(item, w, h) + "</svg>";
        }
        const url = URL.createObjectURL(new Blob([svg + "</svg>"], { type: "image/svg+xml;charset=utf-8" }));
        try {
            const image = new Image();
            image.src = url;
            await image.decode();
            canvas.getContext("2d").drawImage(image, 0, 0);
            const jpeg = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", .96));
            if (!jpeg) throw new Error("The browser could not render this page.");
            return { jpeg, width: canvas.width, height: canvas.height };
        } finally {
            URL.revokeObjectURL(url);
        }
    }

    // One image XObject in a PDF 1.4 page with the dashboard aspect ratio.
    function pdf({ jpeg, width, height }) {
        const w = 972, h = +(w * height / width).toFixed(2);
        const content = `q\n${w} 0 0 ${h} 0 0 cm\n/Report Do\nQ\n`;
        const parts = [], offsets = [];
        let length = 0;
        function append(part) {
            parts.push(part);
            length += typeof part === "string" ? part.length : part.size;
        }
        function object(...chunks) {
            offsets.push(length);
            append(`${offsets.length} 0 obj\n`);
            chunks.forEach(append);
            append("\nendobj\n");
        }
        append("%PDF-1.4\n");
        object("<< /Type /Catalog /Pages 2 0 R >>");
        object("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
        object(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Report 4 0 R >> >> /Contents 5 0 R >>`);
        object(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.size} >>\nstream\n`, jpeg, "\nendstream");
        object(`<< /Length ${content.length} >>\nstream\n${content}endstream`);
        const start = length;
        append("xref\n0 6\n0000000000 65535 f \n");
        offsets.forEach(n => append(`${String(n).padStart(10, "0")} 00000 n \n`));
        append(`trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${start}\n%%EOF\n`);
        return new Blob(parts, { type: "application/pdf" });
    }

    async function download(extension) {
        if (!page?.widgets.length) throw new Error("Add a widget to the page before exporting.");
        const filename = (page.title || "Dashboard").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
        const data = await snapshot();
        const url = URL.createObjectURL(extension === "pdf" ? pdf(data) : data.jpeg);
        const link = document.createElement("a");
        link.href = url;
        link.download = `${filename}.${extension}`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }

    window.BIPage = { load, state, resize, exportJPEG: () => download("jpg"), exportPDF: () => download("pdf") };

})();
