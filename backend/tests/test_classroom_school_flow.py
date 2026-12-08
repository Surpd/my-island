import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from backend.database import Database
from backend.services.classroom_accounts import apply_decisions, list_accounts
from backend.services.classroom_catalog import classroom_catalog
from backend.services.classroom_feed import read_feed
from backend.services.google_live import GoogleApiError
from backend.services.google_sync_service import refresh_classroom


class SchoolGoogle:
    def __init__(self):
        subjects = [
            "История 8 класс",
            "Математика 9А",
            "Математика 9Б",
            "ЕГЭ. Обществознание",
            "Общий курс старшей школы",
            "Практикум",
        ]
        self.courses = [
            {
                "id": str(i),
                "name": subjects[i % len(subjects)] + f" · 2026/27 · {i}",
                "courseState": "ARCHIVED" if i % 19 == 0 else "ACTIVE",
            }
            for i in range(105)
        ]
        self.fail = set()
        self.pupils = ['school-fixture-pupil']
        self.teachers = []

    def classroom_courses(self, **kwargs):
        return self.courses

    def get(self, base, path, params):
        if path.endswith("/me"):
            return {"id": "school"}
        if path.endswith("/students"):
            return {"students": [{"userId": user} for user in self.pupils]}
        return {"teachers": [{"userId": user} for user in self.teachers]}

    def coursework(self, course_id):
        if course_id in self.fail:
            raise GoogleApiError(403, {"error": {"errors": [{"reason": "userRateLimitExceeded"}]}})
        return [
            {"id": "same", "state": "PUBLISHED", "title": "Общее " + course_id},
            {"id": "private", "state": "PUBLISHED", "assigneeMode": "INDIVIDUAL_STUDENTS", "title": "Личное"},
        ]

    def coursework_materials(self, course_id):
        return [{"id": "same", "state": "PUBLISHED", "title": "Памятка"}]


class ClassroomSchoolFlow(unittest.TestCase):
    def test_admin_membership_does_not_expand_teacher_campus_and_refresh_reports_delta(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.db")
            db.initialize()
            teacher = db.create_identity("teacher", "Завуч", None)["id"]
            own = db.create_group("8-А", "class")["id"]
            other = db.create_group("8-Б", "class")["id"]
            with db.connection() as conn:
                conn.execute(
                    "INSERT INTO teacher_assignments(teacher_identity_id,group_id,subject) VALUES (?,?,?)",
                    (teacher, own, "История"),
                )
            provider = SchoolGoogle()
            provider.courses = provider.courses[1:5]
            provider.teachers = ["administrator"]
            settings = Mock(google_oauth_allowed_email="school@example.test")
            rules = [
                {"kind": "groups", "group_ids": [str(own)]},
                {"kind": "groups", "group_ids": [str(other)]},
                {"kind": "grade", "grade_levels": ["8"]},
                {"kind": "all_students"},
            ]
            with patch("backend.services.google_sync_service.load_google_client",
                       return_value=(provider, "school@example.test")):
                refresh_classroom(db, settings, discovery_only=True)
                catalog = {row["external_course_id"]: row for row in db.list_classroom_courses()}
                for external_id, rule in zip(("1", "2", "3", "4"), rules):
                    db.update_classroom_course_mapping(
                        catalog[external_id]["id"], enabled=True, subject="История",
                        audience_rule=rule, expected_revision=1,
                    )
                account = list_accounts(db, role="teacher")["items"][0]
                apply_decisions(db, [{
                    "google_user_id": "administrator", "action": "link",
                    "expected_revision": account["revision"], "identity_id": str(teacher),
                }])
                refresh_classroom(db, settings)
                self.assertEqual(len(read_feed(db, "admin")["items"]), 8)
                self.assertEqual(
                    {item["external_course_id"] for item in read_feed(db, "teacher", teacher)["items"]},
                    {"1"},
                )
                provider.pupils = ["another-pupil"]
                provider.teachers = []
                first = catalog["1"]["id"]
                with db.connection() as conn:
                    conn.execute(
                        "UPDATE classroom_courses SET raw_source=json_set(raw_source,'$.roster_checked_at',?) WHERE id=?",
                        ("2000-01-01T00:00:00Z", first),
                    )
                scheduled = refresh_classroom(db, settings)
                self.assertEqual(scheduled["discovery"]["rosters_updated"], 1)
                refresh_classroom(db, settings, [str(first)], discovery_only=True)
                catalog = {row["external_course_id"]: row for row in classroom_catalog(db)}
                self.assertEqual(catalog["1"]["roster_changes"]["student"], {"added": 1, "removed": 1})
                self.assertEqual(catalog["1"]["roster_changes"]["teacher"], {"added": 0, "removed": 1})
                self.assertEqual(catalog["1"]["student_count"], 1)
                self.assertEqual(list_accounts(db, status="linked")["items"][0]["linked_identity_id"], str(teacher))

    def test_confirm_sync_move_and_lose_access(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "test.db")
            db.initialize()
            provider = SchoolGoogle()
            settings = Mock(google_oauth_allowed_email="school@example.test")
            first = db.create_identity("student", "Условный Ученик", "8-А")["id"]
            other = db.create_identity("student", "Другой Ученик", "9-Б")["id"]
            teacher = db.create_identity("teacher", "Условный Педагог", None)["id"]
            group = db.create_group("8-А", "class")["id"]
            second = db.create_group("9-Б", "class")["id"]
            with db.connection() as conn:
                for student, target in [(first, group), (other, second)]:
                    conn.execute(
                        "INSERT INTO memberships(identity_id,group_id,member_role,source) VALUES (?,?,'student','fixture')",
                        (student, target),
                    )
                conn.execute(
                    "INSERT INTO teacher_assignments(teacher_identity_id,group_id,subject) VALUES (?,?,?)",
                    (teacher, group, "История"),
                )
            with patch(
                "backend.services.google_sync_service.load_google_client",
                return_value=(provider, "school@example.test"),
            ):
                refresh_classroom(db, settings)
                catalog = {r["external_course_id"]: dict(r) for r in db.list_classroom_courses()}
                self.assertEqual(len(catalog), 105)
                self.assertEqual(read_feed(db, "student", first)["items"], [])
                keys = [str(catalog[i]["id"]) for i in ("1", "2")]
                db.bulk_update_classroom_courses(
                    keys,
                    enabled=True,
                    audience_rule={"kind": "groups", "group_ids": [str(group)]},
                    subject="История",
                    expected_revisions={k: 1 for k in keys},
                )
                refresh_classroom(db, settings)
                self.assertEqual(len(read_feed(db, "student", first)["items"]), 4)
                self.assertEqual(len(read_feed(db, "teacher", teacher)["items"]), 4)
                self.assertEqual(read_feed(db, "student", other)["items"], [])
                db.update_classroom_course_mapping(
                    keys[0], audience_rule={"kind": "groups", "group_ids": [str(second)]}, expected_revision=2
                )
                self.assertEqual(len(read_feed(db, "student", other)["items"]), 2)
                provider.fail.add("1")
                refresh_classroom(db, settings)
                stale = read_feed(db, "student", other)
                self.assertEqual((stale["state"], len(stale["items"])), ("partial_error", 2))
                self.assertEqual(read_feed(db, "student", first)["state"], "ready")
                provider.courses = [c for c in provider.courses if c["id"] != "1"]
                refresh_classroom(db, settings)
                self.assertEqual(read_feed(db, "student", other)["items"], [])
                db.update_classroom_course_mapping(keys[1], enabled=False, expected_revision=2)
                refresh_classroom(db, settings)
                self.assertEqual(read_feed(db, "student", first)["items"], [])
