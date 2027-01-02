(() => {
    const $ = id => document.getElementById("br-"+id);
    const app = document.getElementById("bi-app");
    const fields = ["title","subtitle","paper","orientation","density","accent","footer",
        "headerVisible","footerVisible","dateVisible","pageNumbers","headerSize","footerSize"];
    const fieldInput = key => $(key==="paper" ? "paper-size" : key);
    const defaults = {paper:"A4",orientation:"portrait",density:"normal",accent:"#225876",
        headerVisible:true,footerVisible:true,dateVisible:true,pageNumbers:true,headerSize:19,footerSize:8};
    const headingInputs = [...$("bands").querySelectorAll("[data-heading]")];
    const inputValue=input=>input.type==="checkbox" ? input.checked :
        input.type==="number" ? Number(input.value) : input.value;
    const headingDefaults=Object.fromEntries(headingInputs.map(input=>[input.id.slice(3),inputValue(input)]));
    const presets={
        classic:{},
        banner:{headerFill:true,headerBackground:"#145749",headerLine:false,titleColor:"#ffffff",
            dateColor:"#c6f2e6",subtitleColor:"#d9f1e9",footerLineColor:"#145749",footerColor:"#145749"},
        formal:{headerFont:"serif",footerFont:"serif",headerSize:21,headerLineSize:1,titleAlign:"center",
            subtitleAlign:"center",titleColor:"#263b5b",headerLineColor:"#96714a",footerLineColor:"#96714a"}
    };
    function showHeading(heading,accent) {
        for(const input of headingInputs) {
            const key=input.id.slice(3);
            const value=heading[key] ?? (key==="headerLineColor"?accent:null) ?? headingDefaults[key];
            if(input.type==="checkbox") input.checked=value;
            else if(input.value!==String(value)) input.value=value;
        }
    }
    for(const button of $("bands").querySelectorAll("[data-bh-preset]")) {
        button.onclick=()=>{
            const preset=presets[button.dataset.bhPreset];
            const look={...preset};
            // Presets restyle the page without replacing the author's labels.
            for(const key of ["dateText","pageText","rangeText","rangePosition","dateFormat","dateWidth","pageWidth",
                "marginLeft","marginRight","marginTop","marginBottom","headerHeight","footerHeight","pageColor",
                "titleVisible","freeHeader","footerTextVisible"])
                look[key]=inputValue($(key));
            $("headerSize").value=preset.headerSize ?? defaults.headerSize;
            $("footerSize").value=defaults.footerSize;
            showHeading(look,$("accent").value);
            edited();
            if(!designer.active()) refresh(1);
        };
    }
    let settings, context, change, controller, currentUrl, activePage = 1, total = 1;
    const chart = document.getElementById("bi-page");
    const designer = window.BIReportDesigner;
    let timer, automatic, largePreview=false;
    function updateDesign(options, navigate=false, immediate=false) {
        BICharts.clear();
        if(!navigate) automatic=null;
        settings=options;
        if(!navigate) change(settings);
        $("flow").hidden=settings.layout==="design";
        $("manual").hidden=!$("flow").hidden;
        clearTimeout(timer);
        controller?.abort();
        populateFields();
        if(navigate || immediate) return refresh(1);
        $("status").textContent="Updating preview…";
        timer=setTimeout(()=>refresh(1),360);
    }
    function populateFields() {
        showHeading(settings.heading || {},settings.accent || defaults.accent);
        for (const k of fields) {
            const input=fieldInput(k), value=settings[k] ?? defaults[k] ?? "";
            if(input.type==="checkbox") input.checked=value;
            else if (input.value!==String(value)) input.value=value;
        }
    }
    const el = (tag,text) => {
        const n=document.createElement(tag);
        if (text != null) n.textContent=text;
        return n;
    };
    // Use the same column order as the print renderer. Ignore empty worksheet
    // columns but retain any column with a value below a blank heading.
    function formatTable(spec,onApply,options) {
        if(spec.manual) return BITableStyles.open(spec,spec.manual.headers,spec.manual.rows,onApply,options);
        let rows=BIBooks.values(spec.sheet);
        if(spec.range) {
            const [a,b]=spec.range.toUpperCase().split(":").map(BISheet.parse);
            rows=a && b ? rows.slice(a.row,b.row+1).map(row=>row.slice(a.col,b.col+1)) : [];
        }
        const filled=v=>v!==null && v!==undefined && v!=="";
        const columns=new Set();
        for(const row of rows) row.forEach((v,i)=>{ if(filled(v)) columns.add(i); });
        if(!columns.size) {
            $("error").textContent="Select a workbook range that includes the column headings first.";
            $("error").hidden=false;
            return;
        }
        const indices=[...columns].sort((a,b)=>a-b);
        const labels=indices.map((c,i)=>filled(rows[0][c])?String(rows[0][c]):"Column "+(i+1));
        const sample=rows.slice(1).filter(r=>r.some(filled)).map(r=>indices.map(c=>r[c]??null));
        BITableStyles.open({color:settings.accent||defaults.accent,...spec},labels,sample,onApply,options);
    }
    function add(spec) {
        const section = el("div");
        section.tableStyle=spec.tableStyle;
        section.className="br-band";
        function field(name,control,value) {
            const label = el("label",name);
            if (control.type === "checkbox") control.checked=!!value;
            else control.value=value ?? "";
            label.append(control);
            section.append(label);
            return control;
        }
        const sheet=el("select");
        BIBooks.names().forEach((name,i)=>sheet.add(new Option(name,i)));
        field("Sheet",sheet,spec.sheet ?? 0);
        const heading=field("Table title",el("input"),spec.title);
        heading.maxLength=160;
        designer.parameterPicker(heading);
        const range=field("Print range",el("input"),spec.range);
        range.placeholder="Whole sheet or A1:D40";
        if(spec.bindingId) section.dataset.bindingId=spec.bindingId;
        range.oninput=sheet.oninput=()=>{delete section.dataset.bindingId;};
        const pos=el("select");
        for(const [key,label] of [["below","Below previous"],["beside","Beside previous"],["page","Start new page"]]) pos.add(new Option(label,key));
        field("Position",pos,spec.position || "below");
        const check=el("input");
        check.type="checkbox";
        field("Sum numeric columns",check,spec.total);
        const format=el("button","Format table");
        format.type="button";
        format.setAttribute("aria-haspopup","dialog");
        format.onclick=()=>formatTable({sheet:Number(sheet.value),range:range.value.trim(),title:heading.value,
            total:check.checked,tableStyle:section.tableStyle}, (style,theme)=>{
            section.tableStyle=style;
            if(theme) for(const other of $("sections").children) {
                if(other!==section) other.tableStyle={...other.tableStyle,...theme};
            }
            edited();
            refresh(1);
        },{tableCount:$("sections").children.length});
        section.append(format);
        const del=el("button","Remove table");
        del.onclick=()=>{section.remove(); edited();};
        section.append(del);
        $("sections").append(section);
    }
    function edited(event) {
        const source=event?.target;
        if(source?.type==="number" && (!source.value || !source.validity.valid)) return;
        if(source===$("accent") && !settings.heading?.headerLineColor)
            $("headerLineColor").value=source.value;
        settings = {...settings};
        for(const k of fields) {
            const input=fieldInput(k);
            if(input.type==="number" && (!input.value || !input.validity.valid)) continue;
            settings[k]=inputValue(input);
        }
        const heading={};
        for(const input of headingInputs) {
            const key=input.id.slice(3), value=inputValue(input);
            const standard=key==="headerLineColor" ? settings.accent : headingDefaults[key];
            if(value!==standard) heading[key]=value;
        }
        if(Object.keys(heading).length) settings.heading=heading;
        else delete settings.heading;
        // Flow controls can still hold the previous layout while designing a page.
        if(settings.layout!=="design") settings.sections = [...$("sections").children].map(section=>{
            const [sheet,title,range,pos,total]=section.querySelectorAll("label > input,label > select");
            return {sheet:Number(sheet.value),title:title.value,range:range.value.trim(),position:pos.value,total:total.checked,
                ...(section.tableStyle ? {tableStyle:section.tableStyle} : {}),
                ...(section.dataset.bindingId ? {bindingId:section.dataset.bindingId} : {})};
        });
        if (designer.active()) {
            designer.page(settings,true);
            updateDesign(settings);
            return;
        }
        change(settings);
        $("status").textContent="Update the preview to see changes";
    }
    $("settings").oninput=edited;
    $("resetGeometry").onclick=()=>{
        for(const input of document.querySelectorAll("#bh-geometry [data-heading]")) input.value=input.defaultValue;
        edited();
    };
    $("no-lines").onclick=()=>{
        $("headerLine").checked=$("footerLine").checked=false;
        edited();
    };
    for(const edge of ["header","footer"]) {
        document.getElementById("bd-"+edge+"-line").onclick=()=>{
            if($("settings").hidden) $("design").click();
            const panel=document.getElementById("bh-dividers");
            panel.open=true;
            panel.scrollIntoView({block:"nearest"});
            $(edge+"LineStyle").focus({preventScroll:true});
        };
    }
    $("bands").addEventListener("focusout",event=>{
        const input=event.target;
        if(input.type==="number" && (!input.value || !input.validity.valid)) populateFields();
    });
    $("tables").onclick=()=>{
        const tables=BIBooks.reportTables();
        if(!tables.length) return;
        if(settings.sections?.length && !confirm("Replace the current print ranges with all linked workbook tables?")) return;
        $("sections").replaceChildren();
        tables.forEach(add);
        edited();
        refresh(1);
    };
    $("add").onclick=()=>{if($("sections").children.length<24){add({sheet:BIBooks.activeIndex()});edited();}};
    function design(open) {
        $("settings").hidden=!open;
        $("design").setAttribute("aria-expanded",String(open));
        document.getElementById("bd-bands").setAttribute("aria-expanded",String(open));
        if(open) $("settings").scrollTop=0;
    }
    $("design").onclick=()=>design($("settings").hidden);
    $("close").onclick=()=>design(false);
    document.getElementById("bd-bands").onclick=()=>{
        design($("settings").hidden);
        if(!$("settings").hidden) $("bands").scrollIntoView({block:"nearest"});
    };
    $("draw").onclick=()=>context.switchLayer(designer.active() ? "page" : "design");
    function zoom() {
        const image=$("preview"), value=$("zoom").value, stage=$("stage");
        if(!stage.clientWidth || !stage.clientHeight) return;
        const style=getComputedStyle(stage);
        const width=stage.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
        const height=stage.clientHeight-parseFloat(style.paddingTop)-parseFloat(style.paddingBottom);
        const natural=image.naturalWidth || 980, actual=natural/1.65*96/72;
        const ratio=natural/(image.naturalHeight||1390);
        const target=value==="auto" ? width : value==="fit" ? Math.min(width,height*ratio)
            : actual*parseInt(value,10)/100;
        $("paper").style.width=Math.max(140,Math.floor(target))+"px";
        $("less").disabled=target/actual<=.25;
        $("more").disabled=target/actual>=4;
    }
    $("zoom").onchange=zoom;
    function stepZoom(direction,event) {
        if(!direction) {
            $("zoom").value="fit";
            zoom();
            return;
        }
        const actual=($("preview").naturalWidth || 980)/1.65*96/72;
        const percent=Math.round($("paper").clientWidth/actual*100);
        const steps=Array.from($("zoom").options,opt=>parseInt(opt.value,10)).filter(Number.isFinite);
        const target=direction>0 ? steps.find(n=>n>percent) : steps.reverse().find(n=>n<percent);
        if(!target) return;
        $("zoom").value=target+"%";
        BIReportZoom.anchor($("stage"),$("paper"),event,zoom);
    }
    BIReportZoom.listen($("stage"),stepZoom);
    $("more").onclick=()=>stepZoom(1);
    $("less").onclick=()=>stepZoom(-1);
    const sizeObserver=new ResizeObserver(zoom);
    sizeObserver.observe($("stage"));
    sizeObserver.observe($("preview"));
    function mode(charts) {
        BICharts.hide();
        if (charts) designer.close();
        $("print").hidden=charts;
        chart.hidden=!charts;
        $("design").hidden=charts || !context.edit;
        for(const key of ["pages-group","scale","status"]) $(key).hidden=charts;
        $("charts").querySelector("span").textContent=charts ? "Back to preview" : "Charts";
        $("charts").setAttribute("aria-pressed",String(charts));
        if (charts) context.charts();
    }
    $("charts").onclick=()=>mode(chart.hidden);
    function suspend(reset=false) {
        BICharts.clear();
        clearTimeout(timer);
        designer.close(reset);
        controller?.abort();
        controller=null;
    }
    function load(options,access,onChange) {
        automatic=null;
        suspend(true);
        if(currentUrl) URL.revokeObjectURL(currentUrl);
        currentUrl=null;
        $("links").replaceChildren();
        $("preview").removeAttribute("src");
        settings=options || {};
        context=access;
        change=onChange;
        activePage=1;
        total=1;
        largePreview=false;
        $("index").value=$("index").max=1;
        $("pages").textContent="";
        $("prev").disabled=$("next").disabled=true;
        $("preview").hidden=true;
        $("design").hidden=!access.edit;
        $("draw").hidden=!access.edit;
        $("charts").hidden=!access.edit;
        design(false);
        mode(false);
    }
    function open(editing=false) {
        designer.close();
        if(automatic) settings=automatic;
        automatic=null;
        design(false);
        if (context.edit) {
            for(const key of ["title","subtitle","footer","dateText","pageText","rangeText"]) designer.parameterPicker($(key));
            $("flow").hidden=settings.layout==="design";
            $("manual").hidden=!$("flow").hidden;
            $("tables").hidden=!BIBooks.reportTables().length;
            populateFields();
            $("sections").replaceChildren();
            const specs=settings.sections?.length ? settings.sections : [{sheet:0}];
            specs.forEach(add);
        }
        mode(false);
        $("charts").hidden=editing || !context.edit;
        if(editing && context.edit) {
            $("zoom").value="fit";
            if(settings.layout!=="design") automatic=settings;
            settings=designer.start(settings,updateDesign);
            zoom();
            $("flow").hidden=true;
            $("manual").hidden=false;
        }
        return refresh(1);
    }
    async function request(format,page,signal,candidate) {
        // Design edits authored pages. Preview uses the complete document,
        // including any continuation pages generated by overflowing tables.
        const layout=candidate || (designer.active() && format!=="pdf" ? designer.previewLayout() : null);
        if(layout && !candidate) page=layout.pageCount;
        const response=await fetch(app.dataset.api+"print/",{
            method:"POST",signal,
            headers:{"Content-Type":"application/json","X-CSRFToken":app.querySelector("[name=csrfmiddlewaretoken]").value},
            body:JSON.stringify({...context.payload(layout),format,page,interactive:format==="preview" && !candidate,
                background:format==="pdf" && largePreview})
        });
        if (!response.ok) {
            const msg=await response.json().catch(()=>({}));
            throw new Error(msg.error || "The server could not create the report.");
        }
        if(format==="pdf" && response.status===202) return response.json();
        let blob,points,frames,cells;
        if(response.headers.get("Content-Type")?.startsWith("application/json")) {
            const preview=await response.json();
            const raw=atob(preview.png);
            const bytes=new Uint8Array(raw.length);
            for(let i=0;i<raw.length;i++) bytes[i]=raw.charCodeAt(i);
            blob=new Blob([bytes],{type:"image/png"});
            points=preview.points;
            frames=preview.frames;
            cells=preview.cells;
        } else blob=await response.blob();
        if(!candidate && signal && !signal.aborted) {
            BICharts.mount(points);
            total=Number(response.headers.get("X-Page-Count"));
            largePreview=response.headers.get("X-PDF-Background")==="1";
            if(layout) designer.setTableBounds(cells || JSON.parse(response.headers.get("X-Report-Cells")||"{}"),
                frames,total-layout.pageCount+1);
            const links=JSON.parse(response.headers.get("X-Report-Links")||"[]");
            $("links").replaceChildren(...links.map(([url,x,y,w,h])=>{
                const link=el("a");
                if(/^https?:\/\//i.test(url)) link.href=url;
                link.target="_blank";
                link.rel="noopener noreferrer";
                link.title=url;
                link.setAttribute("aria-label","Open "+url);
                Object.assign(link.style,{left:x+"%",top:y+"%",width:w+"%",height:h+"%"});
                return link;
            }));
        }
        return blob;
    }
    async function refresh(page) {
        BICharts.clear();
        clearTimeout(timer);
        controller?.abort();
        const active=controller=new AbortController();
        $("status").textContent="Preparing report…";
        $("error").hidden=true;
        try {
            const blob=await request("preview",page,active.signal);
            if(active!==controller || active.signal.aborted) return;
            activePage=designer.active()?designer.currentPage():page;
            if(!designer.active()) {
                $("index").value=page;
                $("index").max=total;
                $("pages").textContent="of "+total;
                $("prev").disabled=page<=1;
                $("next").disabled=page>=total;
            }
            if(currentUrl) URL.revokeObjectURL(currentUrl);
            $("preview").onload=zoom;
            $("preview").src=currentUrl=URL.createObjectURL(blob);
            $("preview").hidden=false;
            $("preview").alt=designer.active() ? "Design page "+activePage : "Report page "+page+" of "+total;
            if(!designer.active()) $("stage").scrollTop=0;
            $("status").textContent=context.edit ? "PDF preview" : "";
        } catch(e) {
            if(active!==controller || active.signal.aborted) return;
            $("error").textContent=e.message;
            $("links").replaceChildren();
            $("error").hidden=false;
            $("preview").hidden=true;
            if(designer.active()) {
                designer.setTableBounds({});
                zoom();
            }
            $("status").textContent="";
        }
    }
    function navigate(page) {
        if(designer.active()) return designer.goTo(page);
        return refresh(Math.min(total, Math.max(1,page)));
    }
    $("prev").onclick=()=>navigate(Number($("index").value)-1);
    $("next").onclick=()=>navigate(Number($("index").value)+1);
    $("index").onchange=()=>navigate(Math.floor(Number($("index").value)||1));
    $("apply").onclick=()=>refresh(1);
    window.BIPrint={open,load,suspend,formatTable,
        checkLayout:(candidate,signal)=>request("preview",1,signal,candidate),
        download:format=>request(format,format==="pdf"?1:activePage)};
})();
