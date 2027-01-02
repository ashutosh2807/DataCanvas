"""Checks for job-scoped BI period optimizations."""
from datetime import date, timedelta
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import skipUnless
from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.test import SimpleTestCase

from . import datasets, reporting


class PeriodWorkerTests(SimpleTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.path = self.root / "snapshot.sqlite3"

    def test_reuse_process_without_reusing_cells(self):
        first = {"book": {}, "data": [["Sales"], [7]], "parameterLabels": {"posted": "27 Dec"},
                 "sheet": {"cells": {"B2": "=A2*3", "C2": ":posted", "D2": "Private\nNote"}}}
        second = {"book": {}, "data": [["Sales"], [10]], "parameterLabels": {"posted": "28 Dec"},
                  "sheet": {"cells": {"B2": "=A2*3", "C2": ":posted"}}}
        reference = reporting.matrices(first)
        with patch("bi.reporting.subprocess.Popen", wraps=subprocess.Popen) as popen:
            with reporting.period_renderer() as renderer:
                self.assertEqual(reporting.matrices(first, renderer=renderer), reference)
                self.assertEqual(reporting.matrices(second, renderer=renderer)[0][1], [10, 30, "28 Dec"])
            popen.assert_called_once()

    def test_stalled_formula_is_terminated(self):
        slow = [sys.executable, "-c", "import time; time.sleep(30)"]
        with patch.object(reporting, "_NODE", slow), patch.object(reporting, "_RENDER_TIMEOUT", 0.2):
            with self.assertRaisesMessage(ValidationError, "timed out"), reporting.period_renderer() as renderer:
                reporting.matrices({"book": {}, "sheet": {"cells": {"A1": "=1"}}, "data": [[]]}, renderer=renderer)

    def test_static_edits_work_even_if_service_account_cannot_start_node(self):
        report = {"book": {}, "data": [["Name"], ["Employee"]], "sheet": {"cells": {"B1": "Total", "B2": 35}}}
        with patch.object(reporting, "_NODE", [str(self.root / "missing-node")]):
            self.assertEqual(reporting.matrices(report), [[["Name", "Total"], ["Employee", 35]]])
            report["sheet"]["cells"]["B2"] = "=5*7"
            with self.assertRaisesMessage(ValidationError, "DATACANVAS_NODE"):
                reporting.matrices(report)
            with reporting.period_renderer() as renderer, self.assertRaisesMessage(ValidationError, "DATACANVAS_NODE"):
                reporting.matrices(report, renderer=renderer)

    def test_formula_at_right_edge_and_parameter_errors_in_both_runtime_modes(self):
        report = {"book": {}, "data": [["Name"], [12]], "sheet": {"cells": {"ALL2": "=A2*3"}}}
        with reporting.period_renderer() as renderer:
            for engine in (None, renderer):
                self.assertEqual(reporting.matrices(report, renderer=engine)[0][1][999], 36)
                too_long = dict(report, sheet={"cells": {"B1": ":name " * 10}},
                                parameterLabels={"name": "x" * 4000})
                with self.assertRaisesMessage(ValidationError, "parameters expand"):
                    reporting.matrices(too_long, renderer=engine)
                self.assertEqual(reporting.matrices(report, renderer=engine)[0][1][999], 36)

    def test_scoped_days_keep_date_matching_and_access_predicates(self):
        with datasets._connection(self.path, build=True) as db:
            db.execute("CREATE TABLE data (c0 TEXT,c1 TEXT)")
            values = ["2024-02-29", "29-02-2024", "29/02/2024", "29-feb-2024", "29 Feb 2024",
                      "2024-02-29T11:15:00", "2024-02-29 11:15", "2024-02-29 11:15:00",
                      "2024-02-29 07:30", "2024-02-29 bad", "29-Feb-2028", None]
            db.executemany("INSERT INTO data VALUES (?,?)",
                           [(value, branch) for value in values for branch in ("East", "West")])
            db.execute("WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x<50000)"
                       " INSERT INTO data SELECT '2024-03-01','West' FROM n")
            db.commit()
        snapshot = SimpleNamespace(columns=["Posted", "Branch"], total=50_000 + 2*len(values), version=1)
        original = self.path.read_bytes()

        def read(kind, value):
            with datasets._connection(self.path) as db:
                config = {"filters": [{"column": "posted", "op": "parameter", "type": kind, "value": value}]}
                return datasets._page(db, snapshot, config, [[{"column": "Branch", "value": "East"}]])

        choices = [("date", "2024-02-29"), ("datetime", "2024-02-29T11:15"), ("date", "2024-03-01")]
        base = [read(*choice) for choice in choices]
        self.assertEqual([page["total"] for page in base], [9, 3, 0])
        with datasets.period_reads():
            with datasets._connection(self.path) as first:
                trace = []
                first.set_trace_callback(trace.append)
            self.assertEqual([read(*choice) for choice in choices], base)
            self.assertEqual(sum("INSERT INTO temp.days_c0" in sql for sql in trace), 1)
            self.assertTrue(any("rowid IN (SELECT rid" in sql for sql in trace))
        with self.assertRaises(sqlite3.ProgrammingError):
            first.execute("SELECT 1")
        self.assertEqual(self.path.read_bytes(), original)

    @skipUnless(os.environ.get("BI_BENCHMARK") == "1", "Set BI_BENCHMARK to run the five-year benchmark")
    def test_two_million_rows_across_five_years(self):
        with datasets._connection(self.path, build=True) as db:
            db.execute("CREATE TABLE data (c0 TEXT)")
            db.execute("WITH RECURSIVE n(x) AS (SELECT 0 UNION ALL SELECT x+1 FROM n WHERE x<1999999)"
                       " INSERT INTO data SELECT date('2019-03-02','+'||(x%1827)||' days') FROM n")
            db.commit()
        snapshot = SimpleNamespace(columns=["Posted"], total=2_000_000, version=1)
        total = 0
        with datasets.period_reads():
            for i in range(1827):
                day = (date(2019, 3, 2) + timedelta(days=i)).isoformat()
                config = {"filters": [{"column": "Posted", "op": "parameter", "type": "date", "value": day}],
                          "aggregation": "count"}
                with datasets._connection(self.path) as db:
                    result = datasets._page(db, snapshot, config, [])
                total += result["data"][1][0]
        self.assertEqual(total, 2_000_000)
