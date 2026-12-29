// Table themes carry presentation only. Keep data, labels, rules and cell overrides on the table.
window.BITableThemes = (() => {
    "use strict";
    const parts = {titleStyle:"Title",headerStyle:"Headers",bodyStyle:"Rows",totalStyle:"Totals"};
    const lines = {none:"None",outside:"Outside",all:"All borders",rows:"Between rows",columns:"Between columns",header:"Under headers"};
    const colors = ["stripeBg","borderColor"];
    const validColor = value=>typeof value==="string" && /^#[0-9a-f]{6}$/i.test(value);
    const base = {font:"sans",bold:false,italic:false,underline:false,align:"auto",valign:"top"};
    function resolve(spec,style,defaults) {
        const t={...defaults,...style};
        const size=spec.size||defaults.size, font=spec.font||"sans";
        const padding=({compact:2,large:7})[spec.spacing]??4;
        const body={...base,font,size,align:t.align,bold:!!spec.bold,color:t.bodyColor,bg:"#ffffff"};
        return {
            titleStyle:{...base,font,size:spec.titleSize||11,bold:true,align:"left",valign:"middle",
                color:defaults.headerBg,...style.titleStyle},
            headerStyle:{...body,bold:true,size:spec.headerSize||size,bg:t.headerBg,color:t.headerColor,...style.headerStyle},
            bodyStyle:{...body,...style.bodyStyle},
            totalStyle:{...body,bold:true,bg:"#e0ecf0",...style.totalStyle},
            striped:style.striped??spec.striped??true, stripeBg:t.stripeBg,
            headerPadding:style.headerPadding??padding,bodyPadding:style.bodyPadding??padding,
            borderMode:style.borderMode??(spec.grid?"all":"rows"),borderColor:t.borderColor,
            borderStyle:style.borderStyle||"solid",borderWidth:style.borderWidth??(style.borderMode?1:0.5)
        };
    }
    // Build independent band defaults even on a table that already has custom fonts.
    function preset(name,ink,soft,mode,variant="medium") {
        const light=variant==="light", dark=variant==="dark";
        const title={...base,size:13,bold:true,align:"left",valign:"middle",color:ink};
        const head={...base,size:11,bold:true,align:"center",valign:"middle",bg:light?soft:ink,color:light?ink:"#ffffff"};
        const rows={...base,size:10,valign:"middle",bg:"#ffffff",color:"#192c3d"};
        if(dark) {
            Object.assign(title,{bg:ink,color:"#ffffff",size:14});
            Object.assign(head,{bg:soft,color:ink});
        }
        return {name,style:{titleStyle:title,headerStyle:head,bodyStyle:rows,
            totalStyle:{...rows,bold:true,bg:soft,color:ink},striped:!light,stripeBg:soft,
            borderMode:mode,borderColor:light?ink:"#b8c8d5",borderWidth:light?1:0.5,borderStyle:"solid",
            headerPadding:5,bodyPadding:3}};
    }
    // A local, editable Blue Opal palette. Only ordinary table styles are persisted.
    const opal=preset("Blue Opal","#13688c","#eaf5fb","all");
    Object.assign(opal.style.titleStyle,{size:14,color:"#134e6b",bg:"#dbeef8"});
    Object.assign(opal.style.headerStyle,{size:12});
    Object.assign(opal.style.totalStyle,{bg:"#cce7f4",color:"#103f59"});
    Object.assign(opal.style,{borderColor:"#a3c9df",bodyPadding:4});
    const presets=[
        opal,
        preset("Paper","#2e4359","#f0f3f8","header","light"),
        preset("Sky","#265e9f","#e1efff","outside","light"),
        preset("Sage","#226753","#e4f4ec","rows","light"),
        preset("Ocean","#235697","#edf5ff","all"),
        preset("Forest","#165c4c","#ecf6f2","none"),
        preset("Plum","#724183","#f6f0fa","rows"),
        preset("Indigo","#373583","#eef0ff","none","dark"),
        preset("Graphite","#293844","#eef2f5","all","dark"),
        preset("Copper","#8f391a","#fff1e4","outside","dark")
    ];
    function accentTheme(rgb,i) {
        const channels=rgb.slice(1).match(/../g).map(v=>parseInt(v,16));
        const tint="#"+channels.map(n=>Math.round(255-(255-n)*.12).toString(16)).join("");
        const result=preset("Accent "+(i+1),rgb,tint,"rows");
        const lum=channels.map(n=>n/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);
        if(lum[0]*.2126+lum[1]*.7152+lum[2]*.0722>.18) {
            for(const key of ["titleStyle","headerStyle","totalStyle"]) result.style[key].color="#101a23";
        }
        return result;
    }
    // Local preferences are per account and origin. A report stores the actual values, never a browser key.
    function valid(theme) {
        if(!theme||typeof theme.name!=="string"||!theme.name.trim()||theme.name.length>40) return false;
        const s=theme.style;
        return !!s && Object.keys(s).length===12 && colors.every(k=>validColor(s[k])) &&
            typeof s.striped==="boolean" && typeof s.borderMode==="string" && Object.hasOwn(lines,s.borderMode) &&
            ["solid","dotted","dashed","double"].includes(s.borderStyle) &&
            Number.isFinite(s.borderWidth) && s.borderWidth>=.5 && s.borderWidth<=4 &&
            [s.headerPadding,s.bodyPadding].every(x=>Number.isInteger(x)&&x>=0&&x<=20) &&
            Object.keys(parts).every(k=>{
                const f=s[k];
                return f && Object.keys(f).every(prop=>Object.hasOwn(base,prop)||["color","bg","size"].includes(prop)) &&
                    validColor(f.color) && (k==="titleStyle" && f.bg===undefined || validColor(f.bg)) &&
                    ["sans","serif","mono"].includes(f.font) && ["left","center","right","auto","justify"].includes(f.align) &&
                    ["middle","bottom","top"].includes(f.valign) && Number.isInteger(f.size) && f.size>=6 && f.size<=48 &&
                    [f.bold,f.italic,f.underline].every(b=>typeof b==="boolean");
            });
    }
    function library() {
        const id=document.getElementById("bi-app").dataset.userId, key="querycanvas.bi.themes.v1."+id;
        let saved=[];
        try {
            const raw=id && localStorage.getItem(key);
            if(raw && raw.length<100000) saved=JSON.parse(raw).slice(0,30).filter(valid);
        } catch { /* A blocked store doesn't prevent applying styles to a report. */ }
        return {
            list:()=>saved,
            write(next) {
                if(next.length>30) return "Remove a theme to save a new one. You can keep up to 30.";
                if(!next.every(valid)) return "Check the theme colors and sizes.";
                try {
                    if(!id) return "Sign in to save reusable themes.";
                    localStorage.setItem(key,JSON.stringify(next));
                    saved=next;
                    return "";
                } catch { return "Browser storage is unavailable. You can still apply these settings to the report."; }
            }
        };
    }
    function open({editor,controls,style,spec,defaults,update,element,button,input,field,select,group,folded}) {
        const store=library();
        const appearance=()=>resolve(spec,style,defaults);
        let part="headerStyle";
        const gallery=element("div",null,"gallery"), mine=element("div",null,"gallery");
        const status=element("small","","library-status");
        status.setAttribute("role","status");
        const tabs=element("div",null,"parts"), panel=element("div",null,"options");
        const partButtons=new Map();
        const cards=new Map();
        function markActive() {
            const current=JSON.stringify(appearance());
            for(const [btn,theme] of cards) {
                const value=JSON.stringify(resolve(spec,theme.style,defaults));
                btn.setAttribute("aria-pressed",String(value===current));
            }
        }
        function changed() { markActive(); update(); }
        function card(theme,custom=false) {
            const s=theme.style, btn=button("",()=>{
                Object.assign(style,structuredClone(s));
                draw();
                changed();
            },"theme",theme.name);
            const grid=element("span",null,"mini");
            grid.setAttribute("aria-hidden","true");
            for(let r=0;r<4;r++) {
                const strip=element("i"), f=r?s.bodyStyle:s.headerStyle;
                strip.style.backgroundColor=r===2 && s.striped?s.stripeBg:f.bg;
                strip.style.color=f.color;
                strip.append(element("i"),element("i"),element("i"));
                grid.append(strip);
            }
            btn.append(grid,element("span",theme.name));
            cards.set(btn,theme);
            if(!custom) return btn;
            const box=element("div",null,"saved");
            const remove=button("×",()=>{
                const error=store.write(store.list().filter(item=>item!==theme));
                status.textContent=error||"Removed "+theme.name+" from this browser.";
                if(!error) savedCards();
            },"delete-theme","Remove theme "+theme.name);
            box.append(btn,remove);
            return box;
        }
        function savedCards() {
            for(const btn of mine.querySelectorAll(".bt-theme")) cards.delete(btn);
            mine.replaceChildren(...store.list().map(t=>card(t,true)));
            markActive();
        }
        for(const t of presets) gallery.append(card(t));
        const name=input("",()=>{status.textContent="";});
        name.maxLength=40;
        name.placeholder="Theme name";
        name.setAttribute("aria-label","Theme name");
        const save=button("Save theme",()=>{
            const text=name.value.trim();
            if(!text) {status.textContent="Give this theme a name.";name.focus();return;}
            if([...presets,...store.list()].some(t=>t.name.toLowerCase()===text.toLowerCase())) {
                status.textContent="That name is in use. Choose another name.";name.focus();return;
            }
            const error=store.write([{name:text,style:appearance()},...store.list()]);
            status.textContent=error||"Saved "+text+" for your reports in this browser.";
            if(!error) {name.value="";savedCards();}
        },"save-theme");
        name.onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();save.click();}};
        const line=element("div",null,"save-row");line.append(name,save);
        const picker=element("input"), imports=element("div",null,"gallery"), officeNote=element("small");
        picker.type="file"; picker.accept=".xlsx,.thmx"; picker.hidden=true;
        const read=button("Import Excel colors…",()=>picker.click(),"import-theme");
        function section(key,label,items,action) {
            const bar=element("div",null,"row");
            const wrap=element("div",null,"section");
            wrap.id="bt-"+key;
            wrap.append(...items);
            const toggle=button(label,()=>{
                if(wrap.hidden) folded.delete(key);
                else folded.add(key);
                sync();
            },"fold");
            function sync() {
                wrap.hidden=folded.has(key);
                toggle.setAttribute("aria-expanded",String(!wrap.hidden));
            }
            toggle.setAttribute("aria-controls",wrap.id);
            sync();
            bar.append(toggle);
            if(action) bar.append(action);
            editor.append(bar,wrap);
            return toggle;
        }
        officeNote.setAttribute("role","status");
        officeNote.hidden=true;
        picker.onchange=async()=>{
            const file=picker.files[0];
            if(!file) return;
            read.disabled=true;
            officeNote.hidden=false;
            officeNote.textContent="Reading theme colors…";
            for(const btn of imports.children) cards.delete(btn);
            imports.replaceChildren();
            try {
                const colors=await BIOfficeColors.accents(file);
                if(!read.isConnected) return;
                if(folded.has("presets")) presetToggle.click();
                imports.append(...colors.map((rgb,i)=>card(accentTheme(rgb,i))));
                markActive();
                officeNote.textContent="Choose a workbook accent below. Only theme colors were read.";
            } catch {
                officeNote.textContent="No usable theme found. Choose an unencrypted .xlsx or .thmx file with RGB accents.";
            } finally {
                picker.value="";
                read.disabled=false;
            }
        };
        const presetToggle=section("presets","Table styles",[picker,gallery,officeNote,imports],read);
        section("personal","My themes",[line,status,mine,
            element("small","Themes save colors, type and borders in this browser. Cell overrides and rules stay with the table.")]);
        savedCards();
        const pick=(key)=>{part=key;draw();};
        for(const [key,label] of Object.entries({...parts,borders:"Borders"})) {
            const b=button(label,()=>pick(key));
            b.dataset.band=key;
            partButtons.set(key,b);
            tabs.append(b);
        }
        function draw() {
            for(const [key,b] of partButtons) b.setAttribute("aria-pressed",String(key===part));
            panel.replaceChildren();
            const s=appearance(), border=part==="borders", f=border?s:s[part];
            function set(key,v,root=false) {
                if(border) {
                    // Legacy tables only have a grid flag. Materialize the mode
                    // when the user changes the line style or weight directly.
                    style.borderMode??=s.borderMode;
                    style[key]=v;
                }
                else if(root) style[key]=v;
                else style[part]={...style[part],[key]:v};
                changed();
            }
            function control(label,key,type,root=false) {
                const value=(root?s:f)[key], id="bt-theme-"+key;
                let box;
                if(Array.isArray(type)) {
                    const [min,max,step=1]=type;
                    box=input(value,v=>{if(v!=="" && box.checkValidity()) set(key,Number(v),root);},"number");
                    Object.assign(box,{min,max,step});
                    box.onchange=()=>{if(!box.value||!box.checkValidity()) box.value=(root?appearance():appearance()[part])[key];};
                } else if(type==="color") {
                    box=input(value||"#ffffff",v=>{set(key,v,root);if(part==="titleStyle" && key==="bg") panel.querySelector("#bt-transparent").checked=false;},"color");
                } else if(type==="checkbox") {
                    box=element("input");
                    box.type="checkbox"; box.checked=value; box.onchange=()=>{set(key,box.checked,root);draw();};
                } else box=select(value,type,v=>{set(key,v,root);if(key==="borderMode") draw();});
                box.id=id;
                return field(label,box);
            }
            if(border) {
                const modes=element("div",null,"border-modes");
                for(const [key,label] of Object.entries(lines)) {
                    const b=button("",()=>{set("borderMode",key);draw();});
                    b.dataset.border=key;
                    b.setAttribute("aria-pressed",String(key===s.borderMode));
                    b.append(element("i"),element("span",label));modes.append(b);
                }
                panel.append(modes);
                if(s.borderMode!=="none") panel.append(group(
                    control("Line style","borderStyle",{solid:"Single",dashed:"Dashed",dotted:"Dotted",double:"Double"}),
                    control("Weight (pt)","borderWidth",[0.5,4,0.5]),control("Line color","borderColor","color")));
                return;
            }
            const header=part==="headerStyle", body=part==="bodyStyle", title=part==="titleStyle";
            const type=element("div",null,"type");
            for(const [key,label] of Object.entries({bold:"Bold",italic:"Italic",underline:"Underline"})) {
                const b=button(label[0],()=>{set(key,b.getAttribute("aria-pressed")!=="true");b.setAttribute("aria-pressed",String(style[part][key]));},"emphasis",label);
                b.dataset.emphasis=key;
                b.setAttribute("aria-pressed",String(f[key]));type.append(b);
            }
            const align={auto:"Automatic",left:"Left",center:"Center",right:"Right",justify:"Justify"};
            const vertical={top:"Top",middle:"Middle",bottom:"Bottom"};
            panel.append(group(control("Font","font",{sans:"Sans serif",serif:"Serif",mono:"Monospace"}),control("Size (pt)","size",[6,48]),type),
                group(control("Alignment","align",align),control("Vertical","valign",vertical),
                    ...(header||body?[control("Padding (pt)",header?"headerPadding":"bodyPadding",[0,20],true)]:[])));
            const fill=group(control("Background","bg","color"),control("Text color","color","color"));
            if(body && s.striped) fill.append(control("Alternate fill","stripeBg","color",true));
            if(title) {
                const clear=element("input");clear.type="checkbox";clear.id="bt-transparent";clear.checked=!f.bg;
                clear.onchange=()=>{
                    if(clear.checked) {if(style.titleStyle) delete style.titleStyle.bg;}
                    else return set("bg",panel.querySelector("#bt-theme-bg").value);
                    changed();
                };
                fill.append(field("No fill",clear));
            }
            panel.append(fill);
            if(body) panel.append(control("Banded rows","striped","checkbox",true));
            if(title&&!spec.title) panel.append(element("small","Add a heading in Properties to show the title."));
            if(part==="totalStyle"&&!spec.total) panel.append(element("small","Enable Sum numeric columns in Properties to show totals."));
        }
        controls.replaceChildren(tabs,panel);
        draw();
    }
    return {open,resolve};
})();
