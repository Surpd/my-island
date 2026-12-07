"""Disposable PostgreSQL contract for Classroom account storage (migrations 062/066)."""

from __future__ import annotations

import os
import unittest
from urllib.parse import urlparse
from uuid import UUID, uuid4

from backend.database import Database
from backend.services.classroom_accounts import (
    account_history,
    apply_decisions,
    save_classroom_roster,
)


ALLOWED_HOSTS = {"127.0.0.1", "localhost", "::1"}
ALLOWED_PORTS = {55439, 55476}
ALLOWED_DATABASE = "my_island_classroom_accounts_test"


def _database_url() -> str:
    value = os.getenv("CLASSROOM_ACCOUNTS_TEST_DATABASE_URL", "")
    parsed = urlparse(value)
    if (
        parsed.scheme not in {"postgres", "postgresql"}
        or parsed.hostname not in ALLOWED_HOSTS
        or parsed.port not in ALLOWED_PORTS
        or parsed.path.lstrip("/") != ALLOWED_DATABASE
    ):
        raise RuntimeError(
            "Refusing PostgreSQL connection; use the disposable loopback database "
            "named my_island_classroom_accounts_test on 55439 or 55476"
        )
    return value


@unittest.skipUnless(
    os.getenv("CLASSROOM_ACCOUNTS_TEST_DATABASE_URL"),
    "requires the disposable local PostgreSQL 17 Classroom fixture",
)
class ClassroomAccountsPostgresTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.database = Database(database_url=_database_url())
        import psycopg

        with psycopg.connect(cls.database.database_url) as conn:
            version = int(
                conn.execute("SELECT current_setting('server_version_num')").fetchone()[
                    0
                ]
            )
            if version < 170000:
                raise RuntimeError("Classroom account contract requires PostgreSQL 17+")
            for role in ("anon", "authenticated", "service_role"):
                exists = conn.execute(
                    "SELECT 1 FROM pg_roles WHERE rolname=%s", (role,)
                ).fetchone()
                if not exists:
                    raise RuntimeError(f"PostgreSQL fixture is missing role {role}")
            # Safe and repeatable on the isolated pre-release fixture.
            for migration in (
                "062_classroom_audience_catalog.sql",
                "066_classroom_google_accounts.sql",
            ):
                from pathlib import Path

                sql = (
                    Path(__file__).resolve().parents[1] / "migrations" / migration
                ).read_text(encoding="utf-8-sig")
                conn.execute(sql)

    def setUp(self):
        self.tag = uuid4().hex
        self.course_ids: list[UUID] = []
        self.google_ids = [f"pg-{self.tag}-a", f"pg-{self.tag}-b"]
        self.identity_id = UUID(
            str(
                self.database.create_identity(
                    "student", f"Classroom PG Student {self.tag}", "9A"
                )["id"]
            )
        )
        self.actor_id = UUID(
            str(self.database.get_or_create_user(int(self.tag[:14], 16), "admin")["id"])
        )
        with self.database.connection() as conn:
            course = self.database.execute(
                conn,
                """INSERT INTO classroom_courses
                (external_course_id,title,teacher_account,connection_status,external_state)
                VALUES (?, ?, 'school@invalid.test','connected','ACTIVE') RETURNING id""",
                (f"course-{self.tag}", f"PG Classroom {self.tag}"),
            ).fetchone()
            self.course_ids.append(UUID(str(course["id"])))

    def tearDown(self):
        with self.database.connection() as conn, conn.transaction():
            for google_id in self.google_ids:
                self.database.execute(
                    conn,
                    """DELETE FROM audit_log
                    WHERE details->>'google_user_id'=?""",
                    (google_id,),
                )
                self.database.execute(
                    conn,
                    "DELETE FROM classroom_google_course_members WHERE google_user_id=?",
                    (google_id,),
                )
                self.database.execute(
                    conn,
                    "DELETE FROM classroom_google_accounts WHERE google_user_id=?",
                    (google_id,),
                )
            for course_id in self.course_ids:
                self.database.execute(
                    conn, "DELETE FROM classroom_courses WHERE id=?", (course_id,)
                )
            self.database.execute(
                conn, "DELETE FROM audit_log WHERE actor_user_id=?", (self.actor_id,)
            )
            self.database.execute(
                conn, "DELETE FROM users WHERE id=?", (self.actor_id,)
            )
            self.database.execute(
                conn, "DELETE FROM identities WHERE id=?", (self.identity_id,)
            )

    def _members(self):
        return [
            {
                "google_user_id": gid,
                "role": "student",
                "display_name": f"Google Student {i}",
                "email": f"student{i}@invalid.test",
            }
            for i, gid in enumerate(self.google_ids)
        ]

    def test_native_uuids_observations_atomic_bulk_cas_and_database_access(self):
        import psycopg

        course_id = self.course_ids[0]
        save_classroom_roster(self.database, course_id, self._members())
        with self.database.connection() as conn:
            rows = self.database.execute(
                conn,
                """SELECT a.google_user_id,a.revision,a.first_seen_at,
                    a.last_seen_at,m.course_id,m.first_seen_at AS member_first_seen,
                    m.last_seen_at AS member_last_seen
                FROM classroom_google_accounts a JOIN classroom_google_course_members m
                  ON m.google_user_id=a.google_user_id
                WHERE m.course_id=? ORDER BY a.google_user_id""",
                (course_id,),
            ).fetchall()
            self.assertEqual(len(rows), 2)
            for row in rows:
                self.assertIsInstance(row["course_id"], UUID)
                self.assertGreaterEqual(row["revision"], 1)
            original = {row["google_user_id"]: row for row in rows}

            # Backdate observation timestamps so the next roster read must advance them.
            self.database.execute(
                conn,
                """UPDATE classroom_google_accounts
                SET last_seen_at=CURRENT_TIMESTAMP-INTERVAL '1 day' WHERE google_user_id=ANY(?)""",
                (self.google_ids,),
            )
            self.database.execute(
                conn,
                """UPDATE classroom_google_course_members
                SET last_seen_at=CURRENT_TIMESTAMP-INTERVAL '1 day' WHERE course_id=?""",
                (course_id,),
            )
            backdated = self.database.execute(
                conn,
                """SELECT a.google_user_id,a.last_seen_at,
                    m.last_seen_at AS member_last_seen
                FROM classroom_google_accounts a JOIN classroom_google_course_members m
                  ON m.google_user_id=a.google_user_id
                WHERE m.course_id=?""",
                (course_id,),
            ).fetchall()
            backdated_by_id = {row["google_user_id"]: row for row in backdated}

        changed_members = self._members()
        changed_members[0]["display_name"] = "Google Student Renamed"
        save_classroom_roster(self.database, course_id, changed_members)
        with self.database.connection() as conn:
            current = self.database.execute(
                conn,
                """SELECT a.google_user_id,a.revision,a.first_seen_at,
                    a.last_seen_at,m.first_seen_at AS member_first_seen,m.last_seen_at AS member_last_seen
                FROM classroom_google_accounts a JOIN classroom_google_course_members m
                  ON m.google_user_id=a.google_user_id
                WHERE m.course_id=? ORDER BY a.google_user_id""",
                (course_id,),
            ).fetchall()
        for row in current:
            before = original[row["google_user_id"]]
            old_observation = backdated_by_id[row["google_user_id"]]
            self.assertEqual(row["first_seen_at"], before["first_seen_at"])
            self.assertEqual(row["member_first_seen"], before["member_first_seen"])
            self.assertGreater(row["last_seen_at"], old_observation["last_seen_at"])
            self.assertGreater(
                row["member_last_seen"], old_observation["member_last_seen"]
            )
        revised = {row["google_user_id"]: row["revision"] for row in current}

        changes = [
            {
                "google_user_id": gid,
                "action": "link",
                "identity_id": str(self.identity_id),
                "expected_revision": revised[gid] + (1 if gid.endswith("-b") else 0),
            }
            for gid in self.google_ids
        ]
        with self.assertRaises(RuntimeError):
            apply_decisions(self.database, changes, str(self.actor_id))
        with self.database.connection() as conn:
            unchanged = self.database.execute(
                conn,
                """SELECT google_user_id,decision,identity_id,revision
                FROM classroom_google_accounts WHERE google_user_id=ANY(?) ORDER BY google_user_id""",
                (self.google_ids,),
            ).fetchall()
        self.assertEqual(
            [(r["decision"], r["identity_id"], r["revision"]) for r in unchanged],
            [("pending", None, revised[r["google_user_id"]]) for r in unchanged],
        )

        valid = [
            {
                "google_user_id": gid,
                "action": "link",
                "identity_id": str(self.identity_id),
                "expected_revision": revised[gid],
            }
            for gid in self.google_ids
        ]
        self.assertEqual(apply_decisions(self.database, valid, str(self.actor_id)), 2)
        with self.database.connection() as conn:
            linked = self.database.execute(
                conn,
                """SELECT google_user_id,decision,identity_id,revision
                FROM classroom_google_accounts WHERE google_user_id=ANY(?) ORDER BY google_user_id""",
                (self.google_ids,),
            ).fetchall()
            audits = self.database.execute(
                conn,
                """SELECT actor_user_id,details->>'google_user_id' AS google_user_id
                FROM audit_log WHERE entity_type='classroom_account' AND details->>'google_user_id'=ANY(?)
                ORDER BY details->>'google_user_id'""",
                (self.google_ids,),
            ).fetchall()
        self.assertEqual(len(linked), 2)
        for row in linked:
            self.assertIsInstance(row["identity_id"], UUID)
            self.assertEqual(row["identity_id"], self.identity_id)
            self.assertEqual(row["decision"], "linked")
        self.assertEqual(len(audits), 2)
        for row in audits:
            self.assertIsInstance(row["actor_user_id"], UUID)
        self.assertEqual(
            account_history(self.database, self.google_ids[0])[0]["details"]["method"],
            "admin",
        )

        with self.database.connection() as conn:
            linked_revision = self.database.execute(
                conn, "SELECT revision FROM classroom_google_accounts WHERE google_user_id=?",
                (self.google_ids[0],),
            ).fetchone()["revision"]
        unlink = [{
            "google_user_id": self.google_ids[0],
            "action": "unlink",
            "expected_revision": linked_revision,
        }]
        self.assertEqual(apply_decisions(self.database, unlink, str(self.actor_id)), 1)
        # A later roster observation must retain an explicit revocation.
        save_classroom_roster(self.database, course_id, self._members())
        with self.database.connection() as conn:
            revoked = self.database.execute(
                conn, "SELECT decision,identity_id,revision FROM classroom_google_accounts WHERE google_user_id=?",
                (self.google_ids[0],),
            ).fetchone()
        self.assertEqual(revoked["decision"], "revoked")
        self.assertIsNone(revoked["identity_id"])
        self.assertEqual(
            account_history(self.database, self.google_ids[0])[0]["action"],
            "classroom_account.unlink",
        )
        with self.assertRaises(RuntimeError):
            apply_decisions(self.database, [{
                "google_user_id": self.google_ids[0],
                "action": "link",
                "identity_id": str(self.identity_id),
                "expected_revision": revoked["revision"],
            }], str(self.actor_id), reliable_only=True)

        with psycopg.connect(self.database.database_url) as conn:
            access = conn.execute("""SELECT c.relrowsecurity,
                    has_table_privilege('anon','public.classroom_google_accounts','SELECT') AS anon_read,
                    has_table_privilege('authenticated','public.classroom_google_accounts','SELECT') AS auth_read,
                    has_table_privilege('service_role','public.classroom_google_accounts','SELECT') AS service_read,
                    has_table_privilege('anon','public.classroom_google_course_members','SELECT') AS anon_members_read,
                    has_table_privilege('authenticated','public.classroom_google_course_members','SELECT') AS auth_members_read
                FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                WHERE n.nspname='public' AND c.relname='classroom_google_accounts'""").fetchone()
        self.assertTrue(access[0])
        self.assertFalse(access[1])
        self.assertFalse(access[2])
        self.assertFalse(access[3])
        self.assertFalse(access[4])
        self.assertFalse(access[5])


if __name__ == "__main__":
    unittest.main()
