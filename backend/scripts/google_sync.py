from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from backend.config import get_settings
from backend.database import Database
from backend.services.google_live import GoogleLiveError, GoogleTokenStore, load_google_client
from backend.services.google_oauth import google_config
from backend.services.google_sync_service import refresh_classroom, refresh_teacher_directory, refresh_teacher_directory_dry_run, refresh_teacher_directory_reconciliation_apply


def run(write: bool, teacher_directory: bool = False, teacher_directory_dry_run: bool = False, teacher_directory_reconcile_apply: bool = False, report_path: str | None = None, json_path: str | None = None) -> int:
    settings = get_settings()
    spreadsheet_id = settings.google_sheets_spreadsheet_id or ""
    if teacher_directory_dry_run:
        database = Database(settings.database_path, settings.database_url)
        result = refresh_teacher_directory_dry_run(database, settings)
        if report_path:
            Path(report_path).write_text(str(result["report"]), encoding="utf-8")
        if json_path:
            payload = {key: value for key, value in result.items() if key != "report"}
            Path(json_path).write_text(json.dumps(payload, ensure_ascii=False, indent=2, default=str) + "\n", encoding="utf-8")
        print(json.dumps({"mode": result["mode"], "spreadsheet_id": result["spreadsheet_id"], "sheet_title": result["sheet_title"], "counts": result["counts"], "report_path": report_path, "json_path": json_path}, ensure_ascii=True))
        return 0
    if teacher_directory_reconcile_apply:
        if not write:
            raise ValueError("--teacher-directory-reconcile-apply requires --write")
        database = Database(settings.database_path, settings.database_url)
        print(json.dumps(refresh_teacher_directory_reconciliation_apply(database, settings), ensure_ascii=False, default=str))
        return 0
    if teacher_directory:
        if not write:
            print(json.dumps({"mode": "dry_run", "teacher_directory_tab": "Учителя и группы", "spreadsheet_id": spreadsheet_id}, ensure_ascii=False))
            return 0
        database = Database(settings.database_path, settings.database_url)
        print(json.dumps(refresh_teacher_directory(database, settings), ensure_ascii=False))
        return 0
    database = Database(settings.database_path, settings.database_url)
    if not write:
        store = GoogleTokenStore(database=database if settings.database_url else None,
                                 encryption_key=settings.google_oauth_token_encryption_key,
                                 credential_key="classroom")
        client, teacher_account = load_google_client(google_config(settings), store, settings.google_oauth_allowed_email)
        courses = client.classroom_courses()
        print(json.dumps({"mode": "dry_run", "account": teacher_account, "course_count": len(courses),
                          "courses": [{"id": item.get("id"), "name": item.get("name"), "state": item.get("courseState")}
                                      for item in courses]}, ensure_ascii=False))
        return 0
    result = refresh_classroom(database, settings)
    print(json.dumps({"mode": "write", "classroom": result}, ensure_ascii=False, default=str))
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Sync supported Google sources into the backend database")
    parser.add_argument("--write", action="store_true", help="write normalized data to configured DATABASE_URL")
    parser.add_argument("--teacher-directory", action="store_true", help="sync the authoritative Учителя и группы tab")
    parser.add_argument("--teacher-directory-dry-run", action="store_true", help="read-only reconciliation preview for Учителя и группы — данные")
    parser.add_argument("--teacher-directory-reconcile-apply", action="store_true", help="apply guarded reconciliation for Учителя и группы — данные")
    parser.add_argument("--teacher-directory-report", help="write the human-readable dry-run report to this path")
    parser.add_argument("--teacher-directory-json", help="write the machine-readable dry-run plan to this path")
    try:
        args = parser.parse_args()
        raise SystemExit(run(args.write, args.teacher_directory, args.teacher_directory_dry_run, args.teacher_directory_reconcile_apply, args.teacher_directory_report, args.teacher_directory_json))
    except (GoogleLiveError, ValueError, RuntimeError) as error:
        print(f"Google sync blocked: {error}", file=sys.stderr)
        raise SystemExit(1) from error
