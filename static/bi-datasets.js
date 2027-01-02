(() => {
    "use strict";
    const app = document.getElementById("bi-app");
    const dialog = document.getElementById("bi-datasets");
    if (!dialog) return;
    const $ = key => document.getElementById("ds-" + key);
    const author = app.dataset.author === "1";
    const csrf = app.querySelector("[name=csrfmiddlewaretoken]").value;
    const byId = id => items.find(item => item.id === id);
    const pending = item => ["queued", "running"].includes(item.status);
    const reusable = () => items.filter(i => i.reuse && i.version && i.id !== draft?.id);
    const fromReport = report => reusable().filter(item => !report || item.reports?.some(r => r.id === report));
    const reportLabel = report => report.name + " · " + report.owner;
    const joinReports = new WeakMap(); // Finder state never becomes part of a saved join.
    const visible = view => !$(view).hidden;
    const count = n => n.toLocaleString();
    let items = [], selected, draft, dirty, busy, poll, epoch = 0;
    let offset = 0, firstColumn = 0, previewData = [];
    const moveColumns = BIColumns.pager($("column-pages"), drawPage);

    async function request(url, body, method = body ? "POST" : "GET") {
        const response = await fetch(url, {
            method, credentials:"same-origin", headers:{"Content-Type":"application/json", "X-CSRFToken":csrf},
            body:body ? JSON.stringify(body) : undefined
        });
        let result;
        try { result = await response.json(); }
        catch { throw new Error("Could not reach the dataset service. Check your session and try again."); }
        if (!response.ok) throw new Error(result.error || "Could not complete the dataset request.");
        return result;
    }
    const api = (path, ...args) => request(dialog.dataset.url + path, ...args);
    const list = async () => (await api("")).datasets;
    const read = config => api("read/", config);
    function node(tag, text, className) {
        const el = document.createElement(tag);
        if (text != null) el.textContent = text;
        if (className) el.className = className;
        return el;
    }
    function button(label, action, title) {
        const el = node("button", label);
        el.type = "button";
        el.onclick = action;
        if (title) el.setAttribute("aria-label", title);
        return el;
    }
    function options(el, choices, value) {
        el.replaceChildren(...choices.map(item => Array.isArray(item) ?
            new Option(item[1], item[0]) : new Option(item, item)));
        if (value != null) el.value = value;
    }
    function message(text, error = false) {
        $("message").textContent = text;
        $("message").classList.toggle("ds-error", error);
    }
    async function run(text, action) {
        if (busy) return;
        busy = true;
        ++epoch;
        const focus = document.activeElement;
        $("body").inert = true;
        $("close").disabled = true;
        message(text);
        try {
            const result = await action();
            message(result || "");
        } catch (error) {
            message(error.message, true);
        } finally {
            busy = false;
            $("body").inert = false;
            $("close").disabled = false;
            if (focus?.isConnected && dialog.open) focus.focus({preventScroll:true});
            monitor();
        }
    }
    function sidebar(show) {
        $("sidebar").classList.toggle("ds-open", show);
        $("toggle").setAttribute("aria-expanded", String(show));
    }
    function show(view) {
        ++epoch;
        BIModel.clear($("map"));
        clearTimeout(poll);
        for (const id of ["empty", "preview", "editor", "sharing"]) $(id).hidden = view !== id;
        dirty = false;
        if (view !== "editor") draft = null;
        sidebar(false);
        drawList();
    }
    function leave() {
        return !busy && (!dirty || confirm("Discard unsaved dataset changes?"));
    }
    function close() {
        clearTimeout(poll);
        ++epoch;
        dialog.close();
        // Remove cached rows, source definitions and bind values when dismissed.
        items = [];
        selected = draft = null;
        dirty = false;
        $("table").replaceChildren();
        $("binds").replaceChildren();
        $("text").value = $("sql").value = $("object").value = "";
        $("grants").replaceChildren();
        for (const id of ["join-rows", "computed-rows", "filter-rows", "column-rows", "source-names", "parent", "from-report", "usage"])
            $(id).replaceChildren();
    }
    function open(seed, {id, tab, candidate, previewId} = {}) {
        if (dialog.open || busy) return;
        $("search").value = "";
        show("empty");
        dialog.showModal();
        return run("Loading datasets…", async () => {
            items = await list();
            if (previewId) {
                const item=byId(previewId);
                if (!item) throw new Error("This dataset is no longer available.");
                return preview(item);
            }
            if (id) {
                selected = byId(id);
                if (!selected?.reuse || !selected.version)
                    throw new Error("This table requires dataset reuse access. Ask its owner for permission.");
                if (selected.mine) {
                    if (pending(selected)) return preview(selected);
                    seed = await api(path());
                    if (!seed.mine) throw new Error("Only the owner can edit this dataset.");
                } else {
                    seed = {name:selected.name+" · Derived",source:{kind:"dataset",id}};
                }
            }
            if (!seed) return preview(items[0]);
            edit(seed);
            if (tab && steps.includes(tab)) {
                if (!draft.names.length && tab!=="source") await loadColumns();
                step(tab);
                if (tab==="joins" && candidate) {
                    if (draft.joins.length>=4) throw new Error("Use up to four joins per dataset.");
                    if (!reusable().some(i=>i.id===candidate))
                        throw new Error("This dataset is no longer available for reuse.");
                    addJoin(byId(candidate));
                }
                return selected?.mine ? "Saving updates this shared dataset. Reopen reports after refresh." :
                    "Save a new dataset to use these changes in a report.";
            }
        });
    }
    dialog.oncancel = event => { event.preventDefault(); if (leave()) close(); };
    $("close").onclick = () => { if (leave()) close(); };
    $("toggle").onclick = () => sidebar(!$("sidebar").classList.contains("ds-open"));
    addEventListener("beforeunload", event => {
        if (dirty) { event.preventDefault(); event.returnValue = ""; }
    });
    function drawList() {
        const term = $("search").value.trim().toLowerCase();
        $("list").replaceChildren();
        for (const mine of [true, false]) {
            const matches = items.filter(i => i.mine === mine && (
                (i.name + " " + i.owner).toLowerCase().includes(term) ||
                i.reports?.some(r => reportLabel(r).toLowerCase().includes(term))
            ));
            if (matches.length) $("list").append(node("h4", mine ? "My datasets" : "Shared with me"));
            for (const item of matches) {
                const link = button("", () => {
                    if (leave()) run("Loading rows…", () => preview(item));
                });
                link.title = item.name;
                link.setAttribute("aria-current", String(item.id === selected?.id));
                const rows = item.total == null ? "Filtered" : count(item.total) + " rows";
                const status = item.status === "ready" ? rows : item.status;
                const reports = item.reports?.length;
                link.append(node("span", item.name), node("small", (mine ? "" : item.owner + " · ") +
                    status + (reports ? " · " + reports + (reports === 1 ? " report" : " reports") : "")));
                $("list").append(link);
            }
        }
        if (!$("list").childElementCount)
            $("list").append(node("small", term ? "No matching datasets." : "No datasets yet."));
        $("new").disabled = $("start").hidden = !author && !items.some(i => i.reuse && i.version);
    }
    $("search").oninput = drawList;
    $("reload").onclick = () => {
        if (leave()) run("Reloading datasets…", async () => {
            items = await list();
            await preview(byId(selected?.id) || items[0]);
        });
    };
    // Poll metadata only. A completed job loads one page of its new snapshot.
    function monitor() {
        clearTimeout(poll);
        if (!dialog.open || !visible("preview") || !items.some(pending)) return;
        const token = epoch;
        poll = setTimeout(async () => {
            if (token !== epoch || busy) return;
            if (document.hidden) return monitor();
            try {
                const latest = await list();
                if (token !== epoch) return;
                items = latest;
                const current = byId(selected.id);
                if (!current || current.version !== selected.version || current.status !== selected.status)
                    return run("Updating preview…", () => preview(current || items[0]));
                drawList();
                monitor();
            } catch (error) {
                if (token === epoch) message(error.message + " Reload the library to retry.", true);
            }
        }, 4000);
    }
    async function preview(item) {
        selected = item;
        previewData = [];
        firstColumn = moveColumns(0);
        $("table").replaceChildren();
        show(item ? "preview" : "empty");
        if (!item) return;
        const working = pending(item);
        const build = item.version && item.reuse;
        $("name").textContent = item.name;
        $("description").textContent = [item.mine ? "Owned by you" : "By " + item.owner,
            item.version ? "Version " + item.version : "No published version",
            new Date(item.updated).toLocaleString()].join(" · ");
        $("usage").hidden = !item.reports?.length;
        $("usage").replaceChildren(node("strong", "Used in"));
        for (const report of item.reports || []) {
            const link = node("a", reportLabel(report) + " ↗");
            link.href = app.dataset.api + "?report=" + encodeURIComponent(report.id);
            link.target = "_blank";
            link.rel = "noopener";
            $("usage").append(link);
        }
        for (const id of ["refresh", "edit", "access", "delete"]) $(id).hidden = !item.mine;
        $("refresh").disabled = $("edit").disabled = $("delete").disabled = working;
        $("access").disabled = !item.version;
        $("derive").hidden = $("report").hidden = !build;
        $("rights").textContent = item.mine ? "You own this dataset." :
            item.reuse ? "You can use authorized rows in reports and derived datasets." : "Preview only";
        $("job").hidden = item.status === "ready";
        $("job").className = working ? "ds-running" : "ds-error";
        const status = item.status === "queued" ? "Waiting for the ETL worker. You can close this window while it runs." :
            item.status === "running" ? "Preparing rows in the background…" : item.error || "Could not prepare this dataset.";
        $("job").textContent = status + (item.version ? " Showing the last published version." : "");
        $("pager").hidden = !item.version;
        if (item.version) {
            // Match the server's cell budget so the next offset never skips rows.
            const limit = $("limit");
            for (const option of limit.options) option.disabled = Number(option.value) * item.columns.length > 100000;
            if (limit.selectedOptions[0].disabled) limit.value = "100";
            await page(0);
        }
    }
    async function page(start) {
        const limit = Number($("limit").value);
        $("table").replaceChildren();
        $("range").textContent = "";
        $("back").disabled = $("next").disabled = $("page").disabled = true;
        const result = await read({id:selected.id, version:selected.version, offset:start, limit});
        previewData = result.data;
        const [headers, ...rows] = previewData;
        offset = result.offset;
        const total = result.total;
        const pages = Math.max(1, Math.ceil(total / limit));
        $("page").value = Math.floor(offset / limit) + 1;
        $("page").max = pages;
        $("pages").textContent = "of " + count(pages);
        $("page").disabled = pages === 1;
        $("back").disabled = offset === 0;
        $("next").disabled = offset + rows.length >= total;
        $("range").textContent = (rows.length ? count(offset + 1) + "–" + count(offset + rows.length) +
            " of " : "") + count(total) + " rows · " + headers.length + " columns";
        drawPage(firstColumn);
    }
    function drawPage(index) {
        if (!previewData.length) return;
        const [headers, ...rows] = previewData;
        firstColumn = moveColumns(headers.length, index);
        const lastColumn = firstColumn + BIColumns.width;
        const head = node("thead"), body = node("tbody");
        const heading = head.insertRow();
        for (const name of ["#", ...headers.slice(firstColumn, lastColumn)]) {
            const cell = node("th", name);
            cell.scope = "col";
            cell.title = name;
            heading.append(cell);
        }
        rows.forEach((row, i) => {
            const tr = body.insertRow();
            const index = node("th", count(offset + i + 1));
            index.scope = "row";
            tr.append(index);
            for (const value of row.slice(firstColumn, lastColumn)) {
                const td = node("td", value ?? "null", value == null ? "ds-null" : typeof value === "number" ? "ds-number" : "");
                if (typeof value === "string") td.title = value;
                tr.append(td);
            }
        });
        $("table").replaceChildren(head, body);
        $("table").parentElement.scrollTo(0, 0);
    }
    const go = number => run("Loading rows…", () => page(number * Number($("limit").value)));
    $("limit").onchange = () => go(0);
    $("back").onclick = () => go(Number($("page").value) - 2);
    $("next").onclick = () => go(Number($("page").value));
    $("page").onchange = () => {
        if ($("page").value && $("page").reportValidity()) go(Number($("page").value) - 1);
        else $("page").value = Math.floor(offset / Number($("limit").value)) + 1;
    };
    const path = () => selected.id + "/";
    async function replaceItem(item) {
        item.reports = byId(item.id)?.reports;
        items = [item, ...items.filter(other => other.id !== item.id)];
        $("search").value = "";
        await preview(item);
    }
    $("refresh").onclick = () => run("Refreshing dataset…", async () => {
        await replaceItem(await api(path() + "refresh/", {}));
    });
    $("delete").onclick = () => {
        if (!confirm("Delete “" + selected.name + "” and all its versions? Linked reports and dependent datasets may stop working.")) return;
        run("Deleting dataset…", async () => {
            await api(path(), {}, "DELETE");
            items = await list();
            await preview(items[0]);
            return "Dataset deleted.";
        });
    };
    $("report").onclick = () => {
        const item = selected;
        close();
        window.BIStudio.fromDataset(item);
    };

    // The editor keeps the source separate from its transformation rules, so
    // dropping a field never removes it from the next edit or refresh.
    const steps = ["source", "joins", "computed", "columns", "filters"];
    const datasetOptions = report => fromReport(report).map(i => [i.id, i.name + " · " + i.owner]);
    function reportOptions() {
        const reports = new Map();
        for (const item of reusable()) {
            for (const report of item.reports || []) reports.set(report.id, reportLabel(report));
        }
        return [["","All reusable datasets"], ...[...reports].sort((a,b) => a[1].localeCompare(b[1]))];
    }
    $("from-report").onchange = () => {
        const choices = datasetOptions($("from-report").value);
        const old = $("parent").value;
        options($("parent"), choices, choices.some(([id]) => id === old) ? old : undefined);
        sourceChanged();
    };
    function edit(seed = {}) {
        const source = seed.source || {};
        const rules = structuredClone(seed.rules || {});
        draft = {
            id:seed.id, version:seed.version, raw:source.data || seed.raw,
            names:[], joins:structuredClone(seed.joins || []), filters:rules.filters || [],
            computed:rules.computed || [], columns:new Map((rules.columns || []).map(c => [c.name, c]))
        };
        show("editor");
        $("editor-title").textContent = draft.id ? "Edit dataset" : "New dataset";
        $("input-name").value = seed.name || "";
        $("column-search").value = "";
        $("distinct").checked = !!rules.distinct;
        $("text").value = $("object").value = "";
        $("sql").value = source.sql || "";
        $("profile").selectedIndex = 0;
        if (source.profile) $("profile").value = source.profile;
        bindFields(Object.keys(source.binds || {}), source.binds || {});
        const choices = [];
        if (reusable().length) choices.push(["dataset","Saved dataset"]);
        if (author) {
            if (draft.raw) choices.push(["snapshot","Original rows"]);
            if ($("profile").options.length || source.kind === "oracle")
                choices.push(["object","Oracle table or view"],["oracle","Oracle SQL"]);
            choices.push(["matrix","Paste from spreadsheet"]);
        }
        const reportChoices = reportOptions();
        options($("from-report"), reportChoices);
        $("from-report").disabled = reportChoices.length < 2;
        options($("parent"), datasetOptions(), source.id);
        let kind = source.kind;
        if (kind === "matrix" || kind === "sample") kind = "snapshot";
        if (kind === "oracle") {
            const object = /^SELECT \* FROM "([A-Z][A-Z0-9_$#]*)"(?:\."([A-Z][A-Z0-9_$#]*)")?$/.exec(source.sql);
            if (object) {
                kind = "object";
                $("object").value = object.slice(1).filter(Boolean).join(".");
            }
        }
        options($("kind"), choices, kind);
        if (!$("kind").value) $("kind").selectedIndex = 0;
        sourceChanged();
        if (seed.raw?.length && kind === "oracle") setNames(seed.raw[0]);
        step("source");
        message("");
        requestAnimationFrame(() => $("input-name").focus());
    }
    $("new").onclick = $("start").onclick = () => {
        if (leave()) edit();
    };
    $("derive").onclick = () => edit({name:selected.name + " · Derived", source:{kind:"dataset", id:selected.id}});
    $("edit").onclick = () => run("Loading definition…", async () => {
        const definition = await api(path());
        if (!definition.mine) throw new Error("Only the dataset owner can edit its definition.");
        edit(definition);
    });
    $("cancel").onclick = () => {
        if (leave()) run("", () => preview(selected || items[0]));
    };
    $("editor").oninput = event => {
        if (event.target !== $("column-search") && event.target !== $("candidate")) dirty = true;
    };
    function bindFields(names, values) {
        $("binds").replaceChildren();
        for (const name of names) {
            const line = node("div", null, "ds-line");
            line.dataset.name = name;
            const saved = Object.hasOwn(values, name) ? values[name] : "";
            const val = input(name + " value", saved?.value ?? saved ?? "");
            const type = select(name + " type", [["text","Text"],["number","Number"],["date","Date"],["null","Null"]],
                saved === null ? "null" : saved?.type || (typeof saved === "number" ? "number" : "text"));
            type.onchange = () => {
                val.type = type.value === "date" ? "date" : "text";
                val.disabled = type.value === "null";
            };
            type.onchange();
            line.append(node("span", ":" + name), type, val);
            $("binds").append(line);
        }
    }
    function binds() {
        return Object.fromEntries([...$("binds").children].map(line => {
            const type = line.querySelector("select").value, value = line.querySelector("input").value;
            return [line.dataset.name, type === "null" ? null : type === "text" ? value : {type,value}];
        }));
    }
    $("detect").onclick = () => run("Checking SQL…", async () => {
        const {names} = await request(app.dataset.api + "binds/", {sql:$("sql").value});
        bindFields(names, binds());
        return names.length ? "Enter a value for each bind." : "This query has no bind variables.";
    });
    function sourceConfig() {
        const kind = $("kind").value;
        if (kind === "snapshot") return {kind:"matrix", data:draft.raw};
        if (kind === "dataset") return {kind, id:$("parent").value};
        if (kind === "matrix") {
            const lines = $("text").value.replace(/\n+$/, "");
            if (!lines) throw new Error("Paste cells with a header row.");
            return {kind, data:lines.split("\n").map(row => row.split("\t"))};
        }
        const profile = $("profile").value;
        if (kind === "object") return {kind, profile, object:$("object").value.trim()};
        return {kind, profile, sql:$("sql").value, binds:binds()};
    }
    function setNames(names) {
        draft.names = names;
        $("source-count").textContent = names.length ? names.length + " source columns" :
            "Load source headings to configure the preparation steps.";
        $("source-names").replaceChildren(...names.map(name => node("span", name)));
        summary();
    }
    function sourceChanged() {
        const kind = $("kind").value;
        for (const id of ["dataset","snapshot","matrix","oracle"])
            $("source-" + id).hidden = id !== (kind === "object" ? "oracle" : kind);
        $("object-field").hidden = kind !== "object";
        $("sql-field").hidden = kind !== "oracle";
        $("load").hidden = ["dataset","snapshot"].includes(kind);
        let names = [];
        if (kind === "snapshot") {
            names = draft.raw[0];
            $("snapshot").textContent = count(draft.raw.length - 1) + " original rows. Cleaning rules apply to these rows each time.";
        } else if (kind === "dataset") names = byId($("parent").value)?.columns || [];
        setNames(names);
    }
    $("source").oninput = sourceChanged;
    async function loadColumns() {
        const {columns} = await api("columns/", {source:sourceConfig()});
        setNames(columns);
    }
    $("load").onclick = () => run("Loading headings…", loadColumns);
    function merged(names, added) {
        // Same collision suffix policy as _distinct_headers on the server.
        const all = names.concat(added);
        const reserved = new Set(all.map(name => name.toLowerCase()));
        const seen = new Set();
        return all.map(name => {
            let label = name, i = 1;
            while (seen.has(label.toLowerCase())) {
                do { label = name + "_" + i++; } while (reserved.has(label.toLowerCase()));
            }
            seen.add(label.toLowerCase());
            return label;
        });
    }
    function joined(upto = draft.joins.length) {
        return draft.joins.slice(0, upto).reduce((names, row) =>
            merged(names, byId(row.id)?.columns || []), draft.names);
    }
    function headings(upto = draft.computed.length) {
        return joined().concat(draft.computed.slice(0, upto).map(c => c.name).filter(Boolean));
    }
    function summary() {
        const names = headings();
        const kept = names.filter(name => !draft.columns.get(name)?.drop).length;
        $("summary").textContent = names.length ?
            kept + " of " + names.length + " columns kept · " + draft.joins.length + " joins · " +
            draft.computed.length + " calculations · " + draft.filters.length + " filters" : "Choose a source to begin.";
        $("column-count").textContent = "Columns · " + kept + " kept";
    }
    function step(key) {
        draft.step = key;
        if (key!=="joins") BIModel.clear($("map"));
        for (const id of steps) $(id).hidden = key !== id;
        for (const tab of $("steps").children) tab.setAttribute("aria-pressed", String(tab.dataset.step === key));
        $("continue").hidden = key === "filters";
        const next = steps[steps.indexOf(key) + 1];
        if (next) $("continue").textContent = "Next · " + $("steps").querySelector('[data-step="' + next + '"]').textContent;
        if (key !== "source") drawRules();
        $("panels").scrollTop = 0;
        summary();
    }
    function navigate(key) {
        if (key === "source" || draft.names.length) {
            message("");
            step(key);
        } else run("Loading headings…", async () => {
            await loadColumns();
            step(key);
        });
    }
    for (const tab of $("steps").children) tab.onclick = () => navigate(tab.dataset.step);
    $("continue").onclick = () => navigate(steps[steps.indexOf(draft.step) + 1]);

    function input(label, value, change) {
        const field = node("input");
        field.value = value ?? "";
        field.setAttribute("aria-label", label);
        if (change) field.oninput = () => change(field.value);
        return field;
    }
    function select(label, choices, value, change) {
        const field = node("select");
        field.setAttribute("aria-label", label);
        options(field, choices, value);
        if (change) field.onchange = () => change(field.value);
        return field;
    }
    function label(text, field) {
        const el = node("label", text);
        el.append(field);
        return el;
    }
    function check(text, name, value, change) {
        const field = input(text + " " + name);
        field.type = "checkbox";
        field.checked = !!value;
        field.onchange = () => { change(field.checked); summary(); };
        const el = node("label", text, "bi-check");
        el.prepend(field);
        return el;
    }
    function mutate(fn) {
        dirty = true;
        fn();
        drawRules();
        summary();
    }
    function remove(records, index, title) {
        return button("×", () => mutate(() => records.splice(index, 1)), "Remove " + title + " " + (index + 1));
    }
    function drawRules() {
        if (draft.step === "joins") drawJoins();
        if (draft.step === "computed") drawComputed();
        if (draft.step === "columns") drawColumns();
        if (draft.step === "filters") drawFilters();
    }
    // Match the editor's field aliases to the column names used in the
    // server's ordered joins. Only the original right-hand name is saved.
    function relationshipTables() {
        const kind=$("kind").value;
        const title=kind==="dataset" ? byId($("parent").value)?.name : kind==="object" ? $("object").value :
            kind==="oracle" ? "Oracle query" : $("input-name").value || "Original rows";
        const tables=[{title:title || "Source",subtitle:"Source",columns:draft.names,aliases:draft.names}];
        function table(row,index,candidate) {
            const item=byId(row.id), columns=item?.columns || [], earlier=joined(index);
            const parent=tables.findIndex(t=>t.aliases.includes(row.left));
            const origin=tables[parent];
            tables.push({
                title:item?.name || "Unavailable dataset", subtitle:candidate ? "Suggested dataset" : "Join "+(index+1),
                columns, aliases:merged(earlier,columns).slice(earlier.length), type:row.type,
                parent:Math.max(0,parent), left:origin?.columns[origin.aliases.indexOf(row.left)], right:row.right, candidate
            });
        }
        draft.joins.forEach((row,index)=>table(row,index,false));
        const choice=byId($("candidate").value);
        if (!draft.joins.length && choice) table({id:choice.id},0,true);
        return tables;
    }
    function focusJoin(index) {
        const field=$("join-rows").children[index]?.querySelector('[aria-label="Join type"]');
        field?.focus({preventScroll:true});
        field?.scrollIntoView({block:"nearest"});
    }
    function drawMap() {
        BIModel.draw($("map"),relationshipTables(),$("join-hint"),(left,right)=>{
            const keys={left:left.alias,right:right.name};
            const row=draft.joins[right.index-1];
            if (row) mutate(()=>Object.assign(row,keys));
            else addJoin(byId($("candidate").value),keys);
            focusJoin(right.index-1);
        },(index,candidate)=>{
            if (candidate) addJoin(byId($("candidate").value));
            focusJoin(index);
        });
    }
    function defaultKeys(item,index) {
        const left=joined(index);
        const right=item.columns.find(c=>left.includes(c));
        // Unrelated fields require an explicit choice before saving.
        return {left:right || "",right:right || ""};
    }
    function addJoin(item,keys=defaultKeys(item,draft.joins.length)) {
        mutate(()=>draft.joins.push({id:item.id,type:"left",...keys}));
    }
    function keySelect(label,names,value,change) {
        return select(label,[["","Choose a column"], ...names],names.includes(value)?value:"",key=>{
            change(key);
            drawMap();
        });
    }
    function drawJoins() {
        $("join-rows").replaceChildren();
        const reports = reportOptions();
        const choices=reusable(), names=joined();
        const previous=$("candidate").value;
        const free=choices.filter(item=>($("kind").value!=="dataset" || item.id!==$("parent").value)
            && !draft.joins.some(row=>row.id===item.id));
        const suggested=free.find(item=>item.id===previous) ||
            free.find(item=>item.columns.some(c=>names.includes(c))) || free[0] || choices[0];
        options($("candidate"),datasetOptions(),suggested?.id);
        const full=draft.joins.length>=4;
        $("candidate-label").hidden=!choices.length || full;
        $("add-join").disabled=!choices.length || full;
        $("add-join").textContent=full?"4 of 4 joins":"+ Add join";
        $("join-help").hidden=!choices.length;
        drawMap();
        draft.joins.forEach((row, index) => {
            const line = node("div", null, "ds-line");
            const right = byId(row.id)?.columns || [];
            const report = joinReports.get(row) || "";
            function chooseDataset(item) {
                Object.assign(row,{id:item.id},defaultKeys(item,index));
            }
            const finder = select("Joined report", reports, report, value => mutate(() => {
                joinReports.set(row, value);
                const choices = fromReport(value);
                if (!choices.some(i => i.id === row.id)) chooseDataset(choices[0]);
            }));
            finder.disabled = reports.length < 2;
            line.append(
                label((index+1)+" · From report", finder),
                label("Dataset", select("Joined dataset", datasetOptions(report), row.id,
                    id => mutate(() => chooseDataset(byId(id))))),
                label("Join type", select("Join type", [["left","Left"],["inner","Inner"]], row.type || "inner", type => {
                    row.type=type;
                    drawMap();
                })),
                label("Left key", keySelect("Left key", joined(index), row.left, key => row.left = key)),
                label("Right key", keySelect("Right key", right, row.right, key => row.right = key)),
                remove(draft.joins, index, "join")
            );
            $("join-rows").append(line);
        });
    }
    $("candidate").onchange = drawMap;
    $("add-join").onclick = () => {
        addJoin(byId($("candidate").value));
        focusJoin(draft.joins.length-1);
    };
    function drawComputed() {
        $("computed-rows").replaceChildren();
        $("add-computed").disabled = draft.computed.length >= 20;
        draft.computed.forEach((row, index) => {
            const line = node("div", null, "ds-line");
            const names = headings(index), literal = Object.hasOwn(row, "value");
            const operators = [["+","Add"],["-","Subtract"],["*","Multiply"],["/","Divide"],["concat","Combine text"]];
            const field = input("Calculated column name", row.name, value => row.name = value.trim());
            field.maxLength = 256;
            field.onchange = () => {
                // Keep the active row intact when the user tabs into the operands.
                for (let k = index + 1; k < draft.computed.length; k++) {
                    const next = $("computed-rows").children[k];
                    const columns = headings(k);
                    options(next.querySelector('[aria-label="Left column"]'), columns, draft.computed[k].left);
                    const right = next.querySelector('[aria-label="Right column"]');
                    if (right) options(right, columns, draft.computed[k].right);
                }
                summary();
            };
            line.append(
                label("New column", field),
                label("Left column", select("Left column", names, row.left, name => row.left = name)),
                label("Operation", select("Operation", operators, row.op, op => row.op = op)),
                label("Use", select("Right operand", [["column","Column"],["value","Constant"]], literal ? "value" : "column",
                    type => mutate(() => {
                        if (type === "value") { delete row.right; row.value = ""; }
                        else { delete row.value; row.right = names[0]; }
                    }))),
                literal ? label("Constant", input("Constant", row.value, value => row.value = value)) :
                    label("Right column", select("Right column", names, row.right, name => row.right = name)),
                remove(draft.computed, index, "calculation")
            );
            $("computed-rows").append(line);
        });
    }
    $("add-computed").onclick = () => mutate(() => {
        const names = headings();
        draft.computed.push({name:"", left:names[0], op:"+", right:names[1] || names[0]});
    });
    const editColumns = BIColumns.editor($("column-actions"), $("column-search"), drawColumnRows, (matches, drop) => {
        dirty = true;
        for (const name of matches) {
            const spec = draft.columns.get(name) || {name};
            spec.drop = drop;
            draft.columns.set(name, spec);
        }
        for (const line of $("column-rows").querySelectorAll(".ds-line")) line.querySelector("input").checked = !drop;
        summary();
    });
    function drawColumns() {
        editColumns(headings());
    }
    function drawColumnRows(names) {
        $("column-rows").replaceChildren();
        for (const name of names) {
            const spec = draft.columns.get(name) || {name};
            draft.columns.set(name, spec);
            const line = node("div", null, "ds-line");
            const rename = input("Rename " + name, spec.rename, value => spec.rename = value.trim());
            rename.placeholder = "Rename";
            rename.maxLength = 256;
            line.append(
                check(name, "included", !spec.drop, checked => spec.drop = !checked),
                rename,
                select("Type of " + name, [["keep","Original type"],["number","Number"],["text","Text"],["date","Date"]],
                    spec.type || "keep", type => spec.type = type),
                check("Trim", name, spec.trim, checked => spec.trim = checked)
            );
            $("column-rows").append(line);
        }
        if (!$("column-rows").childElementCount) $("column-rows").append(node("small", "No matching columns."));
    }
    function drawFilters() {
        $("filter-rows").replaceChildren();
        $("add-filter").disabled = draft.filters.length >= 100;
        const ops = [["eq","Equals"],["ne","Excludes"],["contains","Contains"],["gt","Above"],["lt","Below"],["not_empty","Not empty"]];
        draft.filters.forEach((row, index) => {
            const line = node("div", null, "ds-line");
            const value = input("Dataset filter value", row.value, val => row.value = val);
            value.disabled = row.op === "not_empty";
            line.append(
                label("Column", select("Dataset filter column", headings(), row.column, name => row.column = name)),
                label("Comparison", select("Dataset comparison", ops, row.op, op => {
                    row.op = op;
                    value.disabled = op === "not_empty";
                })),
                label("Value", value), remove(draft.filters, index, "filter")
            );
            $("filter-rows").append(line);
        });
    }
    $("add-filter").onclick = () => mutate(() => draft.filters.push({column:headings()[0], op:"eq", value:""}));
    function configuration() {
        const name = $("input-name").value.trim();
        if (!name) throw new Error("Enter a dataset name.");
        const names = headings();
        if (joined().length > 2000) throw new Error("Use up to 2,000 columns across joined sources. Narrow a source first.");
        draft.joins.forEach((j, i) => {
            if (!joined(i).includes(j.left) || !byId(j.id)?.columns.includes(j.right))
                throw new Error("Check the keys in join " + (i + 1) + ".");
        });
        draft.computed.forEach((c, i) => {
            const available = headings(i);
            if (!c.name || available.some(n => n.toLowerCase() === c.name.toLowerCase()))
                throw new Error("Give calculation " + (i + 1) + " a unique column name.");
            if (!available.includes(c.left) || ("right" in c && !available.includes(c.right)))
                throw new Error("Choose existing columns in calculation " + (i + 1) + ".");
        });
        if (draft.filters.some(filter => !names.includes(filter.column))) throw new Error("Check the filter columns.");
        const columns = names.map(n => draft.columns.get(n)).filter(c => c && (c.trim || c.rename || c.drop || (c.type && c.type !== "keep")));
        const kept = names.length - columns.filter(c => c.drop).length;
        if (names.length && !kept) throw new Error("Keep at least one column.");
        if (kept > BIFormulaEngine.maxColumns) throw new Error("Keep up to 1,000 columns. Open Columns to drop the ones you don't need.");
        const rules = {columns, filters:draft.filters, computed:draft.computed, distinct:$("distinct").checked};
        return {name, source:sourceConfig(), version:draft.version, rules, joins:draft.joins};
    }
    $("save").onclick = () => run("Saving dataset…", async () => {
        if (!draft.names.length && (draft.joins.length || draft.columns.size || draft.filters.length || draft.computed.length))
            await loadColumns();
        const item = await api(draft.id ? draft.id + "/" : "", configuration());
        await replaceItem(item);
        return pending(item) ? "Saved and queued for preparation." : "Dataset saved.";
    });

    // Access applies to the published result. A shared recipient never needs
    // the underlying source definition, Oracle binds or excluded columns.
    function resetGrant(grant = {}) {
        $("principal").value = grant.group ? "group" : "username";
        $("principal").onchange();
        $("recipient").value = grant.username || grant.group || "";
        $("permission").value = grant.reuse ? "reuse" : "view";
        options($("grant-col"), [["","All rows"], ...selected.columns], grant.column || "");
        $("grant-value").value = grant.value ?? "";
        $("grant-col").onchange();
        dirty = false;
    }
    $("principal").onchange = () => {
        $("recipient-label").textContent = $("principal").value === "group" ? "Group name" : "BI username";
    };
    $("grant-col").onchange = () => $("match").hidden = !$("grant-col").value;
    $("grant").oninput = () => { dirty = true; };
    function drawGrants(grants) {
        resetGrant();
        $("grants").replaceChildren();
        if (!grants.length) $("grants").append(node("p", "Only you have access."));
        for (const grant of grants) {
            const recipient = grant.username || grant.group;
            const row = node("div", null, "ds-row");
            const name = node("strong", (grant.group ? "Group · " : "") + recipient, "ds-grow");
            const scope = grant.column ? grant.column + " = " + grant.value : "All rows";
            name.append(node("small", scope + " · " + (grant.reuse ? "Build reports and datasets" : "Preview only")));
            const edit = button("Edit", () => {
                if (!leave()) return;
                resetGrant(grant);
                $("recipient").focus();
            }, "Edit access for " + recipient);
            const remove = button("Remove", () => {
                if (!leave() || !confirm("Remove access for “" + recipient + "”?")) return;
                run("Removing access…", async () => {
                    drawGrants((await api(path() + "access/", grant, "DELETE")).grants);
                    return "Access removed.";
                });
            }, "Remove access for " + recipient);
            row.append(name, edit, remove);
            $("grants").append(row);
        }
    }
    $("access").onclick = () => run("Checking access…", async () => {
        const {grants} = await api(path() + "access/");
        show("sharing");
        $("sharing-title").textContent = "Dataset access · " + selected.name;
        drawGrants(grants);
    });
    $("grant").onsubmit = event => {
        event.preventDefault();
        const column = $("grant-col").value;
        const config = {[$("principal").value]:$("recipient").value.trim(), column,
            value:column ? $("grant-value").value : "", reuse:$("permission").value === "reuse"};
        run("Updating access…", async () => {
            drawGrants((await api(path() + "access/", config)).grants);
            return "Access updated.";
        });
    };
    $("done").onclick = () => { if (leave()) run("", () => preview(selected)); };
    window.BIDatasets = {open, list, read};
})();
