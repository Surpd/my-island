import hashlib
import hmac
import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
from urllib.parse import urlencode

from backend.database import Database
from backend.config import Settings
from backend.services.auth import AuthError, resolve_auth, verify_telegram_init_data
from backend.services.google_live import GoogleLiveClient, GoogleTokenStore, load_google_client, refresh_token
from backend.services.google_classroom_sync import sync_classroom_course
from backend.services.account_access import AccessError, bootstrap_manager, review_claim
from backend.services.identity import claim_identity
from backend.services.google_sheets import parse_school_schedule_values, sheet_values_to_rows
from backend.services.google_oauth import build_google_authorization_url
from backend.services.schedule_import import sync_schedule, sync_schedule_with_stats


class AuthTests(unittest.TestCase):
    def test_dev_auth_requires_explicit_flag_and_header(self):
        os.environ["APP_ENV"] = "development"
        os.environ["DEV_AUTH_ENABLED"] = "true"
        self.assertTrue(resolve_auth(None, "student:1")["dev"])
        with self.assertRaises(AuthError):
            resolve_auth(None, "student:2")

    def test_production_never_accepts_dev_header(self):
        os.environ["APP_ENV"] = "production"
        os.environ["DEV_AUTH_ENABLED"] = "true"
        with self.assertRaises(AuthError):
            resolve_auth(None, "student:1")
        os.environ["APP_ENV"] = "development"

    def test_signed_init_data(self):
        token = "test-token"
        fields = {"auth_date": str(int(time.time())), "user": json.dumps({"id": 42})}
        check = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
        secret = hmac.new(b"WebAppData", token.encode(), hashlib.sha256).digest()
        fields["hash"] = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
        self.assertEqual(verify_telegram_init_data(urlencode(fields), token)["id"], 42)

    def test_google_consent_prompt_is_explicit_only(self):
        settings = Settings("development", True, "", None, "data/test.db", ("http://localhost:3000",), None, None, "sheet", None, "client", "secret", "http://localhost:8000/api/integrations/google/callback", None)
        ordinary = build_google_authorization_url(settings, "state")
        self.assertIn("access_type=offline", ordinary)
        self.assertIn("include_granted_scopes=true", ordinary)
        self.assertIn("login_hint=antischool.island%40gmail.com", ordinary)
        self.assertNotIn("prompt=consent", ordinary)
        self.assertIn("prompt=consent", build_google_authorization_url(settings, "state", prompt="consent"))

    def test_google_refresh_preserves_rotated_credentials_in_database(self):
        from cryptography.fernet import Fernet
        from backend.services.google_contract import GoogleIntegrationConfig

        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "google.db"))
            database.initialize()
            store = GoogleTokenStore(database=database, encryption_key=Fernet.generate_key().decode("ascii"))
            store.save({"access_token": "old-access", "refresh_token": "old-refresh", "scope": "openid email https://www.googleapis.com/auth/spreadsheets.readonly", "expires_at": 0, "google_account_email": "antischool.island@gmail.com"}, account_email="antischool.island@gmail.com")
            client = GoogleLiveClient(GoogleIntegrationConfig(None, None, "client", "secret", "https://api.test/callback"), store.load(), store)
            rotated = {"access_token": "new-access", "refresh_token": "new-refresh", "scope": "openid email https://www.googleapis.com/auth/spreadsheets.readonly", "expires_in": 3600, "expires_at": 0, "google_account_email": "antischool.island@gmail.com"}
            with patch("backend.services.google_live.refresh_token", return_value=rotated):
                self.assertEqual(client._access_token(), "new-access")
            self.assertEqual(store.load()["refresh_token"], "new-refresh")

    def test_google_refresh_keeps_old_refresh_token_when_google_omits_rotation(self):
        from backend.services.google_contract import GoogleIntegrationConfig

        config = GoogleIntegrationConfig(None, None, "client", "secret", "https://api.test/callback")
        with patch("backend.services.google_live._request_json", return_value={"access_token": "new-access", "expires_in": 3600}):
            token = refresh_token(config, {"refresh_token": "still-valid", "scope": "openid email"})
        self.assertEqual(token["refresh_token"], "still-valid")

    def test_google_environment_bootstrap_is_verified_then_persisted_in_database(self):
        from cryptography.fernet import Fernet
        from backend.services.google_contract import GoogleIntegrationConfig

        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "google.db"))
            database.initialize()
            store = GoogleTokenStore(database=database, encryption_key=Fernet.generate_key().decode("ascii"))
            config = GoogleIntegrationConfig(None, None, "client", "secret", "https://api.test/callback")
            with patch.dict(os.environ, {
                "GOOGLE_OAUTH_REFRESH_TOKEN": "bootstrap-refresh",
                "GOOGLE_OAUTH_GRANTED_SCOPES": "openid email https://www.googleapis.com/auth/spreadsheets.readonly",
            }), patch("backend.services.google_live._request_json", side_effect=[
                {"access_token": "bootstrap-access", "expires_in": 3600, "refresh_token": "bootstrap-refresh", "scope": "openid email https://www.googleapis.com/auth/spreadsheets.readonly"},
                {"email": "antischool.island@gmail.com"},
            ]):
                client, email = load_google_client(config, store, "antischool.island@gmail.com")
            self.assertEqual(email, "antischool.island@gmail.com")
            self.assertEqual(client.token["refresh_token"], "bootstrap-refresh")
            self.assertEqual(store.load()["refresh_token"], "bootstrap-refresh")

    def test_google_token_store_round_trips_refresh_token(self):
        with tempfile.TemporaryDirectory() as directory:
            store = GoogleTokenStore(os.path.join(directory, "google-token.json"))
            store.save({"access_token": "access", "refresh_token": "refresh", "expires_at": 1})
            self.assertTrue(store.has_refresh_token())
            self.assertEqual(store.load()["refresh_token"], "refresh")

    def test_google_token_store_encrypts_production_credential_in_database(self):
        from cryptography.fernet import Fernet

        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "google.db"))
            database.initialize()
            key = Fernet.generate_key().decode("ascii")
            store = GoogleTokenStore(database=database, encryption_key=key)
            store.save({"refresh_token": "secret-refresh", "scope": "openid sheets"}, account_email="antischool.island@gmail.com")
            stored = database.get_google_oauth_credential()
            self.assertNotIn("secret-refresh", stored["token_ciphertext"])
            self.assertEqual(stored["account_email"], "antischool.island@gmail.com")
            self.assertEqual(store.load()["refresh_token"], "secret-refresh")

    def test_google_oauth_state_is_single_use_and_expires(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "google.db"))
            database.initialize()
            state_hash = hashlib.sha256(b"one-time-state").hexdigest()
            database.create_google_oauth_state(state_hash, "admin-1", int(time.time()) + 30)
            self.assertEqual(database.consume_google_oauth_state(state_hash), "admin-1")
            self.assertIsNone(database.consume_google_oauth_state(state_hash))
            expired_hash = hashlib.sha256(b"expired-state").hexdigest()
            database.create_google_oauth_state(expired_hash, "admin-1", int(time.time()) - 1)
            self.assertIsNone(database.consume_google_oauth_state(expired_hash))

    def test_roles_are_additive_and_preview_is_actor_bound(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            admin = database.get_or_create_user(700, "teacher")
            self.assertEqual(bootstrap_manager(database, (700,)), admin["id"])
            self.assertEqual(set(database.list_user_roles(admin["id"])), {"teacher", "admin"})
            with database.connection() as connection:
                identity = connection.execute("INSERT INTO identities(kind, display_name, class_name) VALUES ('student', 'Preview Student', '9-Д') RETURNING id").fetchone()[0]
                student = connection.execute("INSERT INTO users(telegram_user_id, role, identity_id) VALUES (701, 'student', ?) RETURNING id", (identity,)).fetchone()[0]
            self.assertEqual(database.get_user_by_id(f"identity:{identity}")["id"], student)
            preview = database.create_student_preview(admin["id"], student, "2099-01-01 10:00:00", "2099-01-01 11:00:00")
            self.assertIsNotNone(database.get_active_student_preview(preview["id"], admin["id"]))
            self.assertIsNone(database.get_active_student_preview(preview["id"], student))
            self.assertTrue(database.end_student_preview(preview["id"], admin["id"]))
            self.assertIsNone(database.get_active_student_preview(preview["id"], admin["id"]))
            with database.connection() as connection:
                unlinked_identity = connection.execute("INSERT INTO identities(kind, display_name, class_name) VALUES ('student', 'Unlinked Student', '11') RETURNING id").fetchone()[0]
            virtual = database.get_student_identity(unlinked_identity)
            self.assertEqual(virtual["id"], f"identity:{unlinked_identity}")
            self.assertEqual(database.get_student_profile(virtual["id"])["user"]["display_name"], "Unlinked Student")
            virtual_preview = database.create_student_preview(admin["id"], admin["id"], "2099-01-01 10:00:00", "2099-01-01 11:00:00", target_identity_id=unlinked_identity)
            self.assertEqual(database.get_active_student_preview(virtual_preview["id"], admin["id"])["target_identity_id"], unlinked_identity)


class ScheduleTests(unittest.TestCase):
    def test_sheet_headers_are_normalized_deterministically(self):
        values = [["Дата", "Время", "Предмет", "Кабинет"], ["2026-09-05", "10:55", "Математика", "17"]]
        self.assertEqual(sheet_values_to_rows(values), [{"date": "2026-09-05", "start_time": "10:55", "subject": "Математика", "room": "17"}])

    def test_sheet_without_required_columns_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "missing required columns"):
            sheet_values_to_rows([["Дата", "Предмет"], ["2026-09-05", "Математика"]])

    def test_failed_import_keeps_last_valid_schedule(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            valid = [{"date": "2026-09-05", "start_time": "10:55", "subject": "Математика"}]
            self.assertEqual(sync_schedule(database, valid), 1)
            with self.assertRaises(ValueError):
                sync_schedule(database, [{"date": "not-a-date", "start_time": "10:55", "subject": "Физика"}])
            with database.connection() as connection:
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM schedule_entries").fetchone()[0], 1)

    def test_archived_schedule_is_outside_runtime_reads(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            sync_schedule(database, [{"date": "2026-09-05", "start_time": "10:55", "subject": "Математика"}])
            with database.connection() as connection:
                connection.execute("UPDATE schedule_entries SET archived = 1")
            self.assertEqual(database.list_schedule_entries("2026-09-05"), [])

    def test_school_matrix_parser_uses_date_time_and_class_headers(self):
        values = [
            ["", "9-C", "9-D"],
            ["07.09", "Пн", "Пн"],
            ["9:00 - 9:45", "Математика\nДмитрий\nкаб.17", ""],
        ]
        rows = parse_school_schedule_values(values, sheet_title="7-11 Сентября", spreadsheet_title="Расписание 2026/27")
        self.assertEqual(rows[0]["date"], "2026-09-07")
        self.assertEqual(rows[0]["audience"], "9-C")
        self.assertEqual(rows[0]["teacher"], "Дмитрий")
        self.assertEqual(rows[0]["room"], "каб.17")

    def test_school_matrix_inherits_blank_columns_and_keeps_subgroup_separate(self):
        values = [
            ["", "9-А", "", "9-Д", ""],
            ["07.09", "Пн", "Пн", "Пн", "Пн"],
            ["9:00 - 9:45", "Русский ЕВ\nкаб.6", "Матем С ДФ\nкаб.10", "История Анна\nкаб.8", "Инфор ОГЭ Тарас\nкаб.10"],
        ]
        rows = parse_school_schedule_values(values, sheet_title="7-11 Сентября", spreadsheet_title="Расписание 2026/27")
        self.assertEqual([row["audience"] for row in rows], ["9-А", "9-А", "9-Д", "9-Д"])
        self.assertEqual(rows[1]["subject"], "Математика")
        self.assertEqual(rows[1]["subject_subgroup"], "C")
        self.assertEqual(rows[3]["audience"], "9-Д")
        self.assertEqual(rows[3]["exam_track"], "ОГЭ")

    def test_student_schedule_scope_is_group_and_subgroup_isolated(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            with database.connection() as connection:
                identity = connection.execute("INSERT INTO identities(kind, display_name, class_name) VALUES ('student', 'Student One', '9-Д') RETURNING id").fetchone()[0]
                user = connection.execute("INSERT INTO users(telegram_user_id, role, identity_id) VALUES (501, 'student', ?) RETURNING id", (identity,)).fetchone()[0]
            base = database.create_group("9-Д", "class")
            subgroup = database.create_group("9-C Математика", "subject_subgroup")
            other = database.create_group("9-А", "class")
            database.create_membership(base["id"], identity, "student", "admin_override")
            database.create_membership(subgroup["id"], identity, "student", "admin_override")
            database.map_group_schedule_audience(base["id"], "9-Д")
            database.map_group_schedule_audience(subgroup["id"], "9-Д", subject="Математика", subject_subgroup="C")
            database.map_group_schedule_audience(other["id"], "9-А")
            sync_schedule(database, [
                {"date": "2026-09-07", "start_time": "09:00", "subject": "Русский язык", "audience": "9-Д"},
                {"date": "2026-09-07", "start_time": "10:00", "subject": "Математика", "audience": "9-Д", "subject_subgroup": "C"},
                {"date": "2026-09-07", "start_time": "11:00", "subject": "Математика", "audience": "9-Д", "subject_subgroup": "B"},
                {"date": "2026-09-07", "start_time": "12:00", "subject": "Русский язык", "audience": "9-А"},
            ])
            rows = database.list_schedule_entries_for_user(user, "2026-09-07")
            self.assertEqual([(row["start_time"], row["subject_subgroup"]) for row in rows], [("09:00", ""), ("10:00", "C")])
            profile = database.get_student_profile(user)
            scopes = {group["name"]: group["scope_kind"] for group in profile["groups"]}
            self.assertEqual(scopes, {"9-C Математика": "subject_subgroup", "9-Д": "base_class"})

    def test_incremental_schedule_stats_reuse_change_and_remove_cells(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            base = [
                {"date": "2026-09-07", "start_time": "09:00", "subject": "Русский язык", "audience": "9-Д", "raw_source": {"sheet": "week", "coordinate": "M3", "cell": "Русский"}},
                {"date": "2026-09-07", "start_time": "10:00", "subject": "Математика", "audience": "9-Д", "raw_source": {"sheet": "week", "coordinate": "N3", "cell": "Матем С"}},
            ]
            self.assertEqual(sync_schedule_with_stats(database, base)["new"], 2)
            self.assertEqual(sync_schedule_with_stats(database, base)["unchanged"], 2)
            changed = [dict(base[0], subject="История"), base[1]]
            stats = sync_schedule_with_stats(database, changed)
            self.assertEqual((stats["changed"], stats["unchanged"], stats["removed"]), (1, 1, 0))
            stats = sync_schedule_with_stats(database, [changed[0]])
            self.assertEqual(stats["removed"], 1)


class ClassroomSyncTests(unittest.TestCase):
    def test_classroom_sync_requires_explicit_internal_mapping(self):
        class EmptyClient:
            def coursework(self, course_id):
                return []

            def coursework_materials(self, course_id):
                return []

            def student_submissions(self, course_id, coursework_id):
                return []

        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            with self.assertRaisesRegex(ValueError, "explicit internal group mapping"):
                sync_classroom_course(database, EmptyClient(), {"id": "course-1", "name": "Новый курс"}, teacher_account="teacher@example.test")

    def test_classroom_sync_is_idempotent_and_keeps_materials_separate(self):
        class FakeClient:
            def coursework(self, course_id):
                return [{"id": "cw-1", "title": "Домашнее задание", "materials": [{"link": {"url": "https://example.test/task"}}], "state": "PUBLISHED", "maxPoints": 5}]

            def coursework_materials(self, course_id):
                return [{"id": "material-1", "title": "Памятка", "materials": [{"link": {"url": "https://example.test/guide", "text": "Гайд"}}]}]

            def student_submissions(self, course_id, coursework_id):
                return [{"id": "submission-1", "userId": "student-1", "state": "TURNED_IN", "assignedGrade": 5}]

        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            course = {"id": "course-1", "name": "9-C Математика", "updateTime": "2026-09-05T10:00:00Z"}
            with database.connection() as connection:
                identity_id = connection.execute("INSERT INTO identities(kind, display_name) VALUES ('student', 'Student One') RETURNING id").fetchone()[0]
            group = database.create_group("9-C Математика", "class")
            first = sync_classroom_course(database, FakeClient(), course, teacher_account="teacher@example.test", identity_map={"student-1": identity_id}, group_id=group["id"])
            second = sync_classroom_course(database, FakeClient(), course, teacher_account="teacher@example.test", identity_map={"student-1": identity_id}, group_id=group["id"])
            self.assertEqual(first, second)
            with database.connection() as connection:
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM classroom_courses").fetchone()[0], 1)
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM classroom_coursework").fetchone()[0], 1)
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM classroom_coursework_materials").fetchone()[0], 2)
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM classroom_student_submissions").fetchone()[0], 1)

    def test_student_reads_only_assigned_published_work_and_final_submission_data(self):
        class FakeClient:
            def coursework(self, course_id):
                return [
                    {"id": f"{course_id}-published", "title": "Published", "state": "PUBLISHED"},
                    {"id": f"{course_id}-draft", "title": "Draft", "state": "DRAFT"},
                ]

            def coursework_materials(self, course_id):
                return []

            def student_submissions(self, course_id, coursework_id):
                return [{"id": f"{course_id}-{coursework_id}", "userId": "student-1", "state": "RETURNED",
                         "assignedGrade": 0, "draftGrade": 9}]

        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            student = database.create_identity("student", "Student One", "9-В")
            assigned = database.create_group("Math", "subject_group")
            unassigned = database.create_group("Physics", "subject_group")
            with database.connection() as connection:
                database.execute(connection, "INSERT INTO memberships(identity_id,group_id,member_role,source,active) VALUES (?,?, 'student', 'test', TRUE)",
                                 (student["id"], assigned["id"]))
            for external_id, group in (("math", assigned), ("physics", unassigned)):
                sync_classroom_course(database, FakeClient(), {"id": external_id, "name": external_id},
                    teacher_account="teacher@example.test", identity_map={"student-1": student["id"]}, group_id=group["id"])
            user_id = f"identity:{student['id']}"
            work = [dict(row) for row in database.list_classroom_coursework_for_user(user_id)]
            submissions = [dict(row) for row in database.list_classroom_submissions_for_user(user_id)]
            self.assertEqual([(item["external_course_id"], item["external_coursework_id"]) for item in work], [("math", "math-published")])
            self.assertEqual(submissions, [{"external_course_id": "math", "external_coursework_id": "math-published", "assigned_grade": 0, "late": None, "state": "RETURNED"}])

    def test_existing_classroom_mapping_cannot_be_reassigned_by_sync(self):
        class EmptyClient:
            def coursework(self, course_id):
                return []

            def coursework_materials(self, course_id):
                return []

            def student_submissions(self, course_id, coursework_id):
                return []

        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            first_group = database.create_group("Math A", "subject_group")
            second_group = database.create_group("Math B", "subject_group")
            sync_classroom_course(database, EmptyClient(), {"id": "course-1", "name": "Math"}, teacher_account="teacher@example.test", group_id=first_group["id"])
            sync_classroom_course(database, EmptyClient(), {"id": "course-1", "name": "Math"}, teacher_account="teacher@example.test", group_id=second_group["id"])
            with database.connection() as connection:
                mapped_group_id = connection.execute("SELECT group_id FROM classroom_courses WHERE external_course_id = 'course-1'").fetchone()[0]
            self.assertEqual(mapped_group_id, first_group["id"])

    def test_unmapped_submission_is_audited_without_exposing_student_data(self):
        class FakeClient:
            def coursework(self, course_id):
                return [{"id": "cw-1", "title": "Домашнее задание", "materials": []}]

            def coursework_materials(self, course_id):
                return []

            def student_submissions(self, course_id, coursework_id):
                return [{"id": "submission-unknown", "userId": "google-user-unknown", "state": "TURNED_IN"}]

        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            group = database.create_group("9-C Математика", "class")
            counts = sync_classroom_course(
                database,
                FakeClient(),
                {"id": "course-1", "name": "9-C Математика"},
                teacher_account="teacher@example.test",
                identity_map={},
                group_id=group["id"],
            )
            self.assertEqual(counts["unmapped_submissions"], 1)
            self.assertEqual(counts["student_submissions"], 0)
            with database.connection() as connection:
                self.assertEqual(connection.execute("SELECT COUNT(*) FROM classroom_student_submissions").fetchone()[0], 0)
                audit = connection.execute("SELECT action, details FROM audit_log WHERE action = 'classroom_submission.unmapped'").fetchone()
                self.assertIsNotNone(audit)
                self.assertIn("submission-unknown", audit[1])

    def test_classroom_read_failure_preserves_previous_snapshot(self):
        class WorkingClient:
            def coursework(self, course_id):
                return [{"id": "cw-1", "title": "Старое задание", "materials": []}]

            def coursework_materials(self, course_id):
                return []

            def student_submissions(self, course_id, coursework_id):
                return []

        class FailingClient(WorkingClient):
            def coursework(self, course_id):
                raise RuntimeError("temporary Classroom outage")

        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            course = {"id": "course-1", "name": "9-C Математика"}
            group = database.create_group("9-C Математика", "class")
            sync_classroom_course(database, WorkingClient(), course, teacher_account="teacher@example.test", group_id=group["id"])
            with self.assertRaisesRegex(RuntimeError, "temporary Classroom outage"):
                sync_classroom_course(database, FailingClient(), course, teacher_account="teacher@example.test")
            with database.connection() as connection:
                self.assertEqual(connection.execute("SELECT title FROM classroom_coursework").fetchone()[0], "Старое задание")

    def test_identity_approval_and_conflict_are_explicit(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            with database.connection() as connection:
                identity_id = connection.execute("INSERT INTO identities(kind, display_name) VALUES ('student', 'Алексей Петров') RETURNING id").fetchone()[0]
                first_user = connection.execute("INSERT INTO users(telegram_user_id, role) VALUES (101, 'student') RETURNING id").fetchone()[0]
                second_user = connection.execute("INSERT INTO users(telegram_user_id, role) VALUES (202, 'student') RETURNING id").fetchone()[0]
                admin = connection.execute("INSERT INTO users(telegram_user_id, role) VALUES (303, 'admin') RETURNING id").fetchone()[0]
            claim = claim_identity(database, first_user, identity_id, "student")
            self.assertEqual(claim["status"], "pending")
            with database.connection() as connection:
                database.execute(connection, "INSERT INTO user_roles(user_id, role) VALUES (?, 'admin')", (admin,))
            self.assertEqual(review_claim(database, admin, claim["id"], "approve")["status"], "approved")
            with database.connection() as connection:
                link = connection.execute(
                    "SELECT status, source FROM account_identity_links WHERE user_id = ?",
                    (first_user,),
                ).fetchone()
            self.assertEqual(tuple(link), ("confirmed", "identity_claim"))
            conflict_claim = claim_identity(database, second_user, identity_id, "student")
            with self.assertRaises(AccessError) as conflict:
                review_claim(database, admin, conflict_claim["id"], "approve")
            self.assertEqual(conflict.exception.status, 409)

    def test_teacher_profile_uses_canonical_person_and_assignments(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            with database.connection() as connection:
                identity_id = connection.execute(
                    "INSERT INTO identities(kind, display_name) VALUES ('teacher', 'Дмитрий Филиппов') RETURNING id"
                ).fetchone()[0]
                user_id = connection.execute(
                    "INSERT INTO users(telegram_user_id, role, identity_id) VALUES (4242, 'teacher', ?) RETURNING id",
                    (identity_id,),
                ).fetchone()[0]
            group = database.create_group("grade9-math-A", "subject_group")
            database.set_teacher_assignment(identity_id, group["id"], "Математика", True, user_id, subject_subgroup="A")
            profile = database.get_teacher_profile(user_id)
            self.assertEqual(profile["user"]["display_name"], "Дмитрий Филиппов")
            self.assertEqual(profile["groups"][0]["subject"], "Математика")
            self.assertEqual(profile["groups"][0]["subject_subgroup"], "A")

    def test_official_grades_are_scoped_by_backend_user(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Database(os.path.join(directory, "test.db"))
            database.initialize()
            with database.connection() as connection:
                first_identity = connection.execute("INSERT INTO identities(kind, display_name) VALUES ('student', 'Первый') RETURNING id").fetchone()[0]
                second_identity = connection.execute("INSERT INTO identities(kind, display_name) VALUES ('student', 'Второй') RETURNING id").fetchone()[0]
                first_user = connection.execute("INSERT INTO users(telegram_user_id, role, identity_id) VALUES (401, 'student', ?) RETURNING id", (first_identity,)).fetchone()[0]
                connection.execute("INSERT INTO users(telegram_user_id, role, identity_id) VALUES (402, 'student', ?)", (second_identity,))
                connection.execute("INSERT INTO official_grades(identity_id, subject, graded_on, value, source) VALUES (?, 'Математика', '2026-09-05', 5, 'test')", (first_identity,))
                connection.execute("INSERT INTO official_grades(identity_id, subject, graded_on, value, source) VALUES (?, 'Физика', '2026-09-05', 4, 'test')", (second_identity,))
            self.assertEqual([row["subject"] for row in database.list_official_grades_for_user(first_user)], ["Математика"])

    def test_supabase_migration_does_not_assume_supabase_auth(self):
        migration = Path(__file__).parents[1].joinpath("migrations", "001_initial.sql").read_text(encoding="utf-8")
        self.assertNotIn("auth.uid", migration)
        self.assertNotIn("auth.users", migration)
        self.assertNotIn("to authenticated", migration)
        self.assertIn("from anon, authenticated", migration)


if __name__ == "__main__":
    unittest.main()
