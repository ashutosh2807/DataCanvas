"""HTTP boundary for the BI dataset library and paged queries."""

from functools import wraps
import re

from django.core.exceptions import ObjectDoesNotExist, PermissionDenied, ValidationError
from django.db.models import Prefetch, Q
from django.http import JsonResponse

from organization.access import can_manage_bi_data

from . import bindings, datasets, ingest, reporting
from .models import Report, ReportAccess
from .views import api, matching_report_grants, report_grant


def dataset_api(*methods, author=False):
    """Use the same BI authentication, JSON parsing and cache policy as reports."""
    def decorate(view):
        @api(*methods, author=author)
        @wraps(view)
        def handle(request, body, **kwargs):
            try:
                return JsonResponse(view(request, body, **kwargs))
            except ObjectDoesNotExist:
                return JsonResponse({"error": "This dataset is no longer available."}, status=404)
        return handle
    return decorate


def _source(user, body):
    source = body.get("source")
    if not isinstance(source, dict):
        raise ValidationError("Choose a dataset source.")
    if source.get("kind") == "dataset":
        return source
    if not can_manage_bi_data(user):
        raise PermissionDenied
    if source.get("kind") == "matrix":
        # Keep saved headings aligned with the editor and worker after a
        # spreadsheet paste with blank, duplicated or padded header cells.
        data = source.get("data")
        if isinstance(data, list) and data:
            data[0] = ingest.normalize([data[0]])[0]
        return source
    if source.get("kind") == "object":
        name = source.get("object")
        parts = name.strip().split(".") if isinstance(name, str) else []
        if len(parts) not in (1, 2) or not all(
            re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_$#]{0,127}", part) for part in parts
        ):
            raise ValidationError("Enter a table or view name such as SALES or FINANCE.SALES.")
        identifier = ".".join(f'"{part.upper()}"' for part in parts)
        source = {"kind": "oracle", "sql": f"SELECT * FROM {identifier}", "profile": source.get("profile")}
    if source.get("kind") != "oracle":
        raise ValidationError("Choose an available dataset source.")
    if source.get("profile") not in [p["id"] for p in ingest.available_profiles(user)]:
        raise PermissionDenied
    return source


def _attach_reports(user, items):
    """Attach only visible workbook links to independently reusable sources.

    A report is a discovery aid, never a substitute for source permissions.
    Selecting a link sends only a dataset ID to the existing authorized read,
    join and refresh paths. Never disclose query text, cells or bind values.
    """
    reusable = {item["id"]: item for item in items if item["reuse"] and item["version"]}
    if not reusable:
        return
    grants = matching_report_grants(user)
    reports = (
        Report.objects.filter(Q(owner=user) | Q(pk__in=grants.values("report_id")))
        .select_related("owner").defer("data", "sheet", "page", "rules")
        .prefetch_related(Prefetch("grants", queryset=grants, to_attr="applicable_grants"))
    )
    # Stream definitions in small batches. Do not load the report's data or
    # resolve its formulas just to discover which datasets the workbook uses.
    for report in reports.iterator(chunk_size=8):
        hidden = bindings.hidden(report, user)
        ids = {block["id"] for i, block in enumerate(reporting.blocks(report.book))
               if block.get("bindingId", f"linked-{i}") not in hidden} & reusable.keys()
        if not ids:
            continue
        try:
            grant = report_grant(user, report, report.applicable_grants)
        except (PermissionDenied, ReportAccess.DoesNotExist, ValidationError):
            continue
        if grant and grant.layers == "page":
            continue
        link = {"id": str(report.pk), "name": report.name, "owner": report.owner.username}
        for key in ids:
            reusable[key].setdefault("reports", []).append(link)


@dataset_api("GET", "POST")
def library(request, body):
    if request.method == "GET":
        items = datasets.list_datasets(request.user)
        _attach_reports(request.user, items)
        return {"datasets": items}
    body["source"] = _source(request.user, body)
    return datasets.create_dataset(request.user, body)


@dataset_api("GET", "POST", "DELETE")
def dataset(request, body, dataset_id):
    if request.method == "GET":
        return datasets.get_dataset(request.user, dataset_id)
    if request.method == "DELETE":
        datasets.delete_dataset(request.user, dataset_id)
        return {"deleted": True}
    body["source"] = _source(request.user, body)
    return datasets.update_dataset(request.user, dataset_id, body)


@dataset_api("POST")
def refresh(request, body, dataset_id):
    return datasets.refresh_dataset(request.user, dataset_id)


@dataset_api("GET", "POST", "DELETE")
def access(request, body, dataset_id):
    grant = None if request.method == "GET" else body
    return {"grants": datasets.dataset_grants(request.user, dataset_id, grant, delete=request.method == "DELETE")}


@dataset_api("POST")
def read(request, body):
    # A member may be able to preview more rows than they can reuse. Workbook
    # previews opt into the same narrower scope as published reports.
    return datasets.read_dataset(request.user, body, reuse=body.get("reuse") is True)


@dataset_api("POST", author=True)
def columns(request, body):
    """Resolve uncleaned headings before configuring joins, filters and calculations."""
    source = _source(request.user, body)
    if source["kind"] == "matrix":
        return {"columns": ingest.normalize(source.get("data"))[0]}
    if source["kind"] != "oracle":
        raise ValidationError("Choose a reporting connection.")
    # Validate the original statement separately before wrapping it. The regular
    # read-only report path checks the wrapper and enforces the timeout as well.
    sql, _ = ingest.validate_source(source)
    query = dict(source, sql=f"SELECT * FROM (\n{sql}\n) WHERE 1 = 0")
    return {"columns": ingest.query(request.user, query)[0]}
