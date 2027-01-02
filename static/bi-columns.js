// Page across a wide table independently of row paging. Keep original column
// indices so sorting, field statistics and workbook links use the full result.
window.BIColumns = (() => {
    "use strict";
    const width = 40;
    function pager(host, onPage) {
        const back = document.createElement("button"), next = document.createElement("button");
        const label = document.createElement("span");
        for (const [button, step] of [[back, -1], [next, 1]]) {
            button.type = "button";
            button.textContent = step < 0 ? "‹" : "›";
            button.setAttribute("aria-label", step < 0 ? "Previous columns" : "Next columns");
            button.onclick = () => onPage(first + step * width);
        }
        label.setAttribute("aria-live", "polite");
        host.append(back, label, next);
        let first = 0;
        return (length, index = 0) => {
            first = Math.floor(index / width) * width;
            host.hidden = length <= width;
            back.disabled = !first;
            next.disabled = first + width >= length;
            label.textContent = "Columns " + (first + 1) + "–" + Math.min(length, first + width) + " of " + length;
            return first;
        };
    }
    // Keep edits in the caller's model. Bulk changes cover every match,
    // including those beyond the visible page of controls.
    function editor(host, search, showRows, change) {
        let names = [], matches = [];
        const controls = document.createElement("div");
        controls.className = "bi-column-pages";
        const move = pager(controls, start => {
            move(matches.length, start);
            showRows(matches.slice(start, start + width));
        });
        const keep = document.createElement("button"), drop = document.createElement("button");
        keep.type = drop.type = "button";
        keep.onclick = () => change(matches, false);
        drop.onclick = () => change(matches, true);
        host.append(keep, drop, controls);
        function filter() {
            const term = search.value.trim().toLowerCase();
            matches = term ? names.filter(name => name.toLowerCase().includes(term)) : names;
            keep.disabled = drop.disabled = !matches.length;
            keep.textContent = term ? "Keep matches (" + matches.length + ")" : "Keep all";
            drop.textContent = term ? "Drop matches" : "Drop all";
            move(matches.length);
            showRows(matches.slice(0, width));
        }
        search.oninput = filter;
        return columns => {
            names = columns;
            filter();
        };
    }
    return {width, pager, editor};
})();
