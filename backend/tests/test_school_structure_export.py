import json
import os
from contextlib import nullcontext
from datetime import date, datetime
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.handlers.api import create_router
from backend.handlers.school_directory_api import create_school_directory_router
from backend.services.google_contract import SCHOOL_SCHEDULE_SPREADSHEET_ID
from backend.services.google_live import GoogleLiveError
from backend.services.school_experiment_workspace import school_editor_directory
from backend.services.school_structure_export import (
    INITIAL_TAB,
    METADATA_ID,
    METADATA_KEY,
    V1_METADATA_ID,
    V1_METADATA_KEY,
    SYNTHETIC_PROBE_TIMESTAMPS,
    TAB_TITLES,
    WORKBOOK_TITLE,
    SchoolStructureExportUnavailable,
    build_workbook,
    export_school_structure,
    school_structure_export_status,
    _merge_fingerprint,
    _publish_requests,
    _workbook_merges,
    _read_structure_layout,
)
from backend.services.school_structure_probe import _workbook as _synthetic_probe_workbook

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
        self.assertEqual(list(sheets), ["Сводка", "Предметы × классы", "Учителя", "Ученики", "Классы", "Группы", "Экзамены"])
        matrix = sheets["Предметы × классы"]
        self.assertEqual([cell["userEnteredValue"]["stringValue"] for cell in matrix[0]["values"]], ["Предмет", "2А", "10А"])
        assigned = matrix[1]["values"][2]
        self.assertEqual(assigned["userEnteredValue"], {"stringValue": "Учитель"})
        self.assertAlmostEqual(assigned["userEnteredFormat"]["backgroundColorStyle"]["rgbColor"]["blue"], 170 / 255)
        student = sheets["Ученики"][1]["values"][0]["userEnteredValue"]
        self.assertEqual(student, {"stringValue": '=IMPORTDATA("example")'})
        self.assertEqual(sheets["Классы"][1]["values"][0]["userEnteredValue"], {"numberValue": 1})
        self.assertEqual(sheets["Классы"][1]["values"][1]["userEnteredValue"], student)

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
        self.assertEqual(students[1]["values"][2]["userEnteredValue"], {"stringValue": "Экзамен"})
        self.assertEqual(students[1]["values"][3]["userEnteredValue"], {"stringValue": ""})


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
        self.assertIn("разные направления", review)


    def test_horizontal_rosters_use_effective_classes_and_preserve_numbering(self):
        class_a, class_b = (
            {"id": label, "name": label, "group_type": "class"} for label in ("9-А", "9-Б")
        )
        workbook = build_workbook({"groups": [class_a, class_b], "teachers": [], "students": [
            {"id": "a2", "display_name": "Яна", "base_classes": [class_a]},
            {"id": "a1", "display_name": "Анна", "base_classes": [class_a]},
            {"id": "b1", "display_name": "Борис", "base_classes": [class_b]},
            {"id": "excluded", "display_name": "Исключён из класса", "class_name": "9-Б", "base_classes": []},
        ]}, {}, datetime(2026, 12, 11))
        rosters = workbook["sheets"][4]
        self.assertEqual(rosters["properties"]["gridProperties"]["frozenRowCount"], 1)
        self.assertFalse(rosters.get("merges"))
        rows = rosters["data"][0]["rowData"]
        self.assertEqual(cell_values(rows[0]), ["№", "9-А · 2", "№", "9-Б · 1"])
        self.assertEqual(cell_values(rows[1]), [1, "Анна", 1, "Борис"])
        self.assertEqual(cell_values(rows[2]), [2, "Яна", "", ""])
        self.assertIn("right", rows[1]["values"][1]["userEnteredFormat"]["borders"])

    def test_compact_class_names_are_used_across_workbook(self):
        class_a = {"id": "a", "name": "base:9:a", "display_name": "9-Ан · базовый класс",
                   "base_class_name": "9-Ан", "group_type": "class"}
        class_ten = {"id": "ten", "name": "base:10", "display_name": "10 · базовый класс",
                     "base_class_name": "10", "group_type": "class"}
        group = {"id": "math", "name": "Группа", "subject": "Математика",
                 "base_class_name": "9-А", "group_type": "subject_group"}
        workbook = build_workbook({
            "groups": [class_a, class_ten, group],
            "students": [{"id": "s1", "display_name": "Ученик", "base_classes": [class_a],
                          "instructional_memberships": [group]}],
            "teachers": [{"id": "t1", "display_name": "Педагог", "teacher_assignments": [
                {"group_id": "a", "subject": "Математика", "active": True},
            ]}],
        }, {}, datetime(2026, 12, 11))
        rows = {sheet["properties"]["title"]: [cell_values(row) for row in sheet["data"][0]["rowData"]]
                for sheet in workbook["sheets"]}
        self.assertEqual(rows["Предметы × классы"][0], ["Предмет", "9-Ан", "10 класс"])
        self.assertIn("Педагог", rows["Предметы × классы"][1][1])
        self.assertEqual(rows["Ученики"][1][1], "9-Ан")
        self.assertEqual(rows["Классы"][0], ["№", "9-Ан · 1", "№", "10 класс · 0"])
        self.assertIn([1, "Ученик", "9-Ан", "Нет назначения"], rows["Группы"])
        self.assertIn(["Ученик", "9-Ан", ""], rows["Экзамены"])
        self.assertFalse(any("базовый класс" in str(cell) for tab in rows.values() for row in tab for cell in row))

    def test_group_assignment_shows_its_class_scope_in_an_independent_panel(self):
        class_a, class_b = ({"id": label, "name": label, "group_type": "class"} for label in ("9-А", "9-Б"))
        group = {"id": "chem", "name": "Химия смешанная", "subject": "Химия", "base_class_name": "9-А/Б",
                 "group_type": "subject_group"}
        workbook = build_workbook({
            "groups": [class_a, class_b, group],
            "students": [{"id": name, "display_name": name, "base_classes": [klass],
                          "instructional_memberships": [group]}
                         for name, klass in (("Алексей", class_b), ("Яна", class_a))],
            "teachers": [{"id": "t1", "display_name": "Педагог", "teacher_assignments": [
                {"group_id": "chem", "active": True, "assignment_base_class_name": "9-А"}]}],
        }, {}, datetime(2026, 12, 11))
        group_sheet = workbook["sheets"][5]
        rows = [cell_values(row) for row in group_sheet["data"][0]["rowData"]]
        self.assertEqual(rows[1][0], "9 параллель")
        self.assertEqual(rows[3][0], "9-А, 9-Б")
        self.assertEqual(rows[5], [1, "Алексей", "9-Б", "Педагог · 9-А"])
        self.assertEqual(rows[6], [2, "Яна", "9-А", ""])
        self.assertIn({"startRowIndex": 5, "endRowIndex": 7, "startColumnIndex": 3, "endColumnIndex": 4},
                      group_sheet["merges"])

    def test_subject_band_and_cells_stop_at_its_own_last_group(self):
        class_a = {"id": "a", "name": "9-А", "group_type": "class"}
        groups = [{"id": name, "name": name, "subject": subject, "base_class_name": "9-А",
                   "group_type": "subject_group"}
                  for name, subject in (("9А История", "История"), ("Химия А", "Химия"), ("Химия Б", "Химия"))]
        workbook = build_workbook({"groups": [class_a, *groups], "teachers": [], "students": []}, {}, datetime(2026, 12, 11))
        sheet = workbook["sheets"][5]
        self.assertEqual(sheet["properties"]["gridProperties"]["columnCount"], 8)
        first_range = sheet["merges"][0]
        self.assertEqual(first_range["endColumnIndex"], 4)
        rows = sheet["data"][0]["rowData"]
        self.assertEqual(len(rows[0]["values"]), 4)
        self.assertEqual(len(rows[5]["values"]), 4)
        self.assertIn("right", rows[5]["values"][3]["userEnteredFormat"]["borders"])
        self.assertTrue(any(len(row["values"]) == 8 for row in rows))

    def test_exam_sections_show_only_explicit_choices_and_preserve_unknown_grade(self):
        classes = [{"id": str(grade), "name": f"{grade}-А", "group_type": "class"} for grade in (9, 10, 11)]
        study = {"id": "study", "name": "История ОГЭ", "subject": "История", "exam_track": "ОГЭ",
                 "group_type": "subject_group"}
        profile = {"id": "profile", "name": "Профиль", "subject": "Математика", "exam_track": "advanced",
                   "base_class_name": "11-А", "group_type": "exam_track"}
        workbook = build_workbook({
            "groups": [*classes, study, profile], "teachers": [],
            "students": [
                {"id": "1", "display_name": "Аня", "base_classes": [classes[0]]},
                {"id": "2", "display_name": "Борис", "base_classes": [classes[0]], "instructional_memberships": [study]},
                {"id": "3", "display_name": "Вера", "base_classes": [classes[1]]},
                {"id": "4", "display_name": "Глеб", "base_classes": [classes[2]], "exam_profile_memberships": [profile]},
                {"id": "5", "display_name": "Денис", "class_name": "11-Б", "base_classes": []},
                {"id": "6", "display_name": "Ирина", "base_classes": [classes[2]], "status": "inactive"},
            ],
            "exam_selections": [
                {"identity_id": "1", "grade_level": "9", "subject": "Биология", "selection_kind": "oge"},
                {"identity_id": "3", "grade_level": "10", "subject": "Информатика", "selection_kind": "ege_profile"},
                {"identity_id": "4", "grade_level": "11", "subject": "Математика", "selection_kind": "ege_profile"},
                {"identity_id": "5", "grade_level": "12", "subject": "География", "selection_kind": "ege_profile"},
                {"identity_id": "6", "grade_level": "11", "subject": "Физика", "selection_kind": "ege_profile"},
            ],
        }, {}, datetime(2026, 12, 11))
        exam = workbook["sheets"][6]
        grid = exam["properties"]["gridProperties"]
        self.assertEqual((grid["frozenRowCount"], grid["frozenColumnCount"]), (1, 2))
        rows = [cell_values(row) for row in exam["data"][0]["rowData"]]
        self.assertEqual(rows[1][0], "ОГЭ · 9 класс")
        self.assertIn(["Ученик", "Класс", "Биология"], rows)
        self.assertIn(["Ученик", "Класс", "Информатика"], rows)
        self.assertIn(["Ученик", "Класс", "Математика"], rows)
        self.assertIn(["Аня", "9-А", "☑"], rows)
        self.assertIn(["Борис", "9-А", ""], rows)
        self.assertIn(["Вера", "10-А", "☑"], rows)
        self.assertIn(["Глеб", "11-А", "☑ Профильный"], rows)
        self.assertIn(["Денис", "Не указан", "☑"], rows)
        self.assertIn(["ЕГЭ · Выбор профиля · Другой или неизвестный класс", "", ""], rows)
        self.assertNotIn("Физика", [value for row in rows for value in row])
        self.assertNotIn("История", [value for row in rows for value in row])
        self.assertIn("не означает регистрацию", rows[0][2])


def cell_values(row):
    return [next(iter(cell["userEnteredValue"].values())) for cell in row["values"]]



class SchoolStructureExamProjectionTest(unittest.TestCase):
    def test_reads_current_year_and_effective_dates_only_for_export(self):
        source = Mock()
        source.connection.return_value = nullcontext(Mock())
        selection = {"identity_id": "s1", "grade_level": "10", "subject": "Химия", "selection_kind": "ege_profile"}
        year_filters = []

        def execute(connection, query, parameters=()):
            if "to_regclass" in query:
                return Mock(**{"fetchone.return_value": {"relation": "student_selection_facts"}})
            if "FROM student_selection_facts" in query:
                year_filters.append(parameters)
                self.assertIn("i.status = 'active' AND sf.active IS TRUE", query)
                self.assertIn("sf.valid_from <= ?", query)
                self.assertIn("sf.valid_until >= ?", query)
                self.assertNotIn("source_ref", query)
                return Mock(**{"fetchall.return_value": [selection]})
            return Mock(**{"fetchone.return_value": None, "fetchall.return_value": []})

        source.execute.side_effect = execute
        self.assertNotIn("exam_selections", school_editor_directory(source))
        self.assertEqual(year_filters, [])
        summer = school_editor_directory(source, exam_selection_date=date(2027, 8, 31))
        new_year = school_editor_directory(source, exam_selection_date=date(2027, 9, 1))
        self.assertEqual(summer["exam_selections"], [selection])
        self.assertEqual(new_year["exam_selections"], [selection])
        self.assertEqual(year_filters, [
            ("2026/27", "2026/2027", "2027-08-31", "2027-08-31"),
            ("2027/28", "2027/2028", "2027-09-01", "2027-09-01"),
        ])

    def test_marks_unavailable_legacy_selection_table_without_querying_it(self):
        source = Mock()
        source.connection.return_value = nullcontext(Mock())
        source.execute.return_value = Mock(**{"fetchone.return_value": None, "fetchall.return_value": []})
        result = school_editor_directory(source, exam_selection_date=date(2026, 12, 11))
        self.assertIsNone(result["exam_selections"])
        self.assertFalse(any("FROM student_selection_facts" in call.args[1] for call in source.execute.call_args_list))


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

    def managed_metadata(self, state, *, v1=False):
        result = self.metadata([{"properties": {"sheetId": gid, "title": title, "sheetType": "GRID"}}
                                for title, gid in state["tabs"].items()])
        state = dict(state)
        if not v1 and "layout_version" not in state:
            state.update(layout_version=2, merge_fingerprint=_merge_fingerprint({}))
        result["developerMetadata"] = [{
            "metadataId": V1_METADATA_ID if v1 else METADATA_ID,
            "metadataKey": V1_METADATA_KEY if v1 else METADATA_KEY, "visibility": "PROJECT",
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
        self.assertEqual(sum("addSheet" in req for req in batch), 6)
        marker = batch[-1]["createDeveloperMetadata"]["developerMetadata"]
        state = json.loads(marker["metadataValue"])
        self.assertEqual(first["exported_at"], state["exported_at"])
        self.assertEqual(state["tabs"]["Сводка"], 0)
        # This test's fake readback has no grid data or merges.
        state["merge_fingerprint"] = _merge_fingerprint({})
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
                         {"tabs": state["tabs"], "layout_version": 2,
                          "merge_fingerprint": _merge_fingerprint({
                              sheet["properties"]["title"]: sheet["merges"]
                              for sheet in build_workbook({"groups": [], "students": [], "teachers": []}, {},
                                  datetime.now()).get("sheets", []) if sheet.get("merges")
                          }), "exported_at": repeated["exported_at"]})

    def test_status_hides_both_synthetic_probe_timestamps(self):
        for timestamp in SYNTHETIC_PROBE_TIMESTAMPS.values():
            with self.subTest(timestamp=timestamp):
                self.managed_metadata({"tabs": dict(zip(TAB_TITLES, range(7))), "exported_at": timestamp})
                response = school_structure_export_status(self.database, settings())
                self.assertIsNone(response["exported_at"])
                self.assertEqual(response["spreadsheet_id"], self.target)
        self.google.batch_update_spreadsheet.assert_not_called()

    def test_v1_migration_adds_only_exams_preserves_gids_and_reports_six_until_migrated(self):
        old_tabs = dict(zip(TAB_TITLES[:-1], [41, 42, 43, 44, 45, 46]))
        old_state = {"tabs": old_tabs, "exported_at": "2026-12-10T00:00:00+00:00"}
        self.managed_metadata(old_state, v1=True)
        status = school_structure_export_status(self.database, settings())
        self.assertEqual(status["sheet_titles"], list(TAB_TITLES[:-1]))

        export_school_structure(self.database, settings())
        _, requests = self.google.batch_update_spreadsheet.call_args.args
        self.assertEqual(sum("addSheet" in item for item in requests), 1)
        add = next(item["addSheet"]["properties"] for item in requests if "addSheet" in item)
        self.assertEqual((add["title"], add["sheetId"]), ("Экзамены", 18750106))
        updates = {item["updateSheetProperties"]["properties"]["title"]:
                   item["updateSheetProperties"]["properties"]["sheetId"]
                   for item in requests if "updateSheetProperties" in item}
        self.assertEqual(updates, old_tabs)
        self.assertIn("deleteDeveloperMetadata", requests[-2])
        marker = requests[-1]["createDeveloperMetadata"]["developerMetadata"]
        migrated = json.loads(marker["metadataValue"])
        self.assertEqual(marker["metadataId"], METADATA_ID)
        self.assertEqual(migrated["layout_version"], 2)
        self.assertEqual(migrated["tabs"]["Экзамены"], 18750106)

    def test_v2_managed_unmerge_precedes_grid_write_and_new_merges_follow_cells(self):
        gid = 51
        workbook = build_workbook({"groups": [], "students": [], "teachers": []}, {}, datetime.now())
        old_range = {"startRowIndex": 0, "endRowIndex": 1, "startColumnIndex": 0, "endColumnIndex": 2}
        old_merges = {"Сводка": [old_range]}
        prior = {"tabs": dict(zip(TAB_TITLES, range(51, 58))), "layout_version": 2,
                 "exported_at": "2026-12-10T00:00:00+00:00", "merges": old_merges}
        requests = _publish_requests(workbook, prior, "2026-12-11T00:00:00+00:00")
        unmerge_index = next(i for i, item in enumerate(requests) if "unmergeCells" in item)
        summary_update = next(i for i, item in enumerate(requests)
                              if item.get("updateSheetProperties", {}).get("properties", {}).get("title") == "Сводка")
        summary_cells = next(i for i, item in enumerate(requests)
                             if item.get("updateCells", {}).get("range") == {"sheetId": 51})
        summary_merge = next(i for i, item in enumerate(requests)
                             if item.get("mergeCells", {}).get("range", {}).get("sheetId") == 51)
        self.assertLess(unmerge_index, summary_update)
        self.assertLess(summary_cells, summary_merge)

    def test_merge_readback_requires_canonical_digest_and_marker_pair(self):
        tabs = dict(zip(TAB_TITLES, range(61, 68)))
        span = {"startRowIndex": 0, "endRowIndex": 1, "startColumnIndex": 0, "endColumnIndex": 3}
        actual_merges = {"Сводка": [span]}
        state = {"tabs": tabs, "exported_at": "2026-12-11T00:00:00+00:00", "layout_version": 2,
                 "merge_fingerprint": _merge_fingerprint(actual_merges)}
        response = self.metadata([{
            "properties": {"sheetId": gid, "title": title, "sheetType": "GRID",
                           "gridProperties": {"rowCount": 3, "columnCount": 3}},
            "merges": ([{"sheetId": gid, **span}] if title == "Сводка" else []),
        } for title, gid in tabs.items()])
        response["developerMetadata"] = [{"metadataId": METADATA_ID, "metadataKey": METADATA_KEY,
            "visibility": "PROJECT", "location": {"spreadsheet": True},
            "metadataValue": json.dumps(state)}]
        self.google.get.return_value = response
        readback = _read_structure_layout(self.google, self.target)
        self.assertEqual(readback["merges"], actual_merges)

        response["sheets"][0]["merges"][0]["endColumnIndex"] = 2
        with self.assertRaises(SchoolStructureExportUnavailable):
            _read_structure_layout(self.google, self.target)

        response["sheets"][0]["merges"][0].update(span)
        response["developerMetadata"][0]["metadataKey"] = V1_METADATA_KEY
        with self.assertRaises(SchoolStructureExportUnavailable):
            _read_structure_layout(self.google, self.target)

    def test_synthetic_second_revision_shrinks_stale_rows_after_unmerging(self):
        first, second = _synthetic_probe_workbook(1), _synthetic_probe_workbook(2)
        tabs = dict(zip(TAB_TITLES, range(71, 78)))
        prior = {"tabs": tabs, "exported_at": "2000-01-01T00:00:01+00:00", "layout_version": 2,
                 "merges": _workbook_merges(first)}
        requests = _publish_requests(second, prior, "2000-01-01T00:01:02+00:00")
        before = {sheet["properties"]["title"]: sheet for sheet in first["sheets"]}
        after = {sheet["properties"]["title"]: sheet for sheet in second["sheets"]}
        shrinking = [title for title in TAB_TITLES
                     if after[title]["properties"]["gridProperties"]["rowCount"]
                     < before[title]["properties"]["gridProperties"]["rowCount"]]
        self.assertIn("Ученики", shrinking)
        self.assertIn("Классы", shrinking)
        for title in shrinking:
            sheet_id = tabs[title]
            props = next(item["updateSheetProperties"]["properties"] for item in requests
                         if item.get("updateSheetProperties", {}).get("properties", {}).get("sheetId") == sheet_id)
            self.assertEqual(props["gridProperties"]["rowCount"],
                             after[title]["properties"]["gridProperties"]["rowCount"])
            cells = next(item["updateCells"] for item in requests
                         if item.get("updateCells", {}).get("range") == {"sheetId": sheet_id})
            self.assertEqual(len(cells["rows"]), len(after[title]["data"][0]["rowData"]))
        for title, ranges in prior["merges"].items():
            sheet_id = tabs[title]
            unmerge_indices = [index for index, item in enumerate(requests)
                               if item.get("unmergeCells", {}).get("range", {}).get("sheetId") == sheet_id]
            cell_index = next(index for index, item in enumerate(requests)
                              if item.get("updateCells", {}).get("range") == {"sheetId": sheet_id})
            self.assertEqual(len(unmerge_indices), len(ranges))
            self.assertLess(max(unmerge_indices), cell_index)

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
        state = {"tabs": dict(zip(TAB_TITLES, range(7))), "exported_at": "2026-12-11T00:00:00+00:00"}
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
