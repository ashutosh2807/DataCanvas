"""Vector charts in the report designer's printable frames."""

from decimal import Decimal
import math

from django.core.exceptions import ValidationError


_INK = "#182934"
_MUTED = "#536979"
_AXIS = "#96AAB7"
_GRID = "#DCE5EA"
_PALETTE = (
    "#20968B", "#E7A339", "#C45849", "#7767A7", "#5DA6C7", "#568745",
    "#BC6C93", "#8C674F", "#A8B44F", "#526FA8", "#EA8454", "#356C71",
)


_AGGREGATES = {"sum": "Sum", "average": "Average", "count": "Count", "min": "Minimum", "max": "Maximum"}


def validate_chart(item, width):
    if (item.get("chart", "bar") not in ("bar", "column", "trend", "area", "pie", "donut")
            or type(item.get("size", 8)) is not int or not 6 <= item.get("size", 8) <= 16):
        raise ValidationError("Check the chart type and label size.")
    if item.get("chartAggregate", "none") not in ("none", *_AGGREGATES):
        raise ValidationError("Choose how to summarize the chart values.")
    extra = item.get("extraYColumns", [])
    if not isinstance(extra, list) or len(extra) > 7:
        raise ValidationError("Choose up to eight value columns per chart.")
    if type(item.get("periodSeries", False)) is not bool:
        raise ValidationError("Choose whether to chart every day in a date range.")
    if item.get("chart") in ("pie", "donut") and (extra or item.get("periodSeries")):
        raise ValidationError("Use a line, area, column or bar chart to compare series or days.")
    columns = [item.get("xColumn", 0), item.get("yColumn", 1), *extra]
    if any(type(c) is not int or not 0 <= c < width for c in columns):
        raise ValidationError("Choose chart columns within the selected range.")
    if len(set(columns)) != len(columns):
        raise ValidationError("Choose different columns for the category and each value series.")


def chart_data(item, matrix, bounds, *, day=None, additional=()):
    """Project selected columns before grouping. A period run supplies the category for each day."""
    from itertools import chain

    top, left, end, right = bounds
    if top >= len(matrix):
        raise ValidationError("Choose a chart range with headings and data.")
    width = min(right, max(map(len, matrix[top:end]))) - left
    validate_chart(item, width)
    columns = [item.get("xColumn", 0), item.get("yColumn", 1), *item.get("extraYColumns", [])]
    method = item.get("chartAggregate", "none")
    if "xColumn" not in item and "yColumn" not in item and len(columns) == 2:
        # Legacy two-column charts ignored empty spacer columns.
        used = sorted({i for row in matrix[top:end] for i, cell in enumerate(row[left:right])
                       if cell is not None and cell != ""})
        if len(used) == 2:
            columns = used

    def cell(row, index):
        return row[index] if index < len(row) else None

    labels = []
    for column in columns:
        value = cell(matrix[top], left + column)
        label = str(value) if value not in (None, "") else f"Column {left+column+1}"
        if labels and method != "none":
            label = f"{_AGGREGATES[method]} of {label}"
        labels.append(label)
    if day:
        labels[0] = "REP-DATE"

    # Keep just one accumulator per category and metric, including for paged
    # period sources. A missing metric never removes its siblings or becomes zero.
    rows, groups = [], {}
    limit = 12 if item.get("chart") in ("pie", "donut") else 10000
    for row in chain((r[left:right] for r in matrix[top+1:end]), additional):
        category = day or cell(row, columns[0])
        values = [cell(row, c) for c in columns[1:]]
        values = [None if v == "" else v for v in values]
        if all(v is None for v in values) and (day or category in (None, "") or method != "none"):
            continue
        if category is None or not str(category).strip():
            raise ValidationError("Choose a category column with a label for each value.")
        if method != "count" and any(v is not None and (
                type(v) not in (int, float, Decimal) or not math.isfinite(v)) for v in values):
            raise ValidationError("Choose numeric value columns or use Count to count nonempty cells.")
        if method == "none":
            rows.append((category, *values))
        else:
            key = " ".join(str(category).split())
            if key not in groups:
                groups[key] = [[None, 0] for _ in values]
            for state, value in zip(groups[key], values):
                if value is None:
                    continue
                state[1] += 1
                if method == "count":
                    state[0] = state[1]
                elif method in ("min", "max"):
                    compare = min if method == "min" else max
                    state[0] = value if state[0] is None else compare(state[0], value)
                else:
                    state[0] = (state[0] or 0) + Decimal(str(value))
        if len(rows) > limit or len(groups) > limit:
            raise ValidationError(f"This chart fits up to {limit:,} categories. Group repeated labels or narrow the range.")
    for category, states in groups.items():
        rows.append((category, *(total / n if method == "average" and n else
                                 n if method == "count" else total for total, n in states)))
    if not rows:
        if day:
            rows.append((day, *([None] * (len(columns) - 1))))
        else:
            raise ValidationError("Choose a chart range with at least one data row below the headings.")
    return labels, rows


def _series(labels, rows, pie):
    if not rows or any(len(row) != len(labels) for row in rows):
        raise ValidationError("Select headings, labels and one or more numeric columns.")
    values = [[] for _ in labels[1:]]
    scale = 0
    try:
        for row in rows:
            for column, raw in zip(values, row[1:]):
                if raw is None and not pie:
                    column.append(None)
                    continue
                value = float(raw)
                if not math.isfinite(value) or (raw and not value):
                    raise ValueError
                scale = max(scale, abs(value))
                column.append(value)
    except (TypeError, ValueError, OverflowError):
        raise ValidationError("Use a finite number for each chart value.") from None
    if not any(v is not None for column in values for v in column):
        raise ValidationError("Choose a range containing numeric data for the chart.")
    if pie and (min(values[0]) < 0 or max(values[0]) == 0):
        raise ValidationError("Pie and donut charts need nonnegative values with at least one positive value.")
    # A shared scale makes all selected series comparable even for signed data.
    scale = scale or 1
    return scale, [[v / scale if v is not None else None for v in column] for column in values]


def _ticks(low, high, scale, count):
    """Choose evenly spaced, round axis values that include zero."""
    target = scale * ((high - low) / count)
    unit = 10.0 ** math.floor(math.log10(target)) if target else 0
    if not unit:
        return [(0, "0")]
    step = unit / scale * next(n for n in (1, 2, 2.5, 5, 10) if n >= target / unit)
    first = math.ceil(low / step - 1e-9)
    last = math.floor(high / step + 1e-9)
    ticks = [max(low, min(i * step, high)) for i in range(first, last + 1)]
    return [(value, f"{value * scale:,.6g}") for value in ticks]


def draw_chart(pdf, item, labels, rows, bounds, fonts, text, rect, fmt, *,
               chart_points=None, page_size=None, item_index=None):
    style = item.get("chart", "bar")
    pt = item.get("size", 8)
    scale, columns = _series(labels, rows, style in ("pie", "donut"))
    values = columns[0]
    count = len(rows)
    x, top, span, depth = bounds
    regular, bold = fonts
    color = item.get("color", "#225876")
    title_size = pt + 3
    height = depth - title_size - 9
    small = "Enlarge the chart, reduce the label size or select fewer rows."
    if span < max(125, 12 * pt) or height < pt + 4:
        raise ValidationError(small)
    heading = (", ".join(labels[1:]) + " by " + labels[0]) if "xColumn" in item or len(columns) > 1 else labels[1]
    text(item.get("title") or heading, x, top - title_size, span, bold, title_size, color)
    bottom = top - depth
    top = bottom + height

    def width(label):
        return pdf.stringWidth(label, regular, pt)

    categories = [" ".join(str(row[0]).split())[:256] for row in rows]
    category_width = max(map(width, categories))
    numbers = []
    if len(columns) == 1 and count <= 40:
        for row in rows:
            number = fmt(row[1])
            numbers.append(number if width(number) <= span * .32 else f"{float(row[1]):.3g}")
    number_width = max(map(width, numbers), default=0)
    low = min(0, min(v for column in columns for v in column if v is not None))
    high = max(0, max(v for column in columns for v in column if v is not None))
    if low == high:
        high = 1

    def relative(left, top, w, h):
        page_width, page_height = page_size
        return [round(v * 100, 5) for v in
                (left / page_width, 1 - top / page_height, w / page_width, h / page_height)]

    def hit(i, box, *, wedge=None, legend=None):
        if chart_points is None:
            return
        point = {"item": item_index, "category": categories[i][:256], "series": labels[1][:256],
                 "value": fmt(rows[i][1])[:320], "box": relative(*box)}
        if style in ("area", "trend"):
            point["dot"] = True
        if legend:
            point["legend"] = relative(*legend)
            point["percent"] = shares[i]
        if wedge:
            cx, cy, r, angle, sweep, hole = wedge
            point["slice"] = [*relative(cx, cy, r, r), angle, sweep, hole]
        chart_points.append(point)

    if style in ("pie", "donut"):
        # A tall frame has room for a larger pie above the legend.
        stacked = height - count * (pt + 4) - pt > span * .55
        diameter = min(span * .85, height - count * (pt + 4) - pt) if stacked else min(height, span * .45)
        legend = span if stacked else span - diameter - 2 * pt
        step = min(2 * pt, (height - diameter - pt if stacked else height) / count)
        if step < pt + 4 or diameter < 6 * pt or legend < 8 * pt:
            raise ValidationError(small)
        cx = x + (span if stacked else diameter) / 2
        cy = top - (diameter if stacked else height) / 2
        start = x + span - legend
        legend_top = top - diameter - pt if stacked else cy + count * step / 2
        total = sum(values)
        colors = [color] + [c for c in _PALETTE if c != color.upper()]
        shares = [f"{value / total:.1%}" for value in values]
        share_width = max(map(width, shares))
        names = legend - share_width - 2.5 * pt
        show_values = names - number_width >= 5 * pt
        if show_values:
            names -= number_width + pt
        pdf.saveState()
        pdf.setStrokeColor("#FFFFFF")
        pdf.setLineWidth(.9)
        pdf.setLineJoin(1)
        angle, radius = 90, diameter / 2 - 1
        hole = .56 if style == "donut" else 0
        for i, value in enumerate(values):
            sweep = 360 * value / total
            middle = legend_top - (i + .5) * step
            entry = (start, middle + step / 2, legend, step)
            # ReportLab cannot construct a zero-angle arc for a vanishingly small slice.
            if sweep > 1e-8:
                pdf.setFillColor(colors[i])
                if hole:
                    # Trace the inner arc in reverse so the page shows through.
                    inner = radius * hole
                    path = pdf.beginPath()
                    path.arc(cx - radius, cy - radius, cx + radius, cy + radius, angle, -sweep)
                    path.arcTo(cx - inner, cy - inner, cx + inner, cy + inner, angle - sweep, sweep)
                    path.close()
                    pdf.drawPath(path, fill=1, stroke=sweep < 360)
                else:
                    pdf.wedge(cx - radius, cy - radius, cx + radius, cy + radius,
                              angle, -sweep, fill=1, stroke=sweep < 360)
                hit(i, (cx - radius, cy + radius, 2 * radius, 2 * radius),
                    wedge=(cx, cy, radius, 90 - angle, sweep, hole), legend=entry)
                angle -= sweep
            else:
                hit(i, entry, legend=entry)
            rect(start, middle + .45 * pt, .9 * pt, .9 * pt, colors[i])
            y = middle - pt * .35
            text(categories[i], start + 1.5 * pt, y, names, regular, pt, _INK)
            if show_values:
                text(numbers[i], x + span - share_width - pt - number_width, y, number_width, regular, pt, _INK, True)
            text(shares[i], x + span - share_width, y, share_width, regular, pt, _MUTED, True)
        pdf.restoreState()
        return

    # Keep every measurement. Only captions and individually painted dots
    # are thinned as the available space per date shrinks.
    colors = [color] + [c for c in _PALETTE if c != color.upper()]
    series_count = len(columns)
    if series_count > 1:
        per_line = min(series_count, max(1, int(span / (pt * 11))))
        stride = span / per_line
        for j, label in enumerate(labels[1:]):
            lx = x + (j % per_line) * stride
            ly = top - (j // per_line) * (pt + 6)
            rect(lx, ly, pt, pt, colors[j])
            text(label, lx + 1.5 * pt, ly - pt * .85, stride - 2 * pt, regular, pt, _INK)
        top -= math.ceil(series_count / per_line) * (pt + 6) + pt
        height = top - bottom
    horizontal = style == "bar"
    compact = count > 40 or series_count > 1 or any(v is None for v in columns[0])
    ticks = _ticks(low, high, scale, max(3, min(6, int((span if horizontal else height) / (pt * 5)))))
    tick_width = max(width(label) for _, label in ticks)
    if horizontal:
        names = min(category_width, span * .32)
        show_values = not compact and height / count >= pt + 4
        left = x + names + pt
        plot = span - names - (number_width if show_values else tick_width / 2) - 2 * pt
        floor = bottom + (0 if show_values else 2 * pt)
        rise = top - floor
        step = rise / count
        slots = min(count, max(1, int(rise / (pt + 4))))
    else:
        left = x + tick_width + pt
        plot = x + span - left
        step = plot / count
        slots = min(count, max(2, int(plot / (min(category_width, 10 * pt) + pt))))
        show_values = not compact and slots == count and step >= number_width + pt * .5 and height >= 9 * pt
        floor = bottom + (3.5 if show_values else 2.2) * pt
        rise = top - floor - pt * .6
    if rise < 5 * pt or plot < 7 * pt:
        raise ValidationError(small)

    def fraction(value):
        return (value - low) / (high - low)

    zero = fraction(0)
    if compact and chart_points is not None:
        # One hover surface per frame. Shared categories and uniform spacing
        # give direct access to any date without a DOM element per value.
        chart_points.append({
            "item": item_index, "track": style, "box": relative(left, floor + rise, plot, rise),
            "colors": colors[:series_count], "series": [label[:256] for label in labels[1:]],
            "categories": [name[:256] for name in categories],
            "values": [[fmt(value)[:320] if value is not None else None for value in row[1:]] for row in rows],
            "positions": [[round(fraction(value), 6) if value is not None else None for value in column]
                          for column in columns],
        })

    def series_paths(column, color):
        # Batch all segments into paths. Break the line at missing readings.
        line = pdf.beginPath()
        fill = pdf.beginPath() if style == "area" else None
        baseline = floor + zero * rise
        dots = []
        for i, value in enumerate(column):
            if value is None:
                continue
            cx = left + step * (i + .5)
            cy = floor + fraction(value) * rise
            first = i == 0 or column[i-1] is None
            last = i == count-1 or column[i+1] is None
            if first:
                line.moveTo(cx, cy)
                if fill:
                    fill.moveTo(cx, baseline)
            else:
                line.lineTo(cx, cy)
            if fill:
                fill.lineTo(cx, cy)
                if last:
                    fill.lineTo(cx, baseline)
                    fill.close()
            if step >= 6 or first and last:
                dots.append((cx, cy))
            if not compact:
                r = min(5, step / 2)
                hit(i, (cx - r, cy + r, 2 * r, 2 * r))
        pdf.saveState()
        if fill:
            pdf.setFillColor(color)
            pdf.setFillAlpha(.18 if series_count == 1 else .1)
            pdf.drawPath(fill, fill=1, stroke=0)
            pdf.setFillAlpha(1)
        pdf.setStrokeColor(color)
        pdf.setLineWidth(1.7 if step >= 5 else 1.05)
        pdf.setLineJoin(1)
        pdf.setLineCap(1)
        pdf.drawPath(line, fill=0, stroke=1)
        pdf.setFillColor("#FFFFFF")
        for cx, cy in dots:
            pdf.circle(cx, cy, max(1, min(2.4, step * .22)), stroke=1, fill=1)
        pdf.restoreState()

    def series_bars(j, column, color):
        bar_span = min(step * (.8 if series_count > 1 or count > 40 else .62), pt * series_count * (2 if horizontal else 6))
        thick = bar_span / series_count
        shift = j * thick - bar_span / 2
        path = pdf.beginPath()
        for i, value in enumerate(column):
            if value is None:
                continue
            start = min(zero, fraction(value))
            length = abs(fraction(value) - zero)
            if horizontal:
                bx, by = left + start * plot, top - step * (i + .5) - shift
                bw, bh = length * plot, thick
            else:
                bx, by = left + step * (i + .5) + shift, floor + (start + length) * rise
                bw, bh = thick, length * rise
            if length:
                path.rect(bx, by - bh, bw, bh)
            if not compact:
                hit(i, (bx, by, max(1, bw), max(1, bh)))
        pdf.setFillColor(color)
        pdf.drawPath(path, fill=1, stroke=0)

    for value, label in ticks:
        if horizontal:
            xx = left + fraction(value) * plot
            if not show_values:
                text(label, xx - tick_width / 2, bottom + pt * .35, tick_width, regular, pt, _MUTED, align="center")
            if not show_values or not value:
                rect(xx - .3, top, .6, rise, _GRID if value else _AXIS)
        else:
            yy = floor + fraction(value) * rise
            text(label, x, yy - pt * .35, tick_width, regular, pt, _MUTED, True)
            rect(left, yy + .3, plot, .6, _GRID if value else _AXIS)
    for j, column in enumerate(columns):
        if style in ("trend", "area"):
            series_paths(column, colors[j])
        else:
            series_bars(j, column, colors[j])
    for slot in range(slots):
        i = round(slot * (count - 1) / max(1, slots - 1))
        if horizontal:
            middle = min(top - pt * .5, max(floor + pt * .5, top - step * (i + .5)))
            text(categories[i], x, middle - pt * .35, names, regular, pt, _INK)
            if show_values:
                text(numbers[i], x + span - number_width, middle - pt * .35, number_width, regular, pt, _INK, True)
        else:
            cx = left + step * (i + .5)
            room = min(width(categories[i]), plot / slots - pt * .5)
            start = left + slot * plot / slots
            end = left + (slot + 1) * plot / slots - pt * .5
            pos = min(end - room, max(start, cx - room / 2))
            if slots < count:
                rect(cx - .3, floor - 1, .6, pt * .4, _AXIS)
            text(categories[i], pos, floor - pt * 1.65, room, regular, pt, _MUTED)
            if show_values:
                size = width(numbers[i])
                text(numbers[i], cx - size / 2, bottom + pt * .35, size, regular, pt, _INK)
