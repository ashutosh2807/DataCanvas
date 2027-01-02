from datetime import date
from io import BytesIO
from tempfile import TemporaryDirectory
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import Client, TestCase
from django.urls import reverse
from openpyxl import load_workbook

from organization.access import issue_assignment
from organization.models import Role, Section

from . import datasets, expressions, pdf_exports, periods, printing
from .models import PeriodRun
from .test_printing import page_texts


class PeriodTests(TestCase):
    def setUp(self):
        users = get_user_model().objects
        self.owner = users.create_superuser("publisher")
        self.viewer = users.create_user("reader")
        issue_assignment(self.owner, user=self.viewer, section=Section.BI, role=Role.MEMBER)
        self.client.force_login(self.owner)
        self.member = Client()
        self.member.force_login(self.viewer)
        self.enterContext(self.settings(ETL_ARTIFACT_ROOT=self.enterContext(TemporaryDirectory())))
        self.enterContext(patch("bi.ingest.available_profiles", return_value=[{"id":"demo"}]))
        self.payload = {
            "name": "Team activity",
            "source": {"kind":"oracle", "profile":"demo",
                       "sql":"select * from activity where report_date=:p_repdt and place=:fixed",
                       "binds":{"p_repdt":{"type":"date","value":"2024-02-28"},"fixed":"branch"}},
            "parameters":[{"name":"p_repdt","type":"date","default":"2024-02-28","alias":"As of"}],
            "raw":[["REPORT_DATE","NAME","DEPTS"],["2024-02-28","East",13]],
            "page":{"print":{"title": "Prior day [=report_date-1]", "subtitle":"As of [=as_of]",
                             "sections":[{"sheet":0,"title":"Details","bindingId":"primary"}]}},
        }
        self.inputs = {"revision":1, "from":"2024-02-28","to":"2024-03-01","parameter":"p_repdt"}

    def publish(self):
        report = self.post("reports", self.payload).json()
        self.pk = report["id"]
        self.post("access", {"username":"reader","layers":"all","history":True,"download":True,"customize":True})

    def post(self, action, body, member=False, status=200):
        url = reverse("bi:"+action, args=[] if action in ("reports", "print") else [self.pk])
        response = (self.member if member else self.client).post(url, body, content_type="application/json")
        self.assertEqual(response.status_code, status, response.content[:220])
        return response

    def run_days(self, member=True):
        key = self.post("period", self.inputs, member).json()["id"]
        job = periods.claim()
        self.assertEqual(str(job),key)
        periods.process(job)
        job = PeriodRun.objects.get(pk=job)
        self.assertEqual(job.status, "ready", job.error)
        return job

    def test_inclusive_leap_day_uses_saved_sql_and_scoped_rows_and_download(self):
        self.publish()
        self.post("access", {"username":"reader","layers":"page","download":True,"scope":{"column":"NAME","value":"East"}})
        def query(owner, source):
            self.assertEqual(source["binds"]["fixed"],"branch")
            day=source["binds"]["p_repdt"]["value"]
            return [self.payload["raw"][0],[day,"East",42],[day,"West",55]]
        with patch("bi.ingest.query", side_effect=query) as execute:
            job = self.run_days()
            self.assertEqual(execute.call_count,3)
            self.assertTrue(self.post("period", self.inputs, True).json()["cached"])
            self.assertEqual(execute.call_count,3)
        report = {"id":self.pk, "revision":1, "period":str(job.pk), "format":"pdf"}
        pdf = self.post("print",report,True)
        page = " ".join(page_texts(pdf.content))
        for text in ("REP-DATE","REPORT_DATE","2024-02-29","Prior day 29-02-2024","East"):
            self.assertIn(text,page)
        self.assertNotIn("West",page)
        export = self.post("print", {**report, "background": True}, True, 202).json()
        pdf_exports.process(pdf_exports.claim())
        file = self.member.get(reverse("bi:pdf_file", args=[export["id"]]))
        self.assertEqual(file.status_code, 200)
        self.addCleanup(file.close)
        self.assertEqual(" ".join(page_texts(b"".join(file.streaming_content))), page)
        self.post("print",report,status=403)
        path = reverse("bi:granular",args=[self.pk,job.pk])
        response = self.member.get(path)
        rows = list(load_workbook(BytesIO(b"".join(response.streaming_content))).active.values)
        self.assertEqual(rows[0],("REP-DATE","REPORT_DATE","NAME","DEPTS"))
        self.assertEqual(len(rows),4)
        self.assertEqual(rows[2][0].date(),date(2024,2,29))
        self.assertEqual(rows[-1][1: ],("2024-03-01","East",42))
        self.post("access",{"username":"reader","layers":"page","download":False})
        self.assertEqual(self.member.get(path).status_code,403)
        self.post("print",{**report, "format":"preview"},True,400)

    def test_period_chart_reads_all_authorized_days_across_table_batches(self):
        fields = ["REPORT_DATE", "NAME", "DEPTS", "COST"]
        self.payload["raw"] = [fields, ["2024-02-28", "East", 13, 20]]
        chart = dict(kind="bar", chart="trend", sheet=0, x=0, y=0, w=950, h=400,
                     xColumn=0, yColumn=2, extraYColumns=[3], chartAggregate="sum", periodSeries=True)
        self.payload["page"]["print"] = {"layout": "design", "items": [
            chart, dict(kind="table", sheet=0, x=0, y=450, w=950, h=500)]}
        self.publish()
        self.post("access", {"username":"reader","layers":"page","download":True,"scope":{"column":"NAME","value":"East"}})
        def query(owner, source):
            day = source["binds"]["p_repdt"]["value"]
            return [fields, [day, "East", 12, 33], [day, "East", 1, int(day[-2:])], [day, "West", 12345, 9999]]
        with patch("bi.ingest.query", side_effect=query), patch("bi.periods.WINDOW_ROWS", 2):
            job = self.run_days()
        self.assertEqual(periods.read(job, meta=True), 3)
        self.assertEqual(job.rows, 6)
        for window in (1, 3):
            report = {"id":self.pk, "revision":1, "period":str(job.pk), "interactive":True, "window":window}
            track, = self.post("print", report, True).json()["points"]
            self.assertEqual(track["categories"], ["2024-02-28", "2024-02-29", "2024-03-01"])
            self.assertEqual(track["values"], [["13", "61"], ["13", "62"], ["13", "34"]])

    def test_chart_only_period_includes_all_366_days_in_preview_and_workbook(self):
        self.inputs.update({"from": "2024-01-01", "to": "2024-12-31"})
        chart = dict(kind="bar", chart="trend", sheet=0, x=0, y=0, w=950, h=700,
                     xColumn=0, yColumn=2, periodSeries=True)
        self.payload["page"]["print"] = {"layout": "design", "items": [chart]}
        self.publish()
        def query(owner, source):
            day = source["binds"]["p_repdt"]["value"]
            return [self.payload["raw"][0], [day, "East", date.fromisoformat(day).timetuple().tm_yday]]
        with patch("bi.ingest.query", side_effect=query) as execute:
            job = self.run_days()
            self.assertEqual(execute.call_count, 366)
        report = {"id":self.pk, "revision":1, "period":str(job.pk), "interactive":True}
        track, = self.post("print", report, True).json()["points"]
        self.assertEqual(len(track["categories"]), 366)
        self.assertEqual(track["categories"][59], "2024-02-29")
        self.assertEqual(track["values"][-1], ["366"])
        response = self.member.get(reverse("bi:granular", args=[self.pk, job.pk]))
        rows = list(load_workbook(BytesIO(b"".join(response.streaming_content))).active.values)
        self.assertEqual(rows[0], ("REP-DATE", "DEPTS"))
        self.assertEqual(rows[-1][0].date(), date(2024, 12, 31))
        self.assertEqual(rows[-1][1], 366)

    def test_styles_shift_after_rep_date_in_download_and_preview(self):
        self.payload["page"]["print"]["sections"][0]["tableStyle"] = {
            "labels": {"2": "Departments"}, "headerBg": "#123456",
            "cells": {"1:1": {"size": 15, "underline": True, "bg": "#abcdef"}},
            "columns": {"1": {"italic": True, "align": "center"}},
            "rules": [{"column": 2, "op": "gt", "value": "5", "value2": "", "bg": "#D9F3E6",
                       "color": "#0C5635", "target": "row", "bold": True}],
        }
        self.publish()
        with patch("bi.ingest.query", return_value=self.payload["raw"]):
            job = self.run_days()
        report = {"id":self.pk, "revision":1, "period":str(job.pk), "format":"pdf"}
        pdf = self.post("print", report, True)
        self.assertIn("Departments", page_texts(pdf.content)[0])
        response = self.member.get(reverse("bi:granular", args=[self.pk, job.pk]))
        tab = load_workbook(BytesIO(b"".join(response.streaming_content))).active
        self.assertEqual(tab["D1"].value, "Departments")
        self.assertEqual(tab["D1"].fill.fgColor.rgb, "FF123456")
        self.assertTrue(tab["C1"].font.italic)
        self.assertEqual(tab["C2"].font.sz, 15)
        self.assertEqual(tab["C2"].font.u, "single")
        self.assertEqual(tab["C2"].alignment.horizontal, "center")
        for cell in tab[2]:
            self.assertTrue(cell.font.bold)
            self.assertEqual(cell.fill.fgColor.rgb, "FFD9F3E6")
        self.assertEqual(tab["A2"].value.date(), date(2024, 2, 28))

    def test_daily_theme_persists_borders_and_header_size(self):
        self.payload["page"]["print"]["sections"][0]["tableStyle"] = {
            "headerStyle": {"size": 17, "bg": "#364dc1", "align": "center", "valign": "middle"},
            "bodyStyle": {"size": 11, "bg": "#fff4ef", "align": "justify"},
            "headerPadding": 6, "stripeBg": "#c5dbff", "striped": True,
            "borderMode": "outside", "borderWidth": 1.5, "borderColor": "#203d5e",
            "cells": {"1:1": {"bg": "#ddeeff"}},
        }
        self.publish()
        with patch("bi.ingest.query", return_value=self.payload["raw"]):
            job = self.run_days()
        response = self.member.get(reverse("bi:granular", args=[self.pk, job.pk]))
        tab = load_workbook(BytesIO(b"".join(response.streaming_content))).active
        self.assertEqual(tab["A1"].value, "REP-DATE")
        self.assertEqual(tab["A1"].fill.fgColor.rgb, "FF364DC1")
        self.assertEqual(tab["C1"].font.sz, 17)
        self.assertEqual(tab["C1"].alignment.horizontal, "center")
        self.assertEqual(tab["C1"].alignment.vertical, "center")
        self.assertGreater(tab.row_dimensions[1].height, 25)
        self.assertEqual(tab["B2"].alignment.horizontal, "justify")
        self.assertEqual(tab["B2"].fill.fgColor.rgb, "FFFFF4EF")
        self.assertEqual(tab["C2"].fill.fgColor.rgb, "FFDDEEFF")
        self.assertEqual(tab["B3"].fill.fgColor.rgb, "FFC5DBFF")
        self.assertEqual(tab["A2"].border.left.style, "medium")
        self.assertIsNone(tab["B2"].border.right.style)
        self.assertEqual(tab["D4"].border.bottom.style, "medium")
        self.assertEqual(tab["D4"].border.right.color.rgb, "FF203D5E")

    def test_five_years_in_batches(self):
        self.inputs["from"] = "2019-03-02"
        self.payload["page"]["print"]["sections"][0]["tableStyle"] = {
            "rows": {"0": {"size": 10}, "1": {"bold": True}, "501": {"italic": True}},
            "cells": {"501:1": {"bg": "#abcdef"}},
        }
        self.publish()

        def query(owner, source):
            day = source["binds"]["p_repdt"]["value"]
            return [self.payload["raw"][0], [day, "East", 7]]

        with patch("bi.ingest.query", side_effect=query) as execute:
            job = self.run_days()
        self.assertEqual(execute.call_count, 1827)
        self.assertEqual(job.rows, 1827)
        self.assertEqual(periods.read(job, meta=True), 4)
        days = []
        for window in range(1, 5):
            cfg, tables = periods.read(job, window)
            if window > 1:
                style = cfg["layout"]["sections"][0]["tableStyle"]
                self.assertEqual(style["rows"]["0"], {"size": 10})
                self.assertEqual(style["rows"].get("1"), {"italic": True} if window == 2 else None)
                self.assertEqual(style["cells"], {"1:1": {"bg": "#abcdef"}} if window == 2 else {})
            rows = next(iter(tables.values()))[1:]
            self.assertLessEqual(len(rows), 500)
            self.assertTrue(all(row[0] == row[1] for row in rows))
            days.extend(date.fromisoformat(row[0]).toordinal() for row in rows)
        self.assertEqual(days, list(range(date(2019, 3, 2).toordinal(), date(2024, 3, 1).toordinal() + 1)))

    def test_private_example_recalculates_daily_summary(self):
        response = self.client.post(reverse("bi:example"), {"example": "daily"}, content_type="application/json")
        self.assertEqual(response.status_code, 200, response.content[:200])
        self.pk = response.json()["id"]
        self.assertEqual(self.member.get(reverse("bi:report", args=[self.pk])).status_code, 404)
        self.inputs.update({"from":"2026-12-01", "to":"2026-12-31"})
        job = self.run_days(member=False)
        self.assertEqual(job.rows, 186)
        _, tables = periods.read(job)
        details, totals = tables.values()
        self.assertEqual([len(details), len(totals)], [156, 32])
        for n, total in enumerate(totals[1:]):
            block = details[1+5*n:6+5*n]
            self.assertTrue(all(row[0] == total[0] for row in block))
            self.assertEqual(total[2:], [sum(r[i] for r in block) for i in (3, 4, 5)])

    def test_ranges_and_cancel(self):
        self.publish()
        for change in [{"to":"2024-01-01"},{"parameter":"fixed"},{"from":"1900-01-01"},{"from":None}]:
            self.post("period",{**self.inputs,**change},True,400)
        job=self.post("period",{**self.inputs,"from":"2019-03-02"},True).json()
        self.assertEqual(job["days"],1827)
        url=reverse("bi:period_status",args=[self.pk,job["id"]])
        self.assertEqual(self.member.delete(url).status_code,200)
        self.assertIsNone(periods.claim())

    def test_paged_table_and_hidden_bindings_do_not_leak(self):
        def block(label,key,col):
            item=datasets.create_dataset(self.owner,{"name":label,"source":{"kind":"matrix","data":[
                ["REPORT_DATE","Name"],["2024-02-28",label],["2024-02-28","Second"],["2024-03-01",label]]}})
            return {"id":item["id"], "anchor":col+"1","limit":1,"paged":True,"title":label,"bindingId":key}
        self.payload.update(source={"kind":"dataset"},
            book={"sheets":[{"name":"Tables","blocks":[block("Public","ok","A"),block("Hidden","private","E")],
                             "bindings":[{"bindingId":"own","title":"Private note","cell":"H2"}]}]},
            parameters=[{**self.payload["parameters"][0],"column":"REPORT_DATE","block":n} for n in ("0","1")],
            sheet={"cells":{"H2":"Sensitive","I2":"=H2"}},
            page={"print":{"sections":[{"bindingId":"ok","sheet":0},{"bindingId":"private","sheet":0}]}})
        self.publish()
        for key in ("private","own"):
            self.post("visibility",{"revision":1,"bindingId":key,"mode":"except","users":["reader"]})
        shared=reverse("bi:report",args=[self.pk])
        response=self.member.get(shared)
        for token in (b"Hidden",b"Sensitive",b"Private note",b"private"):
            self.assertNotIn(token,response.content)
        self.assertIn(b"Sensitive",self.client.get(shared).content)
        self.post("batch",{"revision":1,"windows":{"1":{"batch":2,"version":1}}},True,403)
        self.post("visibility",{"revision":1,"bindingId":"ok","mode":"all"},True,404)
        job=self.run_days()
        cfg,tables=periods.read(job)
        self.assertEqual(len(tables),1)
        self.assertEqual([r[-1] for r in next(iter(tables.values()))[1:]],["Public","Second","Public"])
        self.assertNotIn("Sensitive",str(cfg))
        self.post("visibility",{"revision":1,"bindingId":"private","mode":"only","users":["reader"]})
        self.assertIn(b"Hidden",self.member.get(shared).content)
        self.assertEqual(self.member.get(reverse("bi:granular",args=[self.pk,job.id])).status_code,400)

    def test_template_functions_and_limits(self):
        labels=expressions.names({"p_repdt":"01-03-2024","title":" east "},[])
        template='[=FORMAT(report_date-1,"DD MMM YYYY")] / [=UPPER(TRIM(title))] / [=2*3] / [=MONTHEND(report_date)]'
        self.assertEqual(printing._label(template,labels,"01 Mar 2024",2),"29 Feb 2024 / EAST / 6 / 31-03-2024")
        for invalid in ("test.abc","x()","'a'*1000000","2**3000","1/0"):
            with self.assertRaises(ValidationError):
                printing._label("[="+invalid+"]",labels,"01 Mar 2024",2)
