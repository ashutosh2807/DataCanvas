window.BIBindings = (() => {
    "use strict";
    const $=id=>document.getElementById(id);
    const panel=document.createElement("aside"), toggle=document.createElement("button");
    toggle.id="br-workbook";
    toggle.setAttribute("aria-controls","br-fields");
    toggle.innerHTML='<svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 4v16"/></svg>Workbook';
    $("bd-properties").before(toggle);
    panel.id="br-fields";
    panel.innerHTML='<div class="br-pane-heading"><h2>Workbook items</h2><button aria-label="Close workbook items">×</button></div><input type="search" placeholder="Find a table or field" aria-label="Find a table or field"><small>Drag onto the page or click to insert.</small><div class="br-refs"></div>';
    $("br-stage").before(panel);
    toggle.hidden=panel.hidden=true;
    const filter=panel.querySelector("input"), list=panel.querySelector(".br-refs"), area=$("bd-area");
    const cell=document.createElement("button");
    cell.type="button";
    cell.id="br-insert-cell";
    cell.textContent="+ Insert workbook cell";
    cell.onclick=()=>BIReportCell.pick(({sheet,cell})=>BIReportDesigner.addBoundItem({kind:"field",sheet,cell}));
    panel.querySelector("small").before(cell);
    let expanded=matchMedia("(min-width:1250px)").matches;
    function open(on) {
        toggle.setAttribute("aria-expanded",String(on));
        panel.hidden=!on;
        if(on && !$("br-settings").hidden) $("br-close").click();
    }
    // A docked list can become a floating drawer after rotating or resizing.
    // Keep it from covering the active object's properties on a narrow page.
    let floating=false;
    new ResizeObserver(()=>{
        const overlay=getComputedStyle(panel).position==="absolute";
        if(overlay && !floating && !panel.hidden) open(false);
        floating=overlay;
    }).observe($("br-print"));
    toggle.onclick=()=>open(expanded=panel.hidden);
    panel.querySelector("button").onclick=()=>open(expanded=false);
    for(const id of ["br-design","bd-bands"]) $(id).addEventListener("click",()=>{
        if(!$("br-settings").hidden) open(false);
    });
    const dragType="application/x-workbook-binding";
    function draw() {
        list.replaceChildren();
        const q=filter.value.trim().toLowerCase(), names=BIBooks.names();
        let sheet;
        for(const spec of BIBooks.bindings()) {
            const addr=spec.cell || spec.range || "Unavailable";
            if(![names[spec.sheet],spec.source,spec.title,addr,spec.bindingId].join(" ").toLowerCase().includes(q)) continue;
            if(sheet!==spec.sheet) {
                sheet=spec.sheet;
                const heading=document.createElement("h3");
                heading.textContent=names[sheet];
                list.append(heading);
            }
            const button=document.createElement("button");
            button.type="button";
            button.dataset.bindingId=spec.bindingId;
            button.className="br-ref";
            button.innerHTML='<i aria-hidden="true"></i><strong></strong><small></small><span></span>';
            button.querySelector("i").textContent=spec.kind==="table"?"▦":"ƒ";
            button.querySelector("strong").textContent=spec.title;
            button.querySelector("small").textContent=spec.source;
            button.querySelector("span").textContent=addr;
            button.disabled=!!spec.error;
            button.draggable=!spec.error;
            button.title=spec.error || spec.title+" · "+spec.bindingId;
            button.ondragstart=e=>{
                e.dataTransfer.setData(dragType,spec.bindingId);
                e.dataTransfer.effectAllowed="copy";
            };
            button.onclick=()=>BIReportDesigner.addBoundItem(spec);
            list.append(button);
        }
        if(!list.childElementCount) list.textContent=q ? "No matches." : "Name a selection in Workbook to add it here.";
    }
    filter.oninput=draw;
    area.addEventListener("dragover",e=>{
        if(!e.dataTransfer.types.includes(dragType)) return;
        e.preventDefault();
        area.classList.add("br-accept");
        e.dataTransfer.dropEffect="copy";
    });
    area.addEventListener("dragleave",e=>{if(!area.contains(e.relatedTarget)) area.classList.remove("br-accept");});
    area.addEventListener("drop",e=>{
        area.classList.remove("br-accept");
        const key=e.dataTransfer.getData(dragType);
        if(!key) return;
        e.preventDefault();
        const spec=BIBooks.bindings().find(b=>b.bindingId===key);
        if(spec && !spec.error) BIReportDesigner.addBoundItem(spec,e.clientX,e.clientY);
    });
    function show(editing) {
        toggle.hidden=!editing;
        open(editing && expanded);
        if(editing) { filter.value=""; draw(); }
        else list.replaceChildren();
    }
    function sync(layout,refs) {
        let changed=false;
        for(const obj of [...(layout?.sections||[]),...(layout?.items||[])]) {
            if(!obj.bindingId) continue;
            const ref=refs.find(r=>r.bindingId===obj.bindingId);
            if(!ref || ref.error) { obj.sheet=-1; changed=true; continue; }
            const field=ref.cell ? "cell" : "range";
            if(obj.sheet!==ref.sheet || obj[field]!==ref[field]) {
                obj.sheet=ref.sheet;
                obj[field]=ref[field];
                changed=true;
            }
        }
        return changed;
    }
    function access(rules,grants,save) {
        const select=$("bi-audience-item"), mode=$("bi-audience-mode"), people=$("bi-audience-users");
        const status=$("bi-audience-status"), last=select.value;
        $("bi-recipient-list").replaceChildren(...grants.filter(g=>!g.group).map(g=>new Option(g.username,g.username)));
        const names=BIBooks.names(),refs=BIBooks.bindings();
        $("bi-audience").hidden=!refs.length;
        select.replaceChildren(...refs.map(r=>new Option(names[r.sheet]+" · "+r.title+" ("+(r.range||r.cell||"unavailable")+")"+(rules[r.bindingId]?" · Limited":""),r.bindingId)));
        if(refs.some(r=>r.bindingId===last)) select.value=last;
        mode.onchange=()=>{
            people.required=mode.value!=="all";
            $("bi-audience-people").hidden=!people.required;
            status.textContent="";
        };
        select.onchange=()=>{
            const rule=rules[select.value];
            mode.value=rule?.mode||"all";
            people.value=(rule?.users||[]).join(", ");
            mode.onchange();
        };
        select.onchange();
        $("bi-audience-form").onsubmit=e=>{
            e.preventDefault();
            save({bindingId:select.value,mode:mode.value,users:people.value.split(",").map(s=>s.trim()).filter(Boolean)});
        };
    }
    return {show,sync,access};
})();
