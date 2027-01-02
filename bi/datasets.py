"""Prepared BI snapshots, worker queue, and authorized queries over immutable data.

SQLite identifiers here are generated from column ordinals only. Values (including
pivot headers) are bound. No client-supplied expression is executable on the host.
"""

from contextlib import closing, contextmanager, nullcontext
from contextvars import ContextVar
from datetime import date, timedelta
import json
import operator
import sqlite3
from time import monotonic
from uuid import UUID, uuid4

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core.exceptions import PermissionDenied, ValidationError
from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from data_desk.exporting import _distinct_headers, _excel_cell
from data_desk.jobs import TransferError, require_report_profile
from drive.models import WorkspaceAssignment
from etl.oracle import OracleConfigurationError, OracleOperationError, open_oracle
from organization.access import can_access, can_manage, can_manage_bi_data
from organization.models import Section

from . import ingest, parameters, workbook
from .models import Dataset, DatasetGrant, DatasetVersion


State = Dataset.State
# SQLite can combine two full-width inputs before cleaning. Only the
# published columns have to fit in a workbook, so allow drops at that stage.
MAX_COLUMNS = workbook.MAX_COLUMNS
MAX_JOINED_COLUMNS = 2000
MAX_COMPUTED = 20
MAX_PIVOT = 50
MAX_LIMIT = 1000
MAX_BUILD_SECONDS = 4 * 3600
MAX_READ_SECONDS = 60
_period = ContextVar("bi_period_reads", default=(None, frozenset()))


def _member(user):
    if not can_access(user, Section.BI):
        raise PermissionDenied


def _uuid(value):
    try:
        return UUID(str(value))
    except ValueError:
        raise ValidationError("Choose a dataset.") from None


def _integer(value, low, high):
    if type(value) is not int or not low <= value <= high:
        raise ValidationError(f"Use a whole number from {low} to {high}.")
    return value


def _column(names, name):
    if name not in names:
        raise ValidationError("Choose an existing dataset column.")
    return "c" + str(names.index(name))


def _headers(names, limit=MAX_COLUMNS):
    if not 1 <= len(names) <= limit or any(not isinstance(n, str) or not n.strip() for n in names):
        raise ValidationError(f"Use 1 to {limit:,} columns with headings of 1 to 256 characters.")
    columns = _distinct_headers(names)
    if any(len(name) > 256 for name in columns):
        raise ValidationError("Use headings of at most 256 characters.")
    return columns


def _dataset(key):
    try:
        return Dataset.objects.select_related("owner").defer("source", "rules", "joins").get(pk=_uuid(key))
    except Dataset.DoesNotExist:
        raise PermissionDenied from None


def _owner(item, user, kind):
    _member(user)
    if item.owner_id != user.pk or (kind != "dataset" and not can_manage_bi_data(user)):
        raise PermissionDenied


def _may_share(owner, recipient):
    return can_manage(owner, Section.BI) or WorkspaceAssignment.objects.filter(
        supervisor=owner, member=recipient,
    ).exists()


def _rights(item, user, version, reuse=False, optional=False):
    """A direct policy supersedes group policies. Multiple groups grant a union."""
    _member(user)
    if item.owner_id == user.pk:
        return [], True
    grants = list(item.grants.filter(Q(user=user) | Q(group__in=user.groups.all())))
    if not grants and optional:
        return [], False
    direct = [grant for grant in grants if grant.user_id]
    if direct:
        grants = direct if _may_share(item.owner, user) else []
    elif grants and not can_manage(item.owner, Section.BI):
        raise PermissionDenied
    grants = [g for g in grants if g.from_version <= version and (not reuse or g.reuse)]
    if not grants:
        raise PermissionDenied
    scopes = [] if any(not g.column for g in grants) else [
        {"column": g.column, "value": g.value} for g in grants
    ]
    return scopes, any(g.reuse for g in grants)


def _covers(current, original):
    # A derived file may have projected away the scope column. Never try to
    # re-filter that file using a newly narrower upstream policy.
    return not current or (original and all(scope in current for scope in original))


def _lineage(snapshot, viewer):
    """Re-check every upstream grant, including transitive dependencies."""
    for ref in snapshot.inputs:
        parent = _dataset(ref["id"])
        _owner(parent, parent.owner, ref["kind"])
        try:
            builder = get_user_model().objects.get(pk=ref["builder"])
        except get_user_model().DoesNotExist:
            raise PermissionDenied from None
        original = ref["scopes"]
        current, _ = _rights(parent, builder, ref["version"], reuse=True)
        if not _covers(current, original):
            raise PermissionDenied
        if viewer.pk != builder.pk:
            # A publisher may delegate their own sources via a report or
            # dataset. Other people's sources always require an upstream grant.
            scopes, _ = _rights(parent, viewer, ref["version"], optional=builder.pk == parent.owner_id)
            if not _covers(scopes, original):
                raise PermissionDenied


def _resolve(user, config, *, reuse=False, viewer=None):
    _member(user)
    item = _dataset(config.get("id"))
    scopes, allowed = _rights(item, user, item.version, reuse)
    if not item.version:
        raise ValidationError("The dataset has no published version yet.")
    version = _integer(config.get("version", item.version), 1, item.version)
    if version != item.version:
        scopes, allowed = _rights(item, user, version, reuse)
    try:
        snapshot = item.versions.get(version=version)
    except DatasetVersion.DoesNotExist:
        raise PermissionDenied from None
    _owner(item, item.owner, snapshot.kind)
    _lineage(snapshot, user)
    audience = []
    if viewer and viewer.pk != user.pk:
        audience, _ = _rights(item, viewer, version, optional=item.owner_id == user.pk)
        _lineage(snapshot, viewer)
    return item, snapshot, scopes, allowed, audience


def _describe(user, item):
    mine = item.owner_id == user.pk
    columns, total, reuse = [], 0, mine
    if item.version:
        _, snapshot, scopes, reuse, _ = _resolve(user, {"id": item.pk})
        columns, total = snapshot.columns, None if scopes else snapshot.total
    else:
        _owner(item, user, item.source["kind"])
    return {
        "id": str(item.pk), "name": item.name, "owner": item.owner.username, "mine": mine,
        "version": item.version, "columns": columns, "total": total, "reuse": reuse,
        "status": item.status, "error": item.error if mine else "", "updated": item.updated_at,
    }


def list_datasets(user):
    _member(user)
    items = Dataset.objects.filter(
        Q(owner=user) | Q(grants__user=user) | Q(grants__group__in=user.groups.all())
    ).select_related("owner").defer("source", "rules", "joins").distinct()
    visible = []
    for item in items:
        try:
            visible.append(_describe(user, item))
        except PermissionDenied:
            continue
    return visible


def get_dataset(user, key):
    item = _dataset(key)
    result = _describe(user, item)
    if result["mine"]:
        _owner(item, user, item.source["kind"])
        result.update(source=item.source, joins=item.joins, rules=item.rules)
    return result


@transaction.atomic
def dataset_grants(user, key, config=None, delete=False):
    item = _dataset(key)
    _owner(item, user, item.source["kind"])
    if config is not None:
        username, group = config.get("username"), config.get("group")
        if bool(username) == bool(group) or not isinstance(username or group, str):
            raise ValidationError("Enter one username or group.")
        if username:
            member = get_user_model().objects.filter(username=username.strip()).first()
            if not member or member == user or (not delete and (
                    not can_access(member, Section.BI) or not _may_share(user, member))):
                raise ValidationError("Choose an active BI member you manage.")
            target = {"user": member}
        else:
            if not delete and not can_manage(user, Section.BI):
                raise PermissionDenied
            team = Group.objects.filter(name=group.strip()).first()
            if not team:
                raise ValidationError("Choose an existing group.")
            target = {"group": team}
        if delete:
            item.grants.filter(**target).delete()
        else:
            _, current, *_ = _resolve(user, {"id": key})
            column = config.get("column", "")
            if column:
                _column(current.columns, column)
                if "value" not in config or config["value"] is None:
                    raise ValidationError("Enter the allowed value.")
                workbook.check_value(config["value"])
            elif column != "":
                raise ValidationError("Choose a column or leave the restriction blank.")
            grant, _ = item.grants.get_or_create(**target, defaults={"from_version": item.version})
            grant.column, grant.value = column, (config.get("value") if column else None)
            grant.reuse = config.get("reuse") is True
            grant.save()
    return [
        {**({"username": grant.user.username} if grant.user_id else {"group": grant.group.name}),
         "column": grant.column, "value": grant.value if grant.column else "", "reuse": grant.reuse}
        for grant in item.grants.select_related("user", "group").order_by("pk")
    ]


def _bind(value):
    workbook.check_value(value)
    return str(value) if type(value) is int and abs(value) >= 2**63 else value


def _condition(names, predicate, args):
    if predicate.get("op") == "parameter":
        return parameters.dataset_condition(names, predicate, args)
    name = _column(names, predicate.get("column"))
    op = predicate.get("op", "eq")
    if op == "not_empty":
        return f"length(trim({name})) > 0"
    if "value" not in predicate:
        raise ValidationError("Enter a filter value.")
    value = _bind(predicate["value"])
    text = "" if value is None else str(value)
    if op == "contains":
        args.append(text.casefold())
        return f"instr(fold({name}), ?) > 0"
    number = ingest._number(text)
    if number is not None and not -1e308 < number < 1e308:
        number = None
    if op in ("eq", "ne"):
        # No SQL type affinity on stored columns. Preserve '001' versus '1'
        # for string identifiers; accept numeric UI input for numeric columns.
        args.append(text)
        comparison = f"{name} IS ?"
        if number is not None:
            args.append(_bind(int(number)) if number == int(number) else float(number))
            comparison += f" OR {name} IS ?"
        return ("NOT " if op == "ne" else "") + f"({comparison})"
    if op not in ("gt", "lt") or not text.strip():
        raise ValidationError("Check the comparison filter.")
    args.append(float(number) if number is not None else text)
    comparison = ">" if op == "gt" else "<"
    left = f"numeric_value({name})" if number is not None else f"CAST({name} AS TEXT)"
    return f"{left} {comparison} ?"


def _scope_match(names, scope, args):
    """Match the exact stored label, consistent with report row restrictions.

    A user-entered code such as "001" is different from the integer 1. Ordinary
    filters allow numeric coercion, but grants must not broaden the selection.
    Compare canonical numeric representations without casting each stored row.
    """
    name = _column(names, scope["column"])
    text = str(scope["value"])
    args.append(text)
    number = ingest._number(text)
    if number is not None and -1e308 < number < 1e308:
        if -2**63 <= number < 2**63 and str(int(number)) == text:
            args.append(int(number))
            return f"({name} IS ? OR (typeof({name}) = 'integer' AND {name} IS ?))"
        if str(float(number)) == text:
            args.append(float(number))
            return f"({name} IS ? OR (typeof({name}) = 'real' AND {name} IS ?))"
    return f"{name} IS ?"


def _where(names, restrictions, filters):
    args, clauses = [], []
    for scopes in restrictions:
        if scopes:
            # Clients may never choose the comparison operator for a grant.
            parts = [_scope_match(names, scope, args) for scope in scopes]
            clauses.append("(" + " OR ".join(parts) + ")")
    if not isinstance(filters, list) or len(filters) > 100 or any(not isinstance(f, dict) for f in filters):
        raise ValidationError("Supply up to 100 column filters.")
    clauses.extend(_condition(names, f, args) for f in filters)
    return (" WHERE " + " AND ".join(clauses) if clauses else ""), args


def _numeric(value):
    number = ingest._number(value)
    return float(number) if number is not None and -1e308 < number < 1e308 else None


@contextmanager
def period_reads(date_columns=()):
    """Hold only immutable snapshot connections for one multi-day job.

    Every read still goes through _resolve and _where. SQLite drops the
    per-connection temporary date indexes when this job ends or is cancelled.
    """
    connections = {}
    token = _period.set((connections, frozenset(date_columns)))
    try:
        yield
    finally:
        _period.reset(token)
        for db in connections.values():
            db.close()


@contextmanager
def _connection(path, build=False):
    uri = path.resolve().as_uri() + ("?mode=rwc" if build else "?mode=ro&immutable=1")
    deadline = monotonic() + (MAX_BUILD_SECONDS if build else MAX_READ_SECONDS)
    try:
        pool, _ = _period.get()
        if build:
            pool = None
        existing = pool is not None and uri in pool
        db = pool[uri] if existing else sqlite3.connect(uri, uri=True)
        with closing(db) if pool is None else nullcontext(db):
            if not existing:
                if pool is not None:
                    pool[uri] = db
                db.execute("PRAGMA temp_store=FILE")
                db.execute("PRAGMA cache_size=-8192")
                db.execute("PRAGMA trusted_schema=OFF")
                db.create_function("fold", 1, lambda v: None if v is None else str(v).casefold())
                db.create_function("numeric_value", 1, _numeric)
            db.set_progress_handler(lambda: monotonic() > deadline, 10000)
            yield db
    except (OSError, sqlite3.Error) as exc:
        if monotonic() >= deadline:
            raise ValidationError("The dataset operation timed out. Narrow your selection.") from None
        raise ValidationError("Could not process the dataset. Check its storage and column types.") from exc


def _selection(names, selection):
    if not isinstance(selection, list) or len(selection) > MAX_COLUMNS:
        raise ValidationError(f"Select up to {MAX_COLUMNS:,} columns.")
    fields_by_name = {name: f"c{i}" for i, name in enumerate(names)}
    if any(not isinstance(name, str) or name not in fields_by_name for name in selection):
        raise ValidationError("Choose an existing dataset column.")
    fields = [fields_by_name[name] for name in selection]
    if len(set(fields)) != len(fields):
        raise ValidationError("Select each column only once.")
    return fields


def _aggregate(aggregation, field):
    if aggregation == "distinct":
        return f"count(DISTINCT {field})"
    if aggregation not in ("count", "avg", "sum", "max", "min"):
        raise ValidationError("Choose a summary calculation.")
    if aggregation in ("sum", "avg"):
        # Pasted cells may be numeric strings. Preserve native numbers, but
        # never silently treat a text identifier as zero in an average.
        return (f"{aggregation}(CASE WHEN typeof({field}) IN ('integer','real') THEN {field} "
                f"ELSE numeric_value({field}) END)")
    return f"{aggregation}({field})"


def _summary(db, names, config, where, args):
    group = config.get("group", [])
    fields = _selection(names, group)
    pivot = config.get("pivot")
    aggregation = config.get("aggregation") or ("count" if pivot else None)
    if not aggregation:
        return list(group), "SELECT DISTINCT " + ",".join(fields) + " FROM data" + where, args
    value = config.get("value")
    column = "*" if not value and aggregation == "count" else _column(names, value)
    expression = _aggregate(aggregation, column)
    headers = list(group)
    params = []
    if pivot:
        pivot_field = _column(names, pivot)
        categories = list(db.execute(
            f"SELECT DISTINCT {pivot_field} FROM data{where} ORDER BY 1 LIMIT ?", [*args, MAX_PIVOT + 1]
        ))
        if len(categories) > MAX_PIVOT:
            raise ValidationError("Filter the pivot to at most 50 different values.")
        for (key,) in categories:
            headers.append(str(key) if key not in ("", None) else "(blank)")
            fields.append(f"{expression} FILTER (WHERE {pivot_field} IS ?)")
            params.append(key)
    if not params:
        fields.append(expression)
        headers.append(aggregation.upper() + (f"({value})" if value else ""))
    sql = "SELECT " + ",".join(fields) + " FROM data" + where
    if group:
        sql += " GROUP BY " + ",".join(fields[:len(group)])
    return _headers(headers), sql, params + args


def _date_lookup(db, names, filters, args, date_columns):
    """Restrict repeated scans to candidate rowids. Keep the exact date
    predicate too, since a prefix may match different times or years.
    """
    # When several dates are bound, seek first on the date that changes.
    for f in sorted(filters, key=lambda f: f["column"] not in date_columns):
        if f.get("op") != "parameter" or f["type"] not in ("date", "datetime"):
            continue
        column = _column(names, parameters._column(names, f["column"]))
        index = "days_" + column
        if not db.execute("SELECT 1 FROM temp.sqlite_master WHERE name=?", (index,)).fetchone():
            with db:
                db.execute(f"CREATE TEMP TABLE {index} (prefix TEXT, rid INTEGER, "
                           "PRIMARY KEY(prefix, rid)) WITHOUT ROWID")
                # Sort once on disk so shuffled years don't cause random writes.
                db.execute(f"INSERT INTO temp.{index} SELECT upper(substr({column},1,10)), rowid "
                           f"FROM main.data WHERE {column} IS NOT NULL ORDER BY 1, 2")
        day = f["value"][:10]
        keys = parameters._dates(day) if f["type"] == "date" else (day,)
        args.extend(key[:10] for key in keys)
        placeholders = ",".join("?" for key in keys)
        return f" AND rowid IN (SELECT rid FROM temp.{index} WHERE prefix IN ({placeholders}))"
    return ""


def _page(db, snapshot, config, restrictions, window=None):
    names = snapshot.columns
    offset = _integer(config.get("offset", 0), 0, 2**63 - 1)
    limit = _integer(config.get("limit", 100), 1, MAX_LIMIT)
    where, args = _where(names, restrictions, config.get("filters", []))
    pool, date_columns = _period.get()
    if pool is not None and snapshot.total >= 50_000:
        where += _date_lookup(db, names, config.get("filters", []), args, date_columns)
    distinct = config.get("distinct", False)
    if type(distinct) is not bool:
        raise ValidationError("Choose whether to remove duplicate rows.")
    if config.get("aggregation") or config.get("group") or config.get("pivot"):
        headers, sql, args = _summary(db, names, config, where, args)
        sort = list(range(1, len(config.get("group", [])) + 1))
    else:
        headers = config.get("columns") or names
        fields = _selection(names, headers)
        sql = "SELECT " + ("DISTINCT " if distinct else "") + ",".join(fields) + " FROM data" + where
        sort = list(range(1, len(fields) + 1)) if distinct else None
    # Compute the window after projection / pivot so a narrow selection from a
    # wide source still gets the full page size. A linked workbook table also
    # needs space for its title, headings and rows above / left of its anchor.
    if window is None:
        limit = min(limit, workbook.MAX_DATA_CELLS // len(headers))
    else:
        anchor, batch = window
        top, left = workbook.cell_position(anchor)
        right = left + len(headers) - 1
        workbook.check_shape(top + 1, right)
        limit = min(limit, max(1, min(10000, workbook.MAX_DATA_CELLS // right) - top))
        offset = _integer(offset + (batch - 1) * limit, 0, 2**63 - 1)
    # Grouped and distinct counts run entirely on disk. A plain unfiltered
    # page seeks directly by dense rowid, even at the end of a huge snapshot.
    if sort is not None:
        order = " ORDER BY " + ",".join(map(str, sort)) if sort else ""
        rows = db.execute(
            f"SELECT result.*, count(*) OVER () FROM ({sql}) result{order} LIMIT ? OFFSET ?",
            [*args, limit, offset],
        )
        total = None
    elif where:
        total = db.execute("SELECT count(*) FROM data" + where, args).fetchone()[0]
        rows = db.execute(sql + " ORDER BY rowid LIMIT ? OFFSET ?", [*args, limit, offset])
    else:
        total = snapshot.total
        rows = db.execute(sql + " WHERE rowid > ? ORDER BY rowid LIMIT ?", [offset, limit])
    data = [headers]
    size = len(json.dumps(headers, ensure_ascii=False).encode())
    with closing(rows):
        for row in rows:
            if sort is not None:
                total = row[-1]
                row = row[:-1]
            for value in row:
                workbook.check_value(value)
            size += len(json.dumps(row, ensure_ascii=False).encode())
            if size > ingest.MAX_BYTES:
                raise ValidationError("Page over 4 MiB. Request fewer rows or columns.")
            data.append(list(row))
    if total is None:
        total = db.execute(f"SELECT count(*) FROM ({sql})", args).fetchone()[0] if offset else 0
    return {"data": data, "total": total, "version": snapshot.version, "offset": offset, "limit": limit}


def read_dataset(user, config, *, reuse=False, viewer=None, scope=None, window=None):
    """Only the report server may supply a viewer and mandatory report scope."""
    if not isinstance(config, dict):
        raise ValidationError("Choose a dataset.")
    if scope and (not isinstance(scope, dict) or "column" not in scope or "value" not in scope):
        raise ValidationError("Check the report's row restriction.")
    item, snapshot, scopes, _, audience = _resolve(user, config, reuse=reuse, viewer=viewer)
    with _connection(snapshot.path) as db:
        page = _page(db, snapshot, config, [scopes, audience, [scope] if scope else []], window)
        if viewer and viewer.pk == user.pk:
            page["datasetName"] = item.name
        if viewer and (scope or audience):
            page["restricted"] = True
        return page


def _unused_columns(item):
    """Skip conversion of unused Oracle fields while preserving their positions.

    A dropped column can still feed a calculation, filter or join. Leave those
    intact and let _transform validate the rules against the combined headings.
    """
    def specs(key):
        entries = item.rules.get(key, [])
        if isinstance(entries, list):
            yield from (entry for entry in entries if isinstance(entry, dict))

    dropped = {s["name"] for s in specs("columns")
               if isinstance(s.get("name"), str) and s.get("drop") is True
               and not s.get("trim") and s.get("type", "keep") == "keep"}
    if dropped:
        for rows, fields in ((specs("computed"), ("left", "right")),
                             (specs("filters"), ("column",)), (item.joins, ("left",))):
            for row in rows:
                for field in fields:
                    if isinstance(row.get(field), str):
                        dropped.discard(row[field])
    return dropped


@contextmanager
def _oracle(user, source, unused):
    """Hold one read-only cursor for the lifetime of the streamed iterator."""
    if not can_manage(user, Section.FLOW) or not can_manage_bi_data(user):
        raise PermissionDenied
    sql, parameters = ingest.validate_source(source)
    try:
        require_report_profile(source["profile"])
        with open_oracle(source["profile"]) as session, session.operation("BI dataset query"):
            connection = session.connection
            deadline = monotonic() + MAX_BUILD_SECONDS

            def check_time():
                remaining = int((deadline - monotonic()) * 1000)
                if remaining <= 0:
                    raise ValidationError("The dataset query timed out.")
                connection.call_timeout = min(session.profile.call_timeout_ms, remaining)

            def cell(value):
                if hasattr(value, "read"):
                    if value.type not in (session.driver.DB_TYPE_CLOB, session.driver.DB_TYPE_NCLOB):
                        raise ValidationError("Select text or numeric columns instead of binary files.")
                    check_time()
                    if value.size() > min(32767, session.profile.max_blob_bytes):
                        raise ValidationError("Shorten the oversized text in the query.")
                    check_time()
                    value = value.read(offset=1, amount=32768)
                value = value.isoformat() if isinstance(value, date) else _excel_cell(value)
                workbook.check_value(value)
                return value

            with connection.cursor() as cursor:
                check_time()
                cursor.execute("SET TRANSACTION READ ONLY")
                cursor.arraysize = 128
                check_time()
                cursor.execute(sql, parameters, fetch_decimals=True, fetch_lobs=True)
                if not cursor.description:
                    raise ValidationError("The query must return a result set.")
                names = _headers([str(col[0]).strip() for col in cursor.description])
                skip = [name in unused for name in names] if unused else None

                def rows():
                    while True:
                        check_time()
                        batch = cursor.fetchmany()
                        if not batch:
                            break
                        for row in batch:
                            if skip:
                                yield tuple(None if ignore else cell(value) for ignore, value in zip(skip, row, strict=True))
                            else:
                                yield tuple(cell(value) for value in row)

                yield names, rows()
    except (OracleConfigurationError, TransferError):
        raise ValidationError("Choose an available Oracle reporting connection.") from None
    except OracleOperationError as error:
        raise ValidationError(str(error)) from None


def _calculation(names, spec):
    if not isinstance(spec, dict) or set(spec) - {"name", "op", "left", "right", "value"}:
        raise ValidationError("Check your calculated column.")
    if spec.get("left") not in names or ("right" in spec) == ("value" in spec):
        raise ValidationError("Choose a left column and a right column or constant.")
    left = names.index(spec["left"])
    value, right = spec.get("value"), None
    if "right" in spec:
        if spec["right"] not in names:
            raise ValidationError("Choose the right column.")
        right = names.index(spec["right"])
    else:
        workbook.check_value(value)
    op = spec.get("op")
    if op not in ("+", "-", "*", "/", "concat"):
        raise ValidationError("Choose a calculated column operation.")
    if op == "concat":
        def concat(row):
            second = row[right] if right is not None else value
            result = "".join(str(v) for v in (row[left], second) if v is not None)
            workbook.check_value(result)
            return result
        return concat

    operation = {"+": operator.add, "-": operator.sub, "*": operator.mul, "/": operator.truediv}[op]

    def calculate(row):
        first, second = row[left], row[right] if right is not None else value
        if first is None or second is None:
            return None
        first, second = _numeric(first), _numeric(second)
        if first is None or second is None:
            raise ValidationError("Use numeric columns for arithmetic.")
        if op == "/" and not second:
            return None
        result = operation(first, second)
        workbook.check_value(result)
        return result

    return calculate


def _transform(names, rows, rules):
    names = list(names)
    computed = rules.get("computed", [])
    if not isinstance(computed, list) or len(computed) > MAX_COMPUTED:
        raise ValidationError("Use at most 20 calculated columns.")
    calculations = []
    for spec in computed:
        calculations.append(_calculation(names, spec))
        names.append(spec.get("name"))
        if names != _headers(names, MAX_JOINED_COLUMNS + MAX_COMPUTED):
            raise ValidationError("Choose a unique calculated column name.")
    specs, predicates = ingest._rules(names, {k: v for k, v in rules.items() if k != "computed"})
    keep = [i for i, spec in enumerate(specs) if not spec.get("drop")]
    headings = _headers([specs[i].get("rename", "").strip() or names[i] for i in keep])
    if not any(specs) and not calculations and not predicates:
        return headings, rows
    conversions = [(i, spec) for i, spec in enumerate(specs) if spec]

    def cleaned():
        for index, source_row in enumerate(rows, 2):
            row = list(source_row)
            for compute in calculations:
                row.append(compute(row))
            for i, spec in conversions:
                row[i] = ingest._convert(row[i], spec, index)
            if all(matches(row[i]) for i, matches in predicates):
                yield tuple(row[i] for i in keep)

    return headings, cleaned()


def _insert(db, table, names, rows):
    fields = ",".join(f"c{i}" for i in range(len(names)))
    temporary = "TEMP " if table != "data" else ""
    db.execute(f"CREATE {temporary}TABLE {table} ({fields})")
    placeholders = ",".join("?" for _ in names)
    db.executemany(f"INSERT INTO {table} VALUES ({placeholders})", rows)


def _inputs(item, config):
    parent, source, scopes, *_ = _resolve(item.owner, config, reuse=True)
    if parent.pk == item.pk or any(ref["id"] == str(item.pk) for ref in source.inputs):
        raise ValidationError("A dataset cannot depend on itself.")
    return source, scopes


def _joined(db, item, snapshot, raw):
    # ATTACH only server-generated, read-only paths. Filter each input before
    # joining, so restricted rows cannot affect even outer-join multiplicity.
    args, names, fields = [], [], []
    sql = ""
    for index, config in enumerate([item.source, *item.joins]):
        alias = f"t{index}"
        if index == 0 and raw is not None:
            columns, rows = raw
            _insert(db, "original", columns, rows)
            table = "original"
        else:
            source, scopes = _inputs(item, config)
            columns = source.columns
            ref = {
                "id": str(source.dataset_id), "builder": item.owner_id, "version": source.version,
                "scopes": scopes, "kind": source.kind,
            }
            for dependency in [*source.inputs, ref]:
                if dependency not in snapshot.inputs:
                    snapshot.inputs.append(dependency)
            if len(snapshot.inputs) > 32:
                raise ValidationError("Use up to 32 upstream dataset inputs.")
            database = f"source{index}"
            db.execute(f"ATTACH DATABASE ? AS {database}", [source.path.resolve().as_uri() + "?mode=ro&immutable=1"])
            where, values = _where(columns, [scopes], [])
            args.extend(values)
            table = f"(SELECT * FROM {database}.data{where})"
        if not index:
            sql = f" FROM {table} {alias}"
        else:
            left = fields[names.index(config["left"])] if config["left"] in names else None
            right = _column(columns, config["right"])
            if not left:
                raise ValidationError("Choose an existing column to join on the left.")
            join = "LEFT" if config.get("type") == "left" else "INNER"
            sql += f" {join} JOIN {table} {alias} ON {left} = {alias}.{right}"
        names = _headers(names + columns, MAX_JOINED_COLUMNS)
        fields.extend(f"{alias}.c{i}" for i in range(len(columns)))
    return names, "SELECT " + ",".join(f"{field} AS c{i}" for i, field in enumerate(fields)) + sql, args


def _populate(db, item, snapshot, raw):
    if item.joins or raw is None:
        names, sql, args = _joined(db, item, snapshot, raw)
        if not any(item.rules.values()):
            # Fully native path for a projection-free copy or join.
            snapshot.columns, _ = _transform(names, (), item.rules)
            db.execute("CREATE TABLE data AS " + sql, args)
            return
        stream = closing(db.execute(sql, args))
    else:
        names, rows = raw
        stream = nullcontext(rows)
    # Explicitly finalize the statement even if a rule fails mid-stream.
    # Otherwise SQLite can retain file handles until Python collects the traceback.
    with stream as source_rows:
        snapshot.columns, rows = _transform(names, source_rows, item.rules)
        distinct = item.rules.get("distinct")
        _insert(db, "staging" if distinct else "data", snapshot.columns, rows)
    if distinct:
        db.execute("CREATE TABLE data AS SELECT DISTINCT * FROM staging")


def _build(item, snapshot):
    snapshot.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with _connection(snapshot.path, build=True) as db:
        if snapshot.kind == "oracle":
            with _oracle(item.owner, item.source, _unused_columns(item)) as raw:
                _populate(db, item, snapshot, raw)
        elif snapshot.kind == "matrix":
            matrix = ingest.normalize(item.source["data"])
            rows = (tuple(_bind(cell) for cell in row) for row in matrix[1:])
            _populate(db, item, snapshot, (matrix[0], rows))
        else:
            _populate(db, item, snapshot, None)
        snapshot.total = db.execute("SELECT count(*) FROM data").fetchone()[0]
        db.commit()


def _validate(item):
    source = item.source
    if not isinstance(source, dict) or source.get("kind") not in ("matrix", "oracle", "dataset"):
        raise ValidationError("Choose a matrix, Oracle query or existing dataset.")
    _owner(item, item.owner, source["kind"])
    source_fields = {
        "matrix": {"kind", "data"},
        "oracle": {"kind", "sql", "profile", "binds"},
        "dataset": {"kind", "id", "version"},
    }
    if set(source) - source_fields[source["kind"]]:
        raise ValidationError("Check the dataset source options.")
    if not isinstance(item.name, str) or not 1 <= len(item.name.strip()) <= 120:
        raise ValidationError("Enter a name of up to 120 characters.")
    item.name = item.name.strip()
    if not isinstance(item.rules, dict):
        raise ValidationError("Check the cleaning rules.")
    if not isinstance(item.joins, list) or len(item.joins) > 4:
        raise ValidationError("Use at most four joins.")
    try:
        json.dumps([source, item.rules, item.joins], allow_nan=False)
    except (ValueError, TypeError):
        raise ValidationError("Use valid dataset settings and finite numbers.") from None
    workbook.check_size([item.rules, item.joins], 1024 * 1024)
    workbook.check_size(source, ingest.MAX_BYTES + 1024)
    if source["kind"] == "oracle":
        ingest.validate_source(source)
        if source["profile"] not in {p["id"] for p in ingest.available_profiles(item.owner)}:
            raise PermissionDenied
    elif source["kind"] == "matrix":
        ingest.normalize(source.get("data"))
    else:
        _inputs(item, source)
    for join in item.joins:
        if (not isinstance(join, dict) or join.get("type", "inner") not in ("left", "inner")
                or not all(isinstance(join.get(k), str) for k in ("left", "right"))):
            raise ValidationError("Choose two columns and an inner or left join.")
        right, _ = _inputs(item, join)
        _column(right.columns, join["right"])


def _publish(item):
    snapshot = DatasetVersion(dataset=item, id=item.job, version=item.version + 1, kind=item.source["kind"])
    try:
        _build(item, snapshot)
        with transaction.atomic():
            locked = Dataset.objects.select_for_update().select_related("owner").filter(
                pk=item.pk, status=State.RUNNING, job=item.job,
            ).first()
            if locked is None:
                raise ValidationError("This dataset build is no longer active.")
            _owner(locked, locked.owner, snapshot.kind)
            if snapshot.kind == "oracle" and item.source["profile"] not in {
                p["id"] for p in ingest.available_profiles(locked.owner)
            }:
                raise PermissionDenied
            _lineage(snapshot, locked.owner)
            if locked.grants.exists() and locked.versions.get(version=item.version).columns != snapshot.columns:
                raise ValidationError("The shared columns changed. Review and remove grants before publishing.")
            snapshot.save(force_insert=True)
            locked.status, locked.version = State.READY, snapshot.version
            locked.save(update_fields=("status", "version", "updated_at"))
            return locked
    except Exception:
        snapshot.path.unlink(missing_ok=True)
        raise


@transaction.atomic
def _save(user, config, key=None):
    _member(user)
    if not isinstance(config, dict):
        raise ValidationError("Check the dataset configuration.")
    if key is None:
        item = Dataset(owner=user)
    else:
        item = _dataset(key)
        _owner(item, user, item.source["kind"])
        if item.status in (State.QUEUED, State.RUNNING):
            raise ValidationError("This dataset already has a build in progress.")
        if "version" in config and (type(config["version"]) is not int or config["version"] != item.version):
            raise ValidationError("The dataset changed. Reopen it before saving.")
    for field in ("name", "source", "rules", "joins"):
        if field in config:
            setattr(item, field, config[field])
    _validate(item)
    inline = item.source["kind"] == "matrix" and not item.joins
    item.status = State.RUNNING if inline else State.QUEUED
    item.error, item.job, item.heartbeat = "", uuid4(), None
    item.save()
    return _describe(user, _publish(item) if inline else item)


def create_dataset(user, config):
    return _save(user, config)


def update_dataset(user, key, config):
    return _save(user, config, key)


def refresh_dataset(user, key):
    return _save(user, {}, key)


def delete_dataset(user, key):
    item = _dataset(key)
    _owner(item, user, item.source["kind"])
    item.delete()


def claim_dataset():
    """Compare-and-swap claim, fenced by a fresh job token on each refresh."""
    queued = Dataset.objects.filter(status=State.QUEUED)
    job = queued.order_by("updated_at").values_list("job", flat=True).first()
    if job and queued.filter(job=job).update(status=State.RUNNING, heartbeat=timezone.now()):
        return job
    return None


def heartbeat_datasets(active, now):
    running = Dataset.objects.filter(status=State.RUNNING)
    if active:
        running.filter(job__in=active).update(heartbeat=now)
    stale = running.filter(heartbeat__lt=now - timedelta(minutes=3))
    for job in stale.values_list("job", flat=True):
        if stale.filter(job=job).update(status=State.FAILED, error="The dataset worker stopped. Refresh to retry."):
            try:
                DatasetVersion(id=job).path.unlink(missing_ok=True)
            except OSError:
                # The old worker may still hold the file. Its job token is
                # now invalid and it must discard its own build when done.
                pass


def process_dataset(job):
    item = Dataset.objects.select_related("owner").filter(job=job, status=State.RUNNING).first()
    if item is None:
        return
    try:
        _validate(item)
        _publish(item)
        return
    except ValidationError as exc:
        error = " ".join(exc.messages)
    except PermissionDenied:
        error = "Source access changed. Check the dataset permissions."
    except Exception:
        # Do not return connection details, file paths or driver messages.
        error = "Dataset preparation failed. Check the source and available storage."
    Dataset.objects.filter(job=job, status=State.RUNNING).update(
        status=State.FAILED, error=error[:500], updated_at=timezone.now(),
    )
