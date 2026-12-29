"""Resolve a published report's typed inputs without changing the publication."""
import json
from secrets import token_hex
import zlib

from django.core.cache import cache
from django.core.exceptions import ValidationError
from django.utils.crypto import salted_hmac

from . import ingest, parameters


def publish_inputs(item, definitions):
    """Store mappings with the versioned source. The supplied data must match the defaults."""
    source = {**item.source, "parameters": definitions}
    specs = parameters.validate(source, item.data[0], item.book)
    if not specs:
        item.source.pop("parameters", None)
        return
    source["parameters"] = specs
    if any(not spec.get("column") for spec in specs):
        bound = parameters.bound_source(source, specs, parameters.resolve(specs))
        if ingest.validate_source(source) != ingest.validate_source(bound):
            raise ValidationError("Run the SQL with the new default values before saving.")
        source = bound
    item.source = source


def _key(item, viewer, values, token):
    identity = [str(item.pk), item.revision, str(viewer.pk), values, token]
    return "bi-run-" + salted_hmac(
        "bi.parameter.run", json.dumps(identity, sort_keys=True), algorithm="sha256"
    ).hexdigest()


def resolve(item, viewer, request_data, *, apply=False, historical=False, daily=False):
    """Only explicit Apply executes published Oracle SQL. Page turns reuse the same rows.

    The caller checks the report grant on every request and applies its current row
    restrictions to the returned matrix before exposing any of the data.
    """
    specs = item.source.get("parameters", [])
    values = parameters.resolve(specs, request_data.get("parameterValues"))
    defaults = parameters.resolve(specs)
    public = {s["name"]: {k: s[k] for k in ("name", "type", "default", "alias") if k in s} for s in specs}
    run = None
    if any(not s.get("column") and (daily or values[s["name"]] != defaults[s["name"]]) for s in specs):
        if historical:
            raise ValidationError("Use the current report to run SQL with a different parameter.")
        if daily:
            rows = ingest.clean(ingest.query(item.owner, parameters.bound_source(item.source, specs, values)), item.rules)
            if rows[0] != item.data[0]:
                raise ValidationError("The query columns changed. Ask the author to update the report.")
        elif apply:
            source = parameters.bound_source(item.source, specs, values)
            rows = ingest.clean(ingest.query(item.owner, source), item.rules)
            if rows[0] != item.data[0]:
                raise ValidationError("The query columns changed. Ask the author to update the report.")
            run = token_hex(16)
            payload = json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode()
            cache.set(_key(item, viewer, values, run), zlib.compress(payload, level=1), timeout=600)
        else:
            run = request_data.get("parameterRun")
            payload = cache.get(_key(item, viewer, values, run)) if isinstance(run, str) and len(run) == 32 else None
            if payload is None:
                raise ValidationError("This query result expired. Apply the report parameters again.")
            rows = json.loads(zlib.decompress(payload))
        item.data = rows
    if specs:
        item.data = parameters.filter_rows(item.data, specs, values)
    return {"parameters": list(public.values()), "parameterValues": values, "parameterRun": run,
            "parameterLabels": parameters.display(specs, values)}
