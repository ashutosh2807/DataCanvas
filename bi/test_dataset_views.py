"""Dataset library tests using temporary row stores and actual BI assignments."""

from tempfile import TemporaryDirectory
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.test import Client, TestCase
from django.urls import reverse

from organization.access import issue_assignment, revoke_assignment
from organization.models import Role, Section

from . import datasets
from .models import Dataset


def url(action="library", item=None):
    return reverse("bi:datasets:" + action, args=[item["id"]] if item else [])


class DatasetAPITests(TestCase):
    @classmethod
    def setUpTestData(cls):
        accounts = get_user_model().objects
        cls.root = accounts.create_superuser("root")
        cls.author = accounts.create_user("manager")
        cls.reader = accounts.create_user("member")
        cls.outsider = accounts.create_user("outsider")
        cls.team = Group.objects.create(name="Regional")
        cls.reader.groups.add(cls.team)
        issue_assignment(cls.root, section=Section.BI, role=Role.ADMIN, user=cls.author)
        cls.membership = issue_assignment(cls.root, section=Section.BI, role=Role.MEMBER, user=cls.reader)

    def setUp(self):
        root = self.enterContext(TemporaryDirectory())
        self.enterContext(self.settings(ETL_ARTIFACT_ROOT=root))
        self.client.force_login(self.author)
        self.member = Client()
        self.member.force_login(self.reader)
        self.body = {
            "name": "Sales",
            "source": {"kind": "matrix", "data": [
                ["Area", "Revenue", "Cost", "Private"],
                ["North ", 400, 330, "secret"], ["South", 300, 160, "secret"], ["North", 200, 90, "secret"],
            ]},
            "rules": {
                "computed": [{"name": "Profit", "left": "Revenue", "op": "-", "right": "Cost"}],
                "columns": [{"name": "Private", "drop": True}, {"name": "Area", "trim": True, "rename": "Region"}],
            },
        }

    def post(self, target, body, status=200, client=None):
        response = (client or self.client).post(target, body, content_type="application/json")
        self.assertEqual(response.status_code, status, response.content[:500])
        return response.json()

    def test_login_bi_section_csrf_and_permissions(self):
        anonymous = Client()
        self.assertEqual(anonymous.get(url()).status_code, 401)
        anonymous.force_login(self.outsider)
        self.assertEqual(anonymous.get(url()).status_code, 403)
        self.assertEqual(self.member.get(url("read")).status_code, 405)
        self.post(url(), self.body, 403, self.member)
        self.post(url("columns"), self.body, 403, self.member)
        browser = Client(enforce_csrf_checks=True)
        browser.force_login(self.author)
        response = browser.get(reverse("business_intelligence"))
        self.assertContains(response, 'id="bi-datasets"')
        self.assertContains(response, url())
        denied = browser.post(url(), self.body, content_type="application/json")
        self.assertEqual(denied.status_code, 403)
        self.assertFalse(Dataset.objects.exists())
        allowed = browser.post(url(), self.body, content_type="application/json",
                               HTTP_X_CSRFTOKEN=browser.cookies["csrftoken"].value)
        self.assertEqual(allowed.status_code, 200)
        self.assertIn("no-store", allowed["Cache-Control"])
        self.assertEqual(self.member.get(url()).json(), {"datasets": []})
        revoke_assignment(self.root, self.membership)
        self.assertEqual(self.member.get(url()).status_code, 403)

    def test_cleaned_paging_update_and_delete(self):
        item = self.post(url(), self.body)
        self.assertEqual(item["columns"], ["Region", "Revenue", "Cost", "Profit"])
        self.assertEqual(item["status"], "ready")
        self.assertEqual(self.client.get(url("dataset", item)).json()["source"], self.body["source"])
        request = {"id": item["id"], "offset": 1, "limit": 1}
        page = self.post(url("read"), request)
        self.assertEqual(page["data"], [item["columns"], ["South", 300, 160, 140]])
        self.assertEqual(page["total"], 3)
        for bad in [{"limit": 1001}, {"offset": -1}, {"columns": ["Private"]}]:
            self.post(url("read"), request | bad, 400)
        edited = dict(self.body, version=1, name="Revised")
        self.assertEqual(self.post(url("dataset", item), edited)["version"], 2)
        self.post(url("dataset", item), edited, 400)
        self.assertEqual(self.post(url("refresh", item), {})["version"], 3)
        self.assertEqual(self.client.delete(url("dataset", item)).status_code, 200)
        self.assertEqual(self.client.get(url()).json(), {"datasets": []})

    def test_filtered_group_read_has_no_source_and_direct_grant_overrides(self):
        item = self.post(url(), self.body)
        access = url("access", item)
        source = {"id": item["id"]}
        self.post(access, {"group": self.team.name, "column": "Region", "value": "North", "reuse": True})
        allowed = self.member.get(url("dataset", item)).json()
        self.assertNotIn("source", allowed)
        self.assertNotIn("rules", allowed)
        self.assertIsNone(allowed["total"])
        self.assertTrue(allowed["reuse"])
        page = self.post(url("read"), source, client=self.member)
        self.assertEqual(page["total"], 2)
        self.assertEqual(page["data"][1:], [["North", 400, 330, 70], ["North", 200, 90, 110]])
        self.assertEqual(self.member.get(access).status_code, 403)
        self.post(url("refresh", item), {}, 403, self.member)
        self.assertEqual(self.member.delete(url("dataset", item)).status_code, 403)
        user = {"username": self.reader.username, "column": "Region", "value": "South"}
        self.post(access, user)
        page = self.post(url("read"), source, client=self.member)
        self.assertEqual(page["data"][1:], [["South", 300, 160, 140]])
        derived = {"name": "Mine", "source": {"kind": "dataset", **source}}
        self.post(url(), derived, 403, self.member)
        self.client.delete(access, user, content_type="application/json")
        saved = self.post(url(), derived, client=self.member)
        self.assertEqual(saved["status"], "queued")
        datasets.process_dataset(datasets.claim_dataset())
        data = self.post(url("read"), {"id": saved["id"]}, client=self.member)
        self.assertEqual(data["total"], 2)
        self.client.delete(access, {"group": self.team.name}, content_type="application/json")
        self.post(url("read"), source, 403, self.member)
        self.post(url("read"), {"id": saved["id"]}, 403, self.member)

    def test_workbook_reads_only_include_reusable_rows_across_teams(self):
        other = Group.objects.create(name="Other")
        self.reader.groups.add(other)
        item = self.post(url(), self.body)
        access = url("access", item)
        self.post(access, {"group": self.team.name, "column": "Region", "value": "North", "reuse": True})
        self.post(access, {"group": other.name, "column": "Region", "value": "South", "reuse": False})
        config = {"id": item["id"]}
        self.assertEqual(self.post(url("read"), config, client=self.member)["total"], 3)
        config.update(reuse=True, group=["Region"], aggregation="sum", value="Profit")
        report = self.post(url("read"), config, client=self.member)
        self.assertEqual(report["data"][1:], [["North", 180]])

    def linked_report(self, name, *items):
        return self.post(reverse("bi:reports"), {
            "source": {"kind": "dataset"}, "name": name,
            "book": {"sheets": [{"name": "Details", "blocks": [
                {"id": item["id"], "anchor": "A" + str(1 + index * 10), "title": "Private title"}
                for index, item in enumerate(items)
            ]}]},
        })

    def test_finding_sources_requires_both_workbook_access_and_dataset_reuse(self):
        sales = self.post(url(), self.body)
        report = self.linked_report("Margins", sales, sales)
        access = reverse("bi:access", args=[report["id"]])
        refs = [{"id": report["id"], "name": report["name"], "owner": self.author.username}]
        self.assertEqual(self.client.get(url()).json()["datasets"][0]["reports"], refs)
        grant = {"group": True, "username": self.team.name, "layers": "sheet"}
        self.post(access, grant)
        self.assertEqual(self.member.get(url()).json()["datasets"], [])
        self.post(url("access", sales), {"group": self.team.name, "reuse": False})
        self.assertNotIn("reports", self.member.get(url()).json()["datasets"][0])
        self.post(url("access", sales), {"group": self.team.name, "reuse": True})
        visible = self.member.get(url())
        self.assertEqual(visible.json()["datasets"][0]["reports"], refs)
        for private in (b"Private title", b"secret", b"North", b"source", b"rules"):
            self.assertNotIn(private, visible.content)
        self.post(access, {"username": self.reader.username, "layers": "page"})
        self.assertNotIn("reports", self.member.get(url()).json()["datasets"][0])
        self.client.delete(access, {"username": self.reader.username}, content_type="application/json")
        other = Group.objects.create(name="Secondary")
        self.reader.groups.add(other)
        self.post(access, dict(grant, username=other.name))
        self.assertNotIn("reports", self.member.get(url()).json()["datasets"][0])
        self.post(access, {"username": self.reader.username, "layers": "all"})
        self.assertEqual(self.member.get(url()).json()["datasets"][0]["reports"], refs)

    def test_cross_report_join_refreshes_using_latest_permitted_rows(self):
        sales = self.post(url(), self.body)
        teams = self.post(url(), {"name": "Teams", "source": {
            "kind": "matrix", "data": [["Region", "Name"], ["North", "A"], ["South", "B"]],
        }})
        for name, item in (("Revenue", sales), ("Coverage", teams)):
            report = self.linked_report(name, item)
            access = reverse("bi:access", args=[report["id"]])
            self.post(access, {"username": self.reader.username})
            self.post(url("access", item), {"username": self.reader.username, "reuse": True,
                                           "column": "Region", "value": "North"})
        items = self.member.get(url()).json()["datasets"]
        sources = {i["reports"][0]["name"]: i["id"] for i in items}
        joined = self.post(url(), {
            "name": "Team sales", "source": {"kind": "dataset", "id": sources["Revenue"]},
            "joins": [{"id": sources["Coverage"], "left": "Region", "right": "Region", "type": "inner"}],
        }, client=self.member)
        datasets.process_dataset(datasets.claim_dataset())
        page = self.post(url("read"), {"id": joined["id"]}, client=self.member)
        self.assertEqual(page["data"][1:], [
            ["North", 400, 330, 70, "North", "A"], ["North", 200, 90, 110, "North", "A"],
        ])
        self.post(url("dataset", teams), {"version": 1, "source": {
            "kind": "matrix", "data": [["Region", "Name"], ["North", "C"], ["South", "B"]],
        }})
        self.post(url("refresh", joined), {}, client=self.member)
        datasets.process_dataset(datasets.claim_dataset())
        refreshed = self.post(url("read"), {"id": joined["id"]}, client=self.member)
        self.assertEqual([row[-1] for row in refreshed["data"][1:]], ["C", "C"])
        self.client.delete(url("access", teams), {"username": self.reader.username}, content_type="application/json")
        self.post(url("read"), {"id": joined["id"]}, 403, self.member)
        self.assertEqual([item["name"] for item in self.member.get(url()).json()["datasets"]], ["Sales"])

    def test_pasted_headers_round_trip_for_column_rules(self):
        source = {"kind": "matrix", "data": [[" Cost ", "Cost", ""], [1, 2, 3]]}
        names = self.post(url("columns"), {"source": source})["columns"]
        self.assertEqual(names, ["Cost", "Cost_1", "Column 3"])
        item = self.post(url(), {"name": "Pasted", "source": source, "rules": {
            "columns": [{"name": "Cost_1", "rename": "Adjusted"}],
        }})
        reopened = self.client.get(url("dataset", item)).json()
        self.assertEqual(reopened["source"]["data"][0], names)
        self.assertEqual(reopened["columns"], ["Cost", "Adjusted", "Column 3"])

    def test_table_name_and_sql_validation_precede_oracle_execution(self):
        body = {"name": "Object", "source": {"kind": "object", "profile": "sales", "object": "finance.sales"}}
        with patch("bi.ingest.open_oracle") as connect:
            self.post(url(), body, 403)
            self.post(url("columns"), body, 403, self.member)
            for invalid in ("A.B.C", "T@OTHER", "a;DELETE FROM a", "T WHERE 1=1"):
                self.post(url(), dict(body, source=dict(body["source"], object=invalid)), 400)
            with patch("bi.ingest.available_profiles", return_value=[{"id": "sales"}]):
                item = self.post(url(), body)
                definition = self.client.get(url("dataset", item)).json()
                self.assertEqual(definition["source"]["sql"], 'SELECT * FROM "FINANCE"."SALES"')
                self.assertEqual(item["status"], "queued")
                unsafe = {"source": {"kind": "oracle", "profile": "sales", "sql": "DELETE FROM sales"}}
                self.post(url("columns"), unsafe, 400)
                self.post(url(), dict(unsafe, name="Unsafe"), 400)
                with patch("bi.ingest.query", return_value=[["A", "B"]]) as query:
                    self.assertEqual(self.post(url("columns"), body), {"columns": ["A", "B"]})
                    self.assertIn("WHERE 1 = 0", query.call_args.args[1]["sql"])
            connect.assert_not_called()
