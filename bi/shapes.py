"""Text frames and vector shapes for the printed report designer."""

import re

from django.core.exceptions import ValidationError


# Vertices in fractions of the frame, measured from its bottom left.
_POLYGONS = {
    "triangle": ((0, 0), (.5, 1), (1, 0)),
    "diamond": ((0, .5), (.5, 1), (1, .5), (.5, 0)),
    "hexagon": ((0, .5), (.25, 1), (.75, 1), (1, .5), (.75, 0), (.25, 0)),
    "arrow": ((0, .25), (.6, .25), (.6, 0), (1, .5), (.6, 1), (.6, .75), (0, .75)),
}


def validate(item):
    """Validate additional appearance settings before saving or printing."""
    kind = item["kind"]
    if kind not in ("box", "line", "label", "link", "field"):
        return
    width = item.get("strokeWidth", 1.5 if kind == "line" else 0)
    if type(width) not in (float, int) or not 0 <= width <= 12 or (kind == "line" and not width):
        raise ValidationError("Choose a stroke width up to 12 points. Lines need a positive width.")
    for key in ("background", "stroke"):
        value = item.get(key, "#225876")
        if not isinstance(value, str) or not re.fullmatch("#[0-9a-fA-F]{6}", value):
            raise ValidationError("Choose a valid background and border color.")
    if any(type(item.get(key, False)) is not bool for key in ("filled", "underline", "wrap")):
        raise ValidationError("Check the fill, underline and text wrapping options.")
    if kind == "box":
        if item.get("shape", "rect") not in ("rect", "rounded", "ellipse", *_POLYGONS):
            raise ValidationError("Choose a valid shape.")
        if not item.get("filled", True) and not width:
            raise ValidationError("Add a fill or a stroke to the shape.")
    if kind in ("label", "field", "link"):
        padding = item.get("padding", 0)
        if type(padding) is not int or not 0 <= padding <= 48:
            raise ValidationError("Use 0 to 48 points of padding.")
        if item.get("valign", "top") not in ("top", "middle", "bottom"):
            raise ValidationError("Choose a valid vertical alignment.")


def _frame(pdf, item, bounds, color, shape="rect"):
    x, top, w, h = bounds
    border = item.get("strokeWidth", 0)
    fill = item.get("filled", item["kind"] == "box" or "background" in item)
    if not (fill or border):
        return
    if border >= min(w, h):
        raise ValidationError("Enlarge the frame or choose a narrower stroke.")
    # The PDF stroke is centered on its path. Keep it inside the resize handles.
    x, y = x + border / 2, top - h + border / 2
    w, h = w - border, h - border
    pdf.saveState()
    if fill:
        pdf.setFillColor(color)
    if border:
        pdf.setLineWidth(border)
        pdf.setStrokeColor(item.get("stroke", "#225876"))
        pdf.setLineJoin(1)
    paint = {"stroke": int(bool(border)), "fill": int(fill)}
    if shape == "rect":
        pdf.rect(x, y, w, h, **paint)
    elif shape == "rounded":
        pdf.roundRect(x, y, w, h, min(12, w / 4, h / 4), **paint)
    elif shape == "ellipse":
        pdf.ellipse(x, y, x + w, y + h, **paint)
    else:
        path = pdf.beginPath()
        for i, (u, v) in enumerate(_POLYGONS[shape]):
            point = path.lineTo if i else path.moveTo
            point(x + w * u, y + h * v)
        path.close()
        pdf.drawPath(path, **paint)
    pdf.restoreState()


def draw_shape(pdf, item, bounds, color):
    if item["kind"] == "line":
        x, top, span, depth = bounds
        width = min(depth, item.get("strokeWidth", 1.5))
        pdf.setFillColor(color)
        pdf.rect(x, top - width, span, width, stroke=0, fill=1)
    else:
        _frame(pdf, item, bounds, color, item.get("shape", "rect"))


def _lines(value, wrap, span, font, pt):
    from reportlab.lib.textsplit import wordSplit
    from reportlab.lib.utils import simpleSplit
    from reportlab.pdfbase.pdfmetrics import stringWidth

    # Preserve explicit breaks and blank lines, even when automatic wrapping is on.
    for paragraph in value.splitlines() or [""]:
        if not wrap:
            yield " ".join(paragraph.split())
            continue
        for line in simpleSplit(paragraph, font, pt, span) or [""]:
            if stringWidth(line, font, pt) <= span:
                yield line
            else:
                # simpleSplit leaves long words such as reference numbers intact.
                for _, part in wordSplit(line, span, font, pt):
                    yield part


def draw_text(pdf, item, bounds, value, fonts, color, text, *, measure=False):
    from reportlab.pdfbase.pdfmetrics import getAscentDescent

    x, top, span, depth = bounds
    inset = item.get("padding", 0) + item.get("strokeWidth", 0)
    x, top, span, depth = x + inset, top - inset, span - 2 * inset, depth - 2 * inset
    pt = item.get("size", 12)
    font = fonts[int(item.get("bold", False))]
    align = item.get("align", "left")
    vertical = item.get("valign", "top")
    underline = item.get("underline", item["kind"] == "link")
    if span <= 0 or (not measure and depth <= 0):
        raise ValidationError("Enlarge the text box or reduce its padding or border.")

    # Preserve the baseline of older, unframed labels. For framed and vertically
    # aligned text reserve room for descenders and the underline above the border.
    ascent, descent = pt, 0
    if inset or vertical != "top" or item.get("filled", "background" in item):
        ascent, descent = getAscentDescent(font, pt)
        if underline:
            descent = min(descent, -2)
    leading = max(pt + 2, ascent - descent)
    lines = []
    def wrapped_lines():
        for paragraph in value.splitlines() or [""]:
            parts = list(_lines(paragraph, item.get("wrap", False), span, font, pt))
            for i, part in enumerate(parts):
                yield part, align == "justify" and i+1 < len(parts)

    for line, justify in wrapped_lines():
        height = ascent - descent + len(lines) * leading
        if not measure and height > depth + 1e-7:
            raise ValidationError("Increase the text box height or reduce its font size or padding.")
        length = pdf.stringWidth(line, font, pt)
        if length > span:
            raise ValidationError("Widen the text box, enable wrapping or reduce its font size.")
        lines.append((line, length, justify))

    if measure:
        return height + 2 * inset
    _frame(pdf, item, bounds, item.get("background", "#E5EFF4"))
    baseline = top - ascent - (depth - height) * {"top": 0, "middle": .5, "bottom": 1}[vertical]
    offset = {"left": 0, "center": .5, "right": 1, "justify": 0}[align]
    for line, length, justify in lines:
        pos = x + (span - length) * offset
        text(line, pos, baseline, span, font, pt, color,
             align="justify" if justify else "left", underline=underline)
        baseline -= leading
