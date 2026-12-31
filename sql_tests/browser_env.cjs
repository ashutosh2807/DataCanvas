// Keep existing browser-test installations working after the product rename.
// Only the test process sees these aliases. Explicit DATACANVAS settings win.
const env = {...process.env};
for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("QUERYCANVAS_")) {
        env[name.replace(/^QUERYCANVAS_/, "DATACANVAS_")] ??= value;
    }
}
module.exports = env;
