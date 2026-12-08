import unittest

from backend.services.classroom_matching import suggest_audience


class ClassroomSuggestions(unittest.TestCase):
    def setUp(self):
        self.groups = [
            {"id": 1, "name": "8 класс", "group_type": "class", "base_class_name": "8"},
            {
                "id": 2,
                "name": "Математика A",
                "group_type": "subject_group",
                "base_class_name": "9",
                "subject": "Математика",
                "subject_subgroup": "A",
            },
            {
                "id": 3,
                "name": "Математика B",
                "group_type": "subject_group",
                "base_class_name": "9",
                "subject": "Математика",
                "subject_subgroup": "B",
            },
            {
                "id": 4,
                "name": "ЕГЭ · Обществознание",
                "group_type": "exam_group",
                "exam_track": "ЕГЭ",
                "subject": "Обществознание",
            },
        ]

    def test_base_streams_exam_and_uncertainty(self):
        for title, group in [
            ("История 8 класс · 2026/27", "1"),
            ("Матем 9А", "2"),
            ("Математика 9B", "3"),
            ("ЕГЭ. Обществознание", "4"),
        ]:
            with self.subTest(title=title):
                hit = suggest_audience({"title": title}, self.groups)
                self.assertEqual(hit["audience"]["group_ids"], [group])
                self.assertEqual(hit["confidence"], "high")
        self.assertNotEqual(suggest_audience({"title": "Математика 9"}, self.groups)["confidence"], "high")
        self.assertIsNone(suggest_audience({"title": "Практикум"}, self.groups))
        self.assertEqual(
            suggest_audience({"title": "Математика 9А", "student_count": 7}, self.groups)["confidence"],
            "needs_review",
        )
