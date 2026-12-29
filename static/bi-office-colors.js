// Read only the embedded Office theme in the browser. No worksheets, relationships
// or external resources are opened. Bound both the ZIP directory and XML output.
window.BIOfficeColors = (() => {
    "use strict";
    const maxXML=256*1024;
    function check(ok) { if(!ok) throw new Error("Choose a standard Excel workbook or Office theme with RGB accents."); }
    async function member(file) {
        async function read(at,n) {
            check(at>=0 && at+n<=file.size);
            const view=new DataView(await file.slice(at,at+n).arrayBuffer());
            return {u16:i=>view.getUint16(i,true),u32:i=>view.getUint32(i,true),
                name:(i,length)=>new TextDecoder().decode(new Uint8Array(view.buffer,i,length))};
        }
        const start=Math.max(0,file.size-65557), tail=await read(start,file.size-start);
        let end=file.size-start-22;
        while(end>=0 && (tail.u32(end)!==0x06054b50 || start+end+22+tail.u16(end+20)!==file.size)) end--;
        check(end>=0 && !tail.u32(end+4));
        const entries=tail.u16(end+10), bytes=tail.u32(end+12), offset=tail.u32(end+16);
        check(entries<=10000 && bytes<=2*1024*1024 && offset+bytes===start+end);
        const dir=await read(offset,bytes);
        let at=0;
        for(let i=0;i<entries;i++) {
            check(at+46<=bytes && dir.u32(at)===0x02014b50);
            const length=dir.u16(at+28), next=at+46+length+dir.u16(at+30)+dir.u16(at+32);
            check(next<=bytes);
            const name=length<100?dir.name(at+46,length):"";
            if(/^(?:xl\/|theme\/)?theme\/theme1\.xml$/i.test(name)) {
                const method=dir.u16(at+10), packed=dir.u32(at+20), size=dir.u32(at+24), local=dir.u32(at+42);
                check(!(dir.u16(at+8)&1) && [0,8].includes(method) && packed<=maxXML && size<=maxXML);
                const head=await read(local,30+length);
                check(head.u32(0)===0x04034b50 && head.u16(8)===method &&
                    head.u16(26)===length && head.name(30,length)===name);
                const pos=local+30+length+head.u16(28);
                check(pos+packed<=offset);
                let stream=file.slice(pos,pos+packed).stream();
                if(method===8) stream=stream.pipeThrough(new DecompressionStream("deflate-raw"));
                const reader=stream.getReader(), output=new Uint8Array(size);
                let n=0;
                try {
                    while(true) {
                        const {value,done}=await reader.read();
                        if(done) break;
                        check(n+value.length<=size);
                        output.set(value,n);
                        n+=value.length;
                    }
                } finally { await reader.cancel().catch(()=>{}); }
                check(n===size);
                return new TextDecoder("utf-8",{fatal:true}).decode(output);
            }
            at=next;
        }
        throw new Error("This file has no embedded Office theme.");
    }
    async function accents(file) {
        const xml=await member(file);
        check(!/<!DOCTYPE|<!ENTITY/i.test(xml));
        const doc=new DOMParser().parseFromString(xml,"application/xml");
        const palette=doc.getElementsByTagNameNS("*","clrScheme")[0];
        check(doc.documentElement.localName==="theme" && palette);
        const result=[];
        for(let i=1;i<=6;i++) {
            const element=palette.getElementsByTagNameNS("*","accent"+i)[0]?.firstElementChild;
            const rgb=element?.getAttribute(element.localName==="sysClr"?"lastClr":"val");
            if(/^[a-f\d]{6}$/i.test(rgb)) result.push("#"+rgb.toLowerCase());
        }
        check(result.length);
        return result;
    }
    return {accents};
})();
