import json
import os
from datetime import date, datetime
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

from django.contrib.auth.models import AnonymousUser
from django.core.exceptions import ValidationError
from django.test import SimpleTestCase

from . import ingest


class DriverError(Exception):
    pass


class OracleReportTests(SimpleTestCase):
    def setUp(self):
        self.admin = SimpleNamespace(is_authenticated=True, is_active=True, is_superuser=True)
        self.source = {"profile": "sales", "sql": "SELECT amount FROM sales;"}
        profile = {"dsn": "service", "user": "reader", "password_env": "TEST_SECRET"}
        profiles = {
            "sales": profile, "other": dict(profile, user="other"),
            "trial": dict(profile, user="tester", test_only=True),
        }
        self.enterContext(patch.dict(os.environ, {
            "ETL_ORACLE_PROFILES": json.dumps(profiles), "ETL_ORACLE_CLIENT_LIB_DIR": "",
            "TEST_SECRET": "test-only", "DATA_DESK_REPORT_PROFILES": " sales, trial ",
        }))
        self.enterContext(patch("etl.oracle._managed_profiles", return_value={}))
        self.driver = MagicMock(Error=DriverError)
        self.enterContext(patch("etl.oracle.import_module", return_value=self.driver))
        self.connection = self.driver.connect.return_value
        self.cursor = self.connection.cursor.return_value.__enter__.return_value
        self.cursor.description = [("AMOUNT",)]
        self.cursor.fetchmany.return_value = []

    def test_profiles_and_execution_respect_flow_access_and_reporting_allowlist(self):
        self.assertEqual(ingest.available_profiles(self.admin), [{"id": "sales", "name": "sales"}])
        self.assertEqual(ingest.available_profiles(AnonymousUser()), [])
        with self.assertRaisesRegex(ValidationError, "Flow Manager"):
            ingest.query(AnonymousUser(), self.source)
        for profile in ("other", "trial", "missing"):
            with self.subTest(profile=profile), self.assertRaises(ValidationError):
                ingest.query(self.admin, self.source | {"profile": profile})
        self.driver.connect.assert_not_called()

    def test_detect_binds_uses_sql_policy_and_ignores_comments_and_strings(self):
        sql = "SELECT :X, :x, :From_Date, q'[;:skip]' FROM dual /* :skip */;"
        self.assertEqual(ingest.detect_binds(sql), ["from_date", "x"])

    def test_saved_source_validates_offline_and_executes_only_once(self):
        source = dict(self.source, sql="SELECT :p FROM dual;", binds={"P": "001"},
                      date_mode="daily", start="2026-01-01", end="2026-01-31")
        self.assertEqual(ingest.validate_source(source), ("SELECT :p FROM dual", {"p": "001"}))
        self.driver.connect.assert_not_called()
        ingest.query(self.admin, source)
        self.assertEqual(self.cursor.execute.call_count, 2)

    def test_unsafe_or_invalid_requests_never_connect(self):
        for sql in (
            "DELETE FROM sales", "SELECT 1 FROM dual; DELETE FROM sales",
            "SELECT x FROM sales FOR UPDATE", "SELECT pkg.send(1) FROM dual",
            "SELECT seq.NEXTVAL FROM dual", "SELECT * FROM sales@other",
            "SELECT 1 INTO x FROM dual", "SELECT 1\x00 FROM dual",
        ):
            with self.subTest(sql=sql):
                with self.assertRaises(ValidationError):
                    ingest.detect_binds(sql)
                with self.assertRaises(ValidationError):
                    ingest.query(self.admin, self.source | {"sql": sql})
        for binds in (
            [], {}, {"x": []}, {"x": 1, ":X": 2}, {"x": 1, "unused": 2},
            {"x": float("inf")}, {"x": {"type": "date", "value": "2026-02-29"}},
        ):
            with self.subTest(binds=binds), self.assertRaises(ValidationError):
                ingest.query(self.admin, self.source | {"sql": "SELECT :x FROM dual", "binds": binds})
        self.driver.connect.assert_not_called()

    def test_read_only_execution_preserves_typed_binds_and_value_precision(self):
        sql = "SELECT :cutoff, :amount, :customer FROM dual"
        binds = {
            ":cutoff": {"type": "date", "value": "2026-03-02"},
            "AMOUNT": {"type": "number", "value": "12.05"}, "customer": "001;--",
        }
        self.cursor.description = [("DAY",), ("VALUE",), ("value",), ("VALUE_1",)]
        self.cursor.fetchmany.side_effect = [
            [(date(2026, 3, 2), Decimal("12.05"), Decimal("0"), None)],
            [(datetime(2026, 3, 2, 9, 30), Decimal("987654321012345678"), " x ", "001")],
            [],
        ]
        result = ingest.query(self.admin, self.source | {"sql": sql + ";", "binds": binds})
        self.assertEqual(result, [
            ["DAY", "VALUE", "value_2", "VALUE_1"],
            ["2026-03-02", 12.05, 0, None],
            ["2026-03-02T09:30:00", "987654321012345678", " x ", "001"],
        ])
        self.assertEqual(self.cursor.execute.call_args_list, [
            call("SET TRANSACTION READ ONLY"),
            call(sql, {"cutoff": date(2026, 3, 2), "amount": Decimal("12.05"), "customer": "001;--"},
                 fetch_decimals=True, fetch_lobs=True),
        ])
        self.assertLessEqual(self.connection.call_timeout, 30_000)
        self.connection.commit.assert_not_called()
        self.connection.close.assert_called_once()

    def test_driver_errors_hide_secrets_and_close(self):
        self.cursor.fetchmany.side_effect = DriverError("private connection details")
        with self.assertRaises(ValidationError) as raised:
            ingest.query(self.admin, self.source)
        self.assertNotIn("private", str(raised.exception))
        self.connection.close.assert_called_once()

    def test_failure_to_establish_read_only_transaction_prevents_query(self):
        self.cursor.execute.side_effect = DriverError("read only unavailable")
        with self.assertRaises(ValidationError):
            ingest.query(self.admin, self.source)
        self.cursor.execute.assert_called_once_with("SET TRANSACTION READ ONLY")
        self.connection.close.assert_called_once()

    def test_deadline_between_fetches_stops_query(self):
        self.cursor.fetchmany.return_value = [(1,)]
        with patch("bi.ingest.monotonic", side_effect=[0, 0, 0, 1, 31]), self.assertRaisesRegex(
            ValidationError, "timed out",
        ):
            ingest.query(self.admin, self.source)
        self.cursor.fetchmany.assert_called_once()
        self.connection.close.assert_called_once()

    def test_binary_file_locators_are_never_read(self):
        lob = MagicMock(type=self.driver.DB_TYPE_BFILE)
        self.cursor.fetchmany.side_effect = [[(lob,)], []]
        with self.assertRaises(ValidationError):
            ingest.query(self.admin, self.source)
        lob.size.assert_not_called()
        lob.read.assert_not_called()
        self.connection.close.assert_called_once()

    def test_clobs_are_bounded_before_reading(self):
        lob = MagicMock(type=self.driver.DB_TYPE_CLOB)
        lob.size.return_value = 32768
        self.cursor.fetchmany.side_effect = [[(lob,)], []]
        with self.assertRaisesRegex(ValidationError, "too large"):
            ingest.query(self.admin, self.source)
        lob.read.assert_not_called()
        self.connection.close.assert_called_once()

    def test_rejects_oversized_results_without_fetching_remainder(self):
        self.cursor.fetchmany.side_effect = [[(1,)] * 10_000, [(2,)], AssertionError("extra fetch")]
        with self.assertRaisesRegex(ValidationError, "10,000"):
            ingest.query(self.admin, self.source)
        self.connection.close.assert_called_once()

    def test_no_rows_is_a_header_only_report(self):
        self.assertEqual(ingest.query(self.admin, self.source), [["AMOUNT"]])


class CleaningTests(SimpleTestCase):
    def test_normalizes_headers_without_overwriting_other_names(self):
        self.assertEqual(ingest.normalize([[" a ", "A", "a_1", " ", None]]),
                         [["a", "A_2", "a_1", "Column 4", "Column 5"]])

    def test_rejects_malformed_or_oversize_matrices(self):
        for matrix in (
            [], [None], [[]], [["a"], [1, 2]], [["a"], [{}]], [["a"], [float("nan")]],
            [["a"], ["\udfff"]], [["x"] * 1001], [["x"] * 11] * 10_001,
            [["x"], ["é" * (2 * 1024 ** 2)]],
        ):
            with self.assertRaises(ValidationError):
                ingest.normalize(matrix)

    def test_exact_data_bounds_exclude_headers(self):
        self.assertEqual(len(ingest.normalize([["a"]] + [[1]] * 10_000)), 10_001)
        self.assertEqual(len(ingest.normalize([["a"] * 100] * 1001)), 1001)

    def test_json_size_includes_escaping_and_non_ascii_bytes(self):
        value = "é\n" * 16383
        with self.assertRaisesRegex(ValidationError, "4 MiB"):
            ingest.normalize([["a"]] + [[value]] * 65)

    def test_filter_original_columns_after_conversion_then_drop_and_deduplicate(self):
        matrix = [
            ["Region", "Revenue", "Date", "Status"],
            [" East ", "12.50", "2026-02-02T12:01:00", "paid"],
            ["East", "12.5", "2026-02-02", "paid in full"],
            ["East", "2", "2026-04-01", "paid"],
            ["West", "30", "2026-01-01", "open"],
        ]
        rules = {
            "columns": [
                {"name": "Revenue", "type": "number", "rename": "Total"},
                {"name": "Region", "trim": True}, {"name": "Date", "type": "date"},
                {"name": "Status", "drop": True},
            ],
            "filters": [
                {"column": "Revenue", "op": "gt", "value": "10"},
                {"column": "Status", "op": "contains", "value": "PAID"},
            ],
            "distinct": True,
        }
        self.assertEqual(ingest.clean(matrix, rules), [
            ["Region", "Total", "Date"], ["East", 12.5, "2026-02-02"],
        ])
        self.assertEqual(matrix[1][0], " East ")

    def test_nulls_text_conversion_and_predicates(self):
        matrix = [["A", "B"], ["", 1], [None, 2], ["7", 10], ["7", 3], ["5", 2]]
        rules = {
            "columns": [{"name": "B", "type": "text", "rename": "A"}],
            "filters": [
                {"column": "A", "op": "not_empty"},
                {"column": "A", "op": "eq", "value": "7"},
                {"column": "B", "op": "ne", "value": "10"},
                {"column": "A", "op": "lt", "value": "12"},
            ],
        }
        self.assertEqual(ingest.clean(matrix, rules), [["A", "A_1"], ["7", "3"]])

    def test_identifiers_remain_text_and_nonnumeric_values_fail_numeric_filters(self):
        raw = [["ID"], ["001"], ["1"], [1], [10], ["abc"], [None]]
        self.assertEqual(ingest.clean(raw, {"filters": [{"column": "ID", "op": "eq", "value": "1"}]}),
                         [["ID"], ["1"], [1]])
        self.assertEqual(ingest.clean(raw, {"filters": [{"column": "ID", "op": "gt", "value": "2"}]}),
                         [["ID"], [10]])

    def test_distinct_does_not_conflate_booleans_and_numbers(self):
        self.assertEqual(ingest.clean([["Value"], [True], [1], [1.0]], {"distinct": True}),
                         [["Value"], [True], [1]])

    def test_invalid_rules_do_not_silently_change_results(self):
        for rules in (
            [], {"distinct": "false"}, {"columns": None}, {"columns": [{}]},
            {"columns": [{"name": "A", "type": []}]},
            {"columns": [{"name": "A", "drop": True}]},
            {"columns": [{"name": "A"}, {"name": "A"}]},
            {"filters": [{"column": "unknown", "op": "eq", "value": "a"}]},
            {"filters": [{"column": "A", "op": "eval", "value": "a"}]},
            {"filters": [{"column": "A", "op": "eq", "value": {}}]},
        ):
            with self.subTest(rules=rules), self.assertRaises(ValidationError):
                ingest.clean([["A"], ["2"]], rules)

    def test_conversion_errors_name_the_bad_row_and_column(self):
        for kind in ("number", "date"):
            with self.subTest(kind=kind), self.assertRaisesRegex(ValidationError, "row 3.*Amount"):
                ingest.clean([["Amount"], [None], ["bad"]], {"columns": [{"name": "Amount", "type": kind}]})
