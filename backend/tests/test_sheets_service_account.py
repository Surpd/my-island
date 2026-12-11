import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.request import Request

from backend.database import Database
from backend.services.google_contract import SHEETS_READ_SCOPE, SHEETS_WRITE_SCOPE
from backend.services.google_live import GoogleLiveError, GoogleApiError, _request_json
from backend.services.google_sheets_auth import (
    DRIVE_METADATA_READ_SCOPE, SERVICE_ACCOUNT, _export_client, _service_client, sheets_client, structure_export_client,
)
from backend.services.journal_notifications import process_journal_cycle
from backend.tests.test_journal_cycle_notifications import report, tab
from backend.services.google_sync_service import _client, refresh_classroom
from backend.services.schedule_sheet_publishing import export_client
from backend.services.google_integration_status import sheets_status


class SheetsCredentialsTests(unittest.TestCase):
    def setUp(self):
        _service_client.cache_clear()
        _export_client.cache_clear()
        self.settings = SimpleNamespace(google_sheets_auth_mode="service_account",
            google_sheets_service_account_file="/synthetic/key.json", local_test_mode=False,
            google_sheets_spreadsheet_id="schedule", google_oauth_token_encryption_key="", google_oauth_allowed_email="antischool.island@gmail.com", telegram_bot_token="synthetic-bot")
        self.credentials = Mock(service_account_email=SERVICE_ACCOUNT, project_id="my-island-507717",
                                valid=True, token="synthetic-access")
        self.factory = patch("google.oauth2.service_account.Credentials.from_service_account_file", return_value=self.credentials)
        self.make = self.factory.start()
        self.addCleanup(self.factory.stop)
        self.addCleanup(_service_client.cache_clear)
        self.addCleanup(_export_client.cache_clear)

    def test_sheets_and_export_do_not_load_invalid_user_oauth(self):
        with patch("backend.services.google_sheets_auth.load_google_client", side_effect=AssertionError("OAuth consulted")):
            client, account = _client(self.settings, Mock())
            self.assertEqual(account, SERVICE_ACCOUNT)
            self.assertEqual(client._access_token(), "synthetic-access")
            with patch.dict("os.environ", {"MY_ISLAND_SCHOOL_WORKSPACE": ""}):
                export_client(Mock(), self.settings)
        self.assertEqual(self.make.call_args_list[0].kwargs["scopes"], [SHEETS_READ_SCOPE])
        self.assertEqual(self.make.call_args_list[1].kwargs["scopes"], [SHEETS_WRITE_SCOPE])

    def test_structure_export_checks_published_permissions_with_its_own_scope(self):
        client = structure_export_client(self.settings)
        self.assertEqual(self.make.call_args.kwargs["scopes"], [SHEETS_WRITE_SCOPE, DRIVE_METADATA_READ_SCOPE])
        with patch("backend.services.google_live._request_json", return_value={"permissions": []}) as request:
            self.assertEqual(client.drive_permissions("fixture"), {"permissions": []})
            url = request.call_args.args[0].full_url
            self.assertTrue(url.startswith("https://www.googleapis.com/drive/v3/files/fixture/permissions?"))
            self.assertIn("includePermissionsForView=published", url)
        current_client, _ = sheets_client(self.settings, write=True)
        self.assertEqual(self.make.call_args.kwargs["scopes"], [SHEETS_WRITE_SCOPE])
        with self.assertRaises(GoogleLiveError):
            current_client.drive_permissions("fixture")

    def test_refresh_and_process_restart_create_valid_credentials(self):
        client, _ = sheets_client(self.settings)
        self.credentials.valid = False
        client._access_token()
        self.credentials.refresh.assert_called_once()
        _service_client.cache_clear()
        sheets_client(self.settings)
        self.assertEqual(self.make.call_count, 2)

    def test_key_errors_are_sanitized_without_oauth_fallback(self):
        self.make.side_effect = ValueError("private_key=secret")
        with patch("backend.services.google_sheets_auth.load_google_client") as oauth:
            with self.assertRaisesRegex(GoogleLiveError, "unavailable or invalid") as result:
                sheets_client(self.settings)
            self.assertNotIn("secret", str(result.exception))
            oauth.assert_not_called()

    def test_wrong_project_and_unknown_mode_fail_closed(self):
        self.credentials.project_id = "other"
        with self.assertRaises(GoogleLiveError):
            sheets_client(self.settings)
        self.settings.google_sheets_auth_mode = "automatic"
        with self.assertRaises(GoogleLiveError):
            sheets_client(self.settings)

    def test_classroom_cannot_use_service_account(self):
        client, _ = sheets_client(self.settings)
        with self.assertRaises(GoogleLiveError):
            client.classroom_courses_for_teacher()
        with patch("backend.services.google_sync_service.google_config"), patch("backend.services.google_sync_service.GoogleTokenStore"), patch(
                "backend.services.google_sync_service.load_google_client", side_effect=GoogleLiveError("OAuth expired")):
            with self.assertRaisesRegex(GoogleLiveError, "OAuth expired"):
                fake_database = Mock()
                fake_database.classroom_sync_lock.return_value = nullcontext(True)
                fake_database.list_classroom_courses.return_value = []
                refresh_classroom(fake_database, self.settings)

    def test_per_table_access_denied_is_independent(self):
        fake = Mock()
        fake.spreadsheet.side_effect = [GoogleApiError(403, {}), *[{"properties":{"title":"Synthetic"}}]*8]
        with patch("backend.services.google_integration_status.sheets_client", return_value=(fake, SERVICE_ACCOUNT)):
            result = sheets_status(self.settings, SimpleNamespace(journal_status=lambda: []))
        self.assertEqual(result["status"], "source_error")
        self.assertEqual(result["sources"][0]["status"], "access_denied")
        self.assertEqual(sum(row["status"] == "available" for row in result["sources"]), 8)

    def test_reads_back_off_but_writes_are_not_replayed(self):
        transient = GoogleApiError(503, {})
        with patch("backend.services.google_live._request_once", side_effect=[transient, transient, {"ok":True}]) as call, patch("backend.services.google_live.time.sleep") as sleep:
            self.assertEqual(_request_json(Request("https://sheets.googleapis.com/")), {"ok":True})
            self.assertEqual(call.call_count, 3)
            self.assertEqual([args.args[0] for args in sleep.call_args_list], [1,2])
        with patch("backend.services.google_live._request_once", side_effect=transient) as call:
            with self.assertRaises(GoogleApiError):
                _request_json(Request("https://sheets.googleapis.com/", data=b"{}"))
            call.assert_called_once()


class SyncAlertTests(unittest.TestCase):
    def test_one_incident_and_recovery_persist_across_connections(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder)/"test.sqlite3")
            db.initialize()
            with db.connection() as conn:
                row = db.execute(conn, "INSERT INTO users(telegram_user_id, role) VALUES (123,'admin') RETURNING id").fetchone()
                db.execute(conn, "INSERT INTO access_control(id, manager_user_id) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET manager_user_id=excluded.manager_user_id", (row["id"],))
            settings = SimpleNamespace(telegram_bot_token="fixture", local_test_mode=False)
            outage = tab(None, "error", code="google_authorization", grade=9)
            restored = tab("restored-source", "success", grade=9)
            with patch("backend.services.journal_notifications._telegram_report") as send:
                process_journal_cycle(db, settings, report(8, outage, status="critical"))
                self.assertEqual(send.call_count, 1)
                reopened = Database(Path(folder) / "test.sqlite3")
                process_journal_cycle(reopened, settings, report(9, outage, status="critical"))
                self.assertEqual(send.call_count, 1)
                process_journal_cycle(reopened, settings, report(10, restored, status="success"))
            self.assertEqual(send.call_count, 2)
from contextlib import nullcontext
from contextlib import nullcontext
from contextlib import nullcontext
