// Report data, dataset results and generated headers stay separate from edits.
// The report stores only the block definitions and sparse cell overrides.
(() => {
    "use strict";
    const root = document.getElementById("bi-sheet");
    if (!root) return;
    const $ = id => document.getElementById("book-" + id);
    const grid = window.BISheet;
    const blank = [[""]];
    const maxSheets = 12, maxBlocks = 12, maxBindings = 100;
    const fields = ["id", "bindingId", "title", "anchor", "limit", "offset", "paged", "columns", "filters",
        "distinct", "group", "aggregation", "value", "pivot"];
    let source, sheets = [], active = 0, editable, notify;

    function button(label, action, title = label) {
        const node = document.createElement("button");
        node.type = "button";
        node.textContent = label;
        node.title = title;
        node.onclick = action;
        return node;
    }

    const countBlocks = () => sheets.reduce((n, tab) => n + tab.blocks.length, 0);
    const countBindings = () => sheets.reduce((n, tab) => n + tab.bindings.length, 0);
    const names = () => sheets.map(tab => tab.name);
    const snapshot = () => sheets.map(({ name, blocks, bindings }, i) => ({ name, blocks, bindings, sheet: grid.state(i) }));
    const hasData = matrix => matrix.length > 1 || matrix[0].length > 1 || matrix[0][0] !== "";
    const rangeText = (top, left, bottom, right) => grid.address(top, left) + ":" + grid.address(bottom, right);
    // crypto.getRandomValues is also available on local HTTP installations.
    const newId = prefix => prefix + "-" + Array.from(crypto.getRandomValues(new Uint32Array(3)), n => n.toString(36)).join("-");

    function book() {
        return { sheets: sheets.map(({ name, blocks, bindings }, i) => {
            const tab = { name, blocks: blocks.map(block => Object.fromEntries(
                fields.filter(key => key in block).map(key => [key, structuredClone(block[key])])
            )) };
            if (bindings.length) tab.bindings = bindings.map(({ bindingId, title, range, cell }) =>
                ({ bindingId, title, ...(range ? { range } : { cell }) }));
            if (i) tab.sheet = grid.state(i);
            return tab;
        }) };
    }

    function rectangle(address) {
        const parts = address.split(":").map(grid.parse), [start, end = start] = parts;
        if (parts.length > 2 || !start || !end || end.row < start.row || end.col < start.col) {
            throw new Error("Enter one cell or a range from top left to bottom right, such as B3 or A1:C10.");
        }
        return { top: start.row, left: start.col, bottom: end.row, right: end.col };
    }

    // Descriptors contain locations, never a second copy of calculated data.
    // The generated table title is not part of its heading and row range.
    function bindings() {
        const result = [];
        let index = 0;
        if (source && hasData(source)) result.push({
            bindingId: "primary", sheet: 0, kind: "table", title: "Prepared data", source: "Data",
            key: "-1", range: rangeText(0, 0, source.length - 1, source[0].length - 1),
        });
        sheets.forEach((tab, sheet) => {
            tab.blocks.forEach(({ bindingId, id, title, datasetName }, i) => {
                const rect = tab.placements[i];
                result.push({
                    bindingId, sheet, title, kind: "table", datasetId: id, key: String(index++),
                    source: "Dataset · " + (datasetName || title),
                    ...(rect ? { range: rangeText(rect.top + 1, rect.left, rect.bottom, rect.right) }
                        : { error: tab.errors[i] }),
                });
            });
            for (const { bindingId, title, cell, range } of tab.bindings) {
                const origin = cell && grid.cellOrigin(sheet, cell);
                result.push({ bindingId, sheet, title, ...(cell ? { cell } : { range }),
                    kind: cell ? "field" : "table",
                    source: !cell ? "Workbook range" : origin.formula ? "Workbook formula" : "Workbook cell" });
            }
        });
        return result;
    }

    function highlight(bindingId) {
        const item = bindings().find(entry => entry.bindingId === bindingId);
        if (!item || (active !== item.sheet && !switchTo(item.sheet))) return false;
        if (item.error) {
            const block = sheets[active].blocks.find(block => block.bindingId === bindingId);
            grid.goTo(block.anchor);
            document.getElementById("sheet-status").textContent = item.error;
            return false;
        }
        return grid.goTo(item.range || item.cell);
    }

    function all(includeFormulas = false) {
        return sheets.map(({ name, defaults }, i) => {
            const data = includeFormulas ? grid.exportData(i) : { values: grid.values(i) };
            if (!data.values.length) data.values = [[null]];
            const { styles } = grid.state(i);
            for (const [key, style] of Object.entries(defaults)) {
                if (!styles[key]?.plain) styles[key] = { ...style, ...styles[key] };
            }
            return { name, ...data, styles };
        });
    }

    function bounds(block) {
        if (block.error) throw new Error(block.error);
        const cell = grid.parse(block.anchor), width = block.data?.[0]?.length;
        if (!cell || !width) throw new Error("This table has no available data.");
        const { row: top, col: left } = cell;
        return { top, left, bottom: top + block.data.length, right: left + width - 1, title: block.title,
            bindingId: block.bindingId };
    }

    const overlaps = (a, b) => a.top <= b.bottom && a.bottom >= b.top && a.left <= b.right && a.right >= b.left;
    const contains = (rect, r, c) => rect && r >= rect.top && r <= rect.bottom && c >= rect.left && c <= rect.right;

    // Recompute placement after each refresh. A growing or unavailable table
    // must not overwrite a neighbor or stop the other sheets from opening.
    function assemble({ name, blocks = [], bindings = [], sheet = {} }, matrix, strict) {
        const areas = bindings.map(item => ({ ...rectangle(item.range || item.cell), title: item.title }));
        const defaults = {}, errors = [];
        let height = matrix.length, width = matrix[0].length;
        const edits = grid.extent(sheet);
        if (hasData(matrix)) {
            areas.push({ top: 0, left: 0, bottom: height - 1, right: width - 1, title: "the prepared data" });
        }
        const placements = blocks.map((block, index) => {
            try {
                const rect = bounds(block);
                const other = areas.find(area => overlaps(area, rect));
                if (other) throw new Error("The table overlaps " + other.title + ". Choose a different starting cell.");
                const h = Math.max(height, rect.bottom + 1), w = Math.max(width, rect.right + 1);
                grid.checkShape(Math.max(h, edits.rows), Math.max(w, edits.cols));
                height = h;
                width = w;
                areas.push(rect);
                return rect;
            } catch (error) {
                if (strict?.has(index)) throw error;
                errors[index] = error.message;
                return null;
            }
        });
        const data = blocks.length
            ? Array.from({ length: height }, (_, i) => Object.assign(Array(width).fill(null), matrix[i]))
            : matrix;
        placements.forEach((rect, index) => {
            if (!rect) return;
            const { top, left, right } = rect, block = blocks[index];
            data[top][left] = block.title;
            for (let c = left; c <= right; c++) {
                defaults[grid.address(top, c)] = { fill: "#235e56", color: "#ffffff", bold: true };
                defaults[grid.address(top + 1, c)] = { fill: "#d8eae6", color: "#17453d", bold: true };
            }
            block.data.forEach((row, r) => row.forEach((value, c) => { data[top + r + 1][left + c] = value; }));
        });
        return { name, blocks, bindings, matrix: data, state: sheet, defaults, placements, errors };
    }

    function render(tabs, index, matrix, canEdit, onChange, strict) {
        const prepared = tabs.map((tab, i) => assemble(tab, i ? blank : matrix, strict?.[i]));
        grid.loadBook(prepared, index, canEdit, onChange);
        source = matrix;
        sheets = prepared;
        active = index;
        editable = Boolean(canEdit);
        notify = onChange;
        draw();
    }

    function load(matrix, state, canEdit, onChange, saved = {}) {
        const stored = saved?.sheets?.length ? saved.sheets : [{ name: "Sheet1" }];
        // Old reports only identified blocks by position. Assign the same
        // initial IDs on each load, then preserve them across later moves.
        let next = 0;
        const tabs = stored.map(tab => ({ ...tab, blocks: (tab.blocks || []).map(block => {
            const key = "linked-" + next++;
            return { ...block, bindingId: block.bindingId || key };
        }) }));
        tabs[0] = { ...tabs[0], sheet: state || {} };
        render(tabs, 0, matrix?.length ? matrix : blank, canEdit, onChange);
    }

    function replaceSource(matrix, state) {
        const tabs = snapshot(), before = bindings();
        tabs[0].sheet = state ?? tabs[0].sheet;
        render(tabs, active, matrix, editable, notify, [visibleBlocks(0)]);
        // A refresh can change the linked print range even when columns stay the same.
        switched(undefined, before);
    }

    function visibleBlocks(index) {
        const visible = new Set();
        sheets[index].placements.forEach((rect, i) => { if (rect) visible.add(i); });
        return visible;
    }

    function commit(tabs, index = active, strict) {
        const removed = tabs.length < sheets.length ? active : undefined;
        const renamed = removed!==undefined ? {from:sheets[removed].name,to:null} :
            tabs.length === sheets.length && tabs[active].name !== sheets[active].name
                ? {from:sheets[active].name,to:tabs[active].name} : null;
        const before = bindings();
        render(tabs, index, source, editable, notify, strict);
        notify?.();
        switched(removed, before, renamed);
    }

    function switched(removed, before, renamed) {
        const detail = { index: active, removed, renamed };
        if (before) Object.assign(detail, { before, after: bindings() });
        root.dispatchEvent(new CustomEvent("bi-sheet-switch", { detail }));
    }

    function switchTo(index) {
        if (!sheets[index] || !grid.activate(index)) return false;
        active = index;
        draw();
        switched();
        return true;
    }

    let markers = [];
    function markSelection(area) {
        $("trace").textContent = "Trace " + grid.address(area.top, area.left);
        for (const { group, rect } of markers) {
            group.classList.toggle("is-current", overlaps(rect, area));
        }
    }
    root.addEventListener("bi-sheet-selection", event => markSelection(event.detail.area));

    function draw() {
        const tab = sheets[active];
        $("tabs").replaceChildren(...sheets.map(({ name }, i) => {
            const node = button(name, () => {
                if (active !== i) switchTo(i);
                $("tabs").children[active].focus({ preventScroll: true });
            });
            node.setAttribute("aria-current", String(i === active));
            if (editable) node.ondblclick = () => sheetSettings(false);
            return node;
        }));
        $("tabs").children[active].scrollIntoView({ block: "nearest", inline: "nearest" });
        $("new").hidden = $("rename").hidden = $("insert").hidden = !editable;
        $("new").disabled = sheets.length >= maxSheets;
        for (const id of ["group-cells", "pivot-cells"]) {
            $(id).hidden = !editable;
            $(id).disabled = sheets.length >= maxSheets;
        }
        $("insert").disabled = countBlocks() >= maxBlocks;
        $("data").hidden = false;
        $("bind").hidden = !editable;
        $("bind").disabled = countBindings() >= maxBindings;
        markers = [];
        $("blocks").replaceChildren(...bindings().filter(item => item.sheet === active).map(item => {
            const group = document.createElement("div"), label = document.createElement("span");
            const { bindingId, title, error } = item, area = item.range || item.cell;
            const index = tab.blocks.findIndex(block => block.bindingId === bindingId);
            const block = tab.blocks[index];
            group.className = "book-block" + (error ? " has-error" : "");
            group.dataset.bindingId = bindingId;
            label.textContent = title;
            let text = area || "Unavailable";
            if (block && !error) {
                const count = block.data.length - 1;
                const rows = count.toLocaleString() + (block.total > count ? " of " + block.total.toLocaleString() : "");
                text += " · " + rows + (rows === "1" ? " row" : " rows");
            }
            if (area) markers.push({ group, rect: block ? tab.placements[index] : rectangle(area) });
            const jump = button(text, () => highlight(bindingId), error || "Highlight " + title + " · " + item.source + " · " + bindingId);
            jump.prepend(label);
            group.append(jump);
            if (editable && block) group.append(button("Edit", () => openBlock(index), "Edit " + title + ", filters and pivot"));
            if (editable && item.key == null) group.append(button("Edit", () => nameSelection(item), "Edit " + title));
            return group;
        }));
        markSelection(rectangle(grid.selectionRange()));
    }

    // Sheet names follow Excel's restrictions so exported files use exactly
    // the same names as the formula engine.
    const settings = $("settings"), dialog = $("dialog"), analyze = $("analyze");
    const showError = (target, text) => { target.querySelector(".bi-error").textContent = text; };
    const naming = $("binding"), tracing = $("tracing");
    for (const target of [settings, dialog, analyze, naming, tracing]) {
        target.querySelector("[data-close]").onclick = () => target.close();
    }

    function namedArea() {
        const address = $("binding-area").value.trim().toUpperCase();
        const rect = rectangle(address);
        grid.checkShape(rect.bottom + 1, rect.right + 1);
        const tab = sheets[active], linked = tab.placements.find(area => area && overlaps(area, rect));
        if (linked) throw new Error("“" + linked.title + "” is already in Design. Choose separate cells or reference it with a formula.");
        if (!address.includes(":")) return { cell: address };
        if (rect.bottom === rect.top) throw new Error("Include headings and at least one row of data.");
        const headings = grid.values()[rect.top];
        for (let c = rect.left; c <= rect.right; c++) {
            if (!filled(headings?.[c])) throw new Error("Add a column heading in " + grid.address(rect.top, c) + ".");
        }
        return { range: address };
    }

    function changeNames(next) {
        // Metadata-only changes must preserve the undo stack, edits and scroll.
        const before = bindings();
        sheets[active].bindings = next;
        draw();
        notify?.();
        switched(undefined, before);
        naming.close();
    }

    function nameSelection(item) {
        if (!editable || !grid.finish()) return;
        const tab = sheets[active], id = item?.bindingId || newId("item");
        const hint = () => {
            showError(naming, "");
            $("binding-hint").textContent = $("binding-area").value.includes(":")
                ? "Drag this table from Design. The first row supplies its column headings."
                : "Drag this field from Design. Its value updates when the cell changes.";
        };
        $("binding-heading").textContent = item ? "Edit Design item" : "Name selection for Design";
        $("binding-title").value = item?.title || "";
        $("binding-area").value = item?.range || item?.cell || grid.selectionRange();
        $("binding-sheet").textContent = tab.name + " !";
        $("binding-id").textContent = "ID · " + id;
        $("binding-area").oninput = hint;
        $("binding-save").textContent = item ? "Save changes" : "Add to Design";
        $("unbind").hidden = !item;
        $("unbind").onclick = () => {
            if (item && confirm("Remove “" + item.title + "” from Design sources? Its sheet cells will stay in place.")) {
                changeNames(tab.bindings.filter(entry => entry.bindingId !== id));
            }
        };
        $("binding-form").onsubmit = event => {
            event.preventDefault();
            try {
                if (tab !== sheets[active] || !editable) throw new Error("Reopen the selection on the current sheet.");
                if (!item && countBindings() >= maxBindings) throw new Error("Use up to 100 named items per workbook.");
                const title = $("binding-title").value.trim();
                if (!title) throw new Error("Enter a name for this selection.");
                const target = namedArea();
                if (item && Boolean(item.cell) !== Boolean(target.cell)) {
                    throw new Error("Keep the same item type or add a new name for this selection.");
                }
                const next = { bindingId: id, title, ...target };
                changeNames(item ? tab.bindings.map(entry => entry.bindingId === id ? next : entry) : [...tab.bindings, next]);
                highlight(id);
            } catch (error) {
                showError(naming, error.message);
            }
        };
        hint();
        naming.showModal();
        $("binding-title").select();
    }
    $("bind").onclick = () => nameSelection();

    function traceSource() {
        if (!grid.finish()) return;
        const key = grid.selection(), cell = grid.parse(key), tab = sheets[active];
        const { edited, formula, expression, references } = grid.cellOrigin(active, key, true);
        const origins = $("origins"), available = bindings();
        $("tracing-heading").textContent = tab.name + "!" + key;
        origins.replaceChildren();
        function card(title, details) {
            const box = document.createElement("section"), label = document.createElement("strong");
            label.textContent = title;
            box.append(label);
            for (const detail of details.filter(Boolean)) {
                const line = document.createElement("p");
                line.textContent = detail;
                box.append(line);
            }
            origins.append(box);
            return box;
        }
        const inputs = available.filter(item => {
            if (item.sheet !== active || item.error) return false;
            const rect = rectangle(item.range || item.cell);
            if (item.datasetId) rect.top--;
            return contains(rect, cell.row, cell.col);
        });
        const linked = inputs.some(item => item.key != null);
        if (formula || edited || !linked) {
            const box = card(formula ? "Formula" : edited ? "Manual entry" : "Empty cell",
                [expression, edited && linked && "This edit replaces the value from Data."]);
            for (const ref of references) {
                const text = sheets[ref.sheet].name + "!" + ref.address;
                box.append(button("Highlight " + text, () => {
                    tracing.close();
                    if (active === ref.sheet || switchTo(ref.sheet)) grid.goTo(ref.address);
                }));
            }
        }
        for (const item of inputs) {
            const block = tab.blocks.find(entry => entry.bindingId === item.bindingId);
            const area = item.range || item.cell;
            const details = [item.source + " · " + area];
            if (linked && item.key != null) {
                const { top, left } = rectangle(area);
                const column = (block?.data || source)[0][cell.col - left];
                const offset = (block?.offset || 0) + ((block?.batch || 1) - 1) * (block?.limit || 100);
                details.push(cell.row < top ? "Table title" : column + " · " +
                    (cell.row === top ? "Column heading" : "Result row " + (offset + cell.row - top).toLocaleString()));
            }
            if (block) {
                if (!block.datasetName) details.push("Dataset ID · " + block.id);
                if (block.group?.length) details.push("Grouped by " + block.group.join(", "));
                if (block.aggregation) details.push(block.aggregation.toUpperCase() + " · " + (block.value || "All rows"));
                if (block.pivot) details.push("Pivot by " + block.pivot);
                if (block.distinct) details.push("Duplicate rows removed");
                for (const { column, op, value } of block.filters || []) {
                    const label = operators.find(([id]) => id === op)?.[1] || op;
                    details.push(column + " · " + label + (op === "not_empty" ? "" : " · " + value));
                }
            }
            details.push("ID · " + item.bindingId);
            const box = card(item.title, details);
            box.append(button("Highlight " + area, () => {
                tracing.close();
                highlight(item.bindingId);
            }));
            if (item.key != null && !document.querySelector('#bi-layers [data-layer="data"]')?.hidden) {
                box.append(button("Open in Data", () => {
                    tracing.close();
                    root.dispatchEvent(new CustomEvent("bi-trace-source", { detail: { key: item.key } }));
                }));
            }
        }
        tracing.showModal();
    }
    $("trace").onclick = traceSource;

    function sheetSettings(add) {
        if (!editable || !grid.finish()) return;
        let n = sheets.length + 1;
        while (names().some(name => name.toLowerCase() === "sheet" + n)) n++;
        $("name").value = add ? "Sheet" + n : sheets[active].name;
        $("settings-title").textContent = $("save-name").textContent = add ? "Add sheet" : "Rename sheet";
        $("delete").hidden = add || active === 0;
        showError(settings, "");
        $("settings-form").onsubmit = event => {
            event.preventDefault();
            try {
                const name = $("name").value.trim();
                if (!name || /[\\/?*:[\]\x00-\x1f]|^'|'$/.test(name) ||
                    ["history", "constructor", "__proto__", "prototype"].includes(name.toLowerCase())) {
                    throw new Error("Use an Excel sheet name without reserved words, outer apostrophes or [ ] : * ? / \\.");
                }
                if (sheets.some((tab, i) => (add || i !== active) && tab.name.toLowerCase() === name.toLowerCase())) {
                    throw new Error("A sheet already uses this name.");
                }
                if (add) {
                    commit([...snapshot(), { name, blocks: [] }], sheets.length);
                } else if (name !== sheets[active].name) {
                    const states = grid.renamedStates(active, name);
                    const tabs = sheets.map((tab, i) => ({
                        name: i === active ? name : tab.name, blocks: tab.blocks, bindings: tab.bindings, sheet: states[i],
                    }));
                    commit(tabs);
                }
                settings.close();
            } catch (error) {
                showError(settings, error.message);
            }
        };
        settings.showModal();
        $("name").select();
    }

    $("new").onclick = () => sheetSettings(true);
    $("rename").onclick = () => sheetSettings(false);
    $("delete").onclick = () => {
        if (!editable || !active || !confirm("Delete “" + sheets[active].name + "” and its edits? Formulas referencing this sheet will return #REF!.")) return;
        const tabs = snapshot();
        tabs.splice(active, 1);
        commit(tabs, active - 1);
        settings.close();
    };

    function place(block, at) {
        if (!editable || !grid.finish()) throw new Error("Can't insert a dataset here.");
        const tab = sheets[active];
        if (at < 0 && countBlocks() >= maxBlocks) throw new Error("Use up to 12 tables in one workbook.");
        const rect = bounds(block), previous = tab.placements[at];
        grid.checkShape(rect.bottom + 1, rect.right + 1);
        const tabs = snapshot(), entries = tabs[active].sheet.cells, values = grid.values(active);
        let overrides = false;
        for (let r = rect.top; r <= rect.bottom; r++) {
            for (let c = rect.left; c <= rect.right; c++) {
                const key = grid.address(r, c);
                if (contains(previous, r, c)) {
                    if (key in entries) overrides = true;
                } else if (key in entries || (values[r]?.[c] != null && values[r][c] !== "")) {
                    throw new Error("The table overlaps existing data at " + key + ". Choose a different starting cell.");
                }
            }
        }
        if (overrides && !confirm("Manual edits will stay at their cell addresses and override the updated table. Continue?")) return false;
        const blocks = [...tab.blocks], strict = [];
        const target = at < 0 ? blocks.length : at;
        block.bindingId = blocks[target]?.bindingId || newId("table");
        blocks[target] = block;
        tabs[active].blocks = blocks;
        strict[active] = visibleBlocks(active).add(target);
        commit(tabs, active, strict);
        grid.goTo(block.anchor);
        return true;
    }

    // Leave space for the title row plus the header at the sheet's limits.
    function rowLimit(anchor, columns) {
        const cell = grid.parse(anchor);
        if (!cell || !columns) return 1000;
        return Math.max(1, Math.min(1000, 9999 - cell.row,
            Math.floor(100000 / (cell.col + columns)) - cell.row - 1));
    }

    async function addDataset(item) {
        if (!editable || !grid.finish()) throw new Error("This workbook is read only.");
        const tab = sheets[active], anchor = grid.selection();
        const config = { id: item.id, title: item.name, anchor, limit: rowLimit(anchor, item.columns.length), offset: 0 };
        const { data, total } = await window.BIDatasets.read({ ...config, reuse: true });
        if (tab !== sheets[active]) throw new Error("The active sheet changed. Insert the dataset again.");
        const block = { ...config, datasetName: item.name, data, total };
        place(block, -1);
        return block;
    }

    // Block queries run against the complete published dataset. Only the
    // selected window of rows is brought into the browser.
    let items = [], editing, request = 0;
    const dataset = () => items.find(item => item.id === $("source").value);
    const checked = id => [...$(id).querySelectorAll("input:checked")].map(node => node.value);
    const options = names => names.map(name => new Option(name, name));

    function choices(id, columns, selected) {
        const selectedNames = new Set(selected);
        $(id).replaceChildren(...columns.map(name => {
            const label = document.createElement("label"), input = document.createElement("input");
            input.type = "checkbox";
            input.value = name;
            input.checked = selectedNames.has(name);
            label.className = "book-check";
            label.append(input, name);
            return label;
        }));
    }

    function positionHint() {
        const address = $("anchor").value.trim().toUpperCase();
        const cell = grid.parse(address);
        const width = checked("columns").length;
        const max = $("mode").value === "rows" ? rowLimit(address, width) : 1000;
        const limit = $("limit");
        if (limit.valueAsNumber === Number(limit.max) && !limit.dataset.manual || limit.valueAsNumber > max)
            limit.value = max;
        limit.max = max;
        $("position").textContent = cell && cell.row < 10000
            ? "Title at " + address + " · Headers at " + grid.address(cell.row + 1, cell.col)
                + " · Up to " + max.toLocaleString() + " rows per batch for this selection."
            : "Enter a cell between A1 and " + grid.address(9999, grid.maxColumns - 1) + " and leave room for your data.";
        $("columns-title").textContent = "Columns · " + width + " selected";
    }
    $("limit").oninput = () => { $("limit").dataset.manual = "1"; };
    $("anchor").oninput = $("columns").onchange = positionHint;
    for (const [field, list] of [["column-search","columns"], ["group-search","group"]]) {
        $(field).oninput = () => {
            const term = $(field).value.trim().toLowerCase();
            let matches = 0;
            for (const label of $(list).children) {
                label.hidden = !label.textContent.toLowerCase().includes(term);
                if (!label.hidden) matches++;
            }
            if (list === "columns") {
                $("select-all").textContent = term ? "Select matches (" + matches + ")" : "Select all";
                $("select-none").textContent = term ? "Clear matches" : "Clear selection";
                $("select-all").disabled = $("select-none").disabled = !matches;
            }
        };
        $(field).onkeydown = event => { if (event.key === "Enter") event.preventDefault(); };
    }
    for (const option of ["all", "none"]) {
        $("select-" + option).onclick = () => {
            for (const input of $("columns").querySelectorAll("label:not([hidden]) input")) input.checked = option === "all";
            positionHint();
        };
    }

    const operators = [
        ["eq", "Equals"], ["ne", "Does not equal"], ["contains", "Contains"],
        ["gt", "Greater than"], ["lt", "Less than"], ["not_empty", "Not empty"],
    ];
    function addFilter(filter = {}) {
        const row = document.createElement("div"), column = document.createElement("select");
        const op = document.createElement("select"), value = document.createElement("input");
        row.className = "book-filter";
        column.setAttribute("aria-label", "Dataset filter column");
        op.setAttribute("aria-label", "Dataset filter condition");
        value.setAttribute("aria-label", "Dataset filter value");
        value.placeholder = "Value";
        column.append(...options(dataset().columns));
        op.append(...operators.map(([key, name]) => new Option(name, key)));
        if (filter.column) column.value = filter.column;
        if (filter.op) op.value = filter.op;
        value.value = filter.value ?? "";
        op.onchange = () => { value.disabled = op.value === "not_empty"; };
        op.onchange();
        row.append(column, op, value, button("×", () => row.remove(), "Remove filter"));
        $("filters").append(row);
    }
    $("add-filter").onclick = () => addFilter();

    function mode() {
        const rows = $("mode").value === "rows", pivot = $("mode").value === "pivot";
        $("rows").hidden = !rows;
        $("summary").hidden = rows;
        $("pivot-label").hidden = !pivot;
        $("aggregation").lastElementChild.disabled = pivot;
        if (pivot && !$("aggregation").value) $("aggregation").value = "count";
        $("value").disabled = !$("aggregation").value;
        $("value").firstElementChild.textContent = $("aggregation").value === "count" ? "All rows" : "Choose a column";
        positionHint();
    }
    $("mode").onchange = $("aggregation").onchange = mode;

    function populate(config = {}) {
        const item = dataset(), columns = item.columns;
        $("title").value = config.title ?? item.name;
        const limit = $("limit");
        limit.max = 1000;
        limit.value = config.limit || 1000;
        limit.dataset.manual = config.limit ? "1" : "";
        $("offset").value = (config.offset || 0) + 1;
        $("paged").checked = !!config.paged;
        $("mode").value = config.pivot ? "pivot" : config.aggregation || config.group?.length ? "group" : "rows";
        $("aggregation").value = config.aggregation ?? (config.group?.length && !config.pivot ? "" : "count");
        $("value").replaceChildren(new Option("All rows", ""), ...options(columns));
        $("value").value = config.value || "";
        $("pivot").replaceChildren(...options(columns));
        if (config.pivot) $("pivot").value = config.pivot;
        $("distinct").checked = Boolean(config.distinct);
        choices("columns", columns, config.columns || columns);
        choices("group", columns, config.group || []);
        for (const field of ["column-search", "group-search"]) {
            $(field).value = "";
            $(field).oninput();
        }
        $("rows").querySelector("details").open = columns.length > 100;
        $("filters").replaceChildren();
        for (const filter of config.filters || []) addFilter(filter);
        $("description").textContent = (item.total == null ? "Visible rows" : item.total.toLocaleString() + " source rows")
            + " · " + columns.length + " columns · Filters and summaries run before the row limit.";
        mode();
    }
    $("source").onchange = () => populate();
    function datasetOptions() {
        const report = $("report").value;
        const list = report ? items.filter(item => item.reports?.some(r => r.id === report)) : items;
        $("source").replaceChildren(...list.map(item => new Option(item.name + " · " + item.owner, item.id)));
    }
    $("report").onchange = () => {
        datasetOptions();
        populate();
    };

    function readForm() {
        const config = {
            id: $("source").value, title: $("title").value.trim(), anchor: $("anchor").value.toUpperCase().trim(),
            limit: $("limit").valueAsNumber, offset: $("offset").valueAsNumber - 1,
        };
        if ($("paged").checked) config.paged = true;
        if (!config.title) throw new Error("Enter a table title.");
        if (!grid.parse(config.anchor)) throw new Error("Enter a valid starting cell, such as A2 or J9.");
        if ($("mode").value === "rows") {
            const columns = checked("columns");
            if (!columns.length) throw new Error("Choose at least one column.");
            if (columns.length !== dataset().columns.length) config.columns = columns;
            if ($("distinct").checked) config.distinct = true;
        } else {
            const group = checked("group"), aggregation = $("aggregation").value;
            if (group.length) config.group = group;
            if (aggregation) {
                config.aggregation = aggregation;
                if ($("value").value) config.value = $("value").value;
                else if (aggregation !== "count") throw new Error("Choose a value column to summarize.");
            } else if (!group.length) throw new Error("Choose a column to group by.");
            if ($("mode").value === "pivot") {
                config.pivot = $("pivot").value;
                if (!config.pivot || group.includes(config.pivot)) throw new Error("Choose a separate column for the pivot.");
            }
        }
        if ($("filters").children.length) {
            config.filters = [...$("filters").children].map(row => {
                const [column, op, value] = row.children;
                if (!column.value) throw new Error("Choose a column for every filter.");
                return { column: column.value, op: op.value, value: value.value };
            });
        }
        return config;
    }

    function editLinked(block) {
        const sheet = sheets.findIndex(tab => tab.blocks.includes(block));
        if (sheet < 0 || !editable || (active !== sheet && !switchTo(sheet))) return false;
        return openBlock(sheets[sheet].blocks.indexOf(block));
    }

    function insertionPoint(item) {
        const address = grid.selection(), { row, col } = grid.parse(address);
        const values = grid.values();
        if (!filled(values[row]?.[col])) return address;
        // When entering from Data the cursor often still points to the last
        // inserted table. Start beside the used area, or underneath if wider.
        const next = values[0].length + 1;
        if (next + item.columns.length <= grid.maxColumns && (values.length - 1) * (next + item.columns.length) <= 100000)
            return grid.address(0, next);
        return values.length < 9999 ? grid.address(values.length + 1, 0) : address;
    }

    async function openBlock(index, preferred) {
        if (!editable || !grid.finish()) return;
        const block = sheets[active].blocks[index], id = ++request;
        editing = index;
        $("heading").textContent = block ? "Edit dataset table" : "Insert dataset";
        $("submit").textContent = block ? "Apply changes" : "Insert dataset";
        $("remove").hidden = !block;
        $("remove").disabled = $("fields").disabled = false;
        $("fields").hidden = $("submit").disabled = true;
        $("anchor").value = block?.anchor || (preferred ? insertionPoint(preferred) : grid.selection());
        $("description").textContent = "Loading available datasets…";
        showError(dialog, "");
        dialog.showModal();
        try {
            const list = await window.BIDatasets.list();
            if (!dialog.open || id !== request) return;
            items = list.filter(item => item.status === "ready" && item.reuse);
            if (!items.length) {
                $("description").textContent = "Publish a dataset in Data or ask its owner for reuse access.";
                return;
            }
            const reports = new Map(items.flatMap(item => (item.reports || []).map(r => [r.id, r])));
            $("report-label").hidden = !reports.size;
            $("report").replaceChildren(new Option("All reusable datasets", ""),
                ...[...reports.values()].sort((a, b) => a.name.localeCompare(b.name))
                    .map(r => new Option(r.name + " · " + r.owner, r.id)));
            datasetOptions();
            const selected = block || preferred;
            if (selected && !items.some(item => item.id === selected.id)) {
                $("description").textContent = "This dataset is unavailable for reuse." + (block ? " You can remove this table." : "");
                return;
            }
            if (selected) $("source").value = selected.id;
            populate(block);
            if (block && sheets[active].errors[index]) showError(dialog, sheets[active].errors[index]);
            $("fields").hidden = $("submit").disabled = false;
            $("source").focus();
        } catch (error) {
            if (dialog.open && id === request) {
                $("description").textContent = "Could not open the dataset library.";
                showError(dialog, error.message);
            }
        }
    }
    $("insert").onclick = () => openBlock(-1);
    $("form").onsubmit = async event => {
        event.preventDefault();
        if ($("submit").disabled || !editable) return;
        const id = ++request, tab = sheets[active];
        showError(dialog, "");
        $("submit").disabled = $("remove").disabled = $("fields").disabled = true;
        $("submit").textContent = "Reading…";
        try {
            const config = readForm(), datasetName = dataset().name;
            const { data, total } = await window.BIDatasets.read({ ...config, reuse: true });
            if (dialog.open && id === request && tab === sheets[active] && place({ ...config, data, total, datasetName }, editing)) {
                dialog.close();
            }
        } catch (error) {
            if (dialog.open && id === request) showError(dialog, error.message);
        } finally {
            if (id === request) {
                $("submit").disabled = $("remove").disabled = $("fields").disabled = false;
                $("submit").textContent = editing < 0 ? "Insert dataset" : "Apply changes";
            }
        }
    };
    $("remove").onclick = () => {
        if (!editable || editing < 0 || !confirm("Remove this table? Manual edits and formulas will stay in their current cells.")) return;
        const tabs = snapshot();
        tabs[active].blocks = tabs[active].blocks.filter((_, i) => i !== editing);
        commit(tabs);
        dialog.close();
    };

    // A worksheet summary is a normal sheet of formulas. No category labels or
    // record values are baked in, so grants are applied before calculations.
    let analysis, pivotMode;
    const filled = value => value != null && value !== "";
    function selectedTable(values) {
        const area = grid.selectionRange();
        if (area.includes(":")) return area;
        const cell = grid.parse(area);
        const rect = sheets[active].placements.find(r => contains(r, cell.row, cell.col));
        if (rect) return rangeText(rect.top + 1, rect.left, rect.bottom, rect.right);
        // A single cell in a normal range expands to the contiguous table.
        if (!filled(values[cell.row]?.[cell.col])) return "";
        let top = cell.row, bottom = cell.row, left = cell.col, right = cell.col;
        while (top && filled(values[top - 1][cell.col])) top--;
        while (left && filled(values[top][left - 1])) left--;
        while (filled(values[top][right + 1])) right++;
        while (values[bottom + 1]?.slice(left, right + 1).some(filled)) bottom++;
        return rangeText(top, left, bottom, right);
    }

    function readArea() {
        const parts = $("area").value.trim().toUpperCase().split(":").map(grid.parse);
        const [start, end] = parts;
        if (parts.length !== 2 || !start || !end || end.row <= start.row || end.col < start.col) {
            throw new Error("Select column headings and at least one data row, such as A1:C20.");
        }
        const { row: top, col: left } = start, { row: bottom, col: right } = end;
        grid.checkShape(bottom + 1, right + 1);
        const data = grid.values();
        const fields = Array.from({ length: right - left + 1 }, (_, i) => left + i);
        const headers = fields.map(c => data[top]?.[c]);
        if (!headers.every(filled)) throw new Error("The first row needs a name for every selected column.");
        const rows = data.slice(top + 1, bottom + 1).filter(row => fields.some(c => filled(row[c])));
        if (!rows.length) throw new Error("Choose a range with data below the headings.");
        if (pivotMode && fields.length < 2) throw new Error("Select at least two columns for a pivot table.");
        return { top, bottom, fields, headers, rows };
    }

    function analysisOptions() {
        showError(analyze, "");
        $("analysis-options").hidden = $("create-summary").disabled = true;
        $("analysis-hint").textContent = "";
        try {
            analysis = readArea();
            const { top, headers, fields, rows } = analysis;
            const labels = fields.map((c, i) => grid.address(top, c).replace(/\d+$/, "") + " · " + headers[i]);
            choices("dimensions", labels, [labels[0]]);
            $("dimensions").querySelectorAll("input").forEach((node, i) => { node.value = fields[i]; });
            for (const id of ["breakdown", "measure"]) {
                $(id).replaceChildren(...fields.map((c, i) => new Option(labels[i], c)));
            }
            $("breakdown-label").hidden = !pivotMode;
            $("breakdown").selectedIndex = pivotMode ? 1 : 0;
            const number = fields.find((c, i) => i >= (pivotMode ? 2 : 1) && rows.some(row => typeof row[c] === "number"));
            $("reducer").value = number == null ? "ROWS" : "SUM";
            $("measure").value = number ?? fields.at(-1);
            $("analysis-options").hidden = false;
            updateSummary();
        } catch (error) {
            analysis = null;
            showError(analyze, error.message);
        }
    }

    function summaryPlan() {
        const { rows, fields, top, bottom } = analysis;
        const dimensions = checked("dimensions").map(Number);
        const split = pivotMode ? Number($("breakdown").value) : null;
        const method = $("reducer").value, measure = Number($("measure").value);
        if (!dimensions.length) throw new Error("Choose at least one column to group by.");
        if (dimensions.includes(split)) throw new Error("Choose a separate column for the pivot.");
        if (method !== "ROWS" && !rows.some(row => typeof row[measure] === "number")) {
            throw new Error("Choose a numeric value column or count rows. Use Data to convert text to numbers.");
        }
        const key = value => !filled(value) ? null : typeof value === "string" ? value.toLowerCase() : value;
        const height = new Set(rows.map(row => JSON.stringify(dimensions.map(c => key(row[c]))))).size;
        const width = pivotMode ? new Set(rows.map(row => key(row[split]))).size : 1;
        const cells = width * height;
        if (width + dimensions.length > grid.maxColumns || cells > 1000 ||
            cells * (bottom - top) * (fields.length + dimensions.length + 2) > 1500000) {
            throw new Error("Too many groups for a live worksheet. Choose fewer categories or use Insert dataset to summarize on the server.");
        }
        return { dimensions, split, method, measure, height, width };
    }

    function updateSummary() {
        if (!analysis) return;
        $("measure").disabled = $("reducer").value === "ROWS";
        showError(analyze, "");
        try {
            const { height, width } = summaryPlan();
            $("analysis-hint").textContent = analysis.rows.length.toLocaleString() + " selected rows · " +
                height + " groups" + (pivotMode ? " · " + width + " pivot columns" : "") + " · New sheet";
            $("create-summary").disabled = false;
        } catch (error) {
            $("create-summary").disabled = true;
            $("analysis-hint").textContent = "";
            showError(analyze, error.message);
        }
    }

    function summarySheet({ dimensions, split, method, measure, height, width }) {
        const { top, bottom, fields, rows } = analysis;
        const name = pivotMode ? "Pivot" : "Groups";
        let title = name, suffix = 2;
        const existing = new Set(names().map(n => n.toLowerCase()));
        while (existing.has(title.toLowerCase())) title = name + " " + suffix++;
        const ref = "'" + sheets[active].name.replaceAll("'", "''") + "'!";
        const column = c => ref + rangeText(top + 1, c, bottom, c);
        // Ignore genuinely empty lines, but preserve zero and partially blank
        // records. The visible empty label must not coincide with a real key.
        const present = fields.map(c => "(" + column(c) + '<>"")').join("+");
        const labels = new Set();
        const keys = pivotMode ? [...dimensions, split] : dimensions;
        for (const row of rows) for (const c of keys) labels.add(String(row[c]).toLowerCase());
        let empty = "(blank)";
        while (labels.has(empty)) empty = "(" + empty + ")";
        const group = c => "IF(" + column(c) + '="","' + empty + '",' + column(c) + ")";
        const members = c => "FILTER(" + group(c) + "," + present + ")";
        const groups = "UNIQUE(" + (dimensions.length === 1 ? members(dimensions[0]) :
            "HSTACK(" + dimensions.map(members).join(",") + ")") + ")";
        const categories = pivotMode ? "UNIQUE(" + members(split) + ")" : null;
        const cells = {}, styles = {}, start = dimensions.length;
        for (let col = 0; col < width + start; col++) {
            styles[grid.address(0, col)] = { fill: "#235e56", color: "#ffffff", bold: true };
        }
        dimensions.forEach((c, i) => { cells[grid.address(0, i)] = "=" + ref + grid.address(top, c); });
        // Limit spill extents independently of the source height. Transposing a
        // long source would otherwise allocate a very wide worksheet.
        cells.A2 = "=ARRAY_CONSTRAIN(" + groups + "," + height + "," + start + ")";
        const first = grid.address(0, start);
        const overflow = ["ROWS(" + groups + ")>" + height];
        if (pivotMode) {
            cells[first] = "=TRANSPOSE(ARRAY_CONSTRAIN(" + categories + "," + width + ",1))";
            overflow.push("ROWS(" + categories + ")>" + width);
        } else {
            const label = $("reducer").selectedOptions[0].text;
            cells[first] = method === "ROWS" ? label : '="' + label + ' of "&' + ref + grid.address(top, measure);
        }
        cells.A1 = "=IF(OR(" + overflow.join(",") + '),"Rebuild groups",' + cells.A1.slice(1) + ")";
        for (let r = 1; r <= height; r++) {
            for (let c = start; c < start + width; c++) {
                const matches = dimensions.map((d, i) => group(d) + "=" + grid.address(r, i));
                const missing = [grid.address(r, 0) + '=""'];
                if (pivotMode) {
                    matches.push(group(split) + "=" + grid.address(0, c));
                    missing.push(grid.address(0, c) + '=""');
                }
                const values = column(measure);
                if (method !== "ROWS") matches.push("ISNUMBER(" + values + ")");
                const aggregate = method + "(FILTER(" + values + "," + present + "," + matches.join(",") + "))";
                const fallback = method === "ROWS" || method === "SUM" ? "0" : '""';
                cells[grid.address(r, c)] = "=IF(OR(" + missing.join(",") + '),"",IFNA(' + aggregate + "," + fallback + "))";
            }
        }
        const bindings = countBindings() < maxBindings ? [{
            bindingId: newId("item"), title, range: rangeText(0, 0, height, width + start - 1),
        }] : [];
        return { name: title, blocks: [], bindings, sheet: { cells, styles } };
    }

    function openAnalysis(pivot) {
        if (!editable || !grid.finish() || sheets.length >= maxSheets) return;
        pivotMode = pivot;
        $("analysis-title").textContent = pivot ? "Create pivot table" : "Group by";
        $("origin").textContent = sheets[active].name + " !";
        $("area").value = selectedTable(grid.values());
        analysisOptions();
        analyze.showModal();
    }
    $("group-cells").onclick = () => openAnalysis(false);
    $("pivot-cells").onclick = () => openAnalysis(true);
    $("area").oninput = analysisOptions;
    $("analysis-options").onchange = updateSummary;
    $("analysis-form").onsubmit = event => {
        event.preventDefault();
        if (!analysis || !editable || $("create-summary").disabled) return;
        try {
            const tab = summarySheet(summaryPlan());
            commit([...snapshot(), tab], sheets.length);
            analyze.close();
        } catch (error) {
            showError(analyze, error.message);
        }
    };
    analyze.onclose = () => { analysis = null; };

    function reportTables() {
        return sheets.flatMap((tab,sheet) => tab.placements.filter(Boolean)
            .sort((a,b) => a.top - b.top || a.left - b.left)
            .map(({title,top,left,bottom,right,bindingId},i) => ({
                sheet, title, bindingId, range: grid.address(top+1,left) + ":" + grid.address(bottom,right),
                position: i%2 ? "beside" : "below",
            })));
    }

    window.BIBooks = {
        reportTables, bindings, highlight, editLinked, linkDataset: item => openBlock(-1, item),
        linkedTables: () => sheets.flatMap((tab, index) => tab.blocks.map(block => ({block, index, sheet:tab.name}))),
        limited: () => sheets.some(tab => tab.blocks.some(b => b.total > b.data?.length - 1)),
        load, replaceSource, book, all, addDataset, switchTo, names,
        state: () => grid.state(0), activeIndex: () => active,
        finish: grid.finish, resize: grid.resize, values: grid.values,
    };
})();
