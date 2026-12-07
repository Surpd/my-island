import json
import tempfile
import unittest
from pathlib import Path

from backend.database import Database
from backend.services.classroom_matching import suggest_audience


class ClassroomAudienceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = Database(Path(self.tmp.name) / "classroom.db")
        self.db.initialize()
        with self.db.connection() as conn:
            self.group_id = conn.execute("INSERT INTO groups(name,group_type,display_name,subject,base_class_name) VALUES(?,?,?,?,?) RETURNING id",
                                         ("math-9a", "instructional", "Математика 9А", "Математика", "9А")).fetchone()[0]
        self.first = self.db.upsert_discovered_classroom_course({"external_id":"g-1","title":"Математика 9А","state":"ACTIVE"})
        self.second = self.db.upsert_discovered_classroom_course({"external_id":"g-2","title":"Math 9A","state":"ACTIVE"})

    def tearDown(self):
        self.tmp.cleanup()

    def test_discovery_is_idempotent_and_preserves_opt_out_and_manual_mapping(self):
        mapped = self.db.update_classroom_course_mapping(self.first["id"], enabled=True,
            audience_rule={"kind":"groups","group_ids":[str(self.group_id)],"grade_levels":[],"exclude_group_ids":[]},subject="Математика",expected_revision=1)
        self.assertEqual(mapped["mapping_source"], "manual")
        self.db.update_classroom_course_mapping(self.second["id"], enabled=False,expected_revision=1)
        self.db.upsert_discovered_classroom_course({"external_id":"g-1","title":"Обновлённое название","state":"ACTIVE"})
        self.db.upsert_discovered_classroom_course({"external_id":"g-2","title":"Math 9A","state":"ACTIVE"})
        courses={row["external_course_id"]:row for row in self.db.list_classroom_courses()}
        self.assertEqual(courses["g-1"]["audience_rule"], mapped["audience_rule"])
        self.assertEqual(courses["g-1"]["mapping_source"], "manual")
        self.assertEqual(courses["g-2"]["enabled"], 0)
        self.assertEqual(len(courses), 2)

    def test_mapping_revision_rejects_stale_update_and_audits(self):
        self.db.update_classroom_course_mapping(self.first["id"],enabled=False,expected_revision=1)
        with self.assertRaises(RuntimeError):
            self.db.update_classroom_course_mapping(self.first["id"],enabled=True,expected_revision=1)
        with self.db.connection() as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM audit_log WHERE entity_type='classroom_course'").fetchone()[0],1)

    def test_suggestion_confirmation_is_bulk_atomic_and_manual_mapping_is_protected(self):
        count=self.db.bulk_confirm_classroom_suggestions(
            {str(self.first["id"]):{"audience":{"kind":"groups","group_ids":[str(self.group_id)]},"subject":"Математика"},
             str(self.second["id"]):{"audience":{"kind":"groups","group_ids":[str(self.group_id)]},"subject":"Математика"}},
            {str(self.first["id"]):1,str(self.second["id"]):1},None)
        self.assertEqual(count,2)
        rows={row["external_course_id"]:row for row in self.db.list_classroom_courses()}
        self.assertEqual(rows["g-1"]["mapping_source"],"manual")
        self.assertTrue(rows["g-2"]["enabled"])
        self.assertEqual(rows["g-2"]["subject"],"Математика")
        with self.assertRaises(RuntimeError):
            self.db.bulk_confirm_classroom_suggestions({str(self.first["id"]):{"audience":{"kind":"groups","group_ids":[str(self.group_id)]}}},
                {str(self.first["id"]):rows["g-1"]["mapping_revision"]},None)

    def test_course_oauth_is_separate_from_google_sheets_oauth(self):
        self.db.save_google_oauth_credential("sheets-cipher","sheets@example.test","sheets-scope")
        self.db.save_classroom_oauth_credential("classroom-cipher","school@example.test","classroom-scope")
        self.assertEqual(self.db.get_google_oauth_credential()["account_email"],"sheets@example.test")
        self.assertEqual(self.db.get_classroom_oauth_credential()["account_email"],"school@example.test")
        self.db.create_google_oauth_state("hash", "admin-1", 9999999999, integration="classroom")
        self.assertEqual(self.db.consume_google_oauth_state("hash"),{"actor_user_id":"admin-1","integration":"classroom"})

    def test_matching_explains_class_subject_overlap(self):
        groups=self.db.list_groups_admin()
        suggestion=suggest_audience({"title":"Математика — 9А, подготовка"},groups)
        self.assertEqual(suggestion["audience"]["group_ids"],[str(self.group_id)])
        self.assertTrue(suggestion["reasons"])

    def test_legacy_mapping_waits_for_fresh_classroom_snapshot(self):
        legacy=self.db.upsert_classroom_course({"external_id":"legacy","title":"Старый курс"},"school@example.test",group_id=self.group_id)
        self.db.initialize()
        stored=self.db.get_classroom_course(legacy["id"])
        self.assertTrue(stored["enabled"])
        self.assertEqual(stored["mapping_source"],"manual")
        self.assertIsNone(stored["last_synced_at"])
        self.assertIsNone(stored["external_state"])

    def test_classroom_sync_lock_is_nonblocking(self):
        with self.db.classroom_sync_lock() as acquired:
            self.assertTrue(acquired)
            with self.db.classroom_sync_lock() as duplicate:
                self.assertFalse(duplicate)


if __name__ == "__main__":
    unittest.main()
