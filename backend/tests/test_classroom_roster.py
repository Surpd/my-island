import unittest
from unittest.mock import Mock

from backend.services.classroom_roster import cached_roster, name_key
from backend.services.google_live import GoogleLiveError


class ClassroomRoster(unittest.TestCase):
    def test_paginated_names_match_only_unique_local_identities(self):
        client = Mock()

        def get(base, path, params):
            if path.endswith("teachers"):
                return {"teachers": [{"profile": {"name": {"fullName": "Учитель Пример"}}}]}
            if "pageToken" not in params:
                return {
                    "students": [{"profile": {"name": {"fullName": "Фёдор Пример"}}}],
                    "nextPageToken": "two",
                }
            return {"students": [{"profile": {"name": {"fullName": "Тёзка Пример"}}}]}

        client.get.side_effect = get
        directory = {
            ("student", name_key("Пример Федор")): ["local-1"],
            ("student", name_key("Пример Тезка")): ["local-2", "local-3"],
        }
        result = cached_roster(client, {"id": "test"}, directory)
        self.assertEqual(result["matched_student_ids"], ["local-1"])
        self.assertEqual(result["student_count"], 2)
        self.assertNotIn("Фёдор", str(result))
        client.get.reset_mock()
        self.assertEqual(cached_roster(client, {"id": "test"}, directory, result), result)
        client.get.assert_not_called()
        result["roster_checked_at"] = "2020-01-01T00:00:00+00:00"
        client.get.side_effect = GoogleLiveError("temporary")
        stale = cached_roster(client, {"id": "test"}, directory, result)
        self.assertTrue(stale["roster_unavailable"])
        self.assertEqual(stale["roster_checked_at"], result["roster_checked_at"])
