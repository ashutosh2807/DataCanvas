"""End-to-end checks for the BI PDF queue, including access after publication."""
from datetime import timedelta
from tempfile import TemporaryDirectory
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import Client, TestCase
from django.urls import reverse
from django.utils import timezone

from organization.access import issue_assignment
from organization.models import Role, Section

from . import pdf_exports
from .models import PDFExport, Report, ReportAccess
from .test_printing import page_texts
from .views import SAMPLE


class PDFExportTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        users = get_user_model().objects
        cls.owner = users.create_superuser("publisher")
        cls.reader = users.create_user("recipient")
        issue_assignment(cls.owner, user=cls.reader, section=Section.BI, role=Role.MEMBER)

    def setUp(self):
        self.directory = TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.enterContext(self.settings(ETL_ARTIFACT_ROOT=self.directory.name))
        self.client.force_login(self.owner)
        self.viewer = Client()
        self.viewer.force_login(self.reader)
        self.queue = reverse("bi:pdf_jobs")

    @staticmethod
    def draft(rows=1):
        matrix = [["Reference"]] + [[f"BR{i:04d}"] for i in range(1, rows+1)]
        layout = {"layout": "design", "items": [dict(kind="table", sheet=0, x=0, y=0, w=1000, h=75)]}
        return {"draft": {"name": "Branches", "matrices": [matrix], "print": layout}}

    def request_pdf(self, payload, status, client=None):
        response = (client or self.client).post(reverse("bi:print"), {"format": "pdf", **payload},
                                               content_type="application/json")
        self.assertEqual(response.status_code, status, response.content[:200])
        return response

    def enqueue(self, payload=None, client=None):
        body = {"background": True, **(payload or self.draft())}
        result = self.request_pdf(body, 202, client).json()
        self.assertEqual(result["status"], "queued")
        return PDFExport.objects.get(pk=result["id"])

    def process(self, job, status="ready"):
        self.assertEqual(pdf_exports.claim(), job.pk)
        pdf_exports.process(job.pk)
        job.refresh_from_db()
        self.assertEqual(job.status, status, job.error)
        self.assertFalse(job.path.with_suffix(".json").exists())
        self.assertFalse(job.path.with_suffix(".part").exists())
        self.assertEqual(job.path.exists(), status == "ready")

    @staticmethod
    def file_url(job):
        return reverse("bi:pdf_file", args=[job.pk])

    def remove(self, job, client=None, status=200):
        with self.captureOnCommitCallbacks(execute=True):
            response = (client or self.client).delete(reverse("bi:pdf_remove", args=[job.pk]))
        self.assertEqual(response.status_code, status)

    def test_large_request_switches_to_worker_and_streams_all_507_pages(self):
        # No preview hint. The server must handle a stale or absent page estimate.
        request = self.draft(507)
        result = self.request_pdf(request, 202).json()
        self.assertEqual(result["status"], "queued")
        job = PDFExport.objects.get(pk=result["id"])
        self.assertTrue(job.path.with_suffix(".json").is_file())
        self.assertFalse(job.path.exists())
        self.assertEqual(self.client.get(self.file_url(job)).status_code, 404)
        self.assertEqual(self.viewer.get(self.queue).json()["jobs"], [])
        self.remove(job, self.viewer, 404)
        self.process(job)
        self.assertIsNone(pdf_exports.claim())
        self.assertEqual(self.viewer.get(self.file_url(job)).status_code, 404)
        listing, = self.client.get(self.queue).json()["jobs"]
        self.assertEqual((listing["status"], listing["pages"]), ("ready", 507))
        self.assertNotIn("matrices", listing)
        response = self.client.get(self.file_url(job))
        self.assertTrue(response.streaming)
        self.assertEqual(response["Content-Type"], "application/pdf")
        self.assertIn("Branches.pdf", response["Content-Disposition"])
        self.assertIn("no-store", response["Cache-Control"])
        pages = page_texts(b"".join(response.streaming_content))
        response.close()
        self.assertEqual(len(pages), 507)
        for i, text in enumerate(pages, 1):
            self.assertIn(f"BR{i:04d}", text)
            self.assertEqual(text.count("BR"), 1)
        self.remove(job)
        self.assertFalse(job.path.exists())

    def test_small_download_direct_and_large_preview_signals_background(self):
        pdf = self.request_pdf(self.draft(), 200)
        self.assertIn("BR0001", page_texts(pdf.content)[0])
        request = self.draft(pdf_exports.INLINE_PAGES+1)
        preview = self.client.post(reverse("bi:print"), request, content_type="application/json")
        self.assertEqual(preview["Content-Type"], "image/png")
        self.assertEqual(preview["X-PDF-Background"], "1")
        self.assertFalse(PDFExport.objects.exists())

    def test_cancel_before_claim_and_during_render(self):
        job = self.enqueue()
        self.remove(job)
        self.assertFalse(job.path.with_suffix(".json").exists())
        self.assertIsNone(pdf_exports.claim())
        job = self.enqueue()
        self.assertEqual(pdf_exports.claim(), job.pk)
        cancelled = False

        def cancel(*args, output_path, progress, **kwargs):
            nonlocal cancelled
            output_path.write_bytes(b"unfinished")
            self.remove(job)
            try:
                progress(1)
            except pdf_exports.Cancelled:
                cancelled = True
                raise

        with patch("bi.pdf_exports.printing.render", side_effect=cancel) as renderer:
            pdf_exports.process(job.pk)
        renderer.assert_called_once()
        self.assertTrue(cancelled)
        self.assertFalse(PDFExport.objects.exists())
        self.assertEqual(list(job.path.parent.iterdir()), [])

    def test_missing_file_and_expiry_even_before_maintenance(self):
        missing = self.enqueue()
        self.process(missing)
        missing.path.unlink()
        self.assertEqual(self.client.get(self.file_url(missing)).status_code, 400)
        job = self.enqueue()
        self.process(job)
        now = timezone.now()
        PDFExport.objects.filter(pk=job.pk).update(updated=now-pdf_exports.TTL-timedelta(seconds=1))
        self.assertEqual(self.client.get(self.file_url(job)).status_code, 404)
        self.assertNotIn(str(job.pk), [row["id"] for row in self.client.get(self.queue).json()["jobs"]])
        with self.captureOnCommitCallbacks(execute=True):
            pdf_exports.maintenance([], now)
        self.assertFalse(job.path.exists())
        self.assertFalse(PDFExport.objects.filter(pk=job.pk).exists())

    def test_heartbeat_protects_live_worker_and_reclaims_stale_output(self):
        first = self.enqueue()
        self.assertEqual(pdf_exports.claim(), first.pk)
        self.assertIsNone(pdf_exports.claim())
        second = self.enqueue()
        self.assertEqual(pdf_exports.claim(), second.pk)
        second.path.with_suffix(".part").write_bytes(b"unfinished")
        now = timezone.now()
        PDFExport.objects.update(updated=now-timedelta(minutes=10))
        pdf_exports.maintenance([first.pk], now)
        first.refresh_from_db()
        second.refresh_from_db()
        self.assertEqual((first.status, second.status), ("running", "failed"))
        self.assertTrue(first.path.with_suffix(".json").exists())
        self.assertFalse(second.path.with_suffix(".json").exists())
        self.assertFalse(second.path.with_suffix(".part").exists())

    def publish(self):
        response = self.client.post(reverse("bi:reports"), {
            "name": "Regional review", "source": {"kind": "sample"}, "raw": SAMPLE,
        }, content_type="application/json")
        self.assertEqual(response.status_code, 200, response.content[:300])
        data = response.json()
        self.grant = ReportAccess.objects.create(report_id=data["id"], user=self.reader, layers="page",
                                                 download=True, scope={"column": "Region", "value": "West"})
        return {"id": data["id"], "revision": data["revision"]}

    def test_report_scope_is_applied_and_rechecked_on_download(self):
        job = self.enqueue(self.publish(), self.viewer)
        self.process(job)
        response = self.viewer.get(self.file_url(job))
        text, = page_texts(b"".join(response.streaming_content))
        response.close()
        self.assertIn("West", text)
        self.assertNotIn("North", text)
        self.grant.scope = {"column": "Region", "value": "North"}
        self.grant.save()
        self.assertEqual(self.viewer.get(self.file_url(job)).status_code, 403)

    def test_download_revoked_before_claim_and_report_changed_after_completion(self):
        request = self.publish()
        job = self.enqueue(request, self.viewer)
        self.grant.download = False
        self.grant.save()
        self.request_pdf(dict(request, background=True), 403, self.viewer)
        self.process(job, status="failed")
        other = self.enqueue(request)
        self.process(other)
        Report.objects.filter(pk=request["id"]).update(revision=request["revision"]+1)
        self.assertEqual(self.client.get(self.file_url(other)).status_code, 403)
