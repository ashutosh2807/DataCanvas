"""Report parameters are display tokens, never a second expression language."""
from copy import deepcopy
from datetime import date

from django.test import SimpleTestCase

from . import parameters, printing
from .test_printing import page_texts


class PrintParameterTests(SimpleTestCase):
    def test_layout_dates_accept_numeric_and_oracle_bind_names(self):
        for key in ("1", "rep$date", "the#date", "from", "p_repdt"):
            labels = parameters.display([{"name": key, "type": "date"}], {key: "2026-12-28"})
            self.assertEqual(printing._label(f'[=FORMAT(PARAM("{key}"),"DD/MM/YYYY")]',
                                             labels, "Today", 1), "28/12/2026")

    def test_display_tokens_are_literal_and_match_whole_names(self):
        inputs = {"p": r"North\1 :p_dt {page}", "p_dt": "March", "page": "Custom"}
        value = (":P {p} :p_dt :p_dt2 {unknown} {page} :page {date} "
                 "sales:p ::p {p}suffix prefix{p} https://example.org/:p?q={p_dt}")
        self.assertEqual(
            printing._label(value, inputs, "Today", 3),
            r"North\1 :p_dt {page} North\1 :p_dt {page} March :p_dt2 {unknown} 3 Custom Today "
            "sales:p ::p {p}suffix prefix{p} https://example.org/:p?q={p_dt}",
        )

    def test_report_labels_respond_to_new_values_without_changing_the_template(self):
        url = "https://example.org/:p_repdt"
        options = {
            "layout": "design", "title": "As of :P_REPDT", "subtitle": "Branch {office}",
            "footer": "Selected :p_repdt / printed {date} / sheet {page}",
            "items": [
                dict(kind="label", x=0, y=0, w=1000, h=80, text="Totals for {p_repdt}"),
                dict(kind="field", x=0, y=90, w=1000, h=80, text="At :OFFICE = ", sheet=0, cell="B2"),
                dict(kind="link", x=0, y=180, w=1000, h=80, text="Open :office", url=url),
                dict(kind="table", x=0, y=280, w=1000, h=270, sheet=0, title="Data :p_repdt"),
                dict(kind="bar", x=0, y=590, w=1000, h=410, sheet=0, title="Graph {P_REPDT}"),
            ],
        }
        original = deepcopy(options)
        for day, page in [("21-12-2026", None), ("22-12-2026", 1)]:
            links = []
            content, count = printing.render(
                "Metrics", [[["Branch", "Volume"], [":office", 7], ["London", 3]]],
                options, date(2026, 12, 28), preview_page=page, links=links,
                parameters={"p_repdt": day, "OFFICE": "Delhi"},
            )
            self.assertEqual(options, original)
            self.assertEqual(count, 1)
            rendered, = page_texts(content)
            for expected in (f"As of {day}", "Branch Delhi", f"Totals for {day}", "At Delhi = 7",
                             "Open Delhi", f"Data {day}", f"Graph {day}", ":office",
                             f"Selected {day} / printed 28 Dec 2026 / sheet 1"):
                self.assertIn(expected, rendered)
            if page is not None:
                self.assertEqual(links[0][0], url)
                self.assertTrue(printing.raster(content, 1, True).startswith(b"\xff\xd8"))

    def test_automatic_layout_on_a_later_page(self):
        matrix = [["Label", "Count"]] + [["Record", i] for i in range(110)]
        options = {"sections": [{"sheet": 0, "title": "Sales {office} / {page}"}]}
        content, count = printing.render("Analysis", [matrix], options,
                                         parameters={"office": "Tokyo"}, preview_page=2)
        self.assertGreater(count, 1)
        rendered, = page_texts(content)
        self.assertIn("Sales Tokyo / 2", rendered)
