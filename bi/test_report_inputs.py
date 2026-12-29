from datetime import date
from tempfile import TemporaryDirectory
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import Client, TestCase
from django.urls import reverse

from organization.access import issue_assignment
from organization.models import Role, Section

from . import datasets, ingest
from .models import Report
from .test_printing import page_texts


class ReportInputTests(TestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_superuser("author")
        self.reader = users.create_user("reader")
        issue_assignment(self.owner, user=self.reader, section=Section.BI, role=Role.MEMBER)
        self.client.force_login(self.owner)
        self.viewer = Client()
        self.viewer.force_login(self.reader)
        self.source = {
            "kind": "oracle", "profile": "sales",
            "sql": "SELECT region, amount FROM ledger WHERE report_date=:p_repdt AND code=:fixed",
            "binds": {"p_repdt": {"type": "date", "value": "2026-12-21"}, "fixed": "private"},
        }
        self.payload = {
            "name": "Daily report", "source": self.source,
            "raw": [["REGION", "AMOUNT"], ["East", 30], ["West", 40]],
            "parameters": [{"name": ":P_REPDT", "type": "date", "default": "2026-12-21"}],
            "page": {"print": {"title": "Ledger for :p_repdt", "footer": "{p_repdt}"}},
        }
        self.enterContext(patch("bi.ingest.available_profiles", return_value=[{"id": "sales"}]))
        self.query = self.enterContext(patch("bi.ingest.query", return_value=[
            ["REGION", "AMOUNT"], ["East", 80], ["West", 99]]))

    def post(self, path, body, status=200, *, viewer=False):
        result = (self.viewer if viewer else self.client).post(path, body, content_type="application/json")
        self.assertEqual(result.status_code, status, result.content[:250])
        return result

    def publish(self):
        report = self.post(reverse("bi:reports"), self.payload).json()
        self.key = {"id": report["id"], "revision": report["revision"]}
        self.report = reverse("bi:report", args=[report["id"]])
        self.batch = reverse("bi:batch", args=[report["id"]])
        self.access = reverse("bi:access", args=[report["id"]])
        return report

    def test_shared_sql_alias_survives_reopening_without_becoming_a_bind_name(self):
        self.payload["parameters"][0]["alias"] = "  AsOf  "
        expected = [{"name": "p_repdt", "alias": "AsOf", "type": "date", "default": "2026-12-21"}]
        self.assertEqual(self.publish()["parameters"], expected)
        self.assertEqual(self.client.get(self.report).json()["source"]["parameters"], expected)
        self.post(self.access, {"username": "reader", "layers": "page"})
        shared = self.viewer.get(self.report).json()
        self.assertEqual(shared["parameters"], expected)
        self.assertNotIn("source", shared)
        request = {**self.key, "applyParameters": True}
        self.post(self.batch, {**request, "parameterValues": {"AsOf": "2026-12-22"}}, 400, viewer=True)
        self.query.assert_not_called()
        values = {"p_repdt": "2026-12-22"}
        result = self.post(self.batch, {**request, "parameterValues": values}, viewer=True).json()
        self.assertEqual(result["parameters"], expected)
        self.assertEqual(result["parameterValues"], values)
        self.assertEqual(result["parameterLabels"], {"p_repdt": "22-12-2026"})
        self.assertEqual(set(self.query.call_args.args[1]["binds"]), {"p_repdt", "fixed"})

    def test_sql_uses_published_statement_keeps_reader_scope_and_shares_run_with_pdf(self):
        result = self.publish()
        self.assertNotIn("alias", result["parameters"][0])
        self.assertEqual(result["parameterLabels"], {"p_repdt": "21-12-2026"})
        self.post(self.access, {"username": "reader", "layers": "page", "download": True,
                                "scope": {"column": "REGION", "value": "East"}})
        self.assertNotIn("private", self.viewer.get(self.report).content.decode())
        values = {"p_repdt": "2026-12-22"}
        report = self.post(self.batch, {**self.key, "applyParameters": True, "parameterValues": values,
                                        "source": {"sql": "SELECT 1 FROM dual"}}, viewer=True).json()
        self.assertFalse({"data", "book", "source", "sheet", "page"} & report.keys())
        self.assertEqual(report["parameterLabels"]["p_repdt"], "22-12-2026")
        user, bound = self.query.call_args.args
        self.assertEqual(user, self.owner)
        self.assertEqual(ingest.validate_source(bound), (self.source["sql"],
                          {"p_repdt": date(2026, 12, 22), "fixed": "private"}))
        request = {**self.key, "format": "pdf", "parameterValues": values, "parameterRun": report["parameterRun"]}
        pdf = self.post(reverse("bi:print"), request, viewer=True)
        text = " ".join(page_texts(pdf.content))
        self.assertIn("Ledger for 22-12-2026", text)
        self.assertIn("East", text)
        self.assertIn("80", text)
        self.assertNotIn("West", text)
        self.post(reverse("bi:print"), request, 400)  # Another user's run
        self.post(reverse("bi:print"), dict(request, parameterValues={"p_repdt": "2026-12-23"}), 400, viewer=True)
        self.query.assert_called_once()
        item = Report.objects.get()
        self.assertEqual(item.revision, 1)
        self.assertEqual(item.data, self.payload["raw"])
        item.grants.all().delete()
        self.post(reverse("bi:print"), request, 404, viewer=True)

    def test_only_declared_typed_values_can_change_and_history_does_not_execute_sql(self):
        self.publish()
        for extra in ({"parameterValues": {"p_repdt": "invalid"}}, {"parameterValues": {"fixed": "other"}},
                      {"version": 1, "parameterValues": {"p_repdt": "2026-12-22"}}):
            self.post(self.batch, {**self.key, "applyParameters": True, **extra}, 400)
        self.post(self.report, {**self.key, "name": "Changed",
                  "parameters": [{"name": "p_repdt", "type": "date", "default": "2026-12-23"}]}, 400)
        self.query.assert_not_called()

    def test_mapping_prepared_rows_is_reversible_and_leaves_saved_rows_intact(self):
        self.payload["parameters"] = [{"name": "region", "type": "text", "column": "region", "default": "East"}]
        self.assertEqual(self.publish()["data"][1:], [["East", 30]])
        for name, rows in (("West", [["West", 40]]), ("Unknown", []), ("East", [["East", 30]])):
            result = self.post(self.batch, {**self.key, "applyParameters": True, "parameterValues": {"region": name}})
            self.assertEqual(result.json()["data"][1:], rows)
        self.query.assert_not_called()
        self.assertEqual(Report.objects.get().data, self.payload["raw"])

    def test_one_date_filters_detail_and_summary_before_paging_and_honors_grants(self):
        self.enterContext(self.settings(ETL_ARTIFACT_ROOT=self.enterContext(TemporaryDirectory())))
        matrix = [["Region", "Day", "Amount"], ["East", "2026-12-21", 50],
                  ["East", "2026-12-22", 10], ["West", "2026-12-22", 5000], ["East", "2026-12-22", 15]]
        key = datasets.create_dataset(self.owner, {
            "name": "Regions", "source": {"kind": "matrix", "data": matrix},
        })["id"]
        self.payload = {
            "name": "Regions", "source": {"kind": "dataset"},
            "parameters": [{"name": "p_repdt", "type": "date", "column": "Day", "block": i,
                            "default": "2026-12-21"} for i in ("0", "1")],
            "book": {"sheets": [
                {"name": "Detail", "blocks": [
                    {"title": "Input", "id": key, "limit": 1, "anchor": "A1", "paged": True}]},
                {"name": "Summary", "blocks": [
                    {"title": "Total", "id": key, "anchor": "A1", "aggregation": "sum", "value": "Amount"}]},
            ]},
        }
        original = self.publish()
        self.assertEqual(len(original["parameters"]), 1)
        self.post(self.access, {"username": "reader", "layers": "all", "scope": {"column": "Region", "value": "East"}})
        request = {**self.key, "parameterValues": {":p_repdt": "2026-12-22"}}
        result = self.post(self.batch, {**request, "applyParameters": True}, viewer=True).json()
        self.assertEqual(result["batches"][0]["total"], 2)
        self.assertEqual(result["book"]["sheets"][1]["blocks"][0]["data"][1], [25])
        result = self.post(self.batch, {**request, "windows": {"0": {"batch": 2, "version": 1}},
                                        "snapshotTag": result["snapshotTag"]}, viewer=True).json()
        self.assertEqual(result["book"]["sheets"][0]["blocks"][0]["data"][1], matrix[4])
        self.assertEqual(result["book"]["sheets"][1]["blocks"][0]["data"][1], [25])
        self.assertEqual(self.viewer.get(self.report).json()["parameterLabels"], {"p_repdt": "21-12-2026"})
