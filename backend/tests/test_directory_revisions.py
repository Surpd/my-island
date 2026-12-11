"""Synthetic two-session directory edits on SQLite and a dedicated PostgreSQL 17 database."""
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path
from threading import Barrier
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from backend.database import Database
from backend.handlers.api import create_router
from backend.services.directory_revisions import add_group_members, directory_edit, directory_history


class RevisionContract:
    def setUp(self):
        self.suffix = uuid4().hex[:14]
        self.actor = self.db.get_or_create_user(int(self.suffix, 16), "admin")["id"]
        self.teacher = self.db.create_identity("teacher", "Fixture " + self.suffix)["id"]
        self.group = self.db.create_group("G " + self.suffix, "instructional")["id"]

    def revision(self, entity=None):
        return self.db.get_identity(entity or self.teacher)["revision"]

    def test_history_records_safe_values_without_private_text(self):
        with directory_edit(self.db, "identities", self.teacher, self.revision(), self.actor) as db:
            with db.connection() as connection:
                db.execute(connection, "UPDATE identities SET status='inactive',admin_note=? WHERE id=?", ("private fixture note", self.teacher))
        item = directory_history(self.db, "identities", self.teacher)["items"][0]
        self.assertEqual(item["field_values"], {"status": {"before": "active", "after": "inactive"}})
        self.assertNotIn("private fixture note", str(item))

    def test_homeroom_relation_invalidates_teacher_and_class(self):
        group = self.db.create_group("C " + self.suffix, "class")
        before = self.revision()
        with directory_edit(self.db, "identities", self.teacher, before, self.actor) as db:
            db.set_homeroom_assignment(self.teacher, group["id"], True, self.actor)
        self.assertGreater(self.revision(), before)
        self.assertGreater(self.db.get_group(group["id"])["revision"], group["revision"])
        row = directory_history(self.db, "groups", group["id"])["items"][0]
        self.assertEqual(row["actor_id"], str(self.actor))
        self.assertEqual(row["changed_fields"], ["homeroom_assignments"])
        self.assertIsNone(row["field_values"]["active"]["before"])
        self.assertTrue(row["field_values"]["active"]["after"])

    def test_concurrent_subject_replacement_has_one_winner_and_stale_retry(self):
        start = Barrier(2)
        rev = self.revision()

        def save(subject):
            start.wait(10)
            try:
                with directory_edit(self.db, "identities", self.teacher, rev, self.actor) as db:
                    db.update_admin_identity(self.teacher, {"subjects": [subject]}, self.actor)
                return 200, subject
            except HTTPException as error:
                self.assertEqual(error.detail["code"], "directory_revision_conflict")
                return error.status_code, subject

        with ThreadPoolExecutor(2) as pool:
            results = sorted(pool.map(save, ["Synthetic A", "Synthetic B"]))
        self.assertEqual([status for status, _ in results], [200, 409])
        self.assertEqual(self.db.list_teacher_subjects(self.teacher), [results[0][1]])
        history = directory_history(self.db, "identities", self.teacher)["items"]
        self.assertEqual(history[0]["actor_id"], str(self.actor))
        self.assertEqual(history[0]["changed_fields"], ["subjects"])
        self.assertTrue(history[0]["changed_at"])
        current = self.revision()
        with directory_edit(self.db, "identities", self.teacher, current, self.actor) as db:
            db.update_admin_identity(self.teacher, {"subjects": [results[0][1]]}, self.actor)
        self.assertEqual(current, self.revision())

    def test_lesson_field_history_commits_with_cas_and_rolls_back_on_history_failure(self):
        from backend.services.schedule_experiments import (
            ExperimentConflict, _write_experiment_revision, create_experiment, experiment_change_history, get_experiment,
        )
        db = Database(database_url=self.db.database_url, autocommit=True) if self.db.database_url else self.db
        draft = create_experiment(db, name="History " + self.suffix, source="empty")
        lesson = {"id": "fixture-lesson", "day": 1, "room": "Private fixture value", "subject": "Private title"}
        first = _write_experiment_revision(db, draft["id"], draft["revision"], {**draft["payload"], "lessons": [lesson]},
                                           actor_user_id=self.actor)
        second_payload = {**first["payload"], "lessons": [{**lesson, "day": 3, "room": "Second private value"}]}
        second = _write_experiment_revision(db, draft["id"], first["revision"], second_payload, actor_user_id=self.actor)
        history = experiment_change_history(db, draft["id"], draft["revision"])["items"]
        self.assertEqual(history[0]["actor_id"], str(self.actor))
        self.assertEqual(history[0]["changed_fields"], [{"lesson_id": "fixture-lesson", "operation": "edited", "fields": ["day", "room"]}])
        self.assertEqual(history[0]["field_values"], {"fixture-lesson": {"day": {"before": 1, "after": 3}}})
        self.assertEqual(history[1]["changed_fields"][0]["operation"], "added")
        self.assertNotIn("Private", str(history))
        with self.assertRaises(ExperimentConflict):
            _write_experiment_revision(db, draft["id"], first["revision"], draft["payload"], actor_user_id=self.actor)
        execute = db.execute
        def fail_history(connection, statement, params=()):
            if "INSERT INTO directory_edit_history" in statement:
                raise RuntimeError("fixture history failure")
            return execute(connection, statement, params)
        with patch.object(db, "execute", side_effect=fail_history), self.assertRaisesRegex(RuntimeError, "fixture history"):
            _write_experiment_revision(db, draft["id"], second["revision"], draft["payload"], actor_user_id=self.actor)
        self.assertEqual(get_experiment(db, draft["id"])["revision"], second["revision"])
        self.assertEqual(experiment_change_history(db, draft["id"], second["revision"])["items"], [])

    def test_related_assignment_invalidates_both_cards_and_rolls_back(self):
        before = self.revision()
        group_revision = self.db.get_group(self.group)["revision"]
        with self.assertRaisesRegex(ValueError, "synthetic"):
            with directory_edit(self.db, "identities", self.teacher, before, self.actor) as db:
                db.set_teacher_assignment(self.teacher, self.group, "Math", True, self.actor)
                raise ValueError("synthetic failure after relation write")
        self.assertEqual(before, self.revision())
        self.assertEqual(group_revision, self.db.get_group(self.group)["revision"])
        with directory_edit(self.db, "identities", self.teacher, before, self.actor) as db:
            db.set_teacher_assignment(self.teacher, self.group, "Math", True, self.actor)
        with self.assertRaises(HTTPException) as stale:
            with directory_edit(self.db, "groups", self.group, group_revision, self.actor):
                self.fail("stale group opened")
        self.assertEqual(stale.exception.status_code, 409)
        self.assertEqual(directory_history(self.db, "groups", self.group)["items"][0]["changed_fields"], ["assignments"])

    def test_subgroup_transfer_preserves_dated_membership_records(self):
        student = self.db.create_identity("student", "Membership " + self.suffix)["id"]
        source = self.group
        target = self.db.create_group("Target " + self.suffix, "instructional")["id"]
        imported = self.db.create_membership(source, student, "student", "official_import", "roster:1")["id"]
        with self.db.connection() as connection:
            expired_membership = self.db.execute(connection, """INSERT INTO memberships
                (group_id, identity_id, member_role, source, source_ref, valid_until)
                VALUES (?, ?, 'student', 'admin_override', 'historic:1', '2000-01-01') RETURNING id""", (source, student)).fetchone()["id"]
            expired_target_membership = self.db.execute(connection, """INSERT INTO memberships
                (group_id, identity_id, member_role, source, source_ref, valid_until)
                VALUES (?, ?, 'student', 'admin_override', 'historic:2', '2000-01-01') RETURNING id""", (target, student)).fetchone()["id"]
            expired_override = self.db.execute(connection, """INSERT INTO membership_overrides
                (identity_id, group_id, member_role, action, valid_until)
                VALUES (?, ?, 'student', 'include', '2000-01-01') RETURNING id""", (student, target)).fetchone()["id"]
            expired_exclusion = self.db.execute(connection, """INSERT INTO membership_overrides
                (identity_id, group_id, member_role, action, valid_until)
                VALUES (?, ?, 'student', 'exclude', '2000-01-01') RETURNING id""", (student, target)).fetchone()["id"]
            future_override = self.db.execute(connection, """INSERT INTO membership_overrides
                (identity_id, group_id, member_role, action, valid_from)
                VALUES (?, ?, 'student', 'exclude', '2099-01-01') RETURNING id""", (student, source)).fetchone()["id"]
            future_membership = self.db.execute(connection, """INSERT INTO memberships
                (group_id, identity_id, member_role, source, source_ref, valid_from)
                VALUES (?, ?, 'student', 'admin_override', 'scheduled:1', '2099-01-01') RETURNING id""", (target, student)).fetchone()["id"]

        before = self.revision(student)
        with self.assertRaisesRegex(ValueError, "scheduled change"):
            self.db.update_student_memberships(student, source, target, self.actor)
        with self.assertRaisesRegex(ValueError, "scheduled change"):
            self.db.set_membership_override(student, source, "student", "exclude", self.actor)
        self.assertEqual(self.revision(student), before)
        with self.db.connection() as connection:
            self.db.execute(connection, "UPDATE membership_overrides SET active = FALSE WHERE id = ?", (future_override,))
        with self.assertRaisesRegex(ValueError, "scheduled change"):
            self.db.update_student_memberships(student, source, target, self.actor)
        with self.assertRaisesRegex(ValueError, "scheduled change"):
            self.db.set_membership_override(student, target, "student", "include", self.actor)
        with self.db.connection() as connection:
            self.assertTrue(self.db.execute(connection, "SELECT active FROM memberships WHERE id = ?", (future_membership,)).fetchone()["active"])
            self.db.execute(connection, "UPDATE memberships SET active = FALSE WHERE id = ?", (future_membership,))

        explicit_exclusion = self.db.set_membership_override(student, target, "student", "exclude", self.actor)
        self.assertEqual(explicit_exclusion["action"], "exclude")
        self.assertEqual(self.db.list_group_students(target), [])
        result = self.db.update_student_memberships(student, source, target, self.actor)
        self.assertFalse(result["idempotent"])
        self.assertTrue(self.db.update_student_memberships(student, source, target, self.actor)["idempotent"])
        with self.db.connection() as connection:
            for membership_id in (imported, expired_membership, expired_target_membership):
                self.assertTrue(self.db.execute(connection, "SELECT active FROM memberships WHERE id = ?", (membership_id,)).fetchone()["active"])
            for override_id in (expired_override, expired_exclusion):
                self.assertTrue(self.db.execute(connection, "SELECT active FROM membership_overrides WHERE id = ?", (override_id,)).fetchone()["active"])
            new_target = self.db.execute(connection, """SELECT source_ref FROM memberships WHERE group_id = ? AND identity_id = ?
                AND valid_from IS NULL AND valid_until IS NULL AND active IS TRUE""", (target, student)).fetchall()
            self.assertEqual(len(new_target), 1)
            self.assertTrue(new_target[0]["source_ref"].startswith("membership_override:"))
        self.assertEqual(self.db.list_group_students(source), [])
        self.assertEqual([row["id"] for row in self.db.list_group_students(target)], [student])

    def test_batch_memberships_and_group_fields_roll_back_together(self):
        student = self.db.create_identity("student", "Fixture student " + self.suffix)["id"]
        group_rev = self.db.get_group(self.group)["revision"]
        with self.assertRaises(HTTPException):
            with directory_edit(self.db, "groups", self.group, group_rev, self.actor) as db:
                db.update_admin_group(self.group, {"comment": "rollback"}, self.actor)
                add_group_members(db, self.group, [{"identity_id": str(student), "expected_revision": self.revision(student) + 1}], self.actor)
        self.assertEqual(self.db.get_group(self.group)["revision"], group_rev)
        self.assertIsNone(self.db.get_group(self.group)["admin_note"])
        student_rev = self.revision(student)
        with directory_edit(self.db, "groups", self.group, group_rev, self.actor) as db:
            add_group_members(db, self.group, [{"identity_id": str(student), "expected_revision": student_rev}], self.actor)
        self.assertGreater(self.revision(student), student_rev)
        self.assertGreater(self.db.get_group(self.group)["revision"], group_rev)


class SQLiteDirectoryTests(RevisionContract, unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.db = Database(Path(temporary.name) / "directory.db")
        self.db.initialize()
        super().setUp()

    def test_history_permissions_conflict_and_missing_revision(self):
        with self.db.connection() as connection:
            connection.execute("INSERT OR IGNORE INTO user_roles(user_id,role) VALUES (?,'admin')", (self.actor,))
        code, _ = self.db.create_admin_login_challenge(self.actor)
        token, _ = self.db.consume_admin_login_challenge(code)
        app = FastAPI()
        app.include_router(create_router(self.db))
        client = TestClient(app)
        headers = {"X-Dev-Auth": f"browser:{token}"}
        homeroom = "/api/admin/homeroom-assignments"
        group = self.db.create_group("Class " + self.suffix, "class")
        payload = {"teacher_identity_id": str(self.teacher), "group_id": str(group["id"])}
        self.assertEqual(client.post(homeroom, headers=headers, json=payload).status_code, 428)
        payload.update(expected_revision=self.revision(), expected_group_revision=group["revision"])
        self.assertEqual(client.post(homeroom, headers=headers, json=payload).status_code, 200)
        self.assertEqual(client.post(homeroom, headers=headers, json=payload).status_code, 409)
        path = f"/api/admin/people/{self.teacher}"
        history = f"/api/admin/directory/history/identities/{self.teacher}"
        self.assertIn(client.get(history).status_code, (401, 403))
        self.assertEqual(client.patch(path, headers=headers, json={"comment": "x"}).status_code, 428)
        rev = self.revision()
        first = client.patch(path, headers=headers, json={"comment": "private fixture", "expected_revision": rev})
        self.assertEqual(first.status_code, 200, first.text)
        conflict = client.patch(path, headers=headers, json={"comment": "other", "expected_revision": rev})
        self.assertEqual(conflict.status_code, 409, conflict.text)
        self.assertEqual(conflict.json()["detail"]["current"]["revision"], first.json()["revision"])
        result = client.get(history, headers=headers)
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()["items"][0]["changed_fields"], ["admin_note"])
        self.assertNotIn("private fixture", result.text)


URL = os.getenv("MY_ISLAND_DIRECTORY_TEST_DATABASE_URL", "")


@unittest.skipUnless(URL, "requires isolated directory PostgreSQL fixture")
class PostgresDirectoryTests(RevisionContract, unittest.TestCase):
    def test_export_reads_only_effective_selections_for_the_school_year(self):
        from backend.services.school_experiment_workspace import school_editor_directory

        student = self.db.create_identity("student", "Fixture " + self.suffix)["id"]
        with self.db.connection() as connection:
            for subject, year, active, start, end in (
                ("on the boundary", "2026/27", True, "2026-09-01", "2026-09-01"),
                ("future", "2026/27", True, "2026-09-02", None),
                ("expired", "2026/27", True, None, "2026-08-31"),
                ("previous year", "2025/26", True, None, None),
                ("inactive", "2026/27", False, None, None),
            ):
                self.db.execute(connection, """INSERT INTO student_selection_facts
                    (identity_id, academic_year, grade_level, subject, selection_kind, source, source_ref,
                     active, valid_from, valid_until) VALUES (?, ?, '10', ?, 'ege_profile', 'fixture', ?, ?, ?, ?)""",
                    (student, year, subject, self.suffix, active, start, end))
        directory = school_editor_directory(self.db, exam_selection_date=date(2026, 9, 1))
        choices = [row for row in directory["exam_selections"] if str(row["identity_id"]) == str(student)]
        self.assertEqual([(row["grade_level"], row["subject"]) for row in choices], [("10", "on the boundary")])

    def test_import_failure_rolls_back_on_autocommit_connection(self):
        from backend.services.directory_revisions import directory_import_connection
        database = Database(database_url=URL, autocommit=True)
        revision = self.revision()
        with self.assertRaisesRegex(RuntimeError, "interrupted import"):
            with directory_import_connection(database) as connection:
                database.execute(connection, "UPDATE identities SET status='inactive' WHERE id=?", (self.teacher,))
                raise RuntimeError("interrupted import")
        self.assertEqual(self.revision(), revision)

    @classmethod
    def setUpClass(cls):
        target = urlsplit(URL)
        if (target.hostname not in {"127.0.0.1", "localhost"} or target.port != 55438
                or target.path != "/my_island_directory_check" or target.query):
            raise RuntimeError("Use the dedicated loopback directory fixture")
        cls.db = Database(database_url=URL)
        with cls.db.connection() as connection:
            version = connection.execute("SELECT current_setting('server_version_num')::integer AS v").fetchone()["v"]
            if version // 10000 != 17:
                raise RuntimeError("Requires PostgreSQL 17")
