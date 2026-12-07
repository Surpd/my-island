import os
import unittest
from dataclasses import replace
from unittest.mock import Mock, patch
from fastapi import FastAPI
from fastapi.testclient import TestClient
from backend.config import Settings
from backend.handlers.api import create_router
from backend.services.google_live import GoogleApiError, GoogleLiveError
from backend.services.sheets_probe import read_probe, export_probe

class ProbeTests(unittest.TestCase):
    def setUp(self):
        self.settings = Settings("development", True, "", None, ":memory:", (), None, None,
                                 "school", None, None, None, None, None, journal_cron_secret="synthetic-probe")
        app = FastAPI()
        app.include_router(create_router(Mock()))
        self.client = TestClient(app)

    def test_denies_missing_secret_expired_gate_and_bad_source(self):
        with patch("backend.handlers.api.get_settings", return_value=self.settings), patch.dict(os.environ, {"GOOGLE_SHEETS_PROBE_UNTIL":"0"}):
            self.assertEqual(self.client.post("/api/admin/google/sheets/probe?source=9").status_code,401)
        with patch("backend.handlers.api.get_settings", return_value=self.settings), patch.dict(os.environ, {"GOOGLE_SHEETS_PROBE_UNTIL":"9999999999"}):
            self.assertEqual(self.client.post("/api/admin/google/sheets/probe?source=9",headers={"X-Journal-Cron-Secret":"wrong"}).status_code,401)
            self.assertEqual(self.client.post("/api/admin/google/sheets/probe?source=arbitrary",headers={"X-Journal-Cron-Secret":"synthetic-probe"}).status_code,422)

    def test_sanitized_read_probe_has_no_cell_values_and_cannot_use_oauth(self):
        client = Mock()
        client.spreadsheet.return_value = {"properties":{"title":"Synthetic journal"},"sheets":[{"properties":{"title":"Math II "}}]}
        client.sheet_values.return_value = [["sensitive-cell-value"]]
        client.credentials.expiry = None
        with patch("backend.services.sheets_probe.sheets_client",return_value=(client,"synthetic")) as factory:
            result = read_probe(self.settings,"9")
            settings = factory.call_args.args[0]
            self.assertEqual(settings.google_sheets_auth_mode,"service_account")
            self.assertIsNone(settings.google_oauth_client_secret)
            self.assertNotIn("sensitive-cell-value",str(result))
            client.batch_update_spreadsheet.assert_not_called()

    def test_export_is_disabled_before_switch_and_refuses_existing_content(self):
        with self.assertRaises(GoogleLiveError):
            export_probe(self.settings)
        client = Mock()
        client.spreadsheet.return_value = {"sheets":[{"properties":{"title":"My Island SA verification","sheetId":18750061}}]}
        client.sheet_values.return_value = [["existing content"]]
        with patch("backend.services.sheets_probe.sheets_client",return_value=(client,"synthetic")):
            with self.assertRaises(GoogleLiveError):
                export_probe(replace(self.settings,google_sheets_auth_mode="service_account"))
            client.batch_update_spreadsheet.assert_not_called()


    def test_denied_export_reports_only_fixed_target_and_permission(self):
        client = Mock()
        client.spreadsheet.side_effect = GoogleApiError(403, {"error": "synthetic"})
        with patch("backend.services.sheets_probe.sheets_client", return_value=(client, "synthetic")):
            result = export_probe(replace(self.settings, google_sheets_auth_mode="service_account"))
        self.assertEqual(result["status"], "access_denied")
        self.assertEqual(result["required_role"], "editor")
        self.assertFalse(result["readback_matches"])
        client.batch_update_spreadsheet.assert_not_called()
