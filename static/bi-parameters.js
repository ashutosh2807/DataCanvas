// Published defaults belong to the report. Run values belong to the open tab.
window.BIParameters = (() => {
    "use strict";
    const $ = name => document.getElementById("bi-"+name);
    const dialog=$("param-dialog"), rows=$("mappings"), form=$("inputs");
    const types={date:"Date",datetime:"Date and time",number:"Number",text:"Text"};
    let current, targets=[], applyValues, saveMappings, definitions=[];
    const keyOf=name=>name.trim().replace(/^:/,"").toLowerCase();
    function suggestedName(name) {
        const key=keyOf(name);
        const text=key.replace(/^p_/,"").replace(/_+/g," ").trim() || key;
        if (["repdt","rep dt","report dt","reportdate"].includes(text)) return "Report date";
        return text.charAt(0).toUpperCase()+text.slice(1);
    }
    const captions=new Map();
    const displayName=name=>captions.get(name) || suggestedName(name);
    const input = (kind,value) => {
        const control=document.createElement("input");
        control.type=kind==="datetime" ? "datetime-local" : kind==="number" ? "text" : kind;
        if(kind==="datetime") control.step=1;
        if(kind==="number") control.inputMode="decimal";
        control.required=kind!=="text";
        control.maxLength=4000;
        control.value=value ?? "";
        return control;
    };
    function add(parent,title,control) {
        const label=document.createElement("label");
        label.append(title,control);
        parent.append(label);
        return control;
    }
    function show(report,canEdit) {
        current=report;
        definitions=report?.source?.parameters || [];
        captions.clear();
        $("parameters").hidden=!canEdit;
        $("input-fields").replaceChildren();
        form.hidden=!report?.parameters?.length;
        if(form.hidden) return;
        for(const {name,alias} of report.parameters) {
            const label=alias || suggestedName(name);
            captions.set(name,label);
        }
        // Keep two inputs distinguishable if they share a caption.
        const labels=[...captions.values()];
        for(const {name,type,default:initial} of report.parameters) {
            const label=displayName(name);
            if(labels.indexOf(label)!==labels.lastIndexOf(label)) captions.set(name,label+" (:"+name+")");
            const field=input(type,report.parameterValues[name]);
            field.dataset.applied=field.value;
            field.dataset.key=name;
            field.title=types[type]+" · Default "+initial;
            add($("input-fields"),displayName(name),field);
        }
        form.oninput();
    }
    const fields=() => [...$("input-fields").querySelectorAll("input")];
    function override() {
        return current?.parameters?.some(p=>p.default!==current.parameterValues[p.name]);
    }
    const pending=()=>!form.hidden && fields().some(f=>f.value!==f.dataset.applied);
    form.oninput=()=>{
        $("input-status").textContent=pending() ? "Changes pending · Apply to update all layers" :
            override() ? "Current run · Saved defaults unchanged" : "Using defaults";
    };
    form.onsubmit=e=>{
        e.preventDefault();
        applyValues(Object.fromEntries(fields().map(f=>[f.dataset.key,f.value])));
    };
    $("input-reset").onclick=()=>applyValues({});
    $("param-close").onclick=$("param-cancel").onclick=()=>dialog.close();
    function mapping(spec) {
        const row=document.createElement("div");
        row.className="bi-param-row";
        const target=add(row,"Data field",document.createElement("select"));
        const groups=new Map();
        targets.forEach((t,i)=>{
            if(!groups.has(t.group)) {
                const group=document.createElement("optgroup");
                group.label=t.group;
                groups.set(t.group,group);
                target.append(group);
            }
            const label=t.column ? t.column+" · "+t.caption : "SQL · :"+t.name;
            const opt=new Option(label,i);
            if(spec && (spec.column ? spec.column===t.column && spec.block===t.block : spec.name===t.name)) opt.selected=true;
            groups.get(t.group).append(opt);
        });
        const name=add(row,"Parameter",input("text",""));
        name.required=true;
        name.maxLength=128;
        name.placeholder=":p_repdt";
        name.className="bi-param-key";
        const alias=add(row,"Display name",input("text",""));
        alias.maxLength=80;
        alias.className="bi-param-alias";
        // A single input can filter more than one data table.
        const peers=()=>[...rows.children].filter(r=>r!==row &&
            keyOf(r.querySelector(".bi-param-key").value)===keyOf(name.value));
        alias.oninput=()=>{
            for(const peer of peers()) peer.querySelector(".bi-param-alias").value=alias.value;
        };
        const type=add(row,"Data type",document.createElement("select"));
        for(const [key,label] of Object.entries(types)) type.add(new Option(label,key));
        let value=add(row,"Default value",input("text",""));
        const setValue=v=>{
            const next=input(type.value,v);
            value.replaceWith(next);
            value=next;
            value.readOnly=name.readOnly;
        };
        type.onchange=()=>setValue(value.value);
        const example=()=>{
            alias.placeholder=suggestedName(name.value) || "Optional";
            $("param-sample").textContent=":"+(name.value.trim().replace(/^:/,"") || "p_repdt");
        };
        name.oninput=example;
        name.onchange=()=>{
            const peer=peers()[0];
            if(peer) alias.value=peer.querySelector(".bi-param-alias").value;
        };
        function populate(initial) {
            const t=targets[Number(target.value)];
            target.title=t.column ? t.group+" · "+t.column : "SQL · :"+t.name;
            const date=t.column && /date|repdt/i.test(t.column);
            name.readOnly=type.disabled=!t.column;
            name.value=":"+(t.name || initial?.name || (date?"p_repdt":"p_"+t.column.toLowerCase().replace(/[^a-z0-9]+/g,"_")));
            alias.value=peers()[0]?.querySelector(".bi-param-alias").value ?? initial?.alias ?? t.alias ?? "";
            type.value=t.type || initial?.type || (date ? "date" : typeof t.value==="number" ? "number":"text");
            setValue(initial?.default ?? t.value);
            example();
        }
        target.onchange=()=>populate();
        populate(spec);
        const remove=document.createElement("button");
        remove.type="button";
        remove.setAttribute("aria-label","Remove mapping");
        remove.textContent="×";
        remove.onclick=()=>row.remove();
        row.append(remove);
        row.read=()=>{
            const {column,block}=targets[Number(target.value)];
            return {name:name.value,alias:alias.value.trim(),type:type.value,default:value.value,...(column?{column,block}:{})};
        };
        rows.append(row);
    }
    function suggestedValue(name,first) {
        if(!/date|repdt/i.test(name) || typeof first!=="string") return first;
        if(/^\d{4}-\d\d-\d\d/.test(first)) return first.slice(0,10);
        const parts=first.match(/^(\d\d)[ /-](\d\d|[a-z]{3})[ /-](\d{4})$/i);
        if(!parts) return "";
        const month=Number(parts[2]) || 1+"jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(parts[2].toLowerCase());
        return [parts[3],String(month).padStart(2,"0"),parts[1]].join("-");
    }
    async function configure(report,linked,sql,selected,available) {
        const datasets=linked.length ? await BIDatasets.list() : [];
        targets=available.map(s=>({group:"Oracle SQL",name:s.name,alias:s.alias,type:s.type,value:s.default}));
        function columns(title,data,names,block,caption=title) {
            for(const column of names || []) {
                const first=data?.[1]?.[data[0].indexOf(column)];
                targets.push({caption,group:title,column,block,value:suggestedValue(column,first)});
            }
        }
        if(report.source?.kind!=="dataset") columns("Prepared data",report.data,report.data?.[0]);
        linked.forEach(({block,sheet},i)=>columns(sheet+" · "+block.title,block.data,
            datasets.find(item=>item.id===block.id)?.columns || block.data?.[0], String(i),block.title));
        if(!targets.length) throw new Error("Run a query or insert a dataset table first.");
        const config=sql.concat(definitions.filter(s=>s.column));
        rows.replaceChildren();
        const addSuggested=()=>{
            const choices=targets.filter(t=>t.column && t.block===selected);
            mapping(choices.find(t=>/date|repdt/i.test(t.column)) || choices[0] || targets[0]);
        };
        $("param-add").onclick=addSuggested;
        for(const s of config) mapping(s);
        if(!config.length) addSuggested();
        dialog.querySelector(".bi-error").textContent="";
        dialog.showModal();
    }
    $("param-config").onsubmit=e=>{
        e.preventDefault();
        saveMappings([...rows.children].map(row=>row.read()),()=>dialog.close());
    };
    return {show,configure,pending,displayName,suggestedName,labels:()=>current?.parameterLabels || {},
        dates:()=> (current?.parameters || []).filter(p=>["date","datetime"].includes(p.type)).map(p=>p.name),
        wire(apply,save){ applyValues=apply; saveMappings=save; }};
})();
