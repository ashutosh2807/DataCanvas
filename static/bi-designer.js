// Place objects over the actual PDF preview. All positions are in thousandths
// of the printable detail area, independent of the screen's zoom and DPI.
(() => {
    "use strict";
    const $ = id => document.getElementById("bd-"+id);
    const report = id => document.getElementById("br-"+id);
    const draw = document.getElementById("br-draw");
    const paper = document.getElementById("br-paper");
    const kinds = {table:"Table", label:"Text box", field:"Field", bar:"Chart", image:"Image", link:"Link", line:"Line", box:"Shape"};
    const shapes = {rect:"Rectangle", rounded:"Rounded rectangle", ellipse:"Ellipse", triangle:"Triangle",
        diamond:"Diamond", hexagon:"Hexagon", arrow:"Right arrow"};
    const area = $("area"), fields = $("fields");
    const strip=$("page-strip"), tabs=$("page-tabs"), tip=$("page-tip"), moveHint=tip.textContent;
    const clamp = (v,a,b) => Math.min(b,Math.max(a,v));
    const active = () => !area.hidden;
    let settings, change, selected, past=[], future=[], drag=null, current=1;
    // The primary index drives keyboard focus. A multi-selection is local to
    // one page and never enters the report data sent to the renderer.
    let group=null, anchor=-1;
    const indices=()=>group ? [...group].sort((a,b)=>a-b) : selected>=0 ? [selected] : [];
    const chosen = () => settings.items[selected];
    const tablesSelected = () => chosen()?.kind==="table" &&
        (!group || indices().every(i=>settings.items[i].kind==="table"));
    const onPage = item => (item.page ?? 1)===current;
    const selectedNode = () => area.querySelector('[data-index="'+selected+'"]');
    let activeCell=null;
    // Fitted positions belong to this preview only. Keep authored frames for
    // undo, changing datasets, and switching back to manual layout.
    const fitted=new WeakMap();
    const coords=["x","y","w","h"];
    const sameFrame=(a,b)=>coords.every(key=>a[key]===b[key]);
    function frame(item) {
        const fit=settings.autoAdjust && fitted.get(item);
        return fit && sameFrame(item,fit.original) ? fit.display : item;
    }
    function pageSummary(pages=1,frames={}) {
        const tables=Object.values(frames).filter(f=>f.rows!==undefined);
        const message=[];
        if(tables.length===1 && tables[0].rows>0) {
            const {shown,rows}=tables[0];
            message.push(shown.toLocaleString()+" of "+rows.toLocaleString()+" "+(rows===1?"row":"rows")+" on this page");
        }
        if(pages>1) message.push("Continues on "+(pages-1)+" more "+(pages===2?"page":"pages"));
        $("view-pages").hidden=pages<=1;
        $("flow-info").textContent=message.join(" · ") || (settings.autoAdjust ?
            "Table heights follow the data. Overlapping items move apart." :
            "Turn on to fit table rows and prevent overlaps.");
    }
    function setTableBounds(bounds,frames,pages) {
        if(!active()) return;
        pageSummary(pages,frames);
        Array.from(area.children).forEach((node,i)=>{
            const item=settings.items[node.dataset.index];
            node.cellBounds=bounds[i];
            const fit=frames?.[i];
            if(fit) {
                const {x,y,w,h}=fit;
                const original=Object.fromEntries(coords.map(key=>[key,item[key]]));
                fitted.set(item,{original,display:{x,y,w,h}});
                if(fit.rows!==undefined)
                    node.title=fit.shown.toLocaleString()+" of "+fit.rows.toLocaleString()+" rows here · Double-click to "+
                        (item.manual?"edit":"format")+" cells";
            } else fitted.delete(item);
            if(!drag) place(node,frame(item));
        });
        if(!drag && chosen()) for(const key of coords) {
            const input=$("coord-"+key);
            if(input && input!==document.activeElement) input.value=frame(chosen())[key]/10;
        }
        if(activeCell) showCell(selectedNode(),activeCell.row,activeCell.col);
    }
    function selectCell(node,event) {
        const edges=node?.cellBounds;
        if(!edges || event.target.dataset.edge) return showCell(node,-1,-1);
        const rect=node.getBoundingClientRect();
        function interval(values,ratio) {
            return values.findIndex((v,i)=>v<=ratio*10000 && ratio*10000<values[i+1]);
        }
        const row=interval(edges.y,(event.clientY-rect.top)/rect.height);
        const col=interval(edges.x,(event.clientX-rect.left)/rect.width);
        showCell(node,row,col);
    }
    function showCell(node,row,col) {
        activeCell=null;
        area.querySelector(".bd-cell-outline")?.remove();
        const edges=node?.cellBounds;
        if(edges && row>=0 && col>=0 && row+1<edges.y.length && col+1<edges.x.length) {
            activeCell={row,col};
            const outline=document.createElement("i");
            outline.className="bd-cell-outline";
            Object.assign(outline.style,{left:edges.x[col]/100+"%",width:(edges.x[col+1]-edges.x[col])/100+"%",
                top:edges.y[row]/100+"%",height:(edges.y[row+1]-edges.y[row])/100+"%"});
            node.append(outline);
        }
        const button=$("cell-style");
        if(button) button.textContent=activeCell?"More cell formatting…":"Format cells, rows & columns";
        quickCell();
    }
    function selectedFormat() {
        const item=chosen();
        return BICellStyles.cellFormat(item,item.tableStyle||{},BITableStyles.defaultsFor(item),activeCell.row,activeCell.col);
    }
    function updateCell(changes) {
        if(!activeCell) return;
        const item=chosen(), key=activeCell.row+":"+activeCell.col;
        const style=item.tableStyle||{}, cells={...style.cells};
        if(!cells[key] && Object.keys(cells).length>=10000) {
            $("hint").textContent="You can format up to 10,000 individual cells. Use a row or column style for larger selections.";
            $("hint").scrollIntoView({block:"nearest"});
            return;
        }
        remember();
        if(changes) cells[key]={...cells[key],...changes};
        else delete cells[key];
        item.tableStyle={...style,cells};
        commit(false);
        quickCell();
    }
    function quickCell() {
        const controls=$("quick-cell");
        if(!controls) return;
        controls.hidden=!activeCell;
        if(!activeCell) return;
        const {row,col}=activeCell, props=selectedFormat();
        controls.querySelector("strong").textContent=row?"Cell "+BISheet.address(row-1,col):"Heading "+BISheet.address(0,col).slice(0,-1);
        for(const key of ["bold","italic","underline"]) {
            const button=$("quick-"+key);
            button.setAttribute("aria-pressed",String(props[key]));
            button.onclick=()=>updateCell({[key]:!props[key]});
        }
        for(const key of ["bg","color","size"]) {
            const box=$("quick-"+key);
            if(document.activeElement!==box) box.value=props[key];
            box.onchange=()=>{
                if(!box.value || !box.checkValidity()) { box.value=props[key]; return; }
                updateCell({[key]:key==="size"?Number(box.value):box.value});
            };
        }
        $("quick-clear").onclick=()=>updateCell(null);
    }
    // Insert an editable template at the caret, never a copy of today's value.
    function parameterPicker(input) {
        const label=input.closest("label");
        if (label.parentElement.classList.contains("bd-parameter")) label.parentElement.replaceWith(label);
        const values=Object.entries(window.BIParameters?.labels() || {});
        const wrap=document.createElement("div");
        wrap.className="bd-parameter";
        const picker=document.createElement("select");
        picker.setAttribute("aria-label","Insert parameter into "+(input.getAttribute("aria-label") || label.firstChild.textContent));
        picker.add(new Option("+ Insert",""));
        picker.add(new Option("Workbook cell…","@cell"));
        picker.options[0].disabled=true;
        for (const [name,value] of values) {
            const token=":"+name;
            picker.add(new Option((window.BIParameters.displayName?.(name) || token)+"  ·  "+value,token));
        }
        for (const [name,value] of values) {
            if(!/^[A-Za-z_]\w*$/.test(name)) continue;
            const group=document.createElement("optgroup");
            group.label=window.BIParameters.displayName?.(name) || name;
            const expressions=/^\d\d-\d\d-\d{4}(?: |$)/.test(value) ? [
                ["Previous day",name+"-1"],["Next day",name+"+1"],
                ["Start of month","MONTHSTART("+name+")"],["End of month","MONTHEND("+name+")"],
                ["Day, month and year",'FORMAT('+name+',"DD MMM YYYY")']
            ] : [
                ["Uppercase","UPPER("+name+")"],["Lowercase","LOWER("+name+")"],
                ["Trim spaces","TRIM("+name+")"]
            ];
            for(const [caption,expression] of expressions) group.append(new Option(caption,"[="+expression+"]"));
            picker.append(group);
        }
        const printed=document.createElement("optgroup");
        printed.label="Printed page";
        for(const [caption,token] of [["Print date","{date}"],["Previous day","{date-1}"],
            ["Next day","{date+1}"],["Page number","{page}"],["Generated by","{generated_by}"],
            ["Generated time","{generated_time}"]]) printed.append(new Option(caption,token));
        picker.append(printed);
        picker.oninput=event=>event.stopPropagation();
        picker.onchange=()=>{
            const value=picker.value;
            picker.value="";
            const start=input.selectionStart, end=input.selectionEnd;
            if(value==="@cell") return BIReportCell.pick(ref=>insertToken(ref.token,start,end));
            insertToken(value,start,end);
        };
        function insertToken(value,start,end) {
            const token=(/[\w$#:]/.test(input.value.charAt(start-1)) ? " " : "") + value +
                (/[\w$#]/.test(input.value.charAt(end)) ? " " : "");
            input.focus();
            if (input.maxLength>=0 && input.value.length+token.length-(end-start)>input.maxLength) {
                input.setCustomValidity("Shorten the text to make room for this parameter.");
                input.reportValidity();
                input.setCustomValidity("");
                return;
            }
            input.setRangeText(token,start,end,"end");
            input.dispatchEvent(new Event("input",{bubbles:true}));
        };
        label.replaceWith(wrap);
        wrap.append(label,picker);
    }
    function dismissOverlays() {
        for(const [panel,close] of [["fields","workbook"],["settings","close"]]) {
            if(!report(panel).hidden && getComputedStyle(report(panel)).position==="absolute") report(close).click();
        }
    }
    function propertiesPane(open) {
        if(open) dismissOverlays();
        $("side").hidden=!open;
        $("properties").setAttribute("aria-expanded",String(open));
    }
    $("properties").onclick=()=>propertiesPane($("side").hidden);
    $("collapse").onclick=()=>propertiesPane(false);
    // The ruler uses the same printable width percentages as the position fields.
    function ruler() {
        $("scale").hidden=!active() || !$("ruler").checked;
    }
    $("ruler").onchange=ruler;
    $("guides").onchange=()=>paper.classList.toggle("bd-no-guides",!$("guides").checked);
    for(let value=0;value<=100;value+=10) {
        const tick=document.createElement("span");
        tick.textContent=value+"%";
        $("scale").append(tick);
    }
    const labelOf = (item,i) => (i+1) + " · " + (item.manual ? "Manual table" :
        item.kind==="box" ? shapes[item.shape||"rect"] : kinds[item.kind]) + "  " +
        (item.title || item.text || item.cell || "").replace(/\s+/g," ").slice(0,32);
    function textStyles() {
        const accent=settings.accent||"#225876";
        const body={font:"sans",size:12,bold:false,italic:false,underline:false,color:"#1C3548",align:"left",
            valign:"top",wrap:true,padding:0,filled:false,strokeWidth:0};
        return {
            body,
            title:{...body,size:26,bold:true},
            heading:{...body,size:20,bold:true,color:accent},
            subheading:{...body,size:15,bold:true,color:accent},
            banner:{...body,size:16,bold:true,color:"#FFFFFF",filled:true,background:accent,padding:4,valign:"middle"},
        };
    }
    for(const key of ["title","subtitle","footer","dateText","pageText"]) {
        const input=$(key);
        input.readOnly=true;
        input.title="Double-click to edit on all pages. Right-click for properties.";
        input.onfocus=()=>{if(active()) select(-1);};
        input.ondblclick=()=>{
            input.readOnly=false;
            input.focus({preventScroll:true});
            input.select();
        };
        input.onblur=()=>{input.readOnly=true;};
        input.oninput=()=>{
            const origin=report(key);
            origin.value=input.value;
            origin.dispatchEvent(new Event("input",{bubbles:true}));
        };
        input.onkeydown=e=>{
            if((key==="title" || key==="dateText") && input.readOnly && (e.key==="Delete" || e.key==="Backspace")) {
                e.preventDefault();
                return hideBand(key==="title"?"title":"date");
            }
            if(input.readOnly && (e.key==="F2" || e.key==="Enter") && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                return input.ondblclick();
            }
            if(e.key==="Enter" || e.key==="Escape") input.blur();
        };
    }
    function pageGeometry(options) {
        let [w,h]=({A4:[595.28,841.89], A3:[841.89,1190.55], Letter:[612,792]})[options.paper] || [595.28,841.89];
        if(options.orientation==="landscape") [w,h]=[h,w];
        const style=options.heading || {};
        const left=style.marginLeft||36, rightGap=style.marginRight||36;
        const topMargin=style.marginTop||36, bottomMargin=style.marginBottom||20;
        const header=options.headerVisible!==false, footer=options.footerVisible!==false;
        const titleExtra=style.titleVisible===false ? 0 : Math.max(0,(options.headerSize||19)-24);
        const headerSpace=header && !style.freeHeader ? Math.max(style.headerHeight||54,(options.subtitle ? 70 : 54)+titleExtra) : 0;
        const footerSpace=footer || BIBooks.limited() ? style.footerHeight||40 : 16;
        return {w,h,style,left,rightGap,topMargin,bottomMargin,header,footer,headerSpace,footerSpace,titleExtra};
    }
    // Keep the fixed title out of a date box that is still in the header.
    // Release its space as soon as the author drags it into the page body.
    function titleInsets(geometry,center) {
        const {w,h,left,rightGap,topMargin,bottomMargin,footerSpace,style,titleExtra}=geometry;
        const span=w-left-rightGap, depth=h-topMargin-bottomMargin-footerSpace;
        let start=0, end=settings.dateVisible===false?0:style.dateWidth||98;
        if(style.freeHeader) for(const item of settings.items) {
            if(!onPage(item) || item.kind!=="label" || !item.dateFormat || item.y*depth/1000>=35+titleExtra) continue;
            if(item.x>=500) end=Math.max(end,span*(1000-item.x)/1000);
            else if(item.x+item.w<=500) start=Math.max(start,span*(item.x+item.w)/1000);
        }
        if(center) start=end=Math.min(Math.max(start,end),(span-96)/2);
        return {start,end};
    }
    function page(options, edited=false) {
        if(edited) remember();
        settings=options;
        const geometry=pageGeometry(options);
        const {w,h,style,left,rightGap,topMargin,bottomMargin,header,footer,headerSpace,footerSpace,titleExtra}=geometry;
        paper.style.aspectRatio=w+"/"+h;
        paper.classList.toggle("bd-free-header",!!style.freeHeader);
        const pct=(v,max)=>100*v/max+"%";
        area.style.inset=[pct(topMargin+headerSpace,h),pct(rightGap,w),pct(bottomMargin+footerSpace,h),pct(left,w)].join(" ");
        $("scale").style.insetInline=pct(left,w)+" "+pct(rightGap,w);
        for(const [edge,show,y] of [["header",header,topMargin],["footer",footer,h-bottomMargin-24]]) {
            const target=$(edge+"-line");
            target.hidden=!show || style[edge+"Line"]===false;
            Object.assign(target.style,{top:pct(y,h),left:pct(left,w),width:pct(w-left-rightGap,w)});
        }
        // Match the PDF header baselines. Empty subtitle space stays available
        // to click, and the paper adjusts as soon as a subtitle is entered.
        function band(key, top, height, size, reserve, visible, align, bold=false, right=false, inset=0) {
            const input=$(key);
            input.hidden=!visible;
            const value=(right ? style[key] : settings[key]) || "";
            if(input.value!==value) input.value=value;
            const family=top>h/2 ? style.footerFont : style.headerFont;
            const part=key.replace("Text","");
            Object.assign(input.style,{top:pct(top,h),left:pct(right?w-rightGap-reserve:left+inset,w),
                width:pct(right?reserve:w-left-rightGap-reserve-inset,w),textAlign:align||"left",
                fontWeight:(style[part+"Bold"]??bold)?"bold":"normal",fontStyle:style[part+"Italic"]?"italic":"normal",
                textDecoration:style[part+"Underline"]?"underline":"none",
                fontFamily:family==="serif"?"serif":family==="mono"?"monospace":"Arial,sans-serif",
                height:pct(height,h), fontSize:"max(11px,"+(100*size/w)+"cqw)"});
        }
        const center=style.titleAlign==="center" && style.titleVisible!==false;
        const dateWidth=settings.dateVisible===false ? 0 : Math.min(style.dateWidth||98,center?(w-left-rightGap-96)/2:Infinity);
        const {start,end}=titleInsets(geometry,center);
        const pageWidth=settings.pageNumbers===false ? 0 : style.pageWidth||80;
        band("title",topMargin+4,31+titleExtra,settings.headerSize||19,end,header && style.titleVisible!==false,style.titleAlign,style.titleBold!==false,false,start);
        band("dateText",topMargin+4,31,style.dateSize||9,dateWidth,header && dateWidth,"right",false,true);
        band("subtitle",topMargin+35+titleExtra,18,style.subtitleSize||10,0,header,style.subtitleAlign);
        band("footer",h-bottomMargin-24,26,settings.footerSize||8,pageWidth,footer && style.footerTextVisible!==false,style.footerAlign,style.footerBold);
        band("pageText",h-bottomMargin-24,26,settings.footerSize||8,pageWidth,footer && pageWidth,"right",true,true);
        $("title-box").disabled=!header || style.titleVisible===false;
        $("date-box").disabled=!header || !dateWidth;
    }
    function hideBand(part) {
        const visible=report(part+"Visible");
        if(visible.checked) visible.click();
        select(-1);
        focusSelection();
    }
    // Grow a label when increasing its type size, without shrinking a frame
    // the author has already positioned. Measure in page points, not zoomed pixels.
    function fitLabelHeight(item,includeHeader=false) {
        const {w,h,left,rightGap,topMargin,bottomMargin,headerSpace,footerSpace}=pageGeometry(settings);
        const depth=h-topMargin-bottomMargin-(includeHeader?0:headerSpace)-footerSpace;
        const inset=2*((item.padding||0)+(item.strokeWidth||0));
        const width=(w-left-rightGap)*item.w/1000-inset;
        const pt=item.size||12;
        const ctx=document.createElement("canvas").getContext("2d");
        const family=({mono:"Courier New",serif:"Times New Roman"})[item.font]||"Arial";
        ctx.font=(item.italic?"italic ":"")+(item.bold?"bold ":"")+pt+"px "+family;
        let lines=0;
        for(const paragraph of (item.text||"").split(/\r?\n/)) {
            lines++;
            if(!item.wrap || width<=0) continue;
            let line="";
            for(const word of paragraph.trim().split(/\s+/)) {
                const next=line?line+" "+word:word;
                if(line && ctx.measureText(next).width>width) {
                    lines++;
                    line=word;
                } else line=next;
            }
        }
        const needed=Math.ceil(1000*(inset+(pt+2)*lines)/depth);
        item.h=Math.min(1000-item.y,Math.max(item.h,needed));
    }
    function replaceBand(part) {
        if(!active() || $(part+"-box").disabled) return;
        propertiesPane(true);
        if(settings.items.length>=480 || settings.items.filter(onPage).length>=48) {
            $("hint").textContent="Remove an object before adding a text box. The existing "+part+" is unchanged.";
            $("hint").scrollIntoView({block:"nearest"});
            return;
        }
        const geometry=pageGeometry(settings);
        const {w,h,style,left,rightGap,topMargin,bottomMargin,headerSpace,footerSpace}=geometry;
        const depth=h-topMargin-bottomMargin-footerSpace, span=w-left-rightGap;
        const date=part==="date", size=date ? style.dateSize||9 : settings.headerSize||19;
        const center=style.titleAlign==="center" && style.titleVisible!==false;
        const width=date ? Math.min(style.dateWidth||98,center?(span-96)/2:Infinity) : titleInsets(geometry,true).end;
        const inset=Math.round(1000*width/span);
        const text=date ? style.dateText||"{date}" : settings.title || document.getElementById("bi-name").value || "Report title";
        const box={kind:"label",...textStyles().body,text,page:current,repeat:true,size,align:date?"right":"center",valign:"middle",
            font:style.headerFont||"sans",bold:style[part+"Bold"]??!date,italic:!!style[part+"Italic"],
            underline:!!style[part+"Underline"],color:style[part+"Color"]||(date?"#536979":"#182934"),
            x:date?1000-inset:inset,w:date?inset:1000-2*inset,y:Math.round(4000/depth),h:Math.ceil(1000*Math.max(31,size+6)/depth)};
        if(date) box.dateFormat=style.dateFormat||"auto";
        fitLabelHeight(box,true);
        remember();
        // Opening the header to freely placed objects changes the origin of
        // the design canvas. Preserve the printed positions on every page.
        const items=settings.items.map(item=>{
            if(!headerSpace) return item;
            const y=Math.round(item.y+(1000-item.y)*headerSpace/depth);
            const height=Math.max(2,Math.ceil(item.h*(depth-headerSpace)/depth));
            return {...item,y:Math.min(y,1000-height),h:height};
        });
        selected=anchor=items.push(box)-1;
        group=null;
        collapsed.delete("Appearance");
        const next={...settings,items,heading:{...style,freeHeader:true}};
        if(date) next.dateVisible=false;
        else next.heading.titleVisible=false;
        page(next);
        commit(true,true);
        focusSelection();
    }
    for(const part of ["title","date"]) $(part+"-box").onclick=()=>replaceBand(part);
    function close(reset=false) {
        cancelPainter();
        if(drag) finishDrag(null,true);
        strip.hidden=true;
        $("fit").hidden=true;
        group=null;
        anchor=-1;
        for(const target of [area,$("tools"),$("side"),$("properties"),$("scale"),$("pages"),$("page-text")]) target.hidden=true;
        report("page-label").textContent="Page";
        area.replaceChildren();
        fields.replaceChildren();
        $("list").replaceChildren();
        paper.style.aspectRatio="";
        paper.classList.remove("bd-open","bd-free-header");
        $("title-options").hidden=true;
        $("date-options").hidden=true;
        draw.setAttribute("aria-pressed","false");
        draw.querySelector("span").textContent="Design report";
        settings=change=null;
        // Switching layers keeps edits undoable within the same draft.
        if (reset) {
            current=1;
            selected=-1;
            past=[]; future=[];
        }
    }
    function initial(options) {
        const sources = options.sections?.length ? options.sections : BIBooks.reportTables();
        const bands=[];
        for (const section of sources.length ? sources : [{sheet:0}]) {
            if(!bands.length || section.position!=="beside" || bands.at(-1).length===2) bands.push([]);
            bands.at(-1).push(section);
        }
        // Give longer tables more height than short summaries on conversion.
        const weights=bands.map(band=>Math.max(...band.map(spec=>{
            const [start,end]=(spec.range||"").toUpperCase().split(":").map(BISheet.parse);
            const rows=start && end ? end.row-start.row+1 : 12;
            return clamp(rows + Number(!!spec.total) + Number(!!spec.title),4,16);
        })));
        const pages=[];
        bands.forEach((band,index)=>{
            if(!pages.length || band[0].position==="page") pages.push({total:0,y:0,number:pages.length+1});
            pages.at(-1).total+=weights[index];
        });
        let group;
        return bands.flatMap((band,index)=>{
            if(!group || band[0].position==="page") group=pages.shift();
            const height=Math.floor(1000*weights[index]/group.total);
            const items=band.map((spec,column)=>({
                kind:"table",sheet:spec.sheet,title:spec.title || "",range:spec.range || "",
                bindingId:spec.bindingId, tableStyle:spec.tableStyle, page:group.number,
                total:!!spec.total, color:options.accent||"#225876",
                x:column*510, y:group.y, w:band.length===2?490:1000, h:Math.max(2,height-10),
            }));
            group.y+=height;
            return items;
        });
    }
    function start(options,onChange) {
        if (active()) return;
        const existing=options.layout==="design";
        $("title-options").hidden=false;
        $("date-options").hidden=false;
        const items = structuredClone(existing ? options.items || [] : initial(options));
        for(const target of [area,$("tools"),$("properties"),$("pages"),$("page-text")]) target.hidden=false;
        report("page-label").textContent="Design page";
        propertiesPane(true);
        ruler();
        paper.classList.add("bd-open");
        draw.querySelector("span").textContent="Preview";
        draw.setAttribute("aria-pressed","true");
        if (!existing) {
            past=[]; future=[];
            current=1;
            selected=-1;
        }
        const pageCount=existing ? options.pageCount || 1 : items.at(-1)?.page || 1;
        current=clamp(current,1,pageCount);
        if (!items[selected] || !onPage(items[selected])) selected=items.findIndex(onPage);
        page({...options,layout:"design",items,pageCount,
            sections:options.sections?.filter(s=>s.sheet>=0)});
        change=onChange;
        paint();
        // Entering Design is a preview of the converted frames. The first
        // actual change publishes them to the draft.
        return settings;
    }
    // Retain only the current page's objects for quick editing. Earlier blank
    // slots keep {page} and the printed page number aligned in Design.
    function previewLayout() {
        return {...settings, pageCount:current, items:settings.items.filter(onPage)};
    }
    function snapshot() {
        return {layout:{...settings,items:settings.items.map(item=>({...item}))},selected,current,
            group:group && new Set(group),anchor};
    }
    function remember(before=snapshot()) {
        past.push(before);
        if(past.length>50) past.shift();
        future=[];
    }
    function restore(stack,destination) {
        cancelPainter();
        if(!stack.length) return;
        destination.push(snapshot());
        const step=stack.pop();
        selected=step.selected;
        group=step.group;
        anchor=step.anchor;
        const switched=current!==step.current;
        if(switched) report("preview").hidden=true;
        current=step.current;
        page(step.layout);
        commit(true,switched);
        if(switched) selectedNode()?.scrollIntoView({block:"nearest",inline:"nearest"});
    }
    function commit(rebuild=true, immediate=false) {
        if(settings.heading?.freeHeader) page(settings);
        if(rebuild) paint();
        else {
            const item=chosen();
            const node=selectedNode();
            place(node,frame(item));
            node.setAttribute("aria-label",labelOf(item,selected));
            $("list").selectedOptions[0].textContent=labelOf(item,selected);
            buttons();
        }
        change(settings,false,immediate);
    }
    $("undo").onclick=()=>restore(past,future);
    $("redo").onclick=()=>restore(future,past);
    $("adjust").onchange=()=>{
        remember();
        settings.autoAdjust=$("adjust").checked;
        commit(true,true);
    };
    $("view-pages").onclick=()=>draw.click();
    $("auto").onclick=()=>{
        if(!confirm("Return to automatic layout? This removes the custom objects and restores your table ranges.")) return;
        const {items,pageCount,autoAdjust,...options}=settings;
        change({...options,layout:"flow"});
        draw.click();
        document.getElementById("br-design").click();
    };
    function pageControls() {
        $("fit").hidden=false;
        $("adjust").checked=!!settings.autoAdjust;
        pageSummary();
        report("index").value=current;
        report("index").max=settings.pageCount;
        report("pages").textContent="of "+settings.pageCount;
        report("prev").disabled=$("page-left").disabled=current===1;
        report("next").disabled=$("page-right").disabled=current===settings.pageCount;
        $("add-page").disabled=settings.pageCount>=100;
        $("remove-page").disabled=settings.pageCount===1;
        strip.hidden=settings.pageCount===1;
        if(strip.hidden) return;
        if(tabs.childElementCount!==settings.pageCount) {
            tabs.replaceChildren();
            for(let i=1;i<=settings.pageCount;i++) {
                const button=document.createElement("button");
                button.type="button";
                button.textContent="Page "+i;
                button.dataset.page=i;
                button.title="Open page "+i+" or drop objects here to keep their positions";
                button.onclick=()=>{ if(current!==i && !drag) goTo(i); };
                tabs.append(button);
            }
        }
        tabs.querySelector("[aria-current]")?.removeAttribute("aria-current");
        const tab=tabs.children[current-1];
        tab.setAttribute("aria-current","page");
        tab.scrollIntoView({block:"nearest",inline:"nearest"});
        tip.textContent=moveHint;
    }
    function fitsPage(items) {
        return items.length<=48 && items.filter(o=>o.kind==="table" || o.kind==="bar").length<=24;
    }
    function canMoveTo(number,objects) {
        return fitsPage(settings.items.filter(o=>(o.page||1)===number).concat(objects));
    }
    // Both the page tabs and the properties menu move the selection in one
    // step. Page coordinates stay relative to the printable area at any zoom.
    function moveSelection(number,before) {
        const objects=indices().map(i=>settings.items[i]);
        if(number===current || !canMoveTo(number,objects)) return false;
        remember(before);
        current=number;
        anchor=selected;
        for(const object of objects) object.page=number;
        report("preview").hidden=true;
        commit(true,true);
        focusSelection();
        selectedNode().scrollIntoView({block:"nearest",inline:"nearest"});
        return true;
    }
    function goTo(number, edited=false) {
        dismissOverlays();
        current=clamp(number,1,settings.pageCount);
        if(settings.heading?.freeHeader) page(settings);
        group=null;
        anchor=-1;
        selected=settings.items.findIndex(onPage);
        report("stage").scrollTop=0;
        report("preview").hidden=true;
        paint();
        change(settings,!edited);
    }
    $("add-page").onclick=()=>{
        remember();
        for (const item of settings.items) if(item.page>current) item.page++;
        settings.pageCount++;
        goTo(current+1,true);
    };
    async function installLayout(design,placement,signal) {
        const replace=placement==="replace", drop=placement==="page";
        const first=replace?1:current+(drop?0:1);
        const count=replace?design.pageCount:settings.pageCount+design.pageCount-Number(drop);
        if(count>100) throw new Error("A design can have up to 100 pages.");
        const kept=replace?[]:settings.items.filter(item=>!drop||!onPage(item)).map(item=>{
            const p=item.page||1;
            return p>current?{...item,page:p+design.pageCount-Number(drop)}:item;
        });
        const items=kept.concat(design.items.map(item=>({...item,page:first+(item.page||1)-1})));
        if(items.length>480) throw new Error("A report can have up to 480 objects.");
        const next={...(replace?design:settings),items,pageCount:count,layout:"design"};
        if(new Blob([JSON.stringify(next)]).size>4000000) throw new Error("Use a smaller logo or fewer pages.");
        if(signal) {
            const owner=settings;
            await BIPrint.checkLayout(next,signal);
            if(signal.aborted || owner!==settings || !active()) return;
        }
        cancelPainter();
        remember();
        current=first;
        group=null;
        selected=anchor=items.findIndex(onPage);
        report("stage").scrollTop=0;
        page(next);
        commit(true,true);
        focusSelection();
    }
    $("duplicate-page").onclick=async()=>{
        try { await installLayout({items:structuredClone(settings.items.filter(onPage)).map(item=>({...item,page:1})),pageCount:1},"after"); }
        catch(e) { $("hint").textContent=e.message; propertiesPane(true); }
    };
    $("layouts").onclick=()=>BILayouts.open(settings,current,installLayout);
    $("remove-page").onclick=()=>{
        if(settings.items.some(onPage) && !confirm("Remove design page "+current+" and all its objects?")) return;
        remember();
        settings.items=settings.items.filter(item=>!onPage(item));
        for(const item of settings.items) if(item.page>current) item.page--;
        settings.pageCount--;
        goTo(current,true);
    };
    function reorder(delta) {
        remember();
        for(const item of settings.items) {
            if(onPage(item)) item.page=current+delta;
            else if((item.page ?? 1)===current+delta) item.page=current;
        }
        current+=delta;
        commit();
    }
    $("page-left").onclick=()=>reorder(-1);
    $("page-right").onclick=()=>reorder(1);
    function buttons() {
        $("delete").disabled=!chosen();
        $("painter").disabled=!!group || !brush && !paintGroup(chosen());
        $("format-table").disabled=!tablesSelected();
        $("undo").disabled=!past.length;
        $("redo").disabled=!future.length;
        $("actions").hidden=!chosen();
        $("list").disabled=!$("list").options.length;
    }
    function place(node,item) {
        Object.assign(node.style,{left:item.x/10+"%",top:item.y/10+"%",width:item.w/10+"%",height:item.h/10+"%"});
    }
    function paint() {
        pageControls();
        area.replaceChildren();
        $("list").replaceChildren();
        settings.items.forEach((item,i)=>{
            if(!onPage(item)) return;
            const node=document.createElement("div");
            node.className="bd-object";
            node.tabIndex=0;
            node.role="button";
            node.setAttribute("aria-label",labelOf(item,i));
            node.dataset.kind=item.kind;
            node.dataset.index=i;
            if(item.bindingId) node.dataset.bindingId=item.bindingId;
            if(item.manual) {
                node.dataset.manual="true";
                node.title="Double-click to edit table cells";
            }
            for(const edge of ["se","s","e","n","w","sw","nw","ne"]){
                if(settings.autoAdjust && item.kind==="table" && edge!=="w" && edge!=="e") continue;
                const handle=document.createElement("span");
                handle.dataset.edge=edge;
                node.append(handle);
            }
            node.onpointerdown=e=>begin(e,i,node);
            node.onfocus=()=>{ if(i!==selected) select(i); };
            node.ondblclick=e=>{
                if(group || e?.shiftKey || e?.ctrlKey || e?.metaKey) return;
                if(item.kind==="label") return editText(node,item);
                if(item.manual) return editGrid(item);
                if(item.kind==="table") return formatTable("Cells");
                propertiesPane(true);
                $("side").scrollTop=0;
                fields.querySelector("[data-key]")?.focus();
            };
            node.onkeydown=e=>{
                if(e.target!==node) return;
                if((item.kind==="label" || item.kind==="table") && (e.key==="Enter" || e.key==="F2") && !e.ctrlKey && !e.metaKey) {
                    e.preventDefault();
                    node.ondblclick();
                    return;
                }
                const delta={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
                if(!delta) return;
                e.preventDefault();
                const d=e.shiftKey ? 10 : 1;
                const before=snapshot();
                if(!translate(before,d*delta[0],d*delta[1])) return;
                remember(before);
                commit(false);
                properties();
            };
            place(node,frame(item));
            area.append(node);
            $("list").add(new Option(labelOf(item,i),i));
        });
        select(selected,group,anchor>=0?anchor:selected);
    }
    function select(index,selection=null,origin=index) {
        activeCell=null;
        area.querySelector(".bd-cell-outline")?.remove();
        selected=index;
        group=selection?.size>1 ? selection : null;
        anchor=origin;
        $("list").value=String(index);
        area.classList.toggle("bd-multi",!!group);
        for(const el of area.children) {
            const id=Number(el.dataset.index);
            el.setAttribute("aria-pressed",String(group?group.has(id):id===index));
        }
        properties();
        $("side").scrollTop=0;
        buttons();
    }
    function focusSelection() {
        (selectedNode() || area).focus({preventScroll:true});
    }
    function shiftWithinPage(items,dx,dy) {
        return {
            x:clamp(dx,-Math.min(...items.map(i=>i.x)),1000-Math.max(...items.map(i=>i.x+i.w))),
            y:clamp(dy,-Math.min(...items.map(i=>i.y)),1000-Math.max(...items.map(i=>i.y+i.h)))
        };
    }
    function translate(before,dx,dy) {
        const ids=indices();
        const source=ids.map(i=>{
            const original=before.layout.items[i], fit=settings.autoAdjust && fitted.get(settings.items[i]);
            return fit && sameFrame(original,fit.original) ? fit.display : original;
        });
        const delta=shiftWithinPage(source,dx,dy);
        if(!drag && !delta.x && !delta.y) return false;
        for(const [index,i] of ids.entries()) {
            const item=settings.items[i], origin=source[index];
            item.x=origin.x+delta.x;
            item.y=origin.y+delta.y;
            item.h=origin.h;
            place(area.querySelector('[data-index="'+i+'"]'),item);
        }
        return !!(delta.x || delta.y);
    }
    function extend(index,event) {
        const toggle=event.ctrlKey || event.metaKey;
        const ids=new Set(toggle?indices():[]);
        const from=event.shiftKey && anchor>=0 ? anchor : index;
        if(event.shiftKey) {
            for(let i=Math.min(from,index);i<=Math.max(from,index);i++) {
                if(onPage(settings.items[i])) ids.add(i);
            }
        } else if(ids.has(index)) ids.delete(index);
        else ids.add(index);
        const primary=ids.has(index)?index:[...ids].at(-1)??-1;
        select(primary,ids,event.shiftKey?from:primary);
        focusSelection();
    }
    function selectPage() {
        const ids=new Set(Array.from(area.children,node=>Number(node.dataset.index)));
        select(ids.has(selected)?selected:ids.values().next().value??-1,ids);
        focusSelection();
    }
    $("list").onchange=()=>select(Number($("list").value));
    paper.oncontextmenu=e=>{
        if(!active() || e.target.closest("textarea,input:not([readonly])")) return;
        e.preventDefault();
        cancelPainter();
        const node=e.target.closest(".bd-object");
        const index=node?Number(node.dataset.index):-1;
        select(index,group?.has(index)?group:null);
        if(node) {
            node.focus({preventScroll:true});
            if(!group) selectCell(node,e);
            propertiesPane(true);
            $("side").scrollTop=0;
            return;
        }
        if(report("settings").hidden) report("design").click();
        const key=e.target.id?.replace(/^bd-/,"");
        const section=({title:"header",subtitle:"header",dateText:"date",pageText:"footer",footer:"footer",
            "header-line":"dividers","footer-line":"dividers"})[key] || "geometry";
        const panel=document.getElementById("bh-"+section);
        panel.open=true;
        const control=report(key) || panel;
        control.scrollIntoView({block:"nearest"});
        control.focus({preventScroll:true});
    };
    area.onpointerdown=e=>{
        if(e.target===area && !drag) { select(-1); focusSelection(); }
    };
    document.addEventListener("keydown",e=>{
        if(drag && e.key==="Escape") { e.preventDefault(); return finishDrag(null,true); }
        if(active() && brush && e.key==="Escape") { cancelPainter(); buttons(); return; }
        if(!active() || !chosen() || drag || e.defaultPrevented || e.repeat || e.ctrlKey || e.altKey || e.metaKey ||
            !["Delete","Backspace","Escape"].includes(e.key) || document.querySelector("dialog[open]")) return;
        if(e.target!==document.body && !e.target.closest("#bi-output")) return;
        if(e.target!==$("list") && e.target.closest("input,textarea,select,[contenteditable]")) return;
        e.preventDefault();
        if(e.key==="Escape") { select(-1); focusSelection(); return; }
        $("remove").click();
    });
    function editText(node,item) {
        if(node.querySelector("textarea")) return;
        const editor=document.createElement("textarea");
        editor.className="bd-inline";
        editor.setAttribute("aria-label","Edit text on page");
        editor.maxLength=4096;
        editor.value=item.text || "";
        const dimensions={A4:[595.28,841.89],A3:[841.89,1190.55],Letter:[612,792]};
        const scale=paper.clientWidth/dimensions[settings.paper || "A4"][settings.orientation==="landscape"?1:0];
        Object.assign(editor.style,{
            fontSize:Math.max(12,scale*(item.size||12))+"px", fontWeight:item.bold?"bold":"normal",fontStyle:item.italic?"italic":"normal",
            fontFamily:({mono:"monospace",serif:"serif"})[item.font] || "Arial,sans-serif",
            textAlign:item.align || "left",color:item.color || "#182934",
            background:item.filled ? item.background || "#E5EFF4" : "#fff",
            textDecoration:item.underline ? "underline" : "none"
        });
        editor.onpointerdown=e=>e.stopPropagation();
        editor.oninput=()=>{
            const control=fields.querySelector("textarea[data-key=text]");
            control.value=editor.value;
            control.dispatchEvent(new Event("input",{bubbles:true}));
        };
        editor.onkeydown=e=>{
            if(e.key==="Escape") {
                e.preventDefault();
                node.focus({preventScroll:true});
            }
        };
        editor.onblur=()=>editor.remove();
        node.append(editor);
        editor.focus({preventScroll:true});
        editor.select();
    }
    // Copy appearance only. Bindings, conditions, headings and geometry belong to the target.
    let brush=null;
    const paintGroup=item=>["field","label","link"].includes(item?.kind)?"text":
        ["box","line","table","bar"].includes(item?.kind)?item.kind:null;
    const paintKeys={
        text:"font size bold italic underline align valign color background filled padding stroke strokeWidth wrap",
        table:"font size bold headerSize titleSize spacing grid striped color ink",
        box:"color filled stroke strokeWidth",line:"color strokeWidth",bar:"font size color"
    };
    function cancelPainter() {
        brush=null;
        $("painter").setAttribute("aria-pressed","false");
        paper.classList.remove("bd-painting");
        $("painter").lastChild.textContent="Format painter";
    }
    $("painter").onclick=()=>{
        if(brush) { cancelPainter(); buttons(); return; }
        const item=chosen(), group=paintGroup(item);
        if(!group) return;
        brush={group,item:{...item},cell:activeCell?selectedFormat():null};
        if(group==="text") brush.item.underline=item.underline??item.kind==="link";
        $("painter").setAttribute("aria-pressed","true");
        $("painter").lastChild.textContent=brush.cell?"Pick cell":"Pick "+(group==="text"?"text":kinds[group].toLowerCase());
        paper.classList.add("bd-painting");
    };
    function applyPainter(index) {
        const target=settings.items[index], {group,item}=brush;
        if(group!==paintGroup(target)) {
            $("painter").lastChild.textContent="Pick "+(group==="text"?"text":kinds[group].toLowerCase())+" only";
            return;
        }
        remember();
        for(const key of paintKeys[group].split(" ")) {
            if(key in item) target[key]=item[key];
            else delete target[key];
        }
        if(group==="table") {
            const style={...item.tableStyle};
            for(const key of ["rules","labels","widths","groups"]) {
                if(target.tableStyle?.[key]) style[key]=target.tableStyle[key];
                else delete style[key];
            }
            target.tableStyle=style;
        }
        selected=index;
        cancelPainter();
        commit();
        selectedNode().focus({preventScroll:true});
    }
    function begin(e,index,node) {
        if(e.button!==0 || drag) return;
        if(brush?.cell) {
            e.preventDefault();
            if(!node.cellBounds) return;
            node.focus({preventScroll:true});
            if(index!==selected) select(index);
            selectCell(node,e);
            if(activeCell) {
                const style=brush.cell;
                cancelPainter();
                updateCell(style);
            }
            return;
        }
        if(brush) { e.preventDefault(); return applyPainter(index); }
        dismissOverlays();
        e.preventDefault();
        if(e.ctrlKey || e.metaKey || e.shiftKey) return extend(index,e);
        // Defer narrowing a selection until pointer-up so any member can drag it.
        const grouped=group?.has(index);
        if(grouped) {
            selected=index;
            $("list").value=String(index);
        }
        else if(group || index!==selected) select(index);
        node.focus({preventScroll:true});
        if(!grouped) selectCell(node,e);
        node.setPointerCapture(e.pointerId);
        drag={id:e.pointerId, x:e.clientX, y:e.clientY, box:area.getBoundingClientRect(),
            grouped,resize:e.target.dataset.edge, node, original:{...frame(chosen())}, before:snapshot()};
    }
    function pageUnderPointer(target) {
        // The moving frame captures pointer events, so e.target is always the
        // frame, even when the pointer is over a tab or a navigation arrow.
        if(target?.closest("#br-prev:enabled")) return current-1;
        if(target?.closest("#br-next:enabled")) return current+1;
        return Number(target?.closest("#bd-page-tabs button")?.dataset.page) || 0;
    }
    function highlightPage(e) {
        clearTimeout(drag.scrollTimer);
        const target=e && document.elementFromPoint(e.clientX,e.clientY);
        const number=pageUnderPointer(target);
        // Expose distant destinations by holding at either end of a long strip.
        if(number && tabs.contains(target) && tabs.scrollWidth>tabs.clientWidth) {
            const edge=tabs.getBoundingClientRect();
            const step=e.clientX<edge.left+16?-60:e.clientX>edge.right-16?60:0;
            if(step) drag.scrollTimer=setTimeout(()=>{
                const old=tabs.scrollLeft;
                tabs.scrollLeft+=step;
                if(tabs.scrollLeft!==old) highlightPage(e);
            },180);
        }
        if(number===(drag.target||0)) return;
        if(drag.target) tabs.children[drag.target-1].classList.remove("bd-target","bd-full");
        drag.target=number;
        tip.textContent=moveHint;
        if(!number || number===current) return;
        const valid=canMoveTo(number,indices().map(i=>settings.items[i]));
        tabs.children[number-1].classList.add(valid?"bd-target":"bd-full");
        tip.textContent=valid?"Release to move to page "+number:"Page "+number+" has no room for this selection.";
    }
    area.onpointermove=e=>{
        if(!drag || e.pointerId!==drag.id) return;
        const {original:a,resize,box,node}=drag;
        const step=$("snap").checked && !e.altKey ? 10 : 1;
        const snap=v=>Math.round(v/step)*step;
        const dx=(e.clientX-drag.x)*1000/box.width;
        const dy=(e.clientY-drag.y)*1000/box.height;
        if(!node.classList.contains("moving") && Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<3) return;
        if(!resize && !strip.hidden) highlightPage(e);
        if(drag.grouped) {
            node.classList.add("moving");
            translate(drag.before,snap(dx),snap(dy));
            return;
        }
        const item=chosen();
        if(!node.classList.contains("moving") && settings.autoAdjust) Object.assign(item,a);
        if(resize) {
            const minW=Math.min(30,a.w), minH=Math.min(10,a.h);
            if(resize.includes("e")) item.w=clamp(snap(a.w+dx),minW,1000-a.x);
            if(resize.includes("s")) item.h=clamp(snap(a.h+dy),minH,1000-a.y);
            if(resize.includes("w")) {
                item.x=clamp(snap(a.x+dx),0,a.x+a.w-minW);
                item.w=a.x+a.w-item.x;
            }
            if(resize.includes("n")) {
                item.y=clamp(snap(a.y+dy),0,a.y+a.h-minH);
                item.h=a.y+a.h-item.y;
            }
        } else {
            item.x=clamp(snap(a.x+dx),0,1000-a.w);
            const fitHeight=settings.autoAdjust && item.kind==="table";
            item.y=clamp(snap(a.y+dy),0,1000-(fitHeight?2:a.h));
            if(fitHeight) item.h=Math.min(a.h,1000-item.y);
        }
        if(!node.classList.contains("moving")) showCell(node,-1,-1);
        node.classList.add("moving");
        place(node,item);
        for(const key of ["x","y","w","h"]) $("coord-"+key).value=item[key]/10;
    };
    function finishDrag(e,cancelled=false) {
        if(!drag || (e && drag.id!==e.pointerId)) return;
        const {node,original,before,grouped,resize}=drag;
        const moved=node.classList.contains("moving");
        const transfer=moved && !cancelled && !resize && !strip.hidden;
        const target=transfer?document.elementFromPoint(e.clientX,e.clientY):null;
        highlightPage(null);
        drag=null;
        node.classList.remove("moving");
        if(cancelled || (transfer && !report("stage").contains(target))) {
            // Never commit the transient drag position at the page edge. An
            // invalid drop or Escape restores all frames without an undo step.
            for(const i of indices()) Object.assign(settings.items[i],before.layout.items[i]);
            const number=pageUnderPointer(target);
            if(number && moveSelection(number,before)) return;
            paint();
            focusSelection();
            if(number && number!==current) tip.textContent="Page "+number+" is full. The selection stayed on page "+current+".";
            return;
        }
        if(grouped && !moved) {
            select(selected);
            selectCell(node,e);
            return;
        }
        if(moved && !sameFrame(chosen(),original)) {
            remember(before);
            commit(false);
        } else if(moved) for(const i of indices()) Object.assign(settings.items[i],before.layout.items[i]);
    }
    area.onpointerup=e=>finishDrag(e);
    area.onpointercancel=area.onlostpointercapture=e=>finishDrag(e,true);
    function insert(item) {
        return insertMany([item]);
    }
    function insertMany(additions) {
        propertiesPane(true);
        const local=settings.items.filter(onPage);
        if(settings.items.length+additions.length>480 || !fitsPage(local.concat(additions))){
            $("hint").textContent="Up to 48 objects including 24 tables or charts per page, and 480 per report.";
            $("hint").scrollIntoView({block:"nearest"});
            return;
        }
        remember();
        const ids=additions.map(item=>{item.page=current;return settings.items.push(item)-1;});
        selected=anchor=ids[0];
        group=ids.length>1?new Set(ids):null;
        commit(true,true);
        selectedNode().focus({preventScroll:true});
        selectedNode().scrollIntoView({block:"nearest",inline:"nearest"});
        return true;
    }
    function positionAt(item,x,y) {
        if(!Number.isFinite(x) || !Number.isFinite(y)) {
            // Keep click insertion useful on touchscreens. Try the initial
            // location, then open spaces beside or below the other frames.
            const frames=settings.items.filter(onPage);
            const available=(a,b)=>a+item.w<=1000 && b+item.h<=1000 && !frames.some(s=>
                a<s.x+s.w && a+item.w>s.x && b<s.y+s.h && b+item.h>s.y);
            if(available(item.x,item.y)) return item;
            const asc=(a,b)=>a-b;
            const xs=[20,0,...frames.map(f=>f.x+f.w+10)].sort(asc);
            const ys=[0,...frames.map(f=>f.y+f.h+10)].sort(asc);
            for(const top of ys) for(const left of xs) {
                if(available(left,top)) return {...item,x:left,y:top};
            }
            return item;
        }
        const box=area.getBoundingClientRect();
        item.x=clamp(Math.round((x-box.left)*1000/box.width),0,1000-item.w);
        item.y=clamp(Math.round((y-box.top)*1000/box.height),0,1000-item.h);
        return item;
    }
    function addBoundItem(spec,x,y) {
        if(!active() || !["table","field"].includes(spec.kind)) return false;
        const item={kind:spec.kind,bindingId:spec.bindingId,sheet:spec.sheet,x:20,y:40};
        if(spec.kind==="table") {
            Object.assign(item,{range:spec.range || "", title:spec.title || "",
                w:920,h:450,color:settings.accent || "#225876"});
        } else {
            Object.assign(item,{cell:spec.cell, text:"", size:16,bold:true,w:360,h:95,color:"#1C3548"});
        }
        return !!insert(positionAt(item,x,y));
    }
    area.ondblclick=e=>{
        if(e.target!==area) return;
        const item={kind:"label",...textStyles().body, text:"",w:650,h:175};
        if(insert(positionAt(item,e.clientX,e.clientY))) editText(selectedNode(),item);
    };
    // Convert locally to a bounded raster. Neither a local path nor a URL is sent.
    function pickImage(replace) {
        const fileInput=$("file");
        const owner=settings;
        fileInput.value="";
        fileInput.onchange=async()=>{
            const file=fileInput.files[0];
            if(!file) return;
            try {
                if(!["image/png","image/jpeg","image/webp"].includes(file.type) || file.size>12*1024**2)
                    throw new Error("Choose a PNG, JPEG or WebP up to 12 MB.");
                const bitmap=await createImageBitmap(file);
                const canvas=document.createElement("canvas");
                let src;
                try {
                    let scale=Math.min(1,1600/Math.max(bitmap.width,bitmap.height));
                    do {
                        canvas.width=Math.max(1,Math.round(bitmap.width*scale));
                        canvas.height=Math.max(1,Math.round(bitmap.height*scale));
                        canvas.getContext("2d").drawImage(bitmap,0,0,canvas.width,canvas.height);
                        src=file.type==="image/jpeg" ? canvas.toDataURL("image/jpeg",.90) : canvas.toDataURL("image/png");
                        scale*=.75;
                    } while(src.length>1350000);
                } finally { bitmap.close(); }
                if(settings!==owner || !active()) return;
                const existing=settings.items.reduce((n,i)=>n+(i===replace ? 0 : (i.src?.length||0)),0);
                if(existing+src.length>3900000) throw new Error("Use smaller pictures or remove an image first.");
                const attrs={src,text:file.name.slice(0,140)};
                if(replace){
                    if(!settings.items.includes(replace)) return;
                    remember();
                    if(replace.logoSlot) {
                        Object.assign(replace,{kind:"image",fit:"contain"});
                        for(const key of ["logoSlot","background","stroke","strokeWidth"]) delete replace[key];
                    }
                    Object.assign(replace,attrs);
                    commit();
                } else {
                    const ratio=area.clientWidth/Math.max(1,area.clientHeight)*canvas.height/canvas.width;
                    const w=clamp(Math.round(400/ratio),30,240);
                    insert({...attrs,kind:"image",fit:"contain",x:730,y:20,w,h:clamp(Math.round(w*ratio),30,420)});
                }
            } catch(e) {
                $("hint").textContent=e.message || "Unable to load this image.";
            }
        };
        fileInput.click();
    }
    function addObject(kind,x,y) {
        if(kind==="image") return pickImage();
        const base={kind,x:20,y:Math.min(900,40+settings.items.filter(onPage).length*50),w:360,h:65,color:"#1C3548"};
        const accent=settings.accent||"#225876";
        const attrs={
            table:()=>({sheet:0,manual:BIManualTable.blank(),w:680,h:270,color:accent,grid:true}),
            bar:()=>({...BICharts.initial(chosen()),...(settings.items.some(onPage)?
                {y:250,w:600,h:530}:{y:35,w:960,h:520}),color:accent}),
            field:()=>({sheet:BIBooks.activeIndex(),cell:BISheet.selectionRange().split(":")[0],size:16,bold:true,h:95}),
            label:()=>({text:"Report text",size:12,bold:true,wrap:true,h:100}),
            paragraph:()=>({kind:"label",text:"Write your paragraph",...textStyles().body,w:850,h:200}),
            heading:()=>({kind:"label",text:"Section heading",...textStyles().heading,w:760,h:120}),
            link:()=>({text:"Open reference",size:11,color:"#1466AB",url:"",w:260,h:46}),
            line:()=>({w:930,h:30,color:accent}),
            box:()=>({shape:"rect",h:100,color:"#E5EFF4"}),
        };
        const item={...base,...attrs[kind]()};
        item.y=Math.min(item.y,1000-item.h);
        Object.assign(item,positionAt(item,x,y));
        if(kind==="bar") collapsed.delete("Chart setup");
        if(!insert(item)) return;
        $("side").scrollTop=0;
        selectedNode()?.focus({preventScroll:true});
    }
    const toolType="application/x-bi-tool";
    const tools=[...$("tools").querySelectorAll("[data-kind]")];
    for(const button of tools) {
        const kind=button.dataset.kind;
        button.onclick=()=>addObject(kind);
        if(kind==="image") continue;
        button.draggable=true;
        button.ondragstart=e=>{
            e.dataTransfer.effectAllowed="copy";
            e.dataTransfer.setData(toolType,kind);
        };
    }
    area.addEventListener("dragover",e=>{
        if(!e.dataTransfer.types.includes(toolType)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect="copy";
        area.classList.add("br-accept");
    });
    area.addEventListener("drop",e=>{
        const kind=e.dataTransfer.getData(toolType);
        if(!tools.some(b=>b.draggable && b.dataset.kind===kind)) return;
        e.preventDefault();
        area.classList.remove("br-accept");
        addObject(kind,e.clientX,e.clientY);
    });
    $("remove").onclick=()=>{
        if(!chosen() || drag) return;
        remember();
        for(const index of indices().reverse()) settings.items.splice(index,1);
        group=null;
        if(!settings.items[selected] || !onPage(settings.items[selected])) selected=settings.items.findLastIndex(onPage);
        anchor=selected;
        commit(true,true);
        (selectedNode() || area).focus({preventScroll:true});
    };
    $("delete").onclick=()=>$("remove").click();
    $("copy").onclick=()=>{
        if(!chosen()) return;
        const originals=indices().map(i=>settings.items[i]);
        if(settings.items.concat(originals).reduce((sum,obj)=>sum+(obj.src?.length||0),0)>3900000) {
            $("hint").textContent="Use a smaller image before duplicating it.";
            $("hint").scrollIntoView({block:"nearest"});
            return;
        }
        const {x,y}=shiftWithinPage(originals,20,35);
        insertMany(originals.map(item=>({...structuredClone(item),x:item.x+x,y:item.y+y})));
    };
    document.getElementById("bi-output").addEventListener("keydown",event=>{
        if(!active() || drag || event.defaultPrevented || !(event.ctrlKey || event.metaKey) || document.querySelector("dialog[open]")) return;
        if(event.key.toLowerCase()==="a" && area.contains(event.target) && !event.target.closest("textarea,input,[contenteditable]")) {
            event.preventDefault();
            cancelPainter();
            selectPage();
            return;
        }
        const prop={b:"bold",i:"italic",u:"underline"}[event.key.toLowerCase()];
        if(prop && !event.altKey && !event.shiftKey) {
            if(activeCell && $("quick-"+prop) && !event.target.closest("input,textarea,select")) {
                event.preventDefault();
                $("quick-"+prop).click();
                return;
            }
            const part=event.target.closest("#bd-page-text input")?.id.slice(3).replace("Text","");
            const button=part ? report(part+prop[0].toUpperCase()+prop.slice(1)) :
                fields.querySelector('[data-key="'+prop+'"]');
            if(button && (part || paintGroup(chosen())==="text")) {
                event.preventDefault();
                button.click();
                if(event.target.classList.contains("bd-inline")) {
                    const key={bold:"fontWeight",italic:"fontStyle",underline:"textDecoration"}[prop];
                    event.target.style[key]=button.checked?prop:prop==="underline"?"none":"normal";
                }
                return;
            }
        }
        if(event.key==="Enter") {
            event.preventDefault();
            $("add-page").click();
            return;
        }
        if(event.target.closest("input,textarea,select,[contenteditable]")) return;
        const key=event.key.toLowerCase();
        if(key!=="z" && key!=="y") return;
        event.preventDefault();
        $(key==="y" || event.shiftKey ? "redo" : "undo").click();
    });

    $("format-table").onclick=()=>formatTable("Themes");
    function formatTable(tab) {
        const table=chosen();
        if(!tablesSelected()) return;
        const selectedCount=group?.size;
        const tables=group ? indices().map(i=>settings.items[i]) : settings.items.filter(item=>item.kind==="table");
        BIPrint.formatTable(table, (style,theme)=>{
            remember();
            // Only the presentation is shared. Every table keeps its own
            // cell overrides, column labels and conditional rules.
            if(!selectedCount) {
                table.tableStyle=style;
                delete table.widths;
            }
            if(theme) for(const other of tables) {
                if(selectedCount || other!==table) other.tableStyle={...other.tableStyle,...structuredClone(theme)};
            }
            commit();
        },{tab,initialCell:activeCell,tableCount:tables.length,selectedCount});
    }
    function editGrid(item) {
        const width=Number.parseFloat(paper.style.aspectRatio);
        const usable=width-(settings.heading?.marginLeft||36)-(settings.heading?.marginRight||36);
        BIManualTable.open(item,Math.floor(usable/34),({manual,tableStyle})=>{
            remember();
            if(item.manual.headers.length!==manual.headers.length) delete item.widths;
            item.manual=manual;
            item.tableStyle=tableStyle;
            item.w=Math.max(item.w,Math.ceil(34000*manual.headers.length/usable));
            item.x=Math.min(item.x,1000-item.w);
            commit(true,true);
            selectedNode().focus({preventScroll:true});
        },activeCell);
    }
    function arrangeControls(item) {
        const objects=indices().map(i=>settings.items[i]);
        const controls=document.createElement("div");
        controls.className="bd-arrange";
        function choices(id,label) {
            const select=document.createElement("select");
            select.id=id;
            select.setAttribute("aria-label",label);
            controls.append(select);
            return select;
        }
        const align=choices("bd-align",group?"Align selected objects":"Align to printable area");
        const choicesByKey={"":group?"Align selection…":"Align to page…",left:"Left",center:"Center horizontally",
            right:"Right",top:"Top",middle:"Center vertically",bottom:"Bottom"};
        if(!group) Object.assign(choicesByKey,{wide:"Full width",tall:"Full height"});
        for(const [value,label] of Object.entries(choicesByKey))
            align.add(new Option(label,value));
        align.onchange=()=>{
            if(group && align.value) {
                const horizontal=["left","center","right"].includes(align.value);
                const coord=horizontal?"x":"y", dim=horizontal?"w":"h";
                const low=Math.min(...objects.map(o=>frame(o)[coord]));
                const high=Math.max(...objects.map(o=>frame(o)[coord]+frame(o)[dim]));
                const ratio={left:0,top:0,right:1,bottom:1,center:.5,middle:.5}[align.value];
                remember();
                for(const o of objects) {
                    Object.assign(o,frame(o));
                    o[coord]=Math.round(low+(high-low-o[dim])*ratio);
                }
                commit(true,true);
                return focusSelection();
            }
            const right=1000-item.w, bottom=1000-frame(item).h;
            const attrs={left:{x:0},center:{x:Math.round(right/2)},right:{x:right},
                top:{y:0},middle:{y:Math.round(bottom/2)},bottom:{y:bottom},
                wide:{x:0,w:1000},tall:{y:0,h:1000}}[align.value];
            if(!attrs) return;
            remember();
            Object.assign(item,frame(item),attrs);
            commit(true,true);
            selectedNode().focus({preventScroll:true});
        };
        if(settings.pageCount>1) {
            const move=choices("bd-move-page","Move object to page");
            move.add(new Option("Move to page…",""));
            for(let i=1;i<=settings.pageCount;i++) {
                if(i===current) continue;
                const option=new Option("Page "+i,i);
                option.disabled=!canMoveTo(i,objects);
                move.add(option);
            }
            move.onchange=()=>{
                if(move.value) moveSelection(Number(move.value));
            };
        }
        fields.append(controls);
    }
    const collapsed=new Set();
    function foldProperties() {
        for(const el of fields.querySelectorAll(".bd-prop-title")) {
            const hidden=collapsed.has(el.dataset.prop);
            el.setAttribute("aria-expanded",String(!hidden));
            for(let child=el.nextElementSibling;child&&!child.classList.contains("bd-prop-title");child=child.nextElementSibling) {
                child.classList.toggle("bd-fold-hidden",hidden);
            }
        }
    }
    function properties() {
        fields.replaceChildren();
        const item=chosen();
        function heading(caption,note) {
            const section=document.createElement("button");
            section.type="button";
            section.dataset.prop=caption;
            section.className="bd-prop-title";
            section.textContent=caption;
            section.onclick=()=>{
                if(collapsed.has(caption)) collapsed.delete(caption);
                else collapsed.add(caption);
                foldProperties();
            };
            if(note) {
                const hint=document.createElement("small");
                hint.textContent=note;
                section.append(hint);
            }
            fields.append(section);
            return section;
        }
        if(group) {
            const ids=indices();
            heading("Selection",ids.length+" objects").id="bd-selection-count";
            arrangeControls(item);
            if(tablesSelected()) {
                const format=document.createElement("button");
                format.type="button";
                format.id="bd-table-theme";
                format.className="bd-primary-action";
                format.textContent="Format "+ids.length+" selected tables";
                format.onclick=()=>formatTable("Themes");
                fields.append(format);
            }
            heading("Selected objects");
            for(const index of ids) {
                const pick=document.createElement("button");
                pick.className="bd-layer";
                pick.type="button";
                pick.textContent=labelOf(settings.items[index],index);
                pick.onclick=e=>{
                    if(e.ctrlKey || e.metaKey || e.shiftKey) return extend(index,e);
                    select(index);
                    focusSelection();
                };
                fields.append(pick);
            }
            $("hint").textContent="Drag or use the arrow keys to move together. Ctrl or ⌘ toggles items. Shift selects a range. Esc clears.";
            foldProperties();
            return;
        }
        if(!item) {
            $("hint").textContent="Ctrl or ⌘ selects multiple objects. Shift selects a range in the list. Double-click to edit or right-click for properties.";
            const band=document.activeElement?.closest("#bd-page-text input");
            if(band) {
                const key=band.id.slice(3);
                heading(({title:"Report title",subtitle:"Subtitle",dateText:"Date",footer:"Footer",pageText:"Page number"})[key],"All pages");
                const edit=document.createElement("button");
                edit.className="bd-primary-action";
                edit.textContent="Edit on page";
                edit.onclick=()=>band.ondblclick();
                const style=document.createElement("button");
                style.textContent="Text & appearance";
                style.onclick=()=>band.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true}));
                fields.append(edit,style);
                if(key==="title" || key==="dateText") {
                    const part=key==="title"?"title":"date";
                    const replace=document.createElement("button");
                    replace.type="button";
                    replace.textContent=part==="date"?"Move date into a text box":"Replace with centered text box";
                    replace.title="Hide the fixed "+part+" on every page and add an editable text box to this page.";
                    replace.onclick=()=>replaceBand(part);
                    const hide=document.createElement("button");
                    hide.type="button";
                    hide.textContent="Hide "+part+" on all pages";
                    hide.onclick=()=>hideBand(part);
                    fields.append(replace,hide);
                }
            }
            const objects=settings.items.map((object,i)=>({object,i})).filter(({object})=>onPage(object));
            heading("Page "+current,objects.length+" "+(objects.length===1?"object":"objects"));
            for(const {object,i} of objects) {
                const pick=document.createElement("button");
                pick.type="button";
                pick.className="bd-layer";
                pick.textContent=labelOf(object,i);
                pick.title=pick.textContent;
                pick.onclick=e=>{
                    if(e.ctrlKey || e.metaKey || e.shiftKey) return extend(i,e);
                    select(i);
                    selectedNode().focus({preventScroll:true});
                    selectedNode().scrollIntoView({block:"nearest",inline:"nearest"});
                };
                fields.append(pick);
            }
            foldProperties();
            return;
        }
        const kind=item.kind;
        const theme=kind==="table"?BITableThemes.resolve(item,item.tableStyle||{},BITableStyles.defaultsFor(item)):null;
        // The inspector and the full dialog edit the same per-table bands.
        const bandFields={titleSize:["titleStyle","size"],headerSize:["headerStyle","size"],
            size:["bodyStyle","size"],bold:["bodyStyle","bold"],ink:["bodyStyle","color"],
            color:["headerStyle","bg"],font:["bodyStyle","font"]};
        if(kind==="table") {
            heading("Table design",item.manual?"Manual":"Workbook");
            const quick=document.createElement("div");
            quick.id="bd-quick-cell";
            quick.hidden=true;
            quick.innerHTML='<div><strong></strong><button id="bd-quick-clear" type="button" title="Remove overrides from this cell">Clear style</button></div>'+
                '<div role="group" aria-label="Selected cell style">'+
                '<button type="button" id="bd-quick-bold" title="Bold (Ctrl+B)" aria-label="Bold cell">B</button>'+
                '<button type="button" id="bd-quick-italic" title="Italic (Ctrl+I)" aria-label="Italic cell">I</button>'+
                '<button type="button" id="bd-quick-underline" title="Underline (Ctrl+U)" aria-label="Underline cell">U</button>'+
                '<input type="number" id="bd-quick-size" min="6" max="48" title="Font size (pt)" aria-label="Cell font size in points">'+
                '<input type="color" id="bd-quick-color" title="Text color" aria-label="Cell text color">'+
                '<input type="color" id="bd-quick-bg" title="Fill color" aria-label="Cell fill"></div>';
            fields.append(quick);
            quickCell();
            if(item.manual) {
                const edit=document.createElement("button");
                edit.id="bd-edit-cells";
                edit.type="button";
                edit.setAttribute("aria-haspopup","dialog");
                edit.textContent="Edit table cells · "+item.manual.rows.length+" × "+item.manual.headers.length;
                edit.onclick=()=>editGrid(item);
                fields.append(edit);
            }
            const format=document.createElement("button");
            format.id="bd-table-rules";
            format.type="button";
            format.setAttribute("aria-haspopup","dialog");
            const count=item.tableStyle?.rules?.length;
            format.textContent="Conditional formatting"+(count ? " · "+count+" "+(count===1?"rule":"rules") : "");
            format.onclick=()=>formatTable("Rules");
            const themes=format.cloneNode(false);
            themes.id="bd-table-theme";
            themes.className="bd-primary-action";
            themes.textContent="Table themes & borders";
            themes.onclick=()=>formatTable("Themes");
            const cells=format.cloneNode(false);
            cells.id="bd-cell-style";
            cells.textContent="Format cells, rows & columns";
            cells.onclick=()=>formatTable("Cells");
            fields.append(themes,cells,format);
        }
        let preset;
        function matchStyle() {
            if(!preset) return;
            const match=Object.entries(textStyles()).find(([,style])=>
                Object.entries(style).every(([key,value])=>item[key]===value));
            preset.value=match?.[0]||"";
        }
        function pair() {
            const row=document.createElement("div");
            row.className="bd-pair";
            fields.append(row);
            return row;
        }
        function field(label,key,type="text",fallback="",container=fields) {
            const wrapper=document.createElement("label");
            wrapper.textContent=label;
            const options=Array.isArray(type);
            const input=document.createElement(options ? "select" : type==="long"?"textarea":"input");
            input.setAttribute("aria-label",label);
            const band=theme && bandFields[key];
            const value=band ? theme[band[0]][band[1]] : theme && key==="grid" ? theme.borderMode==="all" :
                theme && key==="striped" ? theme.striped :
                key==="widths" ? (item.tableStyle?.widths||item.widths||[]).join(", ") : item[key]??fallback;
            if(options) for(const [v,l] of type) input.add(new Option(l,v));
            else if(type!=="long") input.type=type;
            if(type==="checkbox") input.checked=!!value;
            else input.value=value;
            input.maxLength=key==="text" && kind==="label" ? 4096 : ["text","url"].includes(key)?512:160;
            input.dataset.key=key;
            wrapper.append(input);
            container.append(wrapper);
            const update=()=>{
                let v=input.value;
                if(type==="checkbox") v=input.checked;
                else if(key==="sheet") v=Number(v);
                else if(type==="number") {
                    const step=Number(input.step)||1;
                    input.value=v=clamp(Math.round(Number(v)/step)*step,Number(input.min),Number(input.max));
                }
                else if(key==="widths") {
                    v=v.trim() ? v.trim().split(/[,\s]+/).map(Number) : [];
                    if(v.some(n=>!(n>0 && n<=1000))) {
                        $("hint").textContent="Use positive numbers for column widths.";
                        input.value=(item.tableStyle?.widths||item.widths||[]).join(", ");
                        return;
                    }
                }
                else if(key==="url") v=v.trim();
                else if(key==="cell"||key==="range") input.value=v=v.trim().toUpperCase();
                if(theme && (band || ["grid","striped","spacing"].includes(key))) {
                    remember();
                    const style={...item.tableStyle};
                    if(band) style[band[0]]={...style[band[0]],[band[1]]:v};
                    if(key==="grid") style.borderMode=v?"all":"none";
                    if(key==="striped") style.striped=v;
                    if(key==="spacing") {
                        item.spacing=v;
                        style.bodyPadding=({compact:2,normal:4,large:7})[v];
                    }
                    item.tableStyle=style;
                    commit(false);
                    quickCell();
                    return;
                }
                if(v===item[key]) return;
                remember();
                const larger=kind==="label" && key==="size" && v>(item.size||12);
                item[key]=v;
                if(larger) {
                    fitLabelHeight(item);
                    $("coord-h").value=item.h/10;
                }
                if(key==="widths" && item.tableStyle?.widths) {
                    item.tableStyle={...item.tableStyle};
                    delete item.tableStyle.widths;
                }
                if(["sheet","cell","range"].includes(key)) {
                    delete item.bindingId;
                    const link=fields.querySelector('[data-key="link"]');
                    if(link) link.value="";
                }
                // Color changes make the chosen paint visible, in the same undo step.
                if((key==="stroke" || (kind==="box" && key==="filled" && !v)) && !item.strokeWidth) {
                    item.strokeWidth=1;
                    return commit();
                }
                if(key==="background" || (kind==="box" && (key==="color" || (key==="strokeWidth" && !v)))) {
                    item.filled=true;
                    return commit();
                }
                matchStyle();
                commit(false);
            };
            input.onchange=update;
            if(type==="long"||type==="text") input.oninput=()=>{
                if(!["range","cell","widths"].includes(key)) update();
            };
            if(key==="text" || key==="title") parameterPicker(input);
            return input;
        }
        function sizeField(label,key,initial,max=48,container=fields,min=6,step=1) {
            const control=field(label,key,"number",initial,container);
            control.min=min;
            control.max=max;
            control.step=step;
        }
        function border() {
            const row=pair();
            field("Border color","stroke","color","#225876",row);
            sizeField("Border (pt)","strokeWidth",0,12,row,0,.5);
        }
        const table=kind==="table"||kind==="bar";
        if(kind==="bar") {
            heading("Chart setup");
            BICharts.setup(item,fields,field,changes=>{
                remember();
                Object.assign(item,changes);
                if(!item.bindingId) delete item.bindingId;
                commit(false);
            });
            field("Heading","title").placeholder="Automatic from columns";
        } else if(table||kind==="field") {
            heading("Content",item.bindingId?"Linked":item.manual?"On this page":null);
            const sources=BIBooks.bindings().filter(s=>s.kind==="table" && !s.error);
            if(table && sources.length) {
                const pick=field("Link workbook table","link",[["","Choose a table…"],...sources.map((s,i)=>[i,s.title+" · "+s.range])]);
                const source=sources.findIndex(s=>item.bindingId ? s.bindingId===item.bindingId :
                    s.sheet===item.sheet && s.range===item.range);
                if(source>=0) pick.value=String(source);
                pick.onchange=()=>{
                    if(pick.value==="") return;
                    if(item.manual && !confirm("Replace this table’s cells with workbook data? You can undo this change.")) {
                        pick.value="";
                        return;
                    }
                    const spec=sources[Number(pick.value)];
                    remember();
                    delete item.manual;
                    delete item.widths;
                    Object.assign(item,{sheet:spec.sheet,title:spec.title,range:spec.range,bindingId:spec.bindingId});
                    commit();
                };
            }
            if(!item.manual) field("Worksheet","sheet",BIBooks.names().map((n,i)=>[i,n]));
            if(table) {
                field("Heading","title");
                if(!item.manual) field("Range including headings","range").placeholder="Whole sheet or A1:D30";
                if(kind==="table") field("Sum numeric columns","total","checkbox");
            } else {
                field("Cell","cell");
                const choose=document.createElement("button");
                choose.textContent="Choose workbook cell…";
                choose.className="bd-primary-action";
                choose.onclick=()=>BIReportCell.pick(({sheet,cell})=>{
                    remember();
                    delete item.bindingId;
                    Object.assign(item,{sheet,cell});
                    commit();
                },item);
                fields.append(choose);
                field("Prefix","text","long");
                field("Display","format",[["general","General"],["number","Number"],["percent","Percent"]],"general");
            }
            const use=document.createElement("button");
            use.textContent=item.manual ? "Replace with workbook selection" : "Use workbook selection";
            use.onclick=()=>{
                const selection=BISheet.selectionRange();
                if(item.manual && !confirm("Replace these cells with "+BIBooks.names()[BIBooks.activeIndex()]+"!"+selection+"? You can undo this change.")) return;
                remember();
                delete item.bindingId;
                delete item.manual;
                delete item.widths;
                item.sheet=BIBooks.activeIndex();
                if(table) item.range=selection.includes(":") ? selection : selection+":"+selection;
                else item.cell=selection.split(":")[0];
                commit();
            };
            fields.append(use);
        }
        if(kind==="image"){
            const replace=document.createElement("button");
            replace.textContent="Replace image";
            replace.onclick=()=>pickImage(item);
            fields.append(replace);
            field("Image fit","fit",[["contain","Fit inside"],["cover","Fill and crop"],["stretch","Stretch"]],"contain");
            field("Link (optional)","url","url").placeholder="https://";
        }
        if(kind==="link") {
            field("Link text","text","long");
            field("Destination","url","url").placeholder="https://";
        }
        if(kind==="label") {
            if(item.logoSlot) {
                const logo=document.createElement("button");
                logo.textContent="Choose logo…";
                logo.onclick=()=>pickImage(item);
                fields.append(logo);
            }
            field("Text","text","long");
            if(item.dateFormat)
                field("Date format","dateFormat",[...report("dateFormat").options].map(o=>[o.value,o.text]),"auto");
            preset=field("Text style","preset",[["","Custom"],["body","Body"],
                ["title","Title"],["heading","Heading"],["subheading","Subheading"],["banner","Banner"]]);
            preset.options[0].disabled=true;
            matchStyle();
            preset.onchange=()=>{
                if(!preset.value) return;
                remember();
                Object.assign(item,textStyles()[preset.value]);
                fitLabelHeight(item);
                commit();
            };
        }
        if(table || paintGroup(item)==="text") heading("Appearance");
        if(table)
            field(theme?"Row font":"Font family","font",[["sans","Sans serif"],["serif","Serif"],["mono","Monospace"]],"sans");
        if(kind==="bar") sizeField("Label size (pt)","size",8,16);
        if(kind==="table"){
            const sizes=document.createElement("div");
            sizes.className="bd-sizes";
            fields.append(sizes);
            const initial=({compact:8,large:11})[settings.density]||10;
            sizeField("Title (pt)","titleSize",11,48,sizes);
            sizeField("Headers","headerSize",item.size||initial,48,sizes);
            sizeField("Rows","size",initial,48,sizes);
            const spacing=field("Row spacing","spacing",[["compact","Compact"],["normal","Normal"],["large","Large"]],"normal");
            if(![2,4,7].includes(theme.bodyPadding)) {
                const custom=new Option("Custom · "+theme.bodyPadding+" pt","custom");
                custom.disabled=true;
                spacing.add(custom);
            }
            spacing.value=({2:"compact",4:"normal",7:"large"})[theme.bodyPadding]||"custom";
            field("Column widths (relative)","widths").placeholder="Automatic, e.g. 2, 1, 1";
            field("Bold rows","bold","checkbox");
            field("Alternate row shading","striped","checkbox",true);
            field("All borders","grid","checkbox");
            field("Row text color","ink","color","#182934");
        }
        const accent=settings.accent||"#225876";
        if(["label","field","link"].includes(kind)) {
            const font=pair();
            field("Font family","font",[["sans","Sans serif"],["serif","Serif"],["mono","Monospace"]],"sans",font);
            sizeField("Font size (pt)","size",12,48,font);
            const style=pair();
            style.classList.add("bd-emphasis");
            for(const [key,title] of Object.entries({bold:"Bold",italic:"Italic",underline:"Underline"})) {
                const check=field(title,key,"checkbox",kind==="link" && key==="underline",style);
                check.parentElement.title=title+" (Ctrl+"+title[0]+")";
            }
            const align=pair();
            field("Alignment","align",[["left","Left"],["center","Center"],["right","Right"],["justify","Justify"]],"left",align);
            field("Vertical","valign",[["top","Top"],["middle","Middle"],["bottom","Bottom"]],"top",align);
            const space=pair();
            field("Wrap text","wrap","checkbox",false,space);
            sizeField("Padding (pt)","padding",0,48,space,0);
            const colors=pair();
            field("Text color","color","color",accent,colors);
            field("Background","background","color","#E5EFF4",colors);
            field("Fill background","filled","checkbox",item.background!==undefined);
            border();
        } else if(kind==="box") {
            field("Shape","shape",Object.entries(shapes),"rect");
            const fill=pair();
            field("Fill","filled","checkbox",true,fill);
            field("Fill color","color","color",accent,fill);
            border();
        } else if(kind==="line") {
            const line=pair();
            field("Line color","color","color",accent,line);
            sizeField("Weight (pt)","strokeWidth",1.5,12,line,.5,.5);
        } else if(table) {
            field(kind==="table"?"Header background":"Color","color","color",accent);
        }
        heading("Position & size");
        arrangeControls(item);
        if(kind!=="table") field("Repeat on continuation pages","repeat","checkbox");
        const coords=document.createElement("div");
        coords.id="bd-coordinates";
        fields.append(coords);
        for(const [key,title] of Object.entries({x:"Left %",y:"Top %",w:"Width %",h:"Height %"})){
            const control=field(title,key,"number",0,coords);
            control.id="bd-coord-"+key;
            control.step="0.1";
            control.min=0;control.max=100;
            control.value=frame(item)[key]/10;
            if(settings.autoAdjust && kind==="table" && key==="h") {
                control.disabled=true;
                control.title="Auto-adjust sets this height. Turn it off for manual sizing.";
            }
            control.onchange=()=>{
                remember();
                Object.assign(item,frame(item));
                const autoHeight=settings.autoAdjust && kind==="table";
                const limit={x:1000-item.w,y:autoHeight?998:1000-item.h,w:1000-item.x,h:1000-item.y};
                item[key]=clamp(Math.round(Number(control.value)*10),key==="w"||key==="h"?2:0,limit[key]);
                if(autoHeight && key==="y") item.h=Math.min(item.h,1000-item.y);
                control.value=item[key]/10;
                commit(false);
            };
        }
        const hints={
            bar:"Hover over marks for values. In Preview, use Tab and the arrow keys to explore each chart.",
            link:"Use an HTTP or HTTPS destination. Open links from Preview or the PDF.",
            image:"Images are included with this report version. A link opens in Preview and PDF.",
            field:"The server fills this field from the chosen worksheet cell.",
            table:item.manual ? "Double-click a cell to type, paste from Excel or insert a workbook value." :
                "Double-click a cell to format it. Edit linked values in Workbook.",
            label:"Double-click text to edit. Use {date-1}, {page} or an expression like [=report_date-1].",
            box:"Turn off Fill for an outline. Set the border to 0 to remove it.",
            line:"The frame height limits the line weight.",
        };
        $("hint").textContent=(hints[kind]||"")+" Drag to move. Ctrl or ⌘ toggles objects. Shift selects a range.";
        foldProperties();
    }
    window.BIReportDesigner={active,start,close,page,parameterPicker,addBoundItem,goTo,previewLayout,setTableBounds,currentPage:()=>current};
})();
