// The page designer and the PDF writer use offsets within the selected
// rectangle, so moving a linked table to another column preserves its axes.
window.BICharts=(()=>{
    "use strict";
    const types=[["column","Column"],["bar","Horizontal bar"],["trend","Line"],["area","Area"],["pie","Pie"],["donut","Donut"]];
    const methods=[["none","One point per row"],["sum","Sum"],["average","Average"],["count","Count nonempty"],["min","Minimum"],["max","Maximum"]];
    const filled=v=>v!==null && v!==undefined && v!=="";
    const tables=()=>BIBooks.bindings().filter(s=>s.kind==="table" && s.range && !s.error);
    const letters=i=>BISheet.address(0,i).slice(0,-1);

    function columns(item) {
        const data=BIBooks.values(item.sheet);
        const parts=item.range ? item.range.split(":").map(BISheet.parse) :
            [{row:0,col:0},{row:data.length-1,col:(data[0]?.length||0)-1}];
        const [a,b]=parts;
        if(parts.length!==2 || !a || !b || b.row<=a.row || b.col<=a.col) return [];
        const cols=[];
        for(let i=a.col;i<=b.col;i++) {
            let numeric=false, text=false;
            for(let j=a.row+1;j<=Math.min(b.row,data.length-1);j++) {
                const v=data[j]?.[i];
                if(!filled(v)) continue;
                if(typeof v==="number") numeric=true;
                else text=true;
                if(numeric && text) break;
            }
            const heading=data[a.row]?.[i];
            if(!text && !numeric && !filled(heading)) continue;
            cols.push({key:i-a.col, letter:letters(i), number:numeric&&!text, text,
                title:letters(i)+" · "+(String(heading??"").trim().slice(0,120)||"Untitled")});
        }
        return cols;
    }
    function suggested(cols) {
        const x=cols.find(c=>c.text) || cols[0];
        const y=cols.find(c=>c!==x && c.number) || cols.find(c=>c!==x);
        return {xColumn:x?.key??0,yColumn:y?.key??1,chartAggregate:y && !y.number?"count":"none"};
    }
    function source(sheet,selection) {
        const choices=tables().filter(s=>s.sheet===sheet);
        const [a,b]=selection?.split(":").map(BISheet.parse) || [];
        const selected=a && b && a.col<b.col && a.row<b.row;
        let spec=choices.find(s=>s.range===selection);
        if(!selected) {
            spec=choices.find(s=>{
                const [first,last]=s.range.split(":").map(BISheet.parse);
                return a && first && last && a.col>=first.col && a.col<=last.col && a.row>=first.row && a.row<=last.row;
            }) || choices[0];
        }
        if(spec) return {sheet,range:spec.range,bindingId:spec.bindingId};
        if(selected) return {sheet,range:selection,bindingId:undefined};
        const data=BIBooks.values(sheet);
        const first=data.findIndex(r=>r.filter(filled).length>=2);
        const range=first<0?"":BISheet.address(first,0)+":"+BISheet.address(data.length-1,data[first].length-1);
        return {sheet,range,bindingId:undefined};
    }
    function initial(selected) {
        const range=BISheet.selectionRange(), sheet=BIBooks.activeIndex();
        // Design can still have a frame selected from a different worksheet.
        // A new chart starts on the sheet the author was working in.
        const fromTable=selected?.kind==="table" && !selected.manual && selected.sheet===sheet && !range.includes(":");
        const spec=fromTable ? {sheet:selected.sheet,range:selected.range||"",bindingId:selected.bindingId} :
            source(sheet,range);
        return {...spec,chart:"column",...suggested(columns(spec))};
    }

    function setup(item,fields,field,apply) {
        const pane=document.createElement("div");
        pane.className="bc-setup";
        fields.append(pane);
        const control=(label,key,options,defaultValue)=>field(label,key,options,defaultValue,pane);
        const kind=control("Chart type","chart",types,"bar");
        const sheetNames=BIBooks.names(), sources=tables();
        const link=control("Workbook table","link",[["","Custom range"],["all","Whole worksheet"],
            ...sources.map((s,i)=>[i,s.title+" · "+sheetNames[s.sheet]+"!"+s.range])]);
        let cols=columns(item);
        const x=control("Category","xColumn",[],0);
        const y=control("Value","yColumn",[],1);
        const aggregate=control("Summarize by category","chartAggregate",methods,"none");
        const help=document.createElement("small");
        help.className="bc-help";
        help.role="status";
        pane.append(help);
        const sheet=control("Worksheet","sheet",sheetNames.map((name,i)=>[i,name]));
        const range=control("Range including headings","range","text","");
        range.placeholder="Whole sheet or A1:D30";
        const use=document.createElement("button");
        use.type="button";
        use.textContent="Use workbook selection";
        pane.append(use);

        function describe(input,label) {
            input.parentNode.firstChild.textContent=label;
            input.setAttribute("aria-label",label);
            input.title=input.selectedOptions[0]?.text || "";
        }
        function refresh() {
            const round=["pie","donut"].includes(kind.value), bar=kind.value==="bar";
            const matched=sources.findIndex(s=>item.bindingId && s.bindingId===item.bindingId);
            link.value=matched<0?(item.range?"":"all"):String(matched);
            link.title=link.selectedOptions[0]?.text||"";
            sheet.value=item.sheet;
            range.value=item.range||"";
            aggregate.value=item.chartAggregate||"none";
            const fallback=cols.length===2 ? cols.map(c=>c.key) : [0,1];
            for(const [input,k] of [[x,0],[y,1]]) {
                input.replaceChildren(...cols.map(c=>{
                    const numericOnly=input===y && aggregate.value!=="count";
                    const opt=new Option(c.title+(numericOnly && c.text?" (text)":""),c.key);
                    opt.disabled=numericOnly && c.text;
                    return opt;
                }));
                input.value=item[input.dataset.key]??fallback[k];
                input.disabled=cols.length<2;
            }
            describe(x,round?"Slice labels":bar?"Y axis · Category":"X axis · Category");
            describe(y,round?"Slice values":bar?"X axis · Value":"Y axis · Value");
            const count=aggregate.value==="count";
            const warning=cols.length<2?"Choose at least two columns with a heading row and data.":
                x.value==="" || y.value===""?"Reselect the columns for this range.":
                !count && !cols.find(c=>c.key===Number(y.value))?.number?"Choose a numeric value column or select Count nonempty.":"";
            help.classList.toggle("bc-warning",!!warning);
            help.textContent=warning||("Up to "+(round?12:40)+" points. "+(round?"Use nonnegative values. ":"")+
                (aggregate.value==="none"?"Group repeated labels with Sum or Average.":"Groups follow workbook order."));
        }
        function change(next) {
            apply(next);
            refresh();
        }
        function bind(next,preserve=false) {
            // Extending a range should not switch the plotted metric. Worksheet
            // letters remain stable even when the left edge of the range moves.
            const category=cols.find(c=>c.key===Number(x.value))?.letter;
            const metric=cols.find(c=>c.key===Number(y.value))?.letter;
            cols=columns(next);
            const a=cols.find(c=>c.letter===category), b=cols.find(c=>c.letter===metric);
            if(preserve && a && b && a!==b && (b.number || aggregate.value==="count")) {
                change({...next,xColumn:a.key,yColumn:b.key});
            } else change({...next,...suggested(cols)});
        }
        kind.onchange=()=>change({chart:kind.value});
        aggregate.onchange=()=> {
            const next={chartAggregate:aggregate.value};
            if(aggregate.value!=="count" && !cols.find(c=>c.key===Number(y.value))?.number) {
                const number=cols.find(c=>c.number && c.key!==Number(x.value));
                if(number) next.yColumn=number.key;
            }
            change(next);
        };
        x.onchange=y.onchange=e=>{
            const next={xColumn:Number(x.value),yColumn:Number(y.value)};
            if(next.xColumn===next.yColumn) {
                const others=cols.filter(c=>c.key!==next.xColumn);
                if(e.target===x) {
                    const metric=others.find(c=>c.number);
                    next.yColumn=(metric||others[0]).key;
                    if(!metric) next.chartAggregate="count";
                } else {
                    next.xColumn=(others.find(c=>c.key===item.yColumn)||others[0]).key;
                }
            }
            change(next);
        };
        link.onchange=()=>{
            if(!link.value) {
                if(item.bindingId) change({bindingId:undefined});
                range.focus();
                range.select();
                return;
            }
            if(link.value==="all") return bind({sheet:item.sheet,range:"",bindingId:undefined},true);
            const {sheet,range,bindingId}=sources[Number(link.value)];
            bind({sheet,range,bindingId});
        };
        sheet.onchange=()=>bind(source(Number(sheet.value)));
        range.onchange=()=>bind({sheet:item.sheet,range:range.value.trim().toUpperCase(),bindingId:undefined},true);
        use.onclick=()=>{
            const selection=BISheet.selectionRange();
            const [a,b]=selection.split(":").map(BISheet.parse);
            if(!a || !b || a.col===b.col || a.row===b.row) {
                help.textContent="In Workbook, select two or more columns including the headings. Then click here again.";
                help.classList.add("bc-warning");
                return;
            }
            bind(source(BIBooks.activeIndex(),selection));
        };
        refresh();
    }
    // The PDF is rasterized for Preview. Overlay only rendered marks, using
    // percentages of the page so zoom, DPI and orientation don't affect hits.
    const paper=document.getElementById("br-paper");
    const tip=document.createElement("div");
    tip.className="bc-tooltip";
    tip.hidden=true;
    tip.role="tooltip";
    tip.id="bc-tooltip";
    const name=document.createElement("strong"), detail=document.createElement("span");
    tip.append(name,detail);
    document.body.append(tip);
    let focused=null, marks=[], overlay;
    function hide() {
        focused?.classList.remove("bc-active");
        focused=null;
        tip.hidden=true;
    }
    function show(node,label,value,event) {
        if(focused!==node || name.textContent!==label || detail.textContent!==value) {
            hide();
            focused=node;
            node.classList.add("bc-active");
            name.textContent=label;
            detail.textContent=value;
            tip.hidden=false;
        }
        const bounds=node.getBoundingClientRect();
        const x=event?.clientX??(bounds.x+bounds.width/2), y=event?.clientY??bounds.y;
        const w=tip.offsetWidth, h=tip.offsetHeight;
        tip.style.left=Math.max(6,Math.min(innerWidth-w-8,x+14))+"px";
        tip.style.top=Math.max(6,Math.min(innerHeight-h-8,y+h+18>innerHeight?y-h-12:y+14))+"px";
    }
    function svg(tag,attrs) {
        const node=document.createElementNS("http://www.w3.org/2000/svg",tag);
        for(const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
        return node;
    }
    function rect([x,y,width,height]) { return svg("rect",{x,y,width,height}); }
    function wedgePath([cx,cy,rx,ry,start,sweep,hole]) {
        // Two arcs also describe a full circle when there is a single category.
        const at=(t,r=1)=>[cx+rx*r*Math.sin(t*Math.PI/180),cy-ry*r*Math.cos(t*Math.PI/180)];
        const arc=(t,r=1,dir=1)=>" A "+rx*r+" "+ry*r+" 0 0 "+dir+" "+at(t,r);
        const mid=start+sweep/2,end=start+sweep;
        const inner=hole?" L "+at(end,hole)+arc(mid,hole,0)+arc(start,hole,0):" L "+cx+","+cy;
        return "M "+at(start)+arc(mid)+arc(end)+inner+" Z";
    }
    function clear() {
        hide();
        marks=[];
        overlay?.remove();
        overlay=null;
    }
    function mount(points) {
        clear();
        if(!points?.length) return;
        overlay=svg("svg",{class:"bc-marks",viewBox:"0 0 100 100",preserveAspectRatio:"none","aria-label":"Chart values"});
        const design=paper.classList.contains("bd-open");
        let chart=-1, series;
        for(const p of points) {
            if(p.item!==chart) {
                chart=p.item;
                series=[];
            }
            const caption=p.series+" · "+p.value+(p.percent?" ("+p.percent+")":"");
            const g=svg("g",{"data-chart":chart,role:"img","aria-label":p.category+", "+caption,
                tabindex:design || series.length ? -1 : 0});
            if(p.slice) g.append(svg("path",{d:wedgePath(p.slice)}));
            if(p.legend) g.append(rect(p.legend));
            else {
                const shape=rect(p.box);
                if(p.dot) shape.setAttribute("rx",String(p.box[2]/2));
                g.append(shape);
            }
            const mark={g,p,caption,series};
            if(!design) {
                g.addEventListener("focus",()=>show(g,p.category,caption));
                g.addEventListener("blur",hide);
                g.addEventListener("keydown",event=>{
                    const step=({ArrowLeft:-1,ArrowUp:-1,ArrowDown:1,ArrowRight:1})[event.key];
                    if(!step) return;
                    event.preventDefault();
                    const target=mark.series;
                    const next=target[(target.indexOf(mark)+step+target.length)%target.length].g;
                    g.setAttribute("tabindex",-1);
                    next.setAttribute("tabindex",0);
                    next.focus();
                });
            }
            overlay.append(g);
            series.push(mark);
            marks.push(mark);
        }
        paper.insertBefore(overlay,document.getElementById("br-links"));
    }
    function inspect(event) {
        if(!overlay || event.buttons && event.pointerType!=="touch") return;
        const box=overlay.getBoundingClientRect();
        const x=(event.clientX-box.left)*100/box.width,y=(event.clientY-box.top)*100/box.height;
        const within=([l,t,w,h])=>x>=l && x<=l+w && y>=t && y<=t+h;
        const object=event.target.closest(".bd-object");
        const mark=marks.findLast(({p})=>{
            if(object && object.dataset.kind!=="bar") return false;
            if(p.legend && within(p.legend)) return true;
            if(!within(p.box)) return false;
            if(!p.slice) return true;
            const [cx,cy,rx,ry,start,sweep,hole]=p.slice;
            const dx=(x-cx)/rx,dy=(y-cy)/ry,r=Math.hypot(dx,dy);
            const angle=(Math.atan2(dx,-dy)*180/Math.PI+360)%360;
            return r>=hole && r<=1 && angle>=start && angle<start+sweep;
        });
        if(mark) show(mark.g,mark.p.category,mark.caption,event);
        else hide();
    }
    paper?.addEventListener("pointermove",inspect);
    paper?.addEventListener("pointerleave",hide);
    paper?.addEventListener("pointerdown",e=>e.pointerType==="touch"?inspect(e):hide());
    document.addEventListener("pointerdown",hide,true);
    document.addEventListener("scroll",hide,true);
    document.addEventListener("keydown",e=>{ if(e.key==="Escape") hide(); });
    window.addEventListener("resize",hide);
    return {initial,setup,mount,clear,show,hide,wedgePath};
})();
