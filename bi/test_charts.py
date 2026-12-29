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
