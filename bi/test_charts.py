"""Printed charts use the same vector artwork in PDF downloads and previews."""

from django.core.exceptions import ValidationError
from django.test import SimpleTestCase
import pypdfium2

from .printing import raster, render


class ChartTests(SimpleTestCase):
    def chart(self, rows, **options):
        item = {"kind": "bar", "sheet": 0, "x": 0, "y": 0, "w": 700, "h": 800, **options}
        data = [["Branch", "Balance"], *rows]
        document, pages = render("Results", [data], {"layout": "design", "items": [item]})
        self.assertEqual(pages, 1)
        return document

    def labels(self, document):
        with pypdfium2.PdfDocument(document) as pdf:
            page = pdf[0]
            text = page.get_textpage()
            labels = text.get_text_bounded()
            text.close()
            page.close()
            return labels

    def test_signed_charts_preserve_values_and_have_distinct_previews(self):
        rows = [["North", -2550], ["Central", 0], ["West", 3500]]
        previews = set()
        for chart in ("bar", "column", "trend"):
            with self.subTest(chart=chart):
                document = self.chart(rows, chart=chart)
                labels = self.labels(document)
                for value in ("Balance", "North", "Central", "West", "-2,550", "3,500"):
                    self.assertIn(value, labels)
                previews.add(raster(document, 1, False))
        self.assertEqual(len(previews), 3)
        self.assertEqual(raster(self.chart(rows), 1, False), raster(self.chart(rows, chart="bar"), 1, False))

    def test_pie_legend_includes_zero_rows_and_avoids_sum_overflow(self):
        document = self.chart([["A", 9e307], ["B", 0], ["C", 9e307]], chart="pie", title="Shares")
        labels = self.labels(document)
        self.assertIn("Shares", labels)
        self.assertEqual(labels.count("50.0%"), 2)
        self.assertIn("0.0%", labels.split())

    def test_dense_and_single_point_charts_fit_their_frames(self):
        for style in ("bar", "column", "trend"):
            with self.subTest(chart=style):
                rows = [[f"Group {i}", i - 20] for i in range(40)]
                labels = self.labels(self.chart(rows, chart=style))
                self.assertIn("Group 0", labels)
                self.assertIn("Group 39", labels)
                self.assertIn("West", self.labels(self.chart([["West", 0]], chart=style, size=16)))

    def test_invalid_ranges_and_frames_raise_validation_errors(self):
        for rows in ([], [["A", None]], [["", 1]], [["A", True]], [["A", "12"]],
                     [["A", float("inf")]], [["A", float("nan")]], [["A", 1]] * 41):
            with self.subTest(rows=rows), self.assertRaises(ValidationError):
                self.chart(rows)
        for rows in ([["A", -1], ["B", 3]], [["A", 0]], [["A", 1]] * 13):
            with self.subTest(rows=rows), self.assertRaises(ValidationError):
                self.chart(rows, chart="pie")
        for chart in ("bar", "column", "trend", "pie"):
            with self.subTest(chart=chart), self.assertRaises(ValidationError):
                self.chart([["A", 1]], chart=chart, h=10)

    def test_projection_skips_spacers_and_preserves_source_offsets(self):
        data = [["Extra", "Actual", "", "Budget", "Office"],
                ["omit", 850, None, 121, "North"], ["ignore", -225, None, 3, "East"]]
        item = dict(kind="bar", chart="area", sheet=0, range="B1:E3", xColumn=3, yColumn=0,
                    x=100, y=100, w=800, h=700)
        points = []
        layout = {"layout": "design", "items": [item]}
        doc, _ = render("Chart", [data], layout, chart_points=points, preview_page=1)
        self.assertEqual([(p["category"], p["value"]) for p in points], [("North", "850"), ("East", "-225")])
        self.assertTrue(all(p["series"] == "Actual" and p["item"] == 0 for p in points))
        labels = self.labels(doc)
        self.assertNotIn("Budget", labels)
        self.assertIn("East", labels)
        self.assertEqual(raster(doc, 1, False), raster(render("Chart", [data], layout)[0], 1, False))
        for key, invalid in (("xColumn", 4), ("xColumn", 0), ("yColumn", True),
                             ("yColumn", -2), ("chartAggregate", "other")):
            with self.subTest(key=key, value=invalid), self.assertRaises(ValidationError):
                render("Chart", [data], {"layout": "design", "items": [{**item, key: invalid}]})

    def test_grouping_precedes_point_limit_and_honors_column_selection(self):
        data = [["Office", "Other", "Hours"]] + [["West", 10, 1], ["East", 11, 2], ["West", 0, 3]] * 20
        data.append(["East", 100, None])
        for mode, expected in (("sum", "80"), ("average", "2"), ("count", "40"), ("min", "1"), ("max", "3")):
            with self.subTest(mode=mode):
                points = []
                item = dict(kind="bar", chart="donut", sheet=0, xColumn=0, yColumn=2, chartAggregate=mode,
                            x=0, y=0, w=800, h=700)
                doc, _ = render("Chart", [data], {"layout": "design", "items": [item]},
                                chart_points=points, preview_page=1)
                self.assertEqual([p["category"] for p in points], ["West", "East"])
                self.assertEqual(points[0]["value"], expected)
                self.assertGreater(points[0]["slice"][-1], 0)
                self.assertIn(points[0]["percent"], self.labels(doc))
                self.assertAlmostEqual(sum(p["slice"][5] for p in points), 360)
        self.assertIn("Count of Balance", self.labels(self.chart([["A", "text"]], chartAggregate="count")))

    def test_only_the_requested_page_exposes_chart_points(self):
        data = [["Office", "Value"], ["North", 55], ["East", 0]]
        for style in ("column", "bar", "area", "trend", "pie", "donut"):
            item = dict(kind="bar", sheet=0, chart=style, x=0, y=0, w=800, h=800)
            layout = {"layout": "design", "pageCount": 2, "items": [item, dict(item, page=2)]}
            points = []
            render("Report", [data], layout, chart_points=points, preview_page=2)
            self.assertEqual([p["item"] for p in points], [1, 1])
            for p in points:
                self.assertTrue(all(0 <= v <= 100 for v in p["box"]))
            if style in ("pie", "donut"):
                self.assertNotIn("slice", points[1])
                self.assertEqual(points[1]["box"], points[1]["legend"])
                self.assertEqual(points[0]["slice"][5], 360)
