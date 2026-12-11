import unittest
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.database import Database
from backend.handlers.school_directory_api import create_school_directory_router


class SchoolGroupArchiveTests(unittest.TestCase):
    def test_archive_requires_confirmation_and_restore_preserves_membership_identity(self):
        with TemporaryDirectory() as directory:
            database = Database(Path(directory) / "archive.db")
            database.initialize()
            group = database.create_group("Math A", "study", subject="Математика")
            student = database.create_identity("student", "Ученик Тестов")
            teacher = database.create_identity("teacher", "Учитель Тестов")
            included_student = database.create_identity("student", "Ученик по включению")
            excluded_student = database.create_identity("student", "Ученик по исключению")
            with database.connection() as connection:
                connection.execute("INSERT INTO memberships(group_id, identity_id, member_role, source, source_ref, active) VALUES (?, ?, 'student', 'test', 'roster-1', TRUE)", (group["id"], student["id"]))
                connection.execute("INSERT INTO memberships(group_id, identity_id, member_role, source, source_ref, active) VALUES (?, ?, 'student', 'test', 'roster-2', TRUE)", (group["id"], excluded_student["id"]))
                connection.execute("INSERT INTO membership_overrides(identity_id, group_id, member_role, action, reason) VALUES (?, ?, 'student', 'include', 'confirmed include')", (included_student["id"], group["id"]))
                connection.execute("INSERT INTO membership_overrides(identity_id, group_id, member_role, action, reason) VALUES (?, ?, 'student', 'exclude', 'confirmed exclude')", (excluded_student["id"], group["id"]))
                source_id = connection.execute("INSERT INTO school_sources(source_type, external_key, display_name) VALUES ('schedule', 'archive-test', 'Archive test') RETURNING id").fetchone()[0]
                sync_id = connection.execute("INSERT INTO school_sync_runs(source_id, mode, idempotency_key) VALUES (?, 'bootstrap', 'archive-test-sync') RETURNING id", (source_id,)).fetchone()[0]
                snapshot_id = connection.execute("INSERT INTO school_source_snapshots(source_id, sync_run_id, fingerprint, observed_at) VALUES (?, ?, 'archive-test-snapshot', CURRENT_TIMESTAMP) RETURNING id", (source_id, sync_id)).fetchone()[0]
                for index in range(2):
                    connection.execute("INSERT INTO schedule_lessons(source_snapshot_id, record_key, version_kind, resolved_group_ids) VALUES (?, ?, 'weekly', ?)", (snapshot_id, f'archive-lesson-{index}', json.dumps([str(group["id"])])))
                connection.execute("INSERT INTO canonical_schedule_versions(version_id, source_snapshot_id, source_fingerprint, status) VALUES ('archive-template', 'archive-source', 'archive-fingerprint', 'authoritative')")
                block_id = connection.execute("INSERT INTO canonical_schedule_blocks(version_id, block_key, status) VALUES ('archive-template', 'archive-block', 'resolved') RETURNING id").fetchone()[0]
                connection.execute("INSERT INTO canonical_schedule_assignments(block_id, ordinal, activity, metadata) VALUES (?, 0, 'История', ?)", (block_id, json.dumps({"resolved_group_id": str(group["id"])})))
            database.set_teacher_assignment(teacher["id"], group["id"], "Математика", True, None)
            database.set_teacher_assignment(teacher["id"], group["id"], "Литература", False, None)

            preview = database.group_archive_preview(group["id"])
            self.assertEqual(preview["counts"]["active_memberships"], 2)
            self.assertEqual(preview["counts"]["assignments"], 1)
            self.assertEqual(preview["counts"]["historical_assignments"], 1)
            self.assertEqual(preview["counts"]["dated_weeks"], 2)
            self.assertEqual(preview["counts"]["canonical_template"], 1)
            self.assertFalse(preview["safe_to_archive"])
            with self.assertRaisesRegex(ValueError, "explicit confirmation"):
                database.archive_admin_group(group["id"], None)
            with database.connection() as connection:
                self.assertIsNone(connection.execute("SELECT archived_at FROM groups WHERE id = ?", (group["id"],)).fetchone()["archived_at"])

            archived = database.archive_admin_group(group["id"], None, confirm_used=True)
            self.assertTrue(archived["archived_at"])
            with self.assertRaisesRegex(ValueError, "Archived groups cannot receive new memberships"):
                database.update_student_memberships(student["id"], None, group["id"], None)
            with self.assertRaisesRegex(ValueError, "Archived groups cannot receive new memberships"):
                database.create_membership(group["id"], student["id"], "student", "test-new")
            with self.assertRaisesRegex(ValueError, "Archived groups cannot receive new teacher assignments"):
                database.set_teacher_assignment(teacher["id"], group["id"], "Математика", True, None)
            with self.assertRaisesRegex(ValueError, "archive or restore endpoint"):
                database.update_admin_group(group["id"], {"canonical": False}, None)
            restored = database.restore_admin_group(group["id"], None)
            self.assertIsNone(restored["archived_at"])
            with database.connection() as connection:
                row = connection.execute("SELECT group_id, identity_id, active FROM memberships WHERE group_id = ?", (group["id"],)).fetchone()
            self.assertEqual((row["group_id"], row["identity_id"], bool(row["active"])), (group["id"], student["id"], True))

    def test_class_transfer_preserves_one_class_and_blocks_unsafe_archive(self):
        with TemporaryDirectory() as directory:
            database = Database(Path(directory) / "classes.db")
            database.initialize()
            actor_id = database.get_or_create_user(1001, "admin")["id"]
            start = database.create_group("8A", "class")
            duplicate = database.create_group("8B", "class")
            target = database.create_group("8C", "class")
            exam = database.create_group("Physics", "exam_track", subject="Physics")
            mixed_group = database.create_group("Mixed grade", "instructional", subject="Physics", base_class_name="10")
            student = database.create_identity("student", "Fixture Student", "8A", actor_id)
            database.set_membership_override(student["id"], duplicate["id"], "student", "include", actor_id)
            database.update_student_memberships(student["id"], None, exam["id"], actor_id)
            database.update_student_memberships(student["id"], None, mixed_group["id"], actor_id, "Approved mixed-grade exception")
            with self.assertRaisesRegex(ValueError, "Transfer all active students"):
                database.archive_admin_group(start["id"], actor_id, confirm_used=True)
            with self.assertRaisesRegex(ValueError, "requires another administrative class"):
                database.update_student_memberships(student["id"], start["id"], None, actor_id)
            with self.assertRaisesRegex(ValueError, "requires another administrative class"):
                database.update_student_memberships(student["id"], start["id"], exam["id"], actor_id)

            result = database.update_student_memberships(student["id"], start["id"], target["id"], actor_id)
            self.assertTrue(result["class_transfer"])
            self.assertEqual(database.get_identity(student["id"])["class_name"], "8C")
            self.assertTrue(database.update_student_memberships(student["id"], start["id"], target["id"], actor_id)["idempotent"])
            self.assertTrue(database.archive_admin_group(start["id"], actor_id, confirm_used=True)["archived_at"])
            self.assertTrue(database.archive_admin_group(duplicate["id"], actor_id, confirm_used=True)["archived_at"])
            current = database.list_people_library_summary(kind="student")[0]
            self.assertEqual([item["id"] for item in current["base_classes"]], [target["id"]])
            self.assertEqual([item["id"] for item in current["exam_profile_memberships"]], [exam["id"]])
            self.assertEqual([item["id"] for item in current["instructional_memberships"]], [mixed_group["id"]])

            database.update_admin_identity(student["id"], {"status": "inactive"}, actor_id)
            self.assertFalse(database.list_people_library_summary(kind="student"))
            archived = database.list_people_library_summary(kind="student", include_inactive=True)[0]
            self.assertEqual(archived["id"], student["id"])
            self.assertEqual(archived["status"], "inactive")
            database.update_admin_identity(student["id"], {"display_name": "Updated Fixture", "status": "active"}, actor_id)
            restored = database.list_people_library_summary(kind="student")[0]
            self.assertEqual(restored["display_name"], "Updated Fixture")
            self.assertEqual([item["id"] for item in restored["exam_profile_memberships"]], [exam["id"]])

    def test_class_transfer_preserves_scheduled_and_expired_records(self):
        with TemporaryDirectory() as directory:
            database = Database(Path(directory) / "dated-classes.db")
            database.initialize()
            actor_id = database.get_or_create_user(1002, "admin")["id"]
            start, target, future = [database.create_group(name, "class") for name in ("8A", "8B", "8C")]
            student = database.create_identity("student", "Fixture Student", "8A", actor_id)
            with database.connection() as connection:
                # The destination has a valid include without a materialized membership.
                # Its expired exclusion and the third class's future inclusion must survive.
                expired = connection.execute("""INSERT INTO membership_overrides
                    (identity_id, group_id, member_role, action, valid_until)
                    VALUES (?, ?, 'student', 'exclude', '2000-01-01') RETURNING id""", (student["id"], target["id"])).fetchone()["id"]
                include = connection.execute("""INSERT INTO membership_overrides
                    (identity_id, group_id, member_role, action)
                    VALUES (?, ?, 'student', 'include') RETURNING id""", (student["id"], target["id"])).fetchone()["id"]
                planned = connection.execute("""INSERT INTO membership_overrides
                    (identity_id, group_id, member_role, action, valid_from)
                    VALUES (?, ?, 'student', 'include', '2099-01-01') RETURNING id""", (student["id"], future["id"])).fetchone()["id"]
                blocker = connection.execute("""INSERT INTO membership_overrides
                    (identity_id, group_id, member_role, action, valid_from)
                    VALUES (?, ?, 'student', 'exclude', '2099-01-01') RETURNING id""", (student["id"], target["id"])).fetchone()["id"]

            with self.assertRaisesRegex(ValueError, "scheduled change"):
                database.update_admin_identity(student["id"], {"class_name": "8B"}, actor_id)
            self.assertEqual(database.get_identity(student["id"])["class_name"], "8A")
            with database.connection() as connection:
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM membership_overrides WHERE active IS TRUE").fetchone()[0], 4)
                connection.execute("UPDATE membership_overrides SET active = FALSE WHERE id = ?", (blocker,))

            database.update_admin_identity(student["id"], {"class_name": "8B"}, actor_id)
            self.assertEqual(database.get_identity(student["id"])["class_name"], "8B")
            with database.connection() as connection:
                membership_count = connection.execute("SELECT COUNT(*) FROM memberships WHERE identity_id = ? AND group_id = ?",
                    (student["id"], target["id"])).fetchone()[0]
                self.assertEqual(membership_count, 0)
                for record_id in (expired, include, planned):
                    self.assertTrue(connection.execute("SELECT active FROM membership_overrides WHERE id = ?", (record_id,)).fetchone()["active"])

    def test_archive_preview_counts_references_before_migration_037(self):
        with TemporaryDirectory() as directory:
            database = Database(Path(directory) / "pre-migration.db")
            database.initialize()
            group = database.create_group("History OGE", "exam_track", subject="История")
            with database.connection() as connection:
                connection.execute("DROP TRIGGER directory_groups_revision")
                connection.execute("ALTER TABLE groups DROP COLUMN archived_at")
                connection.execute("INSERT INTO schedule_entries(entry_key, lesson_date, start_time, subject, source_hash, resolved_audience) VALUES ('h1','2026-10-01','09:00','История','hash-1',?)", (json.dumps({"canonical_group_ids": [str(group["id"])]}),))
                connection.execute("INSERT INTO schedule_entries(entry_key, lesson_date, start_time, subject, source_hash, resolved_audience) VALUES ('h2','2026-10-08','09:00','История','hash-2',?)", (json.dumps({"canonical_group_ids": [str(group["id"])]}),))
            preview = database.group_archive_preview(group["id"])
            self.assertIsNotNone(preview)
            self.assertFalse(preview["archived"])
            self.assertEqual(preview["counts"]["dated_weeks"], 2)

    def test_archive_http_route_enforces_confirmation_and_supports_restore(self):
        with TemporaryDirectory() as directory:
            database = Database(Path(directory) / "archive-api.db")
            database.initialize()
            admin = database.get_or_create_user(4491201, "admin")
            group = database.create_group("English 7", "study", subject="Английский")
            student = database.create_identity("student", "Ученик API")
            with database.connection() as connection:
                connection.execute("INSERT INTO memberships(group_id, identity_id, member_role, source, source_ref) VALUES (?, ?, 'student', 'test', 'api-roster')", (group["id"], student["id"]))
            app = FastAPI()
            app.include_router(create_school_directory_router())
            with patch.dict("os.environ", {"MY_ISLAND_SCHOOL_WORKSPACE": "1"}, clear=False), \
                    patch("backend.handlers.school_directory_api.Database", return_value=database), \
                    patch("backend.handlers.school_directory_api.school_source", return_value=database), \
                    patch("backend.handlers.school_directory_api.get_settings", return_value=SimpleNamespace()), \
                    patch.object(database, "get_admin_browser_session", return_value={"user_id": admin["id"]}):
                client = TestClient(app)
                preview = client.get(f"/api/admin/school/groups/{group['id']}/archive-preview", headers={"X-School-Admin-Session": "session"})
                self.assertEqual(preview.status_code, 200)
                self.assertTrue(preview.json()["archive_ready"])
                self.assertEqual(preview.json()["counts"]["active_memberships"], 1)
                revision = database.get_group(group["id"])["revision"]
                denied = client.post(f"/api/admin/school/groups/{group['id']}/archive", json={"expected_revision": revision}, headers={"X-School-Admin-Session": "session"})
                self.assertEqual(denied.status_code, 409)
                archived = client.post(f"/api/admin/school/groups/{group['id']}/archive", json={"confirm_used": True, "expected_revision": revision}, headers={"X-School-Admin-Session": "session"})
                self.assertEqual(archived.status_code, 200, archived.text)
                self.assertEqual(database.list_groups_admin_summary(), [])
                self.assertIsNotNone(database.list_groups_admin_summary(include_archived=True)[0]["archived_at"])
                restored = client.post(f"/api/admin/school/groups/{group['id']}/restore", json={"expected_revision": database.get_group(group["id"])["revision"]}, headers={"X-School-Admin-Session": "session"})
                self.assertEqual(restored.status_code, 200, restored.text)
                with database.connection() as connection:
                    connection.execute("DROP TRIGGER directory_groups_revision")
                    connection.execute("ALTER TABLE groups DROP COLUMN archived_at")
                pending = client.get(f"/api/admin/school/groups/{group['id']}/archive-preview", headers={"X-School-Admin-Session": "session"})
                self.assertEqual(pending.status_code, 200)
                self.assertFalse(pending.json()["archive_ready"])
                self.assertEqual(pending.json()["counts"]["active_memberships"], 1)


if __name__ == "__main__":
    unittest.main()
