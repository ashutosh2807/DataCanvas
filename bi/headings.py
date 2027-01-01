"""Shared page heading preferences and period captions."""
from datetime import date
import re

from django.core.exceptions import ValidationError

from .expressions import formatted

DATE_FORMATS = ("auto", "DD MMM YYYY", "DD-MM-YYYY", "YYYY-MM-DD", "DD/MM/YYYY", "MMMM YYYY")


def validate(options):
    if not isinstance(options, dict):
        raise ValidationError("Check the header and footer settings.")
    typography = [part + prop for part in ("title", "subtitle", "date", "footer", "page")
                  for prop in ("Bold", "Italic", "Underline")]
    for key in ("titleVisible", "freeHeader", "footerTextVisible", "headerLine", "headerFill", "footerLine", "footerFill", *typography):
        if type(options.get(key, False)) is not bool:
            raise ValidationError("Choose which heading styles to apply.")
    for key in ("pageColor", "titleColor", "subtitleColor", "headerBackground", "headerLineColor", "footerColor",
                "footerBackground", "footerLineColor", "dateColor"):
        color = options.get(key, "#000000")
        if not isinstance(color, str) or not re.fullmatch("#[0-9a-fA-F]{6}", color):
            raise ValidationError("Choose a valid heading color.")
    for key in ("titleAlign", "subtitleAlign", "footerAlign"):
        if options.get(key, "left") not in ("left", "center", "right"):
            raise ValidationError("Choose a heading alignment.")
    for key in ("headerFont", "footerFont"):
        if options.get(key, "sans") not in ("sans", "serif", "mono"):
            raise ValidationError("Choose a heading font.")
    for key in ("headerLineStyle", "footerLineStyle"):
        if options.get(key, "solid") not in ("solid", "double", "dashed", "dotted"):
            raise ValidationError("Choose a supported divider style.")
    for key, lo, hi in (("marginTop", 8, 108), ("marginBottom", 8, 108), ("marginLeft", 8, 108),
                        ("marginRight", 8, 108), ("headerHeight", 54, 140), ("footerHeight", 40, 115),
                        ("footerLineSize", 1, 5), ("subtitleSize", 7, 14), ("dateSize", 7, 14), ("dateWidth", 60, 240),
                        ("pageWidth", 50, 240), ("headerLineSize", 1, 5)):
        value = options.get(key, lo)
        if type(value) is not int or not lo <= value <= hi:
            title = re.sub(r'([A-Z])', r' \1', key).lower()
            raise ValidationError(f"Use {lo} to {hi} points for {title}.")
    for key in ("dateText", "pageText", "rangeText"):
        value = options.get(key, "")
        if not isinstance(value, str) or len(value) > 256:
            raise ValidationError("Use up to 256 characters for each heading.")
    if options.get("dateFormat", "auto") not in DATE_FORMATS:
        raise ValidationError("Choose a date format for the heading.")
    if options.get("rangePosition", "before") not in ("before", "after", "replace", "hide"):
        raise ValidationError("Choose where to show the date range.")


def subtitle(settings, period=False):
    """Compose before expanding report parameters, keeping reader values literal."""
    value = settings.get("subtitle", "")
    style = settings.get("heading", {})
    position = style.get("rangePosition", "before")
    if not period or position == "hide" or "periodRange" not in settings:
        return value
    try:
        start, end = (date.fromisoformat(day) for day in settings["periodRange"])
    except (TypeError, ValueError):
        raise ValidationError("Check the report period dates.") from None
    pattern = style.get("dateFormat", "auto")
    if pattern == "auto":
        pattern = "YYYY-MM-DD"
    caption = style.get("rangeText") or "{from} – {to}"
    caption = caption.replace("{from}", formatted(start, pattern)).replace("{to}", formatted(end, pattern))
    if position == "replace" or not value:
        return caption
    return " / ".join((caption, value) if position == "before" else (value, caption))
