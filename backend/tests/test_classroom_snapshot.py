import tempfile
import unittest
from pathlib import Path

from backend.database import Database
from backend.services.classroom_snapshot import due_at, safe_url, write_snapshot


class ClassroomSnapshots(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.db = Database(Path(folder.name) / "school.sqlite")
        self.db.initialize()
        with self.db.connection() as conn:
            group_id = conn.execute(
                "INSERT INTO groups(name,group_type) VALUES ('8А','class') RETURNING id"
            ).fetchone()[0]
            self.courses = [
                conn.execute(
                    "INSERT INTO classroom_courses(external_course_id,title,group_id) VALUES (?,?,?) RETURNING id",
                    (key, key, group_id),
                ).fetchone()[0]
                for key in ["math", "history"]
            ]

    def rows(self, sql):
        with self.db.connection() as conn:
            return [dict(row) for row in conn.execute(sql)]

    def test_scoped_ids_private_posts_removed_attachments_and_standalone_material(self):
        item = {
            "id": "1",
            "title": "Контрольная",
            "state": "PUBLISHED",
            "materials": [{"form": {"title": "Форма", "formUrl": "https://docs.google.com/forms/d/test"}}],
        }
        for course in self.courses:
            write_snapshot(self.db, course, [item], [dict(item, title="Памятка")])
        query = "SELECT id,work_type FROM classroom_coursework WHERE state='PUBLISHED' ORDER BY id"
        first = self.rows(query)
        self.assertEqual(len(first), 4)
        write_snapshot(self.db, self.courses[0], [item], [dict(item, title="Памятка")])
        self.assertEqual(first, self.rows(query))
        write_snapshot(
            self.db,
            self.courses[0],
            [dict(item, assigneeMode="INDIVIDUAL_STUDENTS")],
            [dict(item, title="Текст", materials=[]), dict(item, id="2", individualStudentsOptions={})],
        )
        self.assertEqual(len(self.rows(query)), 3)
        self.assertEqual(len(self.rows("SELECT id FROM classroom_coursework_materials")), 2)
        write_snapshot(self.db, self.courses[1], [dict(item, state="DRAFT")], [])
        self.assertEqual([r["work_type"] for r in self.rows(query)], ["MATERIAL"])

    def test_malformed_snapshot_rolls_back_even_after_some_writes(self):
        item = {"id": "1", "state": "PUBLISHED", "title": "Исходное"}
        write_snapshot(self.db, self.courses[0], [item], [])
        with self.assertRaises(ValueError):
            write_snapshot(self.db, self.courses[0], [dict(item, title="Новое"), dict(item, id="")], [])
        self.assertEqual(
            self.rows("SELECT state,title FROM classroom_coursework"),
            [{"state": "PUBLISHED", "title": "Исходное"}],
        )

    def test_deadlines_and_links(self):
        item = {"dueDate": {"year": 2026, "month": 11, "day": 3}}
        self.assertEqual(due_at(item), "2026-11-03T23:59:00+00:00")
        self.assertEqual(due_at(dict(item, dueTime={})), "2026-11-03T00:00:00+00:00")
        self.assertIsNone(due_at({}))
        for invalid in (
            "javascript:alert(1)",
            "//host/path",
            "https://user:pass@example.org",
            "https://[bad",
            "https://evil.test\\@example.org",
        ):
            self.assertIsNone(safe_url(invalid))
