"""Small author-entered tables live in the report, independent of workbook cells."""

from django.core.exceptions import ValidationError

from .workbook import check_value

MAX_ROWS = 100
MAX_COLUMNS = 24


def validate(spec):
    data = spec["manual"]
    if (spec.get("kind") != "table" or spec.get("sheet") != 0 or spec.get("range") or "bindingId" in spec
            or not isinstance(data, dict) or set(data) != {"headers", "rows"}):
        raise ValidationError("Choose either a manual table or a workbook source.")
    headers, rows = data["headers"], data["rows"]
    if (not isinstance(headers, list) or not 1 <= len(headers) <= MAX_COLUMNS
            or any(not isinstance(value, str) or len(value) > 120 for value in headers)):
        raise ValidationError("Use 1–24 headings of up to 120 characters each.")
    if not isinstance(rows, list) or not 1 <= len(rows) <= MAX_ROWS:
        raise ValidationError("Use 1–100 rows in a manual table.")
    for row in rows:
        if not isinstance(row, list) or len(row) != len(headers):
            raise ValidationError("Each row needs one cell for every manual table column.")
        for value in row:
            if (type(value) not in (str, int, float) or
                    isinstance(value, str) and len(value) > 512):
                raise ValidationError("Use numbers or up to 512 characters per manual table cell.")
            check_value(value)


def values(data, tokens):
    # Retain deliberately empty rows, columns and headings. Only author-entered
    # cells can contain report expressions. Never interpolate workbook values.
    def fill(value):
        return tokens(value) if tokens and isinstance(value, str) else value
    return ([fill(value) for value in data["headers"]],
            [[fill(value) for value in row] for row in data["rows"]])
