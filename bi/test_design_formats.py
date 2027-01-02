"""Appearance and cell links must survive the server rendering boundary."""
from django.core.exceptions import ValidationError
from django.test import SimpleTestCase

from . import cell_refs, printing, table_styles
from .test_printing import page_texts


class DesignFormatsTests(SimpleTestCase):
    def test_scoped_inline_references_and_manual_table(self):
        metadata = cell_refs.sources({"sheets": [
            {"name": "Detail", "blocks": [{"title": "R9 Hold"}]},
            {"name": "Summary"},
        ]})
        matrices = [[["Account"], ["North"], ["{date}"]], [["Ready"]]]
        settings = {
            "layout": "design", "title": 'Status {SHEET["Summary"].A1}',
            "items": [
                dict(kind="label", text='Name ={DATASET["R9 HOLD"].A2} / {A3}', x=0, y=0, w=700, h=100,
                     align="justify", underline=True, italic=True, wrap=True),
                dict(kind="table", sheet=0, x=0, y=200, w=1000, h=700,
                     manual={"headers": ["Desk", "Status"], "rows": [['{SHEET["detail"].A2}', "{A1}"]]},
                     tableStyle={"columns": {"0": {"italic": True, "bg": "#135743"}},
                                 "rows": {"1": {"size": 14}},
                                 "cells": {"1:1": {"color": "#b12436", "bold": True, "underline": True}}}),
            ],
        }
        content, pages = printing.render("Review", matrices, settings, references=metadata)
        self.assertEqual(pages, 1)
        text = page_texts(content)[0]
        self.assertIn("Status Ready", text)
        self.assertIn("Name North / {date}", text)  # no recursive expression substitution
        self.assertEqual(text.count("North"), 2)
        self.assertIn("Account", text)

    def test_no_fallback_to_other_sheets_or_unknown_datasets(self):
        resolver = cell_refs.resolver([[["secret"]], [[None]]], {
            "sheetNames": ["One", "Two"],
            "datasetRefs": [{"title": "Same", "sheet": i} for i in range(2)],
        })
        for ref in ('{DATASET["Same"].A1}', '{SHEET["Deleted"].A1}', '{ALM1}'):
            self.assertEqual(printing._label(ref, {}, None, 1, resolve=resolver), "#REF!")
        wide = cell_refs.resolver([[[None]*999 + ["Balance"]]], {})
        self.assertEqual(printing._label("{ALL1}", {}, None, 1, resolve=wide), "Balance")
        self.assertEqual(printing._label('{SHEET["Two"].A1}', {}, None, 1, resolve=resolver), "")
        self.assertEqual(printing._label("{A1}", {"a1": "bind"}, None, 1, resolve=resolver), "bind")
        with self.assertRaises(ValidationError):
            cell_refs.resolver([[["x"]]], {"datasetRefs": [{"title": "x", "sheet": -1}]})

    def test_formats_follow_table_columns_and_conditional_rules_win(self):
        style = {"columns": {"0": {"italic": True, "color": "#123456"}},
                 "rows": {"1": {"size": 18, "bg": "#333333"}},
                 "cells": {"1:0": {"size": 14, "bold": False, "bg": "#000000", "align": "justify"}},
                 "rules": [{"column": 0, "op": "gt", "value": "5", "target": "cell",
                            "bg": "#00FF00", "color": "#000000", "bold": True}]}
        table_styles.validate(style)
        fmt = table_styles.Formats(style, offset=1)
        self.assertEqual(fmt.for_row(0, ["REP-DATE", "Net"])[1], style["columns"]["0"])
        actual = fmt.for_row(1, ["2026-01-01", 8])
        self.assertEqual(actual[1]["bg"], "#00FF00")
        self.assertTrue(actual[1]["bold"] and actual[1]["italic"])
        self.assertEqual(actual[1]["size"], 14)
        self.assertEqual(actual[0], style["rows"]["1"])
        self.assertEqual(fmt.for_row(1, ["2026-01-02", 0])[1]["bg"], "#000000")
        self.assertNotIn("bg", fmt.for_row(None, ["Total", 10])[1])

    def test_bad_styles_are_rejected_before_rendering(self):
        for style in [{"cells": {"10001:0": {}}}, {"cells": {"0:100": {}}}, {"rows": {"-1": {}}},
                      {"cells": {"1:0": {"bg": "red"}}}, {"rows": {"0": {"size": 49}}},
                      {"columns": {"0": {"italic": 1}}}, {"cells": {"0:0": {"other": 1}}}]:
            with self.subTest(style=style), self.assertRaises(ValidationError):
                table_styles.validate(style)

    def test_preview_cell_bounds_follow_custom_widths_and_ignore_totals(self):
        cells = {}
        table = dict(kind="table", sheet=0, x=0, y=100, w=800, h=700, title="Balances",
                     total=True, widths=[1, 3], tableStyle={"rows": {"2": {"size": 26}}})
        settings = {"layout": "design", "items": [table]}
        matrix = [[["Desk", "Amount"], ["North", 2], ["South", 3]]]
        printing.render("Test", matrix, settings, preview_page=1, cell_bounds=cells)
        self.assertEqual(cells[0]["x"], [0, 2500, 10000])
        edges = cells[0]["y"]
        self.assertEqual(len(edges), 4)
        self.assertGreater(edges[0], 0)
        self.assertGreater(edges[3]-edges[2], edges[2]-edges[1])
        table["widths"] = [1, 14]
        table["tableStyle"] = {"cells": {"1:0": {"size": 48}}}
        with self.assertRaisesMessage(ValidationError, "reduce the cell font size"):
            printing.render("Test", matrix, settings)
