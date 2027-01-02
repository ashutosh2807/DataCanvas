"""Exercise PDF downloads and the worker's file destination beyond 500 pages."""
from pathlib import Path
from tempfile import TemporaryDirectory

from django.test import SimpleTestCase

from .printing import render
from .test_printing import page_texts


class LargePDFTests(SimpleTestCase):
    # A short frame fits exactly one detail row plus a repeated column heading.
    layout = {"layout": "design", "items": [
        dict(kind="table", sheet=0, x=0, y=0, w=1000, h=75)
    ]}
    data = [[["Reference"]] + [[f"Branch-{n:04}"] for n in range(1, 504)]]

    def test_wide_automatic_table_repeats_identifier_and_keeps_last_field(self):
        matrix = [["ID"] + [f"F{i:03}" for i in range(1, 1000)], ["Key"] + list(range(1, 1000))]
        pdf, count = render("Wide", [matrix], {})
        pages = page_texts(pdf)
        self.assertGreater(count, 50)
        self.assertTrue(all("Key" in page for page in pages))
        self.assertIn("F999", pages[-1])
        text = " ".join(pages)
        for label in matrix[0][1:]:
            self.assertEqual(text.count(label), 1)

    def test_download_and_worker_keep_all_rows_and_preview_the_last_page(self):
        content, count = render("Review", self.data, self.layout)
        self.assertEqual(count, 503)
        pages = page_texts(content)
        self.assertEqual(len(pages), count)
        for number, page in enumerate(pages, 1):
            self.assertIn("Reference", page)
            self.assertIn(f"Page {number}", page)
            self.assertIn(f"Branch-{number:04}", page)
            self.assertEqual(page.count("Branch-"), 1)

        progress = []
        with TemporaryDirectory() as folder:
            output = Path(folder) / "review.pdf"
            result = render("Review", self.data, self.layout, output_path=output, progress=progress.append)
            self.assertEqual(result, (None, count))
            self.assertEqual(progress, list(range(1, count + 1)))
            self.assertEqual(page_texts(output), pages)

        preview, total = render("Review", self.data, self.layout, preview_page=count)
        self.assertEqual(total, count)
        self.assertEqual(page_texts(preview), [pages[-1]])

    def test_worker_can_cancel_before_writing_the_pdf(self):
        class Cancelled(Exception):
            pass

        def stop(page):
            if page == 3:
                raise Cancelled()

        with TemporaryDirectory() as folder:
            output = Path(folder) / "review.pdf"
            with self.assertRaises(Cancelled):
                render("Review", self.data, self.layout, output_path=output, progress=stop)
            self.assertFalse(output.exists())
