// Standalone workbook tests using synthetic datasets and the bundled engine.
const env = require("./browser_env.cjs");
const assert = require("node:assert/strict");
const { readFile } = require("node:fs/promises");
const { resolve } = require("node:path");
const { test } = require("node:test");
const { chromium } = require(env.DATACANVAS_PLAYWRIGHT_MODULE || "playwright-core");

async function workbook(t) {
    const browser = await chromium.launch({ channel: env.DATACANVAS_BROWSER_CHANNEL || "chrome", headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 800 } });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    const parts = await Promise.all(["sheet", "books"].map(name =>
        readFile(resolve(__dirname, "../templates/bi/" + name + ".html"), "utf8")));
    await page.setContent('<!doctype html><html data-theme="forest"><body><div id="bi-app" style="height:100vh">' +
        '<section id="bi-sheet" class="bi-layer">' + parts.join("") + "</section></div></body></html>");
    for (const file of ["style.css", "workspace-shell.css", "bi.css", "bi-sheet.css", "bi-books.css"]) {
        await page.addStyleTag({ path: resolve(__dirname, "../static", file) });
    }
    for (const file of ["bi-vendor/hyperformula.full.min.js", "bi-formulas.js", "bi-report-zoom.js", "bi-sheet.js", "bi-books.js"]) {
        await page.addScriptTag({ path: resolve(__dirname, "../static", file) });
    }
    await page.evaluate(() => {
        const columns = ["Region", "Desk", "Amount"];
        window.library = ["R9 Hold", "Nostro"].map((name, i) => ({
            name, id: String(i), owner: "Test", reuse: true, status: "ready", total: 2, columns,
        }));
        window.BIDatasets = {
            async list() { return library; },
            async read(config) {
                window.lastQuery = config;
                return { total: 2, data: config.pivot ? [["Region", "FX"], ["East", 300]] :
                    [columns, ["East", "FX", 300], ["West", "=1+1", 200]] };
            },
        };
        window.changes = 0;
        BIBooks.load([[""]], {}, true, () => window.changes++);
    });
    const select = async address => {
        await page.fill("#sheet-name", address);
        await page.press("#sheet-name", "Enter");
    };
    const edit = async (address, value) => {
        await select(address);
        await page.fill("#sheet-formula", value);
        await page.press("#sheet-formula", "Enter");
    };
    const name = async (title, action = "new") => {
        await page.click("#book-" + action);
        await page.fill("#book-name", title);
        await page.click("#book-save-name");
    };
    return { page, select, edit, name };
}

test("Clear formatting removes generated and manual styles without changing cells, formulas or links", async t => {
    const { page, select } = await workbook(t);
    await page.evaluate(() => {
        window.bookFixture = { sheets: [{ name: "Detail", blocks: [{
            title: "Nostro", anchor: "J9", id: "1", bindingId: "accounts",
            data: [["No.", "Account", "Amount"], [1, "Main", 200], [2, "Branch", 300]],
        }] }] };
        BIBooks.load([["Day", "Amount"], ["Mon", 100]], {
            cells: { L13: "=SUM(L11:L12)", K13: "Total" },
            styles: { L13: { format: "currency", italic: true }, K13: { bold: true } },
        }, true, () => window.changes++, bookFixture);
    });
    const snapshot = () => page.evaluate(() => BIBooks.all(true)[0]);
    const original = await snapshot();
    const bold = () => page.getByLabel("Bold", { exact: true }).getAttribute("aria-pressed");
    await select("J10:L15");
    assert.equal(await bold(), "true");
    await page.click("#sheet-clear");
    assert.equal(await bold(), "false");
    const cleared = await snapshot();
    assert.deepEqual(cleared.values, original.values);
    assert.deepEqual(cleared.formulas, { L13: "=SUM(L11:L12)" });
    assert.deepEqual(cleared.styles.J9, original.styles.J9);
    for (const key of ["J10", "K10", "L10"]) {
        assert.equal(cleared.styles[key].fill, undefined);
        assert.equal(cleared.styles[key].bold, undefined);
    }
    assert.equal(cleared.styles.L13, undefined);
    assert.equal(cleared.styles.K13, undefined);
    assert.equal(await page.evaluate(() => BIBooks.bindings()[1].range), "J10:L12");
    await page.click("#sheet-clear");
    assert.equal(await page.evaluate(() => window.changes), 1);
    await page.click("#sheet-undo");
    assert.deepEqual(await snapshot(), original);
    await page.click("#sheet-redo");
    assert.deepEqual(await snapshot(), cleared);

    await select("J9");
    await page.click("#sheet-clear");
    await page.getByLabel("Italic", { exact: true }).click();
    await select("B1");
    await page.click("#sheet-clear");
    await page.evaluate(() => BIBooks.load([["Day", "Amount"], ["Tue", 250]],
        BIBooks.state(), true, null, bookFixture));
    await select("B1");
    assert.equal(await bold(), "false");
    await select("A1");
    assert.equal(await bold(), "true");
    const reloaded = await snapshot();
    assert.equal(reloaded.styles.J9.italic, true);
    assert.equal(reloaded.styles.J9.fill, undefined);
    assert.equal(reloaded.styles.J10.fill, undefined);
    assert.equal(reloaded.values[12][11], 500);
    assert.equal(reloaded.values[1][1], 250);
});

test("Sheet summaries group and pivot source cells and recalculate after edits", async t => {
    const {page, edit} = await workbook(t);
    await page.evaluate(() => BIBooks.load([
        ["Branch","Desk","Revenue"],["West","FX",100],["East","Bond",20],["West","FX",50],
        ["West","Bond",5],["East","FX",30]
    ], {}, true, () => {}));
    await page.click("#sheet-tab-data");
    await page.click("#book-pivot-cells");
    assert.equal(await page.inputValue("#book-area"),"A1:C6");
    await page.click("#book-create-summary");
    await page.waitForSelector("#book-analyze",{state:"hidden"});
    assert.deepEqual(await page.evaluate(()=>BIBooks.values()),[
        ["Branch","FX","Bond"],["West",150,5],["East",30,20]
    ]);
    assert.deepEqual(await page.evaluate(() => BIBooks.bindings().map(item => [item.title, item.sheet, item.range])),
        [["Prepared data", 0, "A1:C6"], ["Pivot", 1, "A1:C3"]]);
    await page.evaluate(()=>BIBooks.switchTo(0));
    await edit("C2","200");
    assert.equal(await page.evaluate(()=>BIBooks.values(1)[1][1]),250);
    await page.click("#sheet-tab-data");
    await page.click("#book-group-cells");
    await page.selectOption("#book-reducer","AVERAGE");
    await page.click("#book-create-summary");
    await page.waitForSelector("#book-analyze",{state:"hidden"});
    const summary=await page.evaluate(()=>BIBooks.values());
    assert.equal(summary[1][0],"West");
    assert.equal(summary[1][1],85);
    assert.equal(summary[2][1],25);
    const [, pivot, groups] = await page.evaluate(() => BIBooks.all(true));
    assert.deepEqual(pivot.spills, { A2: "A2:A3", B1: "B1:C1" });
    assert.match(pivot.formulas.B1, /^=TRANSPOSE\(ARRAY_CONSTRAIN\(UNIQUE\(FILTER\(/);
    assert.match(pivot.formulas.B2, /SUM\(FILTER\(Sheet1!C2:C6,/);
    assert.equal(pivot.formulas.C1, undefined);
    assert.equal(pivot.values[1][1], 250);
    assert.deepEqual(groups.spills, { A2: "A2:A3" });
    assert.match(groups.formulas.A2, /^=ARRAY_CONSTRAIN\(UNIQUE\(FILTER\(/);
    assert.match(groups.formulas.B2, /AVERAGE\(FILTER\(Sheet1!C2:C6,/);
    assert.deepEqual(groups.values, summary);
});

test("Excel export preserves formulas, sheet references and blank results separately from literal text", async t => {
    const { page } = await workbook(t);
    const [plain, live] = await page.evaluate(() => {
        // A numeric sheet name can give it a different engine ID from its tab index.
        BIBooks.load([["Category", "Amount"], ["=2+2", 10], ["West", 20]],
            { cells: { C2: "'=a1+1", D2: "=sum(b2:b3)" } }, false, null, {
                sheets: [{ name: "Daily sales" }, { name: "2", sheet: {
                    cells: { A1: "=sum('Daily sales'!b2:b3)", D4: '=IF(A1>0,"",A1)' },
                    styles: { A1: { bold: true } },
                } }],
            });
        return [BIBooks.all(), BIBooks.all(true)];
    });
    assert.deepEqual(plain[1], { name: "2", styles: { A1: { bold: true } }, values: [[30]] });
    assert.deepEqual(live[0], { ...plain[0], formulas: { D2: "=SUM(B2:B3)" }, spills: {} });
    assert.deepEqual(live[0].values[1], ["=2+2", 10, "=a1+1", 30]);
    assert.deepEqual(live[1], {
        name: "2", styles: plain[1].styles, spills: {},
        formulas: { A1: "=SUM('Daily sales'!B2:B3)", D4: '=IF(A1>0,"",A1)' },
        values: [[30, null, null, null], [null, null, null, null], [null, null, null, null], [null, null, null, ""]],
    });
});

test("BI workbook places two result tables, catches overlapping edits, and preserves only metadata", async t => {
    const { page, select, edit } = await workbook(t);
    await select("A2");
    await page.evaluate(() => BIBooks.addDataset(library[0]));
    assert.equal(await page.evaluate(() => window.lastQuery.reuse), true);
    await edit("F1", "=SUM(C4:C5)");
    await page.click("#sheet-tab-data");
    await page.click("#book-insert");
    await page.selectOption("#book-source", "1");
    await page.click("#book-submit");
    assert.match(await page.innerText("#book-dialog .bi-error"), /overlaps.*F1/);
    await page.fill("#book-anchor", "B4");
    await page.click("#book-submit");
    assert.match(await page.innerText("#book-dialog .bi-error"), /overlaps/);
    await page.fill("#book-anchor", "J9");
    await page.click("#book-submit");
    await page.waitForSelector("#book-dialog", { state: "hidden" });
    const [data, saved, state, output] = await page.evaluate(() =>
        [BIBooks.values(), BIBooks.book(), BIBooks.state(), BIBooks.all()]);
    assert.equal(data[1][0], "R9 Hold");
    assert.equal(data[2][0], "Region");
    assert.equal(data[4][1], "=1+1");
    assert.equal(data[8][9], "Nostro");
    assert.equal(data[10][11], 300);
    assert.equal(data[0][5], 500);
    assert.equal(saved.sheets[0].blocks.length, 2);
    assert.equal(saved.sheets[0].blocks[1].data, undefined);
    assert.equal(saved.sheets[0].sheet, undefined);
    assert.deepEqual(state, { cells: { F1: "=SUM(C4:C5)" }, styles: {} });
    assert.equal(output[0].styles.J9.bold, true);
    assert.equal(output[0].styles.J10.bold, true);
    if (process.env.BI_SHOTS) await page.screenshot({ path: resolve(process.env.BI_SHOTS, "books.png") });
});

test("BI workbook recomputes cross-sheet formulas, rewrites references after a rename, and preserves tab edits", async t => {
    const { page, edit, name } = await workbook(t);
    await page.evaluate(() => BIBooks.addDataset(library[0]));
    await name("Summary");
    await edit("A2", "=SUM(Sheet1!C3:C4)");
    await page.getByLabel("Number format").selectOption("currency");
    assert.equal(await page.evaluate(() => BIBooks.values()[1][0]), 500);
    await page.click("#book-tabs button:first-child");
    await name("Daily results", "rename");
    assert.equal(await page.evaluate(() => BIBooks.book().sheets[1].sheet.cells.A2), "=SUM('Daily results'!C3:C4)");
    await edit("C3", "100");
    await page.click("#book-tabs button:last-child");
    assert.equal(await page.evaluate(() => BIBooks.values()[1][0]), 300);
    assert.equal(await page.evaluate(() => BIBooks.state().cells.C3), "100");
    assert.equal(await page.evaluate(() => BIBooks.all()[1].styles.A2.format), "currency");
    await page.evaluate(() => {
        BIBooks.switchTo(0);
        document.getElementById("sheet-undo").click();
        BIBooks.switchTo(1);
    });
    assert.equal(await page.evaluate(() => BIBooks.values()[1][0]), 500);
    await name("DAILY RESULTS");
    assert.match(await page.innerText("#book-settings .bi-error"), /already/);
});

test("BI workbook submits filters and pivot settings, reloads calculated results and enforces reader mode", async t => {
    const { page } = await workbook(t);
    await page.click("#sheet-tab-data");
    await page.click("#book-insert");
    await page.selectOption("#book-mode", "pivot");
    await page.check('#book-group input[value="Region"]');
    await page.selectOption("#book-pivot", "Desk");
    await page.selectOption("#book-aggregation", "sum");
    await page.selectOption("#book-value", "Amount");
    await page.click("#book-add-filter");
    await page.getByLabel("Dataset filter column").selectOption("Amount");
    await page.getByLabel("Dataset filter condition").selectOption("gt");
    await page.getByLabel("Dataset filter value").fill("150");
    if (process.env.BI_SHOTS) await page.screenshot({ path: resolve(process.env.BI_SHOTS, "books-pivot.png") });
    await page.click("#book-submit");
    await page.waitForSelector("#book-dialog", { state: "hidden" });
    const query = await page.evaluate(() => window.lastQuery);
    assert.equal(query.reuse, true);
    assert.deepEqual(query.group, ["Region"]);
    assert.equal(query.aggregation, "sum");
    assert.equal(query.pivot, "Desk");
    assert.equal(query.value, "Amount");
    assert.deepEqual(query.filters, [{ column: "Amount", op: "gt", value: "150" }]);
    await page.click("#book-blocks button:last-child");
    assert.equal(await page.inputValue("#book-mode"), "pivot");
    assert.equal(await page.inputValue("#book-value"), "Amount");
    await page.fill("#book-anchor", "B1");
    await page.click("#book-submit");
    await page.waitForSelector("#book-dialog", { state: "hidden" });
    await page.evaluate(async () => {
        const book = BIBooks.book(), block = book.sheets[0].blocks[0];
        block.data = (await BIDatasets.read(block)).data;
        book.sheets.push({ name: "Overview", sheet: { cells: { B1: "=Sheet1!C3" } } });
        BIBooks.load([["A"], [7]], {}, false, null, book);
        BIBooks.replaceSource([["A"], [8]]);
    });
    assert.equal(await page.evaluate(() => BIBooks.values()[1][0]), 8);
    assert.equal(await page.evaluate(() => BIBooks.values(1)[0][1]), 300);
    assert.ok(await page.isHidden("#book-insert"));
    assert.ok(await page.isHidden("#book-new"));
    assert.ok(await page.isHidden("#book-rename"));
    await page.click("#book-tabs button:last-child");
    assert.equal(await page.locator("#sheet-formula").isEditable(), false);
});

test("Refreshing prepared data updates report bindings as rows grow and shrink", async t => {
    const { page } = await workbook(t);
    const updates = await page.evaluate(() => {
        const data = count => [["Name", "Amount"], ...Array.from({ length: count }, (_, i) => ["Row " + i, i])];
        BIBooks.load(data(2), {}, true, null, { sheets: [{ name: "Detail",
            bindings: [{ bindingId: "fixed", title: "Static notes", range: "D1:E4" }] }] });
        const events = [];
        document.getElementById("bi-sheet").addEventListener("bi-sheet-switch", ({ detail }) => {
            events.push([detail.before[0].range, detail.after[0].range, detail.after[1].range]);
        });
        BIBooks.replaceSource(data(1000));
        BIBooks.replaceSource(data(1));
        return events;
    });
    assert.deepEqual(updates, [["A1:B3", "A1:B1001", "D1:E4"], ["A1:B1001", "A1:B2", "D1:E4"]]);
});

test("BI workbook keeps good blocks and edits during refresh, can repair overlap and works on narrow screens", async t => {
    const { page } = await workbook(t);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(async () => {
        const { data } = await BIDatasets.read({});
        const blocks = [
            { id: "0", title: "One", anchor: "C1", data },
            { id: "1", title: "Two", anchor: "C4", data },
            { id: "2", title: "Revoked", anchor: "S1", error: "Dataset unavailable." },
        ];
        BIBooks.load([["Region"], ["East"]], { cells: { A3: "=SUM(E3:E4)" } }, true, null,
            { sheets: [{ name: "Detail", blocks }] });
    });
    assert.equal(await page.locator(".book-block.has-error").count(), 2);
    assert.equal(await page.evaluate(() => BIBooks.values()[2][0]), 500);
    await assert.rejects(page.evaluate(() => BIBooks.replaceSource([["Region", "Desk", "Amount"]])), /overlap/);
    assert.equal(await page.evaluate(() => BIBooks.values()[2][0]), 500);
    await page.locator(".book-block.has-error").first().getByText("Edit").click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await page.locator("#book-dialog").evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.fill("#book-anchor", "ALL10000");
    await page.click("#book-submit");
    assert.match(await page.innerText("#book-dialog .bi-error"), /1,000 columns/);
    await page.fill("#book-anchor", "C7");
    await page.click("#book-submit");
    await page.waitForSelector("#book-dialog", { state: "hidden" });
    assert.equal(await page.locator(".book-block.has-error").count(), 1);
    assert.equal(await page.evaluate(() => BIBooks.values()[6][2]), "Two");
    assert.equal(await page.evaluate(() => BIBooks.state().cells.A3), "=SUM(E3:E4)");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test("BI workbook preserves projection and row window settings, and ignores canceled reads", async t => {
    const { page, edit } = await workbook(t);
    await page.evaluate(() => {
        window.BIDatasets.read = config => new Promise(resolve => {
            window.lastQuery = config;
            window.answer = () => resolve({ data: [["Region"], ["East"]], total: 2000 });
        });
    });
    await page.click("#sheet-tab-data");
    await page.click("#book-insert");
    await page.click("#book-columns-title");
    await page.click("#book-select-none");
    await page.check('#book-columns input[value="Region"]');
    await page.check("#book-distinct");
    await page.fill("#book-offset", "1001");
    await page.fill("#book-limit", "500");
    await page.click("#book-submit");
    await page.click("#book-dialog [data-close]");
    await page.evaluate(() => window.answer());
    assert.equal(await page.evaluate(() => BIBooks.book().sheets[0].blocks.length), 0);
    const query = await page.evaluate(() => window.lastQuery);
    assert.equal(query.offset, 1000);
    assert.equal(query.limit, 500);
    assert.deepEqual(query.columns, ["Region"]);
    assert.equal(query.distinct, true);
    await page.click("#sheet-tab-data");
    await page.click("#book-insert");
    await page.click("#book-submit");
    await page.evaluate(() => window.answer());
    await page.waitForSelector("#book-dialog", { state: "hidden" });
    await edit("C1", "=COUNTA(A3:A4)");
    await page.click("#book-blocks button:last-child");
    page.once("dialog", dialog => dialog.accept());
    await page.click("#book-remove");
    assert.equal(await page.evaluate(() => BIBooks.book().sheets[0].blocks.length), 0);
    assert.equal(await page.evaluate(() => BIBooks.state().cells.C1), "=COUNTA(A3:A4)");
});

test("Name calculated fields and independent tables for Design, then persist, retarget and remove them", async t => {
    const { page, select, edit, name } = await workbook(t);
    const add = async (address, label) => {
        await select(address);
        await page.click("#book-bind");
        assert.equal(await page.inputValue("#book-binding-area"), address);
        await page.fill("#book-binding-title", label);
        await page.click("#book-binding-save");
    };
    await edit("B1", "Revenue");
    await edit("B2", "0");
    await edit("C1", "=SUM(B2:B3)");
    await add("A1:B2", "Totals");
    assert.match(await page.innerText("#book-binding .bi-error"), /heading in A1/);
    await page.fill("#book-binding-area", "b1:b2");
    await page.click("#book-binding-save");
    await add("C1", "Amount");
    const [table, field] = await page.evaluate(() => BIBooks.bindings());
    assert.equal(field.kind, "field");
    assert.equal(field.cell, "C1");
    assert.equal(field.source, "Workbook formula");
    assert.equal(table.range, "B1:B2");
    assert.equal(table.kind, "table");
    assert.notEqual(field.bindingId, table.bindingId);
    for (const item of [table, field]) assert.match(item.bindingId, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.ok(await page.isEnabled("#sheet-undo"));
    await name("Independent", "rename");
    await name("Third");
    await page.evaluate(id => BIBooks.highlight(id), table.bindingId);
    assert.equal(await page.inputValue("#sheet-name"), "B1:B2");
    const buttons = page.locator(".book-block").filter({ hasText: "Amount" });
    await buttons.getByText("Edit").click();
    await page.fill("#book-binding-title", "Net");
    await page.fill("#book-binding-area", "B2");
    await page.click("#book-binding-save");
    assert.deepEqual(await page.evaluate(() => BIBooks.book().sheets[0].bindings), [
        { bindingId: table.bindingId, title: "Totals", range: "B1:B2" },
        { bindingId: field.bindingId, title: "Net", cell: "B2" },
    ]);
    await page.evaluate(() => BIBooks.load([[""]], BIBooks.state(), true, null, BIBooks.book()));
    assert.equal(await page.evaluate(() => BIBooks.bindings()[1].bindingId), field.bindingId);
    await page.locator(".book-block").filter({ hasText: "Net" }).getByText("Edit").click();
    page.once("dialog", d => d.accept());
    await page.click("#book-unbind");
    assert.equal(await page.evaluate(() => BIBooks.bindings().length), 1);
    assert.equal(await page.evaluate(() => BIBooks.values()[1][1]), 0);
    await page.evaluate(() => BIBooks.load([[""]], BIBooks.state(), false, null, BIBooks.book()));
    assert.ok(await page.isHidden("#book-bind"));
    assert.equal(await page.locator("#book-blocks button").count(), 1);
});

test("Trace a live formula to its sheet, query and result row, and highlight the entire linked table", async t => {
    const { page, select } = await workbook(t);
    await page.evaluate(async () => {
        const { data } = await BIDatasets.read({});
        document.getElementById("bi-sheet").addEventListener("bi-trace-source", e => window.traced = e.detail.key);
        BIBooks.load([["Head"], [1]], {}, true, null, { sheets: [
            { name: "Daily sales", blocks: [{ id: "0", title: "By region", datasetName: "R9 Hold", anchor: "C1", data,
                filters: [{column: "Amount", op: "gt", value: 5}] }] },
            { name: "2", sheet: { cells: { A1: "=SUM('Daily sales'!E3:E4)" } } },
        ] });
        BIBooks.switchTo(1);
    });
    await page.click("#book-trace");
    await page.getByText("Highlight Daily sales!E3:E4", { exact: true }).click();
    assert.equal(await page.inputValue("#sheet-name"), "E3:E4");
    assert.ok(await page.locator('[data-binding-id="linked-0"].is-current').isVisible());
    await page.click("#book-trace");
    const details = await page.innerText("#book-origins");
    assert.match(details, /R9 Hold/);
    assert.match(details, /Amount · Result row 1/);
    assert.match(details, /Amount · Greater than · 5/);
    await page.getByText("Open in Data", { exact: true }).click();
    assert.equal(await page.evaluate(() => window.traced), "0");
    await page.click('[data-binding-id="linked-0"] button:first-child');
    assert.equal(await page.inputValue("#sheet-name"), "C2:E4");
    await page.click("#book-bind");
    await page.fill("#book-binding-title", "Overlap");
    await page.click("#book-binding-save");
    assert.match(await page.innerText("#book-binding .bi-error"), /separate cells/);
    await page.click("#book-binding [data-close]");
    await select("A2");
    await page.click("#book-trace");
    await page.getByText("Open in Data", { exact: true }).click();
    assert.equal(await page.evaluate(() => window.traced), "-1");
    assert.equal(await page.evaluate(() => BIBooks.book().sheets[0].blocks[0].datasetName), undefined);
});

test("Linked table edits requested from Data keep their IDs, including across moves and deletions", async t => {
    const { page } = await workbook(t);
    await page.evaluate(async () => {
        document.getElementById("bi-sheet").addEventListener("bi-sheet-switch", e => window.change = e.detail);
        await BIBooks.addDataset(library[0]);
        await BIBooks.linkDataset(library[1]);
    });
    assert.equal(await page.inputValue("#book-source"), "1");
    assert.equal(await page.inputValue("#book-anchor"), "E1");
    await page.click("#book-submit");
    const [first, second] = await page.evaluate(() => BIBooks.bindings());
    assert.notEqual(first.bindingId, second.bindingId);
    await page.evaluate(() => BIBooks.editLinked(BIBooks.linkedTables()[1].block));
    await page.fill("#book-anchor", "G2");
    await page.click("#book-submit");
    assert.equal(await page.evaluate(() => window.change.before[1].range), "E2:G4");
    assert.equal(await page.evaluate(() => window.change.after[1].range), "G3:I5");
    assert.equal(await page.evaluate(() => BIBooks.bindings()[1].bindingId), second.bindingId);
    await page.evaluate(() => BIBooks.editLinked(BIBooks.linkedTables()[0].block));
    page.once("dialog", d => d.accept());
    await page.click("#book-remove");
    const only = await page.evaluate(() => BIBooks.bindings()[0]);
    assert.equal(only.bindingId, second.bindingId);
    assert.equal(only.key, "0");
});
