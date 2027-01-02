// One calculation environment for both the browser and the PDF renderer.
(() => {
    "use strict";
    const server = typeof module === "object" && module.exports;
    const lib = server ? require("./bi-vendor/hyperformula.full.min.js") : window.HyperFormula;
    const { CellError, ErrorType } = lib;
    const HF = server ? lib.HyperFormula : lib;

    // Inherit the installed criteria parser so comparisons and wildcard
    // matching are identical to SUMIFS and COUNTIFS, including for dates.
    const criteria = HF.getFunctionPlugin("SUMIFS");
    class ExcelFunctions extends criteria {
        concat(ast, state) {
            return this.runFunction(ast.args, state, this.metadata("CONCAT"), (...values) => {
                const text = values.join("");
                return text.length <= 32767 ? text : new CellError(ErrorType.VALUE);
            });
        }

        averageifs(ast, state) {
            return this.runFunction(ast.args, state, this.metadata("AVERAGEIFS"), (range, ...tests) => {
                const empty = { sum: 0, count: 0 };
                const result = this.computeConditionalAggregationFunction(
                    range, tests, "AVERAGEIFS", empty,
                    (a, b) => {
                        if (a instanceof CellError) return a;
                        if (b instanceof CellError) return b;
                        return { sum: a.sum + b.sum, count: a.count + b.count };
                    },
                    value => {
                        if (value instanceof CellError) return value;
                        const n = typeof value === "number" ? value : value?.val;
                        return typeof n === "number" ? { sum: n, count: 1 } : empty;
                    }
                );
                if (result instanceof CellError) return result;
                return result.count ? result.sum / result.count : new CellError(ErrorType.DIV_BY_ZERO);
            });
        }
    }
    const extra = {
        CONCAT: { method: "concat", parameters: [{ argumentType: "STRING" }], repeatLastArgs: 1, expandRanges: true },
        AVERAGEIFS: { ...criteria.implementedFunctions.SUMIFS, method: "averageifs" },
    };
    // Prefer any native versions if the local engine is updated.
    const supported = HF.getRegisteredFunctionNames("enGB");
    const names = Object.keys(extra).filter(name => !supported.includes(name));
    if (names.length) {
        ExcelFunctions.implementedFunctions = Object.fromEntries(names.map(name => [name, extra[name]]));
        HF.registerFunctionPlugin(ExcelFunctions, { enGB: Object.fromEntries(names.map(name => [name, name])) });
    }

    function build(data) {
        // Named constants preserve the original formula and leave text strings,
        // TRUE()/FALSE() and sheet-qualified references untouched.
        return HF.buildFromSheets(data, {
            licenseKey: "gpl-v3", maxRows: 10001, maxColumns: build.maxColumns, undoLimit: 0, useColumnIndex: true,
        }, [{ name: "TRUE", expression: true }, { name: "FALSE", expression: false }]);
    }
    build.maxColumns = 1000;
    // Only pass author edits through this function. Imported data, linked
    // tables and native Excel formulas must keep their original semantics.
    // A parameter contributes literal text even when its value starts with "=".
    const token = /(?<![a-z0-9+.-])(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)\S+|(?<![\p{L}\p{N}_$#:])(?::([\w$#]+)|\{([\w$#]+)\}(?![\p{L}\p{N}_$#]))/giu;
    const direct = /^=\s*REPORTPARAM\s*\(\s*":?([\w$#]+)"\s*\)\s*$/i;
    build.isParameterFormula = value => typeof value === "string" && direct.test(value);
    build.editInput = function (labels) {
        const params = new Map(Object.entries(labels || {}).map(([name, value]) => [name.toLowerCase(), String(value)]));
        const sizes = new Map();
        let expanded = 0;
        function literal(key, text) {
            // Count expanded text across sheets to bound repeated long labels.
            expanded += text.length;
            if (expanded > 8 * 1024 * 1024) throw new RangeError("Reduce the amount of parameter text in this workbook.");
            sizes.set(key, text.length);
            return "'" + text;
        }
        return (value, key) => {
            if (sizes.has(key)) {
                expanded -= sizes.get(key);
                sizes.delete(key);
            }
            if (value === "" || value == null) return null;
            if (typeof value !== "string") return value;
            if (value.startsWith("=")) {
                const match = direct.exec(value);
                if (!match) return value;
                const text = params.get(match[1].toLowerCase());
                return text == null ? "=NA()" : literal(key, text);
            }
            if (params.size && !value.startsWith("'") && (value.includes(":") || value.includes("{"))) {
                let length = value.length, changed = false;
                const text = value.replace(token, (match, bind, braced) => {
                    const key = (bind || braced)?.toLowerCase();
                    if (!params.has(key)) return match;
                    const label = params.get(key);
                    changed = true;
                    length += label.length - match.length;
                    if (length > 32767) throw new RangeError("The report parameter text exceeds the cell limit.");
                    return label;
                });
                if (changed) return literal(key, text);
            }
            return /^[+-]?0\d/.test(value) || /^[+-]?\d{16,}$/.test(value) ? "'" + value : value;
        };
    };
    if (server) module.exports = build;
    else window.BIFormulaEngine = build;
})();
