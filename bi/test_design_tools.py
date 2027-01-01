from datetime import date

from django.core.exceptions import ValidationError
from django.test import SimpleTestCase
import pypdfium2

from . import periods, printing
from .test_printing import page_texts


class DesignToolsTests(SimpleTestCase):
    day = date(2024, 3, 1)

    def manual(self):
        return {"kind": "table", "sheet": 0, "x": 20, "y": 0, "w": 800, "h": 390, "grid": True,
                "manual": {"headers": ["Desk", "Pending", ""],
                           "rows": [["Domestic", 18, "{date-1}"], ["", "", ""], ["Clearing", 5, ":branch"]]}}

    def test_calendar_and_parameter_offsets(self):
        self.assertEqual(printing._label("{date-1} / { DATE + 2 } / [=date-1]", {}, self.day, 1),
                         "29 Feb 2024 / 03 Mar 2024 / 29-02-2024")
        self.assertEqual(printing._label("{report_date-1} · {date+1}", {"report_date": "01-01-2026"},
                                         self.day, 1, date_format="DD/MM/YYYY"), "31/12/2025 · 02/03/2024")
        for token in ("{date-0.5}", "{date+9999999}", "{date-99999999}", "{branch+1}"):
            with self.subTest(token=token), self.assertRaises(ValidationError):
                printing._label(token, {"branch": "North"}, self.day, 1)

    def test_page_style_and_manual_grid_in_real_pdf(self):
        item = self.manual()
        item["total"] = True
        item["tableStyle"] = {"labels": {"2": "Remarks"}, "rules": [
            {"column": 1, "op": "gt", "value": "10", "target": "row", "bg": "#ff0000", "color": "#000000"}]}
        heading = {"dateText": "{date-1}", "dateFormat": "DD/MM/YYYY", "pageColor": "#f0f0ff",
                   "headerLineColor": "#1122ff", "headerLineSize": 4, "headerLineStyle": "double",
                   "footerLineStyle": "dashed", "footerLineSize": 3, "headerHeight": 85,
                   "marginLeft": 48, "marginRight": 52, "marginBottom": 30, "marginTop": 28}
        layout = {"layout": "design", "items": [item], "heading": heading, "pageCount": 2}
        result, pages = printing.render("Review", [], layout, self.day, parameters={"branch": "North"})
        self.assertEqual(pages, 2)
        first, second = page_texts(result)
        for phrase in ("29/02/2024", "Remarks", "Domestic", "Clearing", "29 Feb 2024", "North", "Total", "23"):
            self.assertIn(phrase, first)
        self.assertNotIn("Clearing", second)
        self.assertIn("29/02/2024", second)
        with pypdfium2.PdfDocument(result) as pdf:
            image = pdf[0].render(scale=2).to_pil().convert("RGB")
            self.assertEqual(image.getpixel((4, 4)), (240, 240, 255))
            self.assertEqual(image.getpixel((132, 60)), (17, 34, 255))
            self.assertEqual(image.getpixel((40, 60)), (240, 240, 255))
            self.assertIn((255, 0, 0), image.getdata())
        heading.update(headerLine=False, footerLine=False)
        result, _ = printing.render("Review", [], layout, self.day)
        with pypdfium2.PdfDocument(result) as pdf:
            self.assertEqual(pdf[0].render(scale=2).to_pil().convert("RGB").getpixel((132, 60)), (240, 240, 255))

    def test_movable_date_stays_live_and_shares_the_header_with_a_fixed_title(self):
        box = dict(kind="label", x=800, y=5, w=200, h=42, text="{date-1}", dateFormat="DD/MM/YYYY",
                   size=10, repeat=True, align="right")
        layout = dict(layout="design", autoAdjust=True, dateVisible=False, title="Fixed title",
                      heading={"freeHeader": True, "titleAlign": "right"}, items=[box])
        for day, expected in [(self.day, "29/02/2024"), (date(2027, 1, 1), "31/12/2026")]:
            frames = {}
            pdf, _ = printing.render("Review", [], layout, day, preview_page=1, layout_info=frames)
            text = page_texts(pdf)[0]
            self.assertIn("Fixed title", text)
            self.assertEqual(text.count(expected), 1)
            self.assertEqual(frames[0]["y"], 5)
        box.update(text="As of {report_date-1}", dateFormat="YYYY-MM-DD")
        pdf, _ = printing.render("Review", [], layout, self.day, parameters={"report_date": "01-01-2026"})
        self.assertIn("As of 2025-12-31", page_texts(pdf)[0])
        box.update(dateFormat="invalid")
        with self.assertRaises(ValidationError):
            printing.template(layout)

    def test_large_centered_heading_with_date_and_movable_replacement(self):
        options = {"layout": "design", "headerSize": 48, "title": "Summary",
                   "heading": {"titleAlign": "center"}, "pageCount": 2}
        for movable in (False, True):
            if movable:
                options["heading"].update(titleVisible=False, freeHeader=True)
                options["items"] = [dict(kind="label", page=2, text="Focus", size=48,
                                         x=160, y=5, w=680, h=80, align="center", valign="middle")]
            content, _ = printing.render("Review", [], options, self.day)
            first, second = page_texts(content)
            self.assertIn("01 Mar 2024", second)
            if movable:
                self.assertNotIn("Summary", first + second)
                self.assertNotIn("Focus", first)
                self.assertIn("Focus", second)
            else:
                self.assertIn("Summary", second)
            with pypdfium2.PdfDocument(content) as pdf:
                self.assertEqual(pdf.get_metadata_dict()["Author"], "DATACanvas")
                page = pdf[1]
                text = page.get_textpage()
                boxes = [text.get_rect(i) for i in range(text.count_rects())]
                left, bottom, right, top = max(boxes, key=lambda b: b[3] - b[1])
                self.assertAlmostEqual((left + right) / 2, page.get_width() / 2, delta=3)
                self.assertGreater(top - bottom, 29)
                self.assertGreater(top, page.get_height() - 70)
                text.close()
                page.close()

    def test_hide_title_and_footer_independently_of_date_and_page(self):
        options = {"layout": "design", "items": [], "title": "Title to hide", "footer": "Footer to hide",
                   "heading": {"titleVisible": False, "footerTextVisible": False, "dateText": "{date-1}"}}
        pdf, _ = printing.render("Review", [], options, self.day)
        text = page_texts(pdf)[0]
        self.assertIn("29 Feb 2024", text)
        self.assertIn("Page 1", text)
        self.assertNotIn("to hide", text)

    def test_empty_grid_preserves_intentional_blanks(self):
        item = self.manual()
        item["manual"] = {"headers": ["", ""], "rows": [["", ""], ["", ""]]}
        _, labels, rows = printing.sections([], {"sections": [item]})[0][0]
        self.assertEqual(labels, ["", ""])
        self.assertEqual(rows, [["", ""], ["", ""]])
        body, _ = printing.render("Empty", [[["R9 Hold"]]], {"layout": "design", "items": [item]}, self.day)
        self.assertNotIn("R9 Hold", page_texts(body)[0])

    def test_period_combines_only_linked_rows(self):
        linked = {"kind": "table", "sheet": 0, "x": 0, "y": 450, "w": 800, "h": 450}
        layout = {"layout": "design", "items": [self.manual(), linked]}
        self.assertEqual(periods.tables(layout), [linked])
        combined = {id(linked): [["REP-DATE", "Value"], ["2024-03-01", 8], ["2024-03-02", 3]]}
        data, _ = printing.render("Range", [[["Value"], [8]]], layout, self.day, tables=combined)
        text = page_texts(data)[0]
        self.assertEqual(text.count("Domestic"), 1)
        self.assertEqual(text.count("REP-DATE"), 1)
        self.assertIn("2024-03-02", text)

    def test_layout_limits(self):
        for options in ({"marginLeft": 7}, {"footerHeight": True}, {"headerHeight": 142},
                        {"pageColor": "red"}, {"footerLineStyle": "bogus"}, {"headerLineSize": 8}):
            with self.subTest(options=options), self.assertRaises(ValidationError):
                printing.template({"heading": options})
        for extra in ({"range": "A1:B2"}, {"bindingId": "primary"}, {"sheet": 1},
                      {"manual": {"headers": ["A", "B"], "rows": [["a"]]}},
                      {"manual": {"headers": ["A"], "rows": [[True]]}},
                      {"manual": {"headers": ["A"], "rows": [["x"]]*101}}):
            with self.subTest(extra=extra), self.assertRaises(ValidationError):
                printing.template({"layout": "design", "items": [{**self.manual(), **extra}]})
