"""Refresh the private workbook dedicated to the school directory."""
from collections import defaultdict
from contextlib import contextmanager, nullcontext
from copy import copy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
from zoneinfo import ZoneInfo

from backend.services.google_contract import SCHOOL_SCHEDULE_SPREADSHEET_ID
from backend.services.google_live import GoogleLiveError
from backend.services.google_sheets_auth import SERVICE_ACCOUNT, structure_export_client
from backend.services.google_sync_service import CURRENT_JOURNAL_SPREADSHEETS
from backend.services.schedule_sheet_publishing import TEST_EXPORT_TARGET
from backend.services.school_experiment_workspace import ReadOnlySchoolDatabase, school_class_label, school_editor_directory
from backend.services.teacher_ui_colors import list_colors

APPROVED_ACCOUNT = "antischool.island@gmail.com"
WORKBOOK_TITLE = "My Island — Структура школы"
INITIAL_TAB = "MY_ISLAND_STRUCTURE_INIT"
TAB_TITLES = ("Сводка", "Предметы × классы", "Учителя", "Ученики", "Классы", "Группы")
METADATA_KEY = "my-island-school-structure-v1"
METADATA_ID = 18750063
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


class SchoolStructureExportPermissionError(SchoolStructureExportUnavailable):
    pass


def _named(items):
    return "\n".join(sorted({name for name in items if name}, key=str.casefold))


def _label(row):
    return row.get("display_name") or row["name"]


def _grade(name):
    match = re.match(r"^\s*(\d{1,2})(?!\d)", name or "")
    return int(match[1]) if match else 0


def _class_label_key(label):
    return re.sub(r"[\s–—-]+", "", school_class_label(label).strip().casefold())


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


def _rgb(value):
    return {key: int(value[index:index + 2], 16) / 255
            for key, index in zip(("red", "green", "blue"), (1, 3, 5))}


def _sheet(title, rows, *, colors=None, text_runs=None, accent="#116A65", widths=(), freeze_first_column=False):
    colors = colors or {}
    text_runs = text_runs or {}
    grid = []
    for row_index, row in enumerate(rows):
        cells = []
        for column, value in enumerate(row):
            teacher_color = colors.get((row_index, column))
            background = accent if row_index == 0 else ("#F2F7F9" if row_index % 2 == 0 else "#FFFFFF")
            text_color = "#FFFFFF" if row_index == 0 else "#19313D"
            if teacher_color and re.fullmatch(r"#[\da-fA-F]{6}", teacher_color):
                teacher_rgb = _rgb(teacher_color)
                background = teacher_color
                linear = {key: (channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4)
                          for key, channel in teacher_rgb.items()}
                luminance = 0.2126 * linear["red"] + 0.7152 * linear["green"] + 0.0722 * linear["blue"]
                text_color = "#FFFFFF" if luminance < 0.179 else "#000000"
            cells.append({
                # Explicit string values keep user-managed names from becoming formulas.
                "userEnteredValue": {"numberValue": value} if isinstance(value, int) else {"stringValue": value or ""},
                "userEnteredFormat": {
                    "backgroundColorStyle": {"rgbColor": _rgb(background)},
                    "textFormat": {"foregroundColorStyle": {"rgbColor": _rgb(text_color)}, "bold": row_index == 0 or bool(teacher_color), "fontSize": 11},
                    "wrapStrategy": "WRAP", "verticalAlignment": "MIDDLE",
                },
            })
            if runs := text_runs.get((row_index, column)):
                cells[-1]["textFormatRuns"] = runs
        grid.append({"values": cells})
    width = len(rows[0])
    return {
        "properties": {"title": title, "tabColorStyle": {"rgbColor": _rgb(accent)},
                       "gridProperties": {"rowCount": max(2, len(rows)), "columnCount": width,
                                          "frozenRowCount": 1, "frozenColumnCount": int(freeze_first_column),
                                          "hideGridlines": True}},
        "data": [{"rowData": grid, "columnMetadata": [{"pixelSize": size} for size in (widths or (270,) * width)],
                  "rowMetadata": [{"pixelSize": max(34, 24 + 16 * max(str(cell).count("\n") for cell in row))} for row in rows]}],
    }


def build_workbook(directory, teacher_colors, timestamp):
    groups = {str(group["id"]): group for group in directory["groups"] if not group.get("archived_at")}
    students = [student for student in directory["students"] if student.get("status", "active") == "active"]
    teachers = {str(teacher["id"]): teacher for teacher in directory["teachers"] if teacher.get("status", "active") == "active"}
    class_names = {str(group["id"]): _label(group) for group in groups.values() if group.get("group_type") == "class"}
    class_by_label = {}
    class_grades = {}
    for class_id, label in class_names.items():
        group = groups[class_id]
        aliases = (group.get("base_class_name"), group["name"], label)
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
    class_teachers = defaultdict(set)
    group_teachers = defaultdict(set)
    matrix = defaultdict(lambda: defaultdict(set))
    subjects = {}
    for source_subject in [*(group.get("subject") for group in groups.values()),
                           *(subject for teacher in teachers.values() for subject in teacher.get("subjects", []))]:
        subject = str(source_subject or "").strip()
        if subject:
            subjects.setdefault(subject.casefold(), subject)
    student_rows = [["Ученик", "Класс", "Учебные группы", "Экзаменационные группы"]]
    for student in sorted(students, key=lambda item: item["display_name"].casefold()):
        base_classes = [groups[str(member["id"])] for member in student.get("base_classes", []) if str(member["id"]) in groups]
        memberships = [groups[str(member["id"])] for key in ("instructional_memberships", "exam_profile_memberships")
                       for member in student.get(key, []) if str(member["id"]) in groups]
        exam_groups = [group for group in memberships if group.get("exam_track") or group.get("group_type") == "exam_track"]
        study_groups = [group for group in memberships if group not in exam_groups]
        direct_class = student.get("class_name")
        if not base_classes and direct_class and (class_id := class_by_label.get(_class_label_key(direct_class))):
            base_classes.append(groups[class_id])
        student_class_ids = {str(group["id"]) for group in base_classes}
        for group in (*base_classes, *memberships):
            group_id = str(group["id"])
            member_ids[group_id].add(str(student["id"]))
            member_classes[group_id].update(student_class_ids)
        student_rows.append([student["display_name"], _named(map(_label, base_classes)) or direct_class or "",
                             _named(map(_label, study_groups)), _named(map(_label, exam_groups))])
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

    teacher_rows = [["Учитель", "Предметы", "Классы и группы", "Проверка назначений"]]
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
            class_label = assignment.get("assignment_base_class_name", assignment.get("base_class_name"))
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
                target_label = _label(group) if group_id else f"{grade} параллель" if grade else class_label
            labels.append(" · ".join(dict.fromkeys(filter(None, (target_label, class_label, qualifier)))))
            if group_id and not (conflicts or crossed_split):
                group_teachers[group_id].add(teacher_id)
            for field in conflicts:
                dimension = "экзаменационное направление" if field == "exam_track" else "подгруппа"
                review.append(f"{subject} · {target_label}: {dimension} «{assignment[field]}» в назначении, «{group[field]}» в группе")
            if crossed_split:
                review.append(f"{subject} · {target_label}: подгруппа «{class_label}» в назначении, «{split_alias}» в группе")
            for assigned_class in assigned_classes:
                class_teachers[assigned_class].add(teacher_id)
                if subject:
                    matrix[subject_key, assigned_class][teacher_id].add(qualifier)
        teacher_rows.append([teacher["display_name"], _named(teacher.get("subjects", [])), _named(labels), _named(review)])

    def sorted_teachers(ids):
        return sorted(ids, key=lambda teacher_id: (teachers[teacher_id]["display_name"].casefold(), teacher_id))

    def names(ids):
        return "\n".join(teachers[teacher_id]["display_name"] for teacher_id in sorted_teachers(ids))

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
                start = 0
                runs = []
                line_index = 0
                for teacher_id in sorted_teachers(scopes):
                    color = teacher_colors.get(teacher_id) or ""
                    rgb = _rgb(color) if re.fullmatch(r"#[\da-fA-F]{6}", color) else _rgb("#19313D")
                    # Darken swatches for readable text on neutral table rows.
                    runs.append({"startIndex": start, "format": {
                        "bold": True, "foregroundColorStyle": {"rgbColor": {key: value * 0.55 for key, value in rgb.items()}}}})
                    next_index = line_index + len(scopes[teacher_id])
                    start += sum(len(line.encode("utf-16-le")) // 2 + 1 for line in lines[line_index:next_index])
                    line_index = next_index
                matrix_text_runs[len(matrix_rows), column] = runs
        matrix_rows.append(row)

    classes_rows = [["Класс", "Учеников", "Учителя"]]
    classes_rows.extend([class_names[class_id], len(member_ids[class_id]), names(class_teachers[class_id])] for class_id in classes)
    group_rows = [["Группа", "Тип", "Предмет", "Класс", "Учеников", "Учителя"]]
    group_types = {"exam_track": "Экзаменационная группа", "subject_group": "Предметная группа",
                   "subject_subgroup": "Предметная подгруппа"}
    for group_id, group in sorted(groups.items(), key=lambda item: _label(item[1]).casefold()):
        if group_id not in class_names:
            group_type = "exam_track" if group.get("exam_track") else group.get("group_type")
            group_classes = _named(class_names[item] for item in member_classes[group_id]) or group.get("base_class_name") or ""
            group_rows.append([_label(group), group_types.get(group_type, group_type),
                               group.get("subject"), group_classes, len(member_ids[group_id]),
                               names(group_teachers[group_id])])
    summary = [["Структура школы · My Island", "Снимок справочника"],
               ["Дата выгрузки (МСК)", timestamp.strftime("%d.%m.%Y %H:%M")],
               ["Классы", len(classes)], ["Группы", len(group_rows) - 1],
               ["Учителя", len(teachers)], ["Ученики", len(students)],
               ["Предметы", len(subjects)]]
    return {
        "properties": {"title": WORKBOOK_TITLE,
                       "locale": "ru_RU", "timeZone": "Europe/Moscow"},
        "sheets": [
            _sheet("Сводка", summary, widths=(300, 240)),
            _sheet("Предметы × классы", matrix_rows, colors=matrix_colors, text_runs=matrix_text_runs, accent="#315A8C",
                   widths=(230,) + (200,) * len(classes), freeze_first_column=bool(classes)),
            _sheet("Учителя", teacher_rows, colors=teacher_fills, widths=(265, 255, 330, 470)),
            _sheet("Ученики", student_rows, widths=(265, 120, 330, 290)),
            _sheet("Классы", classes_rows, widths=(150, 100, 370)),
            _sheet("Группы", group_rows, widths=(250, 210, 180, 130, 100, 290)),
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


def _check_permissions(client, spreadsheet_id):
    acl = client.drive_permissions(spreadsheet_id)
    permissions = acl.get("permissions") or []
    expected = {(APPROVED_ACCOUNT, "owner"), (SERVICE_ACCOUNT, "writer")}
    if (acl.get("nextPageToken") or len(permissions) != len(expected)
            or any(item.get("type") != "user" or item.get("deleted") or item.get("pendingOwner") or item.get("view")
                   for item in permissions)
            or {(str(item.get("emailAddress") or "").casefold(), item.get("role"))
                for item in permissions} != expected):
        raise SchoolStructureExportPermissionError("Таблица должна быть доступна только владельцу и сервисному аккаунту My Island.")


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
    _check_permissions(client, spreadsheet_id)
    fields = (f"spreadsheetId,properties.title,developerMetadata,{','.join(BOOK_FEATURES)},"
              f"sheets(properties(sheetId,title,sheetType,hidden),{','.join(TAB_FEATURES)})")
    path = f"v4/spreadsheets/{spreadsheet_id}"
    result = client.get(SHEETS_URL, path, {"fields": fields, "commentsViewMode": "COMMENTS_VIEW_MODE_INCLUDED"})
    sheets = result.get("sheets", [])
    if (result.get("spreadsheetId") != spreadsheet_id or result.get("properties", {}).get("title") != WORKBOOK_TITLE
            or any(result.get(key) for key in BOOK_FEATURES)
            or any(any(sheet.get(key) for key in TAB_FEATURES) for sheet in sheets)):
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
        return tabs, None
    if (len(metadata) != 1 or metadata[0].get("metadataId") != METADATA_ID
            or metadata[0].get("metadataKey") != METADATA_KEY or metadata[0].get("visibility") != "PROJECT"
            or metadata[0].get("location", {}).get("spreadsheet") is not True
            or set(tabs) != set(TAB_TITLES)):
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR)
    try:
        state = json.loads(metadata[0]["metadataValue"])
        exported_at = state["exported_at"]
        if state["tabs"] != tabs or datetime.fromisoformat(exported_at).utcoffset() != timezone.utc.utcoffset(None):
            raise ValueError("Invalid metadata")
    except (ValueError, KeyError, TypeError):
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR) from None
    return tabs, exported_at


def _publish_requests(workbook, tabs, exported_at):
    initializing = INITIAL_TAB in tabs
    if initializing:
        first_id = tabs[INITIAL_TAB]
        # Fixed, unique IDs ensure a concurrent initialization cannot add a second set of tabs.
        remaining_ids = [sheet_id for sheet_id in range(18750100, 18750106) if sheet_id != first_id]
        tabs = dict(zip(TAB_TITLES, [first_id, *remaining_ids[:5]], strict=True))
    requests = [{"updateSpreadsheetProperties": {
        "properties": workbook["properties"], "fields": "title,locale,timeZone",
    }}]
    for index, sheet in enumerate(workbook["sheets"]):
        title = sheet["properties"]["title"]
        sheet_id = tabs[title]
        props = {**sheet["properties"], "sheetId": sheet_id}
        if initializing and index > 0:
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
    metadata_value = json.dumps({"tabs": tabs, "exported_at": exported_at}, ensure_ascii=False)
    if initializing:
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


def _export_response(spreadsheet_id, exported_at):
    return {"spreadsheet_id": spreadsheet_id,
            "spreadsheet_url": f"https://docs.google.com/spreadsheets/d/{spreadsheet_id}/edit",
            "exported_at": exported_at, "sheet_titles": list(TAB_TITLES)}


def _export_target(database, settings):
    if (settings.local_test_mode or not database.database_url
            or settings.google_sheets_auth_mode != "service_account"):
        raise SchoolStructureExportUnavailable("Для экспорта требуется сервисный аккаунт My Island.")
    spreadsheet_id = _approved_spreadsheet_id(settings)
    return spreadsheet_id, structure_export_client(settings)


def school_structure_export_status(database, settings):
    spreadsheet_id, client = _export_target(database, settings)
    _, exported_at = _destination_state(client, spreadsheet_id)
    if exported_at in SYNTHETIC_PROBE_TIMESTAMPS.values():
        exported_at = None
    return _export_response(spreadsheet_id, exported_at)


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
        tabs, _ = _destination_state(client, spreadsheet_id)
        source = ReadOnlySchoolDatabase(database.database_url)
        with source.connection() as connection:
            snapshot = copy(source)
            snapshot.connection = lambda: nullcontext(connection)
            directory = school_editor_directory(snapshot)
            colors = {str(item["teacher_id"]): item["color"] for item in list_colors(snapshot, "school")}
        timestamp = datetime.now(timezone.utc)
        exported_at = timestamp.isoformat()
        workbook = build_workbook(directory, colors, timestamp.astimezone(ZoneInfo("Europe/Moscow")))
        _check_permissions(client, spreadsheet_id)
        result = client.batch_update_spreadsheet(spreadsheet_id, _publish_requests(workbook, tabs, exported_at))
        if result.get("spreadsheetId") != spreadsheet_id:
            raise GoogleLiveError("Google Sheets did not confirm the approved spreadsheet ID")
    return _export_response(spreadsheet_id, exported_at)
