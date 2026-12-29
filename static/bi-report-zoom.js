// Only consume modified input while it targets a report surface. Keep the
// same point under the pointer, subject to the viewport's scroll limits.
window.BIReportZoom=(()=>{
    "use strict";
    function anchor(view,content,event,render) {
        const before=content?.getBoundingClientRect();
        if(!before?.width || !before.height) return render();
        const box=view.getBoundingClientRect();
        const x=event?.clientX ?? box.left+view.clientWidth/2;
        const y=event?.clientY ?? box.top+view.clientHeight/2;
        const fraction=(point,origin,size)=>Math.max(0,Math.min(1,(point-origin)/size));
        const fx=fraction(x,before.left,before.width), fy=fraction(y,before.top,before.height);
        render();
        const after=content.getBoundingClientRect();
        view.scrollLeft+=after.left+fx*after.width-x;
        view.scrollTop+=after.top+fy*after.height-y;
    }
    function listen(view,step) {
        let delta=0, previous=0;
        function wheel(event) {
            if(!(event.ctrlKey||event.metaKey) || !event.deltaY || event.defaultPrevented) return;
            if(event.cancelable) event.preventDefault();
            if(event.timeStamp-previous>160 || Math.sign(delta)!==Math.sign(event.deltaY)) delta=0;
            previous=event.timeStamp;
            delta+=event.deltaY*(event.deltaMode?40:1);
            if(Math.abs(delta)<8) return;
            step(-Math.sign(delta),event);
            delta=0;
        }
        // Chromium may dispatch only a passive wheel notification over a
        // nested scrolling editor. Handle each gesture exactly once.
        view.addEventListener("wheel",event=>{
            if(event.cancelable) wheel(event);
        },{passive:false});
        view.addEventListener("wheel",event=>{
            if(!event.cancelable) wheel(event);
        },{passive:true});
        view.addEventListener("keydown",event=>{
            if(!(event.ctrlKey||event.metaKey) || event.altKey || event.defaultPrevented ||
                event.target.closest("input,textarea,select,[contenteditable]")) return;
            const direction={"+":1,"=":1,"-":-1,"0":0}[event.key];
            if(direction===undefined) return;
            event.preventDefault();
            step(direction);
        });
    }
    return {listen,anchor};
})();
