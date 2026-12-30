window.BIPeriod=(()=>{
    "use strict";
    const $=id=>document.getElementById("bp-"+id);
    const panel=document.getElementById("bi-period"), toggle=document.getElementById("bi-period-toggle");
    const app=document.getElementById("bi-app");
    let report, api, dirty, base, enabled=false, page=false, ready=null, job=null, generation=0, timer;
    const active=()=>page && enabled && !!ready;
    const iso=d=>d.toISOString().slice(0,10);
    function preset() {
        const selected=report.parameterValues[$("key").value].slice(0,10);
        const [year,month]=selected.split("-").map(Number);
        switch($("preset").value) {
            case "month":
                $("start").value=selected.slice(0,8)+"01";
                $("end").value=iso(new Date(Date.UTC(year,month,0)));
                break;
            case "year":
                $("start").value=year+"-01-01";
                $("end").value=year+"-12-31";
                break;
            case "five": {
                const start=new Date(selected+"T00:00:00Z");
                const leap=selected.endsWith("02-29");
                start.setUTCFullYear(year-5);
                if(!leap) start.setUTCDate(start.getUTCDate()+1);
                $("start").value=iso(start);
                $("end").value=selected;
                break;
            }
        }
    }
    function controls() {
        const live=active();
        toggle.hidden=!page || !$("key").options.length;
        panel.hidden=!page || !enabled;
        toggle.setAttribute("aria-expanded",String(enabled));
        $("granular").hidden=!live || !report.download;
        $("window").hidden=!live || ready.windows<2;
        $("refresh").hidden=!live;
        document.getElementById("bi-window").hidden=live || !report.batches?.length;
        for(const b of document.querySelectorAll("#bi-export button[data-export^=xlsx]"))
            b.hidden=live || report.layers==="page";
        document.getElementById("bi-pdf-label").textContent=live ? (ready.windows>1 ? "PDF · Current period batch" : "PDF · Date range") :
            report.batches?.length ? "PDF · Current batches" : "PDF · Full report";
        for(const name of ["br-design","br-charts"]) {
            document.getElementById(name).disabled=live;
        }
        app.classList.toggle("bi-period-active",live);
    }
    function pending(on) {
        toggle.disabled=on;
        for(const id of ["key","start","end","go","preset","refresh","day"]) $(id).disabled=on;
        $("stop").hidden=$("progress").hidden=!on;
    }
    function load(current,request,isDirty) {
        generation++;
        clearTimeout(timer);
        report=current; api=request; dirty=isDirty;
        base="reports/"+report.id+"/periods/";
        ready=job=null;
        enabled=page=false;
        $("key").replaceChildren();
        $("granular").removeAttribute("href");
        $("preset").value="month";
        if(report.id && !report.view && !report.past && report.layers!=="sheet") {
            for(const spec of report.parameters || []) {
                if(["date","datetime"].includes(spec.type)) $("key").add(new Option(BIParameters.displayName(spec.name),spec.name));
            }
        }
        if($("key").options.length) preset();
        pending(false);
        controls();
    }
    const help="Includes both dates. Each report table starts with REP-DATE. Other inputs keep their applied values.";
    function reset() {
        const was=page && !!ready;
        ready=null;
        $("message").textContent=help;
        controls();
        if(was) BIPrint.open();
    }
    function layer(next) {
        page=next==="page";
        if(page && ready && dirty()) reset();
        controls();
    }
    function batch(n) {
        if(!ready) return;
        const index=Math.max(1,Math.min(Math.trunc(n)||1,ready.windows));
        $("batch").value=index;
        $("batch").max=ready.windows;
        $("count").textContent="of "+ready.windows.toLocaleString();
        $("earlier").disabled=index===1;
        $("later").disabled=index===ready.windows;
        if(active()) BIPrint.open();
    }
    async function run(refresh) {
        if(dirty() || BIParameters.pending()) {
            $("message").textContent="Save edits and apply any pending parameter changes first.";
            return;
        }
        const serial=++generation;
        const endpoint=base;
        const body={revision:report.revision,parameter:$("key").value,parameterValues:report.parameterValues,
            from:$("start").value,to:$("end").value,refresh};
        reset();
        pending(true);
        $("stop").disabled=true;
        $("message").textContent="Sending to the ETL worker…";
        $("progress").removeAttribute("value");
        let retry=0;
        const check=async(first=false)=>{
            try {
                const info=first ? await api(endpoint,body) : await api(endpoint+job+"/");
                if(serial!==generation) return;
                job=info.id;
                $("stop").disabled=false;
                retry=0;
                if(info.status==="failed" || info.status==="cancelled") {
                    pending(false);
                    $("message").textContent=info.error || "Run cancelled.";
                } else if(info.status==="ready") {
                    pending(false);
                    if(dirty()) { $("message").textContent="Report edited. Save before running the period again."; return; }
                    ready=info;
                    $("message").textContent=(info.cached?"Cached · ":"")+info.days.toLocaleString()+" days · "+
                        info.rows.toLocaleString()+" table rows · Daily charts cover the range. Text and other charts use the last day.";
                    $("granular").href=app.dataset.api+endpoint+info.id+"/data/";
                    $("batch").value=1;
                    controls();
                    batch(1);
                } else {
                    $("progress").max=info.days;
                    $("progress").value=info.completed;
                    $("message").textContent=info.status==="queued"?"Queued · Waiting for the ETL worker":
                        info.completed===info.days?"Preparing the Excel download…":
                        "Running day "+(info.completed+1)+" of "+info.days+" · "+info.rows.toLocaleString()+" rows";
                    timer=setTimeout(check,1300);
                }
            } catch(error) {
                if(serial!==generation) return;
                if(!first && error instanceof TypeError && retry++<5) {
                    $("message").textContent="Reconnecting to the worker…";
                    timer=setTimeout(check,3000);
                } else {
                    pending(false);
                    $("message").textContent=error.message;
                }
            }
        };
        await check(true);
    }
    $("stop").onclick=async()=>{
        const serial=++generation;
        clearTimeout(timer);
        try {
            await api(base+job+"/",null,"DELETE");
            if(serial===generation) $("message").textContent="Run cancelled.";
        } catch(e) {
            if(serial===generation) $("message").textContent=e.message;
        } finally { if(serial===generation) pending(false); }
    };
    toggle.onclick=()=>{
        if(enabled && !$("stop").hidden) return;
        enabled=!enabled;
        reset();
    };
    $("day").onclick=()=>{if($("stop").hidden) toggle.click();};
    $("preset").onchange=$("key").onchange=()=>{preset();reset();};
    $("start").oninput=$("end").oninput=()=>{$("preset").value="custom"; reset();};
    $("loop").onsubmit=e=>{e.preventDefault();run(false);};
    $("refresh").onclick=()=>run(true);
    $("earlier").onclick=()=>batch(Number($("batch").value)-1);
    $("later").onclick=()=>batch(Number($("batch").value)+1);
    $("batch").onchange=()=>batch(Number($("batch").value));
    return {load,layer,active,download:()=>$("granular").click(),
        payload:()=>({id:report.id,revision:report.revision,period:ready.id,window:Number($("batch").value)})};
})();
