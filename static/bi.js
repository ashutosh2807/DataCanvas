(() => {
    "use strict";
    const $ = id => document.getElementById("bi-" + id);
    const app = $("app");
    const author = app.dataset.author === "1";
    const sample = JSON.parse($("sample").textContent);
    const csrf = app.querySelector("[name=csrfmiddlewaretoken]").value;
    const base = app.dataset.api;
    const compact = matchMedia("(max-width:1080px)");
    const queryForm = $("prepare");
    const layerButtons = [...$("layers").querySelectorAll("button")];
    const status = $("status");
    let current, reports = [], layer, pageReady, sheetReady, raw;
    let sourceDirty, rulesDirty, refreshed, dirty, busy, timer;

    function el(tag, text, attrs = {}) {
        const node = document.createElement(tag);
        if (text != null) node.textContent = text;
        for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
        return node;
    }
    function select(items, value, label) {
        const node = el("select", null, {"aria-label":label});
        for (const [id, name] of items) node.add(new Option(name, id));
        if (value != null) node.value = value;
        return node;
    }
    function box(text, checked) {
        const label = el("label", text, {class:"bi-check"});
        const input = el("input", null, {type:"checkbox"});
        input.checked = !!checked;
        label.prepend(input);
        return label;
    }
    function notice(text, kind = "") {
        clearTimeout(timer);
        status.className = kind;
        status.firstElementChild.textContent = text;
        status.hidden = !text;
        if (!kind) timer = setTimeout(() => status.hidden = true, 3600);
    }
    status.lastElementChild.onclick = () => status.hidden = true;
    async function task(message, action) {
        if (busy) return;
        busy = true;
        const dialog = app.querySelector("dialog[open]");
        const errorBox = dialog?.querySelector(".bi-error");
        if (errorBox) errorBox.textContent = "";
        if (message) notice(message, "bi-busy");
        if (dialog) dialog.inert = true;
        app.querySelector(".bi-toolbar").inert = true;
        $("inputs").inert = true;
        $("window").inert = true;
        app.querySelector(".bi-layout").inert = true;
        try {
            await action();
        } catch (error) {
            if (errorBox && dialog.open) errorBox.textContent = error.message;
            else notice(error.message, "bi-failure");
        } finally {
            if (status.classList.contains("bi-busy")) notice("");
            app.querySelector(".bi-toolbar").inert = false;
            $("inputs").inert = false;
            $("window").inert = false;
            app.querySelector(".bi-layout").inert = false;
            if (dialog) dialog.inert = false;
            busy = false;
        }
    }
    async function api(path, body, method = body ? "POST" : "GET", binary = false) {
        const response = await fetch(base + path, {
            method, credentials:"same-origin", headers:{"Content-Type":"application/json","X-CSRFToken":csrf},
            body:body ? JSON.stringify(body) : undefined
        });
        if (binary && response.ok) return response.blob();
        let data;
        try { data = await response.json(); }
        catch { throw new Error("The server could not complete this request. Check your session and try again."); }
        if (!response.ok) throw new Error(data.error || "Could not complete this action.");
        return data;
    }
    const path = () => "reports/" + current.id + "/";
    const browsing = () => current?.batches?.some(entry=>entry.batch>1);
    const batchSelection = () => current.batches?.find(entry=>entry.key===$("block").value);
    const selectedWindows = () => Object.fromEntries((current.batches||[]).map(({key,batch,version})=>[key,{batch,version}]));
    const batchCount = entry => Math.ceil((entry.total-entry.start)/entry.limit);
    function batchControls(key) {
        const entries=current.batches||[];
        $("pdf-label").textContent = entries.length ? "PDF · Current batches" : "PDF · Full report";
        $("window").hidden=!entries.length;
        if(!entries.length) return;
        $("block").replaceChildren(...entries.map(entry=>new Option(entry.title,entry.key)));
        if(entries.some(item=>item.key===key)) $("block").value=key;
        const entry=batchSelection(), start=entry.start+(entry.batch-1)*entry.limit;
        $("window-range").textContent=(start+1).toLocaleString()+"–"+Math.min(start+entry.limit,entry.total).toLocaleString()
            +" of "+entry.total.toLocaleString()+" rows";
        $("window-index").value=entry.batch;
        $("window-index").max=batchCount(entry);
        $("window-pages").textContent="of "+batchCount(entry).toLocaleString();
        $("window-back").disabled=entry.batch===1;
        $("window-next").disabled=entry.batch===batchCount(entry);
        $("window-reset").hidden=!browsing();
        $("window-note").textContent=browsing() ? "Read only · Downloads use the current batches" :
            "Downloads use the current batches";
    }
    function changeBatch(number) {
        const target=batchSelection(), key=target.key, windows=selectedWindows();
        $("window-index").value=target.batch;
        if(number===0) Object.values(windows).forEach(value=>value.batch=1);
        else if(Number.isInteger(number) && number>=1 && number<=batchCount(target)) windows[key].batch=number;
        else return;
        return task("Reading batch…",async()=>{
            if(sheetReady) BIBooks.finish();
            if(dirty) throw new Error("Save or discard your edits before browsing other batches.");
            const data=await api(path()+"batch/", {windows,...runContext(),revision:current.revision,version:current.past,
                view:current.view?.id,viewRevision:current.view?.revision,snapshotTag:current.snapshotTag});
            display(data,layer,key);
            if(layer==="sheet" && target.sheet!=null) BIBooks.switchTo(target.sheet);
        });
    }
    $("window-back").onclick=()=>changeBatch(batchSelection().batch-1);
    $("window-next").onclick=()=>changeBatch(batchSelection().batch+1);
    $("window-reset").onclick=()=>changeBatch(0);
    $("window-index").onchange=()=>changeBatch($("window-index").valueAsNumber);
    $("block").onchange=()=>{
        batchControls($("block").value);
        if(layer==="sheet") BIBooks.switchTo(batchSelection().sheet);
        if(layer==="data") renderTable($("block").value);
        else $("data-table").value=$("block").value;
    };
    const editable = () => !current.past && !browsing() && (current.mine || !!current.view);
    function mark() {
        dirty = true;
        $("state").textContent = "Unsaved changes";
    }
    function confirmLeave() {
        if (sheetReady) BIBooks.finish();
        return !dirty || confirm("Discard unsaved changes?");
    }
    addEventListener("beforeunload", e => {
        if (dirty) { e.preventDefault(); e.returnValue = ""; }
    });
    function library(open) {
        $("library").hidden = !open;
        $("toggle").setAttribute("aria-expanded", String(open));
        resize();
    }
    $("toggle").onclick = () => library($("library").hidden);
    let libraryBeforeFocus;
    function focusMode(enabled) {
        if (enabled) libraryBeforeFocus = !$("library").hidden;
        document.body.classList.toggle("bi-focus", enabled);
        $("focus").setAttribute("aria-pressed",String(enabled));
        $("focus").title = enabled ? "Exit focus mode (Esc)" : "Focus mode";
        library(!enabled && libraryBeforeFocus && !compact.matches);
    }
    $("focus").onclick = () => focusMode(!document.body.classList.contains("bi-focus"));
    document.addEventListener("keydown",event=>{
        if (event.key!=="Escape" || event.defaultPrevented || document.querySelector("dialog[open]")) return;
        if ($("export").open) $("export").open=false;
        else if (document.body.classList.contains("bi-focus")) focusMode(false);
    });
    compact.addEventListener("change", () => library(!compact.matches && !document.body.classList.contains("bi-focus")));
    library(!compact.matches);
    function listReports() {
        const term = $("search").value.toLowerCase();
        const entries = reports.filter(r => (r.name + " " + r.owner).toLowerCase().includes(term));
        $("list").replaceChildren();
        for (const mine of [true,false]) {
            const items = entries.filter(item => item.mine === mine);
            if (items.length) $("list").append(el("h3", mine ? "My reports" : "Shared with me"));
            for (const item of items) {
                const button = el("button", null, {"aria-current": String(item.id === current?.id), title:item.name});
                button.append(el("span",item.name), el("small", (mine ? "" : item.owner + " · ") +
                    new Date(item.updated).toLocaleDateString(undefined,{month:"short",day:"numeric",year:"numeric"})));
                button.onclick = () => openReport(item.id);
                $("list").append(button);
            }
        }
        if (!entries.length) $("list").append(el("small",term ? "No matching reports." : "No saved reports yet."));
    }
    $("search").oninput = listReports;
    function resize() {
        requestAnimationFrame(() => {
            if (layer === "sheet" && sheetReady) BIBooks.resize();
            if (layer === "page" && pageReady) BIPage.resize();
        });
    }
    function loadSheet(data, sheet) {
        BIBooks.load(data, sheet, editable(), () => {
            pageReady = false;
            mark();
        },current.book);
        sheetReady = true;
        pageReady = false;
    }
    let chartSheet = 0;
    $("sheet").addEventListener("bi-trace-source",event=>{
        if(current && (!current.layers || current.layers==="all")) {
            showLayer("data");
            renderTable(event.detail.key);
        }
    });
    $("sheet").addEventListener("bi-sheet-switch",event=>{
        const removed=event.detail.removed;
        if(current && event.detail.before) {
            const {before,after}=event.detail;
            const specs=current.source?.parameters;
            if(specs) {
                for(const spec of specs) if(spec.block!=null) {
                    const old=before.find(b=>b.key===spec.block);
                    const updated=old && after.find(b=>b.bindingId===old.bindingId);
                    spec.block=updated?.key ?? "removed";
                }
                if(specs.some(s=>s.block==="removed")) {
                    current.source.parameters=specs.filter(s=>s.block!=="removed");
                    notice("A table used by a parameter was removed. Review the mappings in Data before saving.");
                }
            }
            if(removed==null) {
                const layout=current.page?.print;
                const changed=event.detail.renamed && BIReportCell.rename(layout,event.detail.renamed);
                if(BIBindings.sync(layout,after) || changed) setupPrint();
            }
        }
        if(removed==null || !current) return;
        if(chartSheet===removed) {
            chartSheet=0;
            current.page={print:current.page?.print};
        } else if(chartSheet>removed) chartSheet--;
        const layout=current.page?.print;
        let missing=!!event.detail.renamed && BIReportCell.rename(layout,event.detail.renamed);
        if(layout?.layout==="design" && layout.sections) {
            layout.sections=layout.sections.filter(section=>section.sheet!==removed);
        }
        for (const binding of [...(layout?.sections||[]),...(layout?.items||[])]) {
            if(binding.manual) continue;
            if(binding.sheet===removed) {
                // A deleted tab must never silently link to its successor.
                binding.sheet=-1;
                missing=true;
            } else if(binding.sheet>removed) binding.sheet--;
        }
        if(missing) notice("A printed range used the deleted sheet. Reassign it in Report before saving.","bi-failure");
        if(event.detail.after) BIBindings.sync(layout,event.detail.after);
        setupPrint();
    });
    const chartSource=el("select",null,{"aria-label":"Chart worksheet",class:"bp-source"});
    $("page").querySelector(".bp-bar").prepend(chartSource);
    chartSource.onchange=()=>{
        chartSheet=Number(chartSource.value);
        current.page={print:current.page?.print};
        pageReady=false;
        ensurePage();
        mark();
    };
    function ensurePage() {
        if (pageReady) return resize();
        const names=BIBooks.names();
        chartSheet=Math.min(chartSheet,names.length-1);
        chartSource.replaceChildren(...names.map((n,i)=>new Option(n,i)));
        chartSource.value=chartSheet;
        BIPage.load(BIBooks.values(chartSheet), current.page, editable(), state => {
            current.page = {...state,print:current.page?.print};
            mark();
        },true);
        current.page = {...BIPage.state(),print:current.page?.print};
        pageReady = true;
        resize();
    }
    function runContext() {
        return {parameterValues:current.parameterValues, parameterRun:current.parameterRun};
    }
    function printPayload(previewLayout) {
        if(BIPeriod.active()) return BIPeriod.payload();
        const body={...runContext(),id:current.id,revision:current.revision,view:current.view?.id,version:current.past,
            viewRevision:current.view?.revision,snapshotTag:current.snapshotTag};
        if(current.batches?.length) body.windows=selectedWindows();
        if (!current.id || (dirty || previewLayout) && editable()) {
            body.draft={name:$("name").value || current.name,print:previewLayout || current.page?.print || {},limited:BIBooks.limited(),
                sheetNames:BIBooks.names(),datasetRefs:BIBooks.bindings().filter(b=>b.kind==="table" && b.datasetId && !b.error)
                    .map(({title,sheet})=>({title,sheet})),
                parameters:current.parameters,parameterLabels:BIParameters.labels(),matrices:BIBooks.all().map(s=>s.values)};
        }
        return body;
    }
    function setupPrint() {
        BIPrint.load(current.page?.print,{edit:editable(),payload:printPayload,charts:ensurePage,switchLayer:showLayer}, layout=>{
            current.page={...current.page,print:layout};
            mark();
        });
    }
    function showLayer(next) {
        if (sheetReady && !BIBooks.finish()) return;
        const fromData = layer==="data";
        if (current.layers === "page" || current.layers === "sheet") next=current.layers;
        if (next==="design" && !editable()) next="page";
        if ((layer==="design" || layer==="page") && next!=="page" && next!=="design") BIPrint.suspend();
        layer = next;
        BIPeriod.layer(next);
        app.dataset.mode=next;
        $("mode").hidden=false;
        $("mode").textContent={data:"Data",sheet:"Workbook",design:"Design",page:"Preview"}[next];
        $("output").hidden=next!=="page" && next!=="design";
        for (const button of layerButtons) {
            const id = button.dataset.layer;
            if(id==="data" || id==="sheet") $(id).hidden = next !== id;
            button.hidden = (id==="design" && !editable()) || (!!current.layers && current.layers!=="all" && current.layers!==id);
            button.disabled = id !== "data" && !sheetReady && current.layers!=="page";
            button.setAttribute("aria-pressed", String(id === next));
        }
        BIBindings.show(next==="design");
        if(next==="page" || next==="design") BIPrint.open(next==="design");
        if(next==="data") renderTable();
        if(next==="sheet" && fromData && sheetReady) {
            const tab = BIBooks.linkedTables()[Number($("data-table").value)]?.index;
            if(tab!=null && tab!==BIBooks.activeIndex()) BIBooks.switchTo(tab);
        }
        resize();
    }
    for (const button of layerButtons) button.onclick = () => showLayer(button.dataset.layer);
    $("continue").onclick = () => showLayer("sheet");

    function display(report, next = "page", blockKey) {
        current = report;
        BIParameters.show(report,report.mine && editable());
        BIPeriod.load(report,api,()=>dirty);
        batchControls(blockKey);
        chartSheet = report.book?.dashboardSheet || 0;
        raw = report.source?.kind === "sample" ? sample : null;
        dirty = sourceDirty = rulesDirty = refreshed = pageReady = sheetReady = false;
        $("data-editor").setAttribute("aria-expanded","true");
        $("start").hidden = !!report;
        app.querySelector(".bi-document").hidden = app.querySelector(".bi-actions").hidden = $("layers").hidden = !report;
        const url = new URL(location.href);
        if (report.id) url.searchParams.set("report", report.id);
        else url.searchParams.delete("report");
        history.replaceState(null, "", url);
        if (compact.matches) library(false);
        listReports();
        $("name").value = report.view?.name || report.name;
        $("name").readOnly = !editable();
        $("name").setAttribute("aria-label", report.view ? "View name" : "Report name");
        $("state").textContent = !report.id ? (raw ? "Example · Unsaved" : "New report") :
            report.mine ? "Saved · v" + report.revision : "By " + report.owner;
        $("save").hidden = !editable();
        $("save").textContent = report.mine ? "Save report" : "Save view";
        $("history").hidden=!report.id || !report.history;
        if (report.past) $("state").textContent="Viewing v"+report.past;
        $("new-view").hidden = report.mine || !report.customize || browsing();
        $("share").hidden = !report.mine || !report.id || !!report.past;
        if(report.layers==="sheet") report.page={};
        for (const b of $("export").querySelectorAll("button")) {
            const excel=b.dataset.export.startsWith("xlsx");
            b.hidden=report.layers==="sheet" ? !excel : report.layers==="page" && excel;
        }
        $("export").hidden = !report.download || (!report.data && report.layers!=="page");
        $("remove").hidden = !report.id || !editable();
        $("reopen").hidden = !report.id;
        $("views").hidden = !report.views?.length;
        $("views").replaceChildren(new Option("Original report",""));
        for (const view of report.views || []) $("views").add(new Option(view.name,view.id));
        $("views").value = report.view?.id || "";
        queryForm.hidden = !report.mine || !author || !editable() || report.source?.kind==="dataset";
        $("sql").value = report.source?.sql || "";
        $("sql").scrollLeft=$("sql").scrollTop=0;
        $("sql").dispatchEvent(new Event("input"));
        $("profile").selectedIndex = 0;
        if (report.source?.profile) $("profile").value = report.source.profile;
        const binds = report.source?.binds || {};
        bindFields(Object.keys(binds),binds,report.source?.parameters || []);
        drawRules(raw?.[0] || report.rules?.columns?.map(col => col.name) || report.data?.[0],report.rules);
        if (report.data) loadSheet(report.data, report.sheet);
        setupPrint();
        // Drop the previous report's grid immediately. Only build rows and
        // column statistics if the user actually opens the Data layer.
        BIData.clear();
        $("data-table").replaceChildren();
        layer=null;
        showLayer(report.data ? next : "data");
        if (report.warning) notice(report.warning,"bi-failure");
    }
    function openReport(id, view = "", next = "page") {
        if (!confirmLeave()) {
            $("views").value = current.view?.id || "";
            return;
        }
        return task("Opening report…", async () => {
            const url = "reports/" + id + "/" + (view ? "?view=" + encodeURIComponent(view) : "");
            display(await api(url),next);
        });
    }
    $("reopen").onclick = () => openReport(current.id, current.view?.id, layer);
    $("views").onchange = () => openReport(current.id,$("views").value,layer);
    $("name").oninput = mark;
    function draft(demo) {
        const report = {mine:true, name:demo ? "Regional performance" : "Untitled report",
            download:true, customize:true, sheet:{}, page:{}, rules:{}};
        if (demo) {
            report.source = {kind:"sample"};
            report.data = sample;
            report.sheet = {cells:{D1:"Profit"},styles:{D1:{bold:true}}};
            for (let i = 2; i <= sample.length; i++) {
                report.sheet.cells["D"+i] = "=B" + i + "-C" + i;
                report.sheet.styles["D"+i] = {format:"number",bold:true};
            }
        }
        display(report);
        refreshed = demo;
    }
    if (author) {
        function example(kind,question) {
            if (!confirmLeave() || !confirm(question)) return;
            task("Creating example…", async () => {
                const report = await api("example/", {example:kind});
                layer = "page";
                saved(report);
                if(kind==="daily") notice("Choose Date range to run December, or Design → Format table to change the colors.");
            });
        }
        $("treasury").onclick=()=>example("treasury","Create a private Treasury operations report and two editable sample datasets?");
        $("daily-example").onclick=()=>example("daily","Create a private report and an editable sample dataset for December 2026?");
        $("example").onclick = () => { if (confirmLeave()) draft(true); };
        $("new").onclick = () => {
            if (confirmLeave()) { draft(false); $("name").select(); }
        };
    }
    $("sources").onclick = () => BIDatasets.open();
    function transformSource(linked,tab) {
        if (linked) return BIDatasets.open(null,{id:linked.id,tab});
        const source = $("sql").value.trim() ? {kind:"oracle",profile:$("profile").value,sql:$("sql").value,binds:bindValues()} : current.source;
        BIDatasets.open({name:$("name").value,source,raw:sourceDirty ? null : raw,rules:readRules()},{tab});
    }
    $("make-dataset").onclick = () => transformSource(null);
    window.BIStudio = {
        fromDataset(item) {
            if (!confirmLeave()) return;
            return task("Adding dataset…",async()=>{
                const report = {mine:true,name:item.name,source:{kind:"dataset"},download:true,customize:true,
                    sheet:{},page:{},rules:{},data:[[""]]};
                display(report,"sheet");
                await BIBooks.addDataset(item);
                current.page.print={sections:BIBooks.reportTables()};
                setupPrint();
                refreshed=true;
                mark();
                notice("Dataset linked. Add tables on this sheet or open Design to set your layout.");
            });
        }
    };
    function noReports() {
        BIParameters.show(null,false);
        $("window").hidden=true;
        $("mode").hidden=true;
        dirty = false;
        current = null;
        if (!author) {
            $("start").hidden=false;
            app.querySelector(".bi-document").hidden=app.querySelector(".bi-actions").hidden=$("layers").hidden=true;
            for(const id of ["data","sheet","output"]) $(id).hidden=true;
            listReports();
        }
        if (author) return draft(true);
        $("start-message").textContent = "Reports shared with your BI account will appear here.";
        if (compact.matches) library(true);
    }
    async function reloadList() {
        reports = (await api("reports/")).reports;
        listReports();
    }

    // Data preparation. Only the owner receives source or cleaning controls.
    const sourceChange = () => { sourceDirty = true; mark(); };
    const rulesChange = () => { rulesDirty = true; mark(); };
    $("profile").onchange = sourceChange;
    $("sql").oninput = e => { if (e.isTrusted) sourceChange(); };
    $("binds").oninput = e => e.target.matches("[type=checkbox],.bi-bind-alias") ? mark() : sourceChange();
    $("rules").oninput = event => { if (event.target !== $("column-search")) rulesChange(); };
    $("drive").onclick = () => QueryCanvasDrive.show({
        mode:"open",kind:"sql",onOpen(file) {
            $("sql").value = file.content;
            $("sql").dispatchEvent(new Event("input"));
            sourceChange();
        }
    });
    function bindFields(names, previous, definitions) {
        const exposed=new Set(definitions.filter(s=>!s.column).map(s=>s.name));
        $("binds").replaceChildren();
        $("bind-help").hidden=!names.length;
        for (const name of names) {
            const line = el("div",null,{class:"bi-bind"});
            line.dataset.name = name;
            const saved = Object.hasOwn(previous,name) ? previous[name] : "";
            const guessed=!Object.hasOwn(previous,name) && /repdt|date/i.test(name) ? "date" : "text";
            const type = select([["text","Text"],["number","Number"],["date","Date"],["datetime","Date and time"],["null","Null"]],
                saved === null ? "null" : saved?.type || (typeof saved === "number" ? "number" : guessed), name+" type");
            const input = el("input",null,{"aria-label":name+" value",placeholder:"Default value"});
            const publish=box("Report input",exposed.has(name.toLowerCase()));
            const checkbox=publish.querySelector("input");
            checkbox.setAttribute("aria-label","Use :"+name+" as a report parameter");
            const caption=el("label","Display name",{class:"bi-bind-caption"});
            const alias=el("input",null,{class:"bi-bind-alias",type:"text",maxlength:80,
                placeholder:BIParameters.suggestedName(name),"aria-label":"Display name for :"+name});
            alias.value=definitions.find(s=>s.name===name.toLowerCase())?.alias || "";
            caption.append(alias);
            checkbox.onchange=()=>caption.hidden=!checkbox.checked;
            type.onchange = () => {
                input.type = type.value==="datetime" ? "datetime-local" : type.value==="date" ? "date" : "text";
                if(type.value==="datetime") input.step=1;
                input.disabled = type.value === "null";
                checkbox.disabled=input.disabled;
                if(input.disabled) checkbox.checked=false;
                checkbox.onchange();
            };
            type.onchange();
            input.value = saved?.value ?? saved ?? "";
            line.append(el("span",":"+name),type,input,publish,caption);
            $("binds").append(line);
        }
    }
    function bindValues() {
        return Object.fromEntries([...$("binds").children].map(line => {
            const type = line.querySelector("select").value, value = line.querySelector("input").value;
            return [line.dataset.name, type === "null" ? null : type === "text" ? value : {type,value}];
        }));
    }
    function sqlParameters(all=false) {
        return [...$("binds").children].filter(line=>{
            const check=line.querySelector("input[type=checkbox]");
            return !check.disabled && (all || check.checked);
        }).map(line=>({name:line.dataset.name,type:line.querySelector("select").value,
            default:line.querySelector("input").value,alias:line.querySelector(".bi-bind-alias").value.trim()}));
    }
    async function detect() {
        const previous = bindValues();
        const {names} = await api("binds/",{sql:$("sql").value});
        bindFields(names,previous,sqlParameters());
        return names.some(name => !Object.hasOwn(previous,name));
    }
    $("detect").onclick = () => task("Checking query…",async () => {
        await detect();
        if (!$("binds").children.length) notice("This query has no bind variables.");
    });
    let columnRules = new Map();
    function addFilter(spec = {}) {
        const line = el("div",null,{class:"bi-filter"});
        const options = [...columnRules.keys()].map(name => [name, name]);
        const col = select(options,spec.column,"Filter column");
        const op = select([["eq","Equals"],["ne","Excludes"],["contains","Contains"],["gt","Above"],
            ["lt","Below"],["not_empty","Not empty"]],spec.op,"Comparison");
        const input = el("input",null,{"aria-label":"Filter value",placeholder:"Value"});
        input.value = spec.value ?? "";
        op.onchange = () => input.disabled = op.value === "not_empty";
        op.onchange();
        const remove = el("button","×",{"aria-label":"Remove filter"});
        remove.onclick = () => { line.remove(); rulesChange(); };
        line.append(col,op,input,remove);
        $("filters").append(line);
    }
    function columnTitle() {
        const kept = [...columnRules.values()].filter(c => !c.drop).length;
        $("column-title").textContent = "Columns · " + kept + " of " + columnRules.size + " kept";
    }
    function showColumns(names) {
        $("columns").replaceChildren();
        $("columns").scrollTop=0;
        if (!names.length && columnRules.size) $("columns").append(el("small", "No matching columns."));
        for (const name of names) {
            const spec = columnRules.get(name);
            const line = el("div",null,{class:"bi-column"});
            line.dataset.name = name;
            const rename = el("input",null,{placeholder:name,"aria-label":"Rename "+name,maxlength:160});
            rename.value = spec.rename || "";
            const type = select([["keep","Original"],["text","Text"],["number","Number"],["date","Date"]],
                spec.type,name+" data type");
            line.append(box(name,!spec.drop),rename,type,box("Trim",spec.trim));
            line.oninput = () => {
                const [keep,,trim] = line.querySelectorAll("input");
                Object.assign(spec,{drop:!keep.checked, rename:rename.value, trim:trim.checked, type:type.value});
                columnTitle();
            };
            $("columns").append(line);
        }
    }
    const showRules = BIColumns.editor($("column-actions"), $("column-search"), showColumns, (matches, drop)=>{
        for (const name of matches) columnRules.get(name).drop = drop;
        for (const line of $("columns").querySelectorAll(".bi-column")) line.querySelector("input").checked = !drop;
        columnTitle();
        rulesChange();
    });
    function drawRules(names, rules = {}) {
        $("rules").hidden = !names?.length;
        $("filters").replaceChildren();
        $("distinct").checked = !!rules.distinct;
        const specs = new Map((rules.columns || []).map(c => [c.name, c]));
        columnRules = new Map((names || []).map(name => [name, {name, ...specs.get(name)}]));
        $("column-search").value="";
        showRules(names || []);
        columnTitle();
        for (const spec of rules.filters || []) addFilter(spec);
    }
    function readRules() {
        return {
            columns:[...columnRules.values()].map(spec=>({...spec})),
            filters:[...$("filters").children].map(line => {
                const [col,op] = line.querySelectorAll("select");
                return {column:col.value,op:op.value,value:line.querySelector("input").value};
            }),
            distinct:$("distinct").checked
        };
    }
    $("add-filter").onclick = () => { addFilter(); rulesChange(); };
    $("reset").onclick = () => {
        drawRules([...columnRules.keys()]);
        rulesChange();
    };
    $("data-table").onchange=()=>{
        const key=$("data-table").value;
        if(current.batches?.some(entry=>entry.key===key)) batchControls(key);
        renderTable(key);
    };
    function renderTable(key=$("data-table").value || batchSelection()?.key || "") {
        const tables = sheetReady ? BIBooks.linkedTables() : [];
        const picker = $("data-table");
        const hasBase = current.source?.kind!=="dataset" && !(current.data?.[0]?.[0]==="" && tables.length);
        const choices = tables.map(({block,sheet},i)=>new Option(sheet+" · "+block.title,i));
        if(hasBase) choices.unshift(new Option("Prepared data",-1));
        picker.replaceChildren(...choices);
        if(choices.some(option=>option.value===key)) picker.value=key;
        picker.hidden = choices.length < 2;
        $("preview-title").hidden = !picker.hidden;
        const linked=tables[Number(picker.value)]?.block;
        const data = linked ? linked.data : hasBase ? current.data : null;
        $("preview-title").textContent=linked?.title || "Prepared data";
        $("guide").textContent = current.source?.kind==="dataset" ? "Open Datasets to edit sources, transformations and joins. Insert data on a workbook sheet to create a detail table or summary." : "Choose a connection and run your query to preview its rows here.";
        const table = $("result");
        $("guide").hidden = !!data;
        $("continue").disabled = !data;
        table.hidden = !data;
        $("origin").textContent = linked ? "Linked dataset · Open Datasets to manage transformations and joins." :
            !current.mine ? "Prepared by " + current.owner :
            current.source?.kind === "sample" ? "Example data · No Oracle query required" :
            refreshed ? "Preview · Save to publish these rows" : current.refreshed ?
            "Last refreshed " + new Date(current.refreshed).toLocaleString() : "Run a SELECT to get started.";
        const canPrepare=current.mine && author && editable() && current.source?.kind!=="dataset";
        const allowTransform = linked ? editable() && !!linked.id : canPrepare;
        BIData.show({data, linked, canPrepare, changeSource:allowTransform ? transformSource : null,
            tables, base:hasBase ? current.data : null, baseName:current.source?.kind==="sample"?"Example data":"Prepared data", editable:editable()});
    }

    async function prepare(requery) {
        if (sheetReady) BIBooks.finish();
        let source = current.source, rows = raw;
        if (requery || sourceDirty || !raw) {
            if (await detect()) throw new Error("Enter values for the detected binds, then run the query again.");
            source = {kind:"oracle",profile:$("profile").value,sql:$("sql").value,binds:bindValues()};
            source.parameters = [...sqlParameters(),...(current.source?.parameters||[]).filter(s=>s.column)];
            rows = (await api("preview/",{source})).raw;
        }
        const rules = readRules();
        const before = rules.columns.map(c => c.name);
        const changed = before.length && JSON.stringify(before) !== JSON.stringify(rows[0]);
        if (changed) {
            if (!confirm("The source columns changed. Reset cleaning rules, workbook edits and dashboard layout for the new columns?")) return;
            rules.columns = [];
            rules.filters = [];
            rules.distinct = false;
        }
        if (!rules.columns.length) rules.columns = rows[0].map(name => ({name}));
        const {data} = await api("prepare/", {raw:rows,rules});
        const moved = current.data && !changed && (current.data[0].length !== data[0].length ||
            current.rules?.columns?.some((col,i) => !!col.drop !== !!rules.columns[i]?.drop));
        if (moved && !confirm("Columns moved. Reset workbook edits and dashboard layout so formulas do not point to the wrong data?")) return;
        const reset = changed || moved || !sheetReady;
        if (reset && source.parameters) source.parameters = source.parameters.filter(s=>!s.column);
        if (reset) {
            current.book = {};
            current.batches = [];
            batchControls();
            loadSheet(data,{});
            current.page = {};
            setupPrint();
        } else {
            BIBooks.replaceSource(data,BIBooks.state());
            pageReady=false;
        }
        raw = rows;
        current.source = source;
        current.rules = rules;
        current.data = data;
        sourceDirty = rulesDirty = false;
        refreshed = true;
        drawRules(raw[0],rules);
        renderTable("-1");
        mark();
        if(current.parameters?.length || source.parameters?.length) {
            $("inputs").hidden=true;
            $("state").textContent="Save to update parameters";
        }
        $("export").hidden = !current.download;
        showLayer("data");
        notice("Prepared " + (data.length-1).toLocaleString() + " rows. Save the report to publish.");
    }
    $("run").onclick = () => task("Reading Oracle data…",() => prepare(true));
    $("apply").onclick = () => task("Applying rules…",() => prepare(false));

    function layout() {
        BIBooks.finish();
        const book=BIBooks.book();
        book.dashboardSheet=Math.min(chartSheet,book.sheets.length-1);
        return {revision:current.revision,sheet:BIBooks.state(),page:current.page,book};
    }
    function saved(data) {
        const oldLayer = layer;
        display(data,oldLayer==="design" ? "page" : oldLayer);
        reports = [data,...reports.filter(r => r.id !== data.id)].map(
            ({id,owner,name,mine,updated}) => ({id,owner,name,mine,updated}));
        listReports();
        notice(data.mine ? "Report saved." : "Personal view saved.");
    }
    function viewBody() {
        return {revision:current.revision,id:current.view?.id,viewRevision:current.view?.revision};
    }
    $("parameters").onclick=()=>task("Reading report fields…",async()=>{
        if(sourceDirty || rulesDirty || !sheetReady) throw new Error("Prepare the data before mapping report parameters.");
        const key=$("data-table").value;
        await BIParameters.configure(current,BIBooks.linkedTables(),sqlParameters(),key==="-1"?undefined:key,sqlParameters(true));
    });
    BIParameters.wire(values=>task("Applying report parameters…",async()=>{
        if(sheetReady && !BIBooks.finish()) throw new Error("Finish editing the worksheet first.");
        if(dirty) throw new Error("Save your edits before applying report parameters.");
        const active=sheetReady ? BIBooks.activeIndex() : null;
        const key=$("data-table").value;
        const data=await api(path()+"batch/",{...viewBody(),view:current.view?.id,version:current.past,
            snapshotTag:current.snapshotTag,applyParameters:true,parameterValues:values});
        display(data,layer,$("block").value);
        if(layer==="sheet" && active!=null && active!==BIBooks.activeIndex()) BIBooks.switchTo(active);
        if(layer==="data" && key!=="") renderTable(key);
    }), (specs,done)=>save(specs,done));
    function save(parameters,done) {
        return task("Saving…",async () => {
            if (!editable()) throw new Error("This view is read only. Open the original to make changes.");
            if (sourceDirty || rulesDirty || !sheetReady) {
                showLayer("data");
                throw new Error(sourceDirty || !sheetReady ? "Run the query before saving." : "Apply the cleaning rules before saving.");
            }
            const body = {...layout(),name:$("name").value};
            if (!current.mine) {
                saved(await api(path()+"views/",{...body,...viewBody()}));
            } else {
                const sql=sqlParameters();
                const aliases=new Map(sql.map(s=>[s.name.toLowerCase(),s.alias]));
                const columns=(current.source?.parameters||[]).filter(s=>s.column).map(s=>
                    aliases.has(s.name) ? {...s,alias:aliases.get(s.name)} : s);
                body.parameters=parameters ?? [...sql,...columns];
                if (current.source?.kind==="dataset") body.source={kind:"dataset"};
                else if (refreshed) Object.assign(body,{source:current.source,raw,rules:current.rules});
                saved(await api(current.id ? path() : "reports/",body));
                done?.();
            }
        });
    }
    $("save").onclick = () => save();
    document.addEventListener("keydown",e => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && current && !document.querySelector("dialog[open]")) {
            e.preventDefault();
            if (editable()) save();
        }
    });
    $("new-view").onclick = () => {
        const dialog = $("view-dialog");
        dialog.querySelector(".bi-error").textContent = "";
        $("view-form").reset();
        dialog.showModal();
        $("view-form").elements.namedItem("name").focus();
    };
    $("view-form").onsubmit = event => {
        event.preventDefault();
        task("Creating view…",async () => {
            const data = await api(path()+"views/",{...layout(),name:$("view-form").elements.namedItem("name").value});
            $("view-dialog").close();
            saved(data);
        });
    };
    $("remove").onclick = () => {
        const message = current.mine ? "Delete this report and all personal views?" : "Delete this personal view?";
        if (!confirm(message)) return;
        task("Deleting…",async () => {
            if (!current.mine) {
                display(await api(path()+"views/",viewBody(),"DELETE"),layer);
            } else {
                await api(path(),{revision:current.revision},"DELETE");
                reports = reports.filter(r => r.id !== current.id);
                if (reports.length) display(await api("reports/"+reports[0].id+"/"));
                else noReports();
            }
            notice("Deleted.");
        });
    };

    // Sharing and personal views have independent permissions and revisions.
    app.querySelectorAll("[data-close]").forEach(b => b.onclick = () => b.closest("dialog").close());
    $("history").onclick = () => task("Loading saved versions…",async()=>{
        const {versions}=await api(path()+"history/");
        const dlg=$("versions");
        dlg.querySelector(".bi-error").textContent="";
        $("version-list").replaceChildren();
        for(const v of versions) {
            const row=el("div",null,{class:"bi-row"});
            row.append(el("span","v"+v.revision+" · "+v.name+" · "+new Date(v.published).toLocaleString()));
            const open=el("button","Open");
            open.onclick=()=>task("",async()=>{
                if(!confirmLeave()) return;
                const item=await api(path()+(v.revision===current.revision ? "" : "?version="+v.revision));
                dlg.close();
                display(item);
            });
            row.append(open);
            if (current.mine) for (const copy of [true,false]) {
                if(!copy && v.revision===current.revision) continue;
                const action=el("button",copy?"Copy":"Restore");
                action.onclick=()=>task("",async()=>{
                    if(!confirmLeave())return;
                    const name=copy?prompt("Name the report copy",v.name+" copy"):v.name;
                    if(!name || !copy && !confirm("Publish version "+v.revision+" as the new current report?"))return;
                    const item=await api(path()+"history/",{revision:current.revision,version:v.revision,name,copy});
                    dlg.close();
                    saved(item);
                });
                row.append(action);
            }
            $("version-list").append(row);
        }
        dlg.showModal();
    });
    function drawAccess({grants,visibility={}}) {
        BIBindings.access(visibility,grants,values=>task("",async()=>{
            const info=await api(path()+"visibility/",{...values,revision:current.revision});
            drawAccess({grants,visibility:info.visibility});
            $("audience-status").textContent="Visibility updated.";
        }));
        $("grants").replaceChildren();
        for (const grant of grants) {
            const {username,group,scope,layers}=grant;
            const line = el("div",null,{class:"bi-recipient"});
            const revoke = el("button","Remove");
            const edit = el("button","Edit");
            edit.onclick=()=>{
                const f=$("grant").elements;
                if(f.principal) f.principal.value=group?"group":"user";
                f.username.value=username;
                f.layers.value=layers;
                f.column.value=scope.column || "";
                f.value.value=scope.value || "";
                for(const key of ["download","history","customize"]) f[key].checked=grant[key];
                f.layers.onchange();
                f.username.focus();
            };
            revoke.onclick = () => {
                if (!confirm("Remove access and all personal views for " + username + "?")) return;
                task("",async () => drawAccess(await api(path()+"access/",{username,group},"DELETE")));
            };
            const access=[{all:"All layers",sheet:"Workbook",page:"Report"}[layers]];
            if(scope.column)access.push(scope.column+" = "+scope.value);
            if(grant.customize)access.push("Personal views");
            if(grant.download)access.push("Downloads");
            if(grant.history)access.push("History");
            line.append(el("strong",(group?"Group · ":"")+username),el("span",access.join(" · ")),edit,revoke);
            $("grants").append(line);
        }
    }
    $("grant").elements.layers.onchange = () => {
        const f=$("grant").elements;
        f.customize.disabled=f.layers.value==="page";
        if(f.customize.disabled)f.customize.checked=false;
    };
    $("share").onclick = () => task("Reading access…",async () => {
        if (dirty) throw new Error("Save your changes before sharing this report.");
        drawAccess(await api(path()+"access/"));
        $("grant").reset();
        $("grant").elements.layers.onchange();
        $("sharing").querySelector(".bi-error").textContent = "";
        $("sharing").showModal();
    });
    $("grant").onsubmit = event => {
        event.preventDefault();
        task("",async () => {
            const form = $("grant");
            drawAccess(await api(path()+"access/",{
                username:form.elements.username.value,customize:form.elements.customize.checked,
                download:form.elements.download.checked,group:form.elements.principal?.value==="group",
                layers:form.elements.layers.value,history:form.elements.history.checked,
                scope:form.elements.column.value ? {column:form.elements.column.value.trim(),value:form.elements.value.value} : {}
            }));
            form.reset();
            form.elements.layers.onchange();
        });
    };

    document.addEventListener("click",event => {
        if (!$("export").contains(event.target)) $("export").open = false;
    });
    const pdfs=BIExports({api,notice,base});
    for (const button of $("export").querySelectorAll("button")) {
        const download=async () => {
            $("export").open = false;
            if(BIParameters.pending()) throw new Error("Apply or reset the changed parameters before downloading.");
            if(sheetReady && !BIBooks.finish()) throw new Error("Finish editing the worksheet before downloading.");
            const formulas = button.dataset.export==="xlsx-formulas";
            const format = formulas ? "xlsx" : button.dataset.export;
            if(BIPeriod.active() && format==="xlsx") {
                BIPeriod.download();
                return;
            }
            const body = {format,id:current.id,revision:current.revision,name:$("name").value || current.name};
            const blob = format==="xlsx" ? await api("export/",{...body,excelMode:formulas?"formulas":"values",
                sheets:BIBooks.all(formulas)},"POST",true) : await BIPrint.download(format);
            if(format==="pdf" && blob.status==="queued") return pdfs.add(blob);
            const suffix = format==="xlsx" ? (formulas ? " - formulas" : " - values") : "";
            const link = el("a",null,{href:URL.createObjectURL(blob),download:body.name+suffix+"."+format});
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href),30000);
            notice("Download ready.");
        };
        // Only lock the submission button. The request already contains a
        // snapshot, so users can switch reports or edit while it runs.
        button.onclick = button.dataset.export!=="pdf" ? () => task("Creating download…",download) : async ()=>{
            if(button.disabled) return;
            button.disabled=true;
            notice("Preparing PDF… You can keep working.");
            try { await download(); }
            catch(error) { notice(error.message,"bi-failure"); }
            finally { button.disabled=false; }
        };
    }
    task("Opening BI Reports…",async () => {
        await reloadList();
        const id = new URL(location.href).searchParams.get("report");
        const first = reports.find(r => r.id === id) || reports[0];
        if (first) display(await api("reports/"+first.id+"/"));
        else noReports();
        if (id && first?.id !== id) notice("This report is no longer available.","bi-failure");
    });
})();
