"""Resolve report references only against the current reader's workbook results."""
import json

from django.core.exceptions import ValidationError

from .workbook import cell_position

TOKEN = (r'|(?P<cell>=?\{\s*(?:(?P<scope>SHEET|DATASET)\s*\[\s*'
         r'(?P<caption>"(?:[^"\\\r\n]|\\.){1,512}")\s*\]\s*\.\s*)?'
         r'(?P<address>[A-Z]{1,2}[1-9][0-9]{0,4})\s*\})')


def sources(book):
    tabs = book.get("sheets") or [{"name": "Sheet1"}]
    return {"sheetNames": [sheet["name"] for sheet in tabs],
            "datasetRefs": [{"title": block["title"], "sheet": i}
                            for i, sheet in enumerate(tabs) for block in sheet.get("blocks", ())
                            if "error" not in block]}


def resolver(matrices, metadata):
    names = metadata.get("sheetNames", [])
    refs = metadata.get("datasetRefs", [])
    if (not isinstance(names, list) or len(names) > len(matrices)
            or not isinstance(refs, list) or len(refs) > 12):
        raise ValidationError("Check the workbook references.")
    lookup = {}

    def register(scope, title, index):
        if (not isinstance(title, str) or not 1 <= len(title) <= 120 or
                type(index) is not int or not 0 <= index < len(matrices)):
            raise ValidationError("Check the worksheet and table names.")
        key = (scope, title.casefold())
        lookup[key] = index if key not in lookup else None

    for i, name in enumerate(names):
        register("sheet", name, i)
    for block in refs:
        if not isinstance(block, dict):
            raise ValidationError("Check the linked table references.")
        register("dataset", block.get("title"), block.get("sheet"))

    def resolve(match):
        index = 0
        if match["scope"]:
            try:
                title = json.loads(match["caption"])
            except ValueError:
                return "#REF!"
            index = lookup.get((match["scope"].casefold(), title.casefold()))
        if index is None or index >= len(matrices):
            return "#REF!"
        try:
            row, col = cell_position(match["address"].upper())
        except ValidationError:
            return "#REF!"
        if row > 10001 or col > 100 or (row-1)*col > 100000:
            return "#REF!"
        grid = matrices[index]
        if row > len(grid) or col > len(grid[row-1]):
            return ""
        value = grid[row-1][col-1]
        return "" if value is None else str(value)
    return resolve
