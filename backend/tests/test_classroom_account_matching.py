import unittest

from backend.services.classroom_account_matching import propose_account_matches


class ClassroomAccountMatchProposals(unittest.TestCase):
    def person(self, identity_id, name, *, roles=("student",), emails=(), aliases=()):
        return {
            "identity_id": identity_id,
            "display_name": name,
            "roles": list(roles),
            "emails": list(emails),
            "aliases": list(aliases),
        }

    def account(self, name="Unknown", *, roles=("student",), **kwargs):
        return {"display_name": name, "roles": list(roles), **kwargs}

    def test_only_confirmed_email_is_reliable_and_records_provenance(self):
        person = self.person(
            "p1",
            "Мария Иванова",
            emails=[
                {"value": "maria@school.test", "verified": True},
                {"value": "old@school.test", "verified": False},
            ],
        )
        result = propose_account_matches(
            self.account(email="maria@school.test"), [person], []
        )
        self.assertEqual(result["status"], "reliable")
        self.assertEqual(result["candidates"][0]["identity_id"], "p1")
        self.assertEqual(
            result["candidates"][0]["reasons"][0]["source"], "confirmed_account_email"
        )

        unverified = propose_account_matches(
            self.account(email="old@school.test"), [person], []
        )
        self.assertEqual(unverified["status"], "unknown")

    def test_teacher_membership_outside_assignments_is_not_a_conflict(self):
        administrator = self.person(
            "director", "Директор", roles=("teacher",),
            emails=[{"value": "teacher@example.test", "verified": True}],
        )
        result = propose_account_matches(
            self.account(
                "Директор", roles=("teacher",), email="teacher@example.test",
                course_ids=["own", "administrative"],
                course_roles={"own": ["teacher"], "administrative": ["teacher"]},
            ),
            [administrator],
            [
                {"course_id": "own", "teacher_ids": ["director"]},
                {"course_id": "administrative", "teacher_ids": ["other-teacher"]},
            ],
        )
        self.assertEqual(result["status"], "reliable")
        self.assertEqual(result["candidates"][0]["matched_course_ids"], ["own"])

    def test_confirmed_alias_matches_and_unverified_alias_does_not(self):
        person = self.person(
            "p1",
            "Александр Петров",
            aliases=[
                {"value": "sasha", "verified": True},
                {"value": "potential nick", "verified": False},
            ],
        )
        result = propose_account_matches(self.account("Sasha"), [person], [])
        self.assertEqual(result["status"], "reliable")
        self.assertIn(
            "verified_alias", {r["code"] for r in result["candidates"][0]["reasons"]}
        )
        self.assertEqual(
            propose_account_matches(self.account("potential nick"), [person], [])[
                "status"
            ],
            "unknown",
        )

    def test_order_whitespace_case_and_yo_normalize_but_name_alone_is_probable(self):
        result = propose_account_matches(
            self.account("  ИВАНОВА   АНА   "), [self.person("p1", "Ана Иванова")], []
        )
        self.assertEqual(result["status"], "probable")
        self.assertIn(
            "full_name", {r["code"] for r in result["candidates"][0]["reasons"]}
        )

        yo = propose_account_matches(
            self.account("Семён Фёдоров"), [self.person("p1", "Федоров Семен")], []
        )
        self.assertEqual(yo["status"], "probable")

    def test_cyrillic_latin_transliteration_is_explainable(self):
        result = propose_account_matches(
            self.account("Ivan Petrov"), [self.person("p1", "Иван Петров")], []
        )
        self.assertEqual(result["status"], "probable")
        self.assertEqual(result["candidates"][0]["identity_id"], "p1")

    def test_duplicate_names_are_ambiguous_without_independent_context(self):
        people = [
            self.person("p1", "Мария Иванова"),
            self.person("p2", "Иванова Мария"),
        ]
        result = propose_account_matches(self.account("Мария Иванова"), people, [])
        self.assertEqual(result["status"], "ambiguous")
        self.assertEqual({p["identity_id"] for p in result["candidates"]}, {"p1", "p2"})

    def test_confirmed_course_intersection_narrows_duplicate_name_only_to_probable(
        self,
    ):
        people = [
            self.person("p1", "Мария Иванова"),
            self.person("p2", "Иванова Мария"),
        ]
        result = propose_account_matches(
            self.account(
                "Мария Иванова", course_ids=["c1"], course_roles={"c1": ["student"]}
            ),
            people,
            [{"course_id": "c1", "student_ids": ["p2"], "teacher_ids": []}],
        )
        self.assertEqual(result["status"], "probable")
        self.assertEqual([p["identity_id"] for p in result["candidates"]], ["p2"])
        self.assertEqual(result["candidates"][0]["matched_course_ids"], ["c1"])

    def test_two_confirmed_courses_plus_unique_exact_name_is_reliable(self):
        audiences = [
            {"course_id": course, "student_ids": ["p1"], "teacher_ids": []}
            for course in ("c1", "c2")
        ]
        result = propose_account_matches(
            self.account("Иван Петров", course_ids=["c1", "c2"]),
            [self.person("p1", "Петров Иван")],
            audiences,
        )
        self.assertEqual(result["status"], "reliable")
        self.assertEqual(result["candidates"][0]["matched_course_ids"], ["c1", "c2"])

    def test_unconfirmed_audiences_never_contribute_evidence(self):
        result = propose_account_matches(
            self.account("nickname", course_ids=["c1"]),
            [self.person("p1", "Иван Петров")],
            [{"course_id": "c1", "student_ids": ["p1"], "confirmed": False}],
        )
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["candidates"], [])

    def test_cross_course_intersection_without_name_is_only_probable(self):
        result = propose_account_matches(
            self.account("unknown handle", course_ids=["c1", "c2"]),
            [self.person("p1", "Иван Петров")],
            [
                {"course_id": "c1", "student_ids": ["p1"]},
                {"course_id": "c2", "student_ids": ["p1"]},
            ],
        )
        self.assertEqual(result["status"], "probable")

    def test_conflicting_confirmed_external_identifiers_are_flagged(self):
        people = [
            self.person(
                "p1",
                "First",
                emails=[{"value": "account@school.test", "verified": True}],
            ),
            self.person(
                "p2", "Second", aliases=[{"value": "handle", "verified": True}]
            ),
        ]
        result = propose_account_matches(
            self.account("handle", email="account@school.test"), people, []
        )
        self.assertEqual(result["status"], "conflict")
        self.assertEqual({p["identity_id"] for p in result["candidates"]}, {"p1", "p2"})

    def test_role_mismatch_does_not_create_a_candidate(self):
        result = propose_account_matches(
            self.account("Иван Иванов", roles=("student",)),
            [self.person("teacher", "Иван Иванов", roles=("teacher",))],
            [],
        )
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["classification"], "role_conflict")
        self.assertEqual(result["candidates"], [])

    def test_technical_school_account_is_not_matched_to_a_person(self):
        result = propose_account_matches(
            self.account("Школьный аккаунт", email="antischool.island@gmail.com"),
            [self.person("teacher", "Школьный аккаунт")],
            [],
        )
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(result["classification"], "technical")
        self.assertEqual(result["candidates"], [])

    def test_two_google_accounts_can_propose_the_same_identity_without_merging(self):
        people = [
            self.person(
                "p1",
                "Иван Петров",
                emails=[
                    {"value": "one@school.test", "verified": True},
                    {"value": "two@school.test", "verified": True},
                ],
            )
        ]
        for email in ("one@school.test", "two@school.test"):
            result = propose_account_matches(self.account(email=email), people, [])
            self.assertEqual(result["status"], "reliable")
            self.assertEqual(result["candidates"][0]["identity_id"], "p1")

    def test_unknown_account_stays_unknown_with_empty_people(self):
        self.assertEqual(
            propose_account_matches(self.account("mystery"), [], [])["status"],
            "unknown",
        )


if __name__ == "__main__":
    unittest.main()
