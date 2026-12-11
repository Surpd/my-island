"""Server-only Sheets credentials, independent of the Classroom token store."""
from functools import lru_cache
from threading import RLock
from typing import Any
from urllib.parse import quote

from backend.services.google_contract import SHEETS_READ_SCOPE, SHEETS_WRITE_SCOPE
from backend.services.google_live import GoogleLiveClient, GoogleLiveError, GoogleTokenStore, load_google_client
from backend.services.google_oauth import google_config

DRIVE_METADATA_READ_SCOPE = "https://www.googleapis.com/auth/drive.metadata.readonly"
SERVICE_ACCOUNT = "my-island-sheets@my-island-507717.iam.gserviceaccount.com"


class ServiceAccountSheetsClient(GoogleLiveClient):
    def __init__(self, path: str, write: bool = False, *, check_drive_acl: bool = False):
        from google.oauth2.service_account import Credentials
        try:
            scopes = [SHEETS_WRITE_SCOPE if write else SHEETS_READ_SCOPE]
            if check_drive_acl:
                scopes.append(DRIVE_METADATA_READ_SCOPE)
            self.credentials = Credentials.from_service_account_file(path, scopes=scopes)
            if self.credentials.service_account_email != SERVICE_ACCOUNT or self.credentials.project_id != "my-island-507717":
                raise ValueError("Unexpected service account")
        except Exception:
            raise GoogleLiveError("Sheets service account file is unavailable or invalid") from None
        self.lock = RLock()
        self.check_drive_acl = check_drive_acl

    def _access_token(self) -> str:
        from google.auth.transport.requests import Request
        try:
            with self.lock:
                if not self.credentials.valid:
                    self.credentials.refresh(Request())
                return str(self.credentials.token)
        except Exception:
            raise GoogleLiveError("Sheets service account token refresh failed") from None

    def get(self, base_url: str, path: str = "", params: dict | None = None) -> dict:
        if base_url != "https://sheets.googleapis.com/":
            raise GoogleLiveError("Sheets credentials cannot be used for other Google services")
        return super().get(base_url, path, params)

    def drive_permissions(self, spreadsheet_id: str) -> dict:
        if not self.check_drive_acl:
            raise GoogleLiveError("Drive permission checks are disabled for these credentials")
        return super().get(
            "https://www.googleapis.com/",
            f"drive/v3/files/{quote(spreadsheet_id, safe='')}/permissions",
            {
                "fields": "nextPageToken,permissions(type,role,emailAddress,deleted,pendingOwner,view)",
                "includePermissionsForView": "published",
                "pageSize": "100",
            },
        )


@lru_cache(maxsize=2)
def _export_client(path: str) -> ServiceAccountSheetsClient:
    return ServiceAccountSheetsClient(path, write=True, check_drive_acl=True)


def structure_export_client(settings: Any) -> ServiceAccountSheetsClient:
    if settings.local_test_mode or settings.google_sheets_auth_mode != "service_account":
        raise GoogleLiveError("School structure export requires the Sheets service account")
    return _export_client(settings.google_sheets_service_account_file)


@lru_cache(maxsize=4)
def _service_client(path: str, write: bool) -> ServiceAccountSheetsClient:
    return ServiceAccountSheetsClient(path, write)


def sheets_client(settings: Any, database: Any = None, *, write: bool = False) -> tuple[GoogleLiveClient, str]:
    mode = getattr(settings, "google_sheets_auth_mode", "oauth")
    if mode == "service_account":
        if settings.local_test_mode:
            raise GoogleLiveError("Real Sheets credentials are disabled in local test mode")
        client = _service_client(settings.google_sheets_service_account_file, write)
        return client, SERVICE_ACCOUNT
    if mode != "oauth":
        raise GoogleLiveError("Unsupported GOOGLE_SHEETS_AUTH_MODE")
    store = GoogleTokenStore(database=database, encryption_key=settings.google_oauth_token_encryption_key)
    return load_google_client(google_config(settings), store, settings.google_oauth_allowed_email)
