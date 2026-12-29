from unittest.mock import Mock

from django.core.exceptions import ValidationError
from django.test import SimpleTestCase
import pypdfium2

from . import printing, table_styles
from .test_printing import page_texts


def rule(op="gt", value="0", **overrides):
    return dict({"column": 1, "target": "row", "op": op, "value": value, "value2": "",
                 "bg": "#D9F3E6", "color": "#0C5635", "bold": True}, **overrides)


class TableStyleTests(SimpleTestCase):
    def test_grouped_headers_repeat_and_preserve_cell_boundaries(self):
        style = {"widths": [2, 1, 1], "groups": [{"label": "Forwards", "start": 1, "span": 2}]}
        self.assertEqual(table_styles.grouped_headings(style, 4, 1), [("", 2), ("Forwards", 4)])
        self.assertEqual(table_styles.grouped_headings(style, 2), [])
        item = dict(kind="table", x=0, y=0, w=1000, h=500, sheet=0, tableStyle=style)
        settings = {"layout": "design", "items": [item]}
        data = [[["Name", "PFE", "MTM"]] + [["Example", 1, 2]] * 85]
        pdf, count = printing.render("Limits", data, settings)
        self.assertGreater(count, 1)
        for page in page_texts(pdf):
            self.assertIn("Forwards", page)
            self.assertIn("PFE", page)
        bounds = {}
        printing.render("Limits", data, settings, cell_bounds=bounds, preview_page=1)
        self.assertEqual(len(bounds[0]["x"]), 4)
        self.assertGreater(bounds[0]["x"][1], 4000)
        self.assertGreater(bounds[0]["y"][0], 0)

    def test_group_and_width_limits(self):
        a = {"label": "Rates", "start": 0, "span": 2}
        for invalid in ({"groups": [a, dict(a, start=1)]}, {"groups": [dict(a, label=" ")]},
                        {"groups": [dict(a, span=0)]}, {"groups": [dict(a, start=99)]},
                        {"widths": [0]}, {"widths": [True]}, {"widths": [1001]}):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                table_styles.validate(invalid)

    def test_theme_options_checked_on_save(self):
        for bad in ({"headerStyle": {"size": 49}}, {"titleStyle": {"font": "other"}},
                    {"bodyStyle": {"bg": "pink"}}, {"totalStyle": {"valign": "center"}},
                    {"headerStyle": {"bold": 1}}, {"borderWidth": True}, {"borderStyle": "invalid"},
                    {"borderMode": "grid"}, {"bodyPadding": -1}, {"headerPadding": 21}, {"striped": 0}):
            with self.subTest(bad=bad), self.assertRaises(ValidationError):
                printing.template({"sections": [{"sheet": 0, "tableStyle": bad}]})

    def test_themed_pdf_includes_all_bands_and_repeated_headings(self):
        style = {
            "titleStyle": {"size": 18, "bg": "#d3eeff", "align": "center", "underline": True},
            "headerStyle": {"size": 16, "bold": False, "align": "center", "bg": "#243659"},
            "bodyStyle": {"size": 10, "color": "#040404", "bg": "#f1ddcc", "align": "justify"},
            "totalStyle": {"bg": "#87bc9e", "bold": True, "size": 12},
            "striped": False, "headerPadding": 7, "borderWidth": 2, "borderStyle": "solid",
            "borderMode": "outside", "borderColor": "#943150",
        }
        spec = {"sheet": 0, "title": "Activity", "total": True, "tableStyle": style}
        matrix = [["City", "Value"], ["East", 3], ["West", 12]]
        pdf, count = printing.render("Test", [matrix], {"sections": [spec]})
        self.assertEqual(count, 1)
        self.assertIn("Total", page_texts(pdf)[0])
        with pypdfium2.PdfDocument(pdf) as doc:
            image = doc[0].render(scale=2).to_pil().convert("RGB")
            for hue in ("d3eeff", "243659", "f1ddcc", "87bc9e", "943150"):
                rgb = bytes.fromhex(hue)
                self.assertGreater(sum(n for n, color in image.getcolors(1000000)
                                       if max(abs(a-b) for a,b in zip(rgb,color)) <= 1), 500, hue)
        pdf, count = printing.render("Test", [matrix + [["North", 3]] * 70], {"sections": [spec]})
        self.assertGreater(count, 1)
        for page in page_texts(pdf):
            self.assertIn("Activity", page)
            self.assertIn("City", page)

    def test_single_borders_do_not_double_shared_edges(self):
        for mode, frames, inner in (("none",0,0), ("all",1,3), ("outside",1,0),
                                    ("header",0,1), ("rows",0,2), ("columns",0,1)):
            canvas = Mock()
            printing._table_borders(canvas, {"borderMode": mode}, 0, [50, 60], [80, 60, 40, 20])
            self.assertEqual(canvas.rect.call_count, frames, mode)
            self.assertEqual(canvas.line.call_count, inner, mode)

    def test_rules_and_priorities(self):
        for op, actual, threshold, expected in (
            ("lt", -2, "0", True), ("gt", None, "0", False), ("gte", " 1.5 ", "1.5", True),
            ("lte", "21", "20", False), ("contains", "  Approved ", "PROV", True),
            ("eq", "East", " east ", True), ("ne", "1", "1.0", False),
            ("empty", " ", "", True), ("between", 25, "13", True),
        ):
            style = {"rules": [rule(op, threshold, value2="25")]}
            table_styles.validate(style)
            self.assertEqual(bool(table_styles.matches(["A", actual], style)), expected, op)
        cell = rule(target="cell")
        row = rule(bg="#012345")
        style = {"rules": [cell, row]}
        self.assertEqual(table_styles.matches(["A", 1], style), {1: cell, 0: row})
        self.assertEqual(table_styles.matches(["2026-12-21", "A", 1], style, offset=1),
                         {2: cell, 0: row, 1: row})

    def test_rejects_invalid_rules_on_publish(self):
        for invalid in ({"labels": {"0": "x"*121}}, {"headerBg": "red"}, {"rules": [rule()]*21},
                        {"rules": [rule(column=-1)]}, {"rules": [rule("between", "3", value2="1")]},
                        {"rules": [rule("gt", "invalid")]}, {"rules": [rule("custom")]}):
            with self.assertRaises(ValidationError):
                printing.template({"sections": [{"tableStyle": invalid, "sheet": 0}]})

    def test_custom_headings_and_fills_render_in_the_document(self):
        matrix = [["Person", "MARGIN"], ["East", 7], ["West", -22]]
        style = {"align": "center", "labels": {"1": "Net value"}, "headerBg": "#235697",
                 "rules": [rule(), rule("lt", bg="#FDE2E0", color="#8D2424")]}
        spec = {"sheet": 0, "tableStyle": style}
        for layout in ({"sections": [spec]}, {"layout": "design", "items": [
                {**spec, "kind": "table", "x": 0, "y": 0, "w": 800, "h": 800}]}):
            pdf, count = printing.render("Test", [matrix], layout)
            self.assertEqual(count, 1)
            text = page_texts(pdf)[0]
            self.assertIn("Net value", text)
            self.assertNotIn("MARGIN", text)
            with pypdfium2.PdfDocument(pdf) as doc:
                page = doc[0]
                bitmap = page.render(scale=1)
                pixels = bitmap.to_pil().convert("RGB")
                bitmap.close()
                page.close()
            for hue in ((35, 86, 151), (217, 243, 230), (253, 226, 224)):
                self.assertGreater(sum(n for n, color in pixels.getcolors(1000000)
                                       if max(abs(a-b) for a,b in zip(hue,color)) <= 1), 500)
        self.assertEqual(matrix[0][1], "MARGIN")
