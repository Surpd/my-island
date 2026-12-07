import tempfile
import unittest
from pathlib import Path

from backend.database import Database


class JournalSchoolCycleTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.db = Database(Path(self.folder.name) / "cycles.db")
        self.db.initialize()

    def test_independent_cycles_aggregate_flat_tabs_and_notification_state(self):
        first = self.db.start_journal_school_cycle(
            "scheduled", [
                {"spreadsheet_id": "book-a", "grade": 9, "term_number": 2, "run_id": "run-a"},
                {"spreadsheet_id": "book-a2", "grade": 9, "term_number": 2, "run_id": "run-a2"},
            ],
            skipped=[{"spreadsheet_id": "book-a", "grade": 9, "status": "deferred", "source_id": "source-deferred"}],
        )
        second = self.db.start_journal_school_cycle(
            "scheduled", [{"spreadsheet_id": "book-b", "grade": 10, "term_number": 1, "run_id": "run-b"}]
        )

        self.assertIsNone(self.db.record_journal_school_cycle_job(first, "book-a", {"status": "success", "tabs": []}))
        first_report = self.db.record_journal_school_cycle_job(first, "book-a2", {
            "status": "success",
            "tabs": [{"source_id": "source-a", "sheet_id": "11", "subject": "Математика",
                      "status": "success", "counts": {"results_added": 2, "results_changed": 1}}],
        })

        second_report = self.db.record_journal_school_cycle_job(second, "book-b", {
            "status": "error", "code": "google_authorization", "previous_data_preserved": True,
        })
        first_report = self.db.get_journal_school_cycle(first)
        self.assertEqual(first_report["status"], "success")
        self.assertEqual(first_report["summary"]["checked"], 1)
        self.assertEqual(first_report["summary"]["updated"], 1)
        self.assertEqual(first_report["summary"]["deferred"], 1)
        self.assertEqual(first_report["summary"]["results_added"], 2)
        self.assertEqual(first_report["summary"]["results_changed"], 1)
        self.assertEqual(first_report["items"][0]["source_id"], "source-deferred")
        self.assertEqual(second_report["status"], "critical")
        self.assertEqual(second_report["items"][0]["spreadsheet_id"], "book-b")
        self.assertEqual({item["id"] for item in self.db.list_pending_journal_cycle_notifications()}, {first, second})
        self.assertTrue(self.db.mark_journal_cycle_notification_processed(first))
        self.assertEqual([item["id"] for item in self.db.list_pending_journal_cycle_notifications()], [second])

    def test_stale_recovery_uses_run_progress_and_preserves_auditable_error(self):
        run_id = self.db.start_journal_sync("stale-book", 8, None, "scheduled")
        cycle = self.db.start_journal_school_cycle(
            "scheduled", [{"spreadsheet_id": "stale-book", "grade": 8, "term_number": 1, "run_id": run_id}]
        )
        with self.db.connection() as conn:
            conn.execute(
                "UPDATE journal_sync_runs SET progress_at=datetime('now','-31 minutes') WHERE id=?",
                (run_id,),
            )

        recovered = self.db.recover_stale_journal_school_cycles()

        self.assertEqual(len(recovered), 1)
        report = recovered[0]
        self.assertEqual(report["id"], cycle)
        self.assertEqual(report["status"], "critical")
        self.assertEqual(report["items"][0]["code"], "cycle_interrupted")
        self.assertTrue(report["items"][0]["previous_data_preserved"])


if __name__ == "__main__":
    unittest.main()
