"""Validate sparse workbook edits and export values or opt-in Excel formulas."""

from io import BytesIO
import json
import re

from django.core.exceptions import ValidationError


MAX_COLUMNS = 1000
MAX_DATA_CELLS = 100_000


def check_size(value, limit):
    if len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()) > limit:
        raise ValidationError("This report is too large. Reduce the number of rows or edits.")


def cell_position(address):
    match = re.fullmatch(r"([A-Z]{1,3})([1-9][0-9]{0,4})", address)
    if not match:
        raise ValidationError("Invalid cell address.")
    col = 0
    for letter in match[1]:
        col = col * 26 + ord(letter) - 64
    return int(match[2]), col


def check_shape(rows, cols):
    if not 1 <= rows <= 10001 or not 1 <= cols <= MAX_COLUMNS or (rows - 1) * cols > MAX_DATA_CELLS:
        raise ValidationError(
            f"Use up to 10,000 data rows, {MAX_COLUMNS:,} columns and {MAX_DATA_CELLS:,} data cells per sheet. "
            "For larger results, create a dataset and insert selected columns or browse rows in batches."
        )


def check_value(value):
    if (value is not None and not isinstance(value, (str, int, float))
            or isinstance(value, str) and len(value) > 32767
            or isinstance(value, (int, float)) and not -1e308 < value < 1e308):
        raise ValidationError("A workbook cell has an invalid or oversized value.")


def validate_sheet(sheet, data):
    if not isinstance(sheet, dict) or set(sheet) - {"cells", "styles"}:
        raise ValidationError("Invalid workbook.")
    check_size(sheet, 4 * 1024**2)
    rows, cols = len(data), len(data[0])
    for key in ("cells", "styles"):
        entries = sheet.get(key, {})
        if not isinstance(entries, dict):
            raise ValidationError("Invalid workbook edits.")
        for address, value in entries.items():
            row, col = cell_position(address)
            rows, cols = max(rows, row), max(cols, col)
            if key == "cells":
                check_value(value)
            elif not isinstance(value, dict) or any(
                    not isinstance(item, (str, int, float)) for item in value.values()):
                raise ValidationError("Invalid cell formatting.")
    check_shape(rows, cols)


def layout(payload, data):
    sheet, page = payload.get("sheet", {}), payload.get("page", {})
    validate_sheet(sheet, data)
    if (not isinstance(page, dict) or not isinstance(page.get("widgets", []), list)
            or len(page.get("widgets", [])) > 60
            or any(not isinstance(widget, dict) for widget in page.get("widgets", []))):
        raise ValidationError("Use a dashboard with up to 60 widgets.")
    check_size(page, 4 * 1024**2)  # Includes bounded, embedded report images.
    return sheet, page


def changes(original, modified):
    delta = {}
    for key in ("cells", "styles"):
        old, new = original.get(key, {}), modified.get(key, {})
        delta[key] = {a: new.get(a) for a in old.keys() | new.keys() if old.get(a) != new.get(a)}
    return delta


def overlay(original, delta):
    result = {}
    for key in ("cells", "styles"):
        entries = result[key] = original.get(key, {}).copy()
        for address, value in delta.get(key, {}).items():
            if value is None:
                entries.pop(address, None)
            else:
                entries[address] = value
    return result


def excel_format(style, header):
    props = {}
    if header and not style.get("plain"):
        props.update(bold=True, font_color="#FFFFFF", bg_color="#285675")
    for key in ("bold", "italic", "underline"):
        if key in style:
            props[key] = bool(style[key])
    for key, prop in (("color", "font_color"), ("fill", "bg_color")):
        if re.fullmatch("#[0-9a-fA-F]{6}", str(style.get(key, ""))):
            props[prop] = style[key]
    if style.get("align") in ("left", "center", "right"):
        props["align"] = style["align"]
    if style.get("font") in ("Calibri", "Arial", "Georgia", "Segoe UI"):
        props["font_name"] = style["font"]
    if style.get("size") in (10, 11, 12, 14, 16):
        props["font_size"] = style["size"]
    formats = {"number": "#,##0.00", "percent": "0.00%", "currency": '"₹"#,##0.00'}
    if style.get("format") in formats:
        props["num_format"] = formats[style["format"]]
    return props


def sheet_name(name, seen):
    if (not isinstance(name, str) or not 1 <= len(name.strip()) <= 31 or len(name) > 31
            or re.search(r"[\x00-\x1f\\/*?:\[\]]", name) or name.startswith("'") or name.endswith("'")
            or name.casefold() in seen or name.casefold() in {"__proto__", "prototype", "constructor"}):
        raise ValidationError("Enter unique, valid worksheet names with up to 31 characters.")
    seen.add(name.casefold())
    return name


def excel(values, styles, sheets=None, *, with_formulas=False):
    # Only an explicit, validated formula map can override literal cell output.
    try:
        import xlsxwriter
        from xlsxwriter.utility import xl_rowcol_to_cell
    except ImportError:
        raise ValidationError("Install requirements-etl.txt to download Excel workbooks.")
    if sheets is None and with_formulas:
        raise ValidationError("Reopen the workbook to export formulas.")
    if sheets is None:
        sheets = [{"name": "Report", "values": values, "styles": styles}]
    if not isinstance(sheets, list) or not 1 <= len(sheets) <= 12:
        raise ValidationError("Choose between 1 and 12 worksheets.")
    output, seen, formats = BytesIO(), set(), {}
    for tab in sheets:
        if not isinstance(tab, dict):
            raise ValidationError("Invalid worksheet.")
        sheet_name(tab.get("name"), seen)
    with xlsxwriter.Workbook(output, {"strings_to_formulas": False, "strings_to_urls": False,
                                     "constant_memory": True}) as book:
        book.set_calc_mode("auto")
        for tab in sheets:
            name = tab["name"]
            values, styles = tab.get("values"), tab.get("styles", {})
            if not isinstance(values, list) or not values or not isinstance(values[0], list):
                raise ValidationError("The workbook has no data.")
            validate_sheet({"styles": styles}, values)
            width = len(values[0])
            if any(not isinstance(items, list) or len(items) != width for items in values):
                raise ValidationError("The workbook has inconsistent columns.")
            formulas = {}
            if with_formulas:
                from .excel_formulas import prepare
                try:
                    formulas = prepare(tab, seen)
                except ImportError:
                    raise ValidationError("Install requirements-etl.txt to export Excel formulas.") from None
            sheet = book.add_worksheet(name)
            sheet.freeze_panes(1, 0)
            widths = [12] * width
            for row, items in enumerate(values):
                for col, value in enumerate(items):
                    check_value(value)
                    address = xl_rowcol_to_cell(row, col)
                    style = styles.get(address, {})
                    fmt = None
                    if style or row == 0:
                        props = excel_format(style, row == 0)
                        key = tuple(props.items())
                        if key not in formats:
                            if len(formats) >= 4096:
                                raise ValidationError("Reduce the number of different cell styles before exporting.")
                            formats[key] = book.add_format(props)
                        fmt = formats[key]
                    widths[col] = min(60, max(widths[col], len(str(value)) + 3))
                    if address in formulas:
                        formula, end, classic = formulas[address]
                        cached = "" if value is None else value
                        if classic:
                            sheet.write_array_formula(row, col, row, col, formula, fmt, cached)
                        elif end:
                            sheet.write_dynamic_array_formula(row, col, *end, formula, fmt, cached)
                        else:
                            sheet.write_formula(row, col, formula, fmt, cached)
                    elif isinstance(value, str):
                        sheet.write_string(row, col, value, fmt)
                    else:
                        sheet.write(row, col, value, fmt)
            for col, size in enumerate(widths):
                sheet.set_column(col, col, size)
    return output.getvalue()
