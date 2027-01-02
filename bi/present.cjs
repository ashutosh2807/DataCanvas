// Dashboard-only grants are materialized in a bounded child process. No user
// script is evaluated. Use the same local formula engine as the canvas.
"use strict";
let build;
try {
    build = require("../static/bi-formulas.js");
} catch {
    // The parent returns a targeted installation diagnostic. Never send an
    // engine stack trace or workbook contents to a report reader.
}

function render({book, data, sheet, parameterLabels}) {
    const editInput = build.editInput(parameterLabels);
    const tabs = book.sheets || [{name:"Sheet1",blocks:[]}];
    function at(address) {
        const [,letters,row] = /^([A-Z]+)(\d+)$/.exec(address);
        return [+row - 1, [...letters].reduce((n,c) => n*26+c.charCodeAt(0)-64,0)-1];
    }
    const literal = v => typeof v === "string" && v ? "'"+v : v;
    function inputs(tab, i) {
        const grid = i ? [] : data.map(row => row.map(literal));
        function set(row,col,value) {
            while (grid.length<=row) grid.push([]);
            grid[row][col]=value;
        }
        for (const block of tab.blocks) {
            const [r,c] = at(block.anchor);
            set(r,c,literal(block.title));
            block.data.forEach((row,y)=>row.forEach((v,x)=>set(r+1+y,c+x,literal(v))));
        }
        for (const [key,v] of Object.entries((i ? tab.sheet : sheet)?.cells || {})) {
            set(...at(key),editInput(v, tab.name + "!" + key));
        }
        return [tab.name,grid];
    }
    const engine = build(Object.fromEntries(tabs.map(inputs)));
    try {
        return tabs.map(tab => {
            const index = engine.getSheetId(tab.name);
            const {width, height} = engine.getSheetDimensions(index);
            // The first row is the header, matching workbook.check_shape().
            if ((height - 1) * width > 100000) return null;
            return engine.getSheetValues(index).map(row => row.map(v => v?.value ?? v));
        });
    } finally {
        engine.destroy();
    }
}

function calculate(line) {
    if (!build) return '{"error":"assets"}';
    try {
        const sheets = render(JSON.parse(line));
        if (sheets.includes(null)) return '{"error":"range"}';
        const output = JSON.stringify(sheets);
        return Buffer.byteLength(output) < 64 * 1024 ** 2 ? output : '{"error":"output"}';
    } catch (error) {
        if (error instanceof RangeError && /parameter text/.test(error.message)) return '{"error":"parameters"}';
        return '{"error":"workbook"}';
    }
}

// Both a single piped request (EOF) and a sequence of daily requests use the
// same asynchronous pipe reader. A period sends one JSON line at a time.
const input = require("node:readline").createInterface({input: process.stdin, crlfDelay: Infinity});
input.on("line", line => process.stdout.write(calculate(line) + "\n"));
