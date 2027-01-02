from django.urls import include, path

from . import views

app_name = "bi"
urlpatterns = [
    path("print/", views.print_report, name="print"),
    path("pdfs/", views.pdf_jobs, name="pdf_jobs"),
    path("pdfs/<uuid:job_id>/", views.pdf_remove, name="pdf_remove"),
    path("pdfs/<uuid:job_id>/file/", views.pdf_file, name="pdf_file"),
    path("example/", views.example, name="example"),
    path("datasets/", include("bi.dataset_urls")),
    path("reports/<uuid:report_id>/history/", views.history, name="history"),
    path("reports/<uuid:report_id>/batch/", views.batch, name="batch"),
    path("reports/<uuid:report_id>/periods/", views.period, name="period"),
    path("reports/<uuid:report_id>/periods/<uuid:job_id>/", views.period, name="period_status"),
    path("reports/<uuid:report_id>/periods/<uuid:job_id>/data/", views.granular, name="granular"),
    path("reports/", views.reports, name="reports"),
    path("reports/<uuid:report_id>/", views.report, name="report"),
    path("reports/<uuid:report_id>/access/", views.access, name="access"),
    path("reports/<uuid:report_id>/visibility/", views.visibility, name="visibility"),
    path("reports/<uuid:report_id>/views/", views.personal, name="personal"),
    path("binds/", views.binds, name="binds"),
    path("preview/", views.preview, name="preview"),
    path("prepare/", views.prepare, name="prepare"),
    path("export/", views.export, name="export"),
]
