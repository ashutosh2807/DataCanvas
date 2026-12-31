// The workbook only needs its local partial, styles and offline formula engine.
const env = require("./browser_env.cjs");
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { chromium } = require(env.DATACANVAS_PLAYWRIGHT_MODULE || "playwright-core");

const project = resolve(__dirname, "..");
const data = [
    ["Account", "Revenue", "Cost", "Notes"],
    ["0012", 300, 90, "=B2+C2"],
    ["1112", 180, 120, "'text"],
    ["0000", 600, 450, "2026-11-01"],
];

async function workbook(t) {
    const browser = await chromium.launch({ channel: env.DATACANVAS_BROWSER_CHANNEL || "chrome", headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1024, height: 540 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    const sheet = await readFile(resolve(project, "templates/bi/sheet.html"), "utf8");
    await page.setContent('<!doctype html><html data-theme="forest"><body><div id="bi-app" style="height:100vh">' +
        '<section id="bi-sheet" class="bi-layer">' + sheet + "</section></div></body></html>");
    for (const file of ["style.css", "workspace-shell.css", "bi.css", "bi-sheet.css"]) {
        await page.addStyleTag({ path: resolve(project, "static", file) });
    }
    for (const file of ["bi-vendor/hyperformula.full.min.js", "bi-formulas.js", "bi-report-zoom.js", "bi-sheet.js"]) {
        await page.addScriptTag({ path: resolve(project, "static", file) });
    }
    const load = (state, editable = true) => page.evaluate(([data, state, editable]) => {
        window.edits = 0;
        BISheet.load(data, state, editable, () => window.edits++);
    }, [data, state, editable]);
    const select = async address => {
        await page.locator("#sheet-name").fill(address);
        await page.locator("#sheet-name").press("Enter");
    };
    const values = () => page.evaluate(() => BISheet.values());
    const state = () => page.evaluate(() => BISheet.state());
    const paste = text => page.locator("#sheet-scroll").evaluate((grid, text) => {
        const clipboardData = new DataTransfer();
        clipboardData.setData("text/plain", text);
        grid.dispatchEvent(new ClipboardEvent("paste", { clipboardData }));
    }, text);
    await load({});
    return { page, load, state, select, values, paste };
}

test("Zoom the worksheet around a cell without changing selection or committing a draft", async t => {
    const {page, select, state} = await workbook(t);
    await select("S500");
    const before = await state();
    await page.keyboard.press("F2");
    const editor = page.locator("#sheet-editor");
    await editor.fill("In progress");
    await editor.hover();
    const bounds = await editor.boundingBox();
    await page.keyboard.down("Control");
    try {
        await page.mouse.wheel(0,-120);
        await page.waitForFunction(()=>document.querySelector("#sheet-zoom").value==="110");
    } finally {
        await page.keyboard.up("Control");
    }
    const after = await editor.boundingBox();
    assert.ok(after.width>bounds.width && after.height>bounds.height);
    for(const [axis,dim] of [["x","width"],["y","height"]]) {
        assert.ok(Math.abs((bounds[axis]+bounds[dim]/2)-(after[axis]+after[dim]/2))<2);
    }
    assert.equal(await editor.inputValue(),"In progress");
    await editor.press("Escape");
    await page.press("#sheet-scroll","Control+0");
    assert.equal(await page.inputValue("#sheet-zoom"),"100");
    assert.equal(await page.inputValue("#sheet-name"),"S500");
    assert.deepEqual(await state(),before);
});

test("Report parameter text follows the active run without turning bound values into formulas", async t => {
    const {page, load, select, state, values} = await workbook(t);
    const labels = {p_repdt:"21-12-2026", branch:"0012", note:"=1+1", other:":p_repdt"};
    const setLabels = arg => page.evaluate(obj => { window.BIParameters = {labels: () => obj}; }, arg);
    await setLabels(labels);
    const cells = {
        E1:"Report for :P_REPDT", E2:"{branch}", E3:":note", E4:":other",
        F1:'=E1&" / "&E2', F2:'=":branch"', F3:"https://example.com/:branch", F4:"x:branch :branch2",
    };
    await load({cells});
    await select("G1");
    await page.click("#sheet-tab-formulas");
    await page.selectOption("#sheet-parameter", "p_repdt");
    assert.equal(await page.inputValue("#sheet-formula"), '=REPORTPARAM("p_repdt")');
    await page.press("#sheet-formula", "Enter");
    await select("G1:G2");
    await page.keyboard.press("Control+d");
    const saved = await state();
    assert.equal(saved.cells.G2, '=REPORTPARAM("p_repdt")');
    assert.equal(saved.cells.E1, cells.E1);
    assert.deepEqual((await values()).map(row => row.slice(4)), [
        ["Report for 21-12-2026", "Report for 21-12-2026 / 0012", "21-12-2026"],
        ["0012", ":branch", "21-12-2026"],
        ["=1+1", "https://example.com/:branch", null],
        [":p_repdt", "x:branch :branch2", null],
    ]);
    const output = await page.evaluate(() => BISheet.exportData());
    assert.deepEqual(output.formulas, {F1:cells.F1, F2:cells.F2});
    assert.deepEqual(output.values, await values());
    await setLabels({...labels,p_repdt:"22-12-2026"});
    await load(saved, false);
    assert.equal((await values())[0][5], "Report for 22-12-2026 / 0012");
    assert.equal((await values())[1][6], "22-12-2026");
    assert.ok(await page.isHidden("#sheet-parameter"));
    assert.deepEqual(await state(), saved);
});

test("Parameter expansion is bounded per cell and workbook, and replacing the same cell frees its budget", () => {
    const edit = require("../static/bi-formulas.js").editInput({p:"x".repeat(4000)});
    assert.throws(() => edit(":p ".repeat(10), "A1"), /cell limit/);
    for (let i=0; i<2500; i++) edit(":p", "A1");
    assert.throws(() => {
        for (let i=0; i<2500; i++) edit(":p", "A"+i);
    }, /parameter text in this workbook/);
});

test("Saved print and grid resolve matching templates while source cells stay literal", async t => {
    const {page, values} = await workbook(t);
    const input = {
        data:[["Raw"], [":p_repdt"], ["{branch}"]], parameterLabels:{p_repdt:"21-12-2026",branch:"007"},
        book:{}, sheet:{cells:{ B1:"As of :p_repdt", B2:'=REPORTPARAM("branch")', B3:'=B1&" / "&B2' }}
    };
    await page.evaluate(({data,parameterLabels,sheet}) => {
        window.BIParameters = {labels:() => parameterLabels};
        BISheet.load(data, sheet, true, () => {});
    }, input);
    const {execFileSync} = require("node:child_process");
    const rendered = JSON.parse(execFileSync(process.execPath, [resolve(project,"bi/present.cjs")], {
        input:JSON.stringify(input), encoding:"utf8"
    }));
    assert.deepEqual(rendered[0], await values());
    assert.deepEqual(rendered[0], [["Raw","As of 21-12-2026"],[":p_repdt","007"],["{branch}","As of 21-12-2026 / 007"]]);
});

test("Excel lookup, cleanup, conditional average and formula help", async t=>{
    const { page, load, values }=await workbook(t);
    await load({cells:{
        E1:'=TRIM("  branch   code  ")', E2:'=VLOOKUP("1112",A2:C4,2,FALSE)',
        E3:'=AVERAGEIFS(B2:B4,C2:C4,">100")', E4:'=CONCAT(A2," / ",A3)'
    }});
    assert.deepEqual((await values()).map(row=>row[4]),["branch code",180,390,"0012 / 1112"]);
    await page.click("#sheet-functions");
    await page.fill("#sheet-search","VLOOKUP");
    await page.waitForSelector("#sheet-description code");
    assert.match(await page.innerText("#sheet-description"),/VLOOKUP\(/);
    await page.click("#sheet-insert");
    assert.equal(await page.inputValue("#sheet-formula"),"=VLOOKUP()");
});

test("Excel export uses actual spill results and retains blank strings at the edge", async t => {
    const { page, load, values, select, paste } = await workbook(t);
    const cells = {
        E2: "=1/0", F2: "=UNIQUE({300,90;300,90;600,450})", H2: "=FILTER(B2:B4,B2:B4>550)",
        I2: '={"shown";"";"";""}',
    };
    await load({ cells });
    const output = await page.evaluate(() => BISheet.exportData());
    assert.deepEqual(output.formulas, cells);
    assert.deepEqual(output.spills, { F2: "F2:G3", H2: "H2:H2", I2: "I2:I5" });
    assert.deepEqual(output.values[1].slice(4), ["#DIV/0!", 300, 90, 600, "shown"]);
    assert.deepEqual(output.values[2].slice(4), [null, 600, 450, null, ""]);
    assert.deepEqual(output.values[4], [null, null, null, null, null, null, null, null, ""]);
    assert.equal((await values()).length, 4);
    await select("H2");
    await paste("=sum(B2:B4)");
    const edited = await page.evaluate(() => BISheet.exportData());
    assert.equal(edited.formulas.H2, "=SUM(B2:B4)");
    assert.equal(edited.spills.H2, undefined);
});

test("Invalid formulas identify the cell and leave the values-only option available", async t => {
    const { page, load, values } = await workbook(t);
    await load({ cells: { E1: "=E4", E4: "=SUM(" } });
    await assert.rejects(page.evaluate(() => BISheet.exportData()), /Sheet1!E4.*Values only/);
    assert.equal((await values())[3][4], "#ERROR!");
});

test("BI sheet keeps query text literal, calculates formulas and restores sparse edits", async t => {
    const { page, load, state, select, values } = await workbook(t);
    assert.deepEqual(await values(), data);
    await select("E2");
    await page.keyboard.type("=(B2-C2)/B2");
    await page.keyboard.press("Enter");
    await select("E2:E4");
    await page.keyboard.press("Control+d");
    await page.getByLabel("Number format").selectOption("percent");
    assert.equal((await state()).cells.E4, "=(B4-C4)/B4");
    assert.equal((await values())[3][4], 0.25);
    await select("C4");
    await page.keyboard.press("F2");
    await page.keyboard.type("300");
    await page.evaluate(() => BISheet.finish());
    assert.equal((await values())[3][4], 0.5);
    await select("B2:C4");
    await page.locator("#sheet-sum").click();
    assert.deepEqual((await values())[4], [null, 1080, 510, null, null]);
    await page.keyboard.press("Control+z");
    assert.equal((await values()).length, 4);
    await page.keyboard.press("Control+y");
    const saved = await state();
    assert.deepEqual(saved.styles.E4, { format: "percent" });
    assert.equal(saved.cells.A2, undefined);
    const output = await values();
    await load(saved);
    assert.deepEqual(await values(), output);
    assert.deepEqual(await state(), saved);
    assert.equal(await page.evaluate(() => window.edits), 0);
});

test("BI sheet handles relative references, quoted paste, function search and read-only mode", async t => {
    const { page, load, state, select, values, paste } = await workbook(t);
    await select("E2");
    await paste('=B2-$C$2\t"two\nlines"\t0001');
    assert.deepEqual((await values())[1].slice(4), [210, "two\nlines", "0001"]);
    await select("D2:E2");
    const text = await page.locator("#sheet-scroll").evaluate(grid => {
        const clipboardData = new DataTransfer();
        grid.dispatchEvent(new ClipboardEvent("copy", { clipboardData }));
        return clipboardData.getData("text/plain");
    });
    await select("D3");
    await paste(text);
    assert.equal((await state()).cells.E3, "=B3-$C$2");
    assert.deepEqual((await values())[2].slice(3, 5), ["=B2+C2", 90]);
    await select("B2:B4");
    await page.getByLabel("Browse functions").click();
    await page.getByLabel("Search functions").fill("AVERAGE");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    assert.equal((await values())[4][1], 360);
    const saved = await state();
    await load(saved, false);
    await select("B2");
    await page.keyboard.press("Delete");
    await page.keyboard.type("edited");
    await paste("99");
    assert.equal(await page.locator("#sheet-formula").isEditable(), false);
    assert.deepEqual(await state(), saved);
    assert.equal(await page.evaluate(() => window.edits), 0);
});

test("BI sheet scrolls to the final data row without allocating an oversized canvas", async t => {
    const { page, select, state } = await workbook(t);
    const total = await page.evaluate(() => {
        const matrix = Array.from({ length: 10001 }, (_, r) => Array(10).fill(r || "Value"));
        BISheet.load(matrix, { cells: { J10001: "=SUM(A2:A10001)" } }, true);
        return BISheet.values().at(-1).at(-1);
    });
    assert.equal(total, 50005000);
    await select("J10001");
    assert.ok(await page.locator("#sheet-scroll").evaluate(el => el.scrollTop > 200000));
    assert.ok(await page.locator("#sheet-grid").evaluate(el => el.height <= innerHeight * devicePixelRatio));
    await select("K1");
    await page.keyboard.type("Overflow");
    await page.keyboard.press("Enter");
    assert.equal((await state()).cells.K1, undefined);
    assert.match(await page.locator("#sheet-status").innerText(), /100,000 data cells/);
});
