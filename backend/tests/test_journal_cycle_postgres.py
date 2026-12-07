"""Run against the isolated migrated PostgreSQL journal fixture."""

import os
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from urllib.parse import urlsplit
from uuid import uuid4

from backend.database import Database
from backend.services.journal_notifications import process_journal_cycle


@unittest.skipUnless(
    os.getenv("MY_ISLAND_JOURNAL_CYCLE_TEST_DSN"),
    "isolated journal PostgreSQL fixture required",
)
class JournalCyclePostgresTests(unittest.TestCase):
    def setUp(self):
        dsn = os.environ["MY_ISLAND_JOURNAL_CYCLE_TEST_DSN"]
        target = urlsplit(dsn)
        self.assertIn(target.hostname, {"localhost", "127.0.0.1"})
        self.assertEqual(target.path, "/my_island_journal_cycles_test")
        self.db = Database(database_url=dsn, autocommit=True)

    def test_concurrent_final_callbacks_and_replayed_notification(self):
        prefix = uuid4().hex
        books = [prefix + "-8", prefix + "-9"]
        jobs = [
            {"spreadsheet_id": book, "grade": i, "term_number": 2}
            for i, book in zip([8, 9], books)
        ]
        cycle = self.db.start_journal_school_cycle("scheduled", jobs)
        gate = threading.Barrier(2)

        def finish(job):
            gate.wait(timeout=10)
            grade = job["grade"]
            return self.db.record_journal_school_cycle_job(
                cycle,
                job["spreadsheet_id"],
                {
                    "status": "success" if grade == 8 else "partial",
                    "tabs": [
                        {
                            "source_id": str(uuid4()),
                            "status": "success" if grade == 8 else "error",
                            "code": "duplicate_roster_row",
                            "subject": "История",
                            "term_number": 2,
                        }
                    ],
                },
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(finish, jobs))
        self.assertEqual(sum(r is not None for r in outcomes), 1)
        result = self.db.get_journal_school_cycle(cycle)
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["summary"]["updated"], 1)
        self.assertEqual(result["summary"]["errors"], 1)
        settings = SimpleNamespace(telegram_bot_token="", local_test_mode=True)
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(
                pool.map(
                    lambda _: process_journal_cycle(self.db, settings, result), range(2)
                )
            )
        with self.db.connection() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS count FROM journal_notification_outbox WHERE cycle_id=%s",
                (cycle,),
            ).fetchone()
            self.assertEqual(row["count"], 1)
            for table in (
                "journal_school_cycles",
                "journal_school_cycle_jobs",
                "journal_notification_incidents",
                "journal_notification_outbox",
            ):
                denied = conn.execute(
                    "SELECT has_table_privilege('authenticated',%s,'SELECT') AS permitted",
                    (table,),
                ).fetchone()
                self.assertFalse(denied["permitted"])

    def test_scoped_mode_references_real_uuid_actor_and_preserves_rows(self):
        token = uuid4().hex
        with self.db.connection() as conn:
            actor = conn.execute(
                "INSERT INTO users(telegram_user_id,role) VALUES(%s,'admin') RETURNING id",
                (int(token[:14], 16),),
            ).fetchone()["id"]
            source = conn.execute(
                """INSERT INTO journal_sources(spreadsheet_id,spreadsheet_title,grade,subject,sheet_title,sheet_id)
                VALUES(%s,'Fixture',8,'История','История','143') RETURNING id""",
                (token,),
            ).fetchone()["id"]
        self.db.set_journal_source_modes_bulk(
            [str(source)], "deferred", reason="Проверка структуры", actor_user_id=actor
        )
        with self.db.connection() as conn:
            row = conn.execute(
                "SELECT id,sync_mode,deferred_by,deferred_at,deferred_reason,auto_sync_enabled FROM journal_sources WHERE id=%s",
                (source,),
            ).fetchone()
            self.assertEqual(
                (row["id"], row["sync_mode"], row["deferred_by"]),
                (source, "deferred", actor),
            )
            self.assertFalse(row["auto_sync_enabled"])
            self.assertIsNotNone(row["deferred_at"])
        self.db.set_journal_source_mode(str(source), "manual", actor_user_id=actor)
        with self.db.connection() as conn:
            row = conn.execute(
                "SELECT sync_mode,deferred_reason,deferred_at FROM journal_sources WHERE id=%s",
                (source,),
            ).fetchone()
            self.assertEqual(row["sync_mode"], "manual")
            self.assertEqual(row["deferred_reason"], "Проверка структуры")
            self.assertIsNotNone(row["deferred_at"])

    def test_queued_cycle_attaches_run_atomically_and_reports_fully_deferred_uuid(self):
        token = uuid4().hex
        book = token + "-8"
        cycle = self.db.start_journal_school_cycle(
            "scheduled", [{"spreadsheet_id": book, "grade": 8, "term_number": 2}]
        )
        run_id = self.db.start_journal_sync(
            book, 8, trigger_kind="scheduled", cycle_id=cycle
        )
        self.assertIsNotNone(run_id)
        with self.db.connection() as conn:
            job = conn.execute(
                "SELECT run_id,status FROM journal_school_cycle_jobs WHERE cycle_id=%s AND spreadsheet_id=%s",
                (cycle, book),
            ).fetchone()
            self.assertEqual((str(job["run_id"]), job["status"]), (str(run_id), "running"))

        source_id = str(uuid4())
        report = self.db.record_journal_school_cycle_job(
            cycle,
            book,
            {"status": "success", "tabs": [{"source_id": source_id, "status": "success", "subject": "История"}]},
            run_id=run_id,
        )
        self.assertEqual(report["items"][0]["source_id"], source_id)
        self.assertEqual(report["items"][0]["run_id"], str(run_id))

        deferred_source_id = str(uuid4())
        deferred_cycle = self.db.start_journal_school_cycle(
            "scheduled",
            [],
            skipped=[{
                "source_id": deferred_source_id,
                "spreadsheet_id": token + "-9",
                "grade": 9,
                "subject": "Музыка",
                "status": "deferred",
            }],
        )
        deferred_report = self.db.finalize_empty_journal_school_cycle(deferred_cycle)
        self.assertEqual(deferred_report["status"], "empty")
        item = deferred_report["items"][0]
        self.assertEqual(item["status"], "deferred")
        self.assertEqual(item["source_id"], deferred_source_id)
