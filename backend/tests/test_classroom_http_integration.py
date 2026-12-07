import hashlib
import hmac
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from urllib.parse import urlencode
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.database import Database
from backend.handlers.api import create_router


BOT_TOKEN = "http-test-bot-token"


def signed_init_data(telegram_id):
    fields = {
        "auth_date": str(int(time.time())),
        "user": json.dumps({"id": telegram_id}, separators=(",", ":")),
    }
    check = "\n".join(f"{key}={value}" for key, value in sorted(fields.items()))
    secret = hmac.new(b"WebAppData", BOT_TOKEN.encode(), hashlib.sha256).digest()
    fields["hash"] = hmac.new(secret, check.encode(), hashlib.sha256).hexdigest()
    return urlencode(fields)


class FakeClassroom:
    def __init__(self):
        self.course = {
            "id": "school-course-1",
            "name": "История 8 класс · 2026/27",
            "courseState": "ACTIVE",
            "alternateLink": "https://classroom.google.com/c/course-1",
        }

    def classroom_courses(self):
        return [self.course]

    def get(self, base, path, params):
        if path.endswith("/me"):
            return {"id": "school"}
        if path.endswith("/students"):
            return {"students": [{"userId": "pupil-1", "profile": {"name": {"fullName": "Тестовый Ученик"}}}]}
        return {"teachers": [
            {"userId": "teacher-1", "profile": {"name": {"fullName": "Тестовый Учитель"}}},
            {"userId": "school", "profile": {"name": {"fullName": "Служебный аккаунт"}}},
        ]}

    def coursework(self, _course_id):
        return [
            {
                "id": "assignment-public",
                "title": "Прочитать параграф",
                "state": "PUBLISHED",
                "workType": "ASSIGNMENT",
                "creationTime": "2026-12-01T10:00:00Z",
                "dueDate": {"year": 2026, "month": 12, "day": 15},
                "alternateLink": "https://classroom.google.com/c/course-1/a/assignment-public",
                "materials": [{"link": {"url": "https://example.test/reader", "title": "Текст"}}],
            },
            {
                "id": "assignment-private",
                "title": "Индивидуальное задание",
                "state": "PUBLISHED",
                "assigneeMode": "INDIVIDUAL_STUDENTS",
                "individualStudentsOptions": {"studentIds": ["private-student-id"]},
            },
        ]

    def coursework_materials(self, _course_id):
        return [
            {
                "id": "material-1",
                "title": "Материалы урока",
                "state": "PUBLISHED",
                "creationTime": "2026-12-02T10:00:00Z",
                "materials": [{"link": {"url": "https://example.test/lesson", "title": "Конспект"}}],
            }
        ]


class ClassroomHttpIntegrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.database = Database(Path(self.temp.name) / "http-classroom.db")
        self.database.initialize()
        self.environment = patch.dict(
            os.environ,
            {"APP_ENV": "development", "DEV_AUTH_ENABLED": "false", "TELEGRAM_BOT_TOKEN": BOT_TOKEN},
        )
        self.environment.start()
        self.group_id = self.database.create_group(
            "8-А", "class", display_name="8-А", base_class_name="8-А"
        )["id"]
        self.student_identity = self.database.create_identity(
            "student", "Тестовый Ученик", "8-А"
        )["id"]
        self.teacher_identity = self.database.create_identity(
            "teacher", "Тестовый Учитель"
        )["id"]
        self.admin_user = self.database.get_or_create_user(710001, "admin")
        self.student_user = self.database.get_or_create_user(710002, "student")
        self.teacher_user = self.database.get_or_create_user(710003, "teacher")
        self._link_identity(self.student_user["id"], self.student_identity)
        self._link_identity(self.teacher_user["id"], self.teacher_identity)
        self.database.create_membership(
            self.group_id, self.student_identity, "student", "http_fixture"
        )
        with self.database.connection() as conn:
            self.database.execute(
                conn,
                "INSERT INTO teacher_assignments(teacher_identity_id,group_id,subject) VALUES (?,?,?)",
                (self.teacher_identity, self.group_id, "История"),
            )
        app = FastAPI()
        app.include_router(create_router(self.database))
        self.client = TestClient(app)
        self.admin_headers = {"X-Telegram-Init-Data": signed_init_data(710001)}
        self.student_headers = {"X-Telegram-Init-Data": signed_init_data(710002)}
        self.teacher_headers = {"X-Telegram-Init-Data": signed_init_data(710003)}

    def tearDown(self):
        self.environment.stop()
        self.temp.cleanup()

    def _link_identity(self, user_id, identity_id):
        with self.database.connection() as conn:
            self.database.execute(
                conn,
                "UPDATE users SET identity_id=? WHERE id=?",
                (identity_id, user_id),
            )
            self.database.execute(
                conn,
                "INSERT INTO account_identity_links(user_id,identity_id,status,source,confirmed_at) VALUES (?,?,'confirmed','http_fixture',CURRENT_TIMESTAMP)",
                (user_id, identity_id),
            )

    def test_admin_mapping_sync_and_role_scoped_campus_reads(self):
        provider = FakeClassroom()
        local_course = self.database.upsert_discovered_classroom_course(
            {
                "external_id": provider.course["id"],
                "title": provider.course["name"],
                "state": provider.course["courseState"],
                "raw_source": json.dumps(provider.course),
            },
            "school@example.test",
        )

        # A signed student account cannot read administrative catalog APIs.
        self.assertEqual(
            self.client.get("/api/admin/classroom/courses", headers=self.student_headers).status_code,
            403,
        )

        before = self.client.get(
            "/api/student/homework", headers=self.student_headers
        )
        self.assertEqual(before.status_code, 200, before.text)
        self.assertEqual(before.json()["classroom_state"], "unmapped")
        self.assertEqual(before.json()["items"], [])

        catalog = self.client.get(
            "/api/admin/classroom/courses", headers=self.admin_headers
        )
        self.assertEqual(catalog.status_code, 200, catalog.text)
        item = next(row for row in catalog.json()["items"] if row["id"] == local_course["id"])
        self.assertEqual(item["suggestion"]["confidence"], "high")
        self.assertEqual(item["suggestion"]["subject"], "История")

        confirmed = self.client.post(
            "/api/admin/classroom/courses/confirm-suggestions",
            headers=self.admin_headers,
            json={
                "course_ids": [str(local_course["id"])],
                "expected_revisions": {str(local_course["id"]): item["mapping_revision"]},
            },
        )
        self.assertEqual(confirmed.status_code, 200, confirmed.text)
        self.assertEqual(confirmed.json(), {"updated": 1})

        settings = Mock(
            google_oauth_allowed_email="school@example.test",
            google_oauth_token_encryption_key="",
        )
        with patch("backend.handlers.api.get_settings", return_value=settings), patch(
            "backend.services.google_sync_service.load_google_client",
            return_value=(provider, "school@example.test"),
        ):
            sync = self.client.post(
                "/api/admin/classroom/sync",
                headers=self.admin_headers,
                json={"course_ids": [str(local_course["id"])]},
            )
            later = {**provider.course, "id": "course-new", "name": "Новая география"}
            provider.classroom_courses = lambda: [provider.course, later]
            scoped_sync = self.client.post("/api/admin/classroom/sync", headers=self.admin_headers, json={})
            self.assertEqual(scoped_sync.json()["synced"], 1)
            self.assertEqual(len(self.database.list_classroom_courses()), 1)
            discovery = self.client.post("/api/admin/classroom/refresh", headers=self.admin_headers)
            self.assertEqual(discovery.json()["discovery"]["discovered"], 2)
            self.assertEqual(discovery.json()["synced"], 0)
        self.assertEqual(sync.status_code, 200, sync.text)
        self.assertEqual(sync.json()["synced"], 1)

        admin_items = self.client.get(
            "/api/admin/classroom/items", headers=self.admin_headers
        )
        self.assertEqual(admin_items.status_code, 200, admin_items.text)
        self.assertEqual(admin_items.json()["sync_state"]["status"], "ready")
        self.assertEqual(len(admin_items.json()["items"]), 2)

        homework = self.client.get(
            "/api/student/homework", headers=self.student_headers
        )
        self.assertEqual(homework.status_code, 200, homework.text)
        self.assertEqual(homework.json()["classroom_state"], "ready")
        self.assertEqual({row["title"] for row in homework.json()["items"]},
                         {"Прочитать параграф", "Материалы урока"})
        self.assertTrue(homework.json()["items"][0]["materials"])
        self.assertNotIn(
            "private-student-id", json.dumps(homework.json(), ensure_ascii=False)
        )

        teacher_items = self.client.get(
            "/api/teacher/classroom/items", headers=self.teacher_headers
        )
        self.assertEqual(teacher_items.status_code, 200, teacher_items.text)
        self.assertEqual(teacher_items.json()["classroom_state"], "ready")
        self.assertEqual(len(teacher_items.json()["items"]), 2)


    def test_account_actions_are_admin_only_and_revision_protected(self):
        provider = FakeClassroom()
        base = "/api/admin/classroom/accounts"
        settings = Mock(google_oauth_allowed_email="school@example.test", google_oauth_token_encryption_key="")
        with patch("backend.handlers.api.get_settings", return_value=settings), patch(
            "backend.services.google_sync_service.load_google_client",
            return_value=(provider, "school@example.test"),
        ):
            response = self.client.post("/api/admin/classroom/refresh", headers=self.admin_headers)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["discovery"]["rosters_updated"], 1)
        self.assertEqual(response.json()["synced"], 0)
        self.assertEqual(self.client.get(base, headers=self.student_headers).status_code, 403)

        def accounts():
            response = self.client.get(base, headers=self.admin_headers)
            self.assertEqual(response.status_code, 200, response.text)
            return {row["google_user_id"]: row for row in response.json()["items"]}

        rows = accounts()
        self.assertEqual(rows["school"]["status"], "technical")
        self.assertEqual(rows["pupil-1"]["status"], "probable")
        new_profile = self.database.create_identity("student", "Другое Имя", "8-А")["id"]
        payload = {"google_user_id": "pupil-1", "expected_revision": rows["pupil-1"]["revision"],
                   "action": "link", "identity_id": str(new_profile)}
        denied = self.client.post(base + "/decisions", headers=self.teacher_headers, json={"items": [payload]})
        self.assertEqual(denied.status_code, 403)
        confirmed = self.client.post(base + "/decisions", headers=self.admin_headers, json={"items": [payload]})
        self.assertEqual(confirmed.json(), {"updated": 1})
        retry = self.client.post(base + "/decisions", headers=self.admin_headers, json={"items": [payload]})
        self.assertEqual(retry.status_code, 409)
        for action in ("unlink", "restore"):
            revision = accounts()["pupil-1"]["revision"]
            update = self.client.post(base + "/decisions", headers=self.admin_headers,
                                      json={"items": [{**payload, "expected_revision": revision, "action": action}]})
            self.assertEqual(update.json(), {"updated": 1})
        self.assertEqual(accounts()["pupil-1"]["linked_identity_id"], str(new_profile))
        history = self.client.get(base + "/pupil-1/history", headers=self.admin_headers).json()["items"]
        self.assertEqual([event["action"] for event in history], [
            "classroom_account.restore", "classroom_account.unlink", "classroom_account.link",
        ])
        self.assertFalse(self.client.get(base + "?status=linked", headers=self.student_headers).is_success)
        self.assertEqual(self.database.list_classroom_items_for_student(new_profile), [])


if __name__ == "__main__":
    unittest.main()
