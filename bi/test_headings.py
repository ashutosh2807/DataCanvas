from datetime import date

from django.core.exceptions import ValidationError
from django.test import SimpleTestCase

from . import printing
from .test_printing import page_texts


class HeadingTests(SimpleTestCase):
    def render(self, heading, *, period=False):
        section = {"sheet": 0}
        options = {
            "title": "Year end", "subtitle": "Branch totals", "footer": "Finance",
            "sections": [section], "heading": heading,
            "periodRange": ["2026-12-21", "2026-12-23"],
        }
        data = [["Name", "Balance"], ["London", 66]]
        result, _ = printing.render("Report", [data], options, date(2026, 12, 27),
                                    tables={id(section): data} if period else None,
                                    parameters={"p_repdt": "23-12-2026"})
        return page_texts(result)[0]

    def test_single_day_and_range_dates_remain_distinct(self):
        original = self.render({})
        self.assertIn("27 Dec 2026", original)
        self.assertNotIn("2026-12-21", original)
        self.assertIn("2026-12-21 – 2026-12-23 / Branch totals", self.render({}, period=True))
        options = {"rangePosition": "after", "rangeText": "From {from} to {to}", "dateFormat": "DD/MM/YYYY",
                   "headerFill": True, "headerLine": False, "titleAlign": "center", "subtitleAlign": "right",
                   "dateText": "As of :p_repdt", "pageText": "Sheet {page}", "footerFont": "serif",
                   "footerColor": "#163965", "footerLineColor": "#007700", "footerFill": True}
        styled = self.render(options, period=True)
        for phrase in ("Branch totals / From 21/12/2026 to 23/12/2026", "As of 23-12-2026", "Sheet 1", "Finance"):
            self.assertIn(phrase, styled)
        self.assertNotIn("27 Dec 2026", styled)
        self.assertNotIn("Branch totals", self.render({**options, "rangePosition": "replace"}, period=True))
        self.assertNotIn("From 21", self.render({**options, "rangePosition": "hide"}, period=True))

    def test_heading_inputs_checked(self):
        for heading in (None, [], {"headerFill": 1}, {"subtitleAlign": "bottom"}, {"rangeText": 4},
                        {"dateText": "z"*257}, {"titleColor": "google"}, {"dateWidth": -5},
                        {"rangePosition": False}, {"headerFont": 3}, {"dateFormat": "???"}):
            with self.subTest(heading=heading), self.assertRaises(ValidationError):
                printing.template({"heading": heading})
