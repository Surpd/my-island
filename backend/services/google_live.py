from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urljoin, quote
from urllib.request import Request, urlopen

from backend.services.google_contract import GoogleIntegrationConfig
from backend.database import Database

try:
    from cryptography.fernet import Fernet, InvalidToken
except ImportError:  # pragma: no cover - dependency installation error is reported when DB storage is used
    Fernet = None  # type: ignore[assignment,misc]
    InvalidToken = Exception  # type: ignore[assignment,misc]


class GoogleLiveError(RuntimeError):
    pass


class GoogleApiError(GoogleLiveError):
    def __init__(self, status: int, body: Any) -> None:
        self.status = status
        self.body = body
        error = body.get("error") if isinstance(body, dict) else None
        self.error_code = error if isinstance(error, str) else None
        self.reason = None
        if isinstance(error, dict):
            errors = error.get("errors") or []
            self.reason = next((item.get("reason") for item in errors if isinstance(item, dict) and item.get("reason")), None)
        if self.error_code == "invalid_grant":
            message = "Google authorization expired or was revoked; reconnect Google integration"
        elif self.reason == "insufficientPermissions":
            message = "Google access is missing required permissions"
        else:
            message = f"Google API request failed ({status})"
        super().__init__(message)


def _decode_json(response: Any) -> dict[str, Any]:
    try:
        payload = json.loads(response.read().decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise GoogleLiveError("Google returned a non-JSON response") from error
    if not isinstance(payload, dict):
        raise GoogleLiveError("Google returned an unexpected response")
    return payload


def _request_once(request: Request) -> dict[str, Any]:
    try:
        with urlopen(request, timeout=30) as response:
            return _decode_json(response)
    except HTTPError as error:
        try:
            raw_body = error.read().decode("utf-8")
            payload = json.loads(raw_body)
            body = payload if isinstance(payload, dict) else raw_body
            reason = payload.get("error", "unknown_error") if isinstance(payload, dict) else "unknown_error"
        except (UnicodeDecodeError, json.JSONDecodeError):
            body = "non_json_error_body"
            reason = "http_error"
        raise GoogleApiError(error.code, body) from error
    except URLError as error:
        raise GoogleLiveError("Google request could not be reached") from error


def _request_json(request: Request) -> dict[str, Any]:
    # Only reads are retryable here. Export writes keep their existing
    # readback/idempotency logic after ambiguous transport failures.
    for attempt in range(4):
        try:
            return _request_once(request)
        except GoogleApiError as error:
            if request.get_method() != "GET" or error.status not in {429, 500, 502, 503, 504} or attempt == 3:
                raise
        except GoogleLiveError:
            if request.get_method() != "GET" or attempt == 3:
                raise
        time.sleep(2 ** attempt)
    raise GoogleLiveError("Google request retry limit reached")


class GoogleTokenStore:
    """Google token storage for local tooling and encrypted production persistence."""

    def __init__(self, path: str | Path = "data/google-oauth-token.json", *, database: Database | None = None, encryption_key: str = "", credential_key: str = "primary") -> None:
        if credential_key not in {"primary", "classroom"}:
            raise ValueError("Unknown Google credential key")
        self.path = Path(path) if credential_key == "primary" else Path(path).with_name("google-classroom-oauth-token.json")
        self.database = database
        self.encryption_key = encryption_key
        self.credential_key = credential_key

    def _fernet(self):
        if not self.encryption_key:
            raise GoogleLiveError("Google token encryption is not configured")
        if Fernet is None:
            raise GoogleLiveError("Google token encryption dependency is unavailable")
        try:
            return Fernet(self.encryption_key.encode("ascii"))
        except (ValueError, UnicodeEncodeError) as error:
            raise GoogleLiveError("Google token encryption key is invalid") from error

    def load(self) -> dict[str, Any] | None:
        if self.database:
            stored = (self.database.get_classroom_oauth_credential() if self.credential_key == "classroom"
                      else self.database.get_google_oauth_credential())
            if stored:
                try:
                    payload = json.loads(self._fernet().decrypt(str(stored["token_ciphertext"]).encode("ascii")).decode("utf-8"))
                except (InvalidToken, UnicodeDecodeError, json.JSONDecodeError, KeyError, ValueError) as error:
                    raise GoogleLiveError("Stored Google token could not be decrypted") from error
                if not isinstance(payload, dict) or not payload.get("refresh_token") and not payload.get("access_token"):
                    raise GoogleLiveError("Stored Google token has an invalid shape")
                payload.setdefault("scope", stored.get("granted_scopes") or "")
                payload["google_account_email"] = stored.get("account_email") or ""
                return payload
            # A configured refresh token is an explicit one-time bootstrap path.
            # Do not consult Render's ephemeral filesystem when Postgres is the store.
            refresh_token_value = os.getenv("GOOGLE_CLASSROOM_OAUTH_REFRESH_TOKEN") if self.credential_key == "classroom" else os.getenv("GOOGLE_OAUTH_REFRESH_TOKEN")
            if refresh_token_value:
                scope_name = "GOOGLE_CLASSROOM_OAUTH_GRANTED_SCOPES" if self.credential_key == "classroom" else "GOOGLE_OAUTH_GRANTED_SCOPES"
                return {"refresh_token": refresh_token_value, "scope": os.getenv(scope_name, "")}
            return None
        if not self.path.exists():
            refresh_token_value = os.getenv("GOOGLE_CLASSROOM_OAUTH_REFRESH_TOKEN") if self.credential_key == "classroom" else os.getenv("GOOGLE_OAUTH_REFRESH_TOKEN")
            if refresh_token_value:
                scope_name = "GOOGLE_CLASSROOM_OAUTH_GRANTED_SCOPES" if self.credential_key == "classroom" else "GOOGLE_OAUTH_GRANTED_SCOPES"
                return {"refresh_token": refresh_token_value, "scope": os.getenv(scope_name, "")}
            return None
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
            raise GoogleLiveError("Stored Google token file is unreadable") from error
        if not isinstance(payload, dict) or not payload.get("refresh_token") and not payload.get("access_token"):
            raise GoogleLiveError("Stored Google token file has an invalid shape")
        return payload

    def save(self, token: dict[str, Any], *, updated_by: Any = None, account_email: str | None = None) -> None:
        if self.database:
            ciphertext = self._fernet().encrypt(json.dumps(token, sort_keys=True).encode("utf-8")).decode("ascii")
            previous = (self.database.get_classroom_oauth_credential() if self.credential_key == "classroom"
                        else self.database.get_google_oauth_credential()) or {}
            scopes = str(token.get("scope") or previous.get("granted_scopes") or "")
            email = str(account_email or token.get("google_account_email") or previous.get("account_email") or "")
            if not email:
                raise GoogleLiveError("Google account email is required to save the token")
            if self.credential_key == "classroom":
                self.database.save_classroom_oauth_credential(ciphertext, email, scopes, updated_by)
            else:
                self.database.save_google_oauth_credential(ciphertext, email, scopes, updated_by)
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.path.with_suffix(".tmp")
        temporary.write_text(json.dumps(token, indent=2, sort_keys=True), encoding="utf-8")
        try:
            os.chmod(temporary, 0o600)
        except OSError:
            pass
        os.replace(temporary, self.path)

    def has_refresh_token(self) -> bool:
        if self.database:
            stored = (self.database.get_classroom_oauth_credential() if self.credential_key == "classroom"
                      else self.database.get_google_oauth_credential())
            return bool(stored and stored.get("token_ciphertext"))
        token = self.load()
        return bool(token and token.get("refresh_token"))


def exchange_code(config: GoogleIntegrationConfig, code: str) -> dict[str, Any]:
    if not config.client_id or not config.client_secret or not config.redirect_uri:
        raise GoogleLiveError("Google OAuth client configuration is incomplete")
    request = Request(
        "https://oauth2.googleapis.com/token",
        data=urlencode({
            "code": code,
            "client_id": config.client_id,
            "client_secret": config.client_secret,
            "redirect_uri": config.redirect_uri,
            "grant_type": "authorization_code",
        }).encode("utf-8"),
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    token = _request_json(request)
    if not token.get("access_token"):
        raise GoogleLiveError("Google token response did not contain an access token")
    token["expires_at"] = int(time.time()) + int(token.get("expires_in", 3600))
    return token


def refresh_token(config: GoogleIntegrationConfig, token: dict[str, Any]) -> dict[str, Any]:
    if not config.client_id or not config.client_secret or not token.get("refresh_token"):
        raise GoogleLiveError("Google refresh token or client configuration is missing")
    request = Request(
        "https://oauth2.googleapis.com/token",
        data=urlencode({
            "client_id": config.client_id,
            "client_secret": config.client_secret,
            "refresh_token": token["refresh_token"],
            "grant_type": "refresh_token",
        }).encode("utf-8"),
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
    )
    refreshed = _request_json(request)
    if not refreshed.get("access_token"):
        raise GoogleLiveError("Google refresh response did not contain an access token")
    refreshed.setdefault("refresh_token", token["refresh_token"])
    refreshed.setdefault("scope", token.get("scope", ""))
    refreshed["expires_at"] = int(time.time()) + int(refreshed.get("expires_in", 3600))
    return refreshed


class GoogleLiveClient:
    def __init__(self, config: GoogleIntegrationConfig, token: dict[str, Any], store: GoogleTokenStore) -> None:
        self.config = config
        self.token = token
        self.store = store

    def _access_token(self) -> str:
        if int(self.token.get("expires_at", 0)) <= int(time.time()) + 60:
            self.token = refresh_token(self.config, self.token)
            # A one-time environment bootstrap may not have an account identity
            # until userinfo is fetched. Save after that check instead.
            if self.token.get("google_account_email"):
                self.store.save(self.token)
        access_token = self.token.get("access_token")
        if not access_token:
            raise GoogleLiveError("Google access token is missing")
        return str(access_token)

    def refresh_access_token(self, allowed_email: str | None = None) -> dict[str, Any]:
        """Force a real refresh-token grant and persist the resulting credentials."""
        self.token = refresh_token(self.config, self.token)
        profile = self.userinfo()
        account = str(profile.get("email") or "").strip().casefold()
        expected = str(allowed_email or "").strip().casefold()
        if expected and account != expected:
            raise GoogleLiveError(f"Подключите аккаунт {expected}")
        self.store.save(self.token, account_email=account)
        return profile

    def get(self, base_url: str, path: str = "", params: dict[str, str | list[str]] | None = None) -> dict[str, Any]:
        url = urljoin(base_url, path)
        if params:
            url = f"{url}?{urlencode(params, doseq=True)}"
        return _request_json(Request(url, headers={"Authorization": f"Bearer {self._access_token()}"}))

    def userinfo(self) -> dict[str, Any]:
        profile = self.get("https://openidconnect.googleapis.com/", "v1/userinfo")
        email = str(profile.get("email") or "").strip().casefold()
        if email:
            self.token["google_account_email"] = email
        return profile

    def create_spreadsheet(self, spreadsheet: dict[str, Any]) -> dict[str, Any]:
        return _request_json(Request(
            "https://sheets.googleapis.com/v4/spreadsheets?fields=spreadsheetId",
            data=json.dumps(spreadsheet, ensure_ascii=False).encode("utf-8"),
            headers={"Authorization": f"Bearer {self._access_token()}", "Content-Type": "application/json"},
            method="POST"))

    def batch_update_spreadsheet(self, spreadsheet_id: str, requests: list[dict[str, Any]]) -> dict[str, Any]:
        # Export target validation belongs to the publishing service. Credentials
        # are never returned to the browser or embedded in generated requests.
        return _request_json(Request(
            f"https://sheets.googleapis.com/v4/spreadsheets/{quote(spreadsheet_id, safe='')}:batchUpdate",
            data=json.dumps({"requests": requests}).encode("utf-8"),
            headers={"Authorization": f"Bearer {self._access_token()}", "Content-Type": "application/json"},
            method="POST"))

    def spreadsheet(self, spreadsheet_id: str) -> dict[str, Any]:
        return self.get(
            "https://sheets.googleapis.com/",
            f"v4/spreadsheets/{quote(spreadsheet_id, safe='')}",
            {"fields": "spreadsheetId,properties.title,sheets(properties,merges)"},
        )

    def weekly_spreadsheet(self, spreadsheet_id: str) -> dict[str, Any]:
        return self.get("https://sheets.googleapis.com/", f"v4/spreadsheets/{quote(spreadsheet_id, safe='')}",
                        {"fields": "spreadsheetId,sheets(properties(sheetId,title,gridProperties)),namedRanges"})

    def sheet_grid_range(self, spreadsheet_id: str, title: str, a1_range: str = "A1:V200") -> dict[str, Any]:
        escaped = title.replace("'", "''")
        return self.get(
            "https://sheets.googleapis.com/", f"v4/spreadsheets/{quote(spreadsheet_id, safe='')}",
            {
                "includeGridData": "true",
                "ranges": f"'{escaped}'!{a1_range}",
                "fields": (
                    "spreadsheetId,properties.title,"
                    "sheets(properties(sheetId,title,hidden),merges,"
                    "data(startRow,startColumn,rowData(values("
                    "formattedValue,userEnteredValue,effectiveValue,note,"
                    "userEnteredFormat,effectiveFormat))))"
                ),
            },
        )

    def sheet_values(self, spreadsheet_id: str, range_name: str, *, value_render_option: str | None = None) -> list[list[Any]]:
        values = self.sheet_values_many(spreadsheet_id, [range_name], **({"value_render_option": value_render_option} if value_render_option else {}))
        return values[0] if values else []

    def sheet_values_many(self, spreadsheet_id: str, range_names: list[str], *, value_render_option: str | None = None) -> list[list[list[Any]]]:
        payload = self.get(
            "https://sheets.googleapis.com/",
            f"v4/spreadsheets/{quote(spreadsheet_id, safe='')}/values:batchGet",
            {"majorDimension": "ROWS", "ranges": range_names, **({"valueRenderOption": value_render_option} if value_render_option else {})},
        )
        value_ranges = payload.get("valueRanges") or []
        result: list[list[list[str]]] = []
        for value_range in value_ranges:
            values = value_range.get("values") or []
            result.append(values if isinstance(values, list) else [])
        return result

    def classroom_courses_for_teacher(self) -> list[dict[str, Any]]:
        """Backward-compatible active-course list for older command-line tools."""
        return self.classroom_courses(course_states=("ACTIVE",), teacher_id="me")

    def classroom_courses(self, *, course_states: tuple[str, ...] = ("ACTIVE", "ARCHIVED", "PROVISIONED", "DECLINED", "SUSPENDED"), teacher_id: str | None = "me") -> list[dict[str, Any]]:
        """List all accessible courses, following every Classroom API page."""
        courses: list[dict[str, Any]] = []
        page_token: str | None = None
        while True:
            params: dict[str, str | list[str]] = {"pageSize": "100", "courseStates": list(course_states)}
            if teacher_id:
                params["teacherId"] = teacher_id
            if page_token:
                params["pageToken"] = page_token
            payload = self.get("https://classroom.googleapis.com/", "v1/courses", params)
            items = payload.get("courses") or []
            courses.extend(item for item in items if isinstance(item, dict))
            page_token = payload.get("nextPageToken")
            if not page_token:
                return courses

    def probe_coursework_read(self, course_id: str) -> None:
        # Use the same endpoint as synchronization, with only one ID requested.
        self.get(
            "https://classroom.googleapis.com/",
            f"v1/courses/{quote(course_id, safe='')}/courseWork",
            {"pageSize": "1", "fields": "courseWork(id)"},
        )

    def coursework(self, course_id: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        page_token: str | None = None
        while True:
            params: dict[str, str] = {"pageSize": "100"}
            if page_token:
                params["pageToken"] = page_token
            payload = self.get("https://classroom.googleapis.com/", f"v1/courses/{quote(course_id, safe='')}/courseWork", params)
            items.extend(item for item in (payload.get("courseWork") or []) if isinstance(item, dict))
            page_token = payload.get("nextPageToken")
            if not page_token:
                return items
    def student_submissions(self, course_id: str, coursework_id: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        page_token: str | None = None
        while True:
            params: dict[str, str] = {"pageSize": "100", "userId": "all"}
            if page_token:
                params["pageToken"] = page_token
            payload = self.get("https://classroom.googleapis.com/", f"v1/courses/{quote(course_id, safe='')}/courseWork/{quote(coursework_id, safe='')}/studentSubmissions", params)
            items.extend(item for item in (payload.get("studentSubmissions") or []) if isinstance(item, dict))
            page_token = payload.get("nextPageToken")
            if not page_token:
                return items

    def coursework_materials(self, course_id: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        page_token: str | None = None
        while True:
            params: dict[str, str] = {"pageSize": "100"}
            if page_token:
                params["pageToken"] = page_token
            payload = self.get("https://classroom.googleapis.com/", f"v1/courses/{quote(course_id, safe='')}/courseWorkMaterials", params)
            items.extend(item for item in (payload.get("courseWorkMaterial") or []) if isinstance(item, dict))
            page_token = payload.get("nextPageToken")
            if not page_token:
                return items


def load_google_client(
    config: GoogleIntegrationConfig,
    store: GoogleTokenStore,
    allowed_email: str | None = None,
) -> tuple[GoogleLiveClient, str]:
    """Load the shared server credential, verify its identity, and bootstrap DB storage."""
    token = store.load()
    if not token or not token.get("refresh_token"):
        raise GoogleLiveError("Stored Google refresh token is required")
    client = GoogleLiveClient(config, token, store)
    account = str(client.userinfo().get("email") or "").strip().casefold()
    expected = str(allowed_email or "").strip().casefold()
    if not account:
        raise GoogleLiveError("Google userinfo did not return an email")
    if expected and account != expected:
        raise GoogleLiveError(f"Подключите аккаунт {expected}")
    if store.database:
        credential = (store.database.get_classroom_oauth_credential()
                      if store.credential_key == "classroom" else store.database.get_google_oauth_credential())
        if not credential:
            store.save(client.token, account_email=account)
    return client, account
