// A sparse style map uses visible table coordinates. Row zero is the repeated heading.
window.BICellStyles = (() => {
    "use strict";
    const resolve = (style,r,c)=>({...style.columns?.[c],...style.rows?.[r],...style.cells?.[r+":"+c]});
    const families={sans:"Arial, sans-serif",serif:"Georgia, serif",mono:"'Courier New', monospace"};
    function apply(node,props) {
        const s=node.style;
        if(props.bg) s.backgroundColor=props.bg;
        if(props.color) s.color=props.color;
        if(props.size) s.fontSize=props.size+"pt";
        if(props.font) s.fontFamily=families[props.font];
        if(props.bold!=null) s.fontWeight=props.bold?"bold":"normal";
        if(props.italic!=null) s.fontStyle=props.italic?"italic":"normal";
        if(props.underline!=null) s.textDecoration=props.underline?"underline":"none";
        if(props.align && props.align!=="auto") s.textAlign=props.align;
        if(props.valign) s.verticalAlign=props.valign;
    }
    function removeIndex(style,axis,index) {
        if(!style) return;
        if(axis==="columns") {
            style.widths?.splice(index,1);
            if(style.groups) style.groups=style.groups.map(g=>({
                ...g,start:g.start-Number(index<g.start),
                span:g.span-Number(g.start<=index && index<g.start+g.span)
            })).filter(g=>g.span);
        }
        for(const map of [axis,"cells"]) if(style[map]) {
            const updated={};
            for(const [key,value] of Object.entries(style[map])) {
                const parts=key.split(":").map(Number), i=map==="cells"&&axis==="columns"?1:0;
                if(parts[i]===index) continue;
                if(parts[i]>index) parts[i]--;
                updated[parts.join(":")]=value;
            }
            style[map]=updated;
        }
    }
    function cellFormat(spec,s,defaults,r,c,target="cells",theme=BITableThemes.resolve(spec,s,defaults)) {
        return {...(r?theme.bodyStyle:theme.headerStyle),
            ...(r && r%2===0 && theme.striped ? {bg:theme.stripeBg}:{}),
            ...(target==="cells"?resolve(s,r,c):target==="rows"?s.rows?.[r]:s.columns?.[c])};
    }
    function borders(cell,t,r,c,finalRow,finalCol) {
        const {borderMode:mode,borderWidth:w,borderStyle:pattern,borderColor:color}=t;
        const outside=mode==="outside"||mode==="all";
        const stroke=(pattern==="double"?Math.max(2.25,w):w)+"pt "+pattern+" "+color;
        const s=cell.style;
        s.border="0";
        if(outside && !r) s.borderTop=stroke;
        if(outside && !c) s.borderLeft=stroke;
        if(finalCol?outside:mode==="all"||mode==="columns") s.borderRight=stroke;
        if((mode==="header" && !r) || (finalRow?outside:mode==="all"||mode==="rows")) s.borderBottom=stroke;
        s.paddingBlock=(r?t.bodyPadding:t.headerPadding)+"pt";
    }
    function create({dialog,paper,editor,columns,exampleRows,numeric,name,defaults,spec,getStyle,getRules,matches,activate,initialCell}) {
        const $=id=>dialog.querySelector("#bt-"+id);
        let row=exampleRows.length?1:0,col=0,end=row,last=0,scope="cells",brush=null,start=0;
        const count=25;
        let totals;
        function sums() {
            if(totals) return totals;
            totals=columns.map(()=>"");
            for(const values of exampleRows) values.forEach((v,c)=>{
                if(typeof v==="number") totals[c]=(totals[c]||0)+v;
            });
            if(totals[0]==="") totals[0]="Total";
            return totals;
        }
        const validInitial=Number.isInteger(initialCell?.row) && initialCell.row>=0 && initialCell.row<=exampleRows.length &&
            Number.isInteger(initialCell.col) && initialCell.col>=0 && initialCell.col<columns.length;
        if(validInitial) {
            row=end=initialCell.row;
            col=last=initialCell.col;
            start=Math.floor(Math.max(row-1,0)/count)*count;
        }
        let revealInitial=validInitial;
        // Coordinates are local to the printed table, independent of the source sheet.
        const letters=columns.map((_,c)=>(c>=26?String.fromCharCode(64+Math.floor(c/26)):"")+String.fromCharCode(65+c%26));
        let visible=[], axes=[];
        const make=(tag,text,id)=>{
            const el=document.createElement(tag);
            if(text!=null) el.textContent=text;
            if(id) el.id="bt-"+id;
            return el;
        };
        const button=(id,label,action)=>{
            const el=make("button",label,id);
            el.type="button"; el.onclick=action;
            return el;
        };
        // Pinned keys complement one live Shift range. Never expand a whole
        // column to all of its records or allocate beyond the cell style cap.
        const pinned=new Set();
        const keyOf=(r,c)=>scope==="rows"?r:scope==="columns"?c:r+":"+c;
        const selected=(r,c)=>pinned.has(keyOf(r,c)) ||
            ((scope==="columns" || (r>=Math.min(row,end)&&r<=Math.max(row,end))) &&
             (scope==="rows" || (c>=Math.min(col,last)&&c<=Math.max(col,last))));
        function keysForSelection() {
            const r1=Math.min(row,end), r2=Math.max(row,end), c1=Math.min(col,last), c2=Math.max(col,last);
            const keys=new Set(pinned);
            if(scope==="cells") {
                if((r2-r1+1)*(c2-c1+1)>10000) return null;
                for(let r=r1;r<=r2;r++) for(let c=c1;c<=c2;c++) keys.add(keyOf(r,c));
                if(keys.size>10000) return null;
            } else if(scope==="columns") {
                for(let c=c1;c<=c2;c++) keys.add(c);
            } else for(let r=r1;r<=r2;r++) keys.add(r);
            return keys;
        }
        function effective(r,c,target="cells") {
            return cellFormat(spec,getStyle(),defaults,r,c,target);
        }
        const currentStyle=()=>effective(scope==="columns" && exampleRows.length?1:row,col,scope);
        function ruleAt(r,c) {
            if(!r) return null;
            const data=exampleRows[r-1];
            return getRules().find(rule=>(rule.target==="row"||rule.column===c) &&
                rule.column<columns.length && matches(rule,data[rule.column]));
        }
        function change(props,replace=false) {
            const style=getStyle(), map=style[scope]||{}, keys=keysForSelection();
            if(!keys || (scope==="cells" && props && Object.keys(map).length+[...keys].filter(key=>!map[key]).length>10000)) return warn();
            for(const key of keys) {
                if(props) map[key]={...(replace?{}:map[key]),...props};
                else delete map[key];
            }
            if(Object.keys(map).length) style[scope]=map;
            else delete style[scope];
            // A style change only affects selected cells in the current window.
            for(const {cell,r,c} of visible) if(selected(r,c)) decorate(cell,r,c);
            sync();
        }
        function warn() { $("cell-tip").textContent="Use up to 10,000 individual cells or choose a whole row or column."; }
        function sync() {
            const props=currentStyle();
            const r1=Math.min(row,end), r2=Math.max(row,end), c1=Math.min(col,last), c2=Math.max(col,last);
            const rowLabel=r=>r?"Row "+r:"Heading";
            const first=letters[c1], final=letters[c2];
            const range=scope==="columns"? (first===final?"Column "+first:"Columns "+first+"–"+final):
                scope==="rows"?(r1===r2?rowLabel(r1):r1?"Rows "+r1+"–"+r2:"Heading to row "+r2):
                r1===r2 && c1===c2 ? (r1?first+r1:"Heading "+first):
                (r1?first+r1:"Heading "+first)+" – "+final+(r2||"");
            $("selection").textContent=pinned.size?(keysForSelection()?.size??"10,000+")+" "+scope:range;
            $("caption").textContent=pinned.size?"Multiple selection":scope==="rows"?columns.length+(columns.length===1?" column":" columns"):
                c1===c2?name(c1):(c2-c1+1)+" columns";
            for(const key of ["color","bg","align","valign","font","size"]) $(key).value=props[key];
            for(const key of ["bold","italic","underline"]) $(key).setAttribute("aria-pressed",String(props[key]));
            for(const b of editor.querySelectorAll("[data-fill]")) b.setAttribute("aria-pressed",String(b.dataset.fill===props.bg.toLowerCase()));
            $("scope").value=scope;
            $("painter").setAttribute("aria-pressed",String(!!brush));
            $("painter").textContent=brush?"Cancel painter":"Format painter";
            paper.classList.toggle("bt-painting",!!brush);
            $("cell-tip").textContent=brush?"Click a destination cell, row or column. Escape cancels.":
                scope==="cells" && ruleAt(row,col)?"A rule controls this cell’s colors. Change it in Rules.":
                "Ctrl or ⌘ toggles individual items. Shift selects a range. Click a letter or number for a column or row.";
            const markedRows=new Set(),markedColumns=new Set();
            for(const {cell,r,c} of visible) {
                const included=selected(r,c);
                if(included) { markedRows.add(r); markedColumns.add(c); }
                if(cell.classList.contains("bt-selected")!==included) cell.classList.toggle("bt-selected",included);
                const tabIndex=r===end && c===last?0:-1;
                if(cell.tabIndex!==tabIndex) cell.tabIndex=tabIndex;
            }
            for(const {btn,axis,i} of axes) {
                const active=axis==="rows" ? scope!=="columns" && markedRows.has(i) :
                    scope!=="rows" && markedColumns.has(i);
                btn.classList.toggle("bt-axis-active",active);
                btn.setAttribute("aria-pressed",String(active && axis===scope));
            }
        }
        function cancelPainter() {
            brush=null;
            paper.classList.remove("bt-painting");
            if($("painter")) sync();
        }
        dialog.addEventListener("cancel",e=>{
            if(brush){ e.preventDefault(); cancelPainter(); }
            else if($("painter") && (pinned.size || end!==row || last!==col)) {
                e.preventDefault();
                choose(end,last,false);
            }
        });
        dialog.addEventListener("keydown",e=>{
            if(!(e.ctrlKey||e.metaKey) || e.altKey || e.shiftKey || !$("painter")) return;
            const key={b:"bold",i:"italic",u:"underline"}[e.key.toLowerCase()];
            if(key){ e.preventDefault(); $(key).click(); }
        });
        function controls() {
            const pair=(...items)=>{
                const box=make("div"); box.className="bt-pair"; box.append(...items); editor.append(box);
            };
            function input(key,title,type) {
                const el=make(typeof type==="string"?"input":"select",null,key);
                const label=make("label",title);
                label.append(el);
                if(typeof type!=="string") for(const [v,text] of Object.entries(type)) el.add(new Option(text,v));
                else el.type=type;
                if(type==="number") { el.min=6; el.max=48; }
                el.onchange=()=>{
                    if(key==="scope") { pinned.clear();scope=el.value;sync(); }
                    else if(type==="number" && (!el.value || !el.checkValidity())) sync();
                    else change({[key]:type==="number"?Number(el.value):el.value});
                };
                return label;
            }
            const caption=make("div");
            caption.className="bt-selection-bar";
            caption.setAttribute("role","status");
            caption.append(make("strong","","selection"),make("span","","caption"));
            editor.append(caption,input("scope","Apply to",{cells:"Selected cells",rows:"Entire rows",columns:"Entire columns"}));
            pair(input("font","Font",{sans:"Sans serif",serif:"Serif",mono:"Monospace"}),input("size","Size (pt)","number"));
            const bar=make("div"); bar.className="bt-type";
            for(const [key,title] of Object.entries({bold:"Bold",italic:"Italic",underline:"Underline"})) {
                const b=button(key,title[0],()=>change({[key]:!currentStyle()[key]}));
                b.title=title+" (Ctrl+"+title[0]+")"; b.setAttribute("aria-label",title); bar.append(b);
            }
            editor.append(bar);
            pair(input("align","Alignment",{auto:"Automatic",left:"Left",center:"Center",right:"Right",justify:"Justify"}),
                input("valign","Vertical",{top:"Top",middle:"Middle",bottom:"Bottom"}));
            pair(input("bg","Fill color","color"),input("color","Text color","color"));
            const swatches=make("div"); swatches.className="bt-swatches";
            for(const [bg,title] of [["#ffffff","White"],["#c9efd9","Mint"],["#13774e","Green"],["#ffd7d4","Rose"],["#b12436","Red"],["#fff0b3","Gold"],["#d5e6ff","Sky"],["#234883","Navy"]]) {
                const b=button(null,"",()=>change({bg,color:["Green","Red","Navy"].includes(title)?"#ffffff":"#162d39"}));
                b.dataset.fill=bg; b.style.backgroundColor=bg; b.title=title; b.setAttribute("aria-label",title+" fill"); swatches.append(b);
            }
            editor.append(swatches);
            pair(button("painter","Format painter",()=>{brush=brush?null:currentStyle(); sync();}),
                button("clear","Clear formatting",()=>{cancelPainter();change(null);}));
            editor.append(make("small","","cell-tip"));
            sync();
        }
        function choose(r,c,extend,axis="cells",toggle=false) {
            if(toggle && !brush && scope===axis && dialog.classList.contains("bt-edit-cells")) {
                const keys=keysForSelection();
                if(!keys) return warn();
                const target=keyOf(r,c);
                if(!extend && keys.has(target) && keys.size>1) {
                    keys.delete(target);
                    const prev=[...keys].at(-1);
                    if(axis==="rows") r=prev;
                    else if(axis==="columns") c=prev;
                    else [r,c]=prev.split(":").map(Number);
                } else if(axis==="cells" && keys.size>=10000 && !keys.has(target)) return warn();
                keys.delete(keyOf(r,c));
                pinned.clear();
                for(const key of keys) pinned.add(key);
            } else if(!extend || brush || scope!==axis) pinned.clear();
            if(!extend || brush || scope!==axis) {row=r;col=c;}
            scope=axis;
            end=r; last=c;
            if(!dialog.classList.contains("bt-edit-cells")) {start=0;return activate();}
            if(brush) { const source=brush; brush=null; change(source,true); }
            else sync();
        }
        function decorate(cell,r,c,theme) {
            const props=cellFormat(spec,getStyle(),defaults,r,c,"cells",theme), rule=ruleAt(r,c);
            if(rule) Object.assign(props,{bg:rule.bg,color:rule.color,bold:rule.bold??props.bold});
            cell.style.textAlign=(r?typeof exampleRows[r-1][c]==="number":numeric[c])?"right":"left";
            apply(cell,props);
        }
        function axisButton(axis,i) {
            const isRow=axis==="rows";
            const btn=button(null,isRow?i||"Hdr":letters[i],e=>{
                if(isRow) choose(i,col,e.shiftKey,axis,e.ctrlKey||e.metaKey);
                else choose(row,i,e.shiftKey,axis,e.ctrlKey||e.metaKey);
                focusEnd();
            });
            btn.title=isRow?(i?"Select row "+i:"Select heading row"):"Select column "+letters[i]+" · "+name(i);
            btn.setAttribute("aria-label",btn.title);
            btn.dataset[isRow?"btRow":"btColumn"]=i;
            btn.tabIndex=-1;
            axes.push({btn,axis,i});
            const th=make("th");
            th.className="bt-axis "+(isRow?"bt-row-axis":"bt-col-axis");
            th.scope=isRow?"row":"col";
            th.append(btn);
            return th;
        }
        function move(e,r,c) {
            if(e.key===" " && (e.shiftKey || e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                pinned.clear();
                scope=e.shiftKey?"rows":"columns";
                sync();
                return;
            }
            const dir={ArrowLeft:[0,-1],ArrowRight:[0,1],ArrowUp:[-1,0],ArrowDown:[1,0],
                Home:[0,-c],End:[0,columns.length-1-c],PageDown:[count,0],PageUp:[-count,0]}[e.key];
            if(!dir) return;
            e.preventDefault();
            const y=Math.max(0,Math.min(exampleRows.length,r+dir[0])), x=c+dir[1];
            if(x<0 || x>=columns.length) return;
            if(y && (y<=start || y>start+count)) {
                start=Math.floor((y-1)/count)*count;
                preview(true);
            }
            choose(y,x,e.shiftKey);
            focusEnd();
        }
        function focusEnd() {
            const target=paper.querySelector('[data-bt-cell="'+end+':'+last+'"]');
            target?.focus({preventScroll:true});
            reveal(target);
        }
        function reveal(cell) {
            if(!cell?.isConnected) return;
            const rect=cell.getBoundingClientRect(), bounds=paper.getBoundingClientRect();
            const corner=paper.querySelector(".bt-corner")?.getBoundingClientRect();
            const gutter=corner?.width||0;
            const head=paper.querySelector("th[data-bt-cell]")?.getBoundingClientRect().height||0;
            if(rect.left<bounds.left+gutter || rect.right>bounds.right)
                paper.scrollLeft+=rect.left+rect.width/2-bounds.left-(paper.clientWidth+gutter)/2;
            if(cell.tagName==="TD" && (rect.top<bounds.top+head+(corner?.height||0) || rect.bottom>bounds.bottom))
                paper.scrollTop+=rect.top+rect.height/2-bounds.top-(paper.clientHeight+head+(corner?.height||0))/2;
        }
        function preview(edit,showTheme=false) {
            const s=getStyle(), theme=BITableThemes.resolve(spec,s,defaults), info=$("source");
            const withTotal=showTheme && spec.total && exampleRows.length;
            const first=edit?start:0, limit=Math.min(first+(edit?count:8),exampleRows.length);
            info.textContent=limit?(first+1)+"–"+limit+" of "+exampleRows.length+" rows":"Headings only";
            if(edit && exampleRows.length>count) {
                for(const dir of [-1,1]) {
                    const b=button(null,dir<0?"‹":"›",()=>{
                        start+=dir*count;
                        preview(true);paper.scrollTop=0;
                        (paper.querySelector('[data-bt-cell="'+(start+1)+':'+col+'"]')||paper).focus({preventScroll:true});
                    });
                    b.disabled=dir<0?!first:limit>=exampleRows.length;
                    b.setAttribute("aria-label",dir<0?"Previous rows":"Next rows"); info.append(b);
                }
            }
            const table=make("table");
            visible=[]; axes=[];
            if(showTheme && spec.title) {
                const caption=table.createCaption();
                caption.textContent=spec.title;
                caption.style.textAlign="left";
                apply(caption,theme.titleStyle);
            }
            if(s.widths?.length===columns.length && s.widths.every(n=>n>=1 && n<=1000)) {
                const colgroup=make("colgroup"), sum=s.widths.reduce((a,b)=>a+b,0);
                table.style.tableLayout="fixed";
                table.style.minWidth=(Math.max(columns.length*68,36*sum/Math.min(...s.widths))+(edit?44:0))+"px";
                if(edit) {
                    const gutter=make("col");
                    gutter.style.width="44px";
                    colgroup.append(gutter);
                }
                for(const n of s.widths) {
                    const col=make("col");
                    col.style.width=edit?"calc("+100*n/sum+"% - "+44*n/sum+"px)":100*n/sum+"%";
                    colgroup.append(col);
                }
                table.append(colgroup);
            }
            if(edit) {
                const tr=table.insertRow(), corner=make("th");
                corner.className="bt-axis bt-corner";
                tr.append(corner,...columns.map((_,i)=>axisButton("columns",i)));
                paper.setAttribute("aria-label","Table cells. Shift and arrows extend a selection. Shift+Space selects rows. Ctrl+Space selects columns.");
            } else paper.setAttribute("aria-label","Table example");
            const draw=(r,data)=>{
                const tr=table.insertRow();
                if(edit) tr.append(axisButton("rows",r));
                columns.forEach((_,c)=>{
                    const cell=make(r?"td":"th",r?(data[c]??""):name(c));
                    if(!cell.textContent) cell.append(document.createElement("br"));
                    decorate(cell,r,c,theme);
                    borders(cell,theme,r,c,!withTotal && r===limit,c===columns.length-1);
                    cell.dataset.btCell=r+":"+c;
                    cell.title=(r?"Row "+r:"Heading")+" · "+name(c);
                    if(activate) {
                        cell.onclick=e=>{ choose(r,c,e.shiftKey,"cells",e.ctrlKey||e.metaKey); focusEnd(); };
                        cell.oncontextmenu=e=>{e.preventDefault();choose(r,c,false);focusEnd();};
                    }
                    if(edit) {
                        visible.push({cell,r,c});
                        cell.onkeydown=e=>move(e,r,c);
                    }
                    tr.append(cell);
                });
            };
            const groups=(s.groups||[]).filter(g=>g.start+g.span<=columns.length && g.span>0).sort((a,b)=>a.start-b.start);
            if(groups.length) {
                const tr=table.insertRow();
                tr.className="bt-group-row";
                if(edit) tr.append(make("th"));
                let next=0;
                function segment(end,title) {
                    if(end<=next) return;
                    const cell=make("th",title);
                    cell.colSpan=end-next;
                    cell.scope="colgroup";
                    if(title) cell.dataset.btGroup=next;
                    apply(cell,{...theme.headerStyle,align:"center"});
                    borders(cell,theme,0,next,false,end===columns.length);
                    tr.append(cell);
                    next=end;
                }
                for(const g of groups) {
                    if(g.start<next) continue;
                    segment(g.start,"");
                    segment(g.start+g.span,g.label);
                }
                segment(columns.length,"");
            }
            draw(0,columns);
            for(let i=first;i<limit;i++) draw(i+1,exampleRows[i]);
            if(withTotal) {
                const tr=table.insertRow();
                sums().forEach((value,c)=>{
                    const cell=tr.insertCell();
                    cell.textContent=typeof value==="number"?Number(value.toPrecision(14)):value;
                    cell.style.textAlign=typeof value==="number"?"right":"left";
                    apply(cell,{...theme.totalStyle,...s.columns?.[c]});
                    borders(cell,theme,-1,c,true,c===columns.length-1);
                });
            }
            if(edit) sync();
            const {scrollLeft,scrollTop}=paper;
            paper.replaceChildren(table); paper.scrollLeft=scrollLeft; paper.scrollTop=scrollTop;
            if(edit && revealInitial) {
                revealInitial=false;
                requestAnimationFrame(()=>reveal(paper.querySelector('[data-bt-cell="'+row+':'+col+'"]')));
            }
        }
        return {preview,controls,cancelPainter};
    }
    return {create,resolve,apply,removeIndex,cellFormat};
})();
