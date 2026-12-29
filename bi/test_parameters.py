"""Report inputs use typed values, never SQL interpolation or client-side paging."""

from datetime import date, datetime
from decimal import Decimal
import sqlite3
from types import SimpleNamespace

from django.core.exceptions import ValidationError
from django.test import SimpleTestCase

from . import datasets, ingest, parameters


DAY = {"name": ":P_REPDT", "type": "date", "default": "2026-12-21"}
HEADERS = ["REPORT_DATE", "Amount", "Code"]
MATRIX = [HEADERS, ["2026-12-21", 12, "001"], ["21 Dec 2026", 14, "001"],
          ["2026-12-21T15:01:00", 10, "001"], ["21-12-2026", 180, "1"],
          ["2026-12-22", 1, "001"], ["2026-12-21 bad", 600, "001"]]
BOOK = {"sheets": [{"blocks": [{}, {}]}]}


class ReportParameterTests(SimpleTestCase):
    def test_alias_is_optional_and_shared_across_mappings_for_one_bind(self):
        base = dict(DAY, column="report_date")
        linked = dict(base, name="p_repdt", block="0")
        for spec in (base, dict(base, alias="  ")):
            self.assertNotIn("alias", parameters.validate({"parameters": [spec]}, HEADERS, BOOK)[0])
        for alias in ("Report date", "A" * 80):
            named = dict(linked, alias=f"  {alias}  ")
            for mappings in ([base, named], [named, base]):
                specs = parameters.validate({"parameters": mappings}, HEADERS, BOOK)
                self.assertEqual([s["alias"] for s in specs], [alias, alias])
                self.assertEqual(parameters.resolve(specs), {"p_repdt": "2026-12-21"})

    def test_invalid_and_conflicting_aliases_are_rejected(self):
        spec = dict(DAY, column="report_date", alias="Report date")
        for alias in ("A" * 81, 123, ["Date"]):
            with self.subTest(alias=alias), self.assertRaises(ValidationError):
                parameters.validate({"parameters": [dict(spec, alias=alias)]}, HEADERS, BOOK)
        with self.assertRaises(ValidationError):
            parameters.validate({"parameters": [spec, dict(spec, alias="As of", block="0")]}, HEADERS, BOOK)

    def test_sql_reuses_named_binds_without_interpolation_and_preserves_static_values(self):
        sql = "SELECT :p_repdt, :P_REPDT, :ts, :n, :code, :fixed FROM dual"
        source = {"kind": "oracle", "profile": "demo", "sql": sql,
                  "binds": {"P_REPDT": "old", ":fixed": "fixed"},
                  "parameters": [
                      DAY, {"name": "ts", "type": "datetime", "default": "2026-12-21T19:04"},
                      {"name": "n", "type": "number", "default": "313.12"},
                      {"name": "code", "type": "text", "default": "001"}]}
        specs = parameters.validate(source, HEADERS, {})
        values = parameters.resolve(specs, {":p_repdt": "2026-12-22", "CODE": "O'Brien", "N": "110.0180"})
        self.assertEqual(parameters.display(specs, values), {
            "p_repdt": "22-12-2026", "ts": "21-12-2026 19:04:00", "n": "110.018", "code": "O'Brien",
        })
        result = parameters.bound_source(source, specs, values)
        self.assertEqual(ingest.validate_source(result), (sql, {
            "p_repdt": date(2026, 12, 22), "ts": datetime(2026, 12, 21, 19, 4),
            "n": Decimal("110.018"), "code": "O'Brien", "fixed": "fixed",
        }))
        self.assertEqual(source["binds"], {"P_REPDT": "old", ":fixed": "fixed"})
        self.assertEqual(parameters.resolve(specs)["p_repdt"], "2026-12-21")

    def test_invalid_settings_and_runtime_overrides(self):
        spec = dict(DAY, column="report_date")
        for invalid in (
            [DAY], [dict(spec, name="")], [dict(spec, type="any")], [dict(spec, column="missing")],
            [dict(spec, column="")], [dict(spec, block="2")], [dict(spec, block=[])],
            [dict(spec, default="2026-02-29")], [dict(spec, type="datetime", default="2026-12-21T22:15Z")],
            [dict(spec, type="number", default="1e222")], [dict(spec, type="number", default="NaN")],
            [dict(spec, type="text", default=["value"])], [dict(spec, type="text", default="\x00")],
            [spec, dict(spec, block="0", default="2026-12-22")], [spec, dict(spec, name="other")],
            [spec] * 65, "invalid", None,
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                parameters.validate({"parameters": invalid}, HEADERS, BOOK)
        specs = parameters.validate({"parameters": [spec]}, HEADERS, BOOK)
        for invalid in ({"p_repdt": ""}, {"p_repdt": {"type": "text"}}, {"fixed": 5}, [],
                        {"p_repdt": "2026-12-21", ":P_REPDT": "2026-12-22"}):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                parameters.resolve(specs, invalid)
        for invalid in ("2026-12-21", "2026-12-21T24:00", "2026-12-21T12:30+05:30", 5, None):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                ingest.validate_source({"sql": "SELECT :ts FROM dual", "profile": "demo",
                                        "binds": {"ts": {"type": "datetime", "value": invalid}}})

    def test_filter_before_grouping_and_paging_keeps_grants_and_static_filters(self):
        spec = dict(DAY, column="report_date")
        definitions = [spec, dict(spec, block="0"), dict(spec, block="1")]
        specs = parameters.validate({"parameters": definitions}, HEADERS, BOOK)
        values = parameters.resolve(specs)
        self.assertEqual(parameters.filter_rows(MATRIX, specs, values), MATRIX[:5])
        self.assertEqual(parameters.filter_rows(MATRIX, specs, {"p_repdt": "2026-12-22"}), [HEADERS, MATRIX[5]])
        self.assertEqual(parameters.filter_rows(MATRIX, specs, {"p_repdt": "2026-12-31"}), [HEADERS])

        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.create_function("numeric_value", 1, datasets._numeric)
        db.execute("CREATE TABLE data(c0,c1,c2)")
        db.executemany("INSERT INTO data VALUES (?,?,?)", MATRIX[1:])
        snapshot = SimpleNamespace(columns=HEADERS, version=1)
        restrictions = [[{"column": "Code", "value": "001"}]]
        base = {"filters": [{"column": "Amount", "op": "ne", "value": 12}], "limit": 1}
        query = parameters.bind_block({**base, "offset": 1}, 0, specs, values)
        result = datasets._page(db, snapshot, query, restrictions)
        self.assertEqual(result["total"], 2)
        self.assertEqual(result["data"], [HEADERS, MATRIX[3]])
        grouped = parameters.bind_block({**base, "aggregation": "sum", "value": "Amount"}, 1, specs, values)
        self.assertEqual(datasets._page(db, snapshot, grouped, restrictions)["data"], [["SUM(Amount)"], [24]])
        self.assertEqual(len(base["filters"]), 1)

    def test_matching_text_datetime_and_numeric_values_agrees_across_sources(self):
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.execute("CREATE TABLE data(c0)")
        for kind, default, cells in (
            ("number", "1.20", [1.2, "1.2", 12, None]),
            ("text", "001", ["001", "1", 1, None]),
            ("datetime", "2026-12-21T15:01", ["2026-12-21 15:01:00", "2026-12-21T15:01", "2026-12-21"]),
        ):
            spec = {"name": "criterion", "type": kind, "column": "key", "default": default}
            specs = parameters.validate({"parameters": [spec, dict(spec, block="0")]}, ["KEY"], BOOK)
            values = parameters.resolve(specs)
            rows = [[cell] for cell in cells]
            db.execute("DELETE FROM data")
            db.executemany("INSERT INTO data VALUES (?)", rows)
            config = parameters.bind_block({}, 0, specs, values)
            page = datasets._page(db, SimpleNamespace(columns=["KEY"], version=1), config, [])
            expected = [["KEY"], *rows[:1 if kind == "text" else 2]]
            self.assertEqual(page["data"], expected)
            self.assertEqual(parameters.filter_rows([["KEY"], *rows], specs, values), expected)
