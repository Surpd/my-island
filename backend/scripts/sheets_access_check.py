"""Read-only source probe. Emits no tokens, credentials or worksheet cell values."""
import json
import os
from backend.config import get_settings
from backend.services.google_sheets_auth import sheets_client
from backend.services.google_sync_service import CURRENT_JOURNAL_SPREADSHEETS
from backend.services.google_live import GoogleApiError, GoogleLiveError

def run():
    settings = get_settings()
    if settings.google_sheets_auth_mode != "service_account":
        raise GoogleLiveError("Explicit service_account mode is required for this probe")
    client, account = sheets_client(settings)
    client._access_token()
    sources = {value: f"Журнал {grade} класса" for grade, value in CURRENT_JOURNAL_SPREADSHEETS.items()}
    if settings.google_sheets_spreadsheet_id:
        sources.setdefault(settings.google_sheets_spreadsheet_id, "Расписание и справочники")
    from backend.services.schedule_sheet_publishing import TEST_EXPORT_TARGET
    export_target = os.getenv("GOOGLE_SCHEDULE_EXPORT_SPREADSHEET_ID", TEST_EXPORT_TARGET).strip()
    sources.setdefault(export_target, "Таблица экспорта расписания")
    results = []
    for spreadsheet, label in sources.items():
        result = {"title": label, "url": f"https://docs.google.com/spreadsheets/d/{spreadsheet}/edit",
                  "account": account, "required_role": "editor" if spreadsheet == export_target else "reader"}
        try:
            metadata = client.spreadsheet(spreadsheet)
            result["title"] = metadata.get("properties", {}).get("title") or label
            first = (metadata.get("sheets") or [])[0]["properties"]["title"].replace("'", "''")
            client.sheet_values(spreadsheet, f"'{first}'!A1:A1")
            result["status"] = "readable"
        except GoogleApiError as error:
            result["status"] = "access_denied" if error.status in {403, 404} else "temporary_error"
        except GoogleLiveError:
            result["status"] = "connection_error"
        except (IndexError, KeyError, TypeError):
            result["status"] = "unexpected_metadata"
        results.append(result)
    print(json.dumps(results, ensure_ascii=False))
    return 0 if all(row["status"] == "readable" for row in results) else 1

if __name__ == "__main__":
    try:
        raise SystemExit(run())
    except GoogleLiveError:
        print(json.dumps({"status": "credential_unavailable", "message": "Service account check could not start"}))
        raise SystemExit(1)
