// Inspect the rows already permitted for this table. The workbook always keeps
// the original order. Sorting and search only change this list of row numbers.
window.BIData = (() => {
    "use strict";
    const $ = key => document.getElementById("bi-" + key);
    const count = n => n.toLocaleString();
    const size = 75;
    const collator = new Intl.Collator(undefined, {numeric:true, sensitivity:"base"});
    const empty = value => value == null || value === "";
    const compact = matchMedia("(max-width:850px)");
    const table = $("result"), search = $("find-row");
    let matrix, numbers=[], start=0, offset=0, field=0, order=0, sortCol=-1;
    let activeBlock, types=[], timer, editSource;
    let sources=[], library, available=false, editable, request=0, paneOpen;
    let firstColumn=0;
    const moveColumns=BIColumns.pager($("column-pages"), index=>{
        selectColumn(index,true);
    });
    function node(tag, text, parent) {
        const n = document.createElement(tag);
        if (text != null) n.textContent = text;
        parent.append(n);
        return n;
    }
    function setPane(show) {
        paneOpen=show;
        $("fields").hidden = !show;
        $("field-toggle").setAttribute("aria-pressed",String(!$("fields").hidden));
    }
    $("field-toggle").onclick = () => setPane($("fields").hidden);
    $("fields-close").onclick = () => setPane(false);
    compact.addEventListener("change", () => setPane(!compact.matches));
    $("get-data").onclick = () => BIDatasets.open();
    $("data-editor").onclick = () => {
        $("prepare").hidden = !$("prepare").hidden;
        $("data-editor").setAttribute("aria-expanded",String(!$("prepare").hidden));
        if (!$("prepare").hidden && compact.matches) setPane(false);
    };
    for (const b of $("transform").querySelectorAll("button")) {
        b.onclick = () => editSource(activeBlock,b.dataset.transform);
    }
    function showProfile() {
        const stats = $("field-stats");
        stats.replaceChildren();
        if (!matrix) return;
        $("field-name").textContent = matrix[0][field];
        $("field-scope").textContent = count(matrix.length-1) + (matrix.length===2 ? " row" : " rows") + " in this batch";
        const values = matrix.slice(1).map(row=>row[field]).filter(v=>!empty(v));
        const add = (name,value) => {
            node("dt",name,stats);
            node("dd",value,stats);
        };
        add("Distinct", count(new Set(values).size));
        add("Empty", count(matrix.length - 1 - values.length));
        if (values.length && values.every(Number.isFinite)) {
            add("Minimum", count(Math.min(...values)));
            add("Maximum", count(Math.max(...values)));
            add("Average", count(values.reduce((a,b)=>a+b,0)/values.length));
        }
    }
    function selectColumn(index, scroll) {
        field=index;
        if (index < firstColumn || index >= firstColumn + BIColumns.width) {
            firstColumn=moveColumns(matrix[0].length,index);
            render();
        }
        const active = $("field-list").querySelector('[data-current] [data-column="'+index+'"]');
        $("field-list").querySelector('[aria-pressed=true]')?.setAttribute("aria-pressed","false");
        active?.setAttribute("aria-pressed","true");
        table.querySelector("th.is-field")?.classList.remove("is-field");
        const th=table.rows[0]?.cells[index-firstColumn+1];
        th?.classList.add("is-field");
        if (scroll && th) {
            const area=table.parentElement;
            area.scrollLeft=th.getBoundingClientRect().left-area.getBoundingClientRect().left+
                area.scrollLeft-table.rows[0].cells[0].offsetWidth;
        }
        showProfile();
    }
    function columnType(data,index) {
        const sample = data.slice(1,101).map(row=>row[index]).filter(v=>!empty(v));
        return !sample.length ? "–" : sample.every(Number.isFinite) ? "123" :
            sample.every(v=>/^\d{4}-\d\d-\d\d(?:[T ].+)?$/.test(v)) ? "Date" : "ABC";
    }
    // A summary's output headings can differ completely from its input columns.
    // Mark the actual projection and predicates for each individual workbook table.
    function usage({block={}, data}, item) {
        const output = data?.[0] || [];
        const indices = new Map(output.map((name, i)=>[name,i]));
        const roles = new Map();
        function mark(name, role) {
            if (!name) return;
            if (!roles.has(name)) roles.set(name,new Set());
            roles.get(name).add(role);
        }
        if (block.group?.length || block.pivot || block.aggregation) {
            for (const name of block.group || []) mark(name,"Group");
            mark(block.pivot,"Pivot");
            mark(block.value,block.aggregation?.toUpperCase() || "Value");
        } else {
            for (const name of block.columns || output) mark(name,"Table");
        }
        for (const rule of block.filters || []) mark(rule.column,"Filter");
        const names = [...new Set([...(item?.columns || []),...roles.keys()])];
        const columns = names.map(name => {
            const used = roles.get(name);
            const index = used?.has("Table") || used?.has("Group") ? indices.get(name) ?? -1 : -1;
            return {name,index,role:used ? [...used].join(" · ") : ""};
        });
        // Keep generated aggregate and pivot columns selectable for profiling.
        const mapped = new Set(columns.map(c=>c.index));
        output.forEach((name,index)=>{
            if (!mapped.has(index)) columns.push({name,index,role:"Result"});
        });
        return {columns,used:roles.size,total:names.length};
    }
    function selectSource(source) {
        if (source.key===$("data-table").value) return;
        $("data-table").value=source.key;
        $("data-table").dispatchEvent(new Event("change"));
    }
    function workbook(action) {
        document.querySelector('#bi-layers [data-layer="sheet"]').click();
        if (!$("sheet").hidden) action();
    }
    function action(parent,title,handler) {
        const b = node("button",title,parent);
        b.onclick=handler;
    }
    function drawSources() {
        const list = $("field-list"), scroll = list.scrollTop;
        const open = new Set([...list.querySelectorAll("details[open]")].map(el=>el.dataset.source));
        const term = $("field-search").value.trim().toLowerCase();
        const entries = available ? (library || []).filter(i=>i.reuse && i.version).map(item=>({
            name:item.name, key:item.id, subtitle:item.owner, item
        })) : sources;
        list.replaceChildren();
        $("report-sources").setAttribute("aria-pressed", String(!available));
        $("library-sources").setAttribute("aria-pressed", String(available));
        $("source-legend").textContent = available ? "Reusable datasets · ✓ linked in report" : "✓ Used in this table";
        $("field-profile").hidden = available || !matrix;
        for (const source of entries) {
            const {name,subtitle,key,block,data} = source;
            const item = source.item || library?.find(i=>i.id===block?.id && i.reuse);
            const current = !available && key===$("data-table").value;
            const linked = available && sources.filter(s=>s.block?.id===item.id);
            const matches = [name,subtitle,item?.name,...(item?.reports||[]).map(r=>r.name)]
                .some(s=>s?.toLowerCase().includes(term));
            const {columns,used,total} = usage(source,item);
            if (available && linked.length) {
                const included = new Set(linked.flatMap(s=>usage(s,item).columns.filter(c=>c.role && c.role!=="Result").map(c=>c.name)));
                for (const col of columns) if (included.has(col.name)) col.role="Linked";
            }
            const shown = matches ? columns : columns.filter(c=>c.name.toLowerCase().includes(term));
            if (!matches && !shown.length) continue;
            const group=node("details",null,list);
            group.dataset.source=key;
            group.open=current || open.has(key) || !!term;
            if (current) group.dataset.current="";
            const summary=node("summary",null,group);
            const title=node("span",null,summary);
            node("strong",name,title);
            node("small",[item && item.name!==name && item.name,subtitle].filter(Boolean).join(" · "),title);
            summary.title=title.innerText;
            node("em",available ? (linked.length ? "✓ " : "")+total : used+"/"+total,summary);
            const tools=node("div",null,group);
            tools.className="bi-source-actions";
            if (available) {
                if (editable && item.status==="ready") {
                    if (sources.length) action(tools,"Link table",()=>workbook(()=>BIBooks.linkDataset(item)));
                    else action(tools,"Build report",()=>BIStudio.fromDataset(item));
                }
                if (editable && activeBlock?.id && activeBlock.id!==item.id && library.some(i=>i.id===activeBlock.id && i.reuse))
                    action(tools,"Join",()=>BIDatasets.open(null,{id:activeBlock.id,tab:"joins",candidate:item.id}));
                action(tools,"Preview",()=>BIDatasets.open(null,{previewId:item.id}));
            } else {
                if (data && !current) action(tools,"View table",()=>selectSource(source));
                if (editable && block && item) action(tools,"Edit binding",()=>workbook(()=>BIBooks.editLinked(block)));
                if (editable && block && item) action(tools,"Relationships",()=>BIDatasets.open(null,{id:item.id,tab:"joins"}));
            }
            if (!available && !data) node("small",block?.error || "No rows loaded.",group);
            const rows=node("div",null,group);
            rows.className="bi-source-columns";
            for (const {name,index,role} of shown) {
                const b=node(index>=0?"button":"div",null,rows);
                b.dataset.used=String(!!role);
                b.title=name+" · "+(role || (available?"Available":"Unused"));
                b.setAttribute("aria-label",b.title);
                node("i",role?"✓":"",b).ariaHidden="true";
                if (index>=0) {
                    node("small",current?types[index]:columnType(data,index),b).ariaHidden="true";
                    b.dataset.column=index;
                    b.setAttribute("aria-pressed",String(current && index===field));
                    b.onclick=()=>{
                        selectSource(source);
                        selectColumn(index,true);
                    };
                }
                node("span",name,b);
                if (role && role!=="Table" && role!=="Linked") node("em",role,b);
            }
        }
        if (!list.childElementCount) node("small",term?"No matching sources or columns." :
            available && !library?"Loading sources…" : available?"No reusable datasets yet.":"Run a query or choose Available.",list);
        list.scrollTop=scroll;
    }
    function sourceTab(value) {
        available=value;
        $("field-list").replaceChildren();
        $("field-search").value="";
        drawSources();
    }
    $("field-search").oninput=drawSources;
    $("report-sources").onclick=()=>sourceTab(false);
    $("library-sources").onclick=()=>sourceTab(true);
    async function refreshSources() {
        const ticket=++request;
        $("source-status").hidden=true;
        try {
            const items = await BIDatasets.list();
            if (ticket!==request) return;
            library=items;
        } catch {
            if (ticket!==request) return;
            library=[];
            $("source-status").textContent="Dataset library unavailable. Reopen Data to retry.";
            $("source-status").hidden=false;
        }
        drawSources();
    }
    $("datasets").addEventListener("close",()=>{
        if (!$("data").hidden) refreshSources();
    });
    function render() {
        const end=Math.min(offset+size,numbers.length);
        const matching = search.value.trim() ? " matching" : "";
        $("count").textContent=count(numbers.length)+matching+(numbers.length===1?" row":" rows")+
            " · "+count(matrix[0].length)+(matrix[0].length===1?" column":" columns");
        $("data").querySelector(".bi-paging").hidden = numbers.length<=size;
        $("range").textContent = count(offset+1)+"–"+count(end);
        $("back").disabled = offset<=0;
        $("next").disabled = end>=numbers.length;
        $("clear-sort").disabled=!order;
        const header=document.createElement("tr");
        node("th","#",header);
        const lastColumn=Math.min(matrix[0].length, firstColumn+BIColumns.width);
        for(let i=firstColumn;i<lastColumn;i++){
            const name=matrix[0][i];
            const th=node("th",null,header);
            th.scope="col";
            const dir=sortCol===i ? order : 0;
            th.setAttribute("aria-sort",dir===1?"ascending":dir===-1?"descending":"none");
            const btn=node("button",null,th);
            btn.title="Sort this batch by "+name;
            node("small",types[i],btn).ariaHidden="true";
            node("span",name,btn);
            node("i",dir===1?"↑":dir===-1?"↓":"⌄",btn).ariaHidden="true";
            btn.onclick=()=>{
                field=i;
                order=sortCol!==i ? 1 : order===1 ? -1 : order===-1 ? 0 : 1;
                sortCol=i;
                update();
                table.rows[0].cells[i-firstColumn+1].firstChild.focus({preventScroll:true});
            };
        }
        const body=document.createDocumentFragment();
        body.append(header);
        for (let j=offset;j<end;j++) {
            const n=numbers[j], row=node("tr",null,body);
            node("td",count(start+n),row);
            for (let i=firstColumn;i<lastColumn;i++) {
                const value=matrix[n][i];
                const cell=node("td",value,row);
                if (typeof value==="number") cell.className="bi-number";
                if (value!=null) cell.title=value;
            }
        }
        if (!numbers.length) {
            const message=node("td",matching?"No matching rows in this batch.":"No rows in this batch.",node("tr",null,body));
            message.colSpan=lastColumn-firstColumn+1;
        }
        table.replaceChildren(body);
        table.parentElement.scrollTop=0;
        selectColumn(field,false);
    }
    function update() {
        clearTimeout(timer);
        offset=0;
        const term=search.value.trim().toLowerCase();
        numbers=[];
        for (let i=1;i<matrix.length;i++)
            if (!term || matrix[i].some(v=>v!=null && String(v).toLowerCase().includes(term))) numbers.push(i);
        if (order) numbers.sort((a,b)=>{
            const x=matrix[a][sortCol], y=matrix[b][sortCol];
            if (empty(x) || empty(y)) return Number(empty(x))-Number(empty(y));
            return order*(typeof x==="number" && typeof y==="number"?x-y:collator.compare(x,y));
        });
        render();
    }
    search.oninput=()=>{
        clearTimeout(timer);
        timer=setTimeout(update,120);
    };
    $("back").onclick=()=>{ offset=Math.max(0,offset-size); render(); };
    $("next").onclick=()=>{ offset+=size; render(); };
    $("clear-sort").onclick=()=>{ order=0; update(); };
    function clearTable() {
        clearTimeout(timer);
        matrix=activeBlock=editSource=null;
        numbers=[];
        types=[];
        search.value="";
        order=field=0;
        firstColumn=moveColumns(0);
        sortCol=-1;
        table.replaceChildren();
        $("field-stats").replaceChildren();
        $("count").textContent=$("field-name").textContent=$("field-scope").textContent="";
        $("data").querySelector(".bi-paging").hidden=true;
        table.parentElement.scrollLeft=0;
    }
    function clear() {
        clearTable();
        ++request;
        library=undefined;
        sources=[];
        $("field-list").replaceChildren();
        $("field-search").value="";
        setPane(false);
        paneOpen=undefined;
    }
    function show({data, linked, canPrepare, changeSource, tables=[], base, baseName, editable:canEdit}) {
        $("data-editor").hidden=!canPrepare;
        $("data-editor").setAttribute("aria-expanded",String(!$("prepare").hidden));
        $("transform").hidden = !changeSource || !data;
        $("transform-label").textContent = linked ? "Linked dataset" : "Create reusable dataset";
        $("clear-sort").hidden=$("search-rows").hidden=!data;
        editable=canEdit;
        sources=tables.map(({block,sheet},i)=>({key:String(i),block,name:block.title,
            subtitle:sheet+" · "+block.anchor,data:block.data}));
        if (base) sources.unshift({key:"-1",name:baseName,subtitle:"Worksheet 1 · A1",data:base});
        const initial=paneOpen===undefined;
        if (initial) {
            setPane(!compact.matches);
            available=!sources.length;
        } else if (data!==matrix || linked!==activeBlock) available=false;
        const changed=data!==matrix || linked!==activeBlock;
        if (changed) clearTable();
        editSource=changeSource;
        matrix=data;
        activeBlock=linked;
        start=linked ? (linked.offset||0)+((linked.batch||1)-1)*(linked.limit||100) : 0;
        if (changed && matrix) {
            firstColumn=moveColumns(matrix[0].length);
            types=matrix[0].map((_,i)=>columnType(matrix,i));
        }
        drawSources();
        if (initial || !changed || !library?.length) refreshSources();
        if (changed && matrix) update();
    }
    return {show,clear};
})();
