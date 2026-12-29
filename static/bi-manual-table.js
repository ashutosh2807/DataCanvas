// A report-local table can include inline cell references. Edit a copy so Cancel and Undo are atomic.
window.BIManualTable=(()=>{
    "use strict";
    const blank=()=>({headers:["Column 1","Column 2","Column 3"],rows:Array.from({length:3},()=>["","",""])});
    function numberOrText(v) {
        // Keep identifiers with leading zeros, long account numbers and dates as text.
        if(typeof v!=="string" || !/^-?(0|[1-9]\d*)(\.\d+)?$/.test(v) || v.replace(/\D/g,"").length>15) return v;
        return Number(v);
    }
    function open(item,capacity,onApply,initialCell) {
        const data=structuredClone(item.manual), style=structuredClone(item.tableStyle||{});
        const matrix=[data.headers,...data.rows], cols=()=>matrix[0].length, limit=Math.min(24,capacity);
        const dialog=document.createElement("dialog");
        dialog.id="bm-dialog";
        dialog.setAttribute("aria-labelledby","bm-title");
        dialog.innerHTML='<div class="bm-top"><strong id="bm-title">Edit table cells</strong><span id="bm-size"></span>'+
            '<button id="bm-close" aria-label="Close table editor">×</button></div>'+
            '<p>Type here or paste cells from Excel. The shaded row contains the headings. These values stay in this report.</p>'+
            '<div class="bm-controls"><button id="bm-row">+ Row</button><button id="bm-col">+ Column</button>'+
            '<button id="bm-del-row">Delete row</button><button id="bm-del-col">Delete column</button>'+
            '<select id="bm-insert" aria-label="Insert into active cell"><option value="">Insert value…</option></select></div>'+
            '<div class="bm-scroll"><table aria-label="Independent report table"></table></div>'+
            '<div class="bm-actions"><small id="bm-info" role="status"></small>'+
            '<button id="bm-cancel">Cancel</button><button id="bm-apply">Apply table</button></div>';
        document.getElementById("bi-app").append(dialog);
        const $=id=>dialog.querySelector("#bm-"+id);
        const table=dialog.querySelector("table");
        $("insert").add(new Option("Workbook cell…","@cell"));
        for(const [label,value] of [["Print date","{date}"],["Previous day","{date-1}"],["Page number","{page}"]])
            $("insert").add(new Option(label,value));
        for(const key of Object.keys(window.BIParameters?.labels()||{}))
            $("insert").add(new Option(window.BIParameters.displayName(key)||key,":"+key));
        let row=0,col=0;
        const info=message=>{
            $("info").textContent=message || "Up to 100 rows and "+limit+" columns with this page width.";
            $("info").classList.toggle("bm-error",!!message);
        };
        // Apply the displayed heading overrides to the editable cells.
        for(const [i,label] of Object.entries(style.labels||{})) if(i<cols()) matrix[0][i]=label;
        delete style.labels;
        function select(r,c) {
            table.rows[row]?.cells[col+1]?.classList.remove("bm-active");
            row=r; col=c;
            table.rows[r].cells[c+1].classList.add("bm-active");
            $("del-row").disabled=r===0 || matrix.length<=2;
            $("del-col").disabled=cols()<=1;
        }
        function focus(r,c) {
            const box=table.rows[r].cells[c+1].firstChild;
            box.focus();
            box.select();
        }
        function addColumn() {
            matrix.forEach((values,i)=>values.push(i ? "" : "Column "+(values.length+1)));
        }
        function addRow() { matrix.push(Array(cols()).fill("")); }
        function draw(r,c) {
            table.replaceChildren();
            matrix.forEach((values,i)=>{
                const tr=table.insertRow();
                const key=document.createElement("th");
                key.textContent=i || "Title";
                key.scope="row";
                tr.append(key);
                values.forEach((v,j)=>{
                    const input=document.createElement("input");
                    input.value=v;
                    input.maxLength=i ? 512 : 120;
                    input.setAttribute("aria-label",(i ? "Row "+i : "Heading")+", column "+(j+1));
                    input.onfocus=()=>select(i,j);
                    input.oninput=()=>{ values[j]=input.value; info(); };
                    BICellStyles.apply(input,BICellStyles.resolve(style,i,j));
                    input.onkeydown=e=>{
                        if(e.key!=="Enter") return;
                        e.preventDefault();
                        if(i+1<matrix.length) focus(i+1,j);
                        else if(i<100) { addRow(); draw(i+1,j); }
                    };
                    tr.insertCell().append(input);
                });
            });
            $("size").textContent=(matrix.length-1)+" rows × "+cols()+" columns";
            $("row").disabled=matrix.length>=101;
            $("col").disabled=cols()>=limit;
            $("apply").disabled=cols()>limit;
            info(cols()>limit ? "Remove columns or use a wider page." : "");
            select(r,c);
            if(dialog.open) focus(r,c);
        }
        $("row").onclick=()=>{ addRow(); draw(matrix.length-1,col); };
        $("col").onclick=()=>{ addColumn(); draw(row,cols()-1); };
        $("del-row").onclick=()=>{
            BICellStyles.removeIndex(style,"rows",row);
            matrix.splice(row,1);
            draw(Math.min(row,matrix.length-1),col);
        };
        $("del-col").onclick=()=>{
            BICellStyles.removeIndex(style,"columns",col);
            matrix.forEach(values=>values.splice(col,1));
            if(style.rules) style.rules=style.rules.filter(rule=>rule.column!==col).map(rule=>
                rule.column>col ? {...rule,column:rule.column-1} : rule);
            draw(row,Math.min(col,cols()-1));
        };
        $("insert").onchange=()=>{
            const token=$("insert").value;
            $("insert").value="";
            if(!token) return;
            if(token==="@cell") return BIReportCell.pick(ref=>insertValue(ref.token));
            insertValue(token);
        };
        function insertValue(token) {
            const input=table.rows[row].cells[col+1].firstChild;
            input.focus();
            if(input.value.length+token.length-input.selectionEnd+input.selectionStart>input.maxLength)
                return info("Shorten this cell to insert the value.");
            input.setRangeText(token,input.selectionStart,input.selectionEnd,"end");
            input.dispatchEvent(new Event("input"));
        };
        table.onpaste=e=>{
            const text=e.clipboardData.getData("text/plain").replace(/\r\n?/g,"\n");
            if(!/[\n\t]/.test(text)) return;
            e.preventDefault();
            if(text.length>1250000) return info("Paste a smaller selection.");
            const block=text.replace(/\n$/,"").split("\n").map(line=>line.split("\t"));
            if(row+block.length>101 || block.some(values=>col+values.length>limit))
                return info("That selection exceeds 100 rows or "+limit+" columns. Choose a smaller range.");
            if(block.some((values,i)=>values.some(v=>v.length>(row+i ? 512 : 120))))
                return info("Use up to 120 characters per heading and 512 per cell.");
            while(matrix.length<row+block.length) addRow();
            for(const values of block) while(cols()<col+values.length) addColumn();
            block.forEach((values,i)=>values.forEach((v,j)=>{ matrix[row+i][col+j]=v; }));
            draw(row,col);
        };
        $("apply").onclick=()=>{
            const manual={headers:matrix[0],rows:matrix.slice(1).map(values=>values.map(numberOrText))};
            dialog.close();
            onApply({manual,tableStyle:style});
        };
        $("close").onclick=$("cancel").onclick=()=>dialog.close();
        dialog.onclose=()=>dialog.remove();
        draw(0,0);
        dialog.showModal();
        focus(initialCell?.row??0,initialCell?.col??0);
    }
    return {blank,open};
})();
