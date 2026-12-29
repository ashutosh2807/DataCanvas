// Select a cell from any sheet of the open workbook, including user-entered and formula cells.
window.BIReportCell = (() => {
    "use strict";
    function pick(accept,initial) {
        const dialog=document.createElement("dialog");
        dialog.id="bc-dialog";
        dialog.setAttribute("aria-labelledby","bc-title");
        dialog.innerHTML='<form><h2 id="bc-title">Insert workbook cell</h2>'+
            '<p>Choose a cell to keep its value linked to this report.</p>'+
            '<div class="bc-grid"><label>Worksheet<select id="bc-tab"></select></label>'+
            '<label>Cell<input id="bc-cell" maxlength="7" placeholder="C11" autocomplete="off" required></label></div>'+
            '<output id="bc-value" aria-live="polite"></output>'+
            '<h3>Typed values and formulas</h3><div id="bc-list"></div>'+
            '<footer><button type="button" id="bc-cancel">Cancel</button><button type="submit" id="bc-add">Insert cell</button></footer></form>';
        document.getElementById("bi-app").append(dialog);
        const $=id=>dialog.querySelector("#bc-"+id), names=BIBooks.names();
        const tab=$("tab"), address=$("cell"), list=$("list");
        names.forEach((name,i)=>tab.add(new Option(name,String(i))));
        tab.value=String(names[initial?.sheet] ? initial.sheet : BIBooks.activeIndex());
        address.value=initial?.cell||BISheet.selection();
        let values;
        function current() {
            const key=address.value.trim().toUpperCase();
            const pos=BISheet.parse(key);
            if(!pos) return null;
            try { BISheet.checkShape(pos.row+1,pos.col+1); } catch { return null; }
            return key;
        }
        function value(key) {
            const {row,col}=BISheet.parse(key);
            return String(values[row]?.[col]??"");
        }
        function show() {
            const key=current();
            $("add").disabled=!key;
            $("value").textContent=key?names[+tab.value]+"!"+key+"   ·   "+(value(key)||"Empty cell"):
                "Choose a valid address such as C11 within the 100,000-cell worksheet limit.";
        }
        function load() {
            values=BIBooks.values(+tab.value);
            const keys=Object.keys(BISheet.state(+tab.value).cells||{}).filter(k=>BISheet.parse(k));
            list.replaceChildren();
            let next=0;
            const more=document.createElement("button");
            more.type="button"; more.textContent="Show more";
            function append() {
                more.remove();
                for(const key of keys.slice(next,next+40)) {
                    const btn=document.createElement("button");
                    btn.type="button";
                    const ref=document.createElement("strong");
                    ref.textContent=key;
                    btn.append(ref," "+(value(key)||"Empty cell"));
                    btn.onclick=()=>{address.value=key; show();};
                    list.append(btn);
                }
                next+=40;
                if(next<keys.length) list.append(more);
            }
            more.onclick=append;
            append();
            if(!keys.length) list.textContent="No manual entries here. Enter a cell address above to use a table value.";
            show();
        }
        address.oninput=show;
        tab.onchange=load;
        $("cancel").onclick=()=>dialog.close();
        dialog.onclose=()=>dialog.remove();
        dialog.querySelector("form").onsubmit=e=>{
            e.preventDefault();
            const sheet=+tab.value, cell=current();
            if(!cell) return;
            dialog.close();
            accept({sheet,cell,token:"{SHEET["+JSON.stringify(names[sheet])+"]."+cell+"}"});
        };
        load();
        dialog.showModal();
        address.focus(); address.select();
    }
    // Follow sheet renames in authored text only, never inside source data or URLs.
    function rename(layout,{from,to}) {
        if(!layout) return false;
        let changed=false;
        const ref=/\{\s*SHEET\s*\[\s*("(?:[^"\\\r\n]|\\.){1,512}")\s*\]\s*\.\s*([A-Z]{1,2}[1-9][0-9]{0,4})\s*\}/gi;
        function update(item,key) {
            if(typeof item?.[key]!=="string") return;
            const next=item[key].replace(ref,(all,caption,cell)=>{
                try {
                    if(JSON.parse(caption).toLowerCase()===from.toLowerCase())
                        return to===null?"#REF!":"{SHEET["+JSON.stringify(to)+"]."+cell+"}";
                } catch { /* Incomplete expression being edited. */ }
                return all;
            });
            if(next!==item[key]) { item[key]=next; changed=true; }
        }
        for(const key of ["title","subtitle","footer"]) update(layout,key);
        for(const key of ["dateText","pageText","rangeText"]) update(layout.heading,key);
        for(const item of [...(layout.sections||[]),...(layout.items||[])]) {
            update(item,"title"); update(item,"text");
            if(item.manual) for(const row of [item.manual.headers,...item.manual.rows]) {
                row.forEach((_,c)=>update(row,c));
            }
        }
        return changed;
    }
    return {pick,rename};
})();
