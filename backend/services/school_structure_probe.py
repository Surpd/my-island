"""Synthetic-only preflight for the pinned school-structure export workbook."""
from __future__ import annotations

from datetime import datetime
import json
from zoneinfo import ZoneInfo

from backend.services.google_live import GoogleApiError, GoogleLiveError
from backend.services.google_sheets_auth import structure_export_client
from backend.services.school_structure_export import (
    DESTINATION_ERROR,
    INITIAL_TAB,
    METADATA_ID,
    METADATA_KEY,
    SHEETS_URL,
    SYNTHETIC_PROBE_TIMESTAMPS,
    TAB_TITLES,
    WORKBOOK_TITLE,
    SchoolStructureExportBusy,
    SchoolStructureExportUnavailable,
    _approved_spreadsheet_id,
    _read_structure_layout,
    _require_private_access,
    _publish_requests,
    _workbook_merges,
    _merge_fingerprint,
    build_workbook,
    structure_export_lock,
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


def _cell_value(cell):
    value = cell.get("userEnteredValue") or {}
    return {} if value == {"stringValue": ""} else value


def _grid_fingerprint(sheet):
    """Preserve typed values and their coordinates, including unknown value types."""
    fingerprint = {}
    for grid in sheet.get("data", []):
        for row_idx, row in enumerate(grid.get("rowData", []), start=grid.get("startRow", 0)):
            for col_idx, cell in enumerate(row.get("values", []), start=grid.get("startColumn", 0)):
                unwanted = ("note", "dataValidation", "pivotTable", "dataSourceTable", "dataSourceFormula", "chipRuns")
                if any(cell.get(key) for key in unwanted):
                    raise GoogleLiveError("Unexpected content in synthetic workbook")
                if value := _cell_value(cell):
                    fingerprint[row_idx, col_idx] = value
    return fingerprint


def _published_tab_ids(prior_tabs: dict) -> dict:
    if INITIAL_TAB not in prior_tabs:
        return prior_tabs
    first_id = prior_tabs[INITIAL_TAB]
    remaining_ids = [sheet_id for sheet_id in range(18750100, 18750107) if sheet_id != first_id]
    return dict(zip(TAB_TITLES, [first_id, *remaining_ids[:6]], strict=True))


def _verify_readback(client, spreadsheet_id: str, workbook: dict, prior_state: dict,
                     exported_at: str) -> dict:
    actual_state = _read_structure_layout(client, spreadsheet_id)
    if INITIAL_TAB in prior_state["tabs"]:
        expected_tabs = _published_tab_ids(prior_state["tabs"])
    elif prior_state["layout_version"] == 1:
        expected_tabs = {**prior_state["tabs"], "Экзамены": 18750106}
    else:
        expected_tabs = prior_state["tabs"]
    if actual_state["tabs"] != expected_tabs or actual_state["exported_at"] != exported_at:
        raise GoogleLiveError("Synthetic export readback metadata did not match")

    fields = ("spreadsheetId,properties(title),developerMetadata,"
              "sheets(properties(sheetId,title,gridProperties),data(startRow,startColumn,"
              "rowData(values(userEnteredValue,userEnteredFormat(backgroundColorStyle),note,dataValidation,"
              "pivotTable,dataSourceTable,dataSourceFormula,chipRuns)),columnMetadata(pixelSize)))")
    response = client.get(SHEETS_URL, f"v4/spreadsheets/{spreadsheet_id}",
                          {"includeGridData": "true", "fields": fields})
    if (response.get("spreadsheetId") != spreadsheet_id
            or response.get("properties", {}).get("title") != WORKBOOK_TITLE):
        raise GoogleLiveError("Synthetic export readback workbook identity did not match")
    remote = {sheet.get("properties", {}).get("title"): sheet for sheet in response.get("sheets", [])}
    expected_sheets = {sheet["properties"]["title"]: sheet for sheet in workbook["sheets"]}
    if set(remote) != set(TAB_TITLES):
        raise GoogleLiveError("Synthetic export readback did not contain all seven tabs")

    for title in TAB_TITLES:
        actual_sheet = remote[title]
        expected_sheet = expected_sheets[title]
        if actual_sheet.get("properties", {}).get("sheetId") != actual_state["tabs"][title]:
            raise GoogleLiveError("Synthetic export readback changed a tab ID")
        actual_grid = actual_sheet["properties"].get("gridProperties") or {}
        expected_grid = expected_sheet["properties"]["gridProperties"]
        if any(actual_grid.get(key, 0) != value for key, value in expected_grid.items()):
            raise GoogleLiveError("Synthetic export readback grid sizing did not match")
        if _grid_fingerprint(actual_sheet) != _grid_fingerprint(expected_sheet):
            raise GoogleLiveError("Synthetic export readback cell contents did not match")
        actual_widths = [item.get("pixelSize") for item in
                         (actual_sheet.get("data") or [{}])[0].get("columnMetadata", [])]
        expected_widths = [item["pixelSize"] for item in expected_sheet["data"][0]["columnMetadata"]]
        if actual_widths[:len(expected_widths)] != expected_widths:
            raise GoogleLiveError("Synthetic export readback column widths did not match")

    teacher_sheet = remote["Учителя"]
    teacher_cell = teacher_sheet["data"][0]["rowData"][1]["values"][0]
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
    expected_metadata = {"tabs": expected_tabs, "exported_at": exported_at, "layout_version": 2,
                         "merge_fingerprint": _merge_fingerprint(_workbook_merges(workbook))}
    if (len(metadata) != 1 or metadata[0].get("metadataId") != METADATA_ID
            or metadata[0].get("metadataKey") != METADATA_KEY
            or metadata[0].get("metadataValue") != json.dumps(expected_metadata, ensure_ascii=False)):
        raise GoogleLiveError("Synthetic export readback timestamp or metadata did not match")
    return actual_state


def _workbook(revision):
    timestamp = datetime.fromisoformat(SYNTHETIC_PROBE_TIMESTAMPS[revision]).astimezone(ZoneInfo("Europe/Moscow"))
    return build_workbook(_synthetic_directory(revision), {SYNTHETIC_TEACHER_ID: SYNTHETIC_COLOR}, timestamp)


def _probe_target(database, settings):
    if (settings.local_test_mode or not database.database_url
            or settings.google_sheets_auth_mode != "service_account"):
        raise SchoolStructureExportUnavailable("Sheets service account required for the synthetic probe")
    spreadsheet_id = _approved_spreadsheet_id(settings)
    if spreadsheet_id != PINNED_SPREADSHEET_ID:
        raise SchoolStructureExportUnavailable("Synthetic probe target is unrecognized")
    return spreadsheet_id, structure_export_client(settings)


def _provider_status(error):
    if isinstance(error, GoogleApiError):
        if error.status in {401, 403, 404}:
            return "access_denied"
        if error.status == 400:
            return "request_rejected"
    return "failed"


def structure_probe(database, settings):
    """Run or safely resume the two synthetic exports. Return only diagnostic enums."""
    phase = "configuration"
    try:
        spreadsheet_id, client = _probe_target(database, settings)

        phase = "lock"
        with structure_export_lock(database):
            phase = "anonymous_access"
            _require_private_access(spreadsheet_id)
            phase = "destination"
            prior_state = _read_structure_layout(client, spreadsheet_id)
            exported_at = prior_state["exported_at"]
            if exported_at is None:
                revisions = (1, 2)
            else:
                completed = next((revision for revision, stamp in SYNTHETIC_PROBE_TIMESTAMPS.items() if stamp == exported_at), None)
                if completed is None:
                    return {"status": "blocked", "phase": phase}
                # A known timestamp alone grants nothing: verify that every populated
                # coordinate and tab matches the exact fixture before writing again.
                _verify_readback(client, spreadsheet_id, _workbook(completed), prior_state, exported_at)
                revisions = (2,) if completed == 1 else ()

            for revision in revisions:
                workbook = _workbook(revision)
                exported_at = SYNTHETIC_PROBE_TIMESTAMPS[revision]
                phase = "anonymous_access"
                _require_private_access(spreadsheet_id)
                phase = f"write_{revision}"
                try:
                    result = client.batch_update_spreadsheet(
                        spreadsheet_id, _publish_requests(workbook, prior_state, exported_at))
                    if result.get("spreadsheetId") != spreadsheet_id:
                        raise GoogleLiveError("Google Sheets did not confirm the pinned spreadsheet ID")
                except GoogleLiveError as error:
                    # An ambiguous write is never replayed in the same request.
                    # If the readback verifies the exact next revision, it did commit.
                    try:
                        prior_state = _verify_readback(client, spreadsheet_id, workbook, prior_state, exported_at)
                    except (GoogleLiveError, SchoolStructureExportUnavailable, KeyError, IndexError):
                        return {"status": _provider_status(error), "phase": phase}
                else:
                    phase = f"readback_{revision}"
                    prior_state = _verify_readback(client, spreadsheet_id, workbook, prior_state, exported_at)
        return {"status": "passed", "phase": "complete"}
    except SchoolStructureExportBusy:
        return {"status": "busy", "phase": phase}
    except SchoolStructureExportUnavailable:
        return {"status": "blocked", "phase": phase}
    except Exception as error:
        return {"status": _provider_status(error), "phase": phase}
