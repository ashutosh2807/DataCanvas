// Dashboard-only grants are materialized in a bounded child process. No user
// script is evaluated. Use the same local formula engine as the canvas.
"use strict";
const build = require("../static/bi-formulas.js");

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
            if (height * width > 100100) throw new Error("The formula range is too large.");
            return engine.getSheetValues(index).map(row => row.map(v => v?.value ?? v));
        });
    } finally {
        engine.destroy();
    }
}

if (process.argv.includes("--stream")) {
    // The period worker submits one line, waits for one reply, then advances the date.
    const input = require("node:readline").createInterface({input: process.stdin, crlfDelay: Infinity});
    input.on("line", line => process.stdout.write(JSON.stringify(render(JSON.parse(line))) + "\n"));
} else {
    const input = require("node:fs").readFileSync(0, "utf8");
    process.stdout.write(JSON.stringify(render(JSON.parse(input))));
}
