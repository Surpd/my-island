import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from backend.database import Database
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

    def classroom_courses(self, **kwargs):
        return self.courses

    def get(self, base, path, params):
        if path.endswith("/me"):
            return {"id": "school"}
        if path.endswith("/students"):
            return {"students": [{"userId": "school-fixture-pupil",
                                  "profile": {"name": {"fullName": "Условный Ученик"}}}]}
        return {"teachers": []}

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
