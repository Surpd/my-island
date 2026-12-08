"""Independent, read-only connection checks with sanitized per-source failures."""
import os
from backend.services.classroom_oauth_access import ClassroomReadError, verify_classroom_coursework_read
from backend.services.google_contract import missing_classroom_read_scopes
from backend.services.google_live import GoogleApiError, GoogleLiveError, GoogleTokenStore, load_google_client
from backend.services.google_oauth import google_config
from backend.services.google_sheets_auth import sheets_client
from backend.services.google_sync_service import CURRENT_JOURNAL_SPREADSHEETS


def sheets_status(settings, database):
    mode = settings.google_sheets_auth_mode
    result = {"auth_mode": mode, "status": "configuration_missing", "sources": [],
              "account_email": None, "message": "Google Sheets не настроен."}
    try:
        client, account = sheets_client(settings, database)
        client._access_token()
    except GoogleLiveError:
        return result
    result["account_email"] = account
    sources = {value: f"Журнал {grade} класса" for grade, value in CURRENT_JOURNAL_SPREADSHEETS.items()}
    if settings.google_sheets_spreadsheet_id:
        sources.setdefault(settings.google_sheets_spreadsheet_id, "Расписание и школьные справочники")
    from backend.services.schedule_sheet_publishing import TEST_EXPORT_TARGET
    export_target = os.getenv("GOOGLE_SCHEDULE_EXPORT_SPREADSHEET_ID", TEST_EXPORT_TARGET).strip()
    sources.setdefault(export_target, "Таблица экспорта расписания")
    rows = database.journal_status()
    for spreadsheet, label in sources.items():
        item = {"spreadsheet_id": spreadsheet, "title": label,
                "url": f"https://docs.google.com/spreadsheets/d/{spreadsheet}/edit",
                "status": "available", "required_role": "editor" if spreadsheet == export_target else "reader"}
        try:
            metadata = client.spreadsheet(spreadsheet)
            item["title"] = metadata.get("properties", {}).get("title") or label
        except GoogleApiError as error:
            item["status"] = "access_denied" if error.status in {403, 404} else "temporary_error"
        except GoogleLiveError:
            item["status"] = "connection_error"
        imported = [row for row in rows if row.get("spreadsheet_id") == spreadsheet]
        item["last_success_at"] = max((str(row["last_synced_at"]) for row in imported if row.get("last_synced_at")), default=None)
        item["sync_error_codes"] = sorted({str(row["last_error_code"]) for row in imported if row.get("last_error_code")})
        result["sources"].append(item)
    result["last_success_at"] = max((str(row["last_synced_at"]) for row in rows if row.get("last_synced_at")), default=None)
    result["status"] = "connected" if all(item["status"] == "available" for item in result["sources"]) else "source_error"
    result["message"] = "Источники проверены." if result["status"] == "connected" else "Некоторые источники недоступны. Предыдущие данные сохранены."
    return result


def classroom_status(settings, database):
    result = {"status": "reauthorization_required", "auth_mode": "oauth", "account_email": None,
              "reconnect_available": bool(google_config(settings).oauth_ready and settings.google_oauth_token_encryption_key),
              "message": "Подключите Google Classroom."}
    try:
        store = GoogleTokenStore(database=database, encryption_key=settings.google_oauth_token_encryption_key, credential_key="classroom")
        client, account = load_google_client(google_config(settings), store, settings.google_oauth_allowed_email)
        result["account_email"] = account
        granted = set(str(client.token.get("scope") or "").split())
        if missing_classroom_read_scopes(granted):
            result.update(status="insufficient_permissions", message="Недостаточно разрешений Google Classroom.")
        else:
            verify_classroom_coursework_read(client)
            result.update(status="connected", message="Google Classroom доступен, чтение заданий проверено.")
    except ClassroomReadError as error:
        status = "reauthorization_required" if error.reason == "authorization_expired" else "insufficient_permissions"
        if error.reason == "provider_error":
            status = "temporary_error"
        result.update(status=status, message=str(error))
    except GoogleApiError as error:
        if error.error_code == "invalid_grant":
            result.update(status="reauthorization_required", message="Доступ Google Classroom отозван. Переподключите школьный аккаунт.")
        elif error.status == 403 and error.reason == "insufficientPermissions":
            result.update(status="insufficient_permissions", message="У аккаунта нет необходимых разрешений Classroom.")
        else:
            result.update(status="temporary_error", message="Google Classroom временно недоступен.")
    except GoogleLiveError:
        pass
    return result
