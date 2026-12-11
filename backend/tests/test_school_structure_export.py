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
from backend.services.google_contract import SHEETS_READ_SCOPE, SHEETS_WRITE_SCOPE
from backend.services.school_structure_export import (
    APPROVED_ACCOUNT,
    APPROVED_OAUTH_CLIENT,
    SchoolStructureExportUnavailable,
    build_workbook,
    export_school_structure,
)

APPROVED_URL = "postgresql://postgres.kmrcbewmxeqqxfauiwyy@aws-1-eu-west-1.pooler.supabase.com/postgres"
def settings(**overrides):
    values = dict(app_env="production", database_url=APPROVED_URL, local_test_mode=False,
                  google_oauth_client_id=APPROVED_OAUTH_CLIENT,
                  google_oauth_allowed_email=APPROVED_ACCOUNT,
                  google_oauth_client_secret="fixture", google_oauth_redirect_uri="https://example.invalid",
                  google_oauth_token_encryption_key="fixture", google_sheets_spreadsheet_id="",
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

    def test_rejects_unapproved_configuration_and_read_only_grants(self):
        database = Mock(database_url=APPROVED_URL)
        with patch("backend.services.school_structure_export.load_google_client") as load:
            with self.assertRaises(SchoolStructureExportUnavailable):
                export_school_structure(database, settings(google_oauth_allowed_email="wrong@example.invalid"))
            load.assert_not_called()
            client = Mock(token={"scope": SHEETS_READ_SCOPE})
            load.return_value = client, APPROVED_ACCOUNT
            with self.assertRaises(SchoolStructureExportUnavailable):
                export_school_structure(database, settings())
            client.create_spreadsheet.assert_not_called()

    def test_create_uses_only_the_new_workbook_and_derives_its_url_from_the_id(self):
        database = Mock(database_url=APPROVED_URL)
        google = Mock(token={"scope": SHEETS_WRITE_SCOPE})
        google.create_spreadsheet.return_value = {"spreadsheetId": "new-book", "spreadsheetUrl": "https://example.invalid"}
        with patch("backend.services.school_structure_export.ReadOnlySchoolDatabase.connection", return_value=nullcontext(Mock())), \
                patch("backend.services.school_structure_export.load_google_client", return_value=(google, APPROVED_ACCOUNT)), \
                patch("backend.services.school_structure_export.school_editor_directory", return_value={
                    "groups": [], "students": [], "teachers": [],
                }), patch("backend.services.school_structure_export.list_colors", return_value=[]):
            output = export_school_structure(database, settings())
        self.assertEqual(output, {"spreadsheet_id": "new-book", "spreadsheet_url": "https://docs.google.com/spreadsheets/d/new-book/edit"})
        self.assertEqual(len(google.method_calls), 1)
        self.assertEqual(google.method_calls[0][0], "create_spreadsheet")
        self.assertEqual(len(google.create_spreadsheet.call_args.args[0]["sheets"]), 6)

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
                patch("backend.services.school_structure_export.export_school_structure", return_value=exported) as export:
            browser_path = "/api/admin/school-structure/export"
            school_path = "/api/admin/school/school-structure/export"
            self.assertEqual(client.post(browser_path, headers={"X-Dev-Auth": "admin:1"}).status_code, 401)
            self.assertEqual(client.post(browser_path, headers={"X-Dev-Auth": "browser:student-token"}).status_code, 403)
            self.assertEqual(client.post(school_path, headers={"X-School-Admin-Session": "student-token"}).status_code, 401)
            export.assert_not_called()
            approved_session[0] = True
            self.assertEqual(client.post(browser_path, headers={"X-Dev-Auth": "browser:admin-token"}).json(), exported)
            self.assertEqual(client.post(school_path, headers={"X-School-Admin-Session": "admin-token"}).json(), exported)
            self.assertEqual(export.call_count, 2)
            self.assertIs(export.call_args.args[0], database)
