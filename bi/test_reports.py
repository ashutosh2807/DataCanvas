"""Exercise the BI endpoints with real section grants and isolated test data."""

from importlib.util import find_spec
from io import BytesIO
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, SimpleTestCase, TestCase
from django.urls import reverse

from drive.models import WorkspaceAssignment
from organization.access import issue_assignment, revoke_assignment
from organization.models import Role, Section

from . import workbook
from .models import PersonalView, Report, ReportAccess
from .views import SAMPLE


class ReportAPITests(TestCase):
    @classmethod
    def setUpTestData(cls):
        accounts = get_user_model().objects
        cls.root = accounts.create_superuser("root")
        cls.author = accounts.create_user("steward")
        cls.manager = accounts.create_user("manager")
        cls.member = accounts.create_user("member")
        cls.peer = accounts.create_user("peer")
        cls.outsider = accounts.create_user("outsider")
        cls.stewardship = issue_assignment(cls.root, section=Section.BI, role=Role.STEWARD, user=cls.author)
        issue_assignment(cls.root, section=Section.BI, role=Role.ADMIN, user=cls.manager)
        cls.membership = issue_assignment(cls.root, section=Section.BI, role=Role.MEMBER, user=cls.member)
        issue_assignment(cls.root, section=Section.BI, role=Role.MEMBER, user=cls.peer)
        WorkspaceAssignment.objects.create(member=cls.member, supervisor=cls.author)

    def setUp(self):
        self.client.force_login(self.author)
        self.reader = Client()
        self.reader.force_login(self.member)
        self.library = reverse("bi:reports")
        self.export = reverse("bi:export")
        self.original = {
            "name": "Regional results", "source": {"kind": "sample"}, "raw": SAMPLE,
            "sheet": {"cells": {"D1": "Margin", "D2": "=B2-C2", "E2": 5}, "styles": {"D1": {"bold": True}}},
            "page": {"widgets": [{"type": "text", "text": "Published"}]},
        }
        created = self.post(self.client, self.library, self.original)
        self.report_id = created["id"]
        self.report = reverse("bi:report", args=[self.report_id])
        self.access = reverse("bi:access", args=[self.report_id])
        self.views = reverse("bi:personal", args=[self.report_id])
        self.personal = {
            "revision": 1, "name": "Mine", "page": self.original["page"],
            "sheet": {"cells": {"D1": "Profit", "D2": "=B2-C2"}, "styles": {"D1": {"italic": True}}},
        }
        self.download = {
            "id": self.report_id, "revision": 1, "format": "xlsx", "name": "Results",
            "values": [["Label", "Profit"], ["North", 32400]],
        }

    def post(self, client, url, data, status=200):
        response = client.post(url, data, content_type="application/json")
        self.assertEqual(response.status_code, status, response.content[:500])
        return response.json()

    def share(self, *, customize=True, download=False):
        return self.post(self.client, self.access, {
            "username": self.member.username, "customize": customize, "download": download,
        })

    def test_authentication_section_access_and_author_only_actions(self):
        anonymous = Client()
        self.assertEqual(anonymous.get(self.library).status_code, 401)
        self.assertEqual(anonymous.get(reverse("business_intelligence")).status_code, 302)
        anonymous.force_login(self.outsider)
        self.assertEqual(anonymous.get(self.library).status_code, 403)
        self.assertEqual(anonymous.get(reverse("business_intelligence")).status_code, 403)
        self.assertEqual(self.reader.put(self.library).status_code, 405)
        self.assertEqual(self.reader.get(self.library).json(), {"reports": []})
        self.assertEqual(self.reader.get(self.report).status_code, 404)
        self.assertEqual(self.reader.get(self.access).status_code, 403)
        with patch("bi.views.ingest.query") as query:
            for url in (self.library, self.access, reverse("bi:preview"), reverse("bi:prepare"), reverse("bi:binds")):
                with self.subTest(url=url):
                    self.post(self.reader, url, self.original, 403)
            query.assert_not_called()
        self.assertEqual(self.reader.get(reverse("business_intelligence")).context["sample"], [])
        self.assertEqual(self.client.get(reverse("business_intelligence")).context["sample"], SAMPLE)

    def test_report_changes_require_csrf_and_private_data_is_not_cached(self):
        browser = Client(enforce_csrf_checks=True)
        browser.force_login(self.author)
        browser.get(reverse("business_intelligence"))
        data = {"username": self.member.username}
        rejected = browser.post(self.access, data, content_type="application/json")
        self.assertEqual(rejected.status_code, 403)
        self.assertFalse(ReportAccess.objects.exists())
        accepted = browser.post(self.access, data, content_type="application/json",
                                HTTP_X_CSRFTOKEN=browser.cookies["csrftoken"].value)
        self.assertEqual(accepted.status_code, 200)
        self.assertIn("no-store", self.reader.get(self.report)["Cache-Control"])

    def test_oracle_permissions_are_rechecked_on_publish(self):
        source = {"kind": "oracle", "profile": "unavailable", "sql": "SELECT 1 FROM dual"}
        with patch("bi.views.ingest.available_profiles", return_value=[]), patch("bi.ingest.open_oracle") as connect:
            self.post(self.client, self.library, dict(self.original, source=source), 403)
            connect.assert_not_called()
        self.assertEqual(Report.objects.count(), 1)

    def test_preview_cleaning_and_publish_hide_source_and_excluded_data(self):
        issue_assignment(self.root, section=Section.FLOW, role=Role.ADMIN, user=self.author)
        source = {
            "kind": "oracle", "profile": "reporting", "binds": {"team": "private-bind"},
            "sql": "SELECT city, message FROM places WHERE team = :team",
        }
        raw = [["CITY", "MESSAGE"], [" Rome ", "private text"], ["Paris", "also private"]]
        rules = {
            "columns": [{"name": "CITY", "trim": True}, {"name": "MESSAGE", "drop": True}],
            "filters": [{"column": "CITY", "op": "eq", "value": "Rome"}],
        }
        names = self.post(self.client, reverse("bi:binds"), {"sql": source["sql"]})
        self.assertEqual(names, {"names": ["team"]})
        with patch("bi.views.ingest.query", return_value=raw) as query:
            preview = self.post(self.client, reverse("bi:preview"), {"source": source})
            query.assert_called_once_with(self.author, source)
        prepared = self.post(self.client, reverse("bi:prepare"), {**preview, "rules": rules})
        self.assertEqual(prepared["data"], [["CITY"], ["Rome"]])
        body = {"name": "Places", "revision": 1, "source": source, "rules": rules, **preview}
        with patch("bi.views.ingest.available_profiles", return_value=[{"id": "reporting", "name": "reporting"}]):
            owner = self.post(self.client, self.report, body)
            unsafe = dict(source, sql="DELETE FROM places")
            self.post(self.client, self.report, dict(body, revision=2, source=unsafe), 400)
        self.assertEqual(owner["source"], source)
        self.assertEqual(owner["rules"], rules)
        self.share()
        shared = self.reader.get(self.report)
        self.assertEqual(shared.json()["data"], prepared["data"])
        self.assertFalse({"source", "raw", "rules"} & shared.json().keys())
        self.assertNotContains(shared, "private")
        self.assertNotContains(shared, "SELECT")
        self.assertNotContains(self.reader.get(self.library), "private")

    def test_stewards_can_only_share_with_supervised_bi_members(self):
        for user in (self.peer, self.outsider, self.author):
            with self.subTest(user=user):
                self.post(self.client, self.access, {"username": user.username}, 400)
        self.assertFalse(ReportAccess.objects.exists())
        self.share()
        self.assertEqual(self.reader.get(self.library).json()["reports"][0]["id"], self.report_id)
        WorkspaceAssignment.objects.filter(member=self.member).update(supervisor=self.manager)
        self.assertEqual(self.reader.get(self.library).json(), {"reports": []})
        self.assertEqual(self.reader.get(self.report).status_code, 403)
        self.post(self.reader, self.views, self.personal, 403)

    def test_section_admin_can_share_own_reports_across_teams_only(self):
        self.client.force_login(self.manager)
        self.assertEqual(self.client.get(self.access).status_code, 404)
        self.assertEqual(self.client.get(self.report).status_code, 404)
        created = self.post(self.client, self.library, self.original)
        url = reverse("bi:access", args=[created["id"]])
        self.post(self.client, url, {"username": self.member.username})
        self.assertEqual(self.reader.get(self.library).json()["reports"][0]["id"], created["id"])

    def test_revoked_owner_role_blocks_existing_grants(self):
        self.share(download=True)
        revoke_assignment(self.root, self.stewardship)
        self.assertEqual(self.client.get(self.report).status_code, 403)
        self.assertEqual(self.reader.get(self.library).json(), {"reports": []})
        self.assertEqual(self.reader.get(self.report).status_code, 403)
        self.post(self.reader, self.export, self.download, 403)

    def test_revoked_member_role_blocks_existing_grants(self):
        self.share(download=True)
        revoke_assignment(self.root, self.membership)
        self.assertEqual(self.reader.get(self.report).status_code, 403)
        self.post(self.reader, self.views, self.personal, 403)
        self.post(self.reader, self.export, self.download, 403)

    def test_report_revocation_deletes_views_even_if_access_is_restored(self):
        self.share(download=True)
        self.post(self.reader, self.views, self.personal)
        response = self.client.delete(self.access, {"username": self.member.username}, content_type="application/json")
        self.assertEqual(response.json(), {"grants": []})
        self.assertFalse(PersonalView.objects.exists())
        self.assertEqual(self.reader.get(self.report).status_code, 404)
        self.post(self.reader, self.export, self.download, 404)
        self.share()
        self.assertEqual(self.reader.get(self.report).json()["views"], [])

    def test_personal_edits_preserve_unedited_cells_and_new_data_across_refresh(self):
        self.share()
        saved = self.post(self.reader, self.views, self.personal)
        view_id = saved["view"]["id"]
        view = PersonalView.objects.get(pk=view_id)
        self.assertEqual(view.sheet_delta, {
            "cells": {"D1": "Profit", "E2": None}, "styles": {"D1": {"italic": True}},
        })
        self.assertIsNone(view.page)
        self.assertEqual(self.client.get(self.report).json()["sheet"], self.original["sheet"])
        self.assertEqual(self.reader.get(self.report).json()["sheet"], self.original["sheet"])
        revised = dict(self.original, revision=1,
                       rules={"filters": [{"column": "Region", "op": "eq", "value": "West"}]},
                       sheet={"cells": {"D1": "Updated", "D2": "=B2/C2", "E2": 9}, "styles": {"D2": {"bold": True}}},
                       page={"widgets": [{"type": "text", "text": "New dashboard"}]})
        self.post(self.client, self.report, revised)
        result = self.reader.get(self.report, {"view": view_id}).json()
        self.assertEqual(result["data"], [SAMPLE[0], next(row for row in SAMPLE if row[0] == "West")])
        self.assertEqual(result["revision"], 2)
        self.assertEqual(result["sheet"], {
            "cells": {"D1": "Profit", "D2": "=B2/C2"}, "styles": {"D1": {"italic": True}, "D2": {"bold": True}},
        })
        self.assertEqual(result["page"], revised["page"])
        self.post(self.reader, self.views, self.personal, 409)

    def test_other_readers_and_the_owner_cannot_read_or_modify_personal_views(self):
        WorkspaceAssignment.objects.create(member=self.peer, supervisor=self.author)
        self.share()
        self.post(self.client, self.access, {"username": self.peer.username, "customize": True})
        private_page = {"widgets": [{"type": "text", "text": "Personal"}]}
        saved = self.post(self.reader, self.views, dict(self.personal, page=private_page))
        view_id = saved["view"]["id"]
        self.assertEqual(self.reader.get(self.report, {"view": view_id}).json()["page"], private_page)
        self.assertEqual(self.client.get(self.report, {"view": view_id}).status_code, 403)
        self.reader.force_login(self.peer)
        self.assertEqual(self.reader.get(self.report).json()["views"], [])
        self.assertEqual(self.reader.get(self.report, {"view": view_id}).status_code, 404)
        self.post(self.reader, self.views, dict(self.personal, id=view_id, viewRevision=1), 404)
        independent = self.post(self.reader, self.views, self.personal)
        self.assertNotEqual(independent["view"]["id"], view_id)

    def test_view_revision_conflicts_and_permission_downgrade(self):
        self.share()
        saved = self.post(self.reader, self.views, self.personal)
        self.post(self.reader, self.views, self.personal, 409)
        edit = dict(self.personal, name="Renamed", id=saved["view"]["id"], viewRevision=1)
        updated = self.post(self.reader, self.views, edit)
        self.assertEqual(updated["view"]["revision"], 2)
        self.post(self.reader, self.views, edit, 409)
        stale = self.reader.delete(self.views, edit, content_type="application/json")
        self.assertEqual(stale.status_code, 409)
        self.share(customize=False)
        self.assertEqual(self.reader.get(self.report).json()["views"], [])
        self.assertEqual(self.reader.get(self.report, {"view": edit["id"]}).status_code, 403)
        self.post(self.reader, self.views, dict(edit, viewRevision=2), 403)

    def test_personal_delete_only_removes_the_selected_view(self):
        self.share()
        first = self.post(self.reader, self.views, self.personal)["view"]
        other = self.post(self.reader, self.views, dict(self.personal, name="Other"))["view"]
        response = self.reader.delete(self.views, {
            "id": first["id"], "revision": 1, "viewRevision": first["revision"],
        }, content_type="application/json")
        self.assertEqual(response.json()["views"], [other])
        self.assertEqual(response.json()["sheet"], self.original["sheet"])
        self.assertEqual(self.reader.get(self.report, {"view": first["id"]}).status_code, 404)

    def test_only_owner_can_update_or_delete_latest_revision(self):
        self.share()
        self.post(self.reader, self.views, self.personal)
        update = {"revision": 1, "name": "Revised", "sheet": self.original["sheet"]}
        self.post(self.reader, self.report, update, 403)
        self.assertEqual(self.reader.delete(self.report, update, content_type="application/json").status_code, 403)
        previous = self.client.get(self.report).json()
        updated = self.post(self.client, self.report, update)
        self.assertEqual(updated["revision"], 2)
        self.assertEqual(updated["refreshed"], previous["refreshed"])
        self.assertEqual(updated["data"], previous["data"])
        self.post(self.client, self.report, update, 409)
        self.assertEqual(self.client.delete(self.report, update, content_type="application/json").status_code, 409)
        response = self.client.delete(self.report, {"revision": 2}, content_type="application/json")
        self.assertEqual(response.json(), {"deleted": True})
        self.assertFalse(Report.objects.exists())
        self.assertFalse(PersonalView.objects.exists())
        self.assertFalse(ReportAccess.objects.exists())

    def test_customization_and_downloading_are_independent_permissions(self):
        self.share(customize=True, download=False)
        for fmt in ("xlsx", "pdf", "jpeg"):
            with self.subTest(fmt=fmt):
                self.post(self.reader, self.export, dict(self.download, format=fmt), 403)
        self.post(self.reader, self.export, {"name": "Unsaved", "format": "pdf"}, 403)
        self.share(customize=False, download=True)
        report = self.reader.get(self.report).json()
        self.assertFalse(report["customize"])
        self.assertTrue(report["download"])
        self.post(self.reader, self.views, self.personal, 403)
        for fmt in ("pdf", "jpeg"):
            permission = self.post(self.reader, self.export, dict(self.download, format=fmt))
            self.assertEqual(permission, {"permitted": True})
        self.post(self.reader, self.export, dict(self.download, format="jpeg", revision=0), 409)
        self.share(download=False)
        self.post(self.reader, self.export, self.download, 403)

    @skipUnless(find_spec("openpyxl") and find_spec("xlsxwriter"), "Requires the Excel export libraries")
    def test_xlsx_export_preserves_values_and_leaves_formulas_and_urls_literal(self):
        from openpyxl import load_workbook

        self.share(customize=False, download=True)
        values = [
            ["Label", "Value"], ["=1+1", 32400], ["https://example.org", "0012"],
            ["{=SUM(A1:A2)}", True],
        ]
        styles = {"B2": {"bold": True, "format": "number", "fill": "#FFCC00"}}
        response = self.reader.post(
            self.export, dict(self.download, values=values, styles=styles), content_type="application/json",
        )
        self.assertEqual(response.status_code, 200)
        self.assertIn("Results.xlsx", response["Content-Disposition"])
        self.assertIn("spreadsheetml.sheet", response["Content-Type"])
        book = load_workbook(BytesIO(response.content))
        try:
            sheet = book.active
            self.assertEqual([list(row) for row in sheet.values], values)
            self.assertEqual(sheet["A2"].data_type, "s")
            self.assertIsNone(sheet["A3"].hyperlink)
            self.assertEqual(sheet["A4"].data_type, "s")
            self.assertTrue(sheet["B2"].font.bold)
            self.assertEqual(sheet["B2"].number_format, "#,##0.00")
            self.assertEqual(sheet.freeze_panes, "A2")
        finally:
            book.close()

    @skipUnless(find_spec("openpyxl") and find_spec("xlsxwriter"), "Requires the Excel export libraries")
    def test_live_and_frozen_excel_modes(self):
        from openpyxl import load_workbook
        sheets = [
            {"name": "Day's data", "values": [["Key","Amount"],["A",15],["B",20]]},
            {"name": "Summary", "values": [[35,"=1+1",True], [15,"A",""]],
             "formulas": {"A1": "=SUM('Day''s data'!$B$2:$B$3)", "C1": "=A1>30",
                          "A2": """=VLOOKUP("A",'Day''s data'!A2:B3,2,FALSE)""",
                          "B2": '=TRIM(" A ")', "C2": '=IF(C1,"","missing")'},
             "styles": {"A1":{"bold":True}, "B1":{"plain":True}, "C1":{"plain":True, "italic":True}}},
        ]
        request = dict(self.download, sheets=sheets, excelMode="formulas")
        self.share(download=False)
        self.post(self.reader, self.export, request, 403)
        self.share(download=True)
        for mode in ("formulas","values"):
            response = self.reader.post(self.export, dict(request, excelMode=mode), content_type="application/json")
            self.assertEqual(response.status_code, 200, response.content[:250])
            book = load_workbook(BytesIO(response.content))
            results = load_workbook(BytesIO(response.content), data_only=True)
            self.assertTrue(book.calculation.fullCalcOnLoad)
            for addr, formula in sheets[1]["formulas"].items():
                cell = book["Summary"][addr]
                self.assertEqual(cell.data_type == "f", mode == "formulas")
                if mode == "formulas":
                    self.assertEqual(cell.value, formula)
                expected = sheets[1]["values"][cell.row-1][cell.column-1]
                cached = results["Summary"][addr].value
                if expected == "":
                    self.assertIn(cached, (None, ""))  # Empty formula caches are blank cells in some readers.
                else:
                    self.assertEqual(cached, expected)
            self.assertTrue(book["Summary"]["A1"].font.bold)
            self.assertEqual(book["Summary"]["B1"].data_type,"s")
            self.assertFalse(book["Summary"]["B1"].font.bold)
            self.assertIsNone(book["Summary"]["B1"].fill.patternType)
            self.assertTrue(book["Summary"]["C1"].font.italic)
            self.assertIsNone(book["Summary"]["C1"].fill.patternType)
            book.close()
            results.close()
        self.post(self.client, self.export, dict(request, excelMode="raw"), 400)

    @skipUnless(find_spec("openpyxl") and find_spec("xlsxwriter"), "Requires the Excel export libraries")
    def test_reject_unsafe_or_invalid_explicit_excel_formulas(self):
        for value in ("=A1+", "=A1=", "=SUM(A1:A1048577)", "=SUM(A1:XFE1)", "=NoSheet!A1",
                      "=[Other.xlsx]Report!A1", '=HYPERLINK("https://example.org")',
                      '=WEBSERVICE("https://example.org")', '=INDIRECT("Other!A1")', '=SUM(A1',
                      "=cmd|'a'!A1", "not a formula", "=SUM(1,2)+MYMACRO()"):
            tab = {"name":"Report", "values":[[1]], "formulas":{"A1":value}}
            with self.subTest(formula=value):
                self.post(self.client, self.export, dict(self.download, sheets=[tab], excelMode="formulas"), 400)

    def test_export_falls_back_to_safe_filename_for_punctuation_only_names(self):
        with patch("bi.workbook.excel", return_value=b"xlsx"):
            response = self.client.post(self.export, dict(self.download, name="!!!"), content_type="application/json")
        self.assertEqual(response.status_code, 200)
        self.assertIn("Report.xlsx", response["Content-Disposition"])

    def test_invalid_report_inputs_do_not_change_the_saved_revision(self):
        for invalid in (
            {"name": " "}, {"name": "a" * 121}, {"raw": [], "source": {"kind": "invalid"}},
            {"page": None}, {"page": {"widgets": [1]}}, {"page": {"widgets": [{}] * 61}},
            {"sheet": {"cells": {"AA0": "x"}}}, {"sheet": {"styles": {"C2": {"color": []}}}},
            {"sheet": {"cells": {"D2": {"unexpected": "value"}}}},
        ):
            with self.subTest(invalid=invalid):
                self.post(self.client, self.report, {"revision": 1, "name": "Invalid", **invalid}, 400)
        self.assertEqual(Report.objects.get(pk=self.report_id).revision, 1)
        self.assertEqual(self.client.get(self.report).json()["sheet"], self.original["sheet"])
        self.post(self.client, self.library, {"name": "Missing source"}, 400)
        self.post(self.client, self.library, [], 400)
        self.post(self.client, self.export, dict(self.download, id="invalid"), 400)
        self.post(self.client, self.export, dict(self.download, values=[["a", "b"], ["x"]]), 400)
        self.post(self.client, reverse("bi:prepare"), {"raw": [["a"], ["x", "y"]]}, 400)

    def test_malformed_profile_cannot_be_saved(self):
        source = {"kind": "oracle", "profile": {}, "sql": "SELECT 1 FROM dual"}
        response = self.client.post(self.library, dict(self.original, source=source), content_type="application/json")
        self.assertIn(response.status_code, (400, 403))
        self.assertEqual(Report.objects.count(), 1)

    def test_boolean_is_not_a_revision_number(self):
        invalid = {"name": "Changed", "revision": True}
        response = self.client.post(self.report, invalid, content_type="application/json")
        self.assertIn(response.status_code, (400, 409))
        self.assertEqual(Report.objects.get(pk=self.report_id).revision, 1)

    def test_oversized_view_after_owner_refresh_falls_back_to_current_workbook(self):
        self.share()
        personal = dict(self.personal, sheet={"cells": {"CV2": "At column 100"}})
        view_id = self.post(self.reader, self.views, personal)["view"]["id"]
        # The owner and the reader each have a valid layout. Overlaying them
        # after the refresh would exceed the 100,000-cell workbook limit.
        changed = {"cells": {"A1002": "New row"}}
        self.post(self.client, self.report, dict(self.original, revision=1, sheet=changed))
        result = self.reader.get(self.report, {"view": view_id}).json()
        self.assertIn("warning", result)
        self.assertEqual(result["sheet"], changed)


class WorkbookTests(SimpleTestCase):
    def test_sparse_edits_cannot_exceed_dimensions_or_combined_area(self):
        self.assertEqual(workbook.cell_position("CV10001"), (10001, 100))
        workbook.validate_sheet({"cells": {"J10001": 1}}, SAMPLE)
        for sheet in (
            {"cells": {"K10001": 1}}, {"cells": {"A10002": 1}}, {"styles": {"ALM1": {}}},
            {"cells": {"B10001": 1}, "styles": {"K1": {}}}, {"cells": {"D2": float("nan")}},
            {"cells": {"D2": "x" * 32768}}, {"styles": []}, {"unknown": {}},
        ):
            with self.assertRaises(ValidationError):
                workbook.validate_sheet(sheet, SAMPLE)

    def test_delta_overlay_does_not_mutate_the_original_sheet(self):
        base = {"cells": {"A1": "A", "B1": "B"}, "styles": {"B1": {"bold": True}}}
        custom = {"cells": {"A1": "", "C2": "=1+1"}, "styles": {}}
        edits = workbook.changes(base, custom)
        self.assertEqual(workbook.overlay(base, edits), custom)
        self.assertEqual(base["cells"], {"A1": "A", "B1": "B"})
        self.assertEqual(base["styles"], {"B1": {"bold": True}})
