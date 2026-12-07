"""Exercise the actual cron, scoped parser, notification and admin routes together."""

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.background import BackgroundTasks

from backend.database import Database
from backend.handlers.api import create_router
from backend.services.google_live import GoogleApiError
from backend.services.journal_import import sync_journal_values

VALUES = [
    ["Дата", "01.09"],
    ["Работа", "Семинар"],
    ["Вес", 1],
    ["Оценка", 5],
    ["Условный Ученик", 3],
]


class JournalCycleHTTP(unittest.TestCase):
    def test_scheduled_failure_opt_out_and_explicit_reactivation(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "journal.db")
            db.initialize()
            for gid, subject in ((10, "История"), (11, "География")):
                sync_journal_values(
                    db,
                    VALUES,
                    spreadsheet_id="test-book",
                    spreadsheet_title="Учебный пример",
                    grade=8,
                    subject=subject,
                    sheet_title=subject,
                    sheet_id=gid,
                    expected_term=1,
                )
            with db.connection() as conn:
                uid = conn.execute(
                    "INSERT INTO users(telegram_user_id,role) VALUES(801,'admin') RETURNING id"
                ).fetchone()[0]
                conn.execute(
                    "INSERT INTO user_roles(user_id,role) VALUES(?,'admin')", (uid,)
                )
                conn.execute(
                    "INSERT INTO access_control(id,manager_user_id) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET manager_user_id=excluded.manager_user_id",
                    (uid,),
                )
            db.set_journal_current_term("test-book", 8, "2026/27", 1)
            sources = {row["sheet_title"]: row for row in db.journal_status()}
            for source in sources.values():
                db.set_journal_source_mode(source["id"], "auto", actor_user_id=uid)
            bad_id = sources["История"]["id"]
            settings = SimpleNamespace(
                journal_cron_secret="local-only",
                local_test_mode=False,
                telegram_bot_token="fixture",
                frontend_public_url="https://test.example",
            )
            provider = Mock()

            def metadata(*args, **kwargs):
                return {
                    "properties": {"title": "Учебный пример"},
                    "sheets": [
                        {"properties": {"sheetId": gid, "title": subject}}
                        for gid, subject in active_tabs
                    ],
                }

            active_tabs = [(10, "История"), (11, "География")]
            provider.spreadsheet.side_effect = metadata
            provider.sheet_values.side_effect = (
                lambda book, address, **kwargs: VALUES + [VALUES[-1]]
                if "История" in address
                else VALUES
            )
            app = FastAPI()
            app.include_router(create_router(db))
            http = TestClient(app)
            admin = {"X-Dev-Auth": "admin:fixture"}
            with (
                patch("backend.handlers.api.get_settings", return_value=settings),
                patch(
                    "backend.handlers.api.resolve_auth",
                    return_value={"id": 801, "dev": True},
                ),
                patch(
                    "backend.services.google_sync_service._client",
                    return_value=(provider, None),
                ),
                patch(
                    "backend.services.journal_notifications._telegram_report"
                ) as send,
            ):

                def cycle():
                    response = http.post(
                        "/api/admin/journals/cron",
                        headers={"X-Journal-Cron-Secret": "local-only"},
                    )
                    self.assertEqual(response.status_code, 202, response.text)
                    return db.get_journal_school_cycle(response.json()["cycle_id"])

                first = cycle()
                self.assertEqual(first["status"], "partial")
                failed = next(tab for tab in first["items"] if tab["status"] == "error")
                self.assertRegex(failed["diagnostic_fingerprint"], r"^[a-f0-9]{64}$")
                self.assertEqual(
                    (first["summary"]["updated"], first["summary"]["errors"]), (1, 1)
                )
                self.assertEqual(send.call_count, 1)
                self.assertNotIn("Условный Ученик", send.call_args.args[2])
                self.assertIn("строки 5, 6", send.call_args.args[2])
                cycle()
                self.assertEqual(send.call_count, 1)

                def change(mode):
                    result = http.post(
                        "/api/admin/journals/source-settings",
                        headers=admin,
                        json={"source_id": str(bad_id), "mode": mode},
                    )
                    self.assertEqual(result.status_code, 200, result.text)

                change("deferred")
                provider.sheet_values.reset_mock()
                active_tabs.pop(0)
                suspended = cycle()
                self.assertEqual(
                    (suspended["summary"]["errors"], suspended["summary"]["deferred"]),
                    (0, 1),
                )
                self.assertFalse(
                    any(
                        "История" in call.args[1]
                        for call in provider.sheet_values.call_args_list
                    )
                )
                self.assertEqual(send.call_count, 1)
                self.assertEqual(
                    next(row for row in db.journal_status() if row["id"] == bad_id)[
                        "result_count"
                    ],
                    1,
                )
                change("auto")
                active_tabs.append((10, "История"))
                provider.sheet_values.side_effect = lambda *args, **kwargs: VALUES
                fresh = cycle()
                self.assertEqual(fresh["summary"]["updated"], 2)
                self.assertEqual(send.call_count, 1)
                provider.spreadsheet.side_effect = GoogleApiError(401, {})
                critical = cycle()
                self.assertEqual(critical["status"], "critical")
                self.assertEqual(critical["items"][0]["code"], "google_authorization")
                self.assertIn("Service Account", send.call_args.args[2])
                provider.spreadsheet.side_effect = metadata
                self.assertEqual(cycle()["status"], "success")
                self.assertIn("Восстановлено", send.call_args.args[2])

                # When every source in the workbook is deferred, report each
                # stable source without requesting workbook metadata.
                for source in sources.values():
                    db.set_journal_source_mode(source["id"], "deferred", actor_user_id=uid)
                active_tabs.clear()
                provider.spreadsheet.reset_mock()
                provider.sheet_values.reset_mock()
                deferred_only = cycle()
                self.assertEqual(deferred_only["status"], "empty")
                self.assertEqual(
                    (deferred_only["summary"]["checked"], deferred_only["summary"]["errors"],
                     deferred_only["summary"]["deferred"]),
                    (0, 0, 2),
                )
                self.assertEqual({str(item["source_id"]) for item in deferred_only["items"]},
                                 {str(row["id"]) for row in sources.values()})
                provider.spreadsheet.assert_not_called()
                provider.sheet_values.assert_not_called()

                # A queue failure is attached to the durable queued job and
                # creates no orphan running journal_sync_runs row.
                for source in sources.values():
                    db.set_journal_source_mode(source["id"], "auto", actor_user_id=uid)
                with patch.object(db, "start_journal_sync", side_effect=RuntimeError("fixture enqueue failure")):
                    failed_response = http.post(
                        "/api/admin/journals/cron",
                        headers={"X-Journal-Cron-Secret": "local-only"},
                    )
                self.assertEqual(failed_response.status_code, 202, failed_response.text)
                failed_cycle = db.get_journal_school_cycle(failed_response.json()["cycle_id"])
                self.assertEqual(failed_cycle["status"], "critical")
                self.assertEqual(failed_cycle["items"][0]["code"], "workbook_sync_failed")
                self.assertFalse(any(run["status"] == "running" for run in db.journal_sync_history("test-book")))
                provider.spreadsheet.assert_not_called()

                # If durable run creation succeeds but in-process task dispatch
                # fails, close both the run and its attached cycle job.
                with patch.object(BackgroundTasks, "add_task", side_effect=RuntimeError("fixture dispatch failure")):
                    dispatch_response = http.post(
                        "/api/admin/journals/cron",
                        headers={"X-Journal-Cron-Secret": "local-only"},
                    )
                self.assertEqual(dispatch_response.status_code, 202, dispatch_response.text)
                dispatch_cycle = db.get_journal_school_cycle(dispatch_response.json()["cycle_id"])
                self.assertEqual(dispatch_cycle["status"], "critical")
                self.assertEqual(dispatch_cycle["items"][0]["code"], "workbook_sync_failed")
                self.assertFalse(any(run["status"] == "running" for run in db.journal_sync_history("test-book")))
                provider.spreadsheet.assert_not_called()
                prefs = http.patch(
                    "/api/admin/journals/notifications",
                    headers=admin,
                    json={"daily_summary_enabled": True, "daily_summary_hour": 20},
                )
                self.assertEqual(prefs.status_code, 200, prefs.text)
                self.assertTrue(
                    http.get("/api/admin/journals/notifications", headers=admin).json()[
                        "daily_summary_enabled"
                    ]
                )
