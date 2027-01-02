"""Report APIs. Oracle access is separate from access to a published snapshot."""

import base64
from functools import wraps
import json
from uuid import UUID

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.contrib.auth.decorators import login_required
from django.core.exceptions import PermissionDenied, RequestDataTooBig, SuspiciousFileOperation, ValidationError
from django.db import IntegrityError, transaction
from django.db.models import Q
from django.http import FileResponse, JsonResponse, HttpResponse
from django.shortcuts import render
from django.utils import timezone
from django.utils.http import content_disposition_header
from django.utils.text import get_valid_filename
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_safe

from drive.models import WorkspaceAssignment
from organization.access import can_access, can_manage, can_manage_bi_data
from organization.models import Section

from . import bindings, ingest, pdf_exports, periods, printing, reporting, report_inputs, workbook
from .models import PDFExport, PeriodRun, PersonalView, Report, ReportAccess, ReportVersion


SAMPLE = [
    ["Region", "Revenue", "Cost"],
    ["North", 124800, 92400], ["South", 108600, 73900],
    ["East", 86300, 63100], ["West", 141200, 96600],
    ["Central", 97200, 72100], ["Northeast", 69500, 48200],
]


@never_cache
@login_required
@require_safe
def workspace(request):
    if not can_access(request.user, Section.BI):
        raise PermissionDenied
    author = can_manage_bi_data(request.user)
    return render(request, "bi/index.html", {
        "section": "bi", "author": author,
        "profiles": ingest.available_profiles(request.user) if author else [],
        "bi_manager": can_manage(request.user, Section.BI),
        "can_query": can_manage(request.user, Section.FLOW),
        "sample": SAMPLE if author else [],
    })


class Conflict(Exception):
    pass


def api(*methods, author=False):
    def decorate(view):
        @never_cache
        @wraps(view)
        def handle(request, **kwargs):
            if not request.user.is_authenticated:
                return JsonResponse({"error": "Sign in to use BI Reports."}, status=401)
            if request.method not in methods:
                return JsonResponse({"error": "Unsupported action."}, status=405,
                                    headers={"Allow": ", ".join(methods)})
            try:
                if (not can_access(request.user, Section.BI)
                        or author and not can_manage_bi_data(request.user)):
                    raise PermissionDenied
                body = json.loads(request.body) if request.body else {}
                if not isinstance(body, dict):
                    raise ValidationError("Expected a report object.")
                return view(request, body, **kwargs)
            except PermissionDenied:
                return JsonResponse({"error": "You do not have access to this action."}, status=403)
            except (ReportVersion.DoesNotExist, Report.DoesNotExist, ReportAccess.DoesNotExist, PersonalView.DoesNotExist):
                return JsonResponse({"error": "This report or view is no longer available."}, status=404)
            except RequestDataTooBig:
                return JsonResponse({"error": "Reduce the report size and retry."}, status=413)
            except ValidationError as error:
                return JsonResponse({"error": " ".join(error.messages)}, status=400)
            except (ValueError, RecursionError, OverflowError):
                return JsonResponse({"error": "Invalid report data."}, status=400)
            except reporting.SnapshotChanged:
                return JsonResponse({"error": "The dataset was refreshed. Reopen the report to browse the latest rows."}, status=409)
            except Conflict:
                return JsonResponse({"error": "This report or view changed. Reopen it before saving."}, status=409)
            except IntegrityError:
                return JsonResponse({"error": "Choose a different name for this view."}, status=409)
        return handle
    return decorate


def name_of(body):
    value = body.get("name")
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 120:
        raise ValidationError("Enter a name of up to 120 characters.")
    return value.strip()


def may_share(owner, recipient):
    return can_manage(owner, Section.BI) or WorkspaceAssignment.objects.filter(
        member=recipient, supervisor=owner,
    ).exists()


def author_allowed(item):
    if item.source.get("kind") == "dataset":
        return can_access(item.owner, Section.BI)
    return can_manage_bi_data(item.owner)


def matching_report_grants(user):
    return ReportAccess.objects.filter(Q(user=user) | Q(group__in=user.groups.all()))


def report_grant(user, item, grants):
    """Direct access supersedes group grants, including during source discovery."""
    if item.owner_id == user.pk:
        if not author_allowed(item):
            raise PermissionDenied
        return None
    grant = next((candidate for candidate in grants if candidate.user_id == user.pk), None)
    if not grant:
        if not grants:
            raise ReportAccess.DoesNotExist
        if len(grants) != 1:
            raise ValidationError("Several groups grant this report. Ask the owner for a direct assignment.")
        grant = grants[0]
    if (not author_allowed(item) or not may_share(item.owner, user)
            or grant.group_id and not can_manage(item.owner, Section.BI)):
        raise PermissionDenied
    return grant


def authorized(user, report_id):
    item = Report.objects.select_related("owner").get(pk=report_id)
    return item, report_grant(user, item, matching_report_grants(user).filter(report=item))


def describe(item):
    return {"id": item.pk, "name": item.name, "revision": item.revision, "updated": item.updated_at}


def detail(item, grant=None, personal_view=None, *, viewer=None, revision=None, resolved=None,
           printing_pdf=False, windows=None, snapshot_tag=None, inputs=None, apply=False, daily=False):
    viewer = viewer or item.owner
    hidden = bindings.hidden(item, viewer)
    if revision:
        live = bindings.catalog(item.data, item.book)
        reporting.load_version(item, revision, grant)
        if hidden and (not hidden <= bindings.catalog(item.data, item.book).keys() or
                       not hidden <= live.keys()):
            raise PermissionDenied
    state = report_inputs.resolve(item, viewer, inputs or {}, apply=apply, historical=bool(revision), daily=daily)
    scope = grant.scope if grant else None
    if scope:
        reporting.restrict_rows(item, scope)
    layers = grant.layers if grant else "all"
    result = {
        **describe(item), **state, "owner": item.owner.username, "mine": grant is None,
        "data": item.data, "refreshed": item.refreshed_at, "sheet": item.sheet, "page": item.page,
        "customize": grant is None or grant.customize, "download": grant is None or grant.download,
        "layers": layers, "views": [], "history": grant is None or grant.history, "past": revision,
    }
    book = item.book
    if grant is None:
        result.update(source=item.source, rules=item.rules)
    elif grant.customize:
        result["views"] = [describe(v) for v in grant.views.filter(user=viewer).only("id", "name", "revision", "updated_at")]
        if personal_view:
            result["view"] = describe(personal_view)
            sheet = workbook.overlay(item.sheet, personal_view.sheet_delta)
            try:
                workbook.validate_sheet(sheet, item.data)
            except ValidationError:
                result["warning"] = "The refreshed data exceeds this view’s workbook size. Showing the original sheet."
            else:
                result["sheet"] = sheet
            if personal_view.page is not None:
                result["page"] = personal_view.page
            if personal_view.book is not None:
                book = personal_view.book
    result["book"] = resolved if resolved is not None else reporting.resolve_book(
        item, book, viewer, scope, personal=bool(personal_view), windows=windows, first_sheet=result["sheet"],
        parameter_values=state["parameterValues"], hidden=hidden,
    )
    result["snapshotTag"] = reporting.snapshot_tag(item, result["book"], scope)
    if snapshot_tag is not None and result["snapshotTag"] != snapshot_tag:
        raise reporting.SnapshotChanged
    if grant and (scope or any(b.get("restricted") or "error" in b and not b.get("_hidden")
                               for b in reporting.blocks(result["book"]))):
        reporting.restrict_edits(result)
    result["batches"] = reporting.batch_info(result, not grant, layers == "page")
    bindings.redact(result, item, hidden)
    bindings.link(result["page"], result["data"], result["book"])
    if printing_pdf:
        return result
    if layers == "sheet":
        result.pop("page")
    if layers == "page":
        for key in ("sheet", "book", "data", "page"):
            result.pop(key)
    return JsonResponse(result)


def check_revision(body, instance, key="revision"):
    if type(body.get(key)) is not int or body[key] != instance.revision:
        raise Conflict


def apply_data(item, body):
    if body.get("source") == {"kind": "dataset"} and item._state.adding:
        item.source = {"kind": "dataset"}
        item.data = [[""]]
        item.refreshed_at = timezone.now()
        return
    if "raw" not in body:
        if item._state.adding:
            raise ValidationError("Run a query or open the example before saving.")
        return
    if not can_manage_bi_data(item.owner):
        raise PermissionDenied
    source = body.get("source")
    if source == {"kind": "sample"}:
        raw = SAMPLE
    else:
        if not isinstance(source, dict) or source.get("kind") != "oracle":
            raise ValidationError("Choose a query source.")
        ingest.validate_source(source)
        if source.get("profile") not in [p["id"] for p in ingest.available_profiles(item.owner)]:
            raise PermissionDenied
        raw = body["raw"]
    item.rules = body.get("rules", {})
    workbook.check_size(item.rules, 256 * 1024)
    item.data = ingest.clean(raw, item.rules)
    item.source = source
    item.refreshed_at = timezone.now()


def commit_revision(item, resolved):
    with transaction.atomic():
        if not item._state.adding:
            stored = Report.objects.select_for_update().only("revision", "visibility").get(pk=item.pk)
            if stored.revision != item.revision:
                raise Conflict
            # Access rules can change independently of the document revision.
            item.visibility = stored.visibility
            item.revision += 1
        item.save()
        reporting.record_version(item, resolved)
    return detail(item, resolved=resolved)


def publish(item, body):
    item.name = name_of(body)
    definitions = body.get("parameters", item.source.get("parameters", []) if item.source else [])
    apply_data(item, body)
    item.sheet, item.page = workbook.layout(body, item.data)
    printing.template(item.page.get("print", {}))
    item.book = reporting.validated_book(body.get("book", {}), item.data)
    if item.source.get("kind") == "dataset" and not item.book:
        raise ValidationError("Choose a dataset for this report.")
    report_inputs.publish_inputs(item, definitions)
    resolved = reporting.resolve_book(item, item.book, item.owner, saving=True)
    bindings.link(item.page, item.data, resolved, strict=True)
    return commit_revision(item, resolved)


@api("POST", author=True)
def example(request, body):
    """A new private copy on explicit request. Never reuse the user's own data."""
    from .example import daily_report, treasury_report
    from .models import DatasetVersion

    created = []
    try:
        with transaction.atomic():
            factory = daily_report if body.get("example") == "daily" else treasury_report
            payload = factory(request.user, created)
            return publish(Report(owner=request.user), payload)
    except Exception:
        # SQLite snapshots are outside the application DB transaction.
        for version in created:
            if not DatasetVersion.objects.filter(pk=version.pk).exists():
                version.path.unlink(missing_ok=True)
        raise


@api("GET", "POST")
def reports(request, body):
    user = request.user
    author = can_manage_bi_data(user)
    if request.method == "POST":
        if not author and body.get("source") != {"kind": "dataset"}:
            raise PermissionDenied
        return publish(Report(owner=user), body)
    items = Report.objects.filter(
        Q(owner=user) | Q(grants__user=user) | Q(grants__group__in=user.groups.all())
    ).select_related("owner").defer("data", "sheet", "book", "page", "rules").distinct()
    allowed, rows = {}, []
    for item in items:
        key = (item.owner_id, item.source.get("kind"))
        if key not in allowed:
            allowed[key] = author_allowed(item) and (item.owner_id == user.pk or may_share(item.owner, user))
        if allowed[key]:
            rows.append({**describe(item), "mine": item.owner_id == user.pk, "owner": item.owner.username})
    return JsonResponse({"reports": rows})


@api("GET", "POST", "DELETE")
def report(request, body, report_id):
    item, grant = authorized(request.user, report_id)
    if request.method == "GET":
        view = None
        revision = int(request.GET.get("version") or 0) or None
        if view_id := request.GET.get("view"):
            if not grant or not grant.customize or revision:
                raise PermissionDenied
            view = grant.views.get(pk=UUID(view_id), user=request.user)
        return detail(item, grant, view, viewer=request.user, revision=revision)
    if grant:
        raise PermissionDenied
    check_revision(body, item)
    if request.method == "DELETE":
        with transaction.atomic():
            check_revision(body, Report.objects.get(pk=item.pk))
            item.delete()
        return JsonResponse({"deleted": True})
    return publish(item, body)


@api("POST")
def batch(request, body, report_id):
    item, grant = authorized(request.user, report_id)
    check_revision(body, item)
    revision = body.get("version")
    if revision is not None and (type(revision) is not int or revision < 1):
        raise ValidationError("Choose a saved report version.")
    view = None
    if body.get("view"):
        if not grant or not grant.customize or revision:
            raise PermissionDenied
        view = grant.views.get(pk=UUID(str(body["view"])), user=request.user)
        check_revision(body, view, "viewRevision")
    apply = body.get("applyParameters") is True
    return detail(item, grant, view, viewer=request.user, revision=revision,
                  windows=None if apply else body.get("windows"), inputs=body, apply=apply,
                  snapshot_tag=body.get("snapshotTag"))


@api("GET", "POST")
def history(request, body, report_id):
    item, grant = authorized(request.user, report_id)
    if grant and not grant.history:
        raise PermissionDenied
    if request.method == "GET":
        return JsonResponse({"versions": list(item.history.values("revision", "name", "published"))})
    if grant:
        raise PermissionDenied
    check_revision(body, item)
    if type(body.get("version")) is not int:
        raise ValidationError("Choose a saved version.")
    reporting.load_version(item, body["version"], None)
    if body.get("copy") is True:
        item = Report(owner=request.user, name=name_of(body), source=item.source, rules=item.rules,
                      refreshed_at=item.refreshed_at, data=item.data, sheet=item.sheet, book=item.book, page=item.page)
    resolved = reporting.resolve_book(item, item.book, request.user, saving=True)
    return commit_revision(item, resolved)


@api("POST", "DELETE")
def personal(request, body, report_id):
    item, grant = authorized(request.user, report_id)
    if not grant or not grant.customize or grant.layers == "page":
        raise PermissionDenied
    check_revision(body, item)
    view = PersonalView(grant=grant, user=request.user)
    if body.get("id"):
        view = grant.views.get(pk=UUID(str(body["id"])), user=request.user)
        check_revision(body, view, "viewRevision")
        view.revision += 1
    if request.method == "DELETE":
        if view._state.adding:
            raise ValidationError("Select a personal view.")
        view.delete()
        return detail(item, grant, viewer=request.user)
    view.name = name_of(body)
    sheet, page = workbook.layout(body, item.data)
    printing.template(page.get("print", {}))
    view.sheet_delta = workbook.changes(item.sheet, sheet)
    view.page = None if page == item.page or grant.layers == "sheet" else page
    book = reporting.validated_book(body.get("book", item.book), item.data)
    view.book = None if book == item.book else book
    resolved = reporting.resolve_book(item, book, request.user, grant.scope, personal=True, saving=True, first_sheet=sheet,
                                      hidden=bindings.hidden(item, request.user))
    with transaction.atomic():
        check_revision(body, Report.objects.get(pk=item.pk))
        if not view._state.adding:
            check_revision(body, grant.views.get(pk=view.pk), "viewRevision")
        view.save()
    return detail(item, grant, view, viewer=request.user, resolved=resolved)


@api("GET", "POST", "DELETE")
@transaction.atomic
def access(request, body, report_id):
    if not can_manage_bi_data(request.user) and not Report.objects.filter(
        pk=report_id, owner=request.user, source__kind="dataset"
    ).exists():
        raise PermissionDenied
    item = Report.objects.get(owner=request.user, pk=report_id)
    if request.method != "GET":
        username = body.get("username")
        if not isinstance(username, str) or not username.strip():
            raise ValidationError("Enter a workspace username or group name.")
        name = username.strip()
        group = body.get("group") is True
        if group and not can_manage(request.user, Section.BI):
            raise PermissionDenied
        if request.method == "DELETE":
            target = {"group__name": name} if group else {"user__username": name}
            item.grants.filter(**target).delete()
        else:
            if group:
                recipient = Group.objects.filter(name=name).first()
                if not recipient:
                    raise ValidationError("Choose an existing workspace group.")
                target = {"group": recipient}
            else:
                recipient = get_user_model().objects.filter(username=name, is_active=True).first()
                if (not recipient or recipient == request.user or not can_access(recipient, Section.BI)
                        or not may_share(request.user, recipient)):
                    raise ValidationError("Choose an active BI member you manage.")
                target = {"user": recipient}
            layers = body.get("layers", "all")
            scope = body.get("scope", {})
            if layers not in ("all", "sheet", "page") or not isinstance(scope, dict):
                raise ValidationError("Choose a layer and a valid record restriction.")
            if scope and (set(scope) != {"column", "value"}
                          or any(not isinstance(s, str) or not 1 <= len(s) <= 256 for s in scope.values())
                          or item.source.get("kind") != "dataset" and scope["column"] not in item.data[0]):
                raise ValidationError("Enter a column and an exact value for the restriction.")
            ReportAccess.objects.update_or_create(report=item, **target, defaults={
                "customize": body.get("customize") is True and layers != "page",
                "download": body.get("download") is True, "history": body.get("history") is True,
                "layers": layers, "scope": scope,
            })
    return JsonResponse({**({"visibility": visibility_list(item)} if item.visibility else {}), "grants": [
        {"username": grant.user.username if grant.user_id else grant.group.name,
         "group": bool(grant.group_id), "layers": grant.layers, "scope": grant.scope, "history": grant.history,
         "customize": grant.customize, "download": grant.download}
        for grant in item.grants.select_related("user", "group").order_by("user__username", "group__name")
    ]})


def visibility_list(item):
    members = get_user_model().objects.in_bulk({pk for rule in item.visibility.values() for pk in rule["users"]})
    return {key: {"mode": rule["mode"], "users": [members[u].username for u in rule["users"] if u in members]}
            for key, rule in item.visibility.items()}


@api("POST")
@transaction.atomic
def visibility(request, body, report_id):
    item = Report.objects.select_for_update().get(owner=request.user, pk=report_id)
    check_revision(body, item)
    if not author_allowed(item):
        raise PermissionDenied
    key, mode = body.get("bindingId"), body.get("mode")
    if (not isinstance(key, str) or key not in bindings.catalog(item.data, item.book)
            or mode not in ("all", "only", "except")):
        raise ValidationError("Choose a saved workbook item and its audience.")
    if mode == "all":
        item.visibility.pop(key, None)
    else:
        names = body.get("users")
        if (not isinstance(names, list) or not 1 <= len(names) <= 100
                or not all(isinstance(n, str) and n for n in names)):
            raise ValidationError("Enter up to 100 workspace usernames.")
        users = list(get_user_model().objects.filter(username__in=names, is_active=True))
        if (len(users) != len(set(names)) or any(u.pk == request.user.pk or not may_share(request.user, u)
                                                or not can_access(u, Section.BI) for u in users)):
            raise ValidationError("Choose active BI members you manage.")
        rule = {"mode": mode, "users": [u.pk for u in users]}
        if key != "primary":
            resolved = reporting.resolve_book(item, item.book, request.user)
            ref = bindings.catalog(item.data, resolved)[key]
            if ref.get("range"):
                top, left, bottom, right = bindings.rect(ref)
                rule.update(width=right-left, height=bottom-top)
        item.visibility[key] = rule
    item.save(update_fields=["visibility"])
    return JsonResponse({"visibility": visibility_list(item)})


@api("POST", author=True)
def binds(request, body):
    sql = body.get("sql")
    if not isinstance(sql, str):
        raise ValidationError("Enter a SELECT statement.")
    return JsonResponse({"names": ingest.detect_binds(sql)})


@api("POST", author=True)
def preview(request, body):
    return JsonResponse({"raw": ingest.query(request.user, body.get("source"))})


@api("POST", author=True)
def prepare(request, body):
    raw = ingest.normalize(body.get("raw"))
    return JsonResponse({"data": ingest.clean(raw, body.get("rules", {}))})


@api("POST")
def export(request, body):
    if body.get("id"):
        item, grant = authorized(request.user, UUID(str(body["id"])))
        if grant and (not grant.download or grant.layers == "page" and body.get("format") not in ("pdf", "jpeg")
                      or grant.layers == "sheet" and body.get("format") in ("pdf", "jpeg")):
            raise PermissionDenied
        check_revision(body, item)
    elif not can_manage_bi_data(request.user):
        raise PermissionDenied
    if body.get("format") in ("jpeg", "pdf"):
        return JsonResponse({"permitted": True})
    try:
        name = get_valid_filename(name_of(body).replace("/", "-").replace("\\", "-"))
    except SuspiciousFileOperation:
        name = "Report"
    mode = body.get("excelMode", "values")
    if mode not in ("formulas", "values") or body.get("format", "xlsx") != "xlsx":
        raise ValidationError("Choose Excel with formulas or values only.")
    if mode == "formulas":
        name += "-formulas"
    result = workbook.excel(body.get("values"), body.get("styles", {}), body.get("sheets"),
                            with_formulas=mode == "formulas")
    response = HttpResponse(result, content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    response["Content-Disposition"] = content_disposition_header(True, name + ".xlsx")
    return response


@api("POST", "GET", "DELETE")
def period(request, body, report_id, job_id=None):
    item, grant = authorized(request.user, report_id)
    cached = False
    if request.method == "POST" and not job_id:
        check_revision(body, item)
        if body.get("view") or body.get("version"):
            raise ValidationError("Open the current published report to run a period.")
        job, cached = periods.enqueue(item, request.user, grant, body)
    elif request.method == "DELETE" and job_id:
        PeriodRun.objects.filter(pk=job_id, report=item, user=request.user,
                                 status__in=["queued","running"]).update(status="cancelled", updated=timezone.now())
        return JsonResponse({"status": "cancelled"})
    elif request.method == "GET" and job_id:
        job = periods.fetch(item, request.user, grant, job_id, ready=False)
    else:
        raise ValidationError("Choose a period run.")
    result = {"id": job.pk, "status": job.status, "days": job.inputs["days"], "completed": job.completed,
              "rows": job.rows, "error": job.error, "cached": cached}
    if job.status == "ready":
        result["windows"] = periods.read(job, meta=True)
    return JsonResponse(result)


@api("GET")
def granular(request, body, report_id, job_id):
    item, grant = authorized(request.user, report_id)
    if grant and not grant.download:
        raise PermissionDenied
    job = periods.fetch(item, request.user, grant, job_id)
    try:
        file = job.path.with_suffix(".xlsx").open("rb")
    except OSError:
        raise ValidationError("Run the period again to download the data.") from None
    return FileResponse(file, as_attachment=True, filename=f"Daily rows {job.inputs['from']} to {job.inputs['to']}.xlsx")


def pdf_status(job):
    return {"id": job.pk, "name": job.name, "status": job.status, "pages": job.pages,
            "error": job.error, "created": job.created, "expires": job.updated + pdf_exports.TTL}


def available_pdfs(user):
    return PDFExport.objects.filter(user=user).filter(
        Q(status="running") | Q(updated__gte=timezone.now()-pdf_exports.TTL))


@api("GET")
def pdf_jobs(request, body):
    jobs = available_pdfs(request.user).order_by("-created")
    return JsonResponse({"jobs": [pdf_status(job) for job in jobs[:50]]})


@api("DELETE")
def pdf_remove(request, body, job_id):
    removed, _ = available_pdfs(request.user).filter(pk=job_id).delete()
    if not removed:
        return JsonResponse({"error": "The PDF is no longer available."}, status=404)
    return JsonResponse({"removed": True})


@api("GET")
def pdf_file(request, body, job_id):
    job = available_pdfs(request.user).filter(pk=job_id, status="ready").first()
    if not job:
        return JsonResponse({"error": "The PDF is unavailable or expired."}, status=404)
    pdf_exports.verify(job, request.user)
    try:
        file = job.path.open("rb")
    except OSError:
        raise ValidationError("The PDF file is missing. Export the report again.") from None
    return FileResponse(file, as_attachment=True, filename=job.name+".pdf", content_type="application/pdf")


@api("POST")
def print_report(request, body):
    """Preview and download use one layout and the same permission checks."""
    fmt = body.get("format", "preview")
    if fmt not in ("preview", "pdf", "jpeg"):
        raise ValidationError("Choose a supported report format.")
    draft = body.get("draft")
    combined = None
    item = grant = view = None
    if body.get("version") is not None and (type(body["version"]) is not int
            or body["version"] < 1 or body.get("view")):
        raise ValidationError("Choose a saved report version.")
    if "page" in body and (type(body["page"]) is not int or body["page"] < 1):
        raise ValidationError("Choose an available report page.")
    if body.get("id"):
        item, grant = authorized(request.user, UUID(str(body["id"])))
        check_revision(body, item)
        if grant and (grant.layers == "sheet" or fmt != "preview" and not grant.download):
            raise PermissionDenied
        view = None
        if body.get("view"):
            if not grant or not grant.customize:
                raise PermissionDenied
            view = grant.views.get(pk=UUID(str(body["view"])), user=request.user)
        if draft and grant and not view:
            raise PermissionDenied
        if body.get("period"):
            if draft or view or body.get("version"):
                raise ValidationError("Use the current publication for a period.")
            job = periods.fetch(item, request.user, grant, body["period"])
            config, combined = periods.read(job, body.get("window", 1))
            matrices, options, name = config["matrices"], config["layout"], item.name
            limited = config["windows"] > 1
            result = {"parameters": config["definitions"], "parameterLabels": config["labels"]}
            options["periodRange"] = [job.inputs["from"], job.inputs["to"]]
        elif not draft:
            if view and (body.get("windows") or "viewRevision" in body):
                check_revision(body, view, "viewRevision")
            result = detail(item, grant, view, viewer=request.user, revision=body.get("version"),
                            printing_pdf=True, windows=body.get("windows"), snapshot_tag=body.get("snapshotTag"),
                            inputs=body)
            matrices = reporting.matrices(result)
            limited = any(block["total"] > len(block["data"]) - 1 for block in reporting.blocks(result["book"]))
            name, options = result["name"], result["page"].get("print", {})
    elif not draft:
        raise ValidationError("Open a report first.")
    if draft:
        if not isinstance(draft, dict):
            raise ValidationError("Invalid report draft.")
        name = name_of(draft)
        options = draft.get("print", {})
        limited = draft.get("limited") is True
        matrices = draft.get("matrices")
        if not isinstance(matrices, list) or not 1 <= len(matrices) <= 12:
            raise ValidationError("Choose a worksheet.")
        for matrix in matrices:
            if not isinstance(matrix, list) or not matrix or not isinstance(matrix[0], list):
                raise ValidationError("Choose a sheet with data.")
            workbook.check_shape(len(matrix), len(matrix[0]))
            for row in matrix:
                if not isinstance(row, list) or len(row) != len(matrix[0]):
                    raise ValidationError("Check the worksheet columns.")
                for cell in row:
                    workbook.check_value(cell)
    labels = draft.get("parameterLabels", {}) if draft else result["parameterLabels"]
    if (not isinstance(labels, dict) or len(labels)>64 or
            any(len(k)>128 or not isinstance(v, str) or len(v)>4000 for k,v in labels.items())):
        raise ValidationError("Check the report parameter labels.")
    from .expressions import names
    from . import cell_refs
    if draft:
        references = draft
    elif body.get("period"):
        references = config.get("references", {})
    else:
        references = cell_refs.sources(result["book"])
    definitions = draft.get("parameters", []) if draft else result["parameters"]
    if not isinstance(definitions, list) or len(definitions) > 64:
        raise ValidationError("Check the report parameters.")
    labels = names(labels, definitions)
    labels.setdefault("generated_by", request.user.get_username())
    labels.setdefault("generated_time", timezone.localtime().strftime("%I:%M:%S %p"))
    links = []
    # Collect chart hit targets from the same permission-filtered page as the image.
    # Many charts can exceed proxy header limits, so send them in the response body.
    chart_points = [] if fmt == "preview" and body.get("interactive") is True else None
    cell_bounds = {} if draft and fmt == "preview" and options.get("layout") == "design" else None
    layout_info = {} if cell_bounds is not None and chart_points is not None and options.get("autoAdjust") else None
    inputs = dict(limited=limited, parameters=labels, tables=combined,
                  references={k: references[k] for k in ("sheetNames", "datasetRefs") if k in references})
    try:
        # A known large preview can skip inline rendering entirely. If the
        # layout changed, stop at the threshold instead of trusting the browser.
        if fmt == "pdf" and body.get("background") is True:
            raise pdf_exports.BackgroundRequired
        content, pages = printing.render(name, matrices, options, **inputs, links=links, cell_bounds=cell_bounds,
                                         preview_page=None if fmt == "pdf" else body.get("page", 1),
                                         chart_points=chart_points, layout_info=layout_info,
                                         progress=pdf_exports.inline_page if fmt == "pdf" else None)
    except pdf_exports.BackgroundRequired:
        job = pdf_exports.enqueue(request.user, item, grant, view, body.get("version"), name, matrices, options, inputs)
        return JsonResponse(pdf_status(job), status=202)
    mime = {"pdf": "application/pdf", "jpeg": "image/jpeg", "preview": "image/png"}[fmt]
    if fmt != "pdf":
        content = printing.raster(content, 1, fmt == "jpeg")
    if chart_points or layout_info is not None:
        payload = {"png": base64.b64encode(content).decode("ascii"), "points": chart_points}
        if layout_info is not None:
            payload.update(frames=layout_info, cells=cell_bounds)
        response = JsonResponse(payload, json_dumps_params={"separators": (",", ":")})
    else:
        response = HttpResponse(content, content_type=mime)
    response["X-Page-Count"] = str(pages)
    if fmt == "preview" and pages > pdf_exports.INLINE_PAGES:
        response["X-PDF-Background"] = "1"
    if fmt == "preview" and links:
        response["X-Report-Links"] = json.dumps(links, separators=(",", ":"))
    if cell_bounds and layout_info is None:
        geometry = json.dumps(cell_bounds, separators=(",", ":"))
        if len(geometry) <= 4096:
            response["X-Report-Cells"] = geometry
    if fmt != "preview":
        response["Content-Disposition"] = content_disposition_header(True, name + "." + fmt)
    return response
