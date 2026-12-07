import os
from pathlib import Path
from unittest import TestCase, skipUnless
from urllib.parse import urlsplit

@skipUnless(os.getenv("WEEK_SHEETS_TEST_DATABASE_URL"), "requires disposable PostgreSQL 17")
class AlertMigrationTests(TestCase):
    def test_rls_grants_constraints_and_repeat_application(self):
        import psycopg
        dsn = os.environ["WEEK_SHEETS_TEST_DATABASE_URL"]
        url = urlsplit(dsn)
        self.assertIn(url.hostname, {"localhost", "127.0.0.1"})
        self.assertEqual((url.port, url.path), (55459, "/my_island_weekly_sheets_test"))
        sql = Path("backend/migrations/061_google_sync_alerts.sql").read_text()
        with psycopg.connect(dsn, autocommit=True) as conn:
            conn.execute(sql)
            conn.execute(sql)
            self.assertTrue(conn.execute("SELECT relrowsecurity FROM pg_class WHERE oid='public.google_sync_alerts'::regclass").fetchone()[0])
            for role in ["anon", "authenticated"]:
                for privilege in ["SELECT", "INSERT", "UPDATE", "DELETE"]:
                    self.assertFalse(conn.execute("SELECT has_table_privilege(%s,'public.google_sync_alerts',%s)", (role,privilege)).fetchone()[0])
            for privilege in ["SELECT", "INSERT", "UPDATE"]:
                self.assertTrue(conn.execute("SELECT has_table_privilege('service_role','public.google_sync_alerts',%s)", (privilege,)).fetchone()[0])
            self.assertFalse(conn.execute("SELECT has_table_privilege('service_role','public.google_sync_alerts','DELETE')").fetchone()[0])
            with self.assertRaises(psycopg.errors.CheckViolation):
                conn.execute("INSERT INTO public.google_sync_alerts(source_key,failures) VALUES ('negative-count-test',-1)")
