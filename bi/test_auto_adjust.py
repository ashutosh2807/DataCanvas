"""Check designer geometry against the actual paginated report."""
from copy import deepcopy
from itertools import combinations
import re

from django.core.exceptions import ValidationError
from django.test import SimpleTestCase

from .printing import render, template
from .test_printing import page_texts


class AutoAdjustTests(SimpleTestCase):
    def assert_separate(self, frames):
        for frame in frames.values():
            for pos, span in (("x", "w"), ("y", "h")):
                self.assertGreaterEqual(frame[pos], 0)
                self.assertGreater(frame[span], 0)
                self.assertLessEqual(frame[pos] + frame[span], 1000)
        for a, b in combinations(frames.values(), 2):
            self.assertTrue(any(a[p]+a[s] <= b[p] or b[p]+b[s] <= a[p]
                                for p, s in (("x", "w"), ("y", "h"))),
                            f"Frames overlap: {a} / {b}")

    def test_shortened_table_keeps_1000_rows_and_wrapped_names(self):
        ids = [f"TX{i:04}" for i in range(1000)]
        rows = [["Reference", "Customer"]] + [[code, "North"] for code in ids]
        for i in (2, 528):
            rows[i][1] = "Regional services and administration " * 6 + f"END{i}"
        data = [[], rows]
        settings = {"layout": "design", "autoAdjust": True, "pageCount": 2, "items": [
            dict(kind="table", sheet=1, range="A1:B1001", title="Transactions",
                 x=0, y=60, w=1000, h=18, widths=[1, 3]),
            dict(kind="label", text="Daily review {page}", repeat=True, x=0, y=0, w=500, h=85),
            dict(kind="label", text="Introduction", x=500, y=0, w=500, h=85),
            dict(kind="label", page=2, text="Appendix", x=0, y=0, w=1000, h=100),
        ]}
        original = deepcopy(settings)
        pdf, count = render("Report", data, settings)
        pages = page_texts(pdf)
        self.assertEqual(len(pages), count)
        self.assertGreater(count, 2)
        self.assertLess(count, 100)  # Continuations use page space, even with a tiny first frame.
        self.assertEqual(re.findall(r"TX\d{4}", "".join(pages)), ids)
        self.assertIn("Introduction", pages[0])
        self.assertNotIn("Introduction", "".join(pages[1:]))
        for i, text in enumerate(pages[:-1], 1):
            self.assertIn(f"Daily review {i}", text)
            self.assertIn("Transactions", text)
            self.assertIn("Reference", text)
            self.assertNotIn("Appendix", text)
        self.assertIn("Appendix", pages[-1])
        self.assertNotIn("Daily review", pages[-1])
        for i in (2, 528):
            self.assertIn(f"END{i}", next(p for p in pages if ids[i-1] in p))

        frames, cells = {}, {}
        preview, total = render("Report", data, settings, preview_page=1, layout_info=frames, cell_bounds=cells)
        self.assertEqual(total, count)
        self.assertEqual(page_texts(preview), pages[:1])
        self.assertEqual(set(frames), {0, 1, 2})
        self.assert_separate(frames)
        self.assertEqual(frames[0]["rows"], 1000)
        self.assertEqual(frames[0]["shown"], len(re.findall(r"TX\d{4}", pages[0])))
        edges = cells[0]["y"]
        self.assertEqual(len(edges), frames[0]["shown"] + 2)
        self.assertLessEqual(edges[-1], 10000)
        self.assertGreater(edges[3]-edges[2], edges[2]-edges[1])  # Only the long name wraps.
        self.assertEqual(settings, original)

    def test_stacked_and_side_by_side_tables_preserve_each_record(self):
        data = [[[f"Header {prefix}"]] + [[f"{prefix}{i:03}"] for i in range(85)]
                for prefix in ("LEFT", "RIGHT", "LOWER")]
        items = [dict(kind="table", sheet=sheet, x=x, y=y, w=w, h=10)
                 for sheet, (x, y, w) in enumerate(((0, 0, 480), (510, 0, 490), (0, 290, 1000)))]
        settings = {"layout": "design", "autoAdjust": True, "items": items}
        frames = {}
        render("Tables", data, settings, preview_page=1, layout_info=frames)
        self.assertEqual(set(frames), {0, 1, 2})
        self.assert_separate(frames)
        self.assertEqual(frames[0]["y"], frames[1]["y"])
        self.assertLess(frames[0]["y"], frames[2]["y"])
        pdf, count = render("Tables", data, settings)
        self.assertGreater(count, 1)
        pages = page_texts(pdf)
        for prefix, matrix in zip(("LEFT", "RIGHT", "LOWER"), data):
            self.assertEqual(re.findall(prefix + r"\d{3}", "".join(pages)), [row[0] for row in matrix[1:]])
        preview, total = render("Tables", data, settings, preview_page=count)
        self.assertEqual(total, count)
        self.assertEqual(page_texts(preview), pages[-1:])

    def test_wrapped_row_moves_intact_when_a_note_occupies_the_space_below(self):
        data = [[["Account", "Amount"], ["East", 2], ["Start " + "Branch office " * 40 + "End", 7]]]
        settings = {"layout": "design", "autoAdjust": True, "items": [
            dict(kind="table", sheet=0, total=True, x=0, y=0, w=1000, h=10, widths=[3, 1]),
            dict(kind="label", text="Prepared by Operations", x=0, y=120, w=1000, h=100),
        ]}
        pdf, count = render("Balances", data, settings)
        self.assertEqual(count, 2)
        first, second = page_texts(pdf)
        self.assertIn("East", first)
        self.assertIn("Prepared by Operations", first)
        self.assertNotIn("Start", first)
        self.assertNotIn("Total", first)
        self.assertIn("Account", second)
        self.assertIn("Start", second)
        self.assertIn("End", second)
        self.assertIn("Total", second)
        self.assertNotIn("Prepared by Operations", second)

    def test_auto_adjust_is_an_explicit_boolean_and_manual_layout_still_works(self):
        for invalid in (1, None, "yes"):
            with self.subTest(value=invalid), self.assertRaises(ValidationError):
                template({"layout": "design", "autoAdjust": invalid})
        data = [[["Desk"]] + [[f"Row {i}"] for i in range(12)]]
        layout = {"layout": "design", "items": [dict(kind="table", sheet=0, x=0, y=0, w=800, h=100)]}
        _, manual = render("Review", data, layout)
        self.assertGreater(manual, 1)
        self.assertEqual(render("Review", data, dict(layout, autoAdjust=False))[1], manual)
        self.assertEqual(render("Review", data, dict(layout, autoAdjust=True))[1], 1)

    def test_wrapping_a_live_field_moves_the_shape_beneath_it(self):
        items = [dict(kind="field", sheet=0, cell="A1", wrap=True, x=0, y=0, w=320, h=14),
                 dict(kind="box", x=0, y=40, w=500, h=80)]
        data = [[["Regional services and administration " * 3 + "West"]]]
        info = {}
        pdf, _ = render("Review", data, dict(layout="design", items=items, autoAdjust=True),
                        layout_info=info, preview_page=1)
        self.assertIn("West", page_texts(pdf)[0])
        self.assertGreater(info[0]["h"], 40)
        self.assertGreater(info[1]["y"], info[0]["h"])

    def test_overfull_page_fails_clearly_instead_of_layering_objects(self):
        items = [dict(kind="box", x=50, y=80, w=580, h=620),
                 dict(kind="box", x=90, y=130, w=600, h=600)]
        with self.assertRaisesMessage(ValidationError, "Move one to another page"):
            render("Review", [], dict(layout="design", items=items, autoAdjust=True))
