/* Reusable layouts contain only Design objects. Link them to the current
   workbook at insertion time, without copying the source report or its IDs. */
window.BILayouts=(()=>{
    "use strict";
    const $=id=>document.getElementById("bl-"+id);
    const app=document.getElementById("bi-app");
    const key="querycanvas.bi.layouts.v1."+app.dataset.userId;
    const element=(tag,text)=>Object.assign(document.createElement(tag),{textContent:text});
    const layoutKeys=["paper","orientation","headerVisible","footerVisible","headerSize","footerSize",
        "title","subtitle","footer","dateVisible","pageNumbers","heading","accent","density","autoAdjust"];
    let saved,existing,current,install,choice,bindings,controls,logo,request,imageURL,loadToken,examplePage,check;
    const pages=c=>c.design?.pageCount || c.pages;
    const columns=range=>{
        const [a,b]=(range||"").split(":").map(BISheet.parse);
        return a && b ? b.col-a.col+1 : 0;
    };
    function template() {
        const name=$("date").value ? "PARAM("+JSON.stringify($("date").value)+")" : "TODAY()";
        const token='[=FORMAT('+name+',"DD/MM/YYYY")]';
        const design=choice.design ? structuredClone(choice.design) : {
            layout:"design",pageCount:choice.pages,orientation:"landscape",paper:"A4",
            headerVisible:false,footerVisible:false,sections:[],
            heading:{marginLeft:20,marginRight:20,marginTop:20,marginBottom:20},
            items:choice.build("{layout_report_date}")};
        for(const item of design.items) {
            const previous=item.layoutDate || "{layout_report_date}";
            for(const key of ["title","text"]) {
                if(!item[key]?.includes(previous)) continue;
                item[key]=item[key].replaceAll(previous,()=>token);
                item.layoutDate=token;
            }
        }
        return design;
    }
    function blankRows(item) {
        item.manual.rows=item.manual.rows.map(()=>item.manual.headers.map(()=>""));
    }
    function portable(one) {
        const design={layout:"design",pageCount:one?1:existing.pageCount,sections:[],items:[]};
        for(const k of layoutKeys) if(k in existing) design[k]=structuredClone(existing[k]);
        for(const obj of existing.items) {
            if(one && (obj.page||1)!==current) continue;
            const item=structuredClone(obj);
            if(one) item.page=1;
            if(item.manual) blankRows(item);
            else if(["table","bar","field"].includes(item.kind)) {
                item.expectedColumns=columns(item.range);
                item.needsLink=true;
            } else if(item.kind==="image") {
                Object.assign(item,{kind:"label",text:"Your logo",logoSlot:true,align:"center",valign:"middle"});
            } else if(item.kind==="link") item.kind="label";
            for(const k of ["bindingId","range","cell","url","src","fit","datasetId"]) delete item[k];
            if(!item.manual) delete item.sheet;
            design.items.push(item);
        }
        if(!design.items.length) throw new Error("Add something to the page first.");
        return design;
    }
    function saveList(next) {
        try { localStorage.setItem(key,JSON.stringify(next)); }
        catch { throw new Error("Browser storage is full or disabled. Your report is unchanged."); }
        saved=next;
    }
    function list() {
        const root=$("list");
        root.replaceChildren(element("h3","Report templates"));
        function add(c) {
            const b=element("button","");
            b.type="button";
            b.dataset.layout=c.id;
            b.setAttribute("aria-pressed",String(choice===c));
            b.append(element("strong",c.name),element("small",c.description));
            b.onclick=()=>select(c);
            root.append(b);
        }
        BIBankPages.forEach(add);
        if(saved.length) root.append(element("h3","My layouts"));
        saved.forEach(add);
        if(choice.design) {
            const remove=element("button","Delete saved layout");
            remove.type="button";
            remove.className="bl-remove";
            remove.onclick=()=>{
                if(!confirm("Delete “"+choice.name+"” from this browser? Existing reports will keep their designs.")) return;
                try { saveList(saved.filter(c=>c!==choice)); select(BIBankPages[0]); }
                catch(e) { $("error").textContent=e.message; }
            };
            root.append(remove);
        }
    }
    function clearImage() {
        request?.abort();
        if(imageURL) URL.revokeObjectURL(imageURL);
        imageURL=null;
        $("image").removeAttribute("src");
        $("image").hidden=true;
    }
    async function preview() {
        clearImage();
        const controller=request=new AbortController();
        $("count").textContent=examplePage+" / "+pages(choice);
        $("prev").disabled=examplePage===1;
        $("next").disabled=examplePage===pages(choice);
        $("loading").textContent="Preparing preview…";
        $("note").textContent=choice.design?"Workbook links are shown as placeholders.":"Preview uses fictional data. Choose what to insert under Workbook links.";
        try {
            const design=template();
            for(const item of design.items) {
                if(item.needsLink) {
                    item.text=item.title || (item.kind==="field"?"Workbook field":"Workbook table");
                    item.kind="label";
                    item.background="#edf4fa";
                    item.align="center";
                    item.valign="middle";
                }
                if(item.logoSlot && logo) applyLogo(item);
            }
            const draft={name:choice.name,print:design,matrices:[[["Sample"]]],parameterLabels:BIParameters.labels()};
            const response=await fetch(app.dataset.api+"print/",{method:"POST",signal:controller.signal,
                headers:{"Content-Type":"application/json","X-CSRFToken":app.querySelector("[name=csrfmiddlewaretoken]").value},
                body:JSON.stringify({draft,format:"preview",page:examplePage})});
            if(!response.ok) throw new Error((await response.json().catch(()=>({}))).error || "Preview unavailable.");
            const blob=await response.blob();
            if(controller.signal.aborted) return;
            $("image").src=imageURL=URL.createObjectURL(blob);
            $("image").hidden=false;
            $("loading").textContent="";
        } catch(e) {
            if(!controller.signal.aborted) $("loading").textContent=e.message;
        }
    }
    function applyLogo(item) {
        Object.assign(item,{kind:"image",src:logo,text:"Logo",fit:"contain"});
        delete item.background;
        delete item.stroke;
        delete item.strokeWidth;
    }
    $("logo").onchange=async()=>{
        const file=$("logo").files[0],token=loadToken={};
        logo=null;
        $("error").textContent="";
        if(!file) { $("use").disabled=false; return preview(); }
        $("use").disabled=true;
        try {
            if(!["image/png","image/jpeg","image/webp"].includes(file.type)||file.size>12000000)
                throw new Error("Choose a PNG, JPEG or WebP logo under 12 MB.");
            const img=await createImageBitmap(file);
            try {
                if(token!==loadToken) return;
                const canvas=document.createElement("canvas"),scale=Math.min(1,490/Math.max(img.width,img.height));
                canvas.width=Math.max(1,Math.round(img.width*scale));
                canvas.height=Math.max(1,Math.round(img.height*scale));
                canvas.getContext("2d").drawImage(img,0,0,canvas.width,canvas.height);
                logo=canvas.toDataURL("image/png");
            } finally { img.close(); }
        } catch(e) {
            if(token!==loadToken) return;
            $("logo").value="";
            $("error").textContent=e.message;
        } finally {
            if(token===loadToken) { $("use").disabled=false; preview(); }
        }
    };
    function updateLinks() {
        const linked=controls.some(({input})=>Number(input.value)>=0);
        let changed=false;
        for(const {input,expected,hint} of controls) {
            const src=bindings[Number(input.value)];
            for(const option of input.options) if(option.value==="sample") option.disabled=linked;
            if(linked && input.value==="sample") input.value="blank";
            const n=src && columns(src.range);
            const mismatch=src && expected && n && expected!==n;
            if(mismatch) changed=true;
            hint.textContent=mismatch?"Using "+n+" columns. Column groups and individual formats will reset.":"";
        }
        $("data-tip").textContent=linked?"Uses worksheet columns in order. Check the headings in Design."+
            (changed?" Adjust the widths in Format table.":""):controls.length?"Blank tables keep the headings and row positions.":"";
    }
    function select(c) {
        choice=c;
        list();
        examplePage=1;
        $("name").textContent=c.name;
        $("error").textContent="";
        const design=template();
        $("dates").hidden=!design.items.some(i=>i.layoutDate);
        $("logo-label").hidden=!design.items.some(i=>i.logoSlot);
        const root=$("links");
        root.replaceChildren();
        controls=[];
        design.items.forEach((item,index)=>{
            if(!item.manual && !item.needsLink) return;
            if(!controls.length) root.append(element("h3","Workbook links"));
            const title=item.title?.split("[=")[0].trim() || item.manual?.headers[0] || item.kind;
            const label=element("label",title),input=document.createElement("select"),hint=element("small","");
            const expected=item.manual?.headers.length || item.expectedColumns;
            if(!item.needsLink) {
                input.add(new Option("Blank table","blank"));
                if(!c.design) input.add(new Option("Example rows","sample"));
            } else input.add(new Option("Choose a "+(item.kind==="field"?"field":"table"),"missing"));
            bindings.forEach((b,id)=>{
                if((item.kind==="field")!==(b.kind==="field")) return;
                input.add(new Option(b.title+" · "+BIBooks.names()[b.sheet]+"!"+(b.cell||b.range),id));
            });
            input.onchange=updateLinks;
            input.dataset.layoutItem=index;
            label.append(input,hint);
            root.append(label);
            controls.push({index,input,expected,hint});
        });
        updateLinks();
        preview();
    }
    function build() {
        const design=template();
        for(const {input,index,expected} of controls) {
            const item=design.items[index];
            if(input.value==="missing") {
                input.focus();
                throw new Error("Choose a workbook item for each linked object.");
            }
            if(input.value==="blank") blankRows(item);
            else if(input.value!=="sample") {
                const src=bindings[Number(input.value)];
                const width=columns(src.range);
                delete item.manual;
                delete item.needsLink;
                delete item.expectedColumns;
                item.sheet=src.sheet;
                item.bindingId=src.bindingId;
                if(item.kind==="field") item.cell=src.cell;
                else item.range=src.range;
                if(expected && width && expected!==width) {
                    delete item.widths;
                    if(item.tableStyle) for(const k of ["groups","widths","columns","cells","rules","labels"]) delete item.tableStyle[k];
                }
            }
        }
        for(const item of design.items) {
            if(item.logoSlot && logo) {
                applyLogo(item);
                delete item.logoSlot;
            }
        }
        return design;
    }
    $("place").onchange=()=>{
        $("placement").textContent=$("place").value==="replace"?
            "Replaces all design pages. Your data and workbook stay intact.":
            "Keeps the report’s paper, margins, header and footer. Wide tables may need landscape.";
    };
    $("prev").onclick=()=>{examplePage--; preview();};
    $("next").onclick=()=>{examplePage++; preview();};
    $("date").onchange=preview;
    $("close").onclick=$("cancel").onclick=()=>$("dialog").close();
    $("dialog").onclose=()=>{
        check?.abort();
        clearImage();
        logo=loadToken=existing=install=null;
        $("logo").value="";
    };
    $("use").onclick=async()=>{
        const main=$("dialog").querySelector(".bl-main");
        const controller=check=new AbortController();
        try {
            const draft=build();
            main.inert=$("use").disabled=$("save").disabled=true;
            $("use").textContent="Checking…";
            $("error").textContent="";
            await install(draft,$("place").value,controller.signal);
            if(!controller.signal.aborted) $("dialog").close();
        } catch(e) {
            if(!controller.signal.aborted) $("error").textContent=e.message;
        } finally {
            main.inert=$("use").disabled=$("save").disabled=false;
            $("use").textContent="Use layout";
        }
    };
    $("save").onclick=()=>{
        $("store-error").textContent="";
        $("label").value="";
        $("source").value="all";
        $("store").showModal();
        $("label").focus();
    };
    $("back").onclick=()=>$("store").close();
    $("store").querySelector("form").onsubmit=e=>{
        e.preventDefault();
        try {
            const name=$("label").value.trim();
            if(!name) throw new Error("Enter a name.");
            if(saved.some(c=>c.name.toLowerCase()===name.toLowerCase())) throw new Error("Choose a different layout name.");
            const design=portable($("source").value==="one");
            const item={id:"saved-"+Date.now(),name,design,description:design.pageCount===1?"1 page":design.pageCount+" pages"};
            saveList([item,...saved]);
            $("store").close();
            select(item);
            $("list").querySelector('[aria-pressed="true"]').scrollIntoView({block:"nearest"});
        } catch(e) { $("store-error").textContent=e.message; }
    };
    function open(settings,page,apply) {
        existing=settings;
        current=page;
        install=apply;
        bindings=BIBooks.bindings().filter(b=>!b.error && (b.range||b.cell));
        saved=[];
        try {
            const stored=JSON.parse(localStorage.getItem(key));
            if(Array.isArray(stored)) saved=stored.filter(c=>c?.name && Array.isArray(c.design?.items));
        } catch { /* The built-in gallery also works without local storage. */ }
        $("date").replaceChildren(...BIParameters.dates().map(n=>new Option(BIParameters.displayName(n),n)),new Option("Today",""));
        $("place").value=existing.items.length?"after":"replace";
        $("place").onchange();
        $("use").disabled=false;
        $("dialog").showModal();
        select(BIBankPages[0]);
    }
    return {open};
})();
