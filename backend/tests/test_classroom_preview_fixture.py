import unittest

from backend.scripts.classroom_preview import COURSES, PEOPLE


class ClassroomPreviewFixture(unittest.TestCase):
    def test_preview_catalog_uses_school_courses_instead_of_fake_modules(self):
        titles = [course[1] for course in COURSES]
        sections = [course[2] for course in COURSES]
        self.assertEqual(len(COURSES), 29)
        self.assertEqual(len({course[0] for course in COURSES}), len(COURSES))
        self.assertFalse(any("модуль" in value.casefold() for value in titles + sections))
        self.assertTrue(any("ОГЭ" in title for title in titles))
        self.assertTrue(any("ЕГЭ" in title for title in titles))
        self.assertTrue(any("10–11" in title for title in titles))
        self.assertTrue(any("группа C" in title for title in titles))
        self.assertTrue(any(course[-1] == "ARCHIVED" for course in COURSES))
        self.assertTrue(any("нов" in course[2].casefold() for course in COURSES))

    def test_people_include_realistic_matching_edge_cases(self):
        names = [person[2] for person in PEOPLE]
        self.assertGreater(names.count("Мария Иванова"), 1)
        self.assertGreater(names.count("Алексей Иванов"), 1)
        self.assertIn("David Smith", names)
        self.assertIn("m1shka", names)
