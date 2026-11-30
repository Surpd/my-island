from concurrent.futures import ThreadPoolExecutor
from datetime import date
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.database import Database
from backend.handlers.api import create_router
from backend.services.personal_workspace import LayoutUpdate, save_layout


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Database(Path(temp.name) / "layout.db")
        self.db.initialize()
        with self.db.connection() as conn:
            for index, role in enumerate(("admin", "admin", "student", "teacher"), start=1):
                row = self.db.execute(conn, "INSERT INTO users(telegram_user_id,role) VALUES (?,?) RETURNING id",
                                      (index, role)).fetchone()
                self.db.execute(conn, "INSERT INTO user_roles(user_id,role) VALUES (?,?)", (row["id"], role))
        app = FastAPI()
        app.include_router(create_router(self.db))
        self.client = TestClient(app)
        auth = patch("backend.handlers.api.resolve_auth", side_effect=lambda data, key: {"id": int(key), "dev": True})
        auth.start()
        self.addCleanup(auth.stop)
        self.path = "/api/admin/workspace/layout"

    def test_catalog_only_advertises_registered_sources_and_keeps_existing_instance(self):
        admin = {"X-Dev-Auth": "1"}
        teacher = {"instance_id": "load", "type": "teacher_load", "filters": {"start_day": "2026-12-28"}}
        with self.db.connection() as conn:
            import json
            self.db.execute(conn, "INSERT INTO admin_widget_layouts (user_id,revision,widgets_json) VALUES (1,1,?)",
                            (json.dumps([teacher]),))
        response = self.client.get(self.path, headers=admin)
        self.assertEqual(response.status_code, 200)
        layout = response.json()
        self.assertEqual(layout["widgets"][0]["instance_id"], "load")
        with patch.dict("os.environ", {"SCHEDULE_BACKEND": "canonical"}):
            for request in layout["requests"]:
                self.assertEqual(self.client.get(request, headers=admin).status_code, 200, request)
        if "teacher_load" not in layout["catalog"]:
            self.assertEqual(layout["requests"], {})
            self.assertEqual(layout["unavailable_instances"], ["load"])

    def test_two_users_multiple_instances_and_reset(self):
        admin = {"X-Dev-Auth": "1"}
        first = self.client.get(self.path, headers=admin)
        self.assertEqual(first.json()["revision"], 0)
        self.assertIn("no-store", first.headers["cache-control"])
        widgets = [{"instance_id": key, "type": "operational_day", "filters": {"day": day}}
                   for key, day in (("a", "2026-12-31"), ("b", "2026-12-31"), ("c", "2027-01-01"))]
        payload = {"expected_revision": 0, "widgets": widgets}
        response = self.client.put(self.path, json=payload, headers=admin)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(list(response.json()["requests"].values()), [["a", "b"], ["c"]])
        conflict = self.client.put(self.path, json=payload, headers=admin)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json()["detail"]["current"], response.json())
        self.assertEqual(self.client.get(self.path, headers={"X-Dev-Auth": "2"}).json()["revision"], 0)
        reset = self.client.put(self.path, json={"expected_revision": 1, "widgets": None}, headers=admin).json()
        self.assertEqual(reset["widgets"], first.json()["widgets"])
        self.assertEqual(reset["revision"], 2)

    def test_default_views_share_day_and_journal_responses(self):
        headers = {"X-Dev-Auth": "1"}
        with patch("backend.handlers.api.school_day", return_value=(date(2026, 11, 25), "Europe/Moscow")):
            response = self.client.get(self.path + "?day=2026-12-30", headers=headers)
        self.assertEqual(response.status_code, 200, response.text)
        layout = response.json()
        self.assertEqual(layout["school_day"], "2026-11-25")
        self.assertEqual(layout["selected_day"], "2026-12-30")
        requests = layout["requests"]
        self.assertEqual(requests["/api/admin/operations/day?day=2026-12-30"], ["today", "attention", "changes"])
        self.assertEqual(requests["/api/admin/analytics/journals?period_scope=current"], ["attention", "journals"])
        self.assertEqual(requests["/api/admin/operations/next-week-drafts?day=2026-12-30"], ["next-week"])
        workload = "/api/admin/analytics/teachers?compact=true&end_day=2027-01-03&start_day=2026-12-28"
        self.assertEqual(requests[workload], ["teachers"])

    def test_added_widgets_validate_filters_and_keep_distinct_requests(self):
        headers = {"X-Dev-Auth": "1"}
        widgets = [
            {"instance_id": "class", "type": "class_load", "filters": {"group_id": "class-7"}},
            {"instance_id": "first", "type": "journals", "expanded": True,
             "filters": {"grade": "07", "subject": "Информатика", "period_scope": "archive"}},
            {"instance_id": "second", "type": "journals", "filters": {"grade": "8", "subject": "Информатика"}},
        ]
        for kind, filters in (("class_load", {"end_day": "2026-11-29"}),
                              ("class_load", {"start_day": "2026-01-01", "end_day": "2027-01-02"}),
                              ("journals", {"grade": "12"}),
                              ("journals", {"start": "2026-11-29", "end": "2026-11-01"}),
                              ("occupied_rooms", {"teacher_id": "unrelated"})):
            invalid = [{"instance_id": "invalid", "type": kind, "filters": filters}]
            self.assertEqual(self.client.put(self.path, json={"expected_revision": 0, "widgets": invalid}, headers=headers).status_code, 422)
        response = self.client.put(self.path + "?day=2026-11-29", json={"expected_revision": 0, "widgets": widgets}, headers=headers)
        self.assertEqual(response.status_code, 200, response.text)
        layout = response.json()
        self.assertEqual(layout["widgets"][1]["filters"]["grade"], "7")
        saved = self.client.get(self.path, headers=headers).json()["widgets"][1]
        self.assertIs(saved["expanded"], True)
        self.assertEqual(saved["filters"]["period_scope"], "archive")
        self.assertEqual(list(layout["requests"].values()), [["class"], ["first"], ["second"]])
        with patch.dict("os.environ", {"SCHEDULE_BACKEND": "canonical"}):
            for request in layout["requests"]:
                self.assertEqual(self.client.get(request, headers=headers).status_code, 200, request)

    def test_future_schema_survives_a_stale_client(self):
        headers = {"X-Dev-Auth": "1"}
        with self.db.connection() as conn:
            self.db.execute(conn, """INSERT INTO admin_widget_layouts (user_id,revision,schema_version,widgets_json)
                VALUES (1,5,2,'{}')""")
        layout = self.client.get(self.path, headers=headers).json()
        self.assertTrue(layout["read_only"])
        self.assertEqual(layout["schema_version"], 2)
        response = self.client.put(self.path, headers=headers, json={"expected_revision": 5, "widgets": []})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["detail"]["current"], layout)

    def test_filters_roles_and_concurrent_first_write(self):
        for role in ("3", "4"):
            self.assertEqual(self.client.get(self.path, headers={"X-Dev-Auth": role}).status_code, 403)
            self.assertEqual(self.client.put(self.path, headers={"X-Dev-Auth": role},
                             json={"expected_revision": 0, "widgets": []}).status_code, 403)
        widget = {"instance_id": "t", "type": "teacher_load", "filters": {"path": "/other"}}
        self.assertEqual(self.client.put(self.path, json={"expected_revision": 0, "widgets": [widget]},
                                         headers={"X-Dev-Auth": "1"}).status_code, 422)
        change = LayoutUpdate(expected_revision=0, widgets=[])
        with ThreadPoolExecutor(max_workers=2) as pool:
            attempts = [pool.submit(save_layout, self.db, 1, change, date(2026, 11, 25)) for _ in range(2)]
            self.assertEqual(sorted(job.result()[0] for job in attempts), [False, True])
