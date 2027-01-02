// Used by python -m sql_tests.run_bi_browser --pdf with an isolated worker.
const env = require("./browser_env.cjs");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {join} = require("node:path");
const {chromium} = require(env.DATACANVAS_PLAYWRIGHT_MODULE || "playwright-core");

test("Keep working during a large PDF export and retrieve it after reopening BI", {
    skip: !env.DATACANVAS_BI_PDF, timeout: 90000
}, async t => {
    const browser = await chromium.launch({channel: env.DATACANVAS_BROWSER_CHANNEL || "chrome", headless: true});
    t.after(() => browser.close());
    const context = await browser.newContext({viewport:{width:1580,height:1020}});
    context.setDefaultTimeout(12000);
    const errors = [];
    context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
    let p = await context.newPage();
    const url = env.DATACANVAS_URL + "/business-intelligence/";
    const ready = () => p.waitForFunction(() =>
        document.querySelector(".bi-layout:not([inert])") &&
        document.querySelector("#br-status").textContent === "PDF preview" &&
        !document.querySelector("#br-preview").hidden);
    const shot = async name => {
        if (env.BI_SHOTS) await p.screenshot({path:join(env.BI_SHOTS,name+".png")});
    };
    try {
        await p.goto(url);
        await p.fill("#username", env.DATACANVAS_PROCEDURE_TEST_USER);
        await p.fill("#password", env.DATACANVAS_PROCEDURE_TEST_PASSWORD);
        await p.click("form button[type=submit]");
        await ready();
        await p.click("#bi-example");
        await ready();
        await p.fill("#bi-name", "Branch directory");
        await p.click("[data-layer=sheet]");
        await p.evaluate(() => {
            const rows = Array.from({length:620}, (_, i) => [
                "BR" + String(i+1).padStart(4,"0"), ["Central","North","West","South"][i%4], 1000+i
            ]);
            BIBooks.replaceSource([["Branch ID","Region","Records"], ...rows], {});
        });
        await p.click("[data-layer=design]");
        await ready();
        // A short frame fits a heading and one record per page.
        await p.fill("#bd-coord-h", "7");
        await p.press("#bd-coord-h", "Tab");
        await ready();
        assert.match(await p.textContent("#bd-flow-info"), /619 more pages/);
        await p.click("#bi-export summary");
        const response = p.waitForResponse(r => r.url().endsWith("/print/") &&
            r.request().method() === "POST" && r.request().postDataJSON().format === "pdf");
        await p.click('[data-export="pdf"]');
        assert.equal((await response).status(), 202);
        await p.waitForSelector("#bi-pdf-tray");
        const active = '#bi-pdf-jobs :is([data-status="queued"],[data-status="running"])';
        await p.waitForSelector(active + " button[data-cancel]");
        await shot("pdf-running");
        if (await p.isVisible("#bi-pdf-tray")) await p.click("#bi-pdf-toggle");
        await p.click("[data-layer=sheet]");
        assert.equal(await p.getAttribute("#bi-app","data-mode"),"sheet");
        assert.ok(await p.isVisible("#bi-sheet"));
        assert.equal(await p.locator(".bi-layout[inert], .bi-toolbar[inert]").count(), 0);
        assert.ok(await p.locator(active).count(), "The workbook should be usable before export completes");

        // Discard the unsaved example. The queued snapshot must survive the tab.
        await p.close();
        p = await context.newPage();
        await p.goto(url);
        await ready();
        if (!await p.isVisible("#bi-pdf-tray")) await p.click("#bi-pdf-toggle");
        const save = p.locator('#bi-pdf-jobs [data-status="ready"] a[download]');
        await save.waitFor({timeout:45000});
        await shot("pdf-ready");
        const event = p.waitForEvent("download");
        await save.click();
        const download = await event;
        assert.equal(await download.failure(), null);
        await download.saveAs(env.DATACANVAS_BI_PDF);
        assert.deepEqual(errors, []);
    } catch (error) {
        if (!p.isClosed()) {
            await shot("pdf-error");
            console.error(await p.evaluate(() => ["br-error","bi-status","bi-pdf-jobs"]
                .map(id => document.getElementById(id)?.textContent)));
        }
        throw error;
    }
});
