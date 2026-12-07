from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from backend.database import Database
from backend.services.google_sync_service import refresh_grade_journal, refresh_journal
from backend.services.journal_import import sync_journal_values


VALUES = [["Дата", "25.11"], ["Задание", "Работа"], ["Вес", 1], ["Оценка", 5], ["Ученик Пример", 4]]


class DeferredJournalSourceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.database = Database(Path(self.temp.name) / "deferred.db")
        self.database.initialize()

    def connected_source(self, book="grade7", label="Математика", sheet_id=41):
        sync_journal_values(self.database, VALUES, spreadsheet_id=book, spreadsheet_title="7 класс",
                            grade=7, subject=label, sheet_title=label, sheet_id=sheet_id)
        return self.database.journal_status()[0]

    def test_deferred_reason_is_optional_and_audited_with_mode(self):
        source = self.connected_source()
        result = self.database.set_journal_source_mode(source["id"], "deferred")
        self.assertEqual(result["mode"], "deferred")
        self.assertIsNone(result["deferred_reason"])
        refreshed = self.database.journal_detail(source["id"])["source"]
        self.assertEqual(refreshed["sync_mode"], "deferred")
        self.assertIsNotNone(refreshed["deferred_at"])
        with self.database.connection() as connection:
            audit = self.database.execute(connection, "SELECT action,details FROM audit_log ORDER BY id DESC LIMIT 1").fetchone()
        self.assertEqual(audit["action"], "journal_source.settings_changed")
        self.assertEqual(json.loads(audit["details"])["mode"], "deferred")

    def test_deferred_tab_is_not_classified_or_read_in_period_refresh(self):
        source = self.connected_source()
        self.database.set_journal_source_mode(source["id"], "deferred", reason="Later")
        google = Mock()
        google.spreadsheet.return_value = {"properties": {"title": "7 класс"}, "sheets": [
            {"properties": {"sheetId": 41, "title": "Математика"}},
        ]}
        with patch("backend.services.google_sync_service._client", return_value=(google, None)), patch(
            "backend.services.google_sync_service.classify_journal_values", side_effect=AssertionError("must not classify deferred tab")
        ):
            result = refresh_grade_journal(self.database, object(), 7, spreadsheet_id="grade7", term_number=1)
        self.assertEqual(result["status"], "success")
        self.assertEqual(result["tabs"][0]["status"], "deferred")
        google.sheet_values.assert_not_called()

    def test_missing_deferred_tab_is_not_a_sync_error(self):
        source = self.connected_source()
        self.database.set_journal_source_mode(source["id"], "deferred", reason="Waiting")
        google = Mock()
        google.spreadsheet.return_value = {"properties": {"title": "7 класс"}, "sheets": []}
        with patch("backend.services.google_sync_service._client", return_value=(google, None)):
            result = refresh_journal(self.database, object(), 7, "Математика", sheet_id=41, spreadsheet_id="grade7")
        self.assertEqual(result["status"], "deferred")
        google.sheet_values.assert_not_called()

    def test_bulk_defer_preserves_optional_reason_and_is_atomic_audit(self):
        first = self.connected_source(book="grade7", label="Математика", sheet_id=41)
        sync_journal_values(self.database, VALUES, spreadsheet_id="grade7", spreadsheet_title="7 класс",
                            grade=7, subject="Физика", sheet_title="Физика", sheet_id=42)
        second = next(item for item in self.database.journal_status() if item["sheet_id"] == "42")
        result = self.database.set_journal_source_modes_bulk([first["id"], second["id"]], "deferred", actor_user_id=None)
        self.assertEqual(len(result["updated"]), 2)
        self.assertTrue(all(item["mode"] == "deferred" for item in result["updated"]))
        with self.database.connection() as connection:
            audit = self.database.execute(connection, "SELECT action,details FROM audit_log ORDER BY id DESC LIMIT 1").fetchone()
        self.assertEqual(audit["action"], "journal_source.settings_bulk_changed")
        self.assertEqual(len(json.loads(audit["details"])["updated"]), 2)


if __name__ == "__main__":
    unittest.main()
