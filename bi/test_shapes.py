"""Check appearance in the generated PDF and its raster preview."""

from io import BytesIO

from django.core.exceptions import ValidationError
from django.test import SimpleTestCase
from PIL import Image
import pypdfium2

from .printing import raster, render, template


class DesignerObjectTests(SimpleTestCase):
    def document(self, **options):
        # A 270 x 180 pt frame at the top left of US Letter's printable area.
        item = {"x": 0, "y": 0, "w": 500, "h": 250, "kind": "label", **options}
        settings = {"layout": "design", "items": [item], "paper": "Letter",
                    "headerVisible": False, "footerVisible": False}
        document, count = render("Design", [[[.75]]], settings)
        self.assertEqual(count, 1)
        return document

    def preview(self, **options):
        return raster(self.document(**options), 1, False)

    def lines(self, **options):
        with pypdfium2.PdfDocument(self.document(**options)) as pdf:
            page = pdf[0]
            text = page.get_textpage()
            result = text.get_text_bounded().splitlines()
            text.close()
            page.close()
        return result

    def test_legacy_defaults_and_new_vector_shapes(self):
        previews = {shape: self.preview(kind="box", shape=shape)
                    for shape in ("rect", "rounded", "ellipse", "triangle", "diamond", "hexagon", "arrow")}
        self.assertEqual(len(set(previews.values())), 7)
        self.assertEqual(previews["rect"], self.preview(kind="box"))
        self.assertEqual(self.preview(kind="line"), self.preview(kind="line", strokeWidth=1.5))
        self.assertNotEqual(self.preview(kind="line"), self.preview(kind="line", strokeWidth=5))
        link = {"kind": "link", "text": "Open", "url": "https://example.com"}
        self.assertEqual(self.preview(**link), self.preview(**link, underline=True))
        self.assertNotEqual(self.preview(**link), self.preview(**link, underline=False))

    def test_fill_and_stroke_are_independent(self):
        for kind, options in (("box", {"color": "#FF0000"}), ("label", {"background": "#FF0000"})):
            for filled in (True, False):
                with self.subTest(kind=kind, filled=filled):
                    preview = self.preview(kind=kind, **options, stroke="#008000", strokeWidth=4, filled=filled)
                    with Image.open(BytesIO(preview)) as image:
                        self.assertEqual(image.getpixel((63, 100)), (0, 128, 0))
                        self.assertEqual(image.getpixel((100, 100)), (255, 0, 0) if filled else (255, 255, 255))
                        self.assertEqual(image.getpixel((55, 100)), (255, 255, 255))

    def test_heading_padding_and_alignment(self):
        heading = {"text": "Division\nPage {page}", "bold": True, "size": 20, "padding": 6,
                   "strokeWidth": 1, "background": "#E5EFF4", "underline": True}
        self.assertEqual(self.lines(**heading), ["Division", "Page 1"])
        positions = {self.preview(**heading, align=h, valign=v)
                     for h in ("left", "center", "right") for v in ("top", "middle", "bottom")}
        self.assertEqual(len(positions), 9)
        self.assertEqual(self.lines(kind="field", cell="A1", sheet=0, format="percent",
                                    text="Share\n", align="right", padding=8), ["Share", "75.00%"])

    def test_wrapping_retains_line_breaks_and_long_words(self):
        # This frame fits five 6 pt Courier characters.
        options = {"font": "mono", "size": 10, "w": 60, "text": "North South\nABCDEFGHI"}
        with self.assertRaises(ValidationError):
            self.document(**options)
        self.assertEqual(self.lines(**options, wrap=True), ["North", "South", "ABCDE", "FGHI"])
        with self.assertRaises(ValidationError):
            self.document(**options, wrap=True, padding=3, h=50)
        with self.assertRaises(ValidationError):
            self.document(text="A\n\nB", wrap=True, h=40)

    def test_invalid_styles_cannot_be_saved(self):
        for invalid in ({"kind": "box", "shape": "other"}, {"kind": "box", "shape": []},
                        {"kind": "box", "filled": False}, {"kind": "line", "strokeWidth": 0},
                        {"stroke": "red"}, {"background": []}, {"filled": "yes"}, {"underline": 1},
                        {"wrap": None}, {"padding": -1}, {"padding": True}, {"padding": 49},
                        {"valign": "start"}, {"strokeWidth": True}, {"strokeWidth": 13}):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                item = {"kind": "label", "x": 0, "y": 0, "w": 200, "h": 80, **invalid}
                template({"layout": "design", "items": [item]})

    def test_small_frames_report_bounds_errors(self):
        for options in ({"kind": "box", "w": 5, "strokeWidth": 3},
                        {"w": 10, "padding": 8}, {"text": "M", "w": 2, "wrap": True}):
            with self.subTest(options=options), self.assertRaises(ValidationError):
                self.document(**options)
