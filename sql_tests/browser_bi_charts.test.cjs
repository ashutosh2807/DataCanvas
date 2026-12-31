// Run against the isolated database and sample data in run_bi_browser.py.
const env = require("./browser_env.cjs");
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {join}=require("node:path");
const {chromium}=require(env.DATACANVAS_PLAYWRIGHT_MODULE || "playwright-core");
test("Chart setup, saved columns, interactive preview and dashboard",{
    skip:!env.DATACANVAS_PROCEDURE_TEST_USER,timeout:95000
},async t=>{
    const browser=await chromium.launch({channel:"chrome",headless:true});
    t.after(()=>browser.close());
    const p=await browser.newPage({viewport:{width:1550,height:970}});
    p.setDefaultTimeout(9000);
    const errors=[];
    p.on("pageerror",e=>errors.push(e.message));
    p.on("response",async r=>{
        if(r.status()>=400 && r.url().includes("/print/")) console.error((await r.text()).slice(0,250));
    });
    const shot=async name=>{
        if(env.BI_SHOTS) await p.screenshot({path:join(env.BI_SHOTS,name+".png")});
    };
    const field=key=>p.locator("#bd-fields [data-key="+key+"]");
    const tip=p.locator("#bc-tooltip");
    const points=p.locator(".bc-marks g");
    const ready=async()=>{
        await points.first().waitFor({state:"attached"});
        await p.waitForFunction(()=>document.getElementById("br-preview").complete &&
            document.getElementById("br-status").textContent==="PDF preview");
    };
    async function inspect(node) {
        await node.scrollIntoViewIfNeeded();
        const box=await node.boundingBox();
        await p.mouse.move(box.x+box.width/2,box.y+box.height/2);
        await tip.waitFor();
        return tip.textContent();
    }
    try {
        await p.goto(env.DATACANVAS_URL+"/business-intelligence/");
        await p.fill("#username",env.DATACANVAS_PROCEDURE_TEST_USER);
        await p.fill("#password",env.DATACANVAS_PROCEDURE_TEST_PASSWORD);
        await p.locator("form button[type=submit]").click();
        await p.waitForSelector("#br-preview");
        await p.fill("#bi-name","Regional operating costs");
        await p.click('[data-layer="design"]');
        await p.click("#bd-remove");
        await p.click("#bd-tools [data-kind=bar]");
        await ready();
        assert.match(await field("xColumn").getAttribute("aria-label"),/X axis/);
        assert.match(await field("yColumn").getAttribute("aria-label"),/Y axis/);
        assert.match(await field("yColumn").textContent(),/C · Cost/);
        await field("yColumn").selectOption("2");
        await ready();
        assert.match(await inspect(points.first().locator("rect")),/NorthCost · 92,400/);
        await shot("chart-setup");
        await field("range").fill("A1:C5");
        await field("range").press("Tab");
        await ready();
        assert.equal(await points.count(),4);
        assert.equal(await field("yColumn").inputValue(),"2");
        await field("link").selectOption("all");
        assert.match(await field("yColumn").textContent(),/D · Profit/);
        await field("yColumn").selectOption("3");
        await ready();
        assert.match(await inspect(points.first().locator("rect")),/Profit · 32,400/);
        await field("link").selectOption("0");
        await field("yColumn").selectOption("2");
        await field("chart").selectOption("bar");
        await ready();
        assert.match(await field("xColumn").getAttribute("aria-label"),/Y axis/);
        assert.match(await inspect(points.first().locator("rect")),/92,400/);
        for(const type of ["pie","donut"]) {
            await field("chart").selectOption(type);
            await ready();
            assert.equal(await field("xColumn").getAttribute("aria-label"),"Slice labels");
            assert.match(await inspect(points.first().locator("rect")),/92,400.*%/);
            const box=await points.first().locator("path").boundingBox();
            const rect=await p.locator(".bc-marks path").evaluateAll(paths=>{
                const list=paths.map(node=>node.getBoundingClientRect());
                return {x:Math.min(...list.map(r=>r.left)),y:Math.min(...list.map(r=>r.top)),
                    width:Math.max(...list.map(r=>r.right))-Math.min(...list.map(r=>r.left))};
            });
            assert(box.width>0);
            await p.mouse.move(rect.x+rect.width*.56,rect.y+rect.width*.12);
            assert.match(await tip.textContent(),/NorthCost/);
            if(type==="donut") {
                await p.mouse.move(rect.x+rect.width*.5,rect.y+rect.width*.5);
                assert(await tip.isHidden());
            }
        }
        await field("chart").selectOption("trend");
        await ready();
        await field("chart").selectOption("area");
        await field("chartAggregate").selectOption("sum");
        await ready();
        await p.click("#bi-save");
        await p.waitForSelector("#bi-share");
        await p.click("#bi-reopen");
        await p.waitForSelector(".bi-layout:not([inert])");
        await p.click('[data-layer="page"]');
        await ready();
        assert.equal(await points.count(),6);
        await p.selectOption("#br-zoom","100%");
        assert.match(await inspect(points.first().locator("rect")),/NorthSum of Cost · 92,400/);
        await shot("chart-preview");
        await points.first().focus();
        await p.keyboard.press("ArrowRight");
        assert.match(await tip.textContent(),/SouthSum of Cost · 73,900/);
        await p.keyboard.press("Escape");
        assert(await tip.isHidden());
        for(const format of ["pdf","jpeg"]) {
            const mime=await p.evaluate(async fmt=>(await BIPrint.download(fmt)).type,format);
            assert.equal(mime,format==="pdf"?"application/pdf":"image/jpeg");
        }
        await p.click('[data-layer="design"]');
        await ready();
        assert.equal(await field("chart").inputValue(),"area");
        assert.equal(await field("yColumn").inputValue(),"2");
        await p.click('[data-layer="page"]');
        await p.click("#br-charts");
        for(const type of ["horizontal","bar","line","area","pie","donut"]) {
            await p.click('#bi-page [data-add="'+type+'"]');
            const panel=p.locator(".bp-fields");
            const axis=panel.locator("[data-field=value]");
            await axis.selectOption("2");
            const tile=p.locator(".bp-selected");
            const label=await axis.evaluate(n=>n.parentNode.firstChild.textContent);
            assert.match(label,/axis|Slice/);
            const point=tile.locator(".bp-point").first();
            if(type==="pie" || type==="donut") await point.locator("path").waitFor();
            await point.focus();
            await tip.waitFor();
            assert.match(await tip.textContent(),/NorthSum of Cost · 92,400/);
            if(type==="horizontal") {
                await point.locator("rect").first().hover();
                await tip.waitFor();
                await shot("charts-workspace");
            }
            await panel.locator("[data-action=remove]").click();
        }
        await p.click("#br-charts");
        await p.click('[data-layer="design"]');
        await ready();
        await p.setViewportSize({width:390,height:840});
        await p.locator("#br-fields").waitFor({state:"hidden"});
        for(const key of ["xColumn","yColumn"]) await field(key).click({trial:true});
        await field("yColumn").scrollIntoViewIfNeeded();
        const select=await field("yColumn").boundingBox();
        assert(select.x>=0 && select.x+select.width<=390 && select.y<840);
        await shot("chart-mobile");
        assert.deepEqual(errors,[]);
    } finally {
        await shot("charts-last");
        if(errors.length) console.error(errors);
    }
});

test("Compare three daily series for a leap year in Design, Preview and Charts",{
    skip:!env.DATACANVAS_PROCEDURE_TEST_USER,timeout:90000
},async t=>{
    const browser=await chromium.launch({channel:"chrome",headless:true});
    t.after(()=>browser.close());
    const p=await browser.newPage({viewport:{width:1550,height:970}});
    p.setDefaultTimeout(10000);
    const errors=[];
    p.on("pageerror",e=>errors.push(e.message));
    const shot=async name=>{
        if(env.BI_SHOTS) await p.screenshot({path:join(env.BI_SHOTS,name+".png")});
    };
    const days=Array.from({length:366},(_,i)=>[
        new Date(Date.UTC(2024,0,1+i)).toISOString().slice(0,10),
        i===59?949:Math.round(480+.4*i+50*Math.sin(i/14)),
        Math.round(520+.22*i+40*Math.cos(i/24)),
        Math.round(295+.3*i+22*Math.sin(i/8))
    ]);
    const columns=["REPORT_DATE","Revenue","Target","Cost"];
    const tip=p.locator("#bc-tooltip");
    const track=p.locator(".bc-marks g.bc-track");
    const series=p.locator("#bd-fields .bc-extra-series select");
    async function checkDay(day) {
        const [date,...values]=days[day];
        await tip.filter({hasText:date}).waitFor();
        const detail=await tip.textContent();
        for(const [i,value] of values.entries()) {
            assert(detail.includes(columns[i+1]) && detail.includes(String(value)),detail);
        }
    }
    try {
        await p.goto(env.DATACANVAS_URL+"/business-intelligence/");
        await p.fill("#username",env.DATACANVAS_PROCEDURE_TEST_USER);
        await p.fill("#password",env.DATACANVAS_PROCEDURE_TEST_PASSWORD);
        await p.locator("form button[type=submit]").click();
        await p.waitForSelector("#br-preview");
        await p.click("#bi-example");
        await p.fill("#bi-name","Daily performance · 2024");
        await p.click('[data-layer="sheet"]');
        // Use the same paste and selection path as a workbook author.
        await p.fill("#sheet-name","A1");
        await p.press("#sheet-name","Enter");
        await p.locator("#sheet-scroll").evaluate((grid,text)=>{
            const clipboardData=new DataTransfer();
            clipboardData.setData("text/plain",text);
            grid.dispatchEvent(new ClipboardEvent("paste",{clipboardData}));
        },[columns,...days].map(row=>row.join("\t")).join("\n"));
        assert.deepEqual(await p.evaluate(()=>BIBooks.values().at(-1)),days[365]);
        await p.click('[data-layer="design"]');
        await p.click("#bd-remove");
        await p.click("#bd-tools [data-kind=bar]");
        await p.selectOption("#bd-fields [data-key=chart]","trend");
        assert.equal(await p.inputValue("#bd-fields [data-key=range]"),"A1:D367");
        await p.click("#bd-fields .bc-add-series");
        await p.click("#bd-fields .bc-add-series");
        assert.deepEqual(await series.evaluateAll(nodes=>nodes.map(n=>n.value)),["2","3"]);
        await track.waitFor({state:"attached"});
        await p.waitForFunction(()=>document.querySelector("#br-status").textContent==="PDF preview");
        await shot("chart-year-design");
        await p.click("#bi-save");
        await p.waitForSelector("#bi-share");
        await p.click("#bi-reopen");
        await p.waitForSelector(".bi-layout:not([inert])");
        await p.click('[data-layer="design"]');
        await series.last().waitFor({state:"attached"});
        assert.deepEqual(await series.evaluateAll(nodes=>nodes.map(n=>n.value)),["2","3"]);
        await p.click('[data-layer="page"]');
        await p.selectOption("#br-zoom","100%");
        const plot=track.locator("rect.bc-plot");
        await plot.scrollIntoViewIfNeeded();
        const box=await plot.boundingBox();
        assert(box.width>366);
        await p.mouse.move(box.x+box.width*59.5/366,box.y+box.height/2);
        await checkDay(59);
        await shot("chart-year-preview");
        await track.focus();
        await p.keyboard.press("End");
        await checkDay(365);
        await p.keyboard.press("ArrowLeft");
        await checkDay(364);
        await p.keyboard.press("Home");
        await checkDay(0);
        // Adding days must not add an SVG target or event handler per point.
        assert.equal(await p.locator(".bc-marks g.bc-track").count(),1);
        assert(await p.locator(".bc-marks *").count()<40);
        // Exercise the actual pointer handler for every date, including the
        // tail. Measure dispatch time independently of browser automation I/O.
        const sweep=await plot.evaluate(node=>{
            const {left,top,width,height}=node.getBoundingClientRect();
            const times=[],seen=new Set();
            for(let i=0;i<366;i++) {
                const before=performance.now();
                node.dispatchEvent(new PointerEvent("pointermove", {bubbles:true,
                    clientX:left+width*(i+.5)/366,clientY:top+height/2}));
                times.push(performance.now()-before);
                seen.add(document.querySelector("#bc-tooltip strong").textContent);
            }
            times.sort((a,b)=>a-b);
            return {dates:seen.size,p95:times[Math.floor(times.length*.95)]};
        });
        assert.equal(sweep.dates,366);
        console.log("Daily hover sweep",sweep.dates,"distinct dates, p95",sweep.p95.toFixed(2),"ms");
        for(const fmt of ["pdf","jpeg"]) {
            const signature=await p.evaluate(async format=>{
                const file=await BIPrint.download(format);
                return [...new Uint8Array(await file.slice(0,2).arrayBuffer())];
            },fmt);
            assert.deepEqual(signature,fmt==="pdf"?[37,80]:[255,216]);
        }
        await p.click("#br-charts");
        await p.click('#bi-page [data-add="line"]');
        await p.fill(".bp-fields [data-field=range]","A1:D367");
        await p.press(".bp-fields [data-field=range]","Tab");
        await p.click(".bp-fields [data-action=add-series]");
        await p.click(".bp-fields [data-action=add-series]");
        const dashboard=p.locator('.bp-selected .bp-track[data-count="366"]');
        await dashboard.waitFor({state:"attached"});
        await p.locator(".bp-selected .bp-point").first().focus();
        await p.keyboard.press("End");
        await checkDay(365);
        await p.keyboard.press("Home");
        await checkDay(0);
        await shot("chart-year-dashboard");
        assert.deepEqual(errors,[]);
    } catch(error) {
        await shot("chart-year-failure");
        if(errors.length) console.error(errors);
        throw error;
    }
});
