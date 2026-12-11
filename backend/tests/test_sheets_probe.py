from contextlib import nullcontext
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
from backend.services.school_structure_export import INITIAL_TAB, SYNTHETIC_PROBE_TIMESTAMPS
from backend.services.school_structure_probe import (
    PINNED_SPREADSHEET_ID, _grid_fingerprint, _published_tab_ids, structure_probe,
)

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

    def test_structure_probe_has_its_own_secret_gate_and_no_caller_selected_input(self):
        path = "/api/admin/google/sheets/probe"
        headers = {"X-Journal-Cron-Secret": "synthetic-probe"}
        with patch("backend.handlers.api.get_settings", return_value=self.settings), \
                patch("backend.services.school_structure_probe.structure_probe",
                      return_value={"status": "passed", "phase": "complete"}) as probe, \
                patch.dict(os.environ, {"GOOGLE_SHEETS_PROBE_UNTIL": "9999999999",
                                        "GOOGLE_SHEETS_STRUCTURE_PROBE_UNTIL": "0"}):
            self.assertEqual(self.client.post(path, params={"source": "structure"}, headers=headers).status_code, 401)
            probe.assert_not_called()
            os.environ["GOOGLE_SHEETS_STRUCTURE_PROBE_UNTIL"] = "9999999999"
            os.environ["GOOGLE_SHEETS_PROBE_UNTIL"] = "0"
            self.assertEqual(self.client.post(path, params={"source": "export"}, headers=headers).status_code, 401)
            self.assertEqual(self.client.post(path, params={"source": "structure"}).status_code, 401)
            response = self.client.post(path, params={"source": "structure", "spreadsheet_id": "unapproved"},
                                        json={"rows": [["unapproved"]]}, headers=headers)
            self.assertEqual(response.json(), {"status": "passed", "phase": "complete"})
            self.assertEqual(probe.call_args.args[1:], (self.settings,))
            self.assertEqual(probe.call_args.kwargs, {})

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


class StructureProbeTests(unittest.TestCase):
    def setUp(self):
        self.database, self.settings, self.google = Mock(), Mock(), Mock()
        self.seed = {INITIAL_TAB: 0}
        self.tabs = _published_tab_ids(self.seed)
        self.database.connection.return_value = nullcontext(Mock())
        self.database.execute.return_value.fetchone.return_value = {"acquired": True}
        self.google.batch_update_spreadsheet.return_value = {"spreadsheetId": PINNED_SPREADSHEET_ID}
        for name, result in (
            ("_export_target", (PINNED_SPREADSHEET_ID, self.google)),
            ("_check_permissions", None),
            ("_destination_state", (self.seed, None)),
            ("_verify_readback", self.tabs),
        ):
            patcher = patch("backend.services.school_structure_probe." + name, return_value=result)
            self.addCleanup(patcher.stop)
            setattr(self, name, patcher.start())

    def run_probe(self):
        return structure_probe(self.database, self.settings)

    def test_new_and_resumed_probe_writes_only_the_required_revisions(self):
        self.assertEqual(self.run_probe(), {"status": "passed", "phase": "complete"})
        lock_key = self.database.execute.call_args.args[2]
        self.assertEqual(lock_key, ("my-island:school-structure-export",))
        self.assertEqual(self.google.batch_update_spreadsheet.call_count, 2)
        self.assertEqual(self._verify_readback.call_count, 2)

        self.google.batch_update_spreadsheet.reset_mock()
        self._destination_state.return_value = self.tabs, SYNTHETIC_PROBE_TIMESTAMPS[1]
        self.assertEqual(self.run_probe()["status"], "passed")
        self.google.batch_update_spreadsheet.assert_called_once()

        self.google.batch_update_spreadsheet.reset_mock()
        self._destination_state.return_value = self.tabs, SYNTHETIC_PROBE_TIMESTAMPS[2]
        self.assertEqual(self.run_probe()["status"], "passed")
        self.google.batch_update_spreadsheet.assert_not_called()

    def test_lost_write_response_uses_readback_and_does_not_repeat_the_batch(self):
        self.google.batch_update_spreadsheet.side_effect = [
            GoogleLiveError("Sensitive transport detail"), {"spreadsheetId": PINNED_SPREADSHEET_ID},
        ]
        self.assertEqual(self.run_probe(), {"status": "passed", "phase": "complete"})
        calls = self.google.batch_update_spreadsheet.call_args_list
        self.assertEqual(len(calls), 2)
        self.assertIn("createDeveloperMetadata", calls[0].args[1][-1])
        self.assertIn("updateDeveloperMetadata", calls[1].args[1][-1])

    def test_does_not_write_to_altered_real_wrong_or_busy_target(self):
        self._destination_state.return_value = self.tabs, "2026-12-11T00:00:00+00:00"
        self.assertEqual(self.run_probe(), {"status": "blocked", "phase": "destination"})
        self._destination_state.return_value = self.tabs, SYNTHETIC_PROBE_TIMESTAMPS[1]
        self._verify_readback.side_effect = GoogleLiveError("Altered contents")
        self.assertEqual(self.run_probe()["phase"], "destination")
        self.database.execute.return_value.fetchone.return_value = {"acquired": False}
        self.assertEqual(self.run_probe(), {"status": "busy", "phase": "lock"})
        self._export_target.return_value = "wrong-target", self.google
        self.assertEqual(self.run_probe(), {"status": "blocked", "phase": "configuration"})
        self.google.batch_update_spreadsheet.assert_not_called()

    def test_drive_disabled_reports_only_diagnostic_enums(self):
        self._check_permissions.side_effect = GoogleApiError(403, {"error": {
            "message": "provider/project data", "details": [
                {"reason": "SERVICE_DISABLED", "metadata": {"service": "drive.googleapis.com"}},
            ],
        }})
        self.assertEqual(self.run_probe(), {"status": "drive_api_disabled", "phase": "drive_acl"})
        self.google.batch_update_spreadsheet.assert_not_called()

    def test_fingerprint_detects_formulas_false_and_cells_outside_fixture(self):
        sheet = {"data": [{"startRow": 20, "startColumn": 12, "rowData": [{"values": [
            {"userEnteredValue": {"stringValue": ""}},
            {"userEnteredValue": {"formulaValue": "=1"}},
            {"userEnteredValue": {"boolValue": False}},
        ]}]}]}
        self.assertEqual(_grid_fingerprint(sheet), {(20, 13): {"formulaValue": "=1"}, (20, 14): {"boolValue": False}})
