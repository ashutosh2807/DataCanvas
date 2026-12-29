"""Worksheet summaries emitted by static/bi-books.js."""

from unittest import TestCase

from .excel_summary import translate


PRESENT = '(Sheet1!A2:A6<>"")+(Sheet1!B2:B6<>"")+(Sheet1!C2:C6<>"")'
BRANCH = 'IF(Sheet1!A2:A6="","(blank)",Sheet1!A2:A6)'
DESK = 'IF(Sheet1!B2:B6="","(blank)",Sheet1!B2:B6)'
ROWS = f"UNIQUE(FILTER({BRANCH},{PRESENT}))"
PIVOT = f"UNIQUE(FILTER({DESK},{PRESENT}))"
PAIR = f"UNIQUE(HSTACK(FILTER({BRANCH},{PRESENT}),FILTER({DESK},{PRESENT})))"
VALUE = "Sheet1!C2:C6"
VALUES = [["Branch", "FX", "Bond"], ["West", 150, 5], ["East", 30, 20]]


def groups(method="SUM"):
    tests = f"{PRESENT},{BRANCH}=A2"
    if method != "ROWS":
        tests += f",ISNUMBER({VALUE})"
    fallback = "0" if method in ("ROWS", "SUM") else '""'
    return {
        "A1": f'=IF(OR(ROWS({ROWS})>2),"Rebuild groups",Sheet1!A1)',
        "A2": f"=ARRAY_CONSTRAIN({ROWS},2,1)",
        "B2": f'=IF(OR(A2=""),"",IFNA({method}(FILTER({VALUE},{tests})),{fallback}))',
    }


def pivot():
    cells = {
        "A1": f'=IF(OR(ROWS({ROWS})>2,ROWS({PIVOT})>2),"Rebuild groups",Sheet1!A1)',
        "A2": f"=ARRAY_CONSTRAIN({ROWS},2,1)",
        "B1": f"=TRANSPOSE(ARRAY_CONSTRAIN({PIVOT},2,1))",
    }
    for col in "BC":
        for r in (2, 3):
            tests = f"{PRESENT},{BRANCH}=A{r},{DESK}={col}1,ISNUMBER({VALUE})"
            cells[f"{col}{r}"] = f'=IF(OR(A{r}="",{col}1=""),"",IFNA(SUM(FILTER({VALUE},{tests})),0))'
    return cells


class ExcelSummaryTests(TestCase):
    def test_pivot_spills_are_live_and_overflow_in_either_direction_is_visible(self):
        formulas = translate(pivot(), VALUES)
        self.assertEqual(set(formulas), {f"{c}{r}" for c in "ABC" for r in (1, 2, 3)})
        for source, cse in formulas.values():
            self.assertTrue(cse)
            self.assertTrue(source.startswith("="))
            self.assertNotRegex(source, r"ARRAY_CONSTRAIN|UNIQUE|FILTER|IFNA|HSTACK")
        self.assertIn(f"INDEX({BRANCH},MATCH(", formulas["A2"][0])
        self.assertIn("TRANSPOSE(A2:A2)", formulas["A3"][0])
        self.assertIn(f"INDEX({DESK},MATCH(", formulas["B1"][0])
        self.assertIn("TRANSPOSE(COLUMN(B1:B1))", formulas["C1"][0])
        self.assertIn("ROW(A2:A3)", formulas["A1"][0])
        self.assertIn("COLUMN(B1:C1)", formulas["A1"][0])
        self.assertIn('"Rebuild groups",Sheet1!A1', formulas["A1"][0])
        self.assertIn(f"({BRANCH}=A3)*({DESK}=C1)", formulas["C3"][0])

    def test_multiple_dimensions_share_the_same_source_row(self):
        cells = {
            "A1": f'=IF(OR(ROWS({PAIR})>4),"Rebuild groups",Sheet1!A1)',
            "B1": "=Sheet1!B1",
            "A2": f"=ARRAY_CONSTRAIN({PAIR},4,2)",
            "C2": f'=IF(OR(A2=""),"",IFNA(ROWS(FILTER({VALUE},{PRESENT},{BRANCH}=A2,{DESK}=B2)),0))',
        }
        formulas = translate(cells, [[None] * 3 for _ in range(5)])
        self.assertNotIn("B1", formulas)
        for row in range(2, 6):
            for col, key in (("A", BRANCH), ("B", DESK)):
                self.assertIn(f"INDEX({key},", formulas[f"{col}{row}"][0])
        self.assertIn(f"({BRANCH}=TRANSPOSE(A2:A4))*({DESK}=TRANSPOSE(B2:B4))", formulas["B5"][0])
        self.assertIn(f"({BRANCH}=A2)*({DESK}=B2)", formulas["C2"][0])

    def test_numeric_aggregates_and_row_count(self):
        mask = f"({PRESENT}>0)*({BRANCH}=A2)"
        selected = f"IF({mask}*(ISNUMBER({VALUE})),{VALUE})"
        for method, expected in {
            "SUM": f"SUM({selected})",
            "ROWS": f"SUM({mask})",
            "AVERAGE": f'IFERROR(AVERAGE({selected}),"")',
            "MIN": f'IFERROR(SMALL({selected},1),"")',
            "MAX": f'IFERROR(LARGE({selected},1),"")',
        }.items():
            with self.subTest(method=method):
                output = translate(groups(method), VALUES)
                self.assertEqual(output["B2"], (f'=IF(OR(A2=""),"",{expected})', True))

    def test_quoted_sheet_and_literal_blank_label(self):
        cells = {a: s.replace("Sheet1", "'Desk''s (A+B)'").replace("(blank)", "((blank))")
                 for a, s in pivot().items()}
        output = translate(cells, VALUES)
        self.assertIn("'Desk''s (A+B)'!A1", output["A1"][0])
        self.assertIn('"((blank))"', output["B1"][0])
        self.assertIn("ISNUMBER('Desk''s (A+B)'!C2:C6)", output["B2"][0])

    def test_offset_selection_uses_its_header_and_rejects_mixed_source_ranges(self):
        cells = {a: s.replace("A2:A6", "Y12:Y16").replace("B2:B6", "Z12:Z16")
                 .replace("C2:C6", "AA12:AA16").replace("Sheet1!A1", "Sheet1!Y11")
                 for a, s in pivot().items()}
        output = translate(cells, VALUES)
        self.assertIn("Sheet1!Y11", output["A1"][0])
        self.assertIn("Sheet1!AA12:AA16", output["B2"][0])
        for other in ("Sheet2!AA12:AA16", "Sheet1!AA12:AA17", "Sheet1!AC12:AC16"):
            mixed = {a: s.replace("Sheet1!AA12:AA16", other) for a, s in cells.items()}
            self.assertEqual(translate(mixed, VALUES), {})

    def test_unrelated_formulas_and_shape_mismatches_are_not_rewritten(self):
        cells = groups()
        for updates in (
            {"A1": "=Sheet1!A1"},
            {"A2": "=ARRAY_CONSTRAIN(UNIQUE(Sheet1!A2:A6),2,1)"},
            {"A2": cells["A2"] + "+1"},
            {"A2": cells["A2"].replace(",2,1)", ",9999,1)")},
            {"A3": "=10"},
        ):
            self.assertEqual(translate(cells | updates, VALUES), {})
        for other in ("=SUM(Sheet1!C2:C6)", cells["B2"] + "+10", cells["B2"].replace("A2=", "B1=")):
            self.assertNotIn("B2", translate(cells | {"B2": other}, VALUES))
        self.assertEqual(translate(cells, VALUES[:2]), {})
