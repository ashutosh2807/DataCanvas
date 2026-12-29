"""Validated, declarative report formatting shared by PDF and daily Excel output."""
from decimal import Decimal
import re

from django.core.exceptions import ValidationError

_COLORS = {"headerBg", "headerColor", "stripeBg", "bodyColor", "borderColor"}
_ALIGN = ("auto", "left", "right", "center", "justify")
_CELL_KEYS = {"bg", "color", "font", "size", "align", "valign", "bold", "italic", "underline"}
_BANDS = {"titleStyle", "headerStyle", "bodyStyle", "totalStyle"}
_BORDERS = ("none", "outside", "rows", "columns", "all", "header")
_LAYOUT = {"striped", "headerPadding", "bodyPadding", "borderMode", "borderStyle", "borderWidth",
           "groups", "widths"}
_COLUMN = r"(?:0|[1-9][0-9]?)"
_ROW = r"(?:0|[1-9][0-9]{0,3}|10000)"
_TARGETS = {
    "columns": (re.compile(_COLUMN), 100),
    "rows": (re.compile(_ROW), 10001),
    "cells": (re.compile(_ROW + ":" + _COLUMN), 10000),
}
_OPS = ("gt", "lt", "gte", "lte", "eq", "ne", "contains", "empty", "between")
_NUMBER = re.compile(r"[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d{1,3})?", re.ASCII)


def _number(text):
    return Decimal(text) if len(text) <= 256 and _NUMBER.fullmatch(text) else None


def _color(value):
    return isinstance(value, str) and re.fullmatch(r"#[0-9A-Fa-f]{6}", value)


def _short(text):
    return isinstance(text, str) and len(text) <= 120


def _validate_format(props):
    if (not isinstance(props, dict) or props.keys() - _CELL_KEYS
            or any(not _color(props[k]) for k in ("bg", "color") if k in props)
            or any(type(props.get(k, False)) is not bool for k in ("bold", "italic", "underline"))
            or type(props.get("size", 10)) is not int or not 6 <= props.get("size", 10) <= 48
            or props.get("font", "sans") not in ("sans", "serif", "mono")
            or props.get("valign", "top") not in ("top", "middle", "bottom")
            or props.get("align", "auto") not in _ALIGN):
        raise ValidationError("Check the cell colors, font, size and alignment.")


def validate(style):
    allowed = _COLORS | _BANDS | _LAYOUT | {"align", "labels", "rules"} | _TARGETS.keys()
    if (not isinstance(style, dict) or style.keys() - allowed
            or any(not _color(style[k]) for k in _COLORS.intersection(style))
            or style.get("align", "auto") not in _ALIGN):
        raise ValidationError("Check the table colors and alignment.")
    for key in _BANDS.intersection(style):
        _validate_format(style[key])
    if (type(style.get("striped", True)) is not bool
            or any(type(style.get(k, 0)) is not int or not 0 <= style.get(k, 0) <= 20
                   for k in ("headerPadding", "bodyPadding"))
            or style.get("borderMode", "rows") not in _BORDERS
            or style.get("borderStyle", "solid") not in ("solid", "dashed", "dotted", "double")
            or type(style.get("borderWidth", 1)) not in (int, float)
            or not .5 <= style.get("borderWidth", 1) <= 4):
        raise ValidationError("Check the table borders and row spacing.")
    for target, (pattern, limit) in _TARGETS.items():
        mapping = style.get(target, {})
        if not isinstance(mapping, dict) or len(mapping) > limit:
            raise ValidationError(f"Use up to {limit:,} formatted {target} per table.")
        for key, props in mapping.items():
            if not isinstance(key, str) or not pattern.fullmatch(key):
                raise ValidationError("Check the table row and column selected for formatting.")
            _validate_format(props)
    labels = style.get("labels", {})
    if not isinstance(labels, dict) or len(labels) > 100 or any(
        not isinstance(k, str) or not re.fullmatch(r"0|[1-9][0-9]?", k) or not _short(v)
        for k, v in labels.items()
    ):
        raise ValidationError("Use up to 120 characters for each column heading.")
    widths = style.get("widths", [])
    if (not isinstance(widths, list) or len(widths) > 100
            or any(type(n) not in (int, float) or not 1 <= n <= 1000 for n in widths)):
        raise ValidationError("Use a relative width from 1 to 1,000 for each column.")
    groups = style.get("groups", [])
    if not isinstance(groups, list) or len(groups) > 100:
        raise ValidationError("Use up to 100 column groups per table.")
    occupied = set()
    for group in groups:
        if (not isinstance(group, dict) or group.keys() != {"label", "start", "span"}
                or not _short(group["label"]) or not group["label"].strip()
                or type(group["start"]) is not int or type(group["span"]) is not int
                or group["start"] < 0 or group["span"] < 1 or group["start"] + group["span"] > 100):
            raise ValidationError("Give each column group a heading of up to 120 characters and a valid span.")
        columns = range(group["start"], group["start"] + group["span"])
        if not occupied.isdisjoint(columns):
            raise ValidationError("Column groups cannot overlap.")
        occupied.update(columns)
    rules = style.get("rules", [])
    if not isinstance(rules, list) or len(rules) > 20:
        raise ValidationError("Use up to 20 formatting rules per table.")
    for rule in rules:
        if (not isinstance(rule, dict)
                or rule.keys() - {"column", "op", "value", "value2", "target", "bg", "color", "bold"}
                or type(rule.get("column")) is not int or not 0 <= rule["column"] < 100
                or rule.get("op") not in _OPS or rule.get("target") not in ("row", "cell")
                or not _short(rule.get("value", "")) or not _short(rule.get("value2", ""))
                or not _color(rule.get("color")) or not _color(rule.get("bg"))
                or type(rule.get("bold", False)) is not bool):
            raise ValidationError("Check the column, condition and colors of each formatting rule.")
        if rule["op"] in ("gt", "lt", "gte", "lte", "between"):
            low = _number(rule.get("value", "").strip())
            high = _number(rule.get("value2", "").strip()) if rule["op"] == "between" else low
            if low is None or high is None or high < low:
                raise ValidationError("Enter numeric limits in increasing order for this rule.")


def headings(labels, style, offset=0):
    aliases = style.get("labels", {})
    return [aliases.get(str(i - offset), "").strip() or name for i, name in enumerate(labels)]


def grouped_headings(style, count, offset=0):
    """Return (label, exclusive end column) pairs, merging consecutive gaps.

    Like aliases, groups refer to source columns before a period's REP-DATE.
    Rebinding to fewer columns hides complete groups that no longer fit.
    """
    cells = []
    cursor = 0
    for group in sorted(style.get("groups", ()), key=lambda entry: entry["start"]):
        start = offset + group["start"]
        end = start + group["span"]
        if end > count:
            break
        if cursor < start:
            cells.append(("", start))
        cells.append((group["label"].strip(), end))
        cursor = end
    if cells and cursor < count:
        cells.append(("", count))
    return cells


def _match(value, rule):
    text = "" if value is None else str(value).strip()
    op = rule["op"]
    if op == "empty":
        return not text
    target = rule.get("value", "").strip()
    if op == "contains":
        return target.lower() in text.lower()
    left, right = _number(text), _number(target)
    if op in ("eq", "ne"):
        same = left == right if left is not None and right is not None else text.lower() == target.lower()
        return same == (op == "eq")
    if left is None or right is None:
        return False
    if op == "between":
        return right <= left <= _number(rule["value2"].strip())
    return {"gt": left > right, "gte": left >= right, "lt": left < right, "lte": left <= right}[op]


def matches(values, style, offset=0):
    """The first matching rule for each cell wins. REP-DATE shifts all source columns by one."""
    cells = {}
    for rule in style.get("rules", ()):
        index = rule["column"] + offset
        if index < len(values) and _match(values[index], rule):
            if rule["target"] == "row":
                for col in range(len(values)):
                    cells.setdefault(col, rule)
                break
            cells.setdefault(index, rule)
    return cells


class Formats:
    """Sparse positional formats on visible output rows. Row 0 is the repeated header."""

    def __init__(self, style, offset=0):
        self.style = style
        self.offset = offset
        self.columns = {int(c) + offset: prop for c, prop in style.get("columns", {}).items()}
        self.rows = {int(r): prop for r, prop in style.get("rows", {}).items()}
        self.cells = {}
        for key, props in style.get("cells", {}).items():
            row, col = map(int, key.split(":"))
            self.cells.setdefault(row, {})[col + offset] = props

    def for_row(self, number, values):
        """Return formats by physical column, from broadest to most specific.

        Conditional colors take precedence over static fills. Generated totals
        (number=None) inherit columns but never a data row's color or rules.
        """
        row_style = self.rows.get(number)
        cells = self.cells.get(number)
        marks = matches(values, self.style, self.offset) if number and self.style.get("rules") else None
        if not (row_style or cells or marks):
            return self.columns
        if row_style:
            result = {col: {**self.columns.get(col, {}), **row_style} for col in range(len(values))}
        else:
            result = self.columns.copy()
        for overrides in (cells, marks):
            if overrides:
                for col, props in overrides.items():
                    result[col] = {**result.get(col, {}), **props}
        return result
