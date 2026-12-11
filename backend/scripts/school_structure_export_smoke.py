"""One-time live preflight for the approved school-structure export workbook.

This writes two deterministic synthetic snapshots and verifies each from Sheets.
It deliberately refuses to run unless the pinned destination is still empty.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import sys
from zoneinfo import ZoneInfo

from backend.config import get_settings
from backend.services.google_live import GoogleLiveError
from backend.services.google_sheets_auth import structure_export_client
from backend.services.school_structure_export import (
    DESTINATION_ERROR,
    INITIAL_TAB,
    METADATA_ID,
    SHEETS_URL,
    TAB_TITLES,
    WORKBOOK_TITLE,
    SchoolStructureExportUnavailable,
    _approved_spreadsheet_id,
    _check_permissions,
    _destination_state,
    _publish_requests,
    build_workbook,
)


PINNED_SPREADSHEET_ID = "10-ukRN1t48pjY-38kL2vWIJwPQ3iAmG8Dbgl6ob8xRg"
SYNTHETIC_TEACHER_ID = "smoke-teacher-001"
SYNTHETIC_CLASS_ID = "smoke-class-001"
SYNTHETIC_SUBJECT_GROUP_ID = "smoke-group-001"
SYNTHETIC_COLOR = "#D13B7A"


def _synthetic_directory(revision: int) -> dict:
    suffix = f"REVISION {revision}"
    student_count = 2 if revision == 1 else 1
    return {
        "groups": [
            {"id": SYNTHETIC_CLASS_ID, "name": "SMOKE CLASS", "display_name": f"SMOKE CLASS {suffix}",
             "group_type": "class", "base_class_name": "5-SMOKE"},
            {"id": SYNTHETIC_SUBJECT_GROUP_ID, "name": "SMOKE MATHEMATICS", "display_name": f"SMOKE GROUP {suffix}",
             "group_type": "subject_group", "base_class_name": "5-SMOKE", "subject": "SMOKE MATHEMATICS"},
        ],
        "students": [{
            "id": f"smoke-student-{revision}-{index}", "status": "active",
            "display_name": f"SYNTHETIC STUDENT {suffix} {index}",
            "class_name": "5-SMOKE", "base_classes": [{"id": SYNTHETIC_CLASS_ID}],
            "instructional_memberships": [{"id": SYNTHETIC_SUBJECT_GROUP_ID}],
            "exam_profile_memberships": [],
        } for index in range(1, student_count + 1)],
        "teachers": [{
            "id": SYNTHETIC_TEACHER_ID, "status": "active", "display_name": f"SYNTHETIC TEACHER {suffix}",
            "subjects": ["SMOKE MATHEMATICS"],
            "teacher_assignments": [{
                "active": True, "group_id": SYNTHETIC_SUBJECT_GROUP_ID,
                "subject": "SMOKE MATHEMATICS", "grade_level": "5",
                "assignment_base_class_name": "5-SMOKE", "base_class_name": "5-SMOKE",
                "subject_subgroup": None, "exam_track": None,
            }],
        }],
    }


def _grid_values(sheet: dict) -> list[list[object]]:
    grid = (sheet.get("data") or [{}])[0]
    values = []
    for row in grid.get("rowData", []):
        values.append([cell.get("userEnteredValue", {}).get("stringValue",
                                                              cell.get("userEnteredValue", {}).get("numberValue", ""))
                       for cell in row.get("values", [])])
    return values


def _expected_values(workbook_sheet: dict) -> list[list[object]]:
    return [[cell.get("userEnteredValue", {}).get("stringValue",
                                                   cell.get("userEnteredValue", {}).get("numberValue", ""))
             for cell in row["values"]]
            for row in workbook_sheet["data"][0]["rowData"]]


def _same_values(actual: list[list[object]], expected: list[list[object]]) -> bool:
    for index, row in enumerate(expected):
        actual_row = actual[index] if index < len(actual) else []
        if any(value != "" for value in actual_row[len(row):]):
            return False
        normalized = actual_row[:len(row)] + [""] * max(0, len(row) - len(actual_row))
        if normalized != row:
            return False
    return all(all(value == "" for value in row) for row in actual[len(expected):])


def _published_tab_ids(prior_tabs: dict) -> dict:
    if INITIAL_TAB not in prior_tabs:
        return prior_tabs
    first_id = prior_tabs[INITIAL_TAB]
    remaining_ids = [sheet_id for sheet_id in range(18750100, 18750106) if sheet_id != first_id]
    return dict(zip(TAB_TITLES, [first_id, *remaining_ids[:5]], strict=True))


def _verify_readback(client, spreadsheet_id: str, workbook: dict, prior_tabs: dict,
                     exported_at: str) -> dict:
    _check_permissions(client, spreadsheet_id)
    state_tabs, actual_timestamp = _destination_state(client, spreadsheet_id)
    expected_tabs = _published_tab_ids(prior_tabs)
    if state_tabs != expected_tabs or actual_timestamp != exported_at:
        raise GoogleLiveError("Synthetic export readback metadata did not match")

    fields = ("spreadsheetId,properties(title),developerMetadata,"
              "sheets(properties(sheetId,title),data(rowData(values(userEnteredValue,userEnteredFormat(backgroundColorStyle))),"
              "columnMetadata(pixelSize)))")
    response = client.get(SHEETS_URL, f"v4/spreadsheets/{spreadsheet_id}",
                          {"includeGridData": "true", "fields": fields})
    if (response.get("spreadsheetId") != spreadsheet_id
            or response.get("properties", {}).get("title") != WORKBOOK_TITLE):
        raise GoogleLiveError("Synthetic export readback workbook identity did not match")
    remote = {sheet.get("properties", {}).get("title"): sheet for sheet in response.get("sheets", [])}
    expected_sheets = {sheet["properties"]["title"]: sheet for sheet in workbook["sheets"]}
    if set(remote) != set(TAB_TITLES):
        raise GoogleLiveError("Synthetic export readback did not contain all six tabs")

    for title in TAB_TITLES:
        actual_sheet = remote[title]
        expected_sheet = expected_sheets[title]
        if actual_sheet.get("properties", {}).get("sheetId") != state_tabs[title]:
            raise GoogleLiveError("Synthetic export readback changed a tab ID")
        if not _same_values(_grid_values(actual_sheet), _expected_values(expected_sheet)):
            raise GoogleLiveError("Synthetic export readback cell contents did not match")
        actual_widths = [item.get("pixelSize") for item in
                         (actual_sheet.get("data") or [{}])[0].get("columnMetadata", [])]
        expected_widths = [item["pixelSize"] for item in expected_sheet["data"][0]["columnMetadata"]]
        if actual_widths[:len(expected_widths)] != expected_widths:
            raise GoogleLiveError("Synthetic export readback column widths did not match")

    teacher_sheet = remote["Учителя"]
    teacher_cell = (teacher_sheet.get("data") or [{}])[0].get("rowData", [{}])[1].get("values", [{}])[0]
    actual_color = (teacher_cell.get("userEnteredFormat", {}).get("backgroundColorStyle", {}).get("rgbColor") or {})
    expected_color = {"red": int(SYNTHETIC_COLOR[1:3], 16) / 255,
                      "green": int(SYNTHETIC_COLOR[3:5], 16) / 255,
                      "blue": int(SYNTHETIC_COLOR[5:7], 16) / 255}
    if any(abs(actual_color.get(channel, -1) - value) > 1e-6 for channel, value in expected_color.items()):
        raise GoogleLiveError("Synthetic export readback teacher color did not match")

    matrix_sheet = remote["Предметы × классы"]
    matrix_rows = (matrix_sheet.get("data") or [{}])[0].get("rowData", [])
    if len(matrix_rows) < 2 or len(matrix_rows[1].get("values", [])) < 2:
        raise GoogleLiveError("Synthetic export matrix did not contain its colored fixture cell")
    matrix_cell = matrix_rows[1]["values"][1]
    matrix_color = (matrix_cell.get("userEnteredFormat", {}).get("backgroundColorStyle", {}).get("rgbColor") or {})
    if any(abs(matrix_color.get(channel, -1) - value) > 1e-6 for channel, value in expected_color.items()):
        raise GoogleLiveError("Synthetic export matrix color did not match")

    metadata = response.get("developerMetadata") or []
    if (len(metadata) != 1 or metadata[0].get("metadataId") != METADATA_ID
            or metadata[0].get("metadataValue") != json.dumps(
                {"tabs": state_tabs, "exported_at": exported_at}, ensure_ascii=False)):
        raise GoogleLiveError("Synthetic export readback timestamp or metadata did not match")
    return state_tabs


def _write_and_verify(client, spreadsheet_id: str, tabs: dict, revision: int,
                      exported_at: str) -> dict:
    timestamp = datetime.fromisoformat(exported_at).astimezone(ZoneInfo("Europe/Moscow"))
    workbook = build_workbook(_synthetic_directory(revision),
                              {SYNTHETIC_TEACHER_ID: SYNTHETIC_COLOR}, timestamp)
    _check_permissions(client, spreadsheet_id)
    result = client.batch_update_spreadsheet(
        spreadsheet_id, _publish_requests(workbook, tabs, exported_at))
    if result.get("spreadsheetId") != spreadsheet_id:
        raise GoogleLiveError("Google Sheets did not confirm the pinned spreadsheet ID")
    # Verify both the tab-ID mapping and actual content immediately after each write.
    return _verify_readback(client, spreadsheet_id, workbook, tabs, exported_at)


def run() -> int:
    settings = get_settings()
    if settings.local_test_mode or settings.google_sheets_auth_mode != "service_account":
        raise SchoolStructureExportUnavailable("Set service-account mode on the approved runtime to run this preflight.")
    spreadsheet_id = _approved_spreadsheet_id(settings)
    if spreadsheet_id != PINNED_SPREADSHEET_ID:
        raise SchoolStructureExportUnavailable(DESTINATION_ERROR)

    client = structure_export_client(settings)
    _check_permissions(client, spreadsheet_id)
    initial_tabs, exported_at = _destination_state(client, spreadsheet_id)
    # This script is intentionally one-time: it cannot overwrite an existing export.
    if exported_at is not None or list(initial_tabs) != [INITIAL_TAB]:
        raise SchoolStructureExportUnavailable(
            "Preflight refused: the pinned workbook is no longer an empty initialization target.")

    seed = int(initial_tabs[INITIAL_TAB])
    first_tabs = _write_and_verify(client, spreadsheet_id, initial_tabs, 1,
                                   datetime.now(timezone.utc).isoformat())
    second_timestamp = (datetime.now(timezone.utc) + timedelta(seconds=1)).isoformat()
    second_tabs = _write_and_verify(client, spreadsheet_id, first_tabs, 2, second_timestamp)
    if second_tabs != first_tabs or second_tabs["Сводка"] != seed:
        raise GoogleLiveError("Synthetic export did not retain the original tab IDs")

    print(json.dumps({"status": "passed", "spreadsheet_id": spreadsheet_id,
                      "writes": 2, "readbacks": 2, "tabs": list(TAB_TITLES),
                      "tab_ids_retained": True, "synthetic_only": True}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 1:
        print(json.dumps({"status": "failed", "message": "This preflight accepts no command-line options."}),
              file=sys.stderr)
        raise SystemExit(2)
    try:
        raise SystemExit(run())
    except (GoogleLiveError, SchoolStructureExportUnavailable) as error:
        print(json.dumps({"status": "failed", "message": str(error)}, ensure_ascii=False), file=sys.stderr)
        raise SystemExit(1)
