import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from backend.database import Database
from backend.services.classroom_accounts import (
    apply_decisions,
    list_accounts,
    roster_evidence,
    save_classroom_roster,
)
from backend.services.classroom_catalog import classroom_catalog
from backend.services.classroom_roster import read_roster, roster_refresh_due


class ClassroomRoster(unittest.TestCase):
    def test_paginated_roster_preserves_stable_id_and_optional_profile(self):
        client = Mock()

        def get(base, path, params):
            if path.endswith("teachers"):
                return {
                    "teachers": [
                        {
                            "userId": "school",
                            "profile": {"name": {"fullName": "School account"}},
                        }
                    ]
                }
            if "pageToken" not in params:
                return {
                    "students": [
                        {
                            "profile": {
                                "id": "pupil",
                                "name": {
                                    "fullName": "Фёдор Пример",
                                    "givenName": "Фёдор",
                                    "familyName": "Пример",
                                },
                            }
                        }
                    ],
                    "nextPageToken": "two",
                }
            return {
                "students": [
                    {
                        "userId": "second",
                        "profile": {"emailAddress": "second@example.test"},
                    }
                ]
            }

        client.get.side_effect = get
        members = read_roster(client, "book/id", school_google_id="school")
        self.assertEqual(len(members), 3)
        self.assertTrue(members[0]["technical"])
        self.assertEqual(
            (
                members[1]["google_user_id"],
                members[1]["given_name"],
                members[1]["family_name"],
            ),
            ("pupil", "Фёдор", "Пример"),
        )
        self.assertIsNone(members[1]["email"])
        self.assertEqual(members[2]["email"], "second@example.test")
        self.assertIn("book%2Fid", client.get.call_args.args[1])
        self.assertTrue(
            roster_refresh_due({"roster_checked_at": "2099-01-01T00:00:00Z"})
        )
        self.assertFalse(
            roster_refresh_due(
                {
                    "roster_checked_at": "2099-01-01T00:00:00Z",
                    "roster_catalog_version": 1,
                }
            )
        )

    def test_reject_incomplete_roster_and_pagination_loops(self):
        client = Mock()
        client.get.return_value = {
            "teachers": [{"profile": {"name": {"fullName": "No stable ID"}}}]
        }
        with self.assertRaisesRegex(ValueError, "stable Google"):
            read_roster(client, "test")
        client.get.return_value = {"nextPageToken": "loop"}
        with self.assertRaisesRegex(ValueError, "repeated a page"):
            read_roster(client, "test")

    def test_accounts_survive_name_changes_and_membership_removal(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "roster.db")
            db.initialize()
            pupil = db.create_identity("student", "Федор Пример", "8-А")["id"]
            courses = [
                db.upsert_discovered_classroom_course(
                    {
                        "external_id": title,
                        "title": title,
                        "state": "ACTIVE",
                        "raw_source": "{}",
                    }
                )["id"]
                for title in ("История", "Математика")
            ]
            original = {
                "google_user_id": "pupil",
                "display_name": "Фёдор Пример",
                "role": "student",
            }
            for course_id in courses:
                save_classroom_roster(db, course_id, [original])
            rows = list_accounts(db)["items"]
            self.assertEqual(len(rows), 1)
            self.assertEqual(len(rows[0]["courses"]), 2)
            apply_decisions(
                db,
                [
                    {
                        "google_user_id": "pupil",
                        "expected_revision": rows[0]["revision"],
                        "action": "link",
                        "identity_id": str(pupil),
                    }
                ],
            )
            save_classroom_roster(
                db, courses[0], [{**original, "display_name": "Alex Fox"}]
            )
            save_classroom_roster(db, courses[1], [])
            row = list_accounts(db)["items"][0]
            self.assertEqual(
                (row["display_name"], row["linked_identity_id"]),
                ("Alex Fox", str(pupil)),
            )
            self.assertEqual(len(row["courses"]), 1)
            with db.connection() as conn:
                evidence = roster_evidence(db, conn)
                self.assertEqual(
                    evidence[str(courses[0])]["matched_student_ids"], [str(pupil)]
                )
                self.assertNotIn(str(courses[1]), evidence)
                self.assertEqual(
                    conn.execute("SELECT COUNT(*) FROM memberships").fetchone()[0], 0
                )

    def test_bulk_ignore_legacy_decisions_and_roster_changes_are_global(self):
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "roster.db")
            db.initialize()
            group = db.create_group("8-А", "class")["id"]
            pupil = db.create_identity("student", "Школьный ученик", "8-А")["id"]
            with db.connection() as conn:
                conn.execute(
                    "INSERT INTO memberships(identity_id,group_id,member_role,source) VALUES (?,?,'student','fixture')",
                    (pupil, group),
                )

            def course(external_id):
                return db.upsert_discovered_classroom_course({
                    "external_id": external_id, "title": f"История 8 класс {external_id}",
                    "state": "ACTIVE", "raw_source": '{"roster_checked_at":"2026-12-01T10:00:00Z"}',
                })["id"]

            first, second = course("first"), course("second")
            members = [
                {"google_user_id": gid, "role": "student", "display_name": label}
                for gid, label in [
                    ("pupil", "Школьный ученик"), ("obsolete", "Старый аккаунт"),
                    ("visitor", "Внешний аккаунт"), ("second-old", "Ещё один старый аккаунт"),
                ]
            ]
            integration = {
                "google_user_id": "integration", "role": "teacher",
                "email": " Antischool.Island@gmail.com ",
            }
            save_classroom_roster(db, first, [*members, integration])
            save_classroom_roster(db, second, members)
            db.update_classroom_course_mapping(
                first, enabled=True, subject="История",
                audience_rule={"kind": "groups", "group_ids": [str(group)]},
                expected_revision=1,
            )

            def decide(actions):
                catalog = {row["google_user_id"]: row for row in list_accounts(db)["items"]}
                return apply_decisions(db, [
                    {"google_user_id": gid, "action": action,
                     "expected_revision": catalog[gid]["revision"], "identity_id": identity}
                    for gid, action, identity in actions
                ])

            decide([("pupil", "link", str(pupil)), ("obsolete", "inactive", None)])
            self.assertEqual(decide([("visitor", "ignore", None), ("second-old", "ignore", None)]), 2)
            with self.assertRaisesRegex(ValueError, "автоматически"):
                decide([("integration", "ignore", None)])
            self.assertEqual(list_accounts(db, status="attention")["total"], 0)
            self.assertEqual(list_accounts(db, status="ignored")["total"], 3)
            catalog = {str(row["id"]): row for row in classroom_catalog(db)}
            self.assertEqual(catalog[str(first)]["student_count"], 4)
            self.assertEqual(catalog[str(first)]["roster_discrepancy"], {
                "school_audience_students": 1, "classroom_students": 4,
                "classroom_teachers": 1, "ignored_classroom_students": 3,
                "matched_classroom_students": 1, "unmatched_classroom_students": 0,
                "only_school": 0, "only_classroom": 0,
            })

            future = course("future")
            save_classroom_roster(db, future, members)
            self.assertEqual(list_accounts(db, course_id=str(future), status="ignored")["total"], 3)
            changes = save_classroom_roster(db, first, [
                members[0], members[1], integration,
                {"google_user_id": "new", "role": "student"},
            ])
            self.assertEqual(changes["student"], {"added": 1, "removed": 2})
            decide([("visitor", "reopen", None), ("obsolete", "reopen", None)])
            self.assertEqual(list_accounts(db, course_id=str(future), status="attention")["total"], 2)
            # The ignored account stays in the raw roster. Its school profile
            # stays expected in the combined audience, even with no active account.
            second_group = db.create_group("8-Б", "class")["id"]
            db.update_classroom_course_mapping(
                first, audience_rule={"kind": "groups", "group_ids": [str(group), str(second_group)]},
                expected_revision=2,
            )
            decide([("pupil", "ignore", None)])
            def only_school():
                row = next(row for row in classroom_catalog(db) if str(row["id"]) == str(first))
                return row["roster_discrepancy"]["only_school"]

            self.assertEqual(only_school(), 1)
            alternate = {**members[0], "google_user_id": "current"}
            save_classroom_roster(db, first, [*members, integration, alternate])
            decide([("current", "link", str(pupil))])
            self.assertEqual(only_school(), 0)
            save_classroom_roster(db, first, [*members, integration])
            self.assertEqual(only_school(), 1)
            decide([("pupil", "restore", None)])
            self.assertEqual(list_accounts(db, status="linked")["items"][0]["linked_identity_id"], str(pupil))
            save_classroom_roster(db, first, [members[1], integration])
            save_classroom_roster(db, second, [])
            save_classroom_roster(db, future, [])
            self.assertEqual(list_accounts(db, status="out_of_roster")["total"], 2)
            self.assertEqual(list_accounts(db, status="linked")["total"], 2)
            with db.connection() as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM memberships").fetchone()[0], 1)

    def test_bulk_confirmation_recomputes_independent_audience_and_respects_revocation(
        self,
    ):
        with tempfile.TemporaryDirectory() as folder:
            db = Database(Path(folder) / "decisions.db")
            db.initialize()
            pupil = db.create_identity("student", "Алёна Соколова", "8-А")["id"]
            group = db.create_group(
                "8-А", "class", display_name="8-А", base_class_name="8-А"
            )["id"]
            db.create_membership(group, pupil, "student", "fixture")
            results = []
            for name in ("История", "Физика"):
                course = db.upsert_discovered_classroom_course(
                    {
                        "external_id": name,
                        "title": name,
                        "state": "ACTIVE",
                        "raw_source": "{}",
                    }
                )
                save_classroom_roster(
                    db,
                    course["id"],
                    [
                        {
                            "google_user_id": "learner",
                            "display_name": "Alena Sokolova",
                            "role": "student",
                        },
                    ],
                )
                results.append((course, name))
            self.assertEqual(list_accounts(db)["items"][0]["status"], "probable")
            for course, name in results:
                db.update_classroom_course_mapping(
                    course["id"],
                    enabled=True,
                    subject=name,
                    audience_rule={"kind": "groups", "group_ids": [str(group)]},
                    expected_revision=course["mapping_revision"],
                )
            row = list_accounts(db)["items"][0]
            self.assertEqual(row["status"], "reliable")
            self.assertEqual(apply_decisions(db, [], confirm_all=True), 1)
            row = list_accounts(db)["items"][0]
            self.assertEqual(row["linked_identity_id"], str(pupil))
            apply_decisions(
                db,
                [
                    {
                        "google_user_id": "learner",
                        "action": "unlink",
                        "expected_revision": row["revision"],
                    }
                ],
            )
            self.assertEqual(list_accounts(db)["items"][0]["status"], "revoked")
            self.assertEqual(apply_decisions(db, [], confirm_all=True), 0)
