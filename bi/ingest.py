"""Read one bounded Oracle report and apply repeatable cleaning rules in memory."""

import json
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from time import monotonic

from django.core.exceptions import ValidationError

from data_desk.exporting import _bind_name, _distinct_headers, _excel_cell, _plan_runs, _report_sql
from data_desk.jobs import TransferError, allowed_report_profiles, require_report_profile
from etl.oracle import OracleConfigurationError, OracleOperationError, open_oracle, oracle_profiles
from organization.access import can_manage
from organization.models import Section

from .parameters import timestamp
from .workbook import check_shape, check_value


MAX_BYTES = 4 * 1024 ** 2
QUERY_SECONDS = 30


def available_profiles(user):
    """Only Data Desk administrators can use shared Oracle credentials."""
    if not can_manage(user, Section.FLOW):
        return []
    try:
        names = oracle_profiles()
    except OracleConfigurationError:
        return []
    allowed = allowed_report_profiles()
    return [{"id": name, "name": name} for name in sorted(names, key=str.casefold)
            if allowed is None or name in allowed]


def _statement(sql):
    if isinstance(sql, str) and "\x00" in sql:
        raise ValidationError("Remove null characters from the query.")
    try:
        if isinstance(sql, str):
            sql.encode("utf-8")
        return _report_sql(sql)
    except UnicodeError:
        raise ValidationError("Use valid Unicode text in the query.") from None
    except ValueError as error:
        raise ValidationError(str(error)) from None


def detect_binds(sql):
    return sorted(_statement(sql)[1])


def validate_source(source):
    """Validate offline. Return the executable SQL and native Oracle bind values."""
    if (not isinstance(source, dict) or not isinstance(source.get("profile"), str)
            or not source["profile"].strip() or len(source["profile"]) > 64):
        raise ValidationError("Choose an Oracle reporting connection.")
    sql, names = _statement(source.get("sql"))
    try:
        # Only fixed binds can enter this path. A report always executes once.
        # Data Desk validates the complete set of names. Datetime is an
        # additional BI type, represented as a native datetime for Oracle.
        binds = source.get("binds", {})
        if not isinstance(binds, dict):
            raise ValueError("Supply a dictionary of SQL binds.")
        fixed, times = {}, {}
        for key, spec in binds.items():
            if isinstance(spec, dict) and spec.keys() == {"type", "value"} and spec["type"] == "datetime":
                times[_bind_name(key)] = timestamp(spec["value"])
                fixed[key] = spec["value"]
            else:
                fixed[key] = spec
        runs, _, _ = _plan_runs({"binds": fixed}, names)
        _, parameters = runs[0]
        parameters.update(times)
        for value in parameters.values():
            if isinstance(value, str):
                value.encode("utf-8")
    except UnicodeError:
        raise ValidationError("Use valid Unicode text in bind values.") from None
    except ValueError as error:
        raise ValidationError(str(error)) from None
    return sql, parameters


def _matrix(headers, rows):
    """Check size as rows arrive, including JSON brackets, commas and escaping."""
    check_shape(1, len(headers))
    for value in headers:
        check_value(value)
    names = _distinct_headers(
        (str(value).strip() if value is not None else "") or f"Column {i}"
        for i, value in enumerate(headers, 1)
    )
    result = []
    size = 2

    def append(row):
        nonlocal size
        for cell in row:
            check_value(cell)
        try:
            size += len(json.dumps(row, separators=(",", ":"), ensure_ascii=False).encode()) + bool(result)
        except UnicodeError:
            raise ValidationError("The report contains invalid Unicode text.") from None
        if size > MAX_BYTES:
            raise ValidationError("The report exceeds 4 MiB. Select fewer rows or columns.")
        result.append(row)

    append(names)
    for index, row in enumerate(rows, 2):
        check_shape(index, len(headers))
        if not isinstance(row, list) or len(row) != len(headers):
            raise ValidationError(f"Report row {index} must have {len(headers)} cells.")
        append(row.copy())
    return result


def normalize(matrix):
    if not isinstance(matrix, list) or not matrix or not isinstance(matrix[0], list):
        raise ValidationError("Start the report with a row of column headings.")
    check_shape(len(matrix), len(matrix[0]))
    return _matrix(matrix[0], matrix[1:])


def _fetch(session, sql, parameters):
    connection = session.connection
    deadline = monotonic() + QUERY_SECONDS

    def limit_call():
        remaining = int((deadline - monotonic()) * 1000)
        if remaining <= 0:
            raise ValidationError("The report timed out. Narrow the query and try again.")
        connection.call_timeout = min(remaining, session.profile.call_timeout_ms)

    def value(cell):
        if hasattr(cell, "read"):
            # Never dereference BFILEs or materialize an unbounded LOB.
            if cell.type not in (session.driver.DB_TYPE_CLOB, session.driver.DB_TYPE_NCLOB):
                raise ValidationError("Select text or numeric columns instead of binary files.")
            limit_call()
            if cell.size() > min(32767, session.profile.max_blob_bytes):
                raise ValidationError("A text value is too large. Shorten it in the query.")
            limit_call()
            cell = cell.read(offset=1, amount=32768)
        return cell.isoformat() if isinstance(cell, date) else _excel_cell(cell)

    with session.operation("report query"), connection.cursor() as cursor:
        limit_call()
        cursor.execute("SET TRANSACTION READ ONLY")
        cursor.arraysize = 50
        limit_call()
        cursor.execute(sql, parameters, fetch_decimals=True, fetch_lobs=True)
        if not cursor.description:
            raise ValidationError("The query must return a result set.")

        def rows():
            while True:
                limit_call()
                batch = cursor.fetchmany()
                if not batch:
                    return
                for row in batch:
                    yield [value(cell) for cell in row]

        return _matrix([column[0] for column in cursor.description], rows())


def query(user, source):
    if not can_manage(user, Section.FLOW):
        raise ValidationError("An Oracle query requires Flow Manager administrator access.")
    sql, parameters = validate_source(source)
    try:
        profile = source["profile"]
        require_report_profile(profile)
        with open_oracle(profile) as session:
            return _fetch(session, sql, parameters)
    except (OracleConfigurationError, TransferError):
        raise ValidationError("Choose a configured Oracle connection enabled for reporting.") from None
    except OracleOperationError as error:
        # The shared adapter strips driver messages and connection details.
        raise ValidationError(str(error)) from None


def _rules(names, rules):
    if (not isinstance(rules, dict) or set(rules) - {"columns", "filters", "distinct"}
            or type(rules.get("distinct", False)) is not bool):
        raise ValidationError("Check the cleaning options.")
    columns = rules.get("columns", [])
    filters = rules.get("filters", [])
    if not isinstance(columns, list) or len(columns) > len(names):
        raise ValidationError("Use at most one cleaning rule per column.")
    if not isinstance(filters, list) or len(filters) > 100:
        raise ValidationError("Use up to 100 filters.")
    by_name = {}
    for spec in columns:
        if (not isinstance(spec, dict) or spec.get("name") not in names
                or set(spec) - {"name", "type", "trim", "rename", "drop"}
                or spec["name"] in by_name
                or spec.get("type", "keep") not in ("keep", "number", "text", "date")
                or not isinstance(spec.get("rename", ""), str)
                or any(type(spec.get(key, False)) is not bool for key in ("trim", "drop"))):
            raise ValidationError("Check the column names and cleaning rules against the source headings.")
        by_name[spec["name"]] = spec
    predicates = []
    for item in filters:
        if (not isinstance(item, dict) or item.get("column") not in names
                or set(item) - {"column", "op", "value"}
                or item.get("op") not in ("eq", "ne", "contains", "gt", "lt", "not_empty")
                or (item["op"] != "not_empty" and "value" not in item)):
            raise ValidationError("Choose an existing column, comparison and value for each filter.")
        check_value(item.get("value"))
        predicates.append((names.index(item["column"]), _predicate(item["op"], item.get("value"))))
    return [by_name.get(name, {}) for name in names], predicates


def _number(value):
    text = str(value)
    if "_" in text:
        return None
    try:
        number = Decimal(text)
    except InvalidOperation:
        return None
    return number if number.is_finite() else None


def _convert(value, spec, index):
    if value is None:
        return None
    if spec.get("trim") and isinstance(value, str):
        value = value.strip()
    kind = spec.get("type", "keep")
    if kind == "keep":
        return value
    text = str(value)
    if kind == "text":
        return text
    if not text.strip():
        return None
    if kind == "number":
        number = _number(text)
        if number is not None:
            numeric = float(number)
            if -1e308 < numeric < 1e308 and Decimal(str(numeric)) == number:
                return int(numeric) if numeric.is_integer() and abs(numeric) < 2**53 else numeric
        expected = "a number that can be represented without losing precision"
    else:
        try:
            return datetime.fromisoformat(text.strip()).date().isoformat()
        except ValueError:
            expected = "an ISO date such as 2026-03-02"
    raise ValidationError(f"Report row {index}, column {spec['name']!r} needs {expected}.")


def _predicate(op, expected):
    """Parse each filter constant once, independently of the number of rows."""
    right = "" if expected is None else str(expected)
    if op == "not_empty":
        return lambda value: value is not None and bool(str(value).strip())
    if op == "contains":
        needle = right.casefold()
        return lambda value: value is not None and needle in str(value).casefold()
    number = _number(right)
    if op in ("eq", "ne"):
        def equality(value):
            if type(value) in (float, int):
                equal = _number(value) == number
            else:
                equal = ("" if value is None else str(value)) == right
            return equal if op == "eq" else not equal

        return equality
    if not right.strip():
        raise ValidationError("Enter a value for the comparison filter.")

    def compare(value):
        if value is None or not str(value).strip():
            return False
        left = _number(value) if number is not None else str(value)
        target = number if number is not None else right
        if left is None:
            return False
        return left > target if op == "gt" else left < target

    return compare


def clean(matrix, rules):
    """Convert before filtering, then project, rename and deduplicate in source order."""
    data = normalize(matrix)
    names = data[0]
    specs, filters = _rules(names, rules)
    if not any(rules.values()):
        return data
    keep = [i for i, spec in enumerate(specs) if not spec.get("drop")]
    if not keep:
        raise ValidationError("Keep at least one column in the report.")
    headings = [specs[i].get("rename", "").strip() or names[i] for i in keep]

    def rows():
        seen = set()
        for index, row in enumerate(data[1:], 2):
            converted = [_convert(value, spec, index) for spec, value in zip(specs, row)]
            if not all(matches(converted[i]) for i, matches in filters):
                continue
            projected = [converted[i] for i in keep]
            if rules.get("distinct"):
                # JSON booleans are distinct from 0 and 1, unlike Python's equality.
                key = tuple((type(value) is bool, value) for value in projected)
                if key in seen:
                    continue
                seen.add(key)
            yield projected

    return _matrix(headings, rows())
