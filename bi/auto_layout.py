"""Fit report objects in the designer's integer, 1,000-unit coordinate space."""
from math import ceil

from django.core.exceptions import ValidationError


def intersects(a, b):
    return a["x"] < b["x"] + b["w"] and b["x"] < a["x"] + a["w"]


def arrange(items, heights, reserved, area, text_heights):
    """Keep horizontal lanes. Fit wrapped rows and reserve room for later objects.

    heights contains measured (minimum, desired) table depths in PDF points.
    The source objects must stay unchanged for editing, future datasets and undo.
    """
    def units(points):
        return max(2, ceil(1000 * points / area - 1e-8))

    gap = units(4)
    frames = {}
    desired = {}
    for item in items:
        key = id(item)
        frame = frames[key] = {k: item[k] for k in ("x", "y", "w", "h")}
        if key in heights:
            minimum, natural = heights[key]
            frame["h"] = units(minimum)
            desired[key] = units(natural)
        elif key in text_heights:
            frame["h"] = max(frame["h"], units(text_heights[key]))

    # If a heading has been dropped on a table's first row, place it above.
    order = sorted(frames, key=lambda k: frames[k]["y"] + (frames[k]["h"] // 2 if k in heights else 0))
    latest = {}
    for i in reversed(range(len(order))):
        key = order[i]
        f = frames[key]
        limit = min((latest[j] - gap for j in order[i+1:] if intersects(f, frames[j])), default=1000)
        latest[key] = limit - f["h"]

    for i, key in enumerate(order):
        f = frames[key]
        earlier = [frames[j] for j in order[:i]]
        start = max((p["y"] + p["h"] + gap for p in earlier if intersects(f, p)), default=0)
        for p in reserved:
            if not intersects(f, p):
                continue
            # A movable date or title can occupy the line above a subtitle.
            if key not in heights and max(f["y"], start) + f["h"] <= p["y"] + 1:
                continue
            start = max(start, p["y"] + p["h"] + gap)
        if start > latest[key]:
            raise ValidationError("These objects cannot fit together. Move one to another page, "
                                  "widen the table or reduce the font size.")
        f["y"] = min(latest[key], max(start, f["y"]))

    # Grow each table only into free space. Later fragments can use the full
    # page, so there is no need to push unrelated objects onto another page.
    for i, key in enumerate(order):
        if key in desired:
            f = frames[key]
            bottom = min((frames[j]["y"] - gap for j in order[i+1:] if intersects(f, frames[j])), default=1000)
            f["h"] = min(desired[key], bottom - f["y"])
    return frames


def continuation(tables, reserved, area):
    """Give each pending table its largest free interval around repeated objects."""
    gap = ceil(4000 / area)
    frames = {}
    for item in tables:
        if any(intersects(item, f) for f in frames.values()):
            continue  # Stacked tables take turns. Side-by-side tables continue together.
        obstacles = sorted((f for f in reserved if intersects(item, f)), key=lambda f: f["y"])
        spaces = []
        top = 0
        for f in obstacles:
            spaces.append((f["y"] - gap - top, top))
            top = max(top, f["y"] + f["h"] + gap)
        depth, y = max([*spaces, (1000 - top, top)])
        if depth <= 0:
            raise ValidationError("Leave room for the table on following pages by turning off repeating objects.")
        frames[id(item)] = dict(x=item["x"], w=item["w"], y=y, h=depth)
    return frames
