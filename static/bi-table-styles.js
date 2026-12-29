// Report-only formatting. All edits live in a draft until the caller accepts it.
window.BITableStyles = (() => {
    "use strict";
    const palette = {
        Green:["#d9f3e6","#0c5635"], Red:["#fde2e0","#8d2424"], Amber:["#fff1cb","#744507"],
        Blue:["#e1edff","#194a8d"], Purple:["#ece5ff","#563691"]
    };
    const operators = {
        gt:"Greater than", gte:"At least", lt:"Less than", lte:"At most", between:"Between",
        eq:"Equal to", ne:"Not equal to", contains:"Contains", empty:"Is blank"
    };
    const symbols = {gt:">", gte:"≥", lt:"<", lte:"≤", eq:"=", ne:"≠", between:"between", contains:"contains", empty:"is blank"};
    const number = v => {
        const text = String(v ?? "").trim();
        return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d{1,3})?$/.test(text) && Number.isFinite(+text) ? +text : NaN;
    };
    function matches(rule, value) {
        const text = String(value ?? "").trim().toLowerCase(), expected = rule.value.trim().toLowerCase();
        const n = number(value), first = number(expected);
        if(rule.op === "empty") return !text;
        if(rule.op === "eq" || rule.op === "ne") {
            const same = Number.isFinite(n) && Number.isFinite(first) ? n === first : text === expected;
            return rule.op === "eq" ? same : !same;
        }
        if(rule.op === "contains") return !!expected && text.includes(expected);
        if(rule.op === "between") return n >= first && n <= number(rule.value2);
        return {gt:n>first, gte:n>=first, lt:n<first, lte:n<=first}[rule.op];
    }
    const element = (tag, text, cls) => {
        const node = document.createElement(tag);
        if(text != null) node.textContent = text;
        if(cls) node.className = "bt-"+cls;
        return node;
    };
    function button(text, action, cls, hint) {
        const btn = element("button", text, cls);
        btn.type = "button";
        btn.onclick = action;
        if(hint) {
            btn.title = hint;
            btn.setAttribute("aria-label", hint);
        }
        return btn;
    }
    function field(label, input) {
        const group = element("label", label);
        group.append(input);
        return group;
    }
    function select(value, options, change) {
        const control = element("select");
        for(const [key,name] of Object.entries(options)) control.add(new Option(name,key));
        control.value = value;
        control.onchange = () => change(control.value);
        return control;
    }
    function input(value, change, type="text") {
        const node = element("input");
        node.type = type;
        node.value = value ?? "";
        node.maxLength = 120;
        node.oninput = () => change(node.value);
        return node;
    }
    function group(...nodes) {
        const box = element("div",null,"pair");
        box.append(...nodes);
        return box;
    }
    function defaultsFor(spec) {
        const size=({compact:8,large:11})[document.getElementById("br-density")?.value]||10;
        return {size,headerBg:spec.color || document.getElementById("br-accent")?.value || "#225876",
            headerColor:"#ffffff",bodyColor:spec.ink||"#182934",stripeBg:"#f2f6f8",borderColor:"#dce4e9",align:"auto"};
    }
    function open(spec, labels, exampleRows, onApply, options={}) {
        const dialog = element("dialog");
        dialog.id = "bt-dialog";
        dialog.setAttribute("aria-labelledby","bt-title");
        dialog.innerHTML = '<div class="bt-top"><div><h2 id="bt-title">Format table</h2><span id="bt-name"></span></div>'+
            '<button type="button" id="bt-close" aria-label="Close table formatting">×</button></div>'+
            '<div class="bt-main"><div class="bt-side"><div class="bt-tabs" role="group" aria-label="Formatting options"></div>'+
            '<div id="bt-editor"></div></div><div class="bt-sample">'+
            '<div class="bt-row bt-live"><h3>Live preview</h3><small id="bt-source"></small>'+
            '<div class="bt-zoom" role="group" aria-label="Table preview zoom">'+
            '<button type="button" id="bt-less" aria-label="Zoom table out">−</button>'+
            '<button type="button" id="bt-zoom" title="Reset table zoom to 100%" aria-label="Reset table zoom">100%</button>'+
            '<button type="button" id="bt-more" aria-label="Zoom table in">+</button></div></div>'+
            '<div class="bt-paper" tabindex="0" role="region" aria-label="Table example"></div>'+
            '<div id="bt-theme-controls"></div>'+
            '<div class="bt-row"><h3>Rule order</h3><button type="button" id="bt-templates">Templates</button>'+
            '<button type="button" id="bt-add">+ Add rule</button></div>'+
            '<small>Rules run from the top. Each cell uses its first matching rule.</small>'+
            '<div id="bt-rules"></div></div></div>'+
            '<div class="bt-bottom"><button type="button" id="bt-reset">Reset formatting</button>'+
            '<span id="bt-error" role="status"></span><button type="button" id="bt-cancel">Cancel</button>'+
            '<button type="button" id="bt-apply">Apply formatting</button></div>';
        const $ = id => dialog.querySelector("#bt-"+id);
        const editor = $("editor"), order = $("rules"), paper = dialog.querySelector(".bt-paper");
        const folded=new Set();
        const zoomSteps=[50,65,75,85,100,110,125,150,175,200,250,300];
        let zoomIndex=zoomSteps.indexOf(100);
        function zoomTable(index,event) {
            const next=Math.min(zoomSteps.length-1,Math.max(0,index));
            if(next===zoomIndex) return;
            zoomIndex=next;
            const percent=zoomSteps[next];
            BIReportZoom.anchor(paper,paper.querySelector("table"),event,()=>{
                paper.style.setProperty("--bt-factor",percent/100);
                $("zoom").textContent=percent+"%";
                $("less").disabled=!next;
                $("more").disabled=next===zoomSteps.length-1;
            });
        }
        $("less").onclick=()=>zoomTable(zoomIndex-1);
        $("more").onclick=()=>zoomTable(zoomIndex+1);
        $("zoom").onclick=()=>zoomTable(zoomSteps.indexOf(100));
        BIReportZoom.listen(paper,(direction,event)=>zoomTable(direction?zoomIndex+direction:zoomSteps.indexOf(100),event));
        const all=element("input");
        all.type="checkbox";
        all.id="bt-theme-all";
        const themeOnly=options.selectedCount>1;
        if(themeOnly) {
            dialog.classList.add("bt-selection-only");
            $("title").textContent="Format "+options.selectedCount+" selected tables";
            $("apply").textContent="Apply to selection";
            $("reset").textContent="Revert changes";
            const notice=element("small","Only the theme changes. Each table keeps its column names, cell formatting and rules.");
            dialog.querySelector(".bt-tabs").replaceWith(notice);
        } else if(options.tableCount>1) {
            const toggle=field("Use these theme settings on all "+options.tableCount+" tables",all);
            toggle.className="bt-all";
            toggle.title="Keep each table’s labels, data, cell overrides and conditional rules.";
            $("close").before(toggle);
        }
        const columns = labels.map((v,i)=>String(v || "Column "+(i+1)));
        const rows = exampleRows.slice(0,8);
        const numeric = columns.map((_,i)=>exampleRows.slice(0,60).some(row=>typeof row[i]==="number"));
        const defaults = defaultsFor(spec);
        let style = JSON.parse(JSON.stringify(spec.tableStyle || {}));
        if(!style.widths && spec.widths?.length===columns.length) {
            const min=Math.min(...spec.widths,1);
            style.widths=spec.widths.map(n=>Math.min(1000,n/min));
        }
        let rules = (style.rules || []).map(r=>({value:"",value2:"",...r}));
        const tabs = themeOnly ? [] : ["Themes","Cells","Column headings","Rules"];
        let active = rules.length ? 0 : -1, tab = tabs.includes(options.tab) ? options.tab : "Themes";
        let column = Math.max(0,numeric.lastIndexOf(true));
        const name = i => style.labels?.[i] || columns[i];
        const names = () => columns.map((v,i) => name(i) === v ? v : name(i)+" · "+v);
        $("name").textContent = (themeOnly?"Previewing ":"")+(spec.title || spec.range || "Report table");
        for(const label of tabs) {
            const btn = button(label, () => { tab=label; render(); });
            if(label==="Cells") btn.id="bt-cells";
            dialog.querySelector(".bt-tabs").append(btn);
        }
        const cells = BICellStyles.create({
            dialog, paper, editor, columns, exampleRows, numeric, name, defaults, spec, initialCell:options.initialCell,
            getStyle:()=>style, getRules:()=>rules, matches,
            activate:themeOnly ? null : ()=>{ tab="Cells"; render(); }
        });
        function preview() {
            cells.preview(tab==="Cells",tab==="Themes");
        }
        function validate(rule) {
            if(!columns[rule.column]) return "Choose a column.";
            if(rule.op==="empty") return "";
            if(!rule.value.trim()) return "Enter a value.";
            if(["gt","gte","lt","lte","between"].includes(rule.op) && !Number.isFinite(number(rule.value))) return "Enter a number.";
            if(rule.op==="between") {
                if(!Number.isFinite(number(rule.value2))) return "Enter an upper limit.";
                if(number(rule.value)>number(rule.value2)) return "Put the lower limit first.";
            }
            return "";
        }
        function layoutError() {
            const occupied=new Set();
            for(const {label,start,span} of style.groups||[]) {
                if(!label.trim()) return "Enter a name for each column group.";
                if(start<0 || span<1 || start+span>100) return "Choose the first and last columns in order.";
                for(let i=start;i<start+span;i++) {
                    if(occupied.has(i)) return "Column groups overlap. Adjust their first or last column.";
                    occupied.add(i);
                }
            }
            if(style.widths?.some(n=>!Number.isFinite(n)||n<1||n>1000)) return "Use widths from 1 to 1,000.";
            return "";
        }
        function update() {
            preview();
            const invalid = rules.findIndex(rule=>validate(rule));
            $("error").textContent = invalid<0 ? layoutError() : "Rule "+(invalid+1)+" · "+validate(rules[invalid]);
            $("apply").disabled = !!$("error").textContent;
            $("add").disabled = !columns.length || rules.length>=20;
            $("add").title = rules.length>=20 ? "Up to 20 rules per table" : "";
            $("templates").hidden = !rules.length || rules.length>=20;
            rules.forEach((rule,i)=>{
                const btn = order.children[i].firstElementChild;
                const mark = btn.querySelector(".bt-mark");
                mark.style.backgroundColor = rule.bg;
                mark.style.color = rule.color;
                mark.style.fontWeight = rule.bold ? 700 : 400;
                const value = rule.op==="empty" ? "" : rule.value + (rule.op==="between" ? " and "+rule.value2 : "");
                const summary = [name(rule.column) || "Choose a column",symbols[rule.op],value].join(" ");
                btn.querySelector("strong").textContent = summary;
                btn.title = "Edit rule "+(i+1)+" · "+summary;
                const count = rows.filter(row=>matches(rule,row[rule.column])).length;
                btn.querySelector("small").textContent = (rule.target==="row"?"Entire row":"Matching cell")+
                    (rows.length ? " · "+count+" of "+rows.length+" in preview" : "");
            });
        }
        function choose(index) {
            active = index;
            tab = "Rules";
            render();
            if(window.matchMedia("(max-width:765px)").matches) dialog.querySelector(".bt-main").scrollTop=0;
            else order.children[index]?.scrollIntoView({block:"nearest"});
            if(dialog.open) editor.querySelector("select")?.focus({preventScroll:true});
        }
        function swap(i,j) {
            [rules[i],rules[j]] = [rules[j],rules[i]];
            choose(j);
        }
        function drawOrder() {
            order.replaceChildren();
            if(!rules.length) order.append(element("div","No rules yet. Add a rule or choose a starting point under Rules.","empty"));
            rules.forEach((rule,i)=>{
                const line = element("div",null,"line");
                const btn = button("",()=>choose(i),"pick");
                const label = element("span");
                label.append(element("strong"),element("small"));
                btn.append(element("span",String(i+1)),element("span","Aa","mark"),label);
                btn.setAttribute("aria-pressed",String(tab==="Rules" && i===active));
                const up = button("↑",()=>swap(i,i-1),"icon","Move rule "+(i+1)+" up");
                const down = button("↓",()=>swap(i,i+1),"icon","Move rule "+(i+1)+" down");
                up.disabled = !i;
                down.disabled = i===rules.length-1;
                line.append(btn,up,down,button("×",()=>{
                    rules.splice(i,1);
                    choose(Math.min(i,rules.length-1));
                },"icon","Remove rule "+(i+1)));
                order.append(line);
            });
        }
        function rule(op,value,shade) {
            const [bg,color] = palette[shade];
            return {column,op,value,value2:"",target:"row",bg,color,bold:false};
        }
        function add(...entries) {
            const i = rules.length;
            rules.push(...entries);
            choose(i);
        }
        function start() {
            editor.append(element("h3","Conditional formatting"),
                element("p","Choose a column to decide which rows change color. You can adjust each rule after adding it."),
                field("Check values in",select(column,names(),v=>column=Number(v))));
            const examples = [
                ["Positive / negative","Green above zero, red below zero",()=>add(rule("gt","0","Green"),rule("lt","0","Red")),["Green","Red"]],
                ["Status","Green for Approved, red for Rejected",()=>add(rule("eq","Approved","Green"),rule("eq","Rejected","Red")),["Green","Red"]],
                ["Missing values","Show rows with a blank value in amber",()=>add(rule("empty","","Amber")),["Amber"]]
            ];
            for(const [title,help,create,shades] of examples) {
                const btn = button("",create,"example");
                const label = element("span"), sample = element("span",null,"example-swatch");
                label.append(element("strong",title),element("small",help));
                for(const shade of shades) {
                    const band = element("span");
                    band.style.backgroundColor = palette[shade][0];
                    band.style.color = palette[shade][1];
                    sample.append(band);
                }
                btn.append(sample,label,element("span","›"));
                btn.disabled = !columns.length || shades.length+rules.length>20;
                editor.append(btn);
            }
            const custom = button("+ Create my own rule",()=>$("add").click(),"custom");
            custom.disabled = !columns.length;
            editor.append(custom);
        }
        function edit(rule) {
            column = rule.column;
            editor.append(element("h3","Edit rule "+(active+1)),
                field("Check values in",select(column,names(),v=>{
                    rule.column = column = Number(v);
                    update();
                    paper.querySelectorAll("th")[column]?.scrollIntoView({block:"nearest",inline:"nearest"});
                })));
            const condition = field("Condition",select(rule.op,operators,v=>{
                rule.op=v;
                if(v==="empty") rule.value="";
                if(v!=="between") rule.value2="";
                render();
            }));
            function compare(key) {
                const box = input(rule[key],v=>{rule[key]=v;update();});
                if(!["eq","ne","contains"].includes(rule.op)) box.inputMode="decimal";
                box.placeholder = box.inputMode ? "Enter a number" : "Enter a value";
                return box;
            }
            if(rule.op==="empty") editor.append(condition);
            else if(rule.op==="between") editor.append(condition,group(field("From",compare("value")),field("To",compare("value2"))));
            else editor.append(group(condition,field("Value",compare("value"))));
            const target = select(rule.target,{row:"Entire row",cell:"Matching cell only"},v=>{rule.target=v;update();});
            editor.append(field("Apply to",target));
            const choices = element("div",null,"chips");
            for(const [shade,[bg,color]] of Object.entries(palette)) {
                const choice = button("Aa",()=>{Object.assign(rule,{bg,color});render();},"chip",shade);
                choice.style.backgroundColor = bg;
                choice.style.color = color;
                choice.setAttribute("aria-pressed",String(rule.bg===bg && rule.color===color));
                choices.append(choice);
            }
            editor.append(element("h3","Highlight style"),choices);
            function color(key) {
                return input(rule[key],v=>{
                    rule[key]=v;
                    for(const choice of choices.children) choice.setAttribute("aria-pressed","false");
                    update();
                },"color");
            }
            const bold=element("input");
            bold.type="checkbox";
            bold.checked=rule.bold;
            bold.onchange=()=>{rule.bold=bold.checked;update();};
            editor.append(group(field("Fill",color("bg")),field("Text",color("color"))),field("Bold text",bold));
        }
        function headings() {
            const top=element("div",null,"row");
            const addGroup=button("+ Add group",()=>{
                const start=columns.findIndex((_,i)=>!covered(i));
                if(start<0) return;
                (style.groups??=[]).push({label:"",start,span:1});
                refreshGroups();
                sets.lastElementChild.querySelector("input").focus();
            });
            addGroup.id="bt-add-group";
            const covered=i=>(style.groups||[]).some(g=>i>=g.start && i<g.start+g.span);
            const sets=element("div",null,"groups");
            top.append(element("h3","Group headings"),addGroup);
            editor.append(top,element("p","Add a heading above adjacent columns, such as PFE and MTM."),sets);
            function refreshGroups(initial=false) {
                sets.replaceChildren();
                for(const [index,g] of (style.groups||[]).entries()) {
                    const card=element("div",null,"group-box");
                    const line=element("div",null,"row");
                    const caption=input(g.label,value=>{g.label=value;update();});
                    caption.placeholder="Group name";
                    caption.setAttribute("aria-label","Group "+(index+1)+" name");
                    caption.dataset.groupLabel=index;
                    const remove=button("×",()=>{
                        style.groups.splice(index,1);
                        if(!style.groups.length) delete style.groups;
                        refreshGroups();
                    },"icon","Remove group "+(index+1));
                    remove.dataset.groupRemove=index;
                    line.append(caption,remove);
                    const choices=Object.fromEntries(columns.map((label,i)=>[i,(i+1)+" · "+name(i)]));
                    const start=select(g.start,choices,v=>{
                        const end=g.start+g.span-1;
                        g.start=Number(v);
                        g.span=Math.max(1,end-g.start+1);
                        finish.value=g.start+g.span-1;
                        check();
                    });
                    const finish=select(g.start+g.span-1,choices,v=>{g.span=Number(v)-g.start+1;check();});
                    start.dataset.groupStart=index; finish.dataset.groupEnd=index;
                    function check() {
                        for(const opt of finish.options) opt.disabled=Number(opt.value)<g.start;
                        addGroup.disabled=columns.every((_,i)=>covered(i));
                        update();
                    }
                    for(const opt of finish.options) opt.disabled=Number(opt.value)<g.start;
                    card.append(line,group(field("First column",start),field("Last column",finish)));
                    if(g.start+g.span>columns.length) card.append(element("small","Hidden until these columns are available."));
                    sets.append(card);
                }
                addGroup.disabled=columns.every((_,i)=>covered(i)) || (style.groups?.length||0)>=100;
                if(!initial) update();
            }
            refreshGroups(true);
            const widths=element("div",null,"row");
            const reset=button("Auto widths",()=>{delete style.widths;render();});
            reset.id="bt-auto-widths";
            widths.append(element("h3","Column headings"),reset);
            editor.append(widths,element("p","Widths are relative. A column with weight 2 is twice as wide as one with weight 1."));
            columns.forEach((label,i)=>{
                const box = input(style.labels?.[i],v=>{
                    style.labels ??= {};
                    if(!v.trim() || v.trim()===label) delete style.labels[i];
                    else style.labels[i]=v.trim();
                    update();
                });
                box.placeholder=label;
                const weight=input(style.widths?.length===columns.length ? style.widths[i] : "",v=>{
                    if(style.widths?.length!==columns.length) style.widths=columns.map(()=>1);
                    style.widths[i]=Number(v);
                    update();
                },"number");
                weight.dataset.btWidth=i;
                weight.min=1; weight.max=1000; weight.step="any"; weight.placeholder="Auto";
                weight.setAttribute("aria-label",label+" width");
                box.onfocus=weight.onfocus=()=>paper.querySelector('[data-bt-cell="0:'+i+'"]')?.scrollIntoView({block:"nearest",inline:"nearest"});
                const pair=group(field(label,box),field("Width",weight));
                pair.classList.add("bt-column-width");
                editor.append(pair);
            });
        }
        function render() {
            if(tab!=="Cells") cells.cancelPainter();
            dialog.querySelectorAll(".bt-tabs button").forEach((btn,i)=>btn.setAttribute("aria-pressed",String(tab===tabs[i])));
            dialog.classList.toggle("bt-edit-cells",tab==="Cells");
            dialog.classList.toggle("bt-themes",tab==="Themes");
            $("theme-controls").replaceChildren();
            editor.replaceChildren();
            if(tab==="Cells") cells.controls();
            else if(tab==="Column headings") headings();
            else if(tab==="Themes") BITableThemes.open({editor,controls:$("theme-controls"),spec,style,defaults,update,folded,
                element,button,input,field,select,group});
            else if(active<0) start();
            else edit(rules[active]);
            editor.scrollTop=0;
            drawOrder();
            update();
        }
        $("add").onclick=()=>add(numeric[column] ? rule("gt","0","Green") : rule("eq","","Green"));
        $("templates").onclick=()=>choose(-1);
        $("reset").onclick=()=>{
            if(themeOnly) style=structuredClone(spec.tableStyle||{});
            else {style={};rules=[];active=-1;}
            all.checked=false;
            if(tab==="Cells") cells.cancelPainter();
            render();
        };
        $("apply").onclick=()=>{
            if(rules.length) style.rules=rules;
            else delete style.rules;
            if(!Object.keys(style.labels || {}).length) delete style.labels;
            dialog.close();
            onApply(style, themeOnly || all.checked ? BITableThemes.resolve(spec,style,defaults) : null);
        };
        $("close").onclick=$("cancel").onclick=()=>dialog.close();
        dialog.onclose=()=>dialog.remove();
        document.getElementById("bi-app").append(dialog);
        render();
        dialog.showModal();
    }
    return {open,defaultsFor};
})();
