"""Keep sign-in redirects navigable and trace rejected methods without request data."""

import logging
from uuid import uuid4

from django.contrib.auth.views import redirect_to_login
from django.template.loader import render_to_string
from django.urls import reverse
from django.utils.cache import patch_cache_control


logger = logging.getLogger(__name__)


def workspace_for(match):
    if not match:
        return None
    if match.namespace == "etl" or match.view_name == "flow_manager":
        return "flow_manager"
    if match.namespace == "bi" or match.view_name == "business_intelligence":
        return "business_intelligence"
    if match.namespace == "data_desk":
        return "data_desk:index"
    if match.view_name == "organization:account_state":
        return "organization:accounts"
    if match.view_name.startswith("procedure_"):
        return "procedure_workbench"


class NavigationMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        match = request.resolver_match
        if response.status_code == 405:
            # A gateway can also emit a 405. Match an application response to its
            # server log without including query strings, IDs, cookies or bodies.
            request_id = uuid4().hex
            response["X-DataCanvas-Request-ID"] = request_id
            patch_cache_control(response, private=True, no_store=True)
            logger.warning(
                "HTTP 405 request_id=%s method=%s view=%s allow=%s",
                request_id, request.method, match.view_name if match else "-", response.get("Allow", "-"),
            )
            # Django's method decorators normally return an empty response.
            # Preserve API payloads and give people opening a page a way back.
            if (not response.streaming and not response.content and request.method != "HEAD"
                    and "text/html" in request.headers.get("Accept", "")):
                response.content = render_to_string("405.html", {
                    "destination": reverse(workspace_for(match) or "dashboard"),
                    "request_id": request_id,
                }, request)
        elif (response.status_code == 302 and request.method not in {"GET", "HEAD"}
              and response.get("Location", "").startswith(reverse("login") + "?next=")):
            # After sign-in, a browser follows 'next' with GET. Return to a
            # workspace instead of opening the expired POST action as a page.
            destination = workspace_for(match)
            if destination:
                response["Location"] = redirect_to_login(reverse(destination)).url
        return response
