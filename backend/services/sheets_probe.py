"""Bounded deployment diagnostics. Never returns cell values or credentials."""
from dataclasses import replace
from datetime import datetime, timezone

from backend.services.google_contract import SCHOOL_SCHEDULE_SPREADSHEET_ID
from backend.services.google_live import GoogleApiError, GoogleLiveError
from backend.services.google_sheets_auth import sheets_client
from backend.services.google_sync_service import CURRENT_JOURNAL_SPREADSHEETS


def read_probe(settings, source: str, *, renew: bool = False):
    # Invalid OAuth config makes an accidental fallback fail even on a server
    # which still has a valid owner token in the database.
    isolated = replace(settings, google_sheets_auth_mode="service_account",
                       google_oauth_client_id=None, google_oauth_client_secret=None,
                       google_oauth_refresh_token=None, google_oauth_token_encryption_key="")
    client, account = sheets_client(isolated)
    if renew:
        with client.lock:
            client.credentials.expiry = datetime(2000, 1, 1)
    client._access_token()
    if source == "school":
        target = settings.google_sheets_spreadsheet_id or SCHOOL_SCHEDULE_SPREADSHEET_ID
        requested = ["Списки по классам 26/27", "списки групп 26-27", "ОГЭ/ЕГЭ", "Учителя и группы — данные", "2026/27 шаблон"]
    else:
        target = CURRENT_JOURNAL_SPREADSHEETS[int(source)]
        requested = []
    result = {"source": source, "account": account, "url": f"https://docs.google.com/spreadsheets/d/{target}/edit",
              "required_role": "reader", "status": "readable"}
    try:
        metadata = client.spreadsheet(target)
        result["title"] = metadata.get("properties", {}).get("title", "")
        tabs = [sheet["properties"]["title"] for sheet in metadata.get("sheets", [])]
        if source == "school":
            result["available_tabs"] = tabs
        selected = requested if requested else tabs[:1]
        checks = []
        for wanted in selected:
            title = next((tab for tab in tabs if tab.strip().casefold() == wanted.strip().casefold()), None)
            if title is None:
                checks.append({"tab": wanted, "status": "missing"})
                continue
            client.sheet_values(target, "'" + title.replace("'", "''") + "'!A1:A1")
            checks.append({"tab": title, "status": "readable"})
        result["tabs"] = checks
        if not checks or any(check["status"] != "readable" for check in checks):
            result["status"] = "missing_tabs"
    except GoogleApiError as error:
        result["status"] = "access_denied" if error.status in {403, 404} else "temporary_error"
        result["http_status"] = error.status
    except GoogleLiveError:
        result["status"] = "connection_error"
    result["token_expiry"] = client.credentials.expiry.replace(tzinfo=timezone.utc).isoformat() if client.credentials.expiry else None
    return result


def export_probe(settings):
    from backend.services.schedule_sheet_publishing import TEST_EXPORT_TARGET
    if settings.google_sheets_auth_mode != "service_account":
        raise GoogleLiveError("Export probe requires service_account mode")
    client, _ = sheets_client(settings, write=True)
    result = {"readback_matches": False, "required_role": "editor",
              "url": f"https://docs.google.com/spreadsheets/d/{TEST_EXPORT_TARGET}/edit"}
    try:
        metadata = client.spreadsheet(TEST_EXPORT_TARGET)
    except GoogleApiError as error:
        return {**result, "status": "access_denied" if error.status in {403, 404} else "temporary_error",
                "http_status": error.status, "phase": "metadata"}
    title, sheet_id, marker = "My Island SA verification", 18750061, "My Island service-account verification"
    sheets = [item["properties"] for item in metadata.get("sheets", [])]
    found = next((item for item in sheets if item["sheetId"] == sheet_id or item["title"] == title), None)
    if found and (found["sheetId"] != sheet_id or found["title"] != title):
        raise GoogleLiveError("Test worksheet identity conflict")
    if found:
        values = client.sheet_values(TEST_EXPORT_TARGET, f"'{title}'!A1:A1")
        if values != [[marker]]:
            raise GoogleLiveError("Test worksheet marker conflict")
    requests = [] if found else [{"addSheet": {"properties": {"sheetId": sheet_id, "title": title}}}]
    requests.append({"updateCells": {"start": {"sheetId": sheet_id, "rowIndex": 0, "columnIndex": 0},
        "rows": [{"values": [{"userEnteredValue": {"stringValue": marker}}]}], "fields": "userEnteredValue"}})
    # This fixed test cell is idempotent. On a lost response, readback decides.
    try:
        client.batch_update_spreadsheet(TEST_EXPORT_TARGET, requests)
    except GoogleApiError as error:
        if error.status in {403, 404}:
            return {**result, "status": "access_denied", "http_status": error.status, "phase": "write"}
    except GoogleLiveError:
        pass
    matched = client.sheet_values(TEST_EXPORT_TARGET, f"'{title}'!A1:A1") == [[marker]]
    return {"readback_matches": matched, "url": f"https://docs.google.com/spreadsheets/d/{TEST_EXPORT_TARGET}/edit#gid={sheet_id}"}
