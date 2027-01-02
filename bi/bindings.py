"""Stable workbook references and per-report, per-reader publication rules."""
import re

from django.core.exceptions import ValidationError

from . import printing, workbook


def identifier(value, seen):
    if (not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", value)
            or value in seen or value in ("constructor", "__proto__", "prototype")):
        raise ValidationError("Each workbook item needs a unique ID.")
    seen.add(value)
    return value


def independent(items, ids):
    if not isinstance(items, list) or len(items) > 100:
        raise ValidationError("Check the named workbook items.")
    result = []
    for spec in items:
        if (not isinstance(spec, dict) or not isinstance(spec.get("title"), str)
                or not 1 <= len(spec["title"].strip()) <= 120
                or ("cell" in spec) == ("range" in spec)):
            raise ValidationError("Name a cell or range to use in the report.")
        entry = dict(bindingId=identifier(spec.get("bindingId"), ids), title=spec["title"].strip())
        if "cell" in spec:
            workbook.check_shape(*workbook.cell_position(str(spec["cell"])))
            entry["cell"] = spec["cell"]
        else:
            printing.region(str(spec["range"]))
            entry["range"] = spec["range"].strip().upper()
        result.append(entry)
    return result


def address(row, col):
    label = ""
    while col > 0:
        col, digit = divmod(col - 1, 26)
        label = chr(65 + digit) + label
    return label + str(row)


def catalog(data, book):
    """The first worksheet may contain a query, even without a saved book."""
    refs = {}
    if data != [[""]]:
        refs["primary"] = dict(sheet=0, title="Prepared data", range="A1:" + address(len(data), len(data[0])))
    i = 0
    for sheet, tab in enumerate(book.get("sheets", [])):
        for block in tab["blocks"]:
            key = block.get("bindingId", f"linked-{i}")
            i += 1
            ref = refs[key] = dict(sheet=sheet, title=block["title"])
            if block.get("data"):
                r, c = workbook.cell_position(block["anchor"])
                ref["range"] = address(r+1, c) + ":" + address(r+len(block["data"]), c+len(block["data"][0])-1)
        for spec in tab.get("bindings", []):
            refs[spec["bindingId"]] = dict(sheet=sheet, **spec)
    return refs


def link(page, data, book, *, strict=False):
    """Refresh coordinates even after a table moves or a parameter changes its length."""
    layout = page.get("print", {})
    refs = catalog(data, book)
    for section in (*layout.get("sections", []), *layout.get("items", [])):
        if "bindingId" not in section:
            continue
        ref = refs.get(str(section["bindingId"]), {})
        field = "cell" if section.get("kind") == "field" else "range"
        if field not in ref:
            if strict:
                raise ValidationError("A report item lost its workbook link. Reassign or remove it in Design.")
            continue
        section.update(sheet=ref["sheet"], **{field: ref[field]})


def hidden(item, user):
    if user.pk == item.owner_id:
        return set()
    return {key for key, rule in item.visibility.items()
            if (user.pk in rule["users"]) != (rule["mode"] == "only")}


def rect(spec):
    if spec.get("range"):
        return printing.region(spec["range"])
    if spec.get("cell"):
        r, c = workbook.cell_position(spec["cell"])
        return r-1, c-1, r, c
    return 0, 0, 10001, workbook.MAX_COLUMNS


def redact(result, item, denied):
    """Remove protected data before evaluating formulas, serialization or printing."""
    if not denied:
        return
    regions = []
    removed = set(denied)
    if "primary" in denied:
        data = result["data"]
        regions.append((0, 0, 0, len(data), len(data[0])))
        result["data"] = [[""]]
    # Always include the author's positions, even when an existing personal view
    # has since removed the protected table or renamed an independent range.
    for index, tab in enumerate(item.book.get("sheets", [])):
        for spec in tab.get("bindings", []):
            if spec["bindingId"] in denied:
                regions.append((index, *rect(spec)))
    from .reporting import blocks
    for i, block in enumerate(blocks(item.book)):
        key = block.get("bindingId", f"linked-{i}")
        if key in denied:
            sheet = next(n for n,t in enumerate(item.book["sheets"]) if block in t["blocks"])
            row, col = workbook.cell_position(block["anchor"])
            rule = item.visibility[key]
            regions.append((sheet, row-1, col-1, row+rule.get("height", block.get("limit", 100)+1),
                            col-1+rule.get("width", workbook.MAX_COLUMNS)))
    book = result["book"]
    for index, tab in enumerate(book.get("sheets", [])):
        tab["blocks"] = [b for b in tab["blocks"] if not b.get("_hidden")]
        visible = []
        for spec in tab.get("bindings", []):
            if spec["bindingId"] in denied:
                regions.append((index, *rect(spec)))
            else:
                visible.append(spec)
        if "bindings" in tab:
            tab["bindings"] = visible

    def inside(sheet, r, c):
        return any(s == sheet and top <= r < bottom and left <= c < right
                   for s, top, left, bottom, right in regions)

    # A named range can include source cells as well as typed literals.
    if "primary" not in denied:
        for sheet, top, left, bottom, right in regions:
            if sheet:
                continue
            for row in result["data"][top:bottom]:
                for c in range(left, min(right, len(row))):
                    row[c] = None
    for sheet, state in enumerate([result["sheet"], *(t.get("sheet", {}) for t in book.get("sheets", [])[1:])]):
        for name in ("cells", "styles"):
            for key in list(state.get(name, {})):
                r, c = workbook.cell_position(key)
                if inside(sheet, r-1, c-1):
                    del state[name][key]

    def keep(obj):
        if "manual" in obj and obj.get("kind") == "table":
            return True
        if str(obj.get("bindingId")) in removed:
            return False
        if "sheet" not in obj:
            return True
        t, l, b, r = rect(obj)
        return not any(s == obj["sheet"] and top <= t < bottom and left <= l < right
                       for s, top, left, bottom, right in regions)

    layout = result["page"].get("print", {})
    for group in ("items", "sections"):
        if group in layout:
            layout[group] = [obj for obj in layout[group] if keep(obj)]
    if layout.get("layout") != "design" and not layout.get("sections"):
        if "primary" in denied or item.source.get("kind") == "dataset" and not any(blocks(book)):
            layout.update(layout="design", items=[])
            result["page"]["print"] = layout
