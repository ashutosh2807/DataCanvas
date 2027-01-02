const env = require("./browser_env.cjs");
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {join}=require("node:path");
const {chromium}=require(env.DATACANVAS_PLAYWRIGHT_MODULE || "playwright-core");
test("Public pages fit the window and leave the app workspaces independent", {
    skip:!env.DATACANVAS_PROCEDURE_TEST_USER,timeout:90000
},async t=>{
    const browser=await chromium.launch({channel:"chrome",headless:true});
    t.after(()=>browser.close());
    const p=await browser.newPage({reducedMotion:"reduce"});
    p.setDefaultTimeout(9000);
    const errors=[];
    p.on("pageerror",e=>errors.push(e.message));
    p.on("response",response=>{
        if(response.status()===405) errors.push(response.request().method()+" "+new URL(response.url()).pathname);
    });
    p.on("request",r=>{
        if(/^https?:/.test(r.url()) && new URL(r.url()).origin!==env.DATACANVAS_URL) errors.push("External request");
    });
    const go=async path=>{
        const res=await p.goto(env.DATACANVAS_URL+path);
        assert.equal(res.status(),200,path);
        assert.match(await p.title(), /DATACanvas/, path);
        assert.equal((await p.locator(".site-header .workspace-brand").textContent()).trim(), "DATACanvas", path);
    };
    for(const width of [1440,390]) {
        await p.setViewportSize({width,height:820});
        for(const path of ["/","/register","/login","/workflow","/bi-reports"]) {
            await go(path);
            await p.waitForSelector(".site-footer",{state:"attached"});
            if(path==="/login" || path==="/register") {
                const rect=await p.locator(".auth-card").boundingBox();
                assert.ok(rect.x>=0 && rect.x+rect.width<=width && rect.y+rect.height<=820);
            }
            if(env.BI_SHOTS && ["/","/login"].includes(path)) await p.screenshot({
                path:join(env.BI_SHOTS,(path==="/"?"home":"sign-in")+"-"+width+".png")
            });
            const overflow=await p.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
            assert.ok(overflow<=1,path+" at "+width+" overflows by "+overflow);
        }
    }
    await p.setViewportSize({width:1440,height:925});
    await go("/login?next=/business-intelligence/");
    const signIn=async destination=>{
        await p.fill("#username",env.DATACANVAS_PROCEDURE_TEST_USER);
        await p.fill("#password",env.DATACANVAS_PROCEDURE_TEST_PASSWORD);
        await p.click(".auth-card button[type=submit]");
        await p.waitForURL(env.DATACANVAS_URL+destination,{waitUntil:"load"});
    };
    await signIn("/business-intelligence/");
    await p.waitForSelector("#bi-app");
    assert.equal(await p.locator(".site-footer").count(),0);
    assert.equal((await p.locator(".site-header").boundingBox()).height,45);
    for(const path of ["/dashboard","/diagram","/drive/","/procedures/","/data-desk/","/flow-manager/","/settings/"]) {
        await go(path);
        assert.equal(await p.locator('.site-footer,script[src*="brand.js"]').count(),0);
    }
    // Exercise actual menu clicks and the activity request triggered by each
    // interaction. A direct page.goto alone doesn't cover this path.
    const switchApp=async path=>{
        await p.click(".upcoming-nav summary");
        await p.click('.upcoming-nav a[href="'+path+'"]');
    };
    for(let round=0;round<3;round++) {
        for(const path of ["/data-desk/","/flow-manager/","/business-intelligence/"]) {
            await switchApp(path);
            await p.waitForURL(env.DATACANVAS_URL+path,{waitUntil:"load"});
            assert.equal(await p.locator(".upcoming-nav a[aria-current=page]").getAttribute("href"),path);
        }
    }
    await p.context().clearCookies({name:env.SESSION_COOKIE_NAME || "sessionid"});
    await p.keyboard.press("Tab");
    await p.waitForSelector("#session-warning");
    assert.match(await p.locator("#session-warning").textContent(),/expired/i);
    await p.click("#session-warning button");
    assert.ok(await p.locator("#session-warning").isHidden());
    await switchApp("/data-desk/");
    await p.waitForURL(url=>url.pathname==="/login");
    assert.equal(new URL(p.url()).searchParams.get("next"),"/data-desk/");
    await signIn("/data-desk/");
    assert.deepEqual(errors,[]);
});
