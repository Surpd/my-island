"""Read-only Classroom capability checks and safe provider diagnostics."""

from backend.services.google_live import GoogleApiError, GoogleLiveClient, GoogleLiveError


_PROVIDER_REASONS = {
    "ACCESS_TOKEN_SCOPE_INSUFFICIENT": "insufficient_scope",
    "insufficientPermissions": "insufficient_scope",
    "SERVICE_DISABLED": "api_disabled",
    "accessNotConfigured": "api_disabled",
    "ORG_RESTRICTION_VIOLATION": "organization_policy",
    "DOMAIN_POLICY": "organization_policy",
    "domainPolicy": "organization_policy",
}


def classroom_provider_reason(error: GoogleApiError) -> str:
    payload = error.body.get("error") if isinstance(error.body, dict) else None
    details = payload.get("details") if isinstance(payload, dict) else None
    for detail in details if isinstance(details, list) else ():
        if isinstance(detail, dict) and detail.get("@type") == "type.googleapis.com/google.rpc.ErrorInfo":
            reason = _PROVIDER_REASONS.get(str(detail.get("reason")))
            if reason:
                return reason
    if reason := _PROVIDER_REASONS.get(str(error.reason)):
        return reason
    if error.error_code == "invalid_grant" or error.status == 401:
        return "authorization_expired"
    if error.status in {403, 404}:
        return "forbidden" if error.status == 403 else "not_found"
    return "provider_error"


class ClassroomReadError(GoogleLiveError):
    def __init__(self, operation: str, reason: str, google_http_status: int | None = None):
        self.operation = operation
        self.reason = reason
        self.google_http_status = google_http_status
        action = {
            "no_active_course": "У школьного аккаунта нет доступных активных курсов. Проверьте, что он преподаватель хотя бы в одном активном курсе, и подключите Classroom снова.",
            "insufficient_scope": "Google отклонил запрос из-за недостаточного разрешения. Проверьте, что школьному аккаунту разрешено предоставить My Island доступ на чтение заданий и курсов.",
            "api_disabled": "Google сообщает, что Classroom API недоступен для этого проекта. Попросите администратора Google Cloud проверить, включён ли Classroom API.",
            "organization_policy": "Доступ заблокирован политикой Google Workspace. Попросите администратора Workspace проверить доступ приложения к Classroom.",
            "authorization_expired": "Google отклонил авторизацию. Начните подключение заново под школьным аккаунтом.",
            "forbidden": "Google запретил чтение. Проверьте, что школьный аккаунт является преподавателем в активном курсе и имеет доступ к заданиям.",
            "not_found": "Google не нашёл доступный курс. Проверьте, что курс активен и открыт школьному аккаунту.",
            "provider_error": "Google не завершил проверку. Повторите подключение позже. Если ошибка повторится, передайте её администратору My Island.",
        }[reason]
        status = f", HTTP {google_http_status}" if google_http_status is not None else ""
        super().__init__(f"Проверка Classroom ({operation}{status}). {action}")

    def audit_details(self) -> dict:
        return {"operation": self.operation, "reason_code": self.reason, "google_http_status": self.google_http_status}


def verify_classroom_coursework_read(client: GoogleLiveClient) -> None:
    try:
        courses = client.classroom_courses_for_teacher()
    except GoogleApiError as error:
        raise ClassroomReadError("courses.list", classroom_provider_reason(error), error.status) from error
    except GoogleLiveError as error:
        raise ClassroomReadError("courses.list", "provider_error") from error

    last_error = None
    for course in courses:
        course_id = str(course.get("id") or "")
        if not course_id:
            continue
        try:
            client.probe_coursework_read(course_id)
            return
        except GoogleApiError as error:
            reason = classroom_provider_reason(error)
            last_error = ClassroomReadError("courses.courseWork.list", reason, error.status)
            if reason not in {"forbidden", "not_found"}:
                raise last_error from error
        except GoogleLiveError as error:
            raise ClassroomReadError("courses.courseWork.list", "provider_error") from error
    if last_error is not None:
        raise last_error
    raise ClassroomReadError("courses.list", "no_active_course")
