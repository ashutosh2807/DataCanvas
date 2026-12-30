"""Single-series vector charts in the report designer's printable frames."""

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
    x, y = item.get("xColumn", 0), item.get("yColumn", 1)
    if any(type(c) is not int or not 0 <= c < width for c in (x, y)):
        raise ValidationError("Choose both chart columns within the selected range.")
    if x == y:
        raise ValidationError("Choose different columns for the chart categories and values.")


def chart_data(item, matrix, bounds):
    """Project by position before dropping empty columns. Offsets travel with a moved table."""
    top, left, end, right = bounds
    if top >= len(matrix):
        raise ValidationError("Choose a chart range with headings and data.")
    width = min(right, max(map(len, matrix[top:end]))) - left
    validate_chart(item, width)
    x, y = item.get("xColumn", 0), item.get("yColumn", 1)
    method = item.get("chartAggregate", "none")
    if "xColumn" not in item and "yColumn" not in item:
        # Legacy two-column charts ignored empty spacer columns.
        used = sorted({i for row in matrix[top:end] for i, cell in enumerate(row[left:right])
                       if cell is not None and cell != ""})
        if len(used) == 2:
            x, y = used
    x, y = left + x, left + y

    def cell(row, index):
        return row[index] if index < len(row) else None

    labels = []
    for column in (x, y):
        value = cell(matrix[top], column)
        labels.append(str(value) if value not in (None, "") else f"Column {column+1}")
    limit = 12 if item.get("chart") in ("pie", "donut") else 40
    rows, groups = [], {}
    for row in matrix[top+1:end]:
        category, value = cell(row, x), cell(row, y)
        if value in (None, "") and (category in (None, "") or method != "none"):
            continue
        if category is None or not str(category).strip():
            raise ValidationError("Choose a category column with a label for each value.")
        if method != "count" and (type(value) not in (int, float, Decimal) or not math.isfinite(value)):
            raise ValidationError("Choose a numeric value column or use Count to count nonempty cells.")
        if method == "none":
            rows.append((category, value))
        else:
            key = " ".join(str(category).split())
            groups.setdefault(key, []).append(value)
        if len(rows) > limit or len(groups) > limit:
            raise ValidationError(f"This chart fits up to {limit} points. Group repeated categories or narrow the range.")
    if method != "none":
        labels[1] = f"{_AGGREGATES[method]} of {labels[1]}"
        for category, values in groups.items():
            if method == "count":
                value = len(values)
            elif method in ("min", "max"):
                value = (min if method == "min" else max)(values)
            else:
                # Keep decimal totals precise, including mixed integers and floats.
                value = sum(Decimal(str(v)) for v in values)
                if method == "average":
                    value /= len(values)
            rows.append((category, value))
    if not rows:
        raise ValidationError("Choose a chart range with at least one data row below the headings.")
    return labels, rows


def _series(labels, rows, pie):
    limit = 12 if pie else 40
    if (len(labels) != 2 or not 1 <= len(rows) <= limit
            or any(len(row) != 2 or row[0] is None or not str(row[0]).strip() for row in rows)):
        raise ValidationError(f"Select headings, labels and one numeric column with up to {limit} rows.")
    values = []
    try:
        for _, raw in rows:
            if type(raw) not in (float, int, Decimal):
                raise ValueError
            value = float(raw)
            if not math.isfinite(value) or (raw and not value):
                raise ValueError
            values.append(value)
    except (ValueError, OverflowError):
        raise ValidationError("Use a finite number for each chart value.") from None
    if pie and (min(values) < 0 or max(values) == 0):
        raise ValidationError("Pie and donut charts need nonnegative values with at least one positive value.")
    # Scale before adding values or subtracting extremes to avoid overflow.
    scale = max(map(abs, values)) or 1
    return scale, [v / scale for v in values]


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
    scale, values = _series(labels, rows, style in ("pie", "donut"))
    count = len(rows)
    x, top, span, depth = bounds
    regular, bold = fonts
    color = item.get("color", "#225876")
    title_size = pt + 3
    height = depth - title_size - 9
    small = "Enlarge the chart, reduce the label size or select fewer rows."
    if span < max(125, 12 * pt) or height < pt + 4:
        raise ValidationError(small)
    heading = labels[1] + " by " + labels[0] if "xColumn" in item else labels[1]
    text(item.get("title") or heading, x, top - title_size, span, bold, title_size, color)
    bottom = top - depth
    top = bottom + height

    def width(label):
        return pdf.stringWidth(label, regular, pt)

    categories = [" ".join(str(row[0]).split()) for row in rows]
    category_width = max(map(width, categories))
    numbers = []
    for _, value in rows:
        number = fmt(value)
        numbers.append(number if width(number) <= span * .32 else f"{float(value):.3g}")
    number_width = max(map(width, numbers))
    low, high = min(0, min(values)), max(0, max(values))
    if low == high:
        high = 1

    # Express the exact PDF mark in percentages of the displayed page. Only
    # collect the two selected columns and bound text from large workbook cells.
    def hit(i, box, *, wedge=None, legend=None):
        if chart_points is None:
            return
        page_width, page_height = page_size

        def relative(left, top, w, h):
            return [round(v * 100, 5) for v in
                    (left / page_width, 1 - top / page_height, w / page_width, h / page_height)]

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

    if style == "bar":
        step = height / count
        names = min(category_width, span * .32)
        plot = span - names - number_width - 2 * pt
        if step < pt + 4 or plot < 4 * pt:
            raise ValidationError(small)
        axis = x + names + pt - low * plot / (high - low)
        rect(axis - .35, top, .7, height, _AXIS)
        thickness = min(step * .58, 2 * pt)
        for i, value in enumerate(values):
            middle = top - step * (i + .5)
            length = value * plot / (high - low)
            if length:
                rect(axis + min(0, length), middle + thickness / 2, abs(length), thickness, color)
            hit(i, (axis + min(0, length), middle + thickness / 2, max(1, abs(length)), thickness))
            text(categories[i], x, middle - pt * .35, names, regular, pt, _INK)
            text(numbers[i], x + span - number_width, middle - pt * .35, number_width, regular, pt, _INK, True)
        return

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

    # Columns, lines and areas share the same axes. Keep every point when the
    # categories are dense, spacing the captions to avoid collisions.
    ticks = _ticks(low, high, scale, max(3, min(6, int(height / (pt * 3)))))
    tick_width = max(width(label) for _, label in ticks)
    left = x + tick_width + pt
    plot = x + span - left
    step = plot / count
    slots = min(count, max(2, int(plot / (min(category_width, 5 * pt) + pt * .5))))
    show_values = slots == count and step >= number_width + pt * .5 and height >= 9 * pt
    floor = bottom + (3.5 if show_values else 2.2) * pt
    rise = top - floor - pt * .6
    if step < 5 or rise < 5 * pt or plot < 7 * pt:
        raise ValidationError(small)

    def y_pos(value):
        return floor + (value - low) * rise / (high - low)

    points = [(left + step * (i + .5), y_pos(v)) for i, v in enumerate(values)]
    zero = y_pos(0)
    if style == "area" and count > 1:
        pdf.saveState()
        pdf.setFillColor(color)
        pdf.setFillAlpha(.2)
        path = pdf.beginPath()
        path.moveTo(points[0][0], zero)
        for cx, y in points:
            path.lineTo(cx, y)
        path.lineTo(points[-1][0], zero)
        path.close()
        pdf.drawPath(path, fill=1, stroke=0)
        pdf.restoreState()
    for value, label in ticks:
        y = y_pos(value)
        text(label, x, y - pt * .35, tick_width, regular, pt, _MUTED, True)
        rect(left, y + .3, plot, .6, _GRID if value else _AXIS)
    if style == "column":
        thickness = min(step * .62, pt * 6)
        for i, (cx, y) in enumerate(points):
            if y != zero:
                rect(cx - thickness / 2, max(y, zero), thickness, abs(y - zero), color)
            hit(i, (cx - thickness / 2, max(y, zero), thickness, max(1, abs(y - zero))))
    else:
        pdf.saveState()
        pdf.setStrokeColor(color)
        pdf.setLineWidth(1.7)
        pdf.setLineCap(1)
        for (a, b), (c, d) in zip(points, points[1:]):
            pdf.line(a, b, c, d)
        pdf.setFillColor("#FFFFFF")
        r = min(5, step / 2)
        for i, (cx, y) in enumerate(points):
            pdf.circle(cx, y, min(2.4, step * .22), stroke=1, fill=1)
            hit(i, (cx - r, y + r, 2 * r, 2 * r))
        pdf.restoreState()
    for slot in range(slots):
        i = round(slot * (count - 1) / max(1, slots - 1))
        room = min(width(categories[i]), plot / slots - pt * .5)
        start = left + slot * plot / slots
        end = left + (slot + 1) * plot / slots - pt * .5
        pos = min(end - room, max(start, points[i][0] - room / 2))
        if slots < count:
            rect(points[i][0] - .3, floor - 1, .6, pt * .4, _AXIS)
        text(categories[i], pos, floor - pt * 1.65, room, regular, pt, _MUTED)
    if show_values:
        for (cx, _), number in zip(points, numbers):
            size = width(number)
            text(number, cx - size / 2, bottom + pt * .35, size, regular, pt, _INK)
