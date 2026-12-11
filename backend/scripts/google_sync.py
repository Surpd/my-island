from __future__ import annotations

import argparse
import json
import sys

from backend.config import get_settings
from backend.database import Database
from backend.services.google_live import GoogleLiveError, GoogleTokenStore, load_google_client
from backend.services.google_oauth import google_config
from backend.services.google_sync_service import refresh_classroom


def run(write: bool) -> int:
    settings = get_settings()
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
    try:
        args = parser.parse_args()
        raise SystemExit(run(args.write))
    except (GoogleLiveError, ValueError, RuntimeError) as error:
        print(f"Google sync blocked: {error}", file=sys.stderr)
        raise SystemExit(1) from error
