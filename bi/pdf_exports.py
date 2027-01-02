"""Private, short-lived report exports processed by run_etl_worker."""
from datetime import date, timedelta
import json
import logging
from time import monotonic

from django.contrib.auth import get_user_model
from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.utils import timezone
from django.utils.crypto import salted_hmac

from organization.access import can_access
from organization.models import Section

from . import bindings, datasets, periods, printing, reporting
from .models import PDFExport

logger = logging.getLogger(__name__)
TTL = timedelta(hours=6)
INLINE_PAGES = 50
ACTIVE = ("queued", "running")


class BackgroundRequired(Exception):
    """The document grew beyond the inline budget before the PDF was saved."""


class Cancelled(Exception):
    pass


def inline_page(page):
    if page > INLINE_PAGES:
        raise BackgroundRequired


def access_key(user, item, grant, view, version):
    """Bind output to the same publication, row policies and dataset permissions."""
    if not user.is_active or not can_access(user, Section.BI):
        raise PermissionDenied
    if not item:  # Local unsaved workbook
        return ""
    if grant and (grant.layers == "sheet" or not grant.download or view and not grant.customize
                  or version and not grant.history):
        raise PermissionDenied
    hidden = bindings.hidden(item, user)
    rights = [grant.pk, grant.scope, grant.layers, grant.history, grant.customize] if grant else None
    book = view.book if view and view.book is not None else item.book
    published = list(reporting.blocks(item.book))
    stamps = []
    for i, block in enumerate(reporting.blocks(book)):
        if block.get("bindingId", f"linked-{i}") in hidden:
            continue
        principal = user if view and block not in published else item.owner
        _, snap, owner, _, reader = datasets._resolve(principal, block, reuse=True, viewer=user)
        stamps.append([str(snap.pk), owner, reader])
    state = [str(item.pk), item.revision, user.pk, rights, sorted(hidden), stamps, version,
             [str(view.pk), view.revision] if view else None]
    return salted_hmac("bi.pdf", json.dumps(state, sort_keys=True), algorithm="sha256").hexdigest()


def verify(job, user):
    from .views import authorized
    if job.user_id != user.pk:
        raise PermissionDenied
    item = grant = view = None
    if job.report_id:
        item, grant = authorized(user, job.report_id)
        if job.view_id:
            if not grant:
                raise PermissionDenied
            view = grant.views.get(pk=job.view_id, user=user)
        if job.version:
            reporting.load_version(item, job.version, grant)
    if access_key(user, item, grant, view, job.version) != job.access_key:
        raise PermissionDenied


def discard(job, *, source_only=False):
    paths = [job.path.with_suffix(".json")]
    if not source_only:
        paths.extend([job.path, job.path.with_suffix(".part")])
    for path in paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            logger.warning("Could not remove BI export file for %s", job.pk)


def period_specs(layout):
    # The renderer keys date-range rows by Python object identity. Rebuild
    # those keys only after deserializing the same ordered layout in the worker.
    return [*periods.tables(layout), *periods.daily_charts(layout)]


def enqueue(user, item, grant, view, version, name, matrices, layout, options):
    if PDFExport.objects.filter(user=user, status__in=ACTIVE).count() >= 3:
        raise ValidationError("Finish or cancel an active PDF export before starting another.")
    printing.template(layout)
    job = PDFExport(user=user, report=item, view=view, version=version, name=name,
                    access_key=access_key(user, item, grant, view, version))
    # Freeze already-filtered data, including live parameters and edits that
    # exist only in this tab. Never run Oracle SQL again for a PDF.
    options = dict(options)
    options["date"] = timezone.localdate().isoformat()
    combined = options.pop("tables")
    if combined is not None:
        options["tables"] = [combined[id(spec)] for spec in period_specs(layout)]
    try:
        job.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with job.path.with_suffix(".json").open("x", encoding="utf-8") as file:
            json.dump([matrices, layout, options], file, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        job.save(force_insert=True)
    except OSError:
        discard(job)
        raise ValidationError("Could not store the export. Check available space and worker storage.") from None
    except Exception:
        discard(job)
        raise
    return job


def claim():
    pending = PDFExport.objects.filter(status="queued")
    key = pending.order_by("created").values_list("pk", flat=True).first()
    if key and pending.filter(pk=key).update(status="running", updated=timezone.now()):
        return key


def process(key):
    running = PDFExport.objects.filter(pk=key, status="running")
    job = running.first()
    if not job:
        return
    ready = False
    last = None

    def progress(page):
        nonlocal last
        now = monotonic()
        if last is None or now - last >= 0.5:
            if not running.update(pages=page-1, updated=timezone.now()):
                raise Cancelled
            last = now

    try:
        verify(job, get_user_model().objects.get(pk=job.user_id))
        with job.path.with_suffix(".json").open(encoding="utf-8") as file:
            matrices, layout, options = json.load(file)
        options["date"] = date.fromisoformat(options["date"])
        if "tables" in options:
            options["tables"] = {id(spec): rows for spec, rows in
                                 zip(period_specs(layout), options["tables"], strict=True)}
        part = job.path.with_suffix(".part")
        _, pages = printing.render(job.name, matrices, layout, **options, output_path=part, progress=progress)
        verify(job, get_user_model().objects.get(pk=job.user_id))
        part.replace(job.path)
        ready = bool(running.update(status="ready", pages=pages, updated=timezone.now()))
    except Cancelled:
        pass
    except ValidationError as error:
        running.update(status="failed", error=" ".join(error.messages)[:400], updated=timezone.now())
    except (PermissionDenied, ObjectDoesNotExist):
        running.update(status="failed", error="Report or data access changed. Reopen the report.", updated=timezone.now())
    except Exception:
        logger.exception("BI PDF export %s failed", key)
        running.update(status="failed", error="PDF generation failed. Check the worker log.", updated=timezone.now())
    finally:
        discard(job, source_only=ready)


def maintenance(active, now):
    running = PDFExport.objects.filter(status="running")
    running.filter(pk__in=active).update(updated=now)
    for job in running.filter(updated__lt=now-timedelta(minutes=5)):
        if running.filter(pk=job.pk, updated=job.updated).update(
                status="failed", error="The worker stopped. Export this report again.", updated=now):
            discard(job)
    PDFExport.objects.exclude(status="running").filter(updated__lt=now-TTL).delete()
