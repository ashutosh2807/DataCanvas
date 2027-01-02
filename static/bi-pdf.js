// Background PDF exports belong to the signed-in user across all BI tabs.
"use strict";
window.BIExports = ({api,notice,base})=>{
    const $=id=>document.getElementById("bi-pdf-"+id);
    const toggle=$("toggle"), tray=$("tray"), list=$("jobs"), info=$("info");
    const active=job=>job.status==="queued" || job.status==="running";
    const time=value=>new Date(value).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});
    let jobs=[], timer, generation=0;
    function open(show) {
        tray.hidden=!show;
        toggle.setAttribute("aria-expanded",String(show));
    }
    function element(tag,text) {
        const node=document.createElement(tag);
        node.textContent=text;
        return node;
    }
    function render(next) {
        const finished=next.find(j=>!active(j) && jobs.some(old=>old.id===j.id && active(old)));
        const running=next.some(active);
        jobs=next;
        toggle.hidden=!next.length;
        if(toggle.hidden) open(false);
        $("count").textContent=String(next.length);
        toggle.classList.toggle("bpdf-working",running);
        const ids=new Set(next.map(j=>j.id));
        for(const row of [...list.children]) if(!ids.has(row.dataset.id)) row.remove();
        for(const [index,job] of next.entries()) {
            let row=list.children[index];
            if(row?.dataset.id!==job.id) {
                const node=document.createElement("section");
                node.dataset.id=job.id;
                list.insertBefore(node,row||null);
                row=node;
            }
            const pages=job.pages.toLocaleString()+(job.pages===1?" page":" pages");
            if(row.dataset.status!==job.status) {
                row.dataset.status=job.status;
                row.replaceChildren(element("strong",job.name),element("small",""));
                const actions=document.createElement("div");
                if(job.status==="ready") {
                    const link=element("a","Download PDF");
                    link.href=base+"pdfs/"+job.id+"/file/";
                    link.download=job.name+".pdf";
                    actions.append(link);
                }
                const remove=element("button",active(job)?"Cancel":"Remove");
                if(active(job)) remove.dataset.cancel="";
                remove.onclick=async ()=>{
                    remove.disabled=true;
                    try {
                        await api("pdfs/"+job.id+"/",null,"DELETE");
                        generation++;
                        render(jobs.filter(j=>j.id!==job.id));
                        schedule();
                    } catch(error) {
                        remove.disabled=false;
                        info.textContent=error.message;
                        schedule(4000);
                    }
                };
                actions.append(remove);
                row.append(actions);
            }
            row.querySelector("small").textContent=({
                queued:"Queued · "+time(job.created),
                running:"Generating · "+pages+" completed",
                ready:"Ready · "+pages+" · Expires at "+time(job.expires),
                failed:job.error || "Could not generate PDF"
            })[job.status];
        }
        const delayed=next.some(j=>j.status==="queued" && Date.now()-Date.parse(j.created)>60000);
        info.textContent=delayed?"Still queued. Check that the ETL worker is running.":
            running?"Keep working or close this tab. Return here to download your PDF.":
            "Completed files are available for 6 hours.";
        if(finished && tray.hidden) notice(finished.status==="ready" ?
            "PDF ready. Open PDFs to download "+finished.name+"." : "PDF generation failed. Open PDFs for details.");
    }
    function schedule(delay) {
        clearTimeout(timer);
        if(document.hidden) return;
        if(delay || jobs.some(active) || !tray.hidden)
            timer=setTimeout(refresh,delay || (jobs.some(active)?1500:30000));
    }
    async function refresh() {
        const request=++generation;
        try {
            const data=await api("pdfs/");
            if(request!==generation) return;
            render(data.jobs);
            schedule();
        } catch {
            if(request!==generation) return;
            info.textContent="Cannot check exports. Retrying…";
            schedule(10000);
        }
    }
    toggle.onclick=()=>{
        open(tray.hidden);
        if(!tray.hidden) refresh();
    };
    $("close").onclick=()=>{open(false); toggle.focus();};
    document.addEventListener("keydown",event=>{
        if(event.key==="Escape" && !tray.hidden) $("close").click();
    });
    document.addEventListener("click",event=>{
        if(!tray.hidden && !tray.contains(event.target) && !toggle.contains(event.target)) open(false);
    });
    document.addEventListener("visibilitychange",()=>document.hidden?clearTimeout(timer):refresh());
    refresh();
    return {add(job) {
        generation++;
        render([job,...jobs.filter(j=>j.id!==job.id)]);
        open(true);
        schedule();
    }};
};
