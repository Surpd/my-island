import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

from backend.database import Database
from backend.services import journal_notifications as alerts


def tab(source, status, code="duplicate_roster_row", grade=8):
    return {
        "source_id": source,
        "spreadsheet_id": "not-visible-book",
        "grade": grade,
        "subject": "История",
        "sheet_title": "II · История",
        "term_number": 2,
        "status": status,
        "code": code,
        "diagnostics": {
            "rows": [5, 6, "Sensitive name"],
            "cells": ["B5"],
            "student_name": "Sensitive name",
            "score": "Sensitive value",
        },
        "last_synced_at": "2026-12-01T10:00:00Z",
        "previous_data_preserved": True,
    }


def report(hour, *items, status="partial", trigger="scheduled"):
    counts = {
        "checked": len(items),
        "updated": sum(t["status"] == "success" for t in items),
        "errors": sum(t["status"] == "error" for t in items),
        "deferred": 0,
        "excluded": 0,
        "skipped": 0,
    }
    return {
        "id": str(hour),
        "trigger_kind": trigger,
        "started_at": f"2026-12-07T{hour:02d}:00:00Z",
        "finished_at": f"2026-12-07T{hour:02d}:04:00Z",
        "status": status,
        "items": list(items),
        "summary": {**counts, "by_grade": [{"grade": 8, **counts}]},
    }


class JournalNotificationTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "test.db"
        self.db = Database(self.path)
        self.db.initialize()
        with self.db.connection() as conn:
            uid = conn.execute(
                "INSERT INTO users(telegram_user_id,role) VALUES(123,'admin') RETURNING id"
            ).fetchone()[0]
            conn.execute(
                "INSERT INTO access_control(id,manager_user_id) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET manager_user_id=excluded.manager_user_id",
                (uid,),
            )
        self.settings = SimpleNamespace(
            telegram_bot_token="synthetic",
            local_test_mode=False,
            frontend_public_url="https://school.example",
        )
        sender = patch.object(alerts, "_telegram_report")
        self.sent = sender.start()
        self.addCleanup(sender.stop)

    def cycle(self, hour, *items, **kwargs):
        alerts.process_journal_cycle(
            self.db, self.settings, report(hour, *items, **kwargs)
        )

    def test_partial_change_repeat_restart_recovery_and_deferral(self):
        a, b = tab(1, "error"), tab(2, "error")
        self.cycle(8, a)
        body = self.sent.call_args.args[2]
        for value in (
            "8 класс",
            "II · История",
            "период 2",
            "строки 5, 6",
            "B5",
            "01.12",
            "Предыдущие данные сохранены",
        ):
            self.assertIn(value, body)
        for hidden in (
            "Sensitive name",
            "Sensitive value",
            "not-visible-book",
            "synthetic",
        ):
            self.assertNotIn(hidden, body)
        self.db = Database(self.path)
        self.cycle(8, a)
        self.cycle(9, a)
        self.assertEqual(self.sent.call_count, 1)
        self.cycle(10, a, b)
        self.assertEqual(self.sent.call_count, 2)
        self.cycle(11, {**a, "status": "success"}, b)
        self.assertIn("Восстановлено", self.sent.call_args.args[2])
        self.cycle(12, {**b, "status": "deferred"})
        self.cycle(13, {**b, "status": "success"})
        self.assertEqual(self.sent.call_count, 3)
        self.cycle(14, a, trigger="manual")
        self.assertEqual(self.sent.call_count, 3)

    def test_daily_summary_and_late_completion(self):
        alerts.save_preferences(self.db, True, 19)
        a = tab(1, "success")
        self.cycle(15, a)
        self.cycle(16, a)
        self.cycle(17, a)
        self.assertEqual(self.sent.call_count, 1)
        self.assertIn("За сегодня: циклов 2", self.sent.call_args.args[2])
        self.cycle(14, {**a, "status": "error"})
        self.assertEqual(self.sent.call_count, 1)
        self.assertEqual(
            alerts.preferences(Database(self.path))["daily_summary_hour"], 19
        )

    def test_workbook_authorization_and_recovery(self):
        self.cycle(8, tab(None, "error", "google_authorization"), status="critical")
        self.assertIn("Критический сбой", self.sent.call_args.args[2])
        self.assertIn("Service Account", self.sent.call_args.args[2])
        self.cycle(9, tab(1, "success"))
        self.assertIn("Восстановлено", self.sent.call_args.args[2])

    def test_ambiguous_delivery_never_replayed_after_restart(self):
        self.sent.side_effect = TimeoutError()
        self.cycle(8, tab(1, "error"))
        alerts.drain_journal_notifications(Database(self.path), self.settings)
        self.assertEqual(self.sent.call_count, 1)
        with self.db.connection() as conn:
            self.assertEqual(
                conn.execute(
                    "SELECT status FROM journal_notification_outbox"
                ).fetchone()[0],
                "uncertain",
            )

    def test_definite_rate_limit_can_be_retried(self):
        self.sent.side_effect = [
            HTTPError("https://example.test", 429, "", {}, None),
            None,
        ]
        with patch.object(alerts.time, "time", return_value=100):
            self.cycle(8, tab(1, "error"))
            alerts.drain_journal_notifications(self.db, self.settings)
            self.assertEqual(self.sent.call_count, 1)
        alerts.drain_journal_notifications(Database(self.path), self.settings)
        alerts.drain_journal_notifications(Database(self.path), self.settings)
        self.assertEqual(self.sent.call_count, 2)

    def test_large_report_is_one_document(self):
        with patch.object(alerts, "urlopen") as opener:
            # The module-level sender is mocked in other tests; invoke the original.
            self.original_sender(
                "test", 123, "Обновление\n" + "Ш" * 5000, "https://school.example"
            )
            request = opener.call_args.args[0]
            self.assertTrue(request.full_url.endswith("/sendDocument"))
            self.assertIn("Открыть журналы".encode(), request.data)

    original_sender = staticmethod(alerts._telegram_report)
