"""Compile the worksheet templates in static/bi-books.js for pre-spill Excel."""

from dataclasses import dataclass
import re

from .workbook import MAX_COLUMNS


# The caller checks every input and output formula against the workbook.
# Match only the shapes emitted by summarySheet(), including quoted tab names.
_RANGE = r"(?:[\w.]+|'(?:[^'\\/*?:\[\]]|'')+')![A-Z]{1,3}[1-9]\d{0,4}:[A-Z]{1,3}[1-9]\d{0,4}"
_PRESENT = rf'\({_RANGE}<>""\)'
_MEMBER = re.compile(
    rf'FILTER\((IF\(({_RANGE})="","(\(+blank\)+)",\2\)),({_PRESENT}(?:\+{_PRESENT})*)\)'
)
_FIELD = re.compile(rf'\(({_RANGE})<>""\)')
_REDUCER = re.compile(rf'(ROWS|SUM|AVERAGE|MIN|MAX)\(FILTER\(({_RANGE}),')


def _col(index):
    from xlsxwriter.utility import xl_col_to_name
    return xl_col_to_name(index)


@dataclass(frozen=True)
class _Axis:
    unique: str
    keys: tuple
    fields: tuple
    present: str
    blank: str
    size: int
    offset: int  # zero for row keys, first pivot column (zero-based) otherwise
    header: str
    source_rows: int

    def unseen(self, count):
        """One flag per source row. Compare whole tuples, including literal * and ?."""
        filled = f"({self.present}>0)"
        if not count:
            return filled
        if self.offset:
            prior = f"{_col(self.offset)}1:{_col(self.offset + count - 1)}1"
            matches = f"--({self.keys[0]}={prior})"
            ones = f"TRANSPOSE(COLUMN({prior}))^0"
        else:
            matches = "--" + "*".join(
                f"({key}=TRANSPOSE({_col(i)}2:{_col(i)}{count + 1}))"
                for i, key in enumerate(self.keys)
            )
            ones = f"ROW(A2:A{count + 1})^0"
        # Each matrix column represents a previous group. Summing across
        # columns leaves zero only for records that have yet to be displayed.
        return f"{filled}*(MMULT({matches},{ones})=0)"

    def labels(self):
        for n in range(self.size):
            first = f"MATCH(1,--{self.unseen(n)},0)"
            for i, key in enumerate(self.keys):
                address = f"{_col(self.offset + n)}1" if self.offset else f"{_col(i)}{n + 2}"
                yield address, (f'=IFERROR(INDEX({key},{first}),"")', True)


def _axis(source, offset=0):
    from xlsxwriter.utility import xl_cell_to_rowcol

    suffix = re.search(r',([1-9]\d{0,3}),[1-9]\d{0,2}\)\)?\Z', source)
    if not suffix:
        return None
    size = int(suffix[1])
    parts = list(_MEMBER.finditer(source))
    if not parts or len(parts) >= MAX_COLUMNS or offset and len(parts) != 1:
        return None
    items = ",".join(part[0] for part in parts)
    unique = "UNIQUE(" + (f"HSTACK({items})" if len(parts) > 1 else items) + ")"
    anchor = f"ARRAY_CONSTRAIN({unique},{size},{len(parts)})"
    if source != "=" + (f"TRANSPOSE({anchor})" if offset else anchor):
        return None
    blank, present = parts[0][3], parts[0][4]
    fields = tuple(_FIELD.findall(present))
    keys = tuple(p[1] for p in parts)
    if (len(set(keys)) != len(keys) or blank.count("(") != blank.count(")") or
            any(p[2] not in fields or p[3] != blank or p[4] != present for p in parts)):
        return None

    # A summary is always drawn from one rectangular selection below a header.
    sheet, span = fields[0].rsplit("!", 1)
    first, last = span.split(":")
    top, left = xl_cell_to_rowcol(first)
    bottom, _ = xl_cell_to_rowcol(last)
    source_rows = bottom - top + 1
    if top < 1 or bottom > 10000 or left + len(fields) > MAX_COLUMNS or size > source_rows:
        return None
    for i, field in enumerate(fields):
        col = _col(left + i)
        if field != f"{sheet}!{col}{top + 1}:{col}{bottom + 1}":
            return None
    header = parts[0][2].split(":")[0].rstrip("0123456789") + str(top)
    return _Axis(unique, keys, fields, present, blank, size, offset, header, source_rows)


def _aggregate(source, rows, pivot, row, col):
    reducer = _REDUCER.search(source)
    if not reducer or reducer[2] not in rows.fields:
        return None
    method, measure = reducer.groups()
    missing = [f'A{row}=""']
    tests = [f"{key}={_col(i)}{row}" for i, key in enumerate(rows.keys)]
    if pivot:
        missing.append(f'{_col(col)}1=""')
        tests.append(f"{pivot.keys[0]}={_col(col)}1")
    if method != "ROWS":
        tests.append(f"ISNUMBER({measure})")
    guard = f'IF(OR({",".join(missing)}),"",'
    original = f'{method}(FILTER({measure},{rows.present},{",".join(tests)}))'
    fallback = "0" if method in ("ROWS", "SUM") else '""'
    if source != f"={guard}IFNA({original},{fallback}))":
        return None

    mask = f"({rows.present}>0)" + "".join(f"*({test})" for test in tests)
    selected = f"IF({mask},{measure})"
    if method == "ROWS":
        result = f"SUM({mask})"
    elif method in ("MIN", "MAX"):
        # Unlike MIN/MAX, rank 1 gives an error on an empty numeric set.
        rank = "SMALL" if method == "MIN" else "LARGE"
        result = f'IFERROR({rank}({selected},1),"")'
    elif method == "AVERAGE":
        result = f'IFERROR(AVERAGE({selected}),"")'
    else:
        result = f"SUM({selected})"
    return f"={guard}{result})", True


def translate(formulas, values):
    """Return replacements, including individual CSE formulas for spilled labels."""
    rows = _axis(formulas.get("A2", ""))
    if not rows:
        return {}
    start = len(rows.keys)
    first = f"{_col(start)}1"
    pivot = _axis(formulas.get(first, ""), start)
    if pivot and (pivot.present != rows.present or pivot.blank != rows.blank or pivot.keys[0] in rows.keys):
        return {}
    width = pivot.size if pivot else 1
    # Match summaryPlan()'s limits before expanding one anchor into many cells.
    count = rows.size * width
    if (count > 1000 or start + width > MAX_COLUMNS or
            count * rows.source_rows * (len(rows.fields) + start + 2) > 1500000 or
            rows.size >= len(values) or start + width > len(values[0])):
        return {}

    axes = [rows, pivot] if pivot else [rows]
    overflow = ",".join(f"ROWS({a.unique})>{a.size}" for a in axes)
    if formulas.get("A1") != f'=IF(OR({overflow}),"Rebuild groups",{rows.header})':
        return {}
    overflow = ",".join(f"SUM({a.unseen(a.size)})>0" for a in axes)
    replacements = {"A1": (f'=IF(OR({overflow}),"Rebuild groups",{rows.header})', True)}
    for axis in axes:
        for address, replacement in axis.labels():
            if address in formulas and address not in ("A2", first):
                return {}  # Never overwrite an independent formula in the spill area.
            replacements[address] = replacement
    for row in range(2, rows.size + 2):
        for col in range(start, start + width):
            address = f"{_col(col)}{row}"
            result = _aggregate(formulas.get(address, ""), rows, pivot, row, col)
            if result:
                replacements[address] = result
    return replacements
