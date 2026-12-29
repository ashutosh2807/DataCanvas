"""Only definitions and access policy live in Django. Rows stay in private files."""

from pathlib import Path
import uuid

from django.conf import settings
from django.db import models, transaction
from django.db.models.signals import post_delete
from django.dispatch import receiver


class Dataset(models.Model):
    class State(models.TextChoices):
        QUEUED = "queued"
        RUNNING = "running"
        READY = "ready"
        FAILED = "failed"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    name = models.CharField(max_length=120)
    source = models.JSONField()
    joins = models.JSONField(default=list)
    rules = models.JSONField(default=dict)
    version = models.PositiveIntegerField(default=0)
    status = models.CharField(max_length=8, choices=State.choices, default=State.QUEUED, db_index=True)
    error = models.CharField(max_length=500, blank=True)
    job = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    heartbeat = models.DateTimeField(null=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ("-updated_at",)


class DatasetVersion(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    dataset = models.ForeignKey(Dataset, related_name="versions", on_delete=models.CASCADE)
    version = models.PositiveIntegerField()
    kind = models.CharField(max_length=16)
    columns = models.JSONField()
    total = models.PositiveBigIntegerField()
    # Exact input versions and row scopes at build time, for revocation checks.
    inputs = models.JSONField(default=list)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=("dataset", "version"), name="bi_dataset_version"),
        ]

    @property
    def path(self):
        return Path(settings.ETL_ARTIFACT_ROOT) / "bi" / (self.pk.hex + ".sqlite3")


@receiver(post_delete, sender=DatasetVersion)
def remove_snapshot(sender, instance, **kwargs):
    # Also covers cascading user deletions. Never unlink data on rollback.
    path = instance.path
    transaction.on_commit(lambda: path.unlink(missing_ok=True), robust=True)


class DatasetGrant(models.Model):
    dataset = models.ForeignKey(Dataset, related_name="grants", on_delete=models.CASCADE)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.CASCADE)
    group = models.ForeignKey("auth.Group", null=True, on_delete=models.CASCADE)
    column = models.CharField(max_length=256, blank=True)
    value = models.JSONField(null=True)
    reuse = models.BooleanField(default=False)
    from_version = models.PositiveIntegerField()

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=(models.Q(user__isnull=True, group__isnull=False)
                           | models.Q(user__isnull=False, group__isnull=True)),
                name="bi_dataset_one_recipient",
            ),
            models.UniqueConstraint(fields=("dataset", "user"), name="bi_dataset_user"),
            models.UniqueConstraint(fields=("dataset", "group"), name="bi_dataset_group"),
        ]
