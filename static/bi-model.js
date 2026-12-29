// A join consumes a field from any earlier table and adds one new table.
// Render that directed tree with the actual endpoints, including aliases when
// two tables have a column with the same name. The dataset editor owns edits.
window.BIModel = (() => {
    "use strict";
    let observer;

    function node(parent, tag, cls, text) {
        const el = document.createElement(tag);
        if (cls) el.className = cls;
        if (text) el.textContent = text;
        parent.append(el);
        return el;
    }
    function clear(container) {
        observer?.disconnect();
        observer = null;
        container.replaceChildren();
    }
    function draw(container, tables, hint, connect, edit) {
        const {scrollTop,scrollLeft} = container;
        clear(container);
        const scene = node(container,"div","bm-scene");
        const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
        svg.setAttribute("aria-hidden","true");
        scene.append(svg);
        const message = tables.length>1 ?
            "Choose a column on each table or drag one onto the other to set the join keys." :
            "Save another dataset or request reuse access to create a relationship.";
        hint.textContent = message;
        let start, drag;
        function select(key) {
            start?.button.setAttribute("aria-pressed","false");
            if (start && key && key.index!==start.index) {
                const pair = key.index>start.index ? [start,key] : [key,start];
                start = null;
                connect(...pair);
                return;
            }
            start = start===key ? null : key;
            start?.button.setAttribute("aria-pressed","true");
            hint.textContent = start ? "Choose a matching column in another table for “"+start.name+"”." : message;
        }
        scene.onkeydown = event=>{
            if (event.key==="Escape" && start) {
                event.preventDefault();
                select(null);
            }
        };
        const cards = tables.map(({title,subtitle,columns,aliases,candidate},index)=>{
            const branch = node(scene,"div","bm-branch");
            const card = node(branch,"div","bm-card"+(candidate?" bm-candidate":""));
            const heading = node(card,"header");
            node(heading,"small",null,subtitle);
            node(heading,"strong",null,title).title=title;
            const body = node(card,"div","bm-cols");
            const keys = new Map();
            for (const [i,name] of columns.entries()) {
                const button = node(body,"button");
                const key = {index,name,alias:aliases[i],button};
                keys.set(name,key);
                node(button,"span",null,name);
                if (key.alias!==name) node(button,"small",null,"→ "+key.alias);
                button.title=title+" · "+name+(key.alias!==name?" → "+key.alias:"");
                button.setAttribute("aria-pressed","false");
                button.onclick=()=>select(key);
                button.draggable=true;
                button.ondragstart=e=>{
                    drag=key;
                    e.dataTransfer.effectAllowed="link";
                    e.dataTransfer.setData("text/plain",name);
                };
                button.ondragover=e=>{
                    if (!drag || drag.index===index) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect="link";
                    button.classList.add("bm-target");
                };
                button.ondragleave=()=>button.classList.remove("bm-target");
                button.ondrop=e=>{
                    e.preventDefault();
                    button.classList.remove("bm-target");
                    if (!drag || drag.index===index) return;
                    start=drag;
                    select(key);
                };
                button.ondragend=()=>{ drag=null; };
            }
            if (!columns.length) node(body,"small",null,"No columns available");
            return {branch,card,body,keys,children:node(branch,"div","bm-children")};
        });
        const links=[];
        for (let i=1; i<tables.length; i++) {
            const {parent,left,right,candidate,type}=tables[i];
            const from=cards[parent], to=cards[i];
            from.children.append(to.branch);
            const source=from.keys.get(left)?.button, target=to.keys.get(right)?.button;
            const valid=source && target;
            if (valid && !candidate) {
                source.classList.add("bm-key");
                target.classList.add("bm-key");
            }
            const caption=candidate ? "+ Join" : valid ? (type==="left"?"Left":"Inner") : "Fix keys";
            const label=node(scene,"button","bm-label",caption);
            label.title=candidate ? "Add this dataset" : "Edit join "+i+" · "+left+" = "+right;
            label.setAttribute("aria-label",label.title);
            label.onclick=()=>edit(i-1,candidate);
            const path=document.createElementNS(svg.namespaceURI,"path");
            svg.append(path);
            if (candidate || !valid) path.setAttribute("stroke-dasharray","5 4");
            links.push({from,to,source,target,path,label});
        }
        // Clip connections to each scrollable column list. Cards stay anchored
        // when a table contains more columns than fit in the viewport.
        function position() {
            const area=scene.getBoundingClientRect();
            if (!area.width) return;
            function point({body},button) {
                const rect=body.getBoundingClientRect(), key=button?.getBoundingClientRect() || rect;
                const y=Math.max(rect.top+6,Math.min(rect.bottom-6,key.top+key.height/2))-area.top;
                return {left:rect.left-area.left,right:rect.right-area.left,y};
            }
            for (const {from,to,source,target,path,label} of links) {
                const a=point(from,source), b=point(to,target);
                const x=(a.right+b.left)/2;
                path.setAttribute("d","M"+a.right+" "+a.y+" C"+x+" "+a.y+" "+x+" "+b.y+" "+b.left+" "+b.y);
                label.style.left=x+"px";
                label.style.top=(a.y+b.y)/2+"px";
            }
        }
        for (const {body} of cards) {
            const key = body.querySelector(".bm-key");
            if (key) body.scrollTop=key.offsetTop-body.clientHeight/2;
            body.onscroll=position;
        }
        observer=new ResizeObserver(position);
        observer.observe(scene);
        position();
        container.scrollTo(scrollLeft,scrollTop);
    }
    return {draw,clear};
})();
