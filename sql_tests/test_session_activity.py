from datetime import timedelta
from uuid import uuid4

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.test import Client, TestCase
from django.urls import reverse
from django.utils import timezone


class SessionActivityTests(TestCase):
    def setUp(self):
        self.endpoint = reverse("session_activity")
        self.client.force_login(get_user_model().objects.create_user("active-user"))

    def test_session_stays_live_during_use_and_renewal_is_throttled(self):
        key = self.client.cookies[settings.SESSION_COOKIE_NAME].value
        session = Session.objects.get(pk=key)
        expiry = timezone.now() + timedelta(seconds=10)
        Session.objects.filter(pk=key).update(expire_date=expiry)

        idle_request = self.client.get(reverse("dashboard"))
        self.assertEqual(idle_request.status_code, 200)
        session.refresh_from_db()
        self.assertEqual(session.expire_date, expiry)

        response = self.client.post(self.endpoint)
        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.cookies[settings.SESSION_COOKIE_NAME].value, key)
        session.refresh_from_db()
        renewed_until = session.expire_date
        self.assertGreater(renewed_until, expiry)

        self.assertEqual(self.client.post(self.endpoint).status_code, 204)
        session.refresh_from_db()
        self.assertEqual(session.expire_date, renewed_until)

    def test_activity_cannot_restore_an_expired_or_signed_out_session(self):
        key = self.client.cookies[settings.SESSION_COOKIE_NAME].value
        Session.objects.filter(pk=key).update(expire_date=timezone.now() - timedelta(seconds=1))
        self.assertEqual(self.client.post(self.endpoint).status_code, 401)

        self.client.force_login(get_user_model().objects.get(username="active-user"))
        self.client.post(reverse("logout"))
        self.assertEqual(self.client.post(self.endpoint).status_code, 401)

    def test_browser_activity_requires_csrf_and_post(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(get_user_model().objects.get(username="active-user"))
        self.assertEqual(client.get(self.endpoint).status_code, 405)
        self.assertEqual(client.post(self.endpoint).status_code, 403)
        client.get(reverse("dashboard"))
        token = client.cookies[settings.CSRF_COOKIE_NAME].value
        self.assertEqual(client.post(self.endpoint, headers={"X-CSRFToken": token}).status_code, 204)

    def test_expired_form_sign_in_returns_to_page_without_replaying_a_write(self):
        user = get_user_model().objects.create_superuser("manager", password="test-sign-in")
        member = get_user_model().objects.get(username="active-user")
        for action, destination in (
            (reverse("organization:account_state", args=[member.pk]), reverse("organization:accounts")),
            (reverse("etl:run_cancel", args=[uuid4()]), reverse("flow_manager")),
            (reverse("procedure_analyze"), reverse("procedure_workbench")),
        ):
            with self.subTest(action=action):
                browser = Client(enforce_csrf_checks=True)
                browser.force_login(user)
                browser.get(reverse("dashboard"))
                key = browser.cookies[settings.SESSION_COOKIE_NAME].value
                Session.objects.filter(pk=key).update(expire_date=timezone.now() - timedelta(seconds=1))
                login = browser.post(action, {
                    "enable": "0", "csrfmiddlewaretoken": browser.cookies[settings.CSRF_COOKIE_NAME].value,
                }, follow=True)
                self.assertEqual(login.status_code, 200)
                response = browser.post(reverse("login"), {
                    "username": user.username, "password": "test-sign-in",
                    "next": login.context["next_url"],
                    "csrfmiddlewaretoken": browser.cookies[settings.CSRF_COOKIE_NAME].value,
                }, follow=True)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.request["PATH_INFO"], destination)
                member.refresh_from_db()
                self.assertTrue(member.is_active)

    def test_sign_out_after_session_expiry_does_not_prompt_to_sign_in_again(self):
        self.assertRedirects(Client().post(reverse("logout")), reverse("home"))

    def test_browser_method_error_has_a_safe_way_back_and_request_id(self):
        self.client.force_login(get_user_model().objects.create_superuser("admin"))
        path = reverse("procedure_analyze")
        response = self.client.get(path, headers={"Accept": "text/html"})
        self.assertContains(response, reverse("procedure_workbench"), status_code=405)
        self.assertContains(response, response["X-DataCanvas-Request-ID"], status_code=405)
        self.assertEqual(response["Allow"], "POST")
        api = self.client.get(path, headers={"Accept": "application/json"})
        self.assertEqual(api.status_code, 405)
        self.assertEqual(api.content, b"")

    def test_app_navigation_accepts_head_probes_and_get_but_rejects_post(self):
        self.client.force_login(get_user_model().objects.create_superuser("owner"))
        for name in ("data_desk:index", "flow_manager", "business_intelligence", "procedure_workbench"):
            with self.subTest(name=name):
                url = reverse(name)
                self.assertEqual(Client().head(url).status_code, 302)
                self.assertEqual(self.client.head(url).status_code, 200)
                self.assertEqual(self.client.get(url).status_code, 200)
                with self.assertLogs("querycanvas.navigation", level="WARNING") as logs:
                    rejected = self.client.post(url + "?secret=redacted", {"payload": "private"})
                self.assertEqual(rejected.status_code, 405)
                self.assertEqual(rejected["Allow"], "GET, HEAD")
                self.assertIn("no-store", rejected["Cache-Control"])
                self.assertIn(rejected["X-DataCanvas-Request-ID"], logs.output[0])
                self.assertIn("POST", logs.output[0])
                self.assertNotIn("redacted", logs.output[0])
                self.assertNotIn("private", logs.output[0])
