"""Typed report parameters shared by Oracle, prepared rows and linked datasets."""

from datetime import date, datetime
from decimal import Decimal, InvalidOperation
import re

from django.core.exceptions import ValidationError

from data_desk.exporting import _bind_name


MAX_MAPPINGS = 64
_MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split()
_CLOCK = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}(?::[0-9]{2})?")
_NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?")


def _name(key):
    try:
        return _bind_name(key)
    except ValueError as error:
        raise ValidationError(str(error)) from None


def timestamp(value):
    """Browser datetime-local values are Oracle wall-clock times, with no UTC shift."""
    if not isinstance(value, str) or not _CLOCK.fullmatch(value):
        raise ValueError("Expected a local date and time.")
    return datetime.fromisoformat(value)


def _value(name, kind, raw):
    """Use canonical JSON strings to preserve Oracle numeric precision and text IDs."""
    if kind == "text":
        if isinstance(raw, str) and len(raw) <= 4000 and "\0" not in raw:
            try:
                raw.encode("utf-8")
                return raw
            except UnicodeError:
                pass
        raise ValidationError(f"Enter text up to 4,000 characters for :{name}.")
    if kind == "number":
        if type(raw) in (str, int, float):
            text = str(raw).strip()
            if len(text) <= 200 and _NUMBER.fullmatch(text):
                try:
                    number = Decimal(text)
                    if not number:
                        return "0"
                    if -130 <= number.adjusted() <= 125:
                        result = format(number, "f")
                        if "." in result:
                            result = result.rstrip("0").rstrip(".")
                        if len(result.lstrip("-").replace(".", "").strip("0")) <= 38:
                            return result
                except InvalidOperation:
                    pass
        raise ValidationError(f"Enter an Oracle number with at most 38 significant digits for :{name}.")
    if kind == "date":
        if isinstance(raw, str) and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", raw):
            try:
                return date.fromisoformat(raw).isoformat()
            except ValueError:
                pass
        raise ValidationError(f"Enter a valid date (YYYY-MM-DD) for :{name}.")
    if kind == "datetime":
        try:
            return timestamp(raw).isoformat()
        except ValueError:
            raise ValidationError(f"Enter a valid local date and time for :{name}.") from None
    raise ValidationError(f"Choose text, number, date or datetime for :{name}.")


def _column(columns, label):
    for name in columns:
        if name and name.casefold() == label.casefold():
            return name
    raise ValidationError("Choose an existing source column for the report parameter.")


def validate(source, columns, book):
    """Validate author-defined mappings. Dataset headings are checked on authorized read."""
    specs = source.get("parameters", [])
    if not isinstance(specs, list) or len(specs) > MAX_MAPPINGS:
        raise ValidationError(f"Use up to {MAX_MAPPINGS} report parameter mappings.")
    if not specs:
        return []
    blocks = sum(len(sheet.get("blocks", [])) for sheet in book.get("sheets", []))
    sql_names = None
    normalized, definitions, targets = [], {}, set()
    aliases = {}
    for spec in specs:
        if not isinstance(spec, dict) or spec.keys() - {"name", "type", "default", "column", "block", "alias"}:
            raise ValidationError("Check the report parameter settings.")
        name, kind = _name(spec.get("name")), spec.get("type")
        alias = spec.get("alias", "")
        if (not isinstance(alias, str) or len(alias.strip()) > 80
                or any(ord(c) < 32 or 0xD800 <= ord(c) <= 0xDFFF for c in alias)):
            raise ValidationError(f"Enter a single line of up to 80 characters for the display name of :{name}.")
        alias = alias.strip()
        if alias and aliases.setdefault(name, alias) != alias:
            raise ValidationError(f"Use the same display name everywhere for :{name}.")
        default = _value(name, kind, spec.get("default"))
        if definitions.setdefault(name, (kind, default)) != (kind, default):
            raise ValidationError(f"Use the same type and default everywhere for :{name}.")
        row = {"name": name, "type": kind, "default": default}
        column, block = spec.get("column", ""), spec.get("block", "")
        if (not isinstance(column, str) or len(column) > 256 or "\x00" in column
                or any(0xD800 <= ord(c) <= 0xDFFF for c in column)
                or not isinstance(block, str)):
            raise ValidationError("Choose a column and a table for the report parameter.")
        if block:
            if not column.strip() or block not in {str(i) for i in range(blocks)}:
                raise ValidationError("Choose an existing linked table and column.")
            row.update(block=block, column=column)
        elif column:
            row["column"] = _column(columns, column)
        else:
            if sql_names is None:
                from .ingest import detect_binds
                sql_names = detect_binds(source.get("sql")) if source.get("kind") == "oracle" else []
            if name not in sql_names:
                raise ValidationError(f"The SQL does not use :{name}. Choose a source column instead.")
        target = (block, column.casefold()) if column else ("sql", name)
        if target in targets:
            raise ValidationError("Map each SQL variable or source column only once.")
        targets.add(target)
        normalized.append(row)
    for row in normalized:
        if row["name"] in aliases:
            row["alias"] = aliases[row["name"]]
    return normalized


def resolve(specs, overrides=None):
    """Only values may change when a reader runs a published report."""
    if overrides is None:
        overrides = {}
    if not isinstance(overrides, dict) or len(overrides) > MAX_MAPPINGS:
        raise ValidationError("Provide report parameter values by name.")
    definitions = {s["name"]: s for s in specs}
    result = {key: spec["default"] for key, spec in definitions.items()}
    seen = set()
    for key, raw in overrides.items():
        name = _name(key)
        if name not in definitions or name in seen:
            raise ValidationError("Supply each configured report parameter at most once.")
        seen.add(name)
        result[name] = _value(name, definitions[name]["type"], raw)
    return result


def display(specs, values):
    labels = {}
    for spec in specs:
        name, kind = spec["name"], spec["type"]
        value = values[name]
        if kind in ("date", "datetime"):
            value = f"{value[8:10]}-{value[5:7]}-{value[:4]}" + (" " + value[11:] if kind == "datetime" else "")
        labels[name] = value
    return labels


def bound_source(source, specs, values):
    """Override only declared SQL binds, leaving the statement and static binds intact."""
    if source.get("kind") != "oracle":
        return source
    stored = source.get("binds", {})
    if not isinstance(stored, dict):
        raise ValidationError("Supply a dictionary of SQL binds.")
    binds = {_name(key): value for key, value in stored.items()}
    if len(binds) != len(stored):
        raise ValidationError("Use each bind name once.")
    for spec in specs:
        if "column" not in spec:
            name, kind = spec["name"], spec["type"]
            value = values[name]
            binds[name] = value if kind == "text" else {"type": kind, "value": value}
    return {**source, "binds": binds}


def _dates(value):
    year, month, day = value.split("-")
    mon = _MONTHS[int(month) - 1]
    return value, f"{day}-{month}-{year}", f"{day}/{month}/{year}", f"{day} {mon} {year}", f"{day}-{mon}-{year}"


def _times(value):
    options = (value, value.replace("T", " "))
    if value.endswith(":00"):
        options += tuple(item[:-3] for item in options)
    if value.endswith("T00:00:00"):
        options += (value[:10],)
    return options


def _match(kind, value):
    if kind == "date":
        options = _dates(value)
        def same_day(cell):
            if not isinstance(cell, str):
                return False
            if cell.upper() in options:
                return True
            if cell[:10] != value or cell[10:11] not in ("T", " "):
                return False
            try:
                datetime.fromisoformat(cell)
                return True
            except ValueError:
                return False
        return same_day
    if kind == "datetime":
        options = _times(value)
        return lambda cell: cell in options
    if kind == "number":
        number = Decimal(value)
        return lambda cell: cell == value or type(cell) in (float, int) and Decimal(str(cell)) == number
    return lambda cell: cell is not None and str(cell) == value


def filter_rows(matrix, specs, values):
    predicates = [
        (matrix[0].index(_column(matrix[0], s["column"])), _match(s["type"], values[s["name"]]))
        for s in specs if "column" in s and "block" not in s
    ]
    if not predicates:
        return matrix
    return [matrix[0], *(row for row in matrix[1:] if all(test(row[i]) for i, test in predicates))]


def bind_block(query, index, specs, values):
    """Add predicates to the ephemeral read, never to the saved book or grants."""
    extra = [
        {"column": s["column"], "op": "parameter", "type": s["type"], "value": values[s["name"]]}
        for s in specs if s.get("block") == str(index)
    ]
    if not extra:
        return query
    filters = query.get("filters", [])
    if not isinstance(filters, list):
        raise ValidationError("Check the linked table filters.")
    return {**query, "filters": [*filters, *extra]}


def dataset_condition(names, predicate, args):
    """Filter on disk before aggregation and paging. No per-row Python callbacks."""
    label = predicate.get("column")
    if not isinstance(label, str):
        raise ValidationError("Choose a dataset column.")
    field = "c" + str(names.index(_column(names, label)))
    kind = predicate.get("type")
    value = _value(label, kind, predicate.get("value"))
    if kind in ("date", "datetime"):
        choices = _dates(value) if kind == "date" else _times(value)
        args.extend(choices)
        placeholders = ",".join("?" for _ in choices)
        if kind == "date":
            args.append(value)
            return (f"(upper({field}) IN ({placeholders}) OR "
                    f"(substr({field},1,10)=? AND substr({field},11,1) IN ('T',' ') "
                    f"AND time({field}) IS NOT NULL))")
        return f"{field} IN ({placeholders})"
    args.append(value)
    if kind == "number":
        number = Decimal(value)
        if number == int(number) and -2**63 <= number < 2**63:
            args.append(int(number))
        elif Decimal(str(float(number))) == number:
            args.append(float(number))
        else:
            return f"{field} IS ?"
        return f"({field} IS ? OR {field} IS ?)"
    return f"CAST({field} AS TEXT) IS ?"
