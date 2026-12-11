import json
import os
from contextlib import nullcontext
from datetime import datetime
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.handlers.api import create_router
from backend.handlers.school_directory_api import create_school_directory_router
from backend.services.google_contract import SCHOOL_SCHEDULE_SPREADSHEET_ID
from backend.services.google_live import GoogleLiveError
from backend.services.school_structure_export import (
    INITIAL_TAB,
    METADATA_ID,
    METADATA_KEY,
    SYNTHETIC_PROBE_TIMESTAMPS,
    TAB_TITLES,
    WORKBOOK_TITLE,
    SchoolStructureExportUnavailable,
    build_workbook,
    export_school_structure,
    school_structure_export_status,
)

APPROVED_URL = "postgresql://postgres.kmrcbewmxeqqxfauiwyy@aws-1-eu-west-1.pooler.supabase.com/postgres"
def settings(**overrides):
    values = dict(app_env="production", database_url=APPROVED_URL, local_test_mode=False,
                  google_sheets_auth_mode="service_account", google_sheets_spreadsheet_id="",
                  google_classroom_course_id="")
    return SimpleNamespace(**(values | overrides))


class SchoolStructureWorkbookTest(unittest.TestCase):
    def test_matrix_expands_grade_assignments_and_keeps_names_as_literal_text(self):
        grade_two = {"id": "c2", "name": "2А", "group_type": "class"}
        grade_ten = {"id": "c10", "name": "10А", "group_type": "class"}
        archived = {"id": "c11", "name": "11А", "group_type": "class", "archived_at": "2026-12-10"}
        directory = {
            "groups": [grade_ten, archived, grade_two],
            "students": [{"id": "s1", "display_name": '=IMPORTDATA("example")', "base_classes": [grade_two]}],
            "teachers": [{"id": "t1", "display_name": "Учитель", "subjects": ["Алгебра"],
                          "teacher_assignments": [{"grade_level": 10, "subject": "Алгебра", "active": True},
                                                  {"group_id": "c11", "subject": "Алгебра", "active": True}]}],
        }
        workbook = build_workbook(directory, {"t1": "#1155AA"}, datetime(2026, 12, 11))
        sheets = {sheet["properties"]["title"]: sheet["data"][0]["rowData"] for sheet in workbook["sheets"]}
        self.assertEqual(list(sheets), ["Сводка", "Предметы × классы", "Учителя", "Ученики", "Классы", "Группы"])
        matrix = sheets["Предметы × классы"]
        self.assertEqual([cell["userEnteredValue"]["stringValue"] for cell in matrix[0]["values"]], ["Предмет", "2А", "10А"])
        assigned = matrix[1]["values"][2]
        self.assertEqual(assigned["userEnteredValue"], {"stringValue": "Учитель"})
        self.assertAlmostEqual(assigned["userEnteredFormat"]["backgroundColorStyle"]["rgbColor"]["blue"], 170 / 255)
        student = sheets["Ученики"][1]["values"][0]["userEnteredValue"]
        self.assertEqual(student, {"stringValue": '=IMPORTDATA("example")'})
        self.assertEqual(sheets["Классы"][1]["values"][1]["userEnteredValue"], {"numberValue": 1})

    def test_group_scope_intersects_declared_classes_and_colors_qualified_coteachers(self):
        grade_a = {"id": "c1", "name": "7-А", "group_type": "class"}
        grade_b = {"id": "c2", "name": "7-Б", "group_type": "class"}
        cross_grade = {"id": "c3", "name": "8-А", "group_type": "class"}
        group = {"id": "g1", "name": "Экзамен", "group_type": "subject_group", "exam_track": "advanced",
                 "base_class_name": "7-А/Б"}
        teachers = [
            {"id": teacher_id, "display_name": name, "teacher_assignments":
             [{"group_id": "g1", "grade_level": 7, "subject": "Математика", "active": True}]}
            for teacher_id, name in (("t1", "Анна"), ("t2", "Борис"))
        ]
        workbook = build_workbook({
            "groups": [grade_a, grade_b, cross_grade, group], "teachers": teachers,
            "students": [
                {"id": "s1", "display_name": "Ученик 1", "base_classes": [grade_a], "instructional_memberships": [group]},
                {"id": "s2", "display_name": "Ученик 2", "base_classes": [cross_grade], "instructional_memberships": [group]},
            ],
        }, {"t1": "#1155AA", "t2": "#FF4030"}, datetime(2026, 12, 11))
        matrix = workbook["sheets"][1]["data"][0]["rowData"][1]["values"]
        self.assertEqual([cell["userEnteredValue"]["stringValue"] for cell in matrix], [
            "Математика",
            "Анна · Экзамен · Профильный уровень\nБорис · Экзамен · Профильный уровень",
            "", "",
        ])
        self.assertEqual([run["startIndex"] for run in matrix[1]["textFormatRuns"]],
                         [0, len("Анна · Экзамен · Профильный уровень") + 1])
        students = workbook["sheets"][3]["data"][0]["rowData"]
        self.assertEqual(students[1]["values"][3]["userEnteredValue"], {"stringValue": "Экзамен"})


    def test_matrix_intersects_explicit_admin_class_subgroup_and_grade_exam_direction(self):
        grade_a = {"id": "c1", "name": "base:9:a", "base_class_name": "9-А", "display_name": "Альфа", "group_type": "class"}
        grade_b = {"id": "c2", "name": "base:9:b", "base_class_name": "9-Б", "display_name": "Бета", "group_type": "class"}
        cross_grade = {"id": "c3", "name": "10-А", "group_type": "class"}
        advanced = {"id": "profile", "name": "Математика A", "group_type": "subject_group", "subject": "Математика",
                    "base_class_name": "9-А/Б", "exam_track": "advanced", "subject_subgroup": "A"}
        basic = {"id": "basic", "name": "Математика Б", "group_type": "subject_group", "subject": "Математика",
                 "base_class_name": "9-Б", "exam_track": "basic"}
        general_math = {"id": "general", "name": "Математика", "group_type": "subject_group", "subject": "Математика",
                        "base_class_name": "9-А/Б"}
        teachers = [
            {"id": "unmatched-subgroup", "display_name": "Денис", "teacher_assignments": [
                {"group_id": "general", "subject_subgroup": "В", "active": True},
            ]},
            {"id": "admin-class", "display_name": "Анна", "teacher_assignments": [
                {"group_id": "profile", "base_class_name": "9-А/Б", "assignment_base_class_name": "9-Б",
                 "active": True},
            ]},
            {"id": "grade", "display_name": "Борис", "teacher_assignments": [
                {"grade_level": 9, "exam_track": "basic", "subject": "Математика", "active": True},
            ]},
            {"id": "incorrect", "display_name": "Виктор", "teacher_assignments": [
                {"group_id": "profile", "subject_subgroup": "Б", "active": True},
            ]},
            {"id": "catalog-only", "display_name": "Галина", "subjects": ["Математика"], "teacher_assignments": []},
        ]
        workbook = build_workbook({
            "groups": [grade_a, grade_b, cross_grade, advanced, basic, general_math], "teachers": teachers,
            "students": [
                {"id": "s1", "display_name": "Ученик 1", "base_classes": [grade_a], "instructional_memberships": [advanced]},
                {"id": "s2", "display_name": "Ученик 2", "base_classes": [grade_b], "instructional_memberships": [advanced, basic]},
                {"id": "s3", "display_name": "Ученик 3", "base_classes": [cross_grade], "instructional_memberships": [advanced]},
            ],
        }, {}, datetime(2026, 12, 11))
        matrix = workbook["sheets"][1]["data"][0]["rowData"][1]["values"]
        self.assertEqual([cell["userEnteredValue"]["stringValue"] for cell in matrix], [
            "Математика", "",
            "Анна · Математика A · Подгруппа A · Профильный уровень\nБорис · Базовый уровень",
            "",
        ])


    def test_independent_subgroup_requires_shared_pupils_in_the_administrative_class(self):
        classes = [{"id": name, "name": name, "group_type": "class"} for name in ("9-А", "9-Б")]
        broad = {"id": "broad", "name": "Курс", "subject": "Химия", "group_type": "subject_group"}
        exam = {"id": "exam", "name": "Подготовка", "subject": "Химия", "group_type": "subject_group",
                "exam_track": "ОГЭ"}
        students = [{"id": str(i), "display_name": str(i), "base_classes": [klass],
                     "instructional_memberships": memberships}
                    for i, (klass, memberships) in enumerate(((classes[0], [broad]), (classes[0], [exam]),
                                                              (classes[1], [broad, exam])))]
        teachers = [{"id": "t", "display_name": "Педагог", "teacher_assignments": [
            {"group_id": "broad", "active": True, "exam_track": "ОГЭ"}]}]
        workbook = build_workbook({"groups": [*classes, broad, exam], "students": students, "teachers": teachers},
                                  {}, datetime(2026, 12, 11))
        row = workbook["sheets"][1]["data"][0]["rowData"][1]["values"]
        self.assertEqual([cell["userEnteredValue"]["stringValue"] for cell in row],
                         ["Химия", "", "Педагог · Курс · Экзамен: ОГЭ"])

    def test_instructional_split_alias_maps_only_its_observed_administrative_classes(self):
        grade_a = {"id": "c1", "name": "7-А", "group_type": "class"}
        grade_b = {"id": "c2", "name": "7-Б", "group_type": "class"}
        grade_c = {"id": "c3", "name": "7-В", "group_type": "class"}
        split = {
            "id": "s1", "name": "grade7:split:1", "display_name": "Математика · 7.1",
            "group_type": "subject_group", "semantic_dimension": "grade7_shared_split",
            "role": "instructional_partition", "subject_subgroup": "1",
        }
        no_roster = {**split, "id": "s2", "name": "grade7:split:2", "subject_subgroup": "2"}
        ege = {**split, "id": "ege", "name": "ege:math", "display_name": "ЕГЭ математика",
               "subject_subgroup": None, "exam_track": "advanced", "base_class_name": "7-А"}
        teachers = [
            {"id": "t1", "display_name": "Анна", "teacher_assignments": [
                {"group_id": "s1", "assignment_base_class_name": "7-1", "subject": "Физика", "active": True},
            ]},
            {"id": "t2", "display_name": "Борис", "teacher_assignments": [
                {"group_id": "s1", "assignment_base_class_name": "7-2", "subject": "Физика", "active": True},
            ]},
            {"id": "t3", "display_name": "Виктор", "teacher_assignments": [
                {"group_id": "s2", "assignment_base_class_name": "7-2", "subject": "Физика", "active": True},
                {"group_id": "ege", "exam_track": "basic", "subject": "Математика", "active": True},
            ]},
        ]
        workbook = build_workbook({
            "groups": [grade_a, grade_b, grade_c, split, no_roster, ege], "teachers": teachers,
            "students": [
                {"id": "u1", "display_name": "Ученик 1", "base_classes": [grade_a], "instructional_memberships": [split]},
                {"id": "u2", "display_name": "Ученик 2", "base_classes": [grade_b], "instructional_memberships": [split]},
            ],
        }, {}, datetime(2026, 12, 11))
        matrix = workbook["sheets"][1]["data"][0]["rowData"]
        rows = [[cell["userEnteredValue"]["stringValue"] for cell in row["values"]] for row in matrix]
        self.assertIn(["Физика", "Анна · Подгруппа 7.1", "Анна · Подгруппа 7.1", ""], rows)
        self.assertIn(["Математика", "", "", ""], rows)
        teacher_rows = workbook["sheets"][2]["data"][0]["rowData"]
        review = teacher_rows[3]["values"][3]["userEnteredValue"]["stringValue"]
        self.assertIn("ЕГЭ математика", review)
        self.assertIn("«basic» в назначении, «advanced» в группе", review)



class SchoolStructurePublishingTest(unittest.TestCase):
    def setUp(self):
        self.target = "structure-book"
        self.database = Mock(database_url=APPROVED_URL)
        self.database.connection.return_value = nullcontext(Mock())
        self.database.execute.return_value.fetchone.return_value = {"acquired": True}
        self.google = Mock()
        self.google.batch_update_spreadsheet.return_value = {"spreadsheetId": self.target}
        self.identity = Mock()
        self.approve_target(self.target)
        privacy = patch("backend.services.school_structure_export.anonymous_export_denied", return_value=True)
        self.anonymous_denied = privacy.start()
        self.addCleanup(privacy.stop)
        for replacement in (
            patch("backend.services.school_structure_export.IDENTITY_PATH", self.identity),
            patch("backend.services.school_structure_export.structure_export_client", return_value=self.google),
            patch("backend.services.school_structure_export.ReadOnlySchoolDatabase.connection",
                  return_value=nullcontext(Mock())),
            patch("backend.services.school_structure_export.school_editor_directory",
                  return_value={"groups": [], "students": [], "teachers": []}),
            patch("backend.services.school_structure_export.list_colors", return_value=[]),
        ):
            replacement.start()
            self.addCleanup(replacement.stop)

    def approve_target(self, target):
        self.identity.read_text.return_value = json.dumps({
            "approvedExternalTargets": {"googleSheetsStructureExport": {"spreadsheetId": target}},
        })

    def metadata(self, sheets):
        return {"spreadsheetId": self.target, "properties": {"title": WORKBOOK_TITLE}, "sheets": sheets}

    def initial_metadata(self, *, cell=None):
        init_props = {"sheetId": 0, "title": INITIAL_TAB}
        layout = self.metadata([{"properties": {**init_props, "sheetType": "GRID"}}])
        checked = self.metadata([{"properties": init_props, "data": [
            {"rowData": [{"values": [cell]}]} if cell else {},
        ]}])
        self.google.get.side_effect = [layout, checked]

    def managed_metadata(self, state):
        result = self.metadata([{"properties": {"sheetId": gid, "title": title, "sheetType": "GRID"}}
                                for title, gid in state["tabs"].items()])
        result["developerMetadata"] = [{
            "metadataId": METADATA_ID, "metadataKey": METADATA_KEY, "visibility": "PROJECT",
            "location": {"spreadsheet": True}, "metadataValue": json.dumps(state),
        }]
        self.google.get.side_effect = None
        self.google.get.return_value = result
        return result

    def test_initialization_and_repeat_keep_the_same_book_and_sheet_ids(self):
        self.initial_metadata()
        initial = school_structure_export_status(self.database, settings())
        self.assertIsNone(initial["exported_at"])
        metadata_request, grid_request = self.google.get.call_args_list
        self.assertEqual(metadata_request.args[2]["commentsViewMode"], "COMMENTS_VIEW_MODE_INCLUDED")
        self.assertEqual(grid_request.args[2]["ranges"], f"'{INITIAL_TAB}'")
        self.google.batch_update_spreadsheet.assert_not_called()
        self.initial_metadata()
        first = export_school_structure(self.database, settings())
        target, batch = self.google.batch_update_spreadsheet.call_args.args
        self.assertEqual(target, self.target)
        self.assertEqual(first["spreadsheet_url"], "https://docs.google.com/spreadsheets/d/structure-book/edit")
        self.assertEqual(first["sheet_titles"], list(TAB_TITLES))
        self.assertEqual(sum("addSheet" in req for req in batch), 5)
        marker = batch[-1]["createDeveloperMetadata"]["developerMetadata"]
        state = json.loads(marker["metadataValue"])
        self.assertEqual(first["exported_at"], state["exported_at"])
        self.assertEqual(state["tabs"]["Сводка"], 0)
        self.managed_metadata(state)
        self.assertEqual(school_structure_export_status(self.database, settings()), first)

        repeated = export_school_structure(self.database, settings())
        target, batch = self.google.batch_update_spreadsheet.call_args.args
        self.assertEqual(target, self.target)
        self.assertFalse(any("addSheet" in req for req in batch))
        self.assertEqual([req["updateCells"]["range"] for req in batch if "updateCells" in req],
                         [{"sheetId": gid} for gid in state["tabs"].values()])
        new_marker = batch[-1]["updateDeveloperMetadata"]["developerMetadata"]
        self.assertEqual(json.loads(new_marker["metadataValue"]),
                         {**state, "exported_at": repeated["exported_at"]})

    def test_status_hides_both_synthetic_probe_timestamps(self):
        for timestamp in SYNTHETIC_PROBE_TIMESTAMPS.values():
            with self.subTest(timestamp=timestamp):
                self.managed_metadata({"tabs": dict(zip(TAB_TITLES, range(6))), "exported_at": timestamp})
                response = school_structure_export_status(self.database, settings())
                self.assertIsNone(response["exported_at"])
                self.assertEqual(response["spreadsheet_id"], self.target)
        self.google.batch_update_spreadsheet.assert_not_called()

    def test_known_source_or_oauth_mode_is_rejected_before_provider_calls(self):
        with self.assertRaises(SchoolStructureExportUnavailable):
            export_school_structure(self.database, settings(google_sheets_auth_mode="oauth"))
        self.approve_target(SCHOOL_SCHEDULE_SPREADSHEET_ID)
        with self.assertRaises(SchoolStructureExportUnavailable):
            export_school_structure(self.database, settings())
        self.assertEqual(self.google.method_calls, [])

    def test_unknown_anonymous_access_or_nonblank_initial_cell_prevents_write(self):
        self.anonymous_denied.return_value = False
        with self.assertRaises(SchoolStructureExportUnavailable):
            export_school_structure(self.database, settings())
        with self.assertRaises(SchoolStructureExportUnavailable):
            school_structure_export_status(self.database, settings())
        self.google.get.assert_not_called()
        self.anonymous_denied.return_value = True
        self.initial_metadata(cell={"note": "Occupied"})
        with self.assertRaises(SchoolStructureExportUnavailable):
            export_school_structure(self.database, settings())
        self.google.batch_update_spreadsheet.assert_not_called()

    def test_anonymous_access_is_confirmed_again_before_writing(self):
        self.initial_metadata()
        self.anonymous_denied.side_effect = [True, False]
        with self.assertRaises(SchoolStructureExportUnavailable):
            export_school_structure(self.database, settings())
        self.google.batch_update_spreadsheet.assert_not_called()


    def test_replaced_tab_or_missing_marker_prevents_write(self):
        state = {"tabs": dict(zip(TAB_TITLES, range(6))), "exported_at": "2026-12-11T00:00:00+00:00"}
        response = self.managed_metadata(state)
        response["sheets"][1]["properties"]["sheetId"] = 99
        with self.assertRaises(SchoolStructureExportUnavailable):
            export_school_structure(self.database, settings())
        response["sheets"][1]["properties"]["sheetId"] = 1
        del response["developerMetadata"]
        with self.assertRaises(SchoolStructureExportUnavailable):
            export_school_structure(self.database, settings())
        self.google.batch_update_spreadsheet.assert_not_called()

    def test_failure_does_not_report_success_or_retry_write(self):
        self.initial_metadata()
        self.google.batch_update_spreadsheet.side_effect = GoogleLiveError("No confirmation")
        with self.assertRaises(GoogleLiveError):
            export_school_structure(self.database, settings())
        self.google.batch_update_spreadsheet.assert_called_once()


class SchoolStructureExportRoutesTest(unittest.TestCase):
    def test_both_routes_require_admin_and_use_canonical_backend_database(self):
        database = Mock(database_url=APPROVED_URL)
        database.get_admin_browser_session.side_effect = lambda token: (
            {"user_id": "a1", "telegram_user_id": 1} if token in {"admin-token", "student-token"} else None
        )
        database.user_has_role.side_effect = lambda user, role: approved_session[0] and role == "admin"
        database.get_access_subject.side_effect = lambda **kwargs: {"roles": ["admin"] if approved_session[0] else ["student"]}
        approved_session = [False]
        app = FastAPI()
        app.include_router(create_router(database))
        app.include_router(create_school_directory_router(database))
        client = TestClient(app)
        exported = {"spreadsheet_id": "created-book", "spreadsheet_url": "https://docs.google.com/spreadsheets/d/created-book/edit"}
        with patch.dict(os.environ, {"MY_ISLAND_CONSOLIDATED_SCHEDULE": "1"}, clear=True), \
                patch("backend.handlers.school_directory_api.get_settings", return_value=settings()), \
                patch("backend.services.school_structure_export.export_school_structure", return_value=exported) as export, \
                patch("backend.services.school_structure_export.school_structure_export_status", return_value=exported) as status:
            browser_path = "/api/admin/school-structure/export"
            school_path = "/api/admin/school/school-structure/export"
            self.assertEqual(client.post(browser_path, headers={"X-Dev-Auth": "admin:1"}).status_code, 401)
            self.assertEqual(client.post(browser_path, headers={"X-Dev-Auth": "browser:student-token"}).status_code, 403)
            self.assertEqual(client.post(school_path, headers={"X-School-Admin-Session": "student-token"}).status_code, 401)
            self.assertEqual(client.get(browser_path, headers={"X-Dev-Auth": "browser:student-token"}).status_code, 403)
            self.assertEqual(client.get(school_path, headers={"X-School-Admin-Session": "student-token"}).status_code, 401)
            export.assert_not_called()
            status.assert_not_called()
            approved_session[0] = True
            self.assertEqual(client.post(browser_path, headers={"X-Dev-Auth": "browser:admin-token"}).json(), exported)
            self.assertEqual(client.post(school_path, headers={"X-School-Admin-Session": "admin-token"}).json(), exported)
            self.assertEqual(client.get(browser_path, headers={"X-Dev-Auth": "browser:admin-token"}).json(), exported)
            self.assertEqual(client.get(school_path, headers={"X-School-Admin-Session": "admin-token"}).json(), exported)
            self.assertEqual(export.call_count, 2)
            self.assertEqual(status.call_count, 2)
            self.assertIs(export.call_args.args[0], database)
