"""Worker-driven report periods. Only published, viewer-filtered report tables are combined."""
from contextlib import closing, nullcontext
from copy import deepcopy
from datetime import date, timedelta
from itertools import chain
import json
import logging
import re
import sqlite3
from time import monotonic
from uuid import UUID

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.utils import timezone
from django.utils.crypto import salted_hmac

from organization.access import can_access
from organization.models import Section

from . import bindings, charts, datasets, parameters, printing, reporting, workbook
from .models import PeriodRun

TTL = timedelta(hours=6)
MAX_DAYS = 3660
MAX_BYTES = 2 * 1024**3
WINDOW_ROWS = 500
WINDOW_BYTES = 4 * 1024**2
logger = logging.getLogger(__name__)


def signature(item, user, grant, inputs):
    # Check effective dataset permissions including owner reuse, derived sources
    # and record filters every time the cached output is opened.
    if not user.is_active or not can_access(user, Section.BI) or grant and grant.layers == "sheet":
        raise PermissionDenied
    stamps = []
    hidden = bindings.hidden(item, user)
    for i, block in enumerate(reporting.blocks(item.book)):
        if block.get("bindingId", f"linked-{i}") in hidden:
            continue
        _, snap, owner, _, reader = datasets._resolve(item.owner, block, reuse=True, viewer=user)
        stamps.append([str(snap.pk), owner, reader])
    rights = [grant.pk, grant.scope, grant.layers, grant.download] if grant else None
    state = [str(item.pk), item.revision, user.pk, rights, sorted(hidden), stamps, inputs]
    return salted_hmac("bi.period", json.dumps(state, sort_keys=True), algorithm="sha256").hexdigest()


def inputs_for(item, body):
    specs = item.source.get("parameters", [])
    name = body.get("parameter")
    if not any(s["name"] == name and s["type"] in ("date", "datetime") for s in specs):
        raise ValidationError("Choose a published date or date and time parameter.")
    try:
        start, end = (date.fromisoformat(body[k]) for k in ("from", "to"))
    except (ValueError, TypeError, KeyError):
        raise ValidationError("Choose both dates for this report.") from None
    days = (end-start).days + 1
    if not 1 <= days <= MAX_DAYS:
        raise ValidationError(f"Choose an inclusive range of 1 to {MAX_DAYS:,} days.")
    values = parameters.resolve(specs, body.get("parameterValues"))
    values[name] = start.isoformat() + values[name][10:]
    return {"from": start.isoformat(), "to": end.isoformat(), "days": days, "name": name, "values": values}


def enqueue(item, user, grant, body):
    inputs = inputs_for(item, body)
    key = signature(item, user, grant, inputs)
    recent = PeriodRun.objects.filter(report=item, user=user, signature=key)
    active = recent.filter(status__in=["running", "queued"]).first()
    if active:
        return active, False
    if body.get("refresh") is not True:
        cached = recent.filter(status="ready", updated__gte=timezone.now()-TTL).order_by("-updated").first()
        if cached and cached.path.is_file() and cached.path.with_suffix(".xlsx").is_file():
            return cached, True
    if PeriodRun.objects.filter(user=user, status__in=["running", "queued"]).count() >= 3:
        raise ValidationError("Finish or cancel a running period first.")
    return PeriodRun.objects.create(report=item, user=user, inputs=inputs, revision=item.revision, signature=key), False


def fetch(item, user, grant, key, *, ready=True):
    job = PeriodRun.objects.filter(report=item, user=user, pk=UUID(str(key))).first()
    if not job:
        raise PermissionDenied
    if item.revision != job.revision or job.signature != signature(item, user, grant, job.inputs):
        raise ValidationError("The report, dataset or your access changed. Run the period again.")
    if ready and (job.status != "ready" or job.updated < timezone.now()-TTL or not job.path.is_file()):
        raise ValidationError("This period is unavailable or expired. Run it again.")
    return job


def tables(layout):
    # A hand-written table is part of the page like a text box. Keep it once
    # on the page, outside REP-DATE data and the daily spreadsheet.
    if layout.get("layout") == "design":
        return [o for o in layout.get("items", []) if o["kind"] == "table" and "manual" not in o]
    if not layout.get("sections"):
        layout["sections"] = [{"sheet": 0}]
    return [o for o in layout["sections"] if "manual" not in o]


def daily_charts(layout):
    if layout.get("layout") != "design":
        return []
    return [item for item in layout.get("items", []) if item["kind"] == "bar" and item.get("periodSeries")]


def claim():
    queue = PeriodRun.objects.filter(status="queued")
    key = queue.order_by("created").values_list("pk", flat=True).first()
    if key and queue.filter(pk=key).update(status="running", updated=timezone.now()):
        return key


def discard(job):
    for file in [job.path, job.path.with_suffix(".xlsx"), job.path.with_suffix(".sqlite3-journal")]:
        try:
            file.unlink(missing_ok=True)
        except OSError:
            logger.warning("Could not remove BI period file for %s", job.pk)


def maintenance(active, now):
    running = PeriodRun.objects.filter(status="running")
    running.filter(pk__in=active).update(updated=now)
    running.filter(updated__lt=now-timedelta(minutes=5)).update(
        status="failed", error="The worker stopped. Run the period again.")
    PeriodRun.objects.exclude(status="running").filter(updated__lt=now-TTL).delete()


def _plan(job):
    from .views import authorized
    item, grant = authorized(job.user, job.report_id)
    if item.revision != job.revision or signature(item, job.user, grant, job.inputs) != job.signature:
        raise ValidationError("The report or access changed during the run. Start again.")
    return item, grant


def _daily(job, item, grant, day):
    from .views import detail
    params = job.inputs
    name = params["name"]
    values = dict(params["values"])
    values[name] = day + values[name][10:]
    result = detail(deepcopy(item), grant, viewer=job.user, inputs={"parameterValues": values},
                    daily=True, printing_pdf=True)
    layout = result["page"].get("print", {})
    if not tables(layout) and not daily_charts(layout):
        raise ValidationError("Add a visible workbook table or enable Plot every day on a chart in Design.")
    return result, layout


def _batches(item, grant, user, result, spec):
    """Only extend a table explicitly published for paging, never a fixed summary."""
    if not spec.get("range"):
        return
    top, left, bottom, right = printing.region(spec["range"])
    hidden = bindings.hidden(item, user)
    for i, block in enumerate(reporting.blocks(item.book)):
        key = block.get("bindingId", f"linked-{i}")
        if key in hidden or not block.get("paged"):
            continue
        r, c = workbook.cell_position(block["anchor"])
        if top != r or left < c-1:
            continue
        sheet = next(n for n,t in enumerate(item.book["sheets"]) if block in t["blocks"])
        if sheet != spec["sheet"]:
            continue
        actual = next((b for b in result["book"]["sheets"][sheet]["blocks"]
                       if b["id"] == block["id"] and b["anchor"] == block["anchor"]), None)
        if not actual or right > c-1+len(actual["data"][0]):
            continue
        if bottom-top < len(actual["data"]):
            return
        query = parameters.bind_block(block, i, item.source.get("parameters", []), result["parameterValues"])
        start = block.get("offset", 0)
        length = actual.get("limit", 100)
        for offset in range(start+length, actual["total"], length):
            page = datasets.read_dataset(item.owner, {**query, "offset": offset, "limit": length, "version": actual["version"]},
                                         viewer=user, reuse=True, scope=grant.scope or None if grant else None)
            for row in page["data"][1:]:
                yield row[left-c+1:right-c+1]
        return


def _build(job, db, running):
    item, grant = _plan(job)
    columns = {s["column"] for s in item.source.get("parameters", [])
               if s["name"] == job.inputs["name"] and "block" in s}
    reads = datasets.period_reads(columns) if job.inputs["days"] >= 4 else nullcontext()
    # Release the read-only snapshots, date indexes and formula process before Excel writes.
    with reads, reporting.period_renderer() as renderer:
        config = _collect(job, db, running, item, grant, renderer)
    if not config:
        return False
    _excel(job, db, config, running)
    _plan(job)
    return True


def _collect(job, db, running, item, grant, renderer):
    start = date.fromisoformat(job.inputs["from"])
    db.executescript("""
        CREATE TABLE records (part INTEGER, window INTEGER, seq INTEGER, payload TEXT,
            PRIMARY KEY(part, window, seq)) WITHOUT ROWID;
        CREATE TABLE metadata (config TEXT);
    """)
    windows, headers, row_starts = [], [], []
    total = size = 0
    last_check = monotonic()
    for index in range(job.inputs["days"]):
        day = (start + timedelta(days=index)).isoformat()
        if index and (index % 25 == 0 or monotonic()-last_check > 10):
            job.user.refresh_from_db()
            item, grant = _plan(job)
            last_check = monotonic()
        result, layout = _daily(job, item, grant, day)
        matrices = reporting.matrices(result, renderer=renderer)
        daily_tables = tables(layout)
        for part, spec in enumerate(daily_tables + daily_charts(layout)):
            batches = _batches(item, grant, job.user, result, spec)
            chart = spec.get("kind") == "bar"
            if chart:
                if spec["sheet"] >= len(matrices):
                    raise ValidationError("Select an existing worksheet for the chart.")
                matrix = matrices[spec["sheet"]]
                extent = printing.region(spec["range"]) if spec.get("range") else (0, 0, len(matrix), workbook.MAX_COLUMNS)
                heading, daily = charts.chart_data(spec, matrix, extent, day=day, additional=batches)
                labels = heading[1:]
                records = (row[1:] for row in daily)
            else:
                _, labels, rows = printing.sections(matrices, {"sections": [spec]})[0][0]
                records = chain(rows, batches)
            if not index:
                headers.append(["REP-DATE", *labels])
                windows.append([1, 0, 0])
                row_starts.append([0])
            elif labels != headers[part][1:]:
                raise ValidationError(f"The table headings changed on {day}. Use consistent columns across days.")
            state = windows[part]
            for row in records:
                # Aggregated chart values can be Decimals.
                payload = json.dumps([day, *row], ensure_ascii=False, allow_nan=False, default=float)
                length = len(payload.encode())
                if chart and state[1] >= 10000:
                    raise ValidationError("Over 10,000 chart points. Choose a summary such as Sum to group by day.")
                # A chart covers the entire period even when its detail table
                # spans several preview batches.
                if not chart and (state[1] >= WINDOW_ROWS or state[1] and state[2] + length > WINDOW_BYTES):
                    row_starts[part].append(row_starts[part][-1] + state[1])
                    state[:] = [state[0]+1, 0, 0]
                state[1] += 1
                state[2] += length
                size += length
                if not chart or not daily_tables:
                    total += 1
                if size > MAX_BYTES:
                    raise ValidationError("The daily rows exceed 2 GiB. Choose a shorter period.")
                db.execute("INSERT INTO records VALUES (?,?,?,?)", (part, state[0], state[1], payload))
                if (state[1] if chart else total) % 1000 == 0 and not running.exists():
                    return False
        if index % 5 == 0 or index == job.inputs["days"]-1 or monotonic()-last_check > 1:
            db.commit()
            if not running.update(updated=timezone.now(), completed=index+1, rows=total):
                return False
    from . import cell_refs
    config = dict(headers=headers, windows=max(w[0] for w in windows), rowStarts=row_starts, layout=layout, matrices=matrices,
                  references=cell_refs.sources(result["book"]),
                  labels=result["parameterLabels"], definitions=result["parameters"])
    db.execute("INSERT INTO metadata VALUES (?)", (json.dumps(config),))
    db.commit()
    return config


def _excel_borders(style, col, count, header, last):
    """Translate point-based report rules to the discrete line styles in Excel."""
    mode = style.get("borderMode")
    if mode is None:
        return {"bottom": 1, "bottom_color": style["borderColor"]} if "borderColor" in style else {}
    width = style.get("borderWidth", 1)
    line = {"solid": 1 if width <= 1 else 2 if width <= 2 else 5,
            "dashed": 3 if width <= 1 else 8, "dotted": 4, "double": 6}[style.get("borderStyle", "solid")]
    color = style.get("borderColor", "#DCE4E9")
    if mode == "all":
        return {"border": line, "border_color": color}
    sides = {
        "top": mode == "outside" and header,
        "bottom": (mode == "outside" and last or mode == "rows" and not last or mode == "header" and header),
        "left": mode == "outside" and col == 0,
        "right": mode == "outside" and col == count-1 or mode == "columns" and col < count-1,
    }
    attrs = {}
    for side, enabled in sides.items():
        if enabled:
            attrs[side] = line
            attrs[side+"_color"] = color
    return attrs


def _excel_face(props):
    attrs = {dest: props[key] for key, dest in (
        ("bold", "bold"), ("italic", "italic"), ("underline", "underline"), ("color", "font_color"),
        ("size", "font_size"), ("bg", "bg_color")) if key in props}
    if "font" in props:
        attrs["font_name"] = {"sans": "Arial", "serif": "Times New Roman", "mono": "Courier New"}[props["font"]]
    if props.get("align", "auto") != "auto":
        attrs["align"] = props["align"]
    if props.get("align") == "justify":
        attrs["text_wrap"] = True
    if "valign" in props:
        attrs["valign"] = "vcenter" if props["valign"] == "middle" else props["valign"]
    return attrs


def _excel(job, db, config, running):
    """Write once in the worker. Excel sheets split before the row limit."""
    import xlsxwriter
    from . import table_styles
    options = dict(constant_memory=True, strings_to_formulas=False, strings_to_urls=False, use_zip64=True)
    with xlsxwriter.Workbook(str(job.path.with_suffix(".xlsx")), options) as book:
        formats = {}

        def cell_format(**options):
            key = tuple(sorted(options.items()))
            if key not in formats:
                formats[key] = book.add_format(dict(options))
            return formats[key]

        # For chart-only reports export the plotted daily metrics.
        for i, spec in enumerate(tables(config["layout"]) or daily_charts(config["layout"])):
            style = spec.get("tableStyle", {})
            labels = table_styles.headings(config["headers"][i], style, offset=1)
            common = {k: spec[k] for k in ("size", "font") if k in spec}
            common["align"] = style.get("align", "auto")
            header = {**common, "bold": True, "bg": style.get("headerBg", spec.get("color", "#175950")),
                      "color": style.get("headerColor", "#FFFFFF")}
            if "headerSize" in spec:
                header["size"] = spec["headerSize"]
            header.update(style.get("headerStyle", {}))
            body = {**common, "bold": spec.get("bold", False), "color": style.get("bodyColor", spec.get("ink", "#182934")),
                    **style.get("bodyStyle", {})}
            striped = style.get("striped", spec.get("striped", True))
            stripe = {**body, "bg": style.get("stripeBg", "#F2F6F8")} if striped else body
            formatter = table_styles.Formats(style, offset=1)
            plain = not style and not any(k in spec for k in ("size", "font", "ink", "bold", "striped"))
            day_format = cell_format(num_format="dd-mmm-yyyy")
            prepared, rule_faces = {}, {}

            def row_height(faces, heading):
                padding = style.get("headerPadding" if heading else "bodyPadding")
                size = max(f.font_size for f in faces)
                return size+4+2*(padding or 0) if padding is not None or size > 11 else 15

            def band_faces(band, last):
                # Cache the small set of recurring edge and band combinations.
                heading = band is header
                key = (id(band), last)
                if key not in prepared:
                    faces, borders = [], []
                    for c in range(len(labels)):
                        edges = _excel_borders(style, c, len(labels), heading, last)
                        if not heading and not c:
                            edges["num_format"] = "dd-mmm-yyyy"
                        faces.append(cell_format(**edges, **_excel_face({**band, **formatter.columns.get(c, {})})))
                        borders.append(edges)
                    prepared[key] = faces, row_height(faces, heading), borders
                return prepared[key]

            def row_faces(number, values, last):
                band = header if not number else stripe if number % 2 == 0 else body
                faces, height, borders = band_faces(band, last)
                marks = formatter.for_row(number, values)
                if marks is formatter.columns:
                    return faces, height
                result = faces.copy()
                positional = number in formatter.rows or number in formatter.cells
                for c, mark in marks.items():
                    if c >= len(labels) or mark is formatter.columns.get(c):
                        continue
                    if positional:
                        result[c] = cell_format(**borders[c], **_excel_face({**band, **mark}))
                    else:
                        # Only a rule can vary here. Its color combinations are bounded
                        # by the 20 rules per table, even across millions of records.
                        key = (id(band), last, c, mark["bg"], mark["color"], mark.get("bold"))
                        if key not in rule_faces:
                            rule_faces[key] = cell_format(**borders[c], **_excel_face({**band, **mark}))
                        result[c] = rule_faces[key]
                return result, row_height(result, not number) if positional else height

            title = re.sub(r"[\[\]:*?/\\\x00-\x1f]", " ", spec.get("title", "")).strip(" '") or "Report"
            query = db.execute("SELECT payload FROM records WHERE part=? ORDER BY window,seq", (i,))
            record, offset = query.fetchone(), 0
            page = 0
            while True:
                page += 1
                tab = book.add_worksheet(f"{i+1}-{page} {title[:17]}".rstrip("'"))
                tab.freeze_panes(1, 1)
                if "borderMode" in style:
                    tab.hide_gridlines(2)
                # XlsxWriter retains explicit row heights even in constant-memory mode.
                # Use a sheet default, then set just the header and sparse exceptions.
                normal_faces, default_height, _ = band_faces(body, False)
                tab.set_default_row(default_height)
                header_faces, height = row_faces(0, labels, record is None)
                if height != default_height:
                    tab.set_row(0, height)
                for c, (label, face) in enumerate(zip(labels, header_faces)):
                    width = min(255, max(20, 5 + len(str(label))*face.font_size/10, 1.5*normal_faces[c].font_size))
                    tab.set_column(c, c, width)
                    tab.write(0, c, label, face)
                n = 0
                while record is not None and n < 1_048_575:
                    n += 1
                    row = json.loads(record[0])
                    # One-row lookahead gives an outside border to the real final row
                    # on every sheet without buffering the export or counting it first.
                    record = query.fetchone()
                    row[0] = date.fromisoformat(row[0])
                    if not plain:
                        faces, height = row_faces(offset+n, row, record is None or n == 1_048_575)
                        if height != default_height:
                            tab.set_row(n, height)
                        for c, (value, face) in enumerate(zip(row, faces)):
                            tab.write(n, c, value, face)
                    else:
                        tab.write_datetime(n, 0, row[0], day_format)
                        tab.write_row(n, 1, row[1:])
                    if n % 5000 == 0 and not running.exists():
                        return
                tab.autofilter(0, 0, n, len(labels)-1)
                if record is None:
                    break
                offset += n


def process(key):
    running = PeriodRun.objects.filter(pk=key, status="running")
    job = running.select_related("user").first()
    if not job:
        return
    success = False
    try:
        job.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(job.path)) as db:
            if not _build(job, db, running):
                return
        success = bool(running.update(status="ready", updated=timezone.now()))
    except ValidationError as error:
        running.update(status="failed", error=" ".join(error.messages)[:400], updated=timezone.now())
    except (PermissionDenied, ObjectDoesNotExist):
        running.update(status="failed", error="The report or data access changed.", updated=timezone.now())
    except Exception:
        logger.exception("BI period %s failed", key)
        running.update(status="failed", error="Could not build the period. Check the worker log.", updated=timezone.now())
    finally:
        if not success:
            discard(job)


def read(job, window=1, *, meta=False):
    try:
        with closing(sqlite3.connect(job.path.as_uri()+"?mode=ro", uri=True)) as db:
            cfg = json.loads(db.execute("SELECT config FROM metadata").fetchone()[0])
            if meta:
                return cfg["windows"]
            if type(window) is not int or not 1 <= window <= cfg["windows"]:
                raise ValidationError("Choose an available result batch.")
            combined = {}
            for i, spec in enumerate(tables(cfg["layout"])):
                rows = db.execute("SELECT payload FROM records WHERE part=? AND window=? ORDER BY seq", (i, window))
                combined[id(spec)] = [cfg["headers"][i], *(json.loads(row[0]) for row in rows)]
                # Positional formatting belongs to the full range, just as in the XLSX.
                # Keep the repeated heading, and translate data positions for this batch only.
                if window > 1 and "rowStarts" in cfg and len(cfg["rowStarts"][i]) >= window:
                    start = cfg["rowStarts"][i][window-1]
                    style = spec.get("tableStyle", {})
                    for group in ("rows", "cells"):
                        if not style.get(group):
                            continue
                        local = {}
                        for key, properties in style[group].items():
                            number, sep, column = key.partition(":")
                            r = int(number)
                            if r == 0 or start < r < start + len(combined[id(spec)]):
                                local[str(r-start if r else 0)+sep+column] = properties
                        style[group] = local
                # The additional day column changes relative widths.
                spec.pop("widths", None)
            for i, spec in enumerate(daily_charts(cfg["layout"]), start=len(tables(cfg["layout"]))):
                rows = db.execute("SELECT payload FROM records WHERE part=? AND window=1 ORDER BY seq", (i,))
                combined[id(spec)] = [cfg["headers"][i], *(json.loads(row[0]) for row in rows)]
            return cfg, combined
    except (OSError, sqlite3.Error):
        raise ValidationError("The period has expired. Run it again.") from None
