"""Paginated detail bands. The preview is rasterized from the PDF itself."""
from decimal import Decimal
from functools import lru_cache
from io import BytesIO
from pathlib import Path
import re
from threading import Lock

from django.core.exceptions import ValidationError
from django.utils import timezone

from .workbook import MAX_COLUMNS, cell_position, check_shape, check_size
from . import auto_layout, cell_refs, expressions, headings, manual_table, shapes, table_styles
from .charts import chart_data, draw_chart, validate_chart
from .media import draw_image, image_bytes, web_link

# PDFium cannot be entered by two threads in one process.
_pdf_lock = Lock()

# Process author-supplied labels once. Never rescan parameter values, cell
# contents or hyperlink targets. A URL in the middle of a label is literal too.
_REPORT_TOKEN = re.compile(
    r"(?P<url>(?:[a-z][a-z0-9+.-]*://|www\.|mailto:)\S+)"
    r"|\[=(?P<expression>[^\]\r\n]*)\]"
    r"|(?P<page>\{page\})"
    r"|(?P<date>\{\s*date\s*(?P<days>[+-]\s*\d+(?:\.\d+)?)?\s*\})"
    + cell_refs.TOKEN +
    r"|(?<![\w$#:])(?::(?P<bind>[\w$#]+)|"
    r"\{\s*(?P<braced>[\w$#]+)\s*(?P<offset>[+-]\s*\d+(?:\.\d+)?)?\s*\}(?![\w$#]))",
    re.IGNORECASE,
)


def _label(value, parameters, date, page, *, date_format=None, resolve=None):
    def replace(match):
        if match["url"]:
            return match[0]
        if match["cell"]:
            key = match["address"].casefold()
            if not match["scope"] and key in parameters:
                return parameters[key]
            return resolve(match) if resolve else match[0]
        if match["expression"] is not None:
            return expressions.evaluate(match["expression"], parameters, date, page, date_format=date_format)
        if match["page"]:
            return str(page)
        if match["date"]:
            return expressions.date_token(date, match["days"], generated=True, pattern=date_format)
        name = (match["bind"] or match["braced"]).casefold()
        if match["offset"] and name in parameters:
            return expressions.date_token(parameters[name], match["offset"], pattern=date_format)
        return parameters.get(name, match[0])
    # Bound expansion when a template repeats a large referenced cell.
    remaining = 32767
    def bounded(match):
        nonlocal remaining
        result = replace(match)
        remaining -= len(result)
        if remaining < 0:
            raise ValidationError("Shorten the workbook values used in this report text.")
        return result
    return _REPORT_TOKEN.sub(bounded, value)


def template(settings, *, assets=None):
    if not isinstance(settings, dict):
        raise ValidationError("Invalid report template.")
    check_size(settings, 4 * 1024**2)
    headings.validate(settings.get("heading", {}))
    for key in ("headerVisible", "footerVisible", "dateVisible", "pageNumbers", "autoAdjust"):
        if type(settings.get(key, True)) is not bool:
            raise ValidationError("Choose which page elements to display.")
    for key, lo, hi in (("headerSize", 6, 48), ("footerSize", 7, 12)):
        if type(settings.get(key, lo)) is not int or not lo <= settings.get(key, lo) <= hi:
            raise ValidationError("Check the header and footer font sizes.")
    for key in ("title", "subtitle", "footer", "accent", "paper", "orientation"):
        if not isinstance(settings.get(key, ""), str) or len(settings.get(key, "")) > 256:
            raise ValidationError("Check the report labels and layout.")
    if not re.fullmatch("#[0-9a-fA-F]{6}", settings.get("accent", "#225876")):
        raise ValidationError("Choose a valid report color.")
    if settings.get("density", "normal") not in ("compact", "normal", "large"):
        raise ValidationError("Choose a valid row spacing.")
    if settings.get("paper", "A4") not in ("A4", "A3", "Letter") or settings.get("orientation", "portrait") not in ("portrait", "landscape"):
        raise ValidationError("Choose a valid page size and orientation.")
    sections = settings.get("sections", [])
    if not isinstance(sections, list) or len(sections) > 24:
        raise ValidationError("Use up to 24 report tables.")
    for spec in sections:
        if not isinstance(spec, dict) or type(spec.get("sheet")) is not int or not 0 <= spec["sheet"] < 12:
            raise ValidationError("Select a worksheet for each table.")
        if not isinstance(spec.get("title", ""), str) or len(spec.get("title", "")) > 160:
            raise ValidationError("Use up to 160 characters for each table title.")
        if not isinstance(spec.get("range", ""), str):
            raise ValidationError("Enter a range such as A1:D12.")
        if spec.get("range"):
            region(spec["range"])
        if spec.get("position", "below") not in ("below", "beside", "page"):
            raise ValidationError("Choose how to place each report table.")
        if type(spec.get("total", False)) is not bool:
            raise ValidationError("Choose whether to total numeric columns.")
        table_styles.validate(spec.get("tableStyle", {}))
        if "manual" in spec:
            manual_table.validate(spec)
    if settings.get("layout", "flow") not in ("flow", "design"):
        raise ValidationError("Choose a report layout.")
    page_count = settings.get("pageCount", 1)
    if type(page_count) is not int or not 1 <= page_count <= 100:
        raise ValidationError("Use between 1 and 100 designed pages.")
    items = settings.get("items", [])
    if not isinstance(items, list) or len(items) > 480:
        raise ValidationError("Use up to 480 objects in the report.")
    per_page = [0] * page_count
    tables, pixels, link_bytes = {}, 0, 0
    for index, item in enumerate(items):
        if not isinstance(item, dict) or item.get("kind") not in ("table", "label", "field", "line", "box", "bar", "image", "link"):
            raise ValidationError("Choose a valid report object.")
        if "manual" in item and item["kind"] != "table":
            raise ValidationError("Only a table can contain editable cells.")
        if "dateFormat" in item and (item["kind"] != "label" or item["dateFormat"] not in headings.DATE_FORMATS):
            raise ValidationError("Choose a supported date format for the date text box.")
        page = item.get("page", 1)
        if type(page) is not int or not 1 <= page <= page_count:
            raise ValidationError("Choose an existing page for each object.")
        per_page[page - 1] += 1
        if per_page[page - 1] > 48:
            raise ValidationError("Use up to 48 objects on each page.")
        shapes.validate(item)
        for key in ("x", "y", "w", "h"):
            if type(item.get(key)) is not int or not 0 <= item[key] <= 1000:
                raise ValidationError("Use whole numbers for object positions.")
        if (min(item["w"], item["h"]) < 2 or item["x"] + item["w"] > 1000
                or item["y"] + item["h"] > 1000):
            raise ValidationError("Keep each object inside the printable area.")
        if item["kind"] in ("table", "bar"):
            tables.setdefault(page, []).append(item)
        if item["kind"] == "table":
            if (item.get("spacing", "normal") not in ("compact", "normal", "large")
                    or any(type(item.get(k, False)) is not bool for k in ("striped", "grid"))
                    or not re.fullmatch("#[0-9a-fA-F]{6}", str(item.get("ink", "#182934")))
                    or any(type(item.get(k, 10)) is not int or not 6 <= item.get(k, 10) <= 28
                           for k in ("headerSize", "size", "titleSize"))):
                raise ValidationError("Check the table colors, spacing and font sizes.")
            weights = item.get("widths", [])
            if (not isinstance(weights, list) or len(weights) > 100 or
                    any(type(v) not in (float, int) or not 0 < v <= 1000 for v in weights)):
                raise ValidationError("Enter positive column widths.")
        elif item["kind"] == "image":
            if item.get("fit", "contain") not in ("contain", "cover", "stretch"):
                raise ValidationError("Choose how to fit the image.")
            raw, count = image_bytes(item)
            pixels += count
            if pixels > 12000000:
                raise ValidationError("Reduce the size or number of images in this report.")
            if assets is not None:
                assets[index] = raw
        elif item["kind"] == "field":
            if type(item.get("sheet")) is not int or not 0 <= item["sheet"] < 12:
                raise ValidationError("Choose the worksheet for the field.")
            check_shape(*cell_position(str(item.get("cell", ""))))
        if item["kind"] == "link" or item["kind"] == "image" and item.get("url"):
            link_bytes += len(web_link(item.get("url")).encode("unicode_escape"))
            if link_bytes > 3500 or item["kind"] == "link" and not str(item.get("text", "")).strip():
                raise ValidationError("Give each link a label and keep the total URL length under 3,500 characters.")
        if (not isinstance(item.get("text", ""), str) or len(item.get("text", "")) > (4096 if item["kind"] == "label" else 512)
                or item.get("font", "sans") not in ("sans", "serif", "mono")
                or not re.fullmatch("#[0-9a-fA-F]{6}", str(item.get("color", "#162D39")))
                or type(item.get("size", 12)) is not int or not 6 <= item.get("size", 12) <= 48
                or item.get("align", "left") not in ("left", "center", "right", "justify")
                or item.get("format", "general") not in ("general", "number", "percent")
                or any(type(item.get(key, False)) is not bool for key in ("bold", "italic", "repeat"))):
            raise ValidationError("Check the object text and appearance.")
    for group in tables.values():
        template({"sections": group})
        for item in group:
            if item["kind"] == "bar":
                _, left, _, right = region(item["range"]) if item.get("range") else (0, 0, 0, MAX_COLUMNS)
                validate_chart(item, right - left)
    return settings


def region(value):
    parts = value.strip().upper().split(":")
    if len(parts) != 2:
        raise ValidationError("Enter a range with the headings in its first row, such as A3:C50.")
    r, c = cell_position(parts[0])
    end, right = cell_position(parts[1])
    check_shape(end, right)
    if r > end or c > right:
        raise ValidationError("Start each range at its top-left cell.")
    return r-1, c-1, end, right


def sections(matrices, settings, tables=None, *, tokens=None):
    bands = []
    for spec in settings.get("sections") or [{"sheet": 0}]:
        position = spec.get("position")
        if not bands or position != "beside" or len(bands[-1]) == 2:
            bands.append([])
        if "manual" in spec:
            names, records = manual_table.values(spec["manual"], tokens)
            bands[-1].append((spec, names, records))
            continue
        if spec["sheet"] >= len(matrices):
            raise ValidationError("A worksheet was removed. Choose another sheet for this table.")
        combined = (tables or {}).get(id(spec))
        rows = combined if combined is not None else matrices[spec["sheet"]]
        if combined is None and spec.get("range"):
            start, left, end, right = region(spec["range"])
            rows = [row[left:right] for row in rows[start:end]]
        if not rows:
            raise ValidationError("The selected report range is empty.")
        # Keep columns with at least a label or one filled cell.
        active = sorted({c for row in rows for c, value in enumerate(row) if value is not None and value != ""})
        if not active:
            raise ValidationError("Choose a range with at least one value.")
        def pick(row):
            return [row[i] if i < len(row) else None for i in active]
        names = [str(v) if v is not None and v != "" else f"Column {i+1}" for i, v in enumerate(pick(rows[0]))]
        records = [pick(row) for row in rows[1:]]
        records = [row for row in records if any(v is not None and v != "" for v in row)]
        bands[-1].append((spec, names, records))
    return bands


def _column_bands(bands, usable, gap):
    """Page a wide automatic table horizontally, repeating its first column."""
    # A fixed design or a custom style can have column-specific formatting,
    # grouped headers and rules. Never silently remap those columns.
    capacity = max(2, int(usable // 60))
    for band in bands:
        lane = (usable - (len(band)-1)*gap)/len(band)
        if all(len(names)*34 <= lane for _, names, _ in band):
            yield band
            continue
        for spec, names, rows in band:
            if len(names)*34 <= usable or spec.get("tableStyle") or "manual" in spec:
                yield [(spec, names, rows)]
                continue
            for start in range(1, len(names), capacity-1):
                end = min(start + capacity-1, len(names))
                label = f"Columns {start+1}–{end} of {len(names)}"
                if spec.get("title"):
                    label = f'{spec["title"]} · {label}'
                part = dict(spec, position="page", title=label)
                yield [(part, names[:1] + names[start:end], [row[:1] + row[start:end] for row in rows])]


@lru_cache(maxsize=1)
def _fonts():
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.ttfonts import TTFont
    from reportlab import __file__ as rl
    for directory, fonts in (
        (Path("C:/Windows/Fonts"), ("arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf")),
        (Path("/usr/share/fonts/truetype/dejavu"), ("DejaVuSans.ttf", "DejaVuSans-Bold.ttf",
                                                    "DejaVuSans-Oblique.ttf", "DejaVuSans-BoldOblique.ttf")),
        (Path(rl).parent / "fonts", ("Vera.ttf", "VeraBd.ttf", "VeraIt.ttf", "VeraBI.ttf")),
    ):
        if all((directory / f).is_file() for f in fonts[:2]):
            labels = ("ReportText", "ReportBold", "ReportItalic", "ReportBoldItalic")
            has_italic = all((directory / f).is_file() for f in fonts[2:])
            for label, filename in zip(labels if has_italic else labels[:2], fonts):
                pdfmetrics.registerFont(TTFont(label, str(directory / filename)))
            return labels if has_italic else (*labels[:2], "Helvetica-Oblique", "Helvetica-BoldOblique")
    return "Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique"


def _table_borders(pdf, style, x, widths, edges, groups=()):
    """Stroke the shared boundaries once, after all the fills on this page."""
    mode = style.get("borderMode")
    if not mode or mode == "none" or len(edges) < 2:
        return
    top, bottom = edges[0], edges[-1]
    right = x + sum(widths)
    weight = style.get("borderWidth", 1)
    pattern = style.get("borderStyle", "solid")
    pdf.saveState()
    pdf.setStrokeColor(style.get("borderColor", "#DCE4E9"))
    pdf.setLineWidth(weight/3 if pattern == "double" else weight)
    if pattern == "dashed":
        pdf.setDash([4*weight, 2*weight])
    if pattern == "dotted":
        pdf.setLineCap(1)
        pdf.setDash([0.1, 2*weight])
    # Keep outside lines and round caps inside the table frame.
    inset = weight/2
    cap = inset if pattern == "dotted" else 0
    for shift in (-weight/3, weight/3) if pattern == "double" else (0,):
        if mode in ("all", "outside"):
            d = inset + shift
            pdf.rect(x+d, bottom+d, right-x-2*d, top-bottom-2*d, fill=0, stroke=1)
        if mode in ("all", "rows"):
            for y in edges[1:-1]:
                pdf.line(x+cap, y+shift, right-cap, y+shift)
        if mode == "header":
            h = 2 if groups else 1
            y = edges[h] + (inset if len(edges) == h+1 else 0)
            pdf.line(x+cap, y+shift, right-cap, y+shift)
        if mode in ("all", "columns"):
            left = x
            breaks = {end for _, end in groups}
            for i, w in enumerate(widths[:-1], 1):
                left += w
                start = edges[1] if groups and i not in breaks else top
                pdf.line(left+shift, start-cap, left+shift, bottom+cap)
    pdf.restoreState()


def render(name, matrices, settings, date=None, *, limited=False, preview_page=None, links=None, parameters=None,
           tables=None, references=None, cell_bounds=None, chart_points=None, layout_info=None,
           output_path=None, progress=None):
    """Return (PDF bytes, page count), or (None, count) when saving to a worker's file.

    A progress callback receives the one-based page number as each page starts.
    It can raise to stop the job before ReportLab saves the document.
    """
    try:
        from reportlab.lib import pagesizes
        from reportlab.pdfgen.canvas import Canvas
        from reportlab.pdfbase.pdfmetrics import stringWidth
    except ImportError:
        raise ValidationError("Install ReportLab from requirements.txt on the web server.") from None

    from reportlab.lib.utils import ImageReader
    assets = {}
    template(settings, assets=assets)
    images = {idx: ImageReader(BytesIO(raw)) for idx, raw in assets.items()}
    paper = {"A4": pagesizes.A4, "A3": pagesizes.A3, "Letter": pagesizes.LETTER}[settings.get("paper", "A4")]
    if settings.get("orientation") == "landscape":
        paper = pagesizes.landscape(paper)
    width, height = paper
    page_style = settings.get("heading", {})
    pad, gap = page_style.get("marginLeft", 36), 16
    usable = width - pad - page_style.get("marginRight", 36)
    header_top = height - page_style.get("marginTop", 36)
    footer_base = page_style.get("marginBottom", 20)
    regular, bold, italic, bold_italic = _fonts()
    accent = settings.get("accent", "#225876")
    ink, muted = "#182934", "#536979"
    title = settings.get("title") or name
    subtitle = headings.subtitle(settings, period=tables is not None)
    date = date or timezone.localdate()
    names_to_values = expressions.names(parameters or {}, [])
    resolve = cell_refs.resolver(matrices, references or {})
    page_no = 0

    def tokens(value, pattern="auto"):
        return _label(value, names_to_values, date, page_no or 1,
                      date_format=None if pattern == "auto" else pattern, resolve=resolve)

    output = BytesIO() if output_path is None else str(output_path)
    pdf = Canvas(output, pagesize=paper, pageCompression=1)
    pdf.setTitle(tokens(title))
    pdf.setAuthor("DATACanvas")
    size = {"compact": 8, "normal": 9.5, "large": 11}.get(str(settings.get("density")), 9.5)
    header = settings.get("headerVisible", True)
    footer = settings.get("footerVisible", True)
    # Keep these dimensions in sync with pageGeometry in bi-designer.js.
    title_pt = settings.get("headerSize", 19)
    title_extra = max(0, title_pt - 24) if page_style.get("titleVisible", True) else 0
    header_size = max(page_style.get("headerHeight", 54), (70 if subtitle else 54) + title_extra)
    free_header = settings.get("layout") == "design" and page_style.get("freeHeader", False)
    content_top = header_top - (header_size if header and not free_header else 0)
    floor_y = footer_base + (page_style.get("footerHeight", 40) if footer or limited else 16)
    area = content_top - floor_y
    show_date = settings.get("dateVisible", True)
    show_title = page_style.get("titleVisible", True)
    title_align = page_style.get("titleAlign", "left")
    date_width = page_style.get("dateWidth", 98) if show_date else 0
    if show_title and title_align == "center":
        date_width = min(date_width, (usable - 96) / 2)

    def title_insets(page_items):
        # Match titleInsets in the designer. A movable date only displaces
        # the title while it still occupies a header edge.
        left, right = 0, date_width
        if free_header:
            for _, box in page_items:
                if not box.get("dateFormat") or box["y"]*area/1000 >= 35+title_extra:
                    continue
                if box["x"] >= 500:
                    right = max(right, usable*(1000-box["x"])/1000)
                elif box["x"]+box["w"] <= 500:
                    left = max(left, usable*(box["x"]+box["w"])/1000)
        if title_align == "center":
            left = right = min(max(left, right), (usable - 96) / 2)
        return left, right

    title_left, title_right = title_insets([])

    def fonts(spec):
        if spec.get("italic"):
            return {"mono": ("Courier-Oblique", "Courier-BoldOblique"),
                    "serif": ("Times-Italic", "Times-BoldItalic")}.get(
                spec.get("font"), (italic, bold_italic))
        return {"mono": ("Courier", "Courier-Bold"), "serif": ("Times-Roman", "Times-Bold")}.get(
            spec.get("font"), (regular, bold))
    def text(s, x, y, span, font=regular, pt=size, color=ink, right=False, *, align="left", underline=False):
        s = " ".join(str(s).split())
        if stringWidth(s, font, pt) > span:
            low, high = 0, len(s)
            while low < high:
                mid = (low+high+1)//2
                if stringWidth(s[:mid]+"…", font, pt) > span:
                    high = mid - 1
                else:
                    low = mid
            s = s[:low]+"…"
        pdf.setFillColor(color)
        pdf.setFont(font, pt)
        if align == "center":
            pdf.drawCentredString(x+span/2,y,s)
        elif right or align == "right":
            pdf.drawRightString(x+span,y,s)
        elif align == "justify" and " " in s:
            pdf.drawString(x, y, s, wordSpace=max(0, span-stringWidth(s, font, pt))/s.count(" "))
        else:
            pdf.drawString(x,y,s)
        if underline and s:
            length = span if align == "justify" and " " in s else stringWidth(s, font, pt)
            shift = .5 if align == "center" else 1 if right or align == "right" else 0
            pdf.rect(x+(span-length)*shift, y-2, length, .5, stroke=0, fill=1)

    def rect(x, top, w, h, color):
        pdf.setFillColor(color)
        pdf.rect(x, top-h, w, h, stroke=0, fill=1)

    def band_font(part):
        family = "footerFont" if part in ("page", "footer") else "headerFont"
        faces = fonts({"font": page_style.get(family), "italic": page_style.get(part+"Italic")})
        return faces[int(page_style.get(part+"Bold", part in ("title", "page")))]

    def divider(prefix, y, color, thickness):
        if not page_style.get(prefix + "Line", True):
            return
        size = page_style.get(prefix + "LineSize", thickness)
        line = page_style.get(prefix + "LineStyle", "solid")
        pdf.saveState()
        pdf.setStrokeColor(page_style.get(prefix + "LineColor", color))
        pdf.setLineWidth(size)
        if line == "dashed":
            pdf.setDash([4*size, 2*size])
        if line == "dotted":
            pdf.setLineCap(1)
            pdf.setDash([0.1, 2*size])
        if line == "double":
            pdf.setLineWidth(size/2)
            pdf.line(pad, y-1.5*size, pad+usable, y-1.5*size)
        pdf.line(pad, y-size/2, pad+usable, y-size/2)
        pdf.restoreState()

    def start():
        nonlocal page_no
        if page_no and preview_page is None:
            pdf.showPage()
        page_no += 1
        if progress is not None:
            progress(page_no)
        # Measure every page for the page count, but only construct the
        # requested page's PDF operators and images for a preview or JPEG.
        if preview_page is not None and page_no != preview_page:
            return content_top
        if page_style.get("pageColor"):
            rect(0, height, width, height, page_style["pageColor"])
        if header:
            if page_style.get("headerFill"):
                rect(pad-8, header_top, usable+16, header_size - 12,
                     page_style.get("headerBackground", "#F0F5F8"))
            divider("header", header_top, accent, 2)
            if show_title:
                text(tokens(title), pad+title_left, header_top-30-title_extra, usable-title_right-title_left, band_font("title"),
                     title_pt, page_style.get("titleColor", ink), align=title_align,
                     underline=page_style.get("titleUnderline"))
            if show_date:
                date_text = tokens(page_style.get("dateText") or "{date}", page_style.get("dateFormat", "auto"))
                text(date_text, pad+usable-date_width+2, header_top-28, date_width-2, band_font("date"),
                     page_style.get("dateSize", 9), page_style.get("dateColor", muted), True, underline=page_style.get("dateUnderline"))
            if subtitle:
                text(tokens(subtitle), pad, header_top-48-title_extra, usable, band_font("subtitle"), page_style.get("subtitleSize", 10),
                     page_style.get("subtitleColor", muted), align=page_style.get("subtitleAlign", "left"),
                     underline=page_style.get("subtitleUnderline"))
        if limited:
            text("Partial data · At least one workbook table shows only a selection of rows.",
                 pad,footer_base+28,usable,bold,8,"#935413")
        if footer:
            if page_style.get("footerFill"):
                rect(pad-8, footer_base+24, usable+16, 24, page_style.get("footerBackground", "#F0F5F8"))
            divider("footer", footer_base+24, "#CBD6DD", 1)
            number = settings.get("pageNumbers", True)
            pt = settings.get("footerSize",8)
            reserve = page_style.get("pageWidth", 80) if number else 0
            color = page_style.get("footerColor", muted)
            if page_style.get("footerTextVisible", True):
                text(tokens(settings.get("footer") or name), pad, footer_base+8, usable-reserve,
                     band_font("footer"), pt, color, align=page_style.get("footerAlign", "left"),
                     underline=page_style.get("footerUnderline"))
            if number:
                text(tokens(page_style.get("pageText") or "Page {page}"), pad+usable-reserve+6, footer_base+8, reserve-6,
                     band_font("page"), pt, color, True, underline=page_style.get("pageUnderline"))
        return content_top

    def fmt(value):
        if value is None:
            return ""
        if type(value) in (float, Decimal):
            if value == int(value):
                return f"{int(value):,}"
            return f"{value:,.2f}" if value == round(value, 2) else f"{value:,}"
        return f"{value:,}" if type(value) is int else str(value)

    # A preview measures every row, even when it only draws one page. Cache
    # common labels within this request, keeping the number of entries bounded.
    @lru_cache(maxsize=2048)
    def wrap(remaining, span, font, pt):
        if len(remaining) <= 240 and stringWidth(remaining, font, pt) <= span:
            return [remaining]
        lines = []
        while remaining:
            if len(lines) > (128 if adjust else 30):
                raise ValidationError("A value is too long for this page. Widen the column or shorten it in the workbook.")
            low, high = 1, min(len(remaining), 240)
            while low < high:
                mid = (low+high+1)//2
                if stringWidth(remaining[:mid],font,pt) > span:
                    high = mid-1
                else:
                    low = mid
            if low == 1 and stringWidth(remaining[0], font, pt) > span:
                raise ValidationError("Widen the table column or reduce the cell font size to fit its text.")
            if low < len(remaining):
                split = remaining.rfind(" ", 0, low+1)
                if split > 0:
                    low = split
            lines.append(remaining[:low])
            remaining = remaining[low:].lstrip()
        return lines or [""]

    designed = settings.get("layout") == "design"
    items = settings.get("items", []) if designed else []
    adjust = designed and settings.get("autoAdjust", False)

    def header_frames():
        if not (adjust and free_header and header):
            return []
        reserved = []
        if show_title:
            left = round(title_left * 1000 / usable)
            right = round(title_right * 1000 / usable)
            reserved.append(dict(x=left, y=0, w=1000-left-right, h=round((35+title_extra)*1000 / area)))
        if show_date:
            span = round(date_width * 1000 / usable)
            reserved.append(dict(x=1000-span, y=0, w=span, h=round(35000 / area)))
        if subtitle:
            reserved.append(dict(x=0, y=round((35+title_extra)*1000 / area), w=1000, h=round(18000 / area)))
        return reserved

    def arrange(heights):
        # Resolve formulas and workbook fields before fitting their text.
        text_heights = {id(item): render_text(item, measure=True) for _, item in page_items
                        if item["kind"] in ("label", "field", "link")}
        frames = auto_layout.arrange([item for _, item in page_items], heights, reserved, area, text_heights)
        if layout_info is not None and page_no == preview_page:
            for i, item in page_items:
                layout_info[i] = frames[id(item)].copy()
        return frames

    def bounds(item):
        item = frames.get(id(item), item)
        return (pad + usable*item["x"]/1000, content_top - area*item["y"]/1000,
                usable*item["w"]/1000, area*item["h"]/1000)

    def render_text(item, *, measure=False):
        value = tokens(item.get("text", ""), item.get("dateFormat", "auto"))
        if item["kind"] == "field":
            if item["sheet"] >= len(matrices):
                raise ValidationError("Select an existing sheet for the field.")
            grid = matrices[item["sheet"]]
            r, c = cell_position(item["cell"])
            v = grid[r-1][c-1] if r <= len(grid) and c <= len(grid[r-1]) else None
            if type(v) in (float, int) and item.get("format") == "percent":
                value += f"{v:.2%}"
            elif type(v) in (float, int) and item.get("format") == "number":
                value += f"{v:,.2f}"
            else:
                value += fmt(v)
        return shapes.draw_text(pdf, item, bounds(item), value, fonts(item), item.get("color", accent),
                                text, measure=measure)

    def paint_objects():
        if preview_page is not None and page_no != preview_page:
            return
        for idx, item in page_items:
            kind = item["kind"]
            if kind == "table" or page_no > first_page and not item.get("repeat"):
                continue
            x, top, span, depth = bounds(item)
            color = item.get("color", accent)
            if kind in ("link", "image") and item.get("url"):
                pdf.linkURL(item["url"], (x, top-depth, x+span, top), thickness=0)
                if links is not None and page_no == preview_page:
                    links.append([item["url"], *[round(v*100, 4) for v in
                                  (x/width, (height-top)/height, span/width, depth/height)]])
            if kind == "image":
                draw_image(pdf, images[idx], (x, top, span, depth), item.get("fit", "contain"))
            elif kind in ("line", "box"):
                shapes.draw_shape(pdf,item,(x,top,span,depth),color)
            elif kind in ("label", "field", "link"):
                render_text(item)
            elif kind == "bar":
                if item["sheet"] >= len(matrices):
                    raise ValidationError("Select an existing worksheet for the chart.")
                combined = (tables or {}).get(id(item))
                if combined is not None:
                    # The worker already projected and aggregated each day.
                    labels, rows = combined[0], combined[1:]
                else:
                    matrix = matrices[item["sheet"]]
                    extent = region(item["range"]) if item.get("range") else (0, 0, len(matrix), MAX_COLUMNS)
                    labels, rows = chart_data(item, matrix, extent)
                chart = {"color": accent, **item, "title": tokens(item.get("title", ""))}
                draw_chart(pdf, chart, labels, rows, (x, top, span, depth),
                           fonts(item), text, rect, fmt, chart_points=chart_points if page_no == preview_page else None,
                           page_size=(width, height), item_index=idx)

    # A design page owns its own objects and may span multiple printed pages.
    # Finish all of its tables before starting the next page. Keep the original
    # object indices for image assets, including after reordering pages.
    if designed:
        bands = [[] for _ in range(settings.get("pageCount", 1))]
        for idx, item in enumerate(items):
            bands[item.get("page", 1) - 1].append((idx, item))
    else:
        y = start()
        bands = _column_bands(sections(matrices, settings, tables, tokens=tokens), usable, gap)
    for band in bands:
        frames = {}
        if designed:
            page_items = band
            title_left, title_right = title_insets(page_items)
            reserved = header_frames()
            y = start()
            band = [sections(matrices, {"sections": [item]}, tables, tokens=tokens)[0][0]
                    for _, item in page_items if item["kind"] == "table"]
            first_page = page_no
        if not band:
            if designed:
                if adjust:
                    frames = arrange({})
                paint_objects()
            continue
        if not designed and (y < floor_y+92 or band[0][0].get("position") == "page" and y < content_top):
            y = start()
        lane = (usable - (len(band)-1)*gap)/len(band)
        blocks = []
        formats = {}
        # The designer overlays a scaled PDF. Measure from the actual PDF layout,
        # including column widths, heading space, wrap and variable font sizes.
        hit_map = {}
        if designed and cell_bounds is not None and page_no == preview_page:
            for i, item in page_items:
                if item["kind"] == "table":
                    hit_map[id(item)] = cell_bounds[i] = {"x": [0], "y": []}
        for spec, names, rows in band:
            names = table_styles.headings(names, spec.get("tableStyle", {}), int(id(spec) in (tables or {})))
            if designed:
                lane = bounds(spec)[2]
            if lane/len(names) < 34:
                raise ValidationError("Too many columns to fit. Choose a smaller range, landscape or A3.")
            weights = [min(42,max(10,len(n),max((len(fmt(row[i])) for row in rows[:60]),default=0)))
                       for i,n in enumerate(names)]
            widths = [34+(lane-len(names)*34)*w/sum(weights) for w in weights]
            ratios = spec.get("tableStyle", {}).get("widths", [])
            offset = int(id(spec) in (tables or {}))
            if ratios and len(ratios) + offset == len(names):
                # Leave space for REP-DATE without changing the relative widths
                # of the columns the report author actually formatted.
                available = lane - 65*offset
                widths = [65]*offset + [available * w / sum(ratios) for w in ratios]
                if min(widths) < 24:
                    raise ValidationError("Widen the narrowest column or the table frame.")
            elif designed and spec.get("widths"):
                if len(spec["widths"]) != len(names):
                    raise ValidationError(f"Enter one width per visible column ({len(names)}) or leave widths blank.")
                widths = [lane * w / sum(spec["widths"]) for w in spec["widths"]]
                if min(widths) < 24:
                    raise ValidationError("Widen the narrowest column or the table frame.")
            if spec.get("total") and rows:
                totals = []
                for i in range(len(names)):
                    nums = [r[i] for r in rows if type(r[i]) in (int, float)]
                    totals.append(sum(Decimal(str(n)) for n in nums) if nums else "")
                if totals[0] == "":
                    totals[0] = "Total"
                rows.append(totals)
            numeric = [any(type(r[i]) in (int, float) for r in rows[:60]) for i in range(len(names))]
            formats[id(spec)] = table_styles.Formats(spec.get("tableStyle", {}), int(id(spec) in (tables or {})))
            if id(spec) in hit_map:
                right = 0
                for width_pt in widths:
                    right += width_pt
                    hit_map[id(spec)]["x"].append(round(10000 * right / lane))
            blocks.append([spec, names, rows, widths, 0, numeric])
        measuring = adjust
        heights = {}
        shown = {}
        while blocks:
            end_positions = []
            before = [b[4] for b in blocks]
            for j, (spec, names, rows, widths, index, numeric) in enumerate(blocks):
                if index < 0 or (adjust and not measuring and id(spec) not in frames):
                    continue
                if designed:
                    x, top, lane, depth = bounds(spec)
                    floor = float("-inf") if measuring else top-depth
                    frame_top, frame_depth = top, depth
                else:
                    x, top, floor = pad + j*(lane+gap), y, floor_y
                tint = spec.get("color", accent) if designed else accent
                appearance = spec if designed else {}
                custom = spec.get("tableStyle", {})
                legacy_lines = "borderMode" not in custom
                striped = custom.get("striped", appearance.get("striped", True))
                line_edges = []
                row_pad = {"compact": 2, "normal": 4, "large": 7}[appearance.get("spacing", "normal")]
                # Resolve section defaults once per table fragment. Sparse column,
                # row, cell and rule overrides are resolved by Formats.for_row.
                bands_by_role = {}
                for role in ("header", "body", "total"):
                    band_style = custom.get(role + "Style", {})
                    pt = appearance.get("size", size)
                    if role == "header":
                        pt = appearance.get("headerSize", pt)
                    base = {
                        "font": appearance.get("font", "sans"),
                        "italic": appearance.get("italic", False),
                        "bold": role != "body" or appearance.get("bold", False),
                        "size": pt,
                        "color": (custom.get("headerColor", "#FFFFFF") if role == "header" else
                                  custom.get("bodyColor", appearance.get("ink", ink))),
                        "bg": {"header": custom.get("headerBg", tint), "total": "#E0ECF0"}.get(role, "#FFFFFF"),
                        "align": custom.get("align", "auto"),
                        **band_style,
                    }
                    padding = custom.get("headerPadding" if role == "header" else "bodyPadding", row_pad)
                    if custom.get("borderMode") in ("outside", "all", "rows", "header"):
                        padding = max(padding, custom.get("borderWidth", 1))
                    bands_by_role[role] = base, fonts(base), padding
                title_top = top
                if spec.get("title"):
                    label = custom.get("titleStyle", {})
                    heading = label.get("size", appearance.get("titleSize", 11))
                    title_face = fonts({**appearance, **label})[int(label.get("bold", True))]
                    value = tokens(spec["title"])
                    if label:
                        title_lines = wrap(" ".join(value.split()), lane-10, title_face, heading)
                        title_step = heading + max(4, heading*.25)
                        top -= title_step*len(title_lines) + 4
                    else:
                        top -= heading + 8

                groups = table_styles.grouped_headings(custom, len(names), int(id(spec) in (tables or {})))
                group_widths = []
                start_col = 0
                for _, end_col in groups:
                    group_widths.append(sum(widths[start_col:end_col]))
                    start_col = end_col

                def row(values, pos, style, *, measure=False, grouped=False):
                    base, base_faces, padding = bands_by_role[style if style in ("header", "total") else "body"]
                    number = 0 if style == "header" else None if style == "total" else index + 1
                    marks = {} if grouped else formats[id(spec)].for_row(number, values)
                    row_widths = group_widths if grouped else widths
                    lines = []
                    for i, (value, w) in enumerate(zip(values, row_widths)):
                        mark = marks.get(i, {})
                        faces = fonts({**base, **mark}) if "font" in mark or "italic" in mark else base_faces
                        face = faces[int(mark.get("bold", base["bold"]))]
                        point = mark.get("size", base["size"])
                        step = point + (max(4, point*.25) if "borderMode" in custom or custom.get("headerStyle")
                                        or custom.get("bodyStyle") or custom.get("totalStyle") else 4)
                        lines.append((wrap(" ".join(fmt(value).split()), w-10, face, point), face, point, step))
                    depth = max(len(parts)*step for parts, _, _, step in lines) + 2*padding
                    if pos-depth < floor - 1e-7:
                        return None
                    if measure or preview_page is not None and page_no != preview_page:
                        return pos-depth
                    if not legacy_lines:
                        if not line_edges:
                            line_edges.append(pos)
                        line_edges.append(pos-depth)
                    if not grouped and number is not None and id(spec) in hit_map:
                        edges = hit_map[id(spec)]["y"]
                        if not edges:
                            edges.append(round(10000 * (frame_top-pos) / frame_depth))
                        edges.append(round(10000 * (frame_top-pos+depth) / frame_depth))
                    bg = custom.get("stripeBg", "#F2F6F8") if style == "shade" and striped else base["bg"]
                    rect(x,pos,lane,depth,bg)
                    left = x
                    for col, ((cell, face, point, step), w, value, align) in enumerate(zip(lines,row_widths,values,numeric)):
                        mark = marks.get(col, {})
                        if "bg" in mark:
                            rect(left, pos, w, depth, mark["bg"])
                        right = align if style == "header" else type(value) in (int, float, Decimal)
                        alignment = "center" if grouped else mark.get("align", base["align"])
                        vertical = mark.get("valign", base.get("valign", "top"))
                        spare = depth-2*padding-len(cell)*step
                        shift = spare/2 if vertical == "middle" else spare if vertical == "bottom" else 0
                        for k,part in enumerate(cell):
                            if alignment == "justify" and k == len(cell)-1:
                                alignment = "left"
                            text(part, left+5, pos-padding-1-point-k*step-shift, w-10, face, point,
                                 mark.get("color", base["color"]), alignment == "auto" and right, align=alignment,
                                 underline=mark.get("underline", base.get("underline", False)))
                        if legacy_lines and appearance.get("grid"):
                            rect(left,pos,.5,depth,custom.get("borderColor", "#CBD6DD"))
                        left += w
                    if legacy_lines:
                        if appearance.get("grid"):
                            rect(left-.5,pos,.5,depth,custom.get("borderColor", "#CBD6DD"))
                        rect(x,pos-depth,lane,.4,custom.get("borderColor", "#DCE4E9"))
                    return pos-depth

                def headers(pos, measure=False):
                    if groups:
                        pos = row([text for text, _ in groups], pos, "header", measure=measure, grouped=True)
                        if pos is None:
                            return None
                    return row(names, pos, "header", measure=measure)

                if measuring:
                    # Use exactly the same wrapping, cell overrides and group
                    # headings as the paint pass. Only measure up to one page.
                    pos = headers(top, measure=True)
                    minimum = title_top - pos
                    for index, values in enumerate(rows):
                        role = "total" if spec.get("total") and index == len(rows)-1 else "row"
                        pos = row(values, pos, role, measure=True)
                        if index == 0:
                            minimum = title_top - pos
                        if title_top - pos >= area:
                            break
                    heights[id(spec)] = minimum, title_top - pos
                    continue

                # Large titles and headers can leave no room for a first record.
                # Move the whole flow fragment before painting an orphan heading.
                if not designed and y < content_top:
                    after_head = headers(top, measure=True)
                    first_style = "total" if spec.get("total") and index == len(rows)-1 else "row"
                    if after_head is None or (index < len(rows) and
                            row(rows[index], after_head, first_style, measure=True) is None):
                        continue
                if spec.get("title") and (preview_page is None or page_no == preview_page):
                    if label:
                        if "bg" in label:
                            rect(x, title_top, lane, title_top-top, label["bg"])
                        shift = {"top": 0, "middle": 2, "bottom": 4}[label.get("valign", "middle")]
                        for k, part in enumerate(title_lines):
                            alignment = label.get("align", "left")
                            if alignment == "justify" and k == len(title_lines)-1:
                                alignment = "left"
                            text(part, x+5, title_top-shift-1-heading-k*title_step, lane-10, title_face,
                                 heading, label.get("color", tint), align=alignment, underline=label.get("underline"))
                    else:
                        text(value, x, title_top-heading, lane, title_face, heading, tint)
                top = headers(top)
                if top is None:
                    if designed:
                        raise ValidationError("Make the table taller to fit its heading.")
                    continue
                first = index
                while index < len(rows):
                    total = spec.get("total") and index == len(rows)-1
                    bottom = row(rows[index],top,"total" if total else "shade" if index%2 else "row")
                    if bottom is None:
                        break
                    top = bottom
                    index += 1
                if line_edges:
                    _table_borders(pdf, custom, x, widths, line_edges, groups)
                if designed and index == first and index < len(rows):
                    if adjust:
                        raise ValidationError("A wrapped row and its headings need more space. Widen the column, "
                                              "reduce its font size or move a repeating object.")
                    raise ValidationError("Make the table taller to fit at least one row under its heading.")
                if adjust and page_no == first_page and layout_info is not None and page_no == preview_page:
                    count = len(rows) - int(bool(rows and spec.get("total")))
                    shown[id(spec)] = dict(rows=count, shown=min(count, index))
                blocks[j][4] = index if index < len(rows) else -1
                end_positions.append(top)
            if measuring:
                frames = arrange(heights)
                repeated = {id(item): frames[id(item)] for _, item in page_items
                            if item["kind"] != "table" and item.get("repeat")}
                measuring = False
                continue
            if shown:
                for i, item in page_items:
                    if id(item) in shown:
                        layout_info[i].update(shown[id(item)])
                shown.clear()
            if all(b[4] < 0 for b in blocks):
                y = min(end_positions)-24
                break
            if y >= content_top and before == [b[4] for b in blocks]:
                raise ValidationError("A row and its heading cannot fit on one page. Use larger paper or a smaller font.")
            if designed:
                paint_objects()
            y = start()
            if adjust:
                frames = auto_layout.continuation((b[0] for b in blocks if b[4] >= 0),
                                                  [*reserved, *repeated.values()], area)
                frames.update(repeated)
        if designed:
            paint_objects()
    if preview_page is not None and not 1 <= preview_page <= page_no:
        raise ValidationError("Choose an available report page.")
    # ReportLab would otherwise omit a deliberately blank final page.
    pdf.showPage()
    pdf.save()
    return (output.getvalue() if output_path is None else None), page_no


def raster(document, page, jpeg):
    import pypdfium2
    with _pdf_lock:
        pdf = pypdfium2.PdfDocument(document)
        try:
            if not 1 <= page <= len(pdf):
                raise ValidationError("Choose an available report page.")
            obj = pdf[page-1]
            bitmap = obj.render(scale=2.1 if jpeg else 1.65)
            output = BytesIO()
            bitmap.to_pil().save(output, format="JPEG" if jpeg else "PNG", quality=95)
            bitmap.close()
            obj.close()
            return output.getvalue()
        finally:
            pdf.close()
