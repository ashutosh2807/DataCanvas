"""Authored pages and table continuation pages share one printed sequence."""
from django.core.exceptions import ValidationError
from django.test import SimpleTestCase

from .printing import render, template
from .test_printing import page_texts


class DesignPageTests(SimpleTestCase):
    frame = {"x": 0, "y": 0, "w": 950, "h": 90}

    def test_independent_pages_and_continuations(self):
        data = [["Item"]] + [[f"Entry {n:02}"] for n in range(21)]
        items = [
            dict(self.frame, kind="label", page=3, text="Closing {page}"),
            dict(self.frame, kind="label", text="Introduction"),
            dict(self.frame, kind="table", sheet=0, page=2, y=200, h=170),
            dict(self.frame, kind="label", page=2, repeat=True, text="Details {page}"),
            dict(self.frame, kind="label", page=2, y=90, text="Only once"),
        ]
        options = {"layout": "design", "pageCount": 3, "items": items}
        content, count = render("Review", [data], options)
        pages = page_texts(content)
        self.assertGreater(count, 3)
        self.assertEqual(count, len(pages))
        self.assertIn("Introduction", pages[0])
        self.assertIn("Only once", pages[1])
        self.assertNotIn("Only once", "".join(pages[2:]))
        for number, text in enumerate(pages[1:-1], 2):
            self.assertIn(f"Details {number}", text)
            self.assertNotIn("Introduction", text)
            self.assertNotIn("Closing", text)
        self.assertIn(f"Closing {count}", pages[-1])
        self.assertNotIn("Details", pages[0] + pages[-1])
        for row in data[1:]:
            self.assertEqual("".join(pages).count(row[0]), 1)
        for number, expected in enumerate(pages, 1):
            preview, total = render("Review", [data], options, preview_page=number)
            self.assertEqual(count, total)
            self.assertEqual(page_texts(preview), [expected])

    def test_blank_pages_never_fall_back_to_data(self):
        options = {"layout": "design", "items": [], "pageCount": 3,
                   "headerVisible": False, "footerVisible": False}
        for preview, expected in ((None, 3), (2, 1)):
            content, count = render("Blank", [[["Private"]]], options, preview_page=preview)
            self.assertEqual(count, 3)
            self.assertEqual(page_texts(content), [""] * expected)

    def test_page_bounds(self):
        for count, page in ((True, 1), (0, 1), (101, 1), (1, 2), (2, 0), (2, "1"), (2, False)):
            with self.subTest(count=count, page=page), self.assertRaises(ValidationError):
                template({"layout": "design", "pageCount": count,
                          "items": [dict(self.frame, page=page, kind="label")]})
        item = dict(self.frame, kind="label")
        with self.assertRaises(ValidationError):
            template({"layout": "design", "pageCount": 2, "items": [item] * 49})
        template({"layout": "design", "pageCount": 2,
                  "items": [item] * 48 + [dict(item, page=2)] * 48})
