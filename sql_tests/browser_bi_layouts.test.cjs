const env = require("./browser_env.cjs");
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {join}=require("node:path");
const {chromium}=require(env.DATACANVAS_PLAYWRIGHT_MODULE || "playwright-core");
test("Insert editable report layouts, link, reuse and export",{
    skip:!env.DATACANVAS_PROCEDURE_TEST_USER,timeout:110000
},async t=>{
    const browser=await chromium.launch({channel:"chrome",headless:true});
    t.after(()=>browser.close());
    const p=await browser.newPage({viewport:{width:1600,height:1030}});
    p.setDefaultTimeout(12000);
    const errors=[];
    p.on("pageerror",e=>{errors.push(e.message);console.error(e);});
    p.on("response",async r=>{
        if(r.status()>=400 && r.url().includes("/print/")) console.error(await r.text().then(s=>s.slice(0,350)));
    });
    const shot=async name=>{
        if(env.BI_SHOTS) await p.screenshot({path:join(env.BI_SHOTS,name+".png")});
    };
    const ready=()=>p.waitForFunction(()=>{
        const img=document.getElementById("br-preview");
        return !img.hidden && img.naturalWidth>500 && img.complete &&
            document.getElementById("br-status").textContent==="PDF preview";
    });
    const loaded=()=>p.waitForFunction(()=>{
        const img=document.getElementById("bl-image");
        return !img.hidden && img.complete && img.naturalWidth>500;
    });
    const open=async id=>{
        await p.click("#bd-layouts");
        await p.click('#bl-list [data-layout="'+id+'"]');
        await loaded();
    };
    const examples=async ()=>{
        for(const select of await p.locator("#bl-links select").all()) await select.selectOption("sample");
    };
    const use=async place=>{
        await p.selectOption("#bl-place",place);
        await p.click("#bl-use");
        await p.waitForSelector("#bl-dialog",{state:"hidden"});
        await ready();
    };
    const manual=p.locator(".bd-object[data-manual]");
    try {
        await p.goto(env.DATACANVAS_URL+"/business-intelligence/");
        await p.fill("#username",env.DATACANVAS_PROCEDURE_TEST_USER);
        await p.fill("#password",env.DATACANVAS_PROCEDURE_TEST_PASSWORD);
        await p.click("form button[type=submit]");
        await ready();
        await p.fill("#bi-name","Example schedules");
        await p.click("[data-layer=design]");
        await ready();
        if(await p.inputValue("#br-orientation")==="portrait" && await p.inputValue("#br-paper-size")==="A4") {
            await open("trades");
            await p.selectOption("#bl-place","after");
            await p.click("#bl-use");
            await p.waitForSelector("#bl-error:not(:empty)");
            assert.match(await p.textContent("#bl-error"),/landscape|width|column/i);
            await p.click("#bl-cancel");
            assert.equal(await manual.count(),0);
        }
        await open("rates");
        await examples();
        await use("replace");
        assert.equal(await manual.count(),2);
        await open("exposure");
        await examples();
        assert.ok(await p.locator("#bl-image").evaluate(img=>img.getBoundingClientRect().bottom<=
            document.querySelector("#bl-dialog footer").getBoundingClientRect().top));
        await shot("63-report-layouts");
        await use("after");
        assert.equal(await manual.count(),1);
        await manual.click();
        await p.click("#bd-format-table");
        await p.getByRole("button",{name:"Column headings",exact:true}).click();
        assert.equal(await p.inputValue('[data-group-label="0"]'),"Forward contracts");
        await p.selectOption('[data-group-end="0"]',"8");
        assert.ok(await p.isDisabled("#bt-apply"));
        await p.selectOption('[data-group-end="0"]',"7");
        await p.fill('[data-group-label="0"]',"Forward contracts");
        await p.fill('[data-bt-width="4"]',"22");
        await p.press('[data-bt-width="4"]',"Tab");
        await p.locator("#bt-editor").evaluate(el=>el.scrollTop=0);
        await p.locator(".bt-paper").evaluate(el=>el.scrollLeft=el.scrollWidth);
        await shot("64-grouped-columns");
        await p.click("#bt-apply");
        await ready();
        await p.click("#bd-duplicate-page");
        await ready();
        assert.equal(await manual.count(),1);
        await p.click("#bd-undo");
        await ready();
        await open("statement");
        await p.click("#bl-next");
        await loaded();
        await examples();
        await use("after");
        assert.equal(await manual.count(),0);
        await p.click("[data-layer=page]");
        await ready();
        await p.click("#bi-export summary");
        const download=p.waitForEvent("download");
        await p.click('[data-export="pdf"]');
        const file=await download;
        if(env.BI_SHOTS) await file.saveAs(join(env.BI_SHOTS,"Report-layouts.pdf"));
        await p.click("[data-layer=design]");
        await ready();
        await p.click("#bd-layouts");
        await p.click("#bl-save");
        await p.fill("#bl-label","Quarterly formats");
        await p.click("#bl-create");
        await p.waitForSelector("#bl-store",{state:"hidden"});
        await loaded();
        const stored=await p.evaluate(()=>JSON.parse(localStorage[Object.keys(localStorage).find(k=>k.includes(".layouts.v1."))])[0]);
        assert.equal(stored.design.pageCount,4);
        for(const item of stored.design.items) if(item.manual) assert.ok(item.manual.rows.flat().every(v=>v===""));
        await use("replace");
        await open("rates");
        const grids=p.locator("#bl-links select");
        await grids.last().selectOption("sample");
        await grids.first().selectOption({index:2});
        assert.equal(await grids.last().inputValue(),"blank");
        await use("page");
        assert.equal(await manual.count(),1);
        assert.equal(await p.locator(".bd-object[data-binding-id]").count(),1);
        await p.click("#bi-save");
        await p.waitForSelector(".bi-layout:not([inert])");
        await ready();
        await p.click("#bi-reopen");
        await p.waitForSelector(".bi-layout:not([inert])");
        await ready();
        await p.click("[data-layer=design]");
        await ready();
        assert.equal(await p.textContent("#br-pages"),"of 4");
        assert.equal(await p.locator(".bd-object[data-binding-id]").count(),1);
        await open("letter");
        await p.setViewportSize({width:390,height:780});
        await p.waitForFunction(()=>document.getElementById("bl-dialog").scrollWidth<=window.innerWidth);
        await shot("65-compact-layouts");
        await p.click("#bl-cancel");
        await p.setViewportSize({width:1600,height:1030});
        p.on("dialog",d=>d.accept());
        await p.click("#bi-daily-example");
        await p.waitForFunction(()=>document.getElementById("bi-name").value==="Branch targets · Example");
        await ready();
        const logo=await p.locator(".workspace-mark").screenshot();
        await p.click("[data-layer=design]");
        await ready();
        await open("exposure");
        assert.equal(await p.inputValue("#bl-date"),"p_repdt");
        assert.equal(await p.textContent("#bl-date option:checked"),"Settlement date");
        await p.setInputFiles("#bl-logo",{name:"test-logo.png",mimeType:"image/png",buffer:logo});
        await p.waitForSelector("#bl-use:enabled");
        assert.equal(await p.textContent("#bl-error"),"");
        await loaded();
        await use("replace");
        assert.equal(await p.locator(".bd-object[data-kind=image]").count(),1);
        await p.locator(".bd-object[data-kind=label]").first().click();
        assert.ok((await p.inputValue("#bd-fields [data-key=text]")).includes('PARAM("p_repdt")'));
        assert.deepEqual(errors,[]);
    } catch(e) {
        console.error(await p.evaluate(()=>["br-status","bl-error","bl-loading","bi-status","bt-error"].map(id=>[id,document.getElementById(id)?.textContent])));
        await shot("layout-test-error");
        throw e;
    }
});
