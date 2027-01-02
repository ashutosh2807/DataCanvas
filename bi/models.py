import uuid

from django.conf import settings
from django.db import models
from django.dispatch import receiver


class Report(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    name = models.CharField(max_length=120)
    source = models.JSONField()
    rules = models.JSONField(default=dict)
    data = models.JSONField()
    refreshed_at = models.DateTimeField()
    sheet = models.JSONField(default=dict)
    book = models.JSONField(default=dict)
    # Access is live policy, independent of which publication a reader opens.
    visibility = models.JSONField(default=dict)
    page = models.JSONField(default=dict)
    revision = models.PositiveIntegerField(default=1)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ("-updated_at",)


class PeriodRun(models.Model):
    """One reader's date loop. Large results live in a private SQLite file."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    report = models.ForeignKey(Report, on_delete=models.CASCADE)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    revision = models.PositiveIntegerField()
    inputs = models.JSONField()
    signature = models.CharField(max_length=64, db_index=True)
    status = models.CharField(max_length=10, default="queued", db_index=True)
    completed = models.PositiveIntegerField(default=0)
    rows = models.PositiveBigIntegerField(default=0)
    error = models.CharField(max_length=400, blank=True)
    created = models.DateTimeField(auto_now_add=True)
    updated = models.DateTimeField(auto_now=True, db_index=True)

    @property
    def path(self):
        from pathlib import Path
        return Path(settings.ETL_ARTIFACT_ROOT) / "bi-periods" / (self.pk.hex + ".sqlite3")


@receiver(models.signals.post_delete, sender=PeriodRun)
def drop_period(sender, instance, **kwargs):
    from django.db import transaction
    from .periods import discard
    transaction.on_commit(lambda: discard(instance), robust=True)


class ReportVersion(models.Model):
    report = models.ForeignKey(Report, related_name="history", on_delete=models.CASCADE)
    revision = models.PositiveIntegerField()
    name = models.CharField(max_length=120)
    snapshot = models.JSONField()
    published = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ("-revision",)
        constraints = [
            models.UniqueConstraint(fields=("report", "revision"), name="bi_report_version"),
        ]


class ReportAccess(models.Model):
    report = models.ForeignKey(Report, related_name="grants", on_delete=models.CASCADE)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.CASCADE)
    group = models.ForeignKey("auth.Group", null=True, on_delete=models.CASCADE)
    layers = models.CharField(max_length=12, default="all")
    scope = models.JSONField(default=dict)
    history = models.BooleanField(default=False)
    customize = models.BooleanField(default=False)
    download = models.BooleanField(default=False)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=("report", "user"), name="bi_recipient"),
            models.UniqueConstraint(fields=("report", "group"), name="bi_group"),
            models.CheckConstraint(condition=(
                models.Q(user__isnull=False, group__isnull=True)
                | models.Q(user__isnull=True, group__isnull=False)
            ), name="bi_single_principal"),
        ]


class PersonalView(models.Model):
    """Only edits relative to the published report. Never copy the dataset."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    grant = models.ForeignKey(ReportAccess, related_name="views", on_delete=models.CASCADE)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, null=True)
    book = models.JSONField(null=True)
    name = models.CharField(max_length=120)
    sheet_delta = models.JSONField(default=dict)
    page = models.JSONField(null=True)
    revision = models.PositiveIntegerField(default=1)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ("-updated_at",)
        constraints = [
            models.UniqueConstraint(fields=("grant", "user", "name"), name="bi_personal_name"),
        ]


class PDFExport(models.Model):
    """A private, expiring PDF job. Workbook contents stay out of the queue table."""
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    report = models.ForeignKey(Report, null=True, on_delete=models.CASCADE)
    view = models.ForeignKey(PersonalView, null=True, on_delete=models.CASCADE)
    version = models.PositiveIntegerField(null=True)
    access_key = models.CharField(max_length=64)
    name = models.CharField(max_length=120)
    status = models.CharField(max_length=10, default="queued")
    pages = models.PositiveIntegerField(default=0)
    error = models.CharField(max_length=400, blank=True)
    created = models.DateTimeField(auto_now_add=True)
    updated = models.DateTimeField(auto_now=True, db_index=True)

    class Meta:
        indexes = [models.Index(fields=["status", "created"], name="bi_pdf_queue")]

    @property
    def path(self):
        from pathlib import Path
        return Path(settings.ETL_ARTIFACT_ROOT) / "bi-pdfs" / (self.pk.hex + ".pdf")


@receiver(models.signals.post_delete, sender=PDFExport)
def drop_pdf(sender, instance, **kwargs):
    from django.db import transaction
    from .pdf_exports import discard
    # Django clears the deleted object's pk before the outer transaction commits.
    key = instance.pk
    transaction.on_commit(lambda: discard(PDFExport(pk=key)), robust=True)


from .dataset_models import Dataset, DatasetGrant, DatasetVersion  # noqa: E402,F401
