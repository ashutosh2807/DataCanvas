"""Run the optional 2M row benchmark with BI_BENCHMARK=1 and manage.py test bi.test_datasets."""

from contextlib import nullcontext
from datetime import date, timedelta
from decimal import Decimal
import os
from tempfile import TemporaryDirectory
from time import perf_counter
from types import SimpleNamespace
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core.exceptions import PermissionDenied, ValidationError
from django.core.management import call_command
from django.test import TestCase, TransactionTestCase
from django.urls import reverse
from django.utils import timezone

from organization.access import issue_assignment
from organization.models import Role, Section

from . import bindings, datasets as service, reporting
from .models import Dataset, DatasetVersion


DATA = [["Region", "Product", "Sales"], ["Chicago", "A", 12], ["Seattle", "B", 24],
        ["Chicago", "A", 32], ["Seattle", "A", 1]]
ORACLE = {"kind": "oracle", "profile": "demo", "sql": "SELECT :amount FROM DUAL", "binds": {"amount": 4}}


class Cursor:
    def __init__(self, headers, batches):
        self.description = [(name,) for name in headers]
        self.batches = iter(batches)
        self.statements = []
        self.fetched = 0

    def execute(self, sql, parameters=None, **kwargs):
        self.statements.append((sql, parameters))

    def fetchmany(self):
        self.fetched += 1
        return next(self.batches, [])


class DatasetTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        users = get_user_model().objects
        cls.owner = users.create_superuser("root")
        cls.team = Group.objects.create(name="QA")
        cls.reader = users.create_user("reader")
        cls.peer = users.create_user("peer")
        for user in (cls.reader, cls.peer):
            issue_assignment(cls.owner, section=Section.BI, role=Role.MEMBER, user=user)
            user.groups.add(cls.team)

    def setUp(self):
        path = self.enterContext(TemporaryDirectory())
        self.enterContext(self.settings(ETL_ARTIFACT_ROOT=path))

    def matrix(self, data=DATA, **options):
        return service.create_dataset(self.owner, {
            "name": "Actual sales", "source": {"kind": "matrix", "data": data}, **options,
        })["id"]

    def mock_oracle(self, headers, batches):
        cursor = Cursor(headers, batches)
        session = SimpleNamespace(
            connection=SimpleNamespace(cursor=lambda: nullcontext(cursor)),
            operation=lambda name: nullcontext(),
            profile=SimpleNamespace(call_timeout_ms=90000, max_blob_bytes=1024),
        )
        self.enterContext(patch("bi.ingest.available_profiles", return_value=[{"id": "demo"}]))
        self.enterContext(patch("bi.datasets.require_report_profile"))
        self.enterContext(patch("bi.datasets.open_oracle", return_value=nullcontext(session)))
        return cursor

    def run_job(self, key, state="ready"):
        token = service.claim_dataset()
        self.assertIsNotNone(token)
        self.assertIsNone(service.claim_dataset())
        service.process_dataset(token)
        item = Dataset.objects.get(pk=key)
        self.assertEqual(item.status, state, item.error)
        return item

    @skipUnless(os.environ.get("BI_BENCHMARK") == "1", "Set BI_BENCHMARK=1 for the large streaming test")
    def test_two_million_rows(self):
        count = 2_000_000

        def batches():
            for offset in range(0, count, 128):
                yield [(i, i % 10, i % 100) for i in range(offset, offset + 128)]

        cursor = self.mock_oracle(["ID", "Region", "Sales"], batches())
        start = perf_counter()
        item = service.create_dataset(self.owner, {"name": "Scale test", "source": ORACLE})
        query = {"id": item["id"]}
        model = self.run_job(item["id"])
        written = perf_counter()
        page = service.read_dataset(self.owner, {**query, "limit": 10, "offset": count - 10})
        paged = perf_counter()
        summary = service.read_dataset(self.owner, {
            **query, "group": ["Region"], "value": "Sales", "aggregation": "sum",
        })
        end = perf_counter()
        self.assertEqual(page["total"], count)
        self.assertEqual(page["data"][-1], [count - 1, 9, 99])
        self.assertEqual(summary["total"], 10)
        self.assertEqual(sum(row[1] for row in summary["data"][1:]), 99_000_000)
        self.assertEqual(cursor.fetched, count // 128 + 1)
        # Browse the final window through the same report and preview APIs as
        # the four-layer editor. Only a small slice crosses the HTTP boundary.
        self.client.force_login(self.owner)
        def post(name, body, **kwargs):
            response = self.client.post(reverse("bi:" + name, kwargs=kwargs), body, content_type="application/json")
            self.assertEqual(response.status_code, 200, response.content[:200])
            self.assertLess(len(response.content), 500_000)
            return response
        saved = post("reports", {
            "name": "Ledger", "source": {"kind": "dataset"},
            "book": {"sheets": [
                {"name": "Ledger", "blocks": [{**query, "title": "Entries", "anchor": "A1", "limit": 100}]},
                {"name": "Total", "sheet": {"cells": {"A1": "Sum", "A2": "=SUM(Ledger!C3:C102)"}}},
            ]},
            "page": {"print": {"sections": [{"sheet": 0, "range": "A2:C102"}, {"sheet": 1}]}},
        }).json()
        params = {"id": saved["id"], "revision": 1,
                  "windows": {"0": {"batch": 20000, "version": 1}}}
        last = post("batch", params, report_id=saved["id"]).json()
        self.assertEqual(last["book"]["sheets"][0]["blocks"][0]["data"][-1], [count-1, 9, 99])
        self.assertEqual(last["batches"][0]["total"], count)
        preview = post("print", dict(params, page=2))
        self.assertEqual(preview["Content-Type"], "image/png")
        self.assertGreater(int(preview["X-Page-Count"]), 1)
        print(f"Final batch of two million and preview verified in {perf_counter()-end:.3f}s")
        size = model.versions.get().path.stat().st_size
        print(f"2M streamed, {size:,} bytes, build {written-start:.3f}s, "
              f"last page {paged-written:.4f}s, grouped SUM {end-paged:.3f}s")

    def test_oracle_cursor_is_read_only_typed_bounded_and_queued(self):
        cursor = self.mock_oracle(["Day", "Sales", "Sales"], [
            [(date(2026, 3, 2), Decimal("9.05"), 987654321012345678)],
            [(None, None, None)],
        ])
        item = service.create_dataset(self.owner, {"name": "Sales", "source": ORACLE})
        self.assertEqual(item["status"], "queued")
        self.assertFalse(cursor.statements)
        self.run_job(item["id"])
        self.assertEqual(cursor.statements, [
            ("SET TRANSACTION READ ONLY", None), ("SELECT :amount FROM DUAL", {"amount": 4}),
        ])
        self.assertEqual(service.read_dataset(self.owner, {"id": item["id"]})["data"], [
            ["Day", "Sales", "Sales_1"], ["2026-03-02", 9.05, "987654321012345678"], [None] * 3,
        ])

    def test_wide_oracle_metadata_to_paged_workbook_with_late_columns(self):
        columns = ["REPORT_DATE", *(f"FIELD{i}" for i in range(2, 1000)), "BALANCE"]
        rows = [(i, *([None] * 998), i * 10) for i in range(111)]
        # Metadata query, worker build and then a small ad hoc SQL query.
        cursor = self.mock_oracle(columns, [[], rows, [], rows[:2], []])
        self.enterContext(patch("bi.ingest.open_oracle", service.open_oracle))
        self.enterContext(patch("bi.ingest.require_report_profile"))
        self.client.force_login(self.owner)

        def post(name, body, **kwargs):
            response = self.client.post(reverse("bi:" + name, kwargs=kwargs), body, content_type="application/json")
            self.assertEqual(response.status_code, 200, response.content[:200])
            return response.json()

        source = {"kind": "object", "profile": "demo", "object": "trreps.r9hold"}
        self.assertEqual(post("datasets:columns", {"source": source})["columns"], columns)
        self.assertIn('SELECT * FROM "TRREPS"."R9HOLD"', cursor.statements[-1][0])
        item = post("datasets:library", {"name": "Wide report", "source": source})
        self.run_job(item["id"])
        query = {"id": item["id"], "limit": 1000}
        full = post("datasets:read", query)
        self.assertEqual(full["limit"], 100)
        self.assertEqual(full["data"][0], columns)
        self.assertEqual(full["data"][-1][-1], 990)
        projected = post("datasets:read", {**query, "columns": ["BALANCE", "REPORT_DATE"]})
        self.assertEqual(projected["data"][-1], [1100, 110])
        self.assertEqual(projected["total"], 111)
        saved = post("reports", {
            "name": "Wide", "source": {"kind": "dataset"},
            "book": {"sheets": [{"name": "Ledger", "blocks": [
                {**query, "title": "R9Hold", "anchor": "A1", "paged": True},
            ]}]},
        })
        self.assertEqual(saved["batches"][0]["limit"], 99)
        self.assertEqual(bindings.catalog(saved["data"], saved["book"])["linked-0"]["range"], "A2:ALL101")
        last = post("batch", {"id": saved["id"], "revision": 1,
                              "windows": {"0": {"batch": 2, "version": 1}}}, report_id=saved["id"])
        first_rows = reporting.matrices(saved)[0][2:]
        last_rows = reporting.matrices(last)[0][2:]
        self.assertEqual([r[-1] for r in first_rows + last_rows], [i * 10 for i in range(111)])
        quick = post("preview", {"source": {"profile": "demo", "sql": "SELECT * FROM trreps.r9hold"}})
        self.assertEqual(quick["raw"][0], columns)
        self.assertEqual(quick["raw"][-1][-1], 10)

    def test_dropped_oracle_columns_keep_dependencies_but_skip_unneeded_lobs(self):
        # An unselected binary column must never be read, even when its
        # neighbours feed a join, filter or calculation before being dropped.
        def unreadable():
            self.fail("Unexpected read of an omitted Oracle LOB")
        lob = SimpleNamespace(type="BLOB", read=unreadable, size=unreadable)
        columns = ["Document", "Key", "Region", "Debit", "Credit"]
        self.mock_oracle(columns, [[(lob, 42, "East", 70, 20), (lob, 42, "West", 9, 2)]])
        lookup = self.matrix([["ID", "Name"], [42, "Trading"]])
        item = service.create_dataset(self.owner, {
            "name": "Balances", "source": ORACLE,
            "joins": [{"id": lookup, "left": "Key", "right": "ID"}],
            "rules": {"columns": [{"name": c, "drop": True} for c in columns],
                      "filters": [{"column": "Region", "op": "eq", "value": "East"}],
                      "computed": [{"name": "Balance", "left": "Debit", "op": "-", "right": "Credit"}]},
        })
        self.run_job(item["id"])
        self.assertEqual(service.read_dataset(self.owner, {"id": item["id"]})["data"],
                         [["ID", "Name", "Balance"], [42, "Trading", 50]])

    def test_batch_offsets_use_actual_window_at_late_anchor(self):
        source = self.matrix([["KEY"]] + [[n] for n in range(230)])
        query = {"id": source, "offset": 5, "limit": 800}
        pages = [service.read_dataset(self.owner, query, window=("ALL10", i)) for i in (1, 2, 3)]
        self.assertEqual([p["limit"] for p in pages], [90, 90, 90])
        self.assertEqual([r[0] for p in pages for r in p["data"][1:]], list(range(5, 230)))
        with self.assertRaises(ValidationError):
            service.read_dataset(self.owner, query, window=("ALM1", 1))

    def test_calculation_and_join_before_dropping_wide_columns(self):
        source = self.matrix([[f"V{i}" for i in range(1000)], list(range(1000))])
        mapping = self.matrix([["ID", "Name"], [999, "North"]])
        item = service.create_dataset(self.owner, {
            "name": "Joined", "source": {"kind": "dataset", "id": source},
            "joins": [{"id": mapping, "left": "V999", "right": "ID"}],
            "rules": {"columns": [{"name": f"V{i}", "drop": True} for i in range(1000)],
                      "computed": [{"name": "Double", "left": "V999", "op": "*", "value": 2}]},
        })
        self.run_job(item["id"])
        self.assertEqual(service.read_dataset(self.owner, {"id": item["id"]})["data"],
                         [["ID", "Name", "Double"], [999, "North", 1998]])

    def test_oracle_requires_permission_and_validated_source(self):
        cursor = self.mock_oracle(["Sales"], [])
        for user, source, exception in (
            (self.reader, ORACLE, PermissionDenied),
            (self.owner, dict(ORACLE, sql="SELECT 1 FROM DUAL; DELETE FROM SALES"), ValidationError),
            (self.owner, dict(ORACLE, profile="other"), PermissionDenied),
        ):
            with self.assertRaises(exception):
                service.create_dataset(user, {"name": "Sales", "source": source})
        self.assertFalse(cursor.statements)
        self.assertFalse(Dataset.objects.exists())


    def test_calculations_cleaning_distinct_page_and_projection(self):
        key = self.matrix([["State", "Amount"], [" a ", "10"], [" a ", "10"], [" B ", "4"]], rules={
            "computed": [{"name": "Double", "left": "Amount", "op": "*", "value": 2},
                         {"name": "Label", "left": "State", "op": "concat", "value": "!"}],
            "columns": [{"name": "State", "rename": "Region", "trim": True},
                        {"name": "Amount", "type": "number"}],
            "filters": [{"column": "Amount", "op": "gt", "value": 2}],
            "distinct": True,
        })
        page = service.read_dataset(self.owner, {"id": key, "offset": 1, "limit": 1})
        self.assertEqual(page["total"], 2)
        self.assertEqual(page["data"], [["Region", "Amount", "Double", "Label"], ["B", 4, 8, " B !"]])
        filtered = service.read_dataset(self.owner, {
            "id": key, "columns": ["Double", "Amount"],
            "filters": [{"column": "Region", "op": "contains", "value": "A"}],
        })
        self.assertEqual(filtered["data"], [["Double", "Amount"], [20, 10]])

    def test_aggregation_pivot_distinct_filters_and_empty_page(self):
        key = self.matrix()
        query = {"id": key, "group": ["Region"], "aggregation": "sum", "value": "Sales"}
        page = service.read_dataset(self.owner, {**query, "pivot": "Product"})
        self.assertEqual(page["data"], [
            ["Region", "A", "B"], ["Chicago", 44, None], ["Seattle", 1, 24],
        ])
        page = service.read_dataset(self.owner, {**query, "offset": 9})
        self.assertEqual(page["total"], 2)
        self.assertEqual(page["data"], [["Region", "SUM(Sales)"]])
        page = service.read_dataset(self.owner, {"id": key, "group": ["Product"]})
        self.assertEqual(page["data"], [["Product"], ["A"], ["B"]])
        page = service.read_dataset(self.owner, {"id": key, "columns": ["Region"], "distinct": True})
        self.assertEqual(page["data"], [["Region"], ["Chicago"], ["Seattle"]])
        for op, value, answer in [
            ("count", "", 4), ("distinct", "Product", 2), ("sum", "Sales", 69), ("avg", "Sales", 17.25),
            ("min", "Sales", 1), ("max", "Sales", 32),
        ]:
            with self.subTest(op=op):
                result = service.read_dataset(self.owner, {"id": key, "aggregation": op, "value": value})
                self.assertEqual(result["data"][1], [answer])

    def test_inputs_are_bound_user_strings_never_become_sql(self):
        text = "x' OR 1=1--"
        key = self.matrix([[text, "SUM"], [text, 1], ["normal", 2]])
        query = {"id": key, "filters": [{"column": text, "op": "eq", "value": text}]}
        result = service.read_dataset(self.owner, {**query, "pivot": text, "aggregation": "sum", "value": "SUM"})
        self.assertEqual(result["data"], [[text], [1]])
        for invalid in ({"offset": -1}, {"columns": ["rowid"]}, {"limit": 9999}, {"pivot": "c9"},
                        {"filters": [{"column": "SUM", "op": "not a comparison", "value": 1}]},
                        {"aggregation": "count(*) FROM data--", "value": "SUM"}):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                service.read_dataset(self.owner, {**query, **invalid})

    def test_summary_of_pasted_numbers_ignores_blanks_and_labels(self):
        key = self.matrix([["Sales"], ["6.00"], ["8"], ["N/A"], [""], [None]])
        query = {"id": key, "aggregation": "avg", "value": "Sales"}
        self.assertEqual(service.read_dataset(self.owner, query)["data"][1], [7])

    def test_member_cannot_upload_or_guess_and_grants_are_scoped(self):
        key = self.matrix()
        query = {"id": key}
        with self.assertRaises(PermissionDenied):
            service.create_dataset(self.reader, {"name": "Test", "source": {"kind": "matrix", "data": DATA}})
        for action in (service.get_dataset, service.delete_dataset, service.refresh_dataset, service.dataset_grants):
            with self.assertRaises(PermissionDenied):
                action(self.reader, key)
        with self.assertRaises(PermissionDenied):
            service.read_dataset(self.reader, query)
        service.dataset_grants(self.owner, key, {"group": "QA", "column": "Region", "value": "Seattle", "reuse": True})
        service.dataset_grants(self.owner, key, {"username": "reader", "column": "Region", "value": "Chicago"})
        metadata = service.get_dataset(self.reader, key)
        self.assertIsNone(metadata["total"])
        self.assertFalse({"source", "rules", "joins"} & metadata.keys())
        self.assertFalse(metadata["reuse"])
        self.assertEqual(service.read_dataset(self.reader, query)["data"], [DATA[0], DATA[1], DATA[3]])
        with self.assertRaises(PermissionDenied):
            service.read_dataset(self.reader, query, reuse=True)
        grouped = service.read_dataset(self.peer, {**query, "aggregation": "sum", "value": "Sales"}, reuse=True)
        self.assertEqual(grouped["data"][1], [25])
        self.peer.groups.clear()
        self.assertEqual(service.list_datasets(self.peer), [])

    def test_report_and_grant_restrictions_intersect_before_summary(self):
        key = self.matrix()
        query = {"id": key, "aggregation": "sum", "value": "Sales"}
        service.dataset_grants(self.owner, key, {"username": "reader", "column": "Region", "value": "Seattle"})
        for viewer in (self.peer, self.reader):
            result = service.read_dataset(self.owner, query, viewer=viewer, scope={"column": "Sales", "value": "24"})
            self.assertEqual(result["data"][1], [24])
            result = service.read_dataset(self.owner, query, viewer=viewer, scope={"column": "Product", "value": "A"})
            self.assertEqual(result["data"][1], [45 if viewer == self.peer else 1])
        with self.assertRaises(ValidationError):
            service.read_dataset(self.owner, query, viewer=self.reader, scope={"column": "unavailable", "value": "X"})

    def test_row_restrictions_keep_distinct_codes_separate_before_aggregation(self):
        key = self.matrix([["Desk","Sales"],["001",3],[1,4],["1",5],[0,6],["1e-500",7]])
        query = {"id": key, "aggregation": "sum", "value": "Sales"}
        service.dataset_grants(self.owner, key, {"username":"reader", "column":"Desk", "value":"001"})
        self.assertEqual(service.read_dataset(self.reader, query)["data"][1], [3])
        for value, expected in (("001",3), ("1",9), ("1e-500",7)):
            result = service.read_dataset(self.owner, query, viewer=self.peer, scope={"column":"Desk","value":value})
            self.assertEqual(result["data"][1], [expected])

    def test_derived_join_applies_both_policies_and_rechecks_revocations(self):
        sales = self.matrix()
        teams = self.matrix([["Product", "Agent"], ["A", "Sam"], ["B", "Rae"]])
        config = {
            "name": "Combined", "source": {"kind": "dataset", "id": sales},
            "joins": [{"id": teams, "left": "Product", "right": "Product", "type": "left"}],
            "rules": {"columns": [{"name": "Region", "drop": True}, {"name": "Product_1", "drop": True}]},
        }
        service.dataset_grants(self.owner, sales, {
            "username": "reader", "column": "Region", "value": "Seattle", "reuse": True,
        })
        with self.assertRaises(PermissionDenied):
            service.create_dataset(self.reader, config)
        service.dataset_grants(self.owner, teams, {
            "username": "reader", "column": "Product", "value": "A", "reuse": True,
        })
        key = service.create_dataset(self.reader, config)["id"]
        self.run_job(key)
        self.assertEqual(service.read_dataset(self.reader, {"id": key})["data"], [
            ["Product", "Sales", "Agent"], ["B", 24, None], ["A", 1, "Sam"],
        ])
        with self.assertRaises(PermissionDenied):
            service.read_dataset(self.reader, {"id": key}, viewer=self.peer, reuse=True)
        service.dataset_grants(self.owner, sales, {
            "username": "reader", "column": "Region", "value": "Chicago", "reuse": True,
        })
        with self.assertRaises(PermissionDenied):
            service.read_dataset(self.reader, {"id": key})
        service.dataset_grants(self.owner, sales, {"username": "reader"}, delete=True)
        self.assertEqual([row["id"] for row in service.list_datasets(self.reader)], [teams])

    def test_version_pinning_and_cleanup_no_history_for_new_grants(self):
        key = self.matrix()
        service.update_dataset(self.owner, key, {
            "version": 1, "source": {"kind": "matrix", "data": DATA[:2]},
        })
        service.dataset_grants(self.owner, key, {"username": "reader", "reuse": True})
        query = {"id": key, "version": 1}
        self.assertEqual(service.read_dataset(self.owner, query)["total"], 4)
        self.assertEqual(service.read_dataset(self.reader, {"id": key})["total"], 1)
        with self.assertRaises(PermissionDenied):
            service.read_dataset(self.reader, query)
        with self.assertRaises(ValidationError):
            service.update_dataset(self.owner, key, {"version": 1, "name": "Bad"})
        paths = [record.path for record in DatasetVersion.objects.all()]
        self.assertTrue(all(path.exists() for path in paths))
        with self.captureOnCommitCallbacks(execute=True):
            service.delete_dataset(self.owner, key)
        self.assertFalse(any(path.exists() for path in paths))

    def test_background_failure_and_stale_job_keep_last_snapshot(self):
        base = self.matrix()
        key = service.create_dataset(self.owner, {
            "name": "Copy", "source": {"kind": "dataset", "id": base},
        })["id"]
        self.run_job(key)
        service.update_dataset(self.owner, key, {"rules": {"columns": [{"name": "Missing"}]}})
        item = self.run_job(key, state="failed")
        self.assertEqual(item.version, 1)
        service.update_dataset(self.owner, key, {"rules": {}})
        token = service.claim_dataset()
        service.heartbeat_datasets([], timezone.now() + timedelta(minutes=5))
        service.process_dataset(token)
        item.refresh_from_db()
        self.assertEqual(item.status, "failed")
        self.assertEqual(service.read_dataset(self.owner, {"id": key})["data"], DATA)


    def test_shared_schema_change_fails_without_replacing_snapshot(self):
        key = self.matrix()
        service.dataset_grants(self.owner, key, {"username": "reader"})
        with self.assertRaisesRegex(ValidationError, "shared columns"):
            service.update_dataset(self.owner, key, {
                "source": {"kind": "matrix", "data": [["New"], ["secret"]]},
            })
        self.assertEqual(service.read_dataset(self.reader, {"id": key})["data"], DATA)

    def test_querying_after_upstream_deletion_fails_closed(self):
        base = self.matrix()
        service.dataset_grants(self.owner, base, {"username": "reader", "reuse": True})
        key = service.create_dataset(self.reader, {
            "name": "Copy", "source": {"kind": "dataset", "id": base},
        })["id"]
        self.run_job(key)
        self.assertEqual(service.read_dataset(self.reader, {"id": key})["data"], DATA)
        service.delete_dataset(self.owner, base)
        with self.assertRaises(PermissionDenied):
            service.read_dataset(self.reader, {"id": key})


class DatasetWorkerTests(TransactionTestCase):
    def test_worker_drains_derived_dataset_queue(self):
        path = self.enterContext(TemporaryDirectory())
        self.enterContext(self.settings(ETL_ARTIFACT_ROOT=path))
        self.enterContext(patch("etl.management.commands.run_etl_worker.schedule_probes"))
        self.enterContext(patch("etl.management.commands.run_etl_worker.claim_probe", return_value=None))
        user = get_user_model().objects.create_superuser("worker")
        source = service.create_dataset(user, {"name": "Base", "source": {"kind": "matrix", "data": DATA}})
        item = service.create_dataset(user, {
            "name": "Copy", "source": {"kind": "dataset", "id": source["id"]},
        })
        self.assertEqual(item["status"], "queued")
        call_command("run_etl_worker", once=True)
        self.assertEqual(service.read_dataset(user, {"id": item["id"]})["data"], DATA)
