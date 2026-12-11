"""Refresh the private workbook dedicated to the school directory."""
from collections import defaultdict
from contextlib import contextmanager, nullcontext
from copy import copy
from datetime import datetime, timezone
from hashlib import sha256
from operator import itemgetter
import json
import os
from pathlib import Path
import re
from zoneinfo import ZoneInfo

from backend.services.google_contract import SCHOOL_SCHEDULE_SPREADSHEET_ID
from backend.services.google_live import GoogleLiveError
from backend.services.google_sheets_auth import structure_export_client
from backend.services.google_sync_service import CURRENT_JOURNAL_SPREADSHEETS
from backend.services.schedule_sheet_publishing import TEST_EXPORT_TARGET
from backend.services.school_structure_privacy import anonymous_export_denied
from backend.services.school_structure_layout import (
    classes_sheet, exams_sheet, groups_sheet, sheet, summary_sheet, teacher_runs,
)
from backend.services.school_experiment_workspace import ReadOnlySchoolDatabase, school_class_label, school_editor_directory
from backend.services.teacher_ui_colors import list_colors

WORKBOOK_TITLE = "My Island — Структура школы"
INITIAL_TAB = "MY_ISLAND_STRUCTURE_INIT"
TAB_TITLES = ("Сводка", "Предметы × классы", "Учителя", "Ученики", "Классы", "Группы", "Экзамены")
V1_TAB_TITLES = TAB_TITLES[:-1]
METADATA_KEY = "my-island-school-structure-v2"
METADATA_ID = 18750064
V1_METADATA_KEY = "my-island-school-structure-v1"
V1_METADATA_ID = 18750063
SYNTHETIC_PROBE_TIMESTAMPS = {
    1: "2000-01-01T00:00:01+00:00",
    2: "2000-01-01T00:01:02+00:00",
}
IDENTITY_PATH = Path(__file__).resolve().parents[2] / ".project-identity.json"
SHEETS_URL = "https://sheets.googleapis.com/"
TAB_FEATURES = ("merges", "conditionalFormats", "filterViews", "protectedRanges", "basicFilter",
                "charts", "bandedRanges", "rowGroups", "columnGroups", "slicers", "tables", "developerMetadata",
                "embeddedImages", "drawings", "commentAnchors")
BOOK_FEATURES = ("namedRanges", "dataSources", "dataSourceSchedules", "comments")
DESTINATION_ERROR = "Не удалось подтвердить, что таблица закреплена за экспортом структуры школы."


class SchoolStructureExportUnavailable(Exception):
    pass


class SchoolStructureExportBusy(SchoolStructureExportUnavailable):
    pass


def _named(items):
    return "\n".join(sorted({name for name in items if name}, key=str.casefold))


def _label(row):
    if row.get("display_name"):
        return row["display_name"]
    name = row["name"]
    if not re.match(r"^[a-z][a-z0-9_]*:", name):
        return name
    if row.get("group_type") == "class":
        return row.get("base_class_name") or "Класс без названия"
    if split := _instructional_split(row):
        return f"Подгруппа {split.replace('-', '.')}"
    base = row.get("subject") or "Группа без названия"
    subgroup = row.get("subject_subgroup")
    return f"{base} · Подгруппа {subgroup}" if subgroup else base


def _without_base_class_suffix(label):
    return re.sub(r"\s*·\s*базовый класс\s*$", "", label, flags=re.IGNORECASE).strip()


def _class_display_label(group):
    label = _without_base_class_suffix(_label(group))
    return f"{label} класс" if label.isdigit() else label


def _grade(name):
    match = re.match(r"^\s*(\d{1,2})(?!\d)", name or "")
    return int(match[1]) if match else 0


def _class_label_key(label):
    return re.sub(r"[\s–—-]+", "", school_class_label(_without_base_class_suffix(label or "")).strip().casefold())


def _named_class_ids(label, class_by_label):
    class_label = _class_label_key(label)
    if class_label in class_by_label:
        return {class_by_label[class_label]} if class_by_label[class_label] else set()
    grade = _grade(class_label)
    parts = re.split(r"[/,;+]", class_label)
    return {class_by_label[key] for part in parts if part
            if (key := part if _grade(part) else f"{grade}{part}") in class_by_label and class_by_label[key]}


def _class_scope(label, class_by_label, class_grades):
    key = _class_label_key(label)
    if key.isdigit() and key not in class_by_label:
        return {class_id for class_id, grade in class_grades.items() if grade == int(key)}
    return _named_class_ids(label, class_by_label)


def _key(value):
    return str(value or "").strip().casefold()


def _instructional_split(group):
    match = re.fullmatch(r"grade7:split:([12])", _key(group.get("name")))
    return f"7-{match[1]}" if match and group.get("group_type") != "class" else ""


def _scope_label(group, subgroup, exam_track):
    track_labels = {"basic": "Базовый уровень", "advanced": "Профильный уровень"}
    split_alias = _instructional_split(group)
    if split_alias:
        group_label = f"Подгруппа {split_alias.replace('-', '.')}"
    else:
        group_label = _label(group) if group and group.get("group_type") != "class" else ""
    return " · ".join(filter(None, (
        group_label,
        f"Подгруппа {subgroup}" if subgroup and not split_alias else "",
        track_labels.get(_key(exam_track), f"Экзамен: {exam_track}") if exam_track else "",
    )))


EXAM_KINDS = {
    "oge": (9,),
    "ege_profile": (10, 11),
}
EXAM_LEVELS = {"basic": "Базовый", "базовый": "Базовый", "база": "Базовый",
               "advanced": "Профильный", "профильный": "Профильный", "профиль": "Профильный"}


def _explicit_exam_profile(group):
    # A group's teaching roster never implies a student's exam choice. Only
    # a confirmed membership in a distinct profile group provides this fact.
    if group.get("group_type") != "exam_track":
        return None
    track = _key(group.get("exam_track"))
    grade = _grade(str(group.get("base_class_name") or ""))
    subject = str(group.get("subject") or "").strip()
    if not subject:
        return None
    if track in {"огэ", "oge"}:
        return "oge", grade, subject, "☑"
    if track in {"егэ", "ege"}:
        return "ege_profile", grade, subject, "☑"
    if track in EXAM_LEVELS and grade in EXAM_KINDS["ege_profile"]:
        return "ege_profile", grade, subject, f"☑ {EXAM_LEVELS[track]}"
    return None


def _exam_matrices(selections, students, exam_profiles, student_classes, class_names, class_grades):
    subjects = defaultdict(dict)
    marks = defaultdict(set)
    confirmed = set()

    def add(kind, grade, student_id, subject, mark):
        section = kind, grade if grade in EXAM_KINDS[kind] else 0
        subject_key = _key(subject)
        subjects[section].setdefault(subject_key, subject)
        marks[section, student_id, subject_key].add(mark)
        confirmed.add((section, student_id))

    student_ids = {str(student["id"]) for student in students}
    for selection in selections or []:
        kind = selection.get("selection_kind")
        student_id = str(selection.get("identity_id"))
        subject = str(selection.get("subject") or "").strip()
        if kind in EXAM_KINDS and student_id in student_ids and subject:
            add(kind, _grade(str(selection.get("grade_level") or "")), student_id, subject, "☑")

    for student_id, groups in exam_profiles.items():
        for group in groups:
            if profile := _explicit_exam_profile(group):
                kind, grade, subject, mark = profile
                if not grade:
                    # Use a unique confirmed class only to place the explicit
                    # choice within the display, never to supply a choice.
                    observed = {class_grades[item] for item in student_classes[student_id]} & set(EXAM_KINDS[kind])
                    grade = next(iter(observed)) if len(observed) == 1 else 0
                add(kind, grade, student_id, subject, mark)

    matrices = []
    for kind, grades in EXAM_KINDS.items():
        title = "ОГЭ" if kind == "oge" else "ЕГЭ · Выбор профиля"
        for grade in (*grades, 0):
            section = kind, grade
            if not grade and section not in subjects:
                continue
            exam_subjects = sorted(subjects[section].items())
            pupils = []
            for student in students:
                student_id = str(student["id"])
                class_ids = student_classes[student_id]
                in_grade = grade and any(class_grades[class_id] == grade for class_id in class_ids)
                if not in_grade and (section, student_id) not in confirmed:
                    continue
                row_marks = []
                for subject_key, _ in exam_subjects:
                    evidence = marks.get((section, student_id, subject_key), set())
                    tracks = evidence - {"☑"}
                    if len(tracks) > 1:
                        row_marks.append("☑ Уровень уточняется")
                    else:
                        row_marks.append(next(iter(tracks or evidence), ""))
                pupils.append((student["display_name"], _named(class_names[class_id] for class_id in class_ids) or "Не указан", row_marks))
            grade_label = f"{grade} класс" if grade else "Другой или неизвестный класс"
            matrices.append((f"{title} · {grade_label}", [subject for _, subject in exam_subjects], pupils))
    return matrices, len(marks)


def build_workbook(directory, teacher_colors, timestamp):
    groups = {str(group["id"]): group for group in directory["groups"] if not group.get("archived_at")}
    students = sorted((student for student in directory["students"] if student.get("status", "active") == "active"),
                      key=lambda student: (student["display_name"].casefold(), str(student["id"])))
    teachers = {str(teacher["id"]): teacher for teacher in directory["teachers"] if teacher.get("status", "active") == "active"}
    class_names = {str(group["id"]): _class_display_label(group)
                   for group in groups.values() if group.get("group_type") == "class"}
    class_by_label = {}
    class_grades = {}
    for class_id, label in class_names.items():
        group = groups[class_id]
        aliases = (group.get("base_class_name"), group["name"], _without_base_class_suffix(_label(group)), label)
        class_grades[class_id] = next((grade for alias in aliases if (grade := _grade(alias))), 0)
        for alias in filter(None, aliases):
            key = _class_label_key(alias)
            # A shared display label cannot identify an administrative class.
            prior = class_by_label.setdefault(key, class_id)
            if prior != class_id:
                class_by_label[key] = None
    classes = sorted(class_names, key=lambda class_id: (class_grades[class_id], class_names[class_id].casefold()))
    member_ids = defaultdict(set)
    member_classes = defaultdict(set)
    group_teachers = defaultdict(lambda: defaultdict(set))
    matrix = defaultdict(lambda: defaultdict(set))
    subjects = {}
    for source_subject in [*(group.get("subject") for group in groups.values()),
                           *(subject for teacher in teachers.values() for subject in teacher.get("subjects", []))]:
        subject = str(source_subject or "").strip()
        if subject:
            subjects.setdefault(subject.casefold(), subject)
    pupil_names = {str(student["id"]): student["display_name"] for student in students}
    student_classes = {}
    exam_profiles = {}
    student_rows = [["Ученик", "Класс", "Учебные группы", "Профильные группы"]]
    for student in students:
        student_id = str(student["id"])
        base_classes = [groups[str(member["id"])] for member in student.get("base_classes", [])
                        if str(member["id"]) in class_names]
        study_groups = [groups[str(member["id"])] for member in student.get("instructional_memberships", [])
                        if str(member["id"]) in groups and str(member["id"]) not in class_names]
        profile_groups = [groups[str(member["id"])] for member in student.get("exam_profile_memberships", [])
                          if str(member["id"]) in groups and groups[str(member["id"])].get("group_type") == "exam_track"]
        student_class_ids = {str(group["id"]) for group in base_classes}
        student_classes[student_id] = student_class_ids
        exam_profiles[student_id] = profile_groups
        for group in (*base_classes, *study_groups, *profile_groups):
            group_id = str(group["id"])
            member_ids[group_id].add(student_id)
            member_classes[group_id].update(student_class_ids)
        student_rows.append([student["display_name"], _named(class_names[item] for item in student_class_ids) or "Не указан",
                             _named(map(_label, study_groups)), _named(map(_label, profile_groups))])
    # A group's pupils can locate an otherwise unscoped group or narrow a
    # declared scope. They cannot extend a teaching assignment to other classes.
    group_scopes = {}
    for group_id, group in groups.items():
        declared_class = group.get("base_class_name")
        observed = member_classes[group_id]
        if group_id in class_names:
            scope = {group_id}
        elif _instructional_split(group) and _key(declared_class) in {"", _instructional_split(group)}:
            scope = {class_id for class_id in observed if class_grades[class_id] == 7}
        elif declared_class:
            scope = _class_scope(declared_class, class_by_label, class_grades)
            if observed:
                scope &= observed
        else:
            scope = set(observed)
        group_scopes[group_id] = scope

    teacher_rows = [["Учитель", "Предметы", "Классы и группы", "Требуют уточнения"]]
    teacher_fills = {}
    for teacher_id, teacher in sorted(teachers.items(), key=lambda item: item[1]["display_name"].casefold()):
        labels = []
        review = []
        teacher_fills[len(teacher_rows), 0] = teacher_colors.get(teacher_id)
        for assignment in teacher.get("teacher_assignments", []):
            if not assignment.get("active"):
                continue
            group_id = str(assignment.get("group_id") or "")
            if group_id and group_id not in groups:
                continue
            group = groups.get(group_id, {})
            subject = str(assignment.get("subject") or group.get("subject") or "").strip()
            subject_key = _key(subject)
            class_label = _without_base_class_suffix(assignment.get("assignment_base_class_name", assignment.get("base_class_name")) or "")
            grade = _grade(str(assignment.get("grade_level") or ""))
            subgroup = assignment.get("subject_subgroup") or group.get("subject_subgroup")
            exam_track = assignment.get("exam_track") or group.get("exam_track")
            qualifier = _scope_label(group, subgroup, exam_track)
            if subject:
                subjects.setdefault(subject_key, subject)

            if group_id:
                assigned_classes = set(group_scopes[group_id])
            else:
                assigned_classes = set(classes) if grade or class_label else set()
            if grade:
                assigned_classes &= {item for item in classes if class_grades[item] == grade}
            split_alias = _instructional_split(group)
            crossed_split = split_alias and _key(class_label) in {"7-1", "7-2"} and _key(class_label) != split_alias
            if crossed_split:
                assigned_classes.clear()
            elif class_label and (not split_alias or _key(class_label) != split_alias):
                assigned_classes &= _class_scope(class_label, class_by_label, class_grades)

            # A class or grade target can carry an independent subgroup or exam
            # dimension. Only matching canonical groups locate that dimension.
            required = {"subject_subgroup": _key(subgroup), "exam_track": _key(exam_track)}
            required = {field: value for field, value in required.items() if value}
            actual = {field: _key(group.get(field)) for field in required}
            conflicts = [field for field, value in required.items() if actual[field] and actual[field] != value]
            if conflicts:
                assigned_classes.clear()
            elif any(not value for value in actual.values()):
                matching_classes = set()
                for target_id, target in groups.items():
                    if (target_id not in class_names and _key(target.get("subject")) == subject_key
                            and all(_key(target.get(field)) == value for field, value in required.items())):
                        if group_id and group_id not in class_names:
                            shared_students = member_ids[group_id] & member_ids[target_id]
                            matching_classes.update(class_id for class_id in group_scopes[target_id]
                                                    if shared_students & member_ids[class_id])
                        else:
                            matching_classes.update(group_scopes[target_id])
                assigned_classes &= matching_classes

            if split_alias:
                target_label = f"Подгруппа {split_alias.replace('-', '.')}"
            else:
                target_label = class_names.get(group_id) or (_label(group) if group_id else f"{grade} параллель" if grade else class_label)
            labels.append(" · ".join(dict.fromkeys(filter(None, (subject, target_label, class_label)))))
            if group_id and not (conflicts or crossed_split) and (
                    assigned_classes or (not group_scopes[group_id] and not class_label and not grade and not required)):
                qualifiers = []
                if assigned_classes and (class_label or grade or assigned_classes != group_scopes[group_id]):
                    qualifiers.append(", ".join(class_names[item] for item in classes if item in assigned_classes))
                if required.get("subject_subgroup") and not actual["subject_subgroup"]:
                    qualifiers.append(f"Подгруппа {subgroup}")
                if required.get("exam_track") and not actual["exam_track"]:
                    qualifiers.append(_scope_label({}, None, exam_track))
                group_teachers[group_id][teacher_id].add(" · ".join(qualifiers))
            if conflicts or crossed_split:
                details = "разные подгруппы" if crossed_split or "subject_subgroup" in conflicts else "разные направления"
                review.append(" · ".join(filter(None, (subject, target_label, details))))
            for assigned_class in assigned_classes:
                if subject:
                    matrix[subject_key, assigned_class][teacher_id].add(qualifier)
        teacher_rows.append([teacher["display_name"], _named(teacher.get("subjects", [])), _named(labels), _named(review)])

    def sorted_teachers(ids):
        return sorted(ids, key=lambda teacher_id: (teachers[teacher_id]["display_name"].casefold(), teacher_id))

    matrix_rows = [["Предмет", *(class_names[class_id] for class_id in classes)]]
    matrix_colors = {}
    matrix_text_runs = {}
    for subject_key, subject in sorted(subjects.items()):
        row = [subject]
        for column, class_id in enumerate(classes, start=1):
            scopes = matrix[subject_key, class_id]
            lines = []
            for teacher_id in sorted_teachers(scopes):
                teacher_name = teachers[teacher_id]["display_name"]
                ordered_scopes = sorted(scopes[teacher_id], key=str.casefold)
                lines.extend(f"{teacher_name} · {scope}" if scope else teacher_name for scope in ordered_scopes)
            row.append("\n".join(lines))
            if len(scopes) == 1:
                matrix_colors[len(matrix_rows), column] = teacher_colors.get(next(iter(scopes)))
            if len(scopes) > 1:
                line_colors = [teacher_colors.get(teacher_id) for teacher_id in sorted_teachers(scopes)
                               for _ in scopes[teacher_id]]
                matrix_text_runs[len(matrix_rows), column] = teacher_runs(zip(lines, line_colors, strict=True))
        matrix_rows.append(row)

    def sorted_pupils(ids):
        return sorted(ids, key=lambda student_id: (pupil_names[student_id].casefold(), student_id))

    rosters = [(class_names[class_id], [pupil_names[item] for item in sorted_pupils(member_ids[class_id])])
               for class_id in classes]
    blocks = []
    for group_id, group in sorted(groups.items(), key=lambda item: (
            min((class_grades[class_id] for class_id in group_scopes[item[0]]), default=_grade(item[1].get("base_class_name"))),
            _key(item[1].get("subject")), _label(item[1]).casefold())):
        if group_id in class_names or group.get("group_type") == "exam_track":
            continue
        scope = ", ".join(class_names[class_id] for class_id in classes if class_id in group_scopes[group_id])
        if not scope:
            declared = _without_base_class_suffix(group.get("base_class_name") or "")
            scope = f"Параллель: {declared}" if declared and str(declared).isdigit() else declared or "Класс не указан"
        group_pupils = [(pupil_names[item], _named(class_names[class_id] for class_id in student_classes[item]))
                        for item in sorted_pupils(member_ids[group_id])]
        group_staff = []
        for teacher_id in sorted_teachers(group_teachers[group_id]):
            teacher_name = teachers[teacher_id]["display_name"]
            for qualification in sorted(group_teachers[group_id][teacher_id], key=str.casefold):
                group_staff.append((f"{teacher_name} · {qualification}" if qualification else teacher_name,
                                    teacher_colors.get(teacher_id)))
        scope_grades = {class_grades[class_id] for class_id in group_scopes[group_id]} - {0}
        grade = next(iter(scope_grades)) if len(scope_grades) == 1 else _grade(group.get("base_class_name"))
        blocks.append((group.get("subject") or "Группы без предмета", grade, _label(group), scope,
                       group_staff, group_pupils))
    selections = directory.get("exam_selections")
    exam_matrices, exam_selection_count = _exam_matrices(selections, students, exam_profiles, student_classes,
                                                       class_names, class_grades)
    counts = {"classes": len(classes), "groups": len(blocks), "teachers": len(teachers),
              "students": len(students), "subjects": len(subjects), "exam_selections": exam_selection_count}
    return {
        "properties": {"title": WORKBOOK_TITLE, "locale": "ru_RU", "timeZone": "Europe/Moscow"},
        "sheets": [
            summary_sheet(counts, timestamp),
            sheet("Предметы × классы", matrix_rows, colors=matrix_colors, text_runs=matrix_text_runs, accent="#315A8C",
                  widths=(190,) + (160,) * len(classes), freezes=(1, int(bool(classes)))),
            sheet("Учителя", teacher_rows, colors=teacher_fills, widths=(240, 200, 320, 280)),
            sheet("Ученики", student_rows, widths=(245, 120, 310, 260)),
            classes_sheet(rosters),
            groups_sheet(blocks),
            exams_sheet(exam_matrices, selections_available=selections is not None),
        ],
    }


def _approved_spreadsheet_id(settings):
    try:
        targets = json.loads(IDENTITY_PATH.read_text(encoding="utf-8"))["approvedExternalTargets"]
        destination = targets["googleSheetsStructureExport"]["spreadsheetId"]
        other_approved_ids = {target.get("spreadsheetId") for name, target in targets.items()
                              if name != "googleSheetsStructureExport" and isinstance(target, dict)}
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR) from None
    if (not isinstance(destination, str) or not re.fullmatch(r"[a-zA-Z0-9_-]+", destination)
            or destination in other_approved_ids
            or destination in {SCHOOL_SCHEDULE_SPREADSHEET_ID, TEST_EXPORT_TARGET,
                               settings.google_sheets_spreadsheet_id, *CURRENT_JOURNAL_SPREADSHEETS.values(),
                               os.getenv("GOOGLE_SCHEDULE_EXPORT_SPREADSHEET_ID", "").strip()}):
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR)
    return destination


def _require_private_access(spreadsheet_id):
    if not anonymous_export_denied(spreadsheet_id):
        raise SchoolStructureExportUnavailable("Google не подтвердил, что анонимный экспорт таблицы закрыт.")


def _assert_empty_initial_tab(client, path, spreadsheet_id, sheet_id):
    # Request the whole initial tab so notes, formatting and formulas anywhere
    # in the grid also prevent initialization over an existing workbook.
    result = client.get(SHEETS_URL, path, {
        "ranges": f"'{INITIAL_TAB}'",
        "fields": ("spreadsheetId,properties.title,sheets(properties(sheetId,title),"
                   "data(rowData(values(userEnteredValue,userEnteredFormat,note,textFormatRuns,"
                   "dataValidation,pivotTable,dataSourceTable,dataSourceFormula,chipRuns)),"
                   "rowMetadata(developerMetadata),columnMetadata(developerMetadata)))"),
    })
    sheets = result.get("sheets", [])
    if (result.get("spreadsheetId") != spreadsheet_id or result.get("properties", {}).get("title") != WORKBOOK_TITLE
            or len(sheets) != 1 or sheets[0].get("properties") != {"sheetId": sheet_id, "title": INITIAL_TAB}
            or any(any(cell for row in grid.get("rowData", []) for cell in row.get("values", []))
                   or any(grid.get("rowMetadata", [])) or any(grid.get("columnMetadata", []))
                   for grid in sheets[0].get("data", []))):
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR)


def _destination_state(client, spreadsheet_id):
    _require_private_access(spreadsheet_id)
    return _read_structure_layout(client, spreadsheet_id)


def _read_structure_layout(client, spreadsheet_id):
    """Read workbook identity and schema after the caller has checked its access."""
    fields = (f"spreadsheetId,properties.title,developerMetadata,{','.join(BOOK_FEATURES)},"
              f"sheets(properties(sheetId,title,sheetType,hidden,gridProperties),{','.join(TAB_FEATURES)})")
    path = f"v4/spreadsheets/{spreadsheet_id}"
    result = client.get(SHEETS_URL, path, {"fields": fields, "commentsViewMode": "COMMENTS_VIEW_MODE_INCLUDED"})
    sheets = result.get("sheets", [])
    if (result.get("spreadsheetId") != spreadsheet_id or result.get("properties", {}).get("title") != WORKBOOK_TITLE
            or any(result.get(key) for key in BOOK_FEATURES)
                or any(any(sheet.get(key) for key in TAB_FEATURES if key != "merges") for sheet in sheets)):
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR)
    tabs = {}
    for sheet in sheets:
        props = sheet.get("properties") or {}
        title, sheet_id = props.get("title"), props.get("sheetId")
        if (props.get("sheetType") != "GRID" or props.get("hidden") or title in tabs
                or type(sheet_id) is not int or sheet_id < 0 or sheet_id in tabs.values()):
            raise SchoolStructureExportUnavailable(DESTINATION_ERROR)
        tabs[title] = sheet_id
    metadata = result.get("developerMetadata") or []
    if not metadata and list(tabs) == [INITIAL_TAB]:
        _assert_empty_initial_tab(client, path, spreadsheet_id, tabs[INITIAL_TAB])
        return {"tabs": tabs, "exported_at": None, "layout_version": 0, "merges": {}}
    if (len(metadata) != 1 or metadata[0].get("metadataId") not in {METADATA_ID, V1_METADATA_ID}
            or metadata[0].get("metadataKey") not in {METADATA_KEY, V1_METADATA_KEY}
            or metadata[0].get("visibility") != "PROJECT"
            or metadata[0].get("location", {}).get("spreadsheet") is not True
            or set(tabs) not in (set(V1_TAB_TITLES), set(TAB_TITLES))):
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR)
    try:
        state = json.loads(metadata[0]["metadataValue"])
        exported_at = state["exported_at"]
        if state["tabs"] != tabs or datetime.fromisoformat(exported_at).utcoffset() != timezone.utc.utcoffset(None):
            raise ValueError("Invalid metadata")
        is_v1 = metadata[0]["metadataId"] == V1_METADATA_ID and metadata[0]["metadataKey"] == V1_METADATA_KEY
        is_v2 = metadata[0]["metadataId"] == METADATA_ID and metadata[0]["metadataKey"] == METADATA_KEY
        if not (is_v1 or is_v2):
            raise ValueError("Invalid metadata marker pair")
        if is_v1:
            if set(tabs) != set(V1_TAB_TITLES) or state.keys() != {"tabs", "exported_at"}:
                raise ValueError("Unexpected v1 state")
            version = 1
        else:
            if (set(tabs) != set(TAB_TITLES) or state.get("layout_version") != 2
                    or set(state) != {"tabs", "exported_at", "layout_version", "merge_fingerprint"}):
                raise ValueError("Unexpected v2 state")
            version = 2
        actual_merges = _canonicalize_actual_merges(sheets)
        if version == 1:
            if actual_merges:
                raise ValueError("Unexpected v1 merges")
        elif _merge_fingerprint(actual_merges) != state["merge_fingerprint"]:
            raise ValueError("Unexpected generated merges")
    except (ValueError, KeyError, TypeError):
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR) from None
    return {"tabs": tabs, "exported_at": exported_at, "layout_version": version,
            "merges": actual_merges, "merge_fingerprint": state.get("merge_fingerprint") if version == 2 else None}


def _merge_fingerprint(merges):
    payload = json.dumps(merges, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return sha256(payload.encode("utf-8")).hexdigest()


def _assert_disjoint_merges(ranges):
    for index, left in enumerate(ranges):
        for right in ranges[index + 1:]:
            rows_overlap = max(left["startRowIndex"], right["startRowIndex"]) < min(left["endRowIndex"], right["endRowIndex"])
            columns_overlap = max(left["startColumnIndex"], right["startColumnIndex"]) < min(
                left["endColumnIndex"], right["endColumnIndex"])
            if rows_overlap and columns_overlap:
                raise ValueError("Overlapping generated merge ranges")


def _canonicalize_actual_merges(sheets):
    result = {}
    for sheet in sheets:
        props = sheet.get("properties") or {}
        title, sheet_id = props.get("title"), props.get("sheetId")
        ranges = []
        for item in sheet.get("merges", []):
            if item.get("sheetId", sheet_id) != sheet_id:
                raise ValueError("Merge attached to wrong sheet")
            normalized = {key: item.get(key, 0) for key in
                          ("startRowIndex", "endRowIndex", "startColumnIndex", "endColumnIndex")}
            if (any(type(value) is not int or value < 0 for value in normalized.values())
                    or normalized["startRowIndex"] >= normalized["endRowIndex"]
                    or normalized["startColumnIndex"] >= normalized["endColumnIndex"]):
                raise ValueError("Invalid merge range")
            grid = props.get("gridProperties") or {}
            if (normalized["endRowIndex"] > grid.get("rowCount", 0)
                    or normalized["endColumnIndex"] > grid.get("columnCount", 0)):
                raise ValueError("Merge outside sheet")
            ranges.append(normalized)
        if ranges:
            ranges = sorted(ranges, key=itemgetter("startRowIndex", "endRowIndex", "startColumnIndex", "endColumnIndex"))
            _assert_disjoint_merges(ranges)
            result[title] = ranges
    return result


def _workbook_merges(workbook):
    result = {}
    for sheet in workbook["sheets"]:
        title = sheet["properties"]["title"]
        ranges = sheet.get("merges", [])
        normalized = []
        for item in ranges:
            if (set(item) != {"startRowIndex", "endRowIndex", "startColumnIndex", "endColumnIndex"}
                    or any(type(value) is not int or value < 0 for value in item.values())
                    or item["startRowIndex"] >= item["endRowIndex"]
                    or item["startColumnIndex"] >= item["endColumnIndex"]
                    or item["endRowIndex"] > sheet["properties"]["gridProperties"]["rowCount"]
                    or item["endColumnIndex"] > sheet["properties"]["gridProperties"]["columnCount"]):
                raise SchoolStructureExportUnavailable(DESTINATION_ERROR)
            normalized.append(dict(item))
        if normalized:
            normalized = sorted(normalized, key=itemgetter("startRowIndex", "endRowIndex", "startColumnIndex", "endColumnIndex"))
            _assert_disjoint_merges(normalized)
            result[title] = normalized
    if set(result) - set(TAB_TITLES):
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR)
    return result


def _publish_requests(workbook, prior_state, exported_at):
    tabs = prior_state["tabs"]
    initializing = INITIAL_TAB in tabs
    migrating = not initializing and prior_state["layout_version"] == 1
    if initializing:
        first_id = tabs[INITIAL_TAB]
        remaining_ids = [sheet_id for sheet_id in range(18750100, 18750107) if sheet_id != first_id]
        tabs = dict(zip(TAB_TITLES, [first_id, *remaining_ids[:6]], strict=True))
    elif migrating:
        if 18750106 in tabs.values():
            raise SchoolStructureExportUnavailable(DESTINATION_ERROR)
        tabs = {**tabs, "Экзамены": 18750106}
    merges = _workbook_merges(workbook)
    requests = [{"updateSpreadsheetProperties": {
        "properties": workbook["properties"], "fields": "title,locale,timeZone",
    }}]
    for index, sheet in enumerate(workbook["sheets"]):
        title = sheet["properties"]["title"]
        sheet_id = tabs[title]
        props = {**sheet["properties"], "sheetId": sheet_id}
        for old_range in prior_state.get("merges", {}).get(title, []):
            requests.append({"unmergeCells": {"range": {"sheetId": sheet_id, **old_range}}})
        if (initializing and index > 0) or (migrating and title == "Экзамены"):
            requests.append({"addSheet": {"properties": props}})
        else:
            requests.append({"updateSheetProperties": {
                "properties": props, "fields": "title,gridProperties,tabColorStyle",
            }})
        grid = sheet["data"][0]
        requests.append({"updateCells": {
            "range": {"sheetId": sheet_id}, "rows": grid["rowData"],
            "fields": "userEnteredValue,userEnteredFormat,textFormatRuns,note,dataValidation,chipRuns",
        }})
        for dimension, key in (("COLUMNS", "columnMetadata"), ("ROWS", "rowMetadata")):
            for offset, size in enumerate(grid[key]):
                requests.append({"updateDimensionProperties": {
                    "range": {"sheetId": sheet_id, "dimension": dimension,
                              "startIndex": offset, "endIndex": offset + 1},
                    "properties": size, "fields": "pixelSize",
                }})
        for new_range in merges.get(title, []):
            requests.append({"mergeCells": {"range": {"sheetId": sheet_id, **new_range}, "mergeType": "MERGE_ALL"}})
    metadata_state = {"tabs": tabs, "exported_at": exported_at, "layout_version": 2,
                      "merge_fingerprint": _merge_fingerprint(merges)}
    metadata_value = json.dumps(metadata_state, ensure_ascii=False)
    if initializing:
        requests.append({"createDeveloperMetadata": {"developerMetadata": {
            "metadataId": METADATA_ID, "metadataKey": METADATA_KEY, "metadataValue": metadata_value,
            "location": {"spreadsheet": True}, "visibility": "PROJECT",
        }}})
    elif prior_state["layout_version"] == 1:
        requests.append({"deleteDeveloperMetadata": {"dataFilter": {"developerMetadataLookup": {
            "metadataId": V1_METADATA_ID,
        }}}})
        requests.append({"createDeveloperMetadata": {"developerMetadata": {
            "metadataId": METADATA_ID, "metadataKey": METADATA_KEY, "metadataValue": metadata_value,
            "location": {"spreadsheet": True}, "visibility": "PROJECT",
        }}})
    else:
        requests.append({"updateDeveloperMetadata": {
            "dataFilters": [{"developerMetadataLookup": {"metadataId": METADATA_ID}}],
            "developerMetadata": {"metadataValue": metadata_value}, "fields": "metadataValue",
        }})
    return requests


def _export_response(spreadsheet_id, exported_at, sheet_titles=None):
    return {"spreadsheet_id": spreadsheet_id,
            "spreadsheet_url": f"https://docs.google.com/spreadsheets/d/{spreadsheet_id}/edit",
            "exported_at": exported_at, "sheet_titles": list(sheet_titles if sheet_titles is not None else TAB_TITLES)}


def _export_target(database, settings):
    if (settings.local_test_mode or not database.database_url
            or settings.google_sheets_auth_mode != "service_account"):
        raise SchoolStructureExportUnavailable("Для экспорта требуется сервисный аккаунт My Island.")
    spreadsheet_id = _approved_spreadsheet_id(settings)
    return spreadsheet_id, structure_export_client(settings)


def school_structure_export_status(database, settings):
    spreadsheet_id, client = _export_target(database, settings)
    state = _destination_state(client, spreadsheet_id)
    exported_at = state["exported_at"]
    if exported_at in SYNTHETIC_PROBE_TIMESTAMPS.values():
        exported_at = None
    titles = [title for title in state["tabs"] if title != INITIAL_TAB]
    return _export_response(spreadsheet_id, exported_at, titles)


@contextmanager
def structure_export_lock(database):
    # A transaction-scoped lock works across Render processes and transaction
    # pool routing. Keep the validation, snapshot and atomic Sheets write ordered.
    with database.connection() as lock_connection:
        lock = database.execute(lock_connection, "SELECT pg_try_advisory_xact_lock(hashtext(?)) AS acquired",
                                ("my-island:school-structure-export",)).fetchone()
        if not lock or not lock["acquired"]:
            raise SchoolStructureExportBusy("Экспорт уже выполняется. Повторите попытку позже.")
        yield


def export_school_structure(database, settings):
    spreadsheet_id, client = _export_target(database, settings)
    with structure_export_lock(database):
        prior_state = _destination_state(client, spreadsheet_id)
        timestamp = datetime.now(ZoneInfo("Europe/Moscow"))
        source = ReadOnlySchoolDatabase(database.database_url)
        with source.connection() as connection:
            snapshot = copy(source)
            snapshot.connection = lambda: nullcontext(connection)
            directory = school_editor_directory(snapshot, exam_selection_date=timestamp.date())
            colors = {str(item["teacher_id"]): item["color"] for item in list_colors(snapshot, "school")}
        exported_at = datetime.now(timezone.utc).isoformat()
        workbook = build_workbook(directory, colors, timestamp)
        _require_private_access(spreadsheet_id)
        result = client.batch_update_spreadsheet(spreadsheet_id, _publish_requests(workbook, prior_state, exported_at))
        if result.get("spreadsheetId") != spreadsheet_id:
            raise GoogleLiveError("Google Sheets did not confirm the approved spreadsheet ID")
    return _export_response(spreadsheet_id, exported_at)
