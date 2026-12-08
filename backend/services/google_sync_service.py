from __future__ import annotations

from backend.services.google_sheets_auth import sheets_client

import hashlib
import json
import logging
from typing import Any
from collections import Counter

from backend.services.directory_revisions import directory_import_connection
from backend.config import Settings
from backend.database import Database
from backend.services.google_classroom_sync import ROSTER_METADATA, normalize_course, sync_classroom_course
from backend.services.classroom_accounts import save_classroom_roster
from backend.services.classroom_oauth_access import classroom_provider_reason
from backend.services.classroom_roster import read_roster, roster_refresh_due
from backend.services.google_live import GoogleApiError, GoogleLiveClient, GoogleLiveError, GoogleTokenStore, load_google_client
from backend.services.google_oauth import google_config
from backend.services.journal_group_labels import JournalGroupLabelConflict
from backend.services.journal_diagnostics import JournalImportDiagnostic
from backend.services.journal_import import (classify_journal_values,
                                             parse_journal_values, subject_period_from_title, sync_journal_values)
from backend.services.journal_source_settings import load_source_settings, select_sync_tabs, source_mode
from backend.services.teacher_directory import SHEET_NAME, sync_teacher_directory
from backend.services.teacher_directory_reconciliation import MANUAL_ASSIGNMENT_SOURCES, SHEET_NAME as STRUCTURED_TEACHER_SHEET, TeacherReconciliationPlan, build_teacher_reconciliation_plan, render_teacher_reconciliation_report


CURRENT_JOURNAL_FOLDER_ID = "1u7LS5hjyiTRe4fgUoEqRB4T9c02Nq18L"
CURRENT_JOURNAL_SPREADSHEETS = {
    5: "18XFQhqvY2AFoKsX462802oNCkMc9Vvqaxosl3fLRiLc",
    6: "1I4agtpIiIokYiIrwsrpyiH4tVFMwyr4-DpdM0upcvHg",
    7: "15Kp7nXeEVpFxvDgapWCJ6MKgM75jbzePGE_S20QoTdY",
    8: "1IbjJQSh-ReldpKuP0o55o8PhixydWS09obSfmHlA--8",
    9: "1RaT1O-qNnbc3WnQs2Fhikcu03mPLl6JpatqhqBU5a8I",
    10: "1fkljnYY4WHNRVkDeQHIqFeKGLAE4kqh-TT33Wb8TRgk",
    11: "1q4zVwRwQObfgvpdg2WntKfdFAnDSW8hn7-2Ar_uutco",
}


def _resolve_sheet_title(titles: list[str], requested: str) -> str | None:
    normalized = requested.strip().casefold()
    return next((title for title in titles if title.strip().casefold() == normalized), None)


def _client(settings: Settings, database: Database | None = None) -> tuple[GoogleLiveClient, str]:
    return sheets_client(settings, database)


class TeacherDirectoryApplyBlocked(RuntimeError):
    """The authoritative teacher source is not safe to apply yet."""


class JournalImportBusy(GoogleLiveError):
    """A validated selection cannot claim the existing workbook run."""


class JournalSourceExcluded(ValueError):
    """The requested tab was explicitly excluded from journal imports."""


def _structured_teacher_source(settings: Settings, database: Database | None = None) -> tuple[str, str, str, list[list[str]]]:
    client, _ = _client(settings, database)
    spreadsheet_id = settings.google_sheets_spreadsheet_id or ""
    metadata = client.spreadsheet(spreadsheet_id)
    title = str((metadata.get("properties") or {}).get("title", ""))
    tabs = [str((sheet.get("properties") or {}).get("title", "")) for sheet in metadata.get("sheets") or []]
    sheet_title = _resolve_sheet_title(tabs, STRUCTURED_TEACHER_SHEET)
    if not sheet_title:
        raise GoogleLiveError(f"Teacher directory tab {STRUCTURED_TEACHER_SHEET} was not found in {title}")
    escaped_title = sheet_title.replace("'", "''")
    values = client.sheet_values(spreadsheet_id, f"'{escaped_title}'!A:F")
    return spreadsheet_id, title, sheet_title, values


def _audit_in_transaction(database: Database, connection: Any, action: str, entity_type: str, details: Any) -> None:
    database.execute(
        connection,
        "INSERT INTO audit_log(actor_user_id, action, entity_type, details) VALUES (?, ?, ?, ?)",
        (None, action, entity_type, json.dumps(details, ensure_ascii=False, sort_keys=True, default=str)),
    )


def _ensure_literature_11_base(database: Database, connection: Any) -> dict[str, Any]:
    """Create the confirmed Literature 11 Base audience without guessing a roster."""
    groups = database.execute(
        connection,
        """SELECT id, name, display_name, group_type, subject, base_class_name, subject_subgroup,
                  exam_track, provenance_source, provenance_ref, canonical
             FROM groups WHERE canonical IS TRUE""",
    ).fetchall()
    equivalent = [
        row for row in groups
        if row["group_type"] == "subject_group"
        and row["subject"] == "Литература"
        and row["base_class_name"] == "11"
        and str(row["subject_subgroup"] or "").casefold() in {"база", "base"}
        and not row["exam_track"]
    ]
    if len(equivalent) > 1:
        raise TeacherDirectoryApplyBlocked("Several canonical Literature 11 Base groups exist; automatic apply is blocked")
    if equivalent:
        return {"group": dict(equivalent[0]), "created": False, "memberships_added": 0, "roster_rule": None}

    class_groups = [row for row in groups if row["group_type"] == "class" and row["name"] == "11"]
    ege_groups = [
        row for row in groups
        if row["group_type"] == "subject_group"
        and row["subject"] == "Литература"
        and row["base_class_name"] == "11"
        and row["exam_track"] == "ЕГЭ"
    ]
    if len(class_groups) != 1 or len(ege_groups) != 1:
        raise TeacherDirectoryApplyBlocked("Literature 11 Base roster cannot be derived: canonical class/EGE audience is not unique")
    class_group, ege_group = class_groups[0], ege_groups[0]
    class_members = database.execute(
        connection,
        """SELECT identity_id, source_ref FROM memberships
           WHERE group_id = ? AND member_role = 'student' AND active IS TRUE""",
        (class_group["id"],),
    ).fetchall()
    ege_members = database.execute(
        connection,
        """SELECT identity_id FROM memberships
           WHERE group_id = ? AND member_role = 'student' AND active IS TRUE""",
        (ege_group["id"],),
    ).fetchall()
    class_ids = {str(row["identity_id"]) for row in class_members}
    ege_ids = {str(row["identity_id"]) for row in ege_members}
    if not class_ids or not ege_ids or not ege_ids.issubset(class_ids):
        raise TeacherDirectoryApplyBlocked("Literature 11 Base roster cannot be derived: EGE students are not a subset of class 11")
    base_members = [row for row in class_members if str(row["identity_id"]) not in ege_ids]
    if not base_members:
        raise TeacherDirectoryApplyBlocked("Literature 11 Base roster would be empty")

    group = database.execute(
        connection,
        """INSERT INTO groups(name, group_type, display_name, subject, base_class_name, subject_subgroup,
                              provenance_source, provenance_ref, canonical)
           VALUES (?, 'subject_group', ?, ?, ?, ?, ?, ?, TRUE)
           ON CONFLICT(name, group_type) DO UPDATE SET name = excluded.name
           RETURNING *""",
        (
            "instructional:литература:11:база",
            "Литература · 11 класс · База",
            "Литература",
            "11",
            "База",
            "google_sheet",
            "списки групп 26-27!R50; derived=11-minus-literature-ege",
        ),
    ).fetchone()
    membership_source_ref = "списки групп 26-27!R50; derived=11-minus-literature-ege"
    for member in base_members:
        database.execute(
            connection,
            """INSERT INTO memberships(group_id, identity_id, member_role, source, source_ref, active)
               VALUES (?, ?, 'student', 'official_import', ?, TRUE)
               ON CONFLICT(group_id, identity_id, member_role, source, source_ref)
               DO UPDATE SET active = TRUE""",
            (group["id"], member["identity_id"], membership_source_ref),
        )
    _audit_in_transaction(
        database,
        connection,
        "teacher_directory.group_created",
        "group",
        {"group_id": group["id"], "group_name": group["name"], "roster_rule": "Grade 11 class minus Literature EGE", "memberships_added": len(base_members), "source_ref": membership_source_ref},
    )
    return {"group": dict(group), "created": True, "memberships_added": len(base_members), "roster_rule": "Grade 11 class minus Literature EGE"}


def _reconciliation_inputs(database: Database, connection: Any) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], list[dict[str, Any]], set[str]]:
    teachers = [dict(row) for row in database.execute(connection, "SELECT id, display_name, status FROM identities WHERE kind = 'teacher' AND status = 'active'").fetchall()]
    group_rows = database.execute(connection, "SELECT id, name, group_type, subject, base_class_name, subject_subgroup, exam_track, canonical FROM groups WHERE canonical IS TRUE").fetchall()
    groups = {str(row["name"]): dict(row) for row in group_rows}
    assignment_rows = database.execute(connection, """SELECT ta.id, ta.teacher_identity_id AS teacher_id, i.display_name AS teacher_name,
            ta.group_id, g.name AS group_name, ta.subject, ta.base_class_name, ta.subject_subgroup,
            ta.exam_track, ta.source, ta.source_ref, ta.active, ta.valid_until
        FROM teacher_assignments ta
        JOIN identities i ON i.id = ta.teacher_identity_id
        JOIN groups g ON g.id = ta.group_id
        WHERE ta.active IS TRUE""").fetchall()
    current_assignments = [dict(row) for row in assignment_rows]
    canonical_subjects = {str(row["subject"]) for row in group_rows if row["subject"]}
    canonical_subjects.update(str(row["subject"]) for row in assignment_rows if row["subject"])
    return teachers, groups, current_assignments, canonical_subjects


def refresh_classroom(database: Database, settings: Settings, course_ids: list[str] | None = None, *, discovery_only: bool = False, discover_new: bool = True) -> dict[str, Any]:
    with database.classroom_sync_lock() as available:
        if not available:
            return {"status": "already_running", "discovery": {"discovered": 0}, "items": [], "synced": 0, "failed": 0}
        return _refresh_classroom_locked(database, settings, course_ids, discovery_only, discover_new)


def _refresh_classroom_locked(database: Database, settings: Settings, course_ids: list[str] | None = None, discovery_only: bool = False, discover_new: bool = True) -> dict[str, Any]:
    from datetime import datetime, timezone

    from backend.services.classroom_feed import object_value

    try:
        store = GoogleTokenStore(database=database, encryption_key=settings.google_oauth_token_encryption_key, credential_key="classroom")
        client, teacher_account = load_google_client(google_config(settings), store, settings.google_oauth_allowed_email)
        courses = client.classroom_courses()
    except Exception as error:
        revoked = isinstance(error, GoogleApiError) and error.error_code == "invalid_grant"
        message = ("Авторизация Classroom отозвана или истекла. Переподключите школьный аккаунт."
                   if revoked else "Google Classroom временно недоступен. Сохранены предыдущие снимки.")
        for row in database.list_classroom_courses(enabled_only=True):
            if row["connection_status"] not in {"disconnected", "access_lost", "archived"}:
                database.set_classroom_sync_status(row["id"], "access_lost" if revoked else "error", message)
        database.record_audit_event("classroom_sync.failed", "classroom_sync", {"error": message})
        if isinstance(error, GoogleLiveError):
            raise
        raise GoogleLiveError(message) from error
    prior_rows = database.list_classroom_courses(enabled_only=False)
    prior_source = {str(row["external_course_id"]): object_value(row["raw_source"]) for row in prior_rows}
    requested = {str(item) for item in (course_ids or [])}
    previous_ids = {str(row["external_course_id"]): str(row["id"]) for row in prior_rows}
    previously_enabled = {str(row["external_course_id"]) for row in prior_rows if row["enabled"]}
    discovered_by_id: dict[str, dict[str, Any]] = {}
    roster_errors = roster_updated = 0
    school_google_id = None
    checked_profile = False
    for raw_course in courses:
        external_id = str(raw_course.get("id") or "")
        if not external_id or not str(raw_course.get("name") or "").strip():
            continue
        if not discover_new and external_id not in previously_enabled:
            continue
        previous = prior_source.get(external_id, {})
        cached_fields = {key: previous[key] for key in ROSTER_METADATA if key in previous}
        course = {**raw_course, **cached_fields}
        course_row = database.upsert_discovered_classroom_course(normalize_course(course), teacher_account)
        targeted = not requested or external_id in requested or previous_ids.get(external_id) in requested
        should_refresh_roster = discovery_only or bool(requested) or roster_refresh_due(previous)
        if course.get("courseState", "ACTIVE") == "ACTIVE" and targeted and should_refresh_roster:
            try:
                if not checked_profile:
                    checked_profile = True
                    profile = client.get("https://classroom.googleapis.com/", "v1/userProfiles/me", {"fields": "id"})
                    school_google_id = str(profile.get("id") or "").strip()
                if not school_google_id:
                    raise ValueError("School Classroom profile is unavailable")
                members = read_roster(client, external_id, school_google_id=school_google_id, school_email=teacher_account)
                changes = save_classroom_roster(database, course_row["id"], members)
                checked_at = datetime.now(timezone.utc).isoformat()
                if previous.get("roster_checked_at") and any(
                    change["added"] or change["removed"] for change in changes.values()
                ):
                    course["roster_changes"] = {**changes, "checked_at": checked_at}
                course.update(roster_checked_at=checked_at,
                              roster_catalog_version=1, roster_unavailable=False)
                roster_updated += 1
            except (GoogleLiveError, ValueError, RuntimeError) as error:
                course["roster_unavailable"] = True
                roster_errors += 1
                if isinstance(error, GoogleApiError) and error.status == 404:
                    database.set_classroom_sync_status(course_row["id"], "access_lost", "Roster is no longer available")
                logging.getLogger(__name__).warning("Classroom roster could not be refreshed error_type=%s", type(error).__name__)
            database.upsert_discovered_classroom_course(normalize_course(course), teacher_account)
        discovered_by_id[external_id] = course

    rows = database.list_classroom_courses(enabled_only=True)
    outcomes: list[dict[str, Any]] = []
    for row in rows:
        external_id = str(row["external_course_id"])
        course = discovered_by_id.get(external_id)
        if course is None:
            database.set_classroom_sync_status(row["id"], "access_lost", "Course is no longer available to the school account")
            outcomes.append({"course_id": external_id, "status": "access_lost"})
            continue
        if requested and str(row["id"]) not in requested and external_id not in requested:
            continue
        course_state = str(course.get("courseState") or "ACTIVE")
        if course_state == "ARCHIVED":
            database.set_classroom_sync_status(row["id"], "archived", None)
            outcomes.append({"course_id": external_id, "status": "archived"})
            continue
        if course_state != "ACTIVE":
            status = "access_lost" if course_state in {"DECLINED", "SUSPENDED"} else "discovered"
            if status == "access_lost":
                database.set_classroom_sync_status(row["id"], status, "Course is not active for the school account")
            outcomes.append({"course_id": external_id, "status": status})
            continue
        if discovery_only:
            continue
        try:
            counts = sync_classroom_course(database, client, course, teacher_account=teacher_account)
            database.set_classroom_sync_status(row["id"], "synced", None)
            outcomes.append({"course_id": external_id, "status": "success", "counts": counts})
        except Exception as error:
            # Keep provider payloads out of audit records and return only safe diagnostics.
            retained_reasons = {
                "insufficientPermissions", "rateLimitExceeded", "userRateLimitExceeded",
                "dailyLimitExceeded", "quotaExceeded", "backendError", "accessNotConfigured",
            }
            reason = classroom_provider_reason(error) if isinstance(error, GoogleApiError) else None
            access_lost = reason == "not_found" or (
                reason == "forbidden" and error.reason not in retained_reasons
            )
            status = "access_lost" if access_lost else "error"
            message = ("Course is no longer available to the school account" if access_lost else
                       "Google Classroom rejected the read because the token lacks a required permission" if reason == "insufficient_scope" else
                       "Google Classroom API is disabled for this project" if reason == "api_disabled" else
                       "Google Workspace policy blocked the Classroom read" if reason == "organization_policy" else
                       "Google Classroom authorization expired; reconnect the school account" if reason == "authorization_expired" else
                       "Google temporarily rejected the course read" if isinstance(error, GoogleLiveError) else
                       "Course snapshot could not be updated")
            database.set_classroom_sync_status(row["id"], status, message)
            database.record_audit_event("classroom_sync.failed", "classroom_sync", {"course_id": external_id, "error": message})
            outcomes.append({"course_id": external_id, "status": status, "message": message})

    summary = {"discovery": {"discovered": len(discovered_by_id), "rosters_updated": roster_updated,
                             "roster_errors": roster_errors}, "items": outcomes,
               "synced": sum(item["status"] == "success" for item in outcomes),
               "failed": sum(item["status"] in {"error", "access_lost"} for item in outcomes)}
    database.record_audit_event("classroom_sync.run", "classroom_sync", {key: value for key, value in summary.items() if key != "items"})
    return summary


def refresh_journal(database: Database, settings: Settings, grade: int = 9, subject: str = "Математика", sheet_id: int | str | None = None, *, spreadsheet_id: str | None = None) -> dict[str, Any]:
    target_id = spreadsheet_id or CURRENT_JOURNAL_SPREADSHEETS.get(grade)
    if not target_id:
        raise ValueError("Journal grade must be between 5 and 11")
    with database.journal_workbook_lock("__school_import__") as available:
        if not available:
            raise GoogleLiveError("Сейчас обновляется другой журнал школы. Повторите позже.")
        with database.journal_workbook_lock(target_id) as acquired:
            if not acquired:
                raise GoogleLiveError("Для этой таблицы уже выполняется синхронизация")
            return _refresh_single_journal(database, settings, grade, subject, sheet_id, spreadsheet_id=target_id)


def _refresh_single_journal(database: Database, settings: Settings, grade: int, subject: str, sheet_id: int | str | None, *, spreadsheet_id: str | None = None) -> dict[str, Any]:
    if grade not in CURRENT_JOURNAL_SPREADSHEETS and not spreadsheet_id:
        raise ValueError("Journal grade must be between 5 and 11")
    spreadsheet_id = spreadsheet_id or CURRENT_JOURNAL_SPREADSHEETS[grade]
    source_settings = load_source_settings(database, spreadsheet_id)
    if sheet_id is not None:
        preference = source_settings.get(str(sheet_id))
        mode = source_mode(preference)
        if mode == "deferred":
            return {"spreadsheet_id": spreadsheet_id, "subject": subject, "sheet_id": sheet_id,
                    "status": "deferred", "reason": preference.get("deferred_reason")}
        if mode == "excluded":
            raise JournalSourceExcluded("Эта вкладка исключена из журналов и не может быть обновлена.")
    try:
        client, _ = _client(settings, database)
        metadata = client.spreadsheet(spreadsheet_id)
        title = str((metadata.get("properties") or {}).get("title", f"Журнал {grade} класс"))
        sheets = [sheet.get("properties") or {} for sheet in metadata.get("sheets") or []]
        selected = next((sheet for sheet in sheets if sheet_id is not None and str(sheet.get("sheetId")) == str(sheet_id)), None)
        if sheet_id is None:
            selected = next((sheet for sheet in sheets if str(sheet.get("title", "")).strip().casefold() == subject.strip().casefold()), None)
            if selected is None:
                preference = next((item for item in source_settings.values() if str(item.get("sheet_title", "")).strip().casefold() == subject.strip().casefold()), None)
                if source_mode(preference) == "deferred":
                    return {"spreadsheet_id":spreadsheet_id,"subject":subject,"status":"deferred","reason":preference.get("deferred_reason")}
        sheet_title = str(selected.get("title", "")) if selected else None
        if not selected or not sheet_title:
            raise GoogleLiveError(f"Journal tab {subject} was not found in {title}")
        preference = source_settings.get(str(selected.get("sheetId")))
        mode = source_mode(preference)
        if mode == "deferred":
            return {"spreadsheet_id": spreadsheet_id, "subject": sheet_title, "sheet_id": selected.get("sheetId"), "status": "deferred", "reason": preference.get("deferred_reason")}
        if mode == "excluded":
            raise JournalSourceExcluded("Эта вкладка исключена из журналов и не может быть обновлена.")
        bound_period = preference.get("term_number") if preference else None
        escaped_title = sheet_title.replace("'", "''")
        preference = load_source_settings(database, spreadsheet_id).get(str(selected.get("sheetId")))
        latest_mode = source_mode(preference)
        if latest_mode == "deferred":
            return {"spreadsheet_id":spreadsheet_id,"subject":sheet_title,"sheet_id":selected.get("sheetId"),"status":"deferred","reason":preference.get("deferred_reason")}
        if latest_mode == "excluded":
            raise JournalSourceExcluded("Эта вкладка исключена из журналов и не может быть обновлена.")
        values = client.sheet_values(spreadsheet_id, f"'{escaped_title}'!A:ZZ", value_render_option="UNFORMATTED_VALUE")
        auxiliary = classify_journal_values(values, sheet_title=sheet_title)
        if auxiliary:
            database.record_journal_classification(spreadsheet_id, title, grade, sheet_title, selected.get("sheetId"), auxiliary["kind"], auxiliary["reason"])
            return {"spreadsheet_id": spreadsheet_id, "subject": sheet_title, "status": "skipped", "classification": auxiliary["kind"], "reason": auxiliary["reason"]}
        counts = sync_journal_values(
            database,
            values,
            spreadsheet_id=spreadsheet_id,
            spreadsheet_title=title,
            grade=grade,
            subject=sheet_title.strip(),
            sheet_title=sheet_title,
            sheet_id=selected.get("sheetId"),
            expected_term=bound_period,
        )
    except JournalSourceExcluded:
        raise
    except (GoogleLiveError, ValueError, RuntimeError) as error:
        diagnostic = _journal_error_diagnostic(error)
        if diagnostic["code"] != "period_conflict":
            database.record_journal_failure(spreadsheet_id, subject, diagnostic["message"], code=diagnostic["code"], details=diagnostic["details"], sheet_id=sheet_id)
        database.record_journal_source_sync_result(spreadsheet_id,sheet_id,subject,trigger_kind="manual",status="error",
            error_code=diagnostic["code"],error_details=diagnostic["details"])
        database.record_audit_event("journal_sync.failed", "journal_sync", {"grade": grade, "subject": subject, "error_code": diagnostic["code"]})
        raise
    database.record_audit_event("journal_sync.success", "journal_sync", {"grade": grade, "spreadsheet_id": spreadsheet_id, "subject": sheet_title, **counts})
    database.record_journal_source_sync_result(spreadsheet_id,selected.get("sheetId"),sheet_title,trigger_kind="manual",status="success",counts=counts)
    return {"spreadsheet_id": spreadsheet_id, "spreadsheet_title": title, "grade": grade, "subject": sheet_title, "sheet_id": selected.get("sheetId"), "counts": counts}


def refresh_grade_journal(database: Database, settings: Settings, grade: int = 9, *, spreadsheet_id: str | None = None, trigger_kind: str = "manual", run_id: Any | None = None, term_number: int | None = None, dry_run: bool = False,
                          selected_sheet_ids: list[str] | None = None, preflight_token: str | None = None) -> dict[str, Any]:
    if grade not in CURRENT_JOURNAL_SPREADSHEETS and not spreadsheet_id:
        raise ValueError("Для этого класса не задан источник журнала")
    target_id = spreadsheet_id or CURRENT_JOURNAL_SPREADSHEETS[grade]
    with database.journal_workbook_lock("__school_import__") as available:
        if not available:
            raise GoogleLiveError("Сейчас обновляется другой журнал школы. Повторите позже.")
        with database.journal_workbook_lock(target_id) as acquired:
            if not acquired:
                raise GoogleLiveError("Для этой таблицы уже выполняется синхронизация")
            return _refresh_grade_journal_locked(database, settings, grade, target_id, trigger_kind=trigger_kind, run_id=run_id, term_number=term_number, dry_run=dry_run,
                                                 selected_sheet_ids=selected_sheet_ids, preflight_token=preflight_token)


def _refresh_grade_journal_locked(database: Database, settings: Settings, grade: int, target_id: str, *, trigger_kind: str, run_id: Any | None, term_number: int | None, dry_run: bool,
                                  selected_sheet_ids: list[str] | None, preflight_token: str | None) -> dict[str, Any]:
    """Import every gradebook tab in one connected workbook using stable Google tab IDs."""
    from backend.services.journal_periods import valid_journal_period
    if not valid_journal_period(grade, term_number):
        raise ValueError(f"Для {grade} класса выбран недоступный учебный период.")
    client, _ = _client(settings, database)
    metadata = client.spreadsheet(target_id)
    title = str((metadata.get("properties") or {}).get("title", f"Журнал {grade} класс"))
    tabs = [sheet.get("properties") or {} for sheet in metadata.get("sheets") or []]
    if not tabs:
        raise GoogleLiveError(f"В источнике {title} нет вкладок")
    outcomes = []
    valid_tabs = [tab for tab in tabs if str(tab.get("title", "")).strip() and tab.get("sheetId") is not None]
    if term_number is not None:
        return _refresh_scoped_journal(database, client, grade, target_id, title, valid_tabs,
                                       term_number=term_number, dry_run=dry_run, run_id=run_id,
                                       selected_sheet_ids=selected_sheet_ids, preflight_token=preflight_token,
                                       trigger_kind=trigger_kind)
    journal_scope = database.journal_import_scope(target_id, grade)
    source_by_sheet_id = {str(row["sheet_id"]): row for row in journal_scope["sources"]
                          if row["sheet_id"] is not None}
    scheduled_ids = None
    if trigger_kind == "scheduled":
        current_term = journal_scope["current_term"]
        by_id = source_by_sheet_id
        # An hourly job cannot approve a recognized prefix by itself. Both the
        # book's current-term setting and this existing tab's opt-in must agree.
        scheduled_ids = {str(tab["sheetId"]) for tab in valid_tabs if (
            (row := by_id.get(str(tab["sheetId"]))) and row["grade"] == grade and
            row["academic_year"] == "2026/27" and row["term_number"] == current_term and
            row.get("period_status") != "unassigned" and
            subject_period_from_title(tab["title"])[1] in (None, current_term)
        )}
    if trigger_kind != "scheduled" and term_number is None and not dry_run:
        previously_connected = {str(row["sheet_id"]) for row in journal_scope["sources"]
                                 if row["last_synced_at"] is not None and row["period_status"] != "unassigned"}
        valid_tabs = [tab for tab in valid_tabs if subject_period_from_title(tab["title"])[1] in (None, 1)
                      or str(tab["sheetId"]) in previously_connected]
    source_settings = load_source_settings(database, target_id)
    sync_tabs, skipped_count, excluded_count = select_sync_tabs(valid_tabs, source_settings, trigger_kind=trigger_kind)
    if scheduled_ids is not None:
        approved = [tab for tab in sync_tabs if str(tab["sheetId"]) in scheduled_ids]
        skipped_count += len(sync_tabs) - len(approved)
        sync_tabs = approved
    total_tabs = len(valid_tabs)
    sync_tab_ids = {str(tab.get("sheetId")) for tab in sync_tabs}
    for tab in valid_tabs:
        sheet_title = str(tab.get("title", ""))
        sheet_id = tab.get("sheetId")
        if str(sheet_id) not in sync_tab_ids:
            preference = source_settings.get(str(sheet_id))
            mode = source_mode(preference)
            status = "excluded" if mode == "excluded" else "deferred" if mode == "deferred" else "skipped"
            outcomes.append({"sheet_id": sheet_id, "subject": sheet_title, "status": status,
                **({"reason":preference.get("deferred_reason")} if status == "deferred" else {})})
            if run_id is not None:
                database.update_journal_sync_progress(run_id, {
                    "completed_tabs": len(outcomes), "total_tabs": total_tabs,
                    "succeeded": sum(item["status"] == "success" for item in outcomes),
                    "failed": sum(item["status"] == "error" for item in outcomes),
                    "skipped": sum(item["status"] in {"skipped","deferred"} for item in outcomes),
                    "excluded": sum(item["status"] == "excluded" for item in outcomes),
                })
            continue
        escaped_title = sheet_title.replace("'", "''")
        try:
            latest_preference = load_source_settings(database, target_id).get(str(sheet_id))
            if source_mode(latest_preference) in {"deferred", "excluded"}:
                status = source_mode(latest_preference)
                outcomes.append({"sheet_id":sheet_id,"subject":sheet_title,"status":status,
                    **({"reason":latest_preference.get("deferred_reason")} if status == "deferred" else {})})
                skipped_count += status == "deferred"
                excluded_count += status == "excluded"
                continue
            bound_period = (source_by_sheet_id.get(str(sheet_id)) or {}).get("term_number")
            values = [] if classify_journal_values([], sheet_title=sheet_title) else client.sheet_values(target_id, f"'{escaped_title}'!A:ZZ", value_render_option="UNFORMATTED_VALUE")
            auxiliary = classify_journal_values(values, sheet_title=sheet_title)
            if auxiliary:
                if not dry_run:
                    database.record_journal_classification(target_id, title, grade, sheet_title, sheet_id, auxiliary["kind"], auxiliary["reason"])
                outcomes.append({"sheet_id": sheet_id, "subject": sheet_title, "status": "skipped",
                    "classification": auxiliary["kind"], "reason": auxiliary["reason"]})
                skipped_count += 1
                if run_id is not None:
                    database.update_journal_sync_progress(run_id, {
                        "completed_tabs": len(outcomes), "total_tabs": total_tabs,
                        "succeeded": sum(item["status"] == "success" for item in outcomes),
                        "failed": sum(item["status"] == "error" for item in outcomes),
                        "skipped": skipped_count, "excluded": excluded_count,
                    })
                continue
            if dry_run:
                subject, _ = subject_period_from_title(sheet_title)
                preview = parse_journal_values(values, grade=grade, subject=subject, sheet_title=sheet_title,
                                               sheet_id=sheet_id, period_number=bound_period)
                counts = {key: len(preview[key]) for key in ("assessments", "students", "results", "summaries")}
            else:
                counts = sync_journal_values(
                    database, values, spreadsheet_id=target_id, spreadsheet_title=title,
                    grade=grade, subject=sheet_title.strip(), sheet_title=sheet_title, sheet_id=sheet_id,
                    expected_term=bound_period,
                )
            outcomes.append({"sheet_id": sheet_id, "subject": sheet_title, "status": "success", "counts": counts})
        except Exception as error:
            diagnostic = _journal_error_diagnostic(error)
            logging.getLogger(__name__).error("Journal tab import failed grade=%s error_type=%s category=%s", grade, type(error).__name__, diagnostic["code"])
            try:
                if not dry_run and diagnostic["code"] != "period_conflict":
                    database.record_journal_failure(target_id, sheet_title.strip(), diagnostic["message"],
                        code=diagnostic["code"], details=diagnostic["details"],
                        grade=grade, spreadsheet_title=title, sheet_title=sheet_title, sheet_id=sheet_id)
            except Exception as record_error:
                logging.getLogger(__name__).error("Failed to persist journal tab failure grade=%s error_type=%s", grade, type(record_error).__name__)
            outcomes.append({"sheet_id": sheet_id, "subject": sheet_title, "status": "error",
                "error_code": diagnostic["code"], "error": diagnostic["message"], "error_details": diagnostic["details"]})
        if run_id is not None:
            succeeded = sum(item["status"] == "success" for item in outcomes)
            failed = sum(item["status"] == "error" for item in outcomes)
            database.update_journal_sync_progress(run_id, {
                "completed_tabs": len(outcomes), "total_tabs": total_tabs,
                "succeeded": succeeded, "failed": failed,
                "skipped": skipped_count, "excluded": excluded_count,
            })
    success_count = sum(item["status"] == "success" for item in outcomes)
    failure_count = sum(item["status"] == "error" for item in outcomes)
    if not dry_run and not success_count and failure_count:
        status = "failed"
    elif not dry_run and not success_count and not (skipped_count or excluded_count):
        status = "empty"
    else:
        status = "partial" if failure_count or (success_count and success_count + skipped_count + excluded_count != len(outcomes)) else "success"
    if trigger_kind == "manual" and not dry_run:
        database.record_audit_event("journal_sync.completed", "journal_sync", {"grade": grade, "spreadsheet_id": target_id, "status":status,"successful_tabs": success_count, "failed_tabs": failure_count})
    if not dry_run:
        for item in outcomes:
            database.record_journal_source_sync_result(target_id,item.get("sheet_id"),item.get("subject") or "(unnamed tab)",
                run_id=run_id,trigger_kind=trigger_kind,status=item.get("status","skipped"),
                error_code=item.get("error_code"),error_details=item.get("error_details"),counts=item.get("counts"))
    return {"spreadsheet_id": target_id, "spreadsheet_title": title, "grade": grade, "status": status,
            "skipped_tabs": skipped_count, "excluded_tabs": excluded_count, "tabs": outcomes}


def _refresh_scoped_journal(database, client, grade, target_id, title, valid_tabs, *, term_number, dry_run, run_id,
                             selected_sheet_ids, preflight_token, trigger_kind="manual"):
    """Plan selected tabs with one Google read each before writing their snapshots."""
    year = "2026/27"
    scope = database.journal_import_scope(target_id, grade, year)
    sources = scope["sources"]
    is_selection = selected_sheet_ids is not None or preflight_token is not None
    source_by_sheet_id = {str(row["sheet_id"]): row for row in sources if row.get("sheet_id") is not None}
    deferred_rows = [{"sheet_id":str(tab["sheetId"]),"subject":str(tab.get("title") or ""),"status":"deferred",
                      **({"reason":source_by_sheet_id[str(tab["sheetId"])].get("deferred_reason")} if source_by_sheet_id.get(str(tab["sheetId"])) else {})}
                     for tab in valid_tabs if source_mode(source_by_sheet_id.get(str(tab["sheetId"]))) == "deferred"]
    excluded_rows = [{"sheet_id":str(tab["sheetId"]),"subject":str(tab.get("title") or ""),"status":"excluded"}
                     for tab in valid_tabs if source_mode(source_by_sheet_id.get(str(tab["sheetId"]))) == "excluded"]
    known = {str(row["sheet_id"]): row for row in sources if row["sheet_id"] is not None
             and row["grade"] == grade and row["academic_year"] == year and row["term_number"] == term_number
             and row["period_status"] != "unassigned" and row["last_synced_at"] is not None}
    connected = {sheet_id: row for sheet_id, row in known.items()
                 if not row["classification"] and source_mode(row) not in {"excluded", "deferred"}
                 and (trigger_kind != "scheduled" or row["auto_sync_enabled"])}
    selected = []
    for tab in valid_tabs:
        tab_id = str(tab["sheetId"])
        if source_mode(source_by_sheet_id.get(tab_id)) in {"excluded", "deferred"}:
            continue
        explicit_period = subject_period_from_title(tab["title"])[1]
        matches_period = explicit_period == term_number or (explicit_period is None and tab_id in known)
        if matches_period and (dry_run or is_selection or tab_id in connected):
            selected.append(tab)
    registered_grade = next((number for number, book in CURRENT_JOURNAL_SPREADSHEETS.items() if book == target_id), grade)
    if registered_grade != grade or any(row["grade"] != grade for row in sources):
        raise ValueError("Выбранный класс не соответствует этому источнику журнала.")

    def subject_key(value):
        return " ".join(str(value or "").casefold().replace("ё", "е").split())

    occupied = {}
    for row in sources:
        if source_mode(row) in {"excluded", "deferred"}:
            continue
        if row["academic_year"] == year and row["term_number"] == term_number and not row["classification"]:
            occupied.setdefault(subject_key(row["subject"]), []).append(row)
    incoming = {}
    metadata_ids = Counter(str(tab["sheetId"]) for tab in valid_tabs)
    for tab in selected:
        if source_mode(source_by_sheet_id.get(str(tab["sheetId"]))) not in {"excluded", "deferred"} and not classify_journal_values([], sheet_title=tab["title"]):
            label, _ = subject_period_from_title(tab["title"])
            key = subject_key(label)
            incoming[key] = incoming.get(key, 0) + 1

    rows, prepared = [], []
    for tab in selected:
        sheet_id, sheet_title = str(tab["sheetId"]), str(tab["title"])
        prior_mode = source_mode(source_by_sheet_id.get(sheet_id))
        if prior_mode in {"excluded", "deferred"}:
            continue
        # Instructions are never exposed as pickable subject rows, even if a
        # valid subject ID has been unexpectedly repurposed as an instruction.
        if classify_journal_values([], sheet_title=sheet_title):
            continue
        row = {"sheet_id": sheet_id, "subject": sheet_title, "connected": sheet_id in known}
        rows.append(row)
        if metadata_ids[sheet_id] > 1:
            row.update(status="error", error_code="sheet_identity_conflict", error="ID вкладки встречается в книге больше одного раза.")
            continue
        stable = [prior for prior in sources if source_mode(prior) not in {"excluded", "deferred"}
                  and (str(prior["sheet_id"]) == sheet_id or prior["sheet_title"] == sheet_title)]
        if any(prior["term_number"] not in (None, term_number) or prior["academic_year"] not in (None, year)
               or (prior["term_number"] is None and prior["last_synced_at"] is not None) for prior in stable):
            row.update(status="error", error_code="period_conflict", error="ID или название вкладки уже привязано к другому периоду.")
            continue
        if any(prior["sheet_id"] is not None and str(prior["sheet_id"]) != sheet_id for prior in stable):
            row.update(status="error", error_code="sheet_identity_conflict", error="Название уже связано с другим ID вкладки.")
            continue
        auxiliary = classify_journal_values([], sheet_title=sheet_title)
        if auxiliary:
            row.update(status="skipped", classification=auxiliary["kind"], reason=auxiliary["reason"])
            continue
        label, _ = subject_period_from_title(sheet_title)
        key = subject_key(label)
        matches = occupied.get(key, [])
        if incoming[key] > 1 or any(
            str(prior["sheet_id"]) != sheet_id and (prior["sheet_id"] is not None or prior["sheet_title"] != sheet_title)
            for prior in matches):
            row.update(status="error", error_code="duplicate_subject_period", error="Другой ID вкладки уже связан с этим предметом и периодом.")
            continue
        if any(prior["excluded_from_journals"] for prior in stable):
            row.update(status="error", error_code="excluded_subject", error="Вкладка исключена из журналов. Проверьте настройки источника.")
            continue
        try:
            escaped_title = sheet_title.replace("'", "''")
            latest_preference = load_source_settings(database, target_id).get(sheet_id)
            latest_mode = source_mode(latest_preference)
            if latest_mode in {"deferred", "excluded"}:
                row.update(status=latest_mode)
                if latest_mode == "deferred":
                    row["reason"] = latest_preference.get("deferred_reason")
                continue
            values = client.sheet_values(target_id, f"'{escaped_title}'!A:ZZ", value_render_option="UNFORMATTED_VALUE")
            auxiliary = classify_journal_values(values, sheet_title=sheet_title)
            if auxiliary:
                rows.remove(row)
                continue
            parsed = parse_journal_values(values, grade=grade, subject=label, sheet_title=sheet_title,
                                          sheet_id=sheet_id, period_number=term_number)
            # Match the snapshot writer: prefer exact GID, then an unupgraded
            # record with the same title. This read does not reconnect a tab.
            prior = next((item for item in stable if str(item["sheet_id"]) == sheet_id), None)
            if prior is None:
                prior = next((item for item in stable if item["sheet_id"] is None and item["sheet_title"] == sheet_title), None)
            if prior is not None:
                database.preview_journal_group_label_import(prior["id"], parsed["assessments"], parsed["students"])
            row.update(status="success", counts={name: len(parsed[name]) for name in ("assessments", "students", "results", "summaries")})
            prepared.append((row, label, parsed))
        except Exception as error:
            diagnostic = _journal_error_diagnostic(error)
            row.update(status="error", error_code=diagnostic["code"], error=diagnostic["message"],
                       error_details=diagnostic["details"])

    if not dry_run and not is_selection:
        present_ids = {row["sheet_id"] for row in rows}
        metadata_by_id = {str(tab["sheetId"]): tab for tab in valid_tabs}
        for sheet_id, source in connected.items():
            if sheet_id in present_ids:
                continue
            tab = metadata_by_id.get(sheet_id)
            if not tab:
                code, message = "sheet_missing", "Подключённая вкладка отсутствует в Google Таблице."
            elif subject_period_from_title(tab["title"])[1] not in (None, term_number):
                code, message = "period_conflict", "Название подключённой вкладки теперь указывает на другой учебный период."
            else:
                code, message = "unsupported_structure", "Подключённая вкладка стала вспомогательной и не распознаётся как журнал."
            rows.append({"sheet_id": sheet_id, "subject": source["sheet_title"], "connected": True,
                         "status": "error", "error_code": code, "error": message})

    def metadata_identity(tabs):
        return sorted((str(tab["sheetId"]), str(tab["title"])) for tab in tabs
                      if str(tab.get("title", "")).strip() and tab.get("sheetId") is not None)

    token = hashlib.sha256(json.dumps({
        "book": target_id, "grade": grade, "term": term_number, "year": year,
        "metadata": metadata_identity(valid_tabs),
        "sources": sorted(sources, key=lambda row: str(row["id"])),
        "rows": rows, "data": [(row["sheet_id"], parsed["source_hash"]) for row, _, parsed in prepared],
    }, ensure_ascii=False, sort_keys=True, default=str).encode()).hexdigest() if dry_run or is_selection else None
    message = None
    if is_selection and not dry_run:
        requested = selected_sheet_ids or []
        eligible = {row["sheet_id"] for row, _, _ in prepared}
        if not preflight_token or token != preflight_token:
            message = "Список вкладок или данные изменились после проверки. Проверьте таблицу ещё раз."
        elif not requested or len(set(requested)) != len(requested) or not set(requested) <= eligible:
            message = "Выберите хотя бы одну проверенную предметную вкладку из этого источника."
        else:
            # Values are read using exact escaped tab titles. Recheck that the
            # title-to-GID mapping did not change during those Google reads.
            latest = client.spreadsheet(target_id)
            latest_tabs = [sheet.get("properties") or {} for sheet in latest.get("sheets") or []]
            if metadata_identity(latest_tabs) != metadata_identity(valid_tabs):
                message = "Вкладки изменились во время проверки. Проверьте таблицу ещё раз."
            else:
                chosen = set(requested)
                rows = [row for row in rows if row["sheet_id"] in chosen]
                prepared = [entry for entry in prepared if entry[0]["sheet_id"] in chosen]
    elif not dry_run and not prepared and not rows and not (deferred_rows or excluded_rows):
        message = "Нет подключённых предметных вкладок. Сначала выберите их при подключении."
    # A newly selected import keeps its all-pass preflight. An already
    # connected workbook can refresh each healthy tab independently.
    blocked = bool(message) or (not prepared and not deferred_rows and not excluded_rows) or (
        is_selection and not dry_run and any(row["status"] == "error" for row in rows)
    )
    own_run = None
    if not dry_run and not blocked and is_selection:
        own_run = database.start_journal_sync(target_id, grade, None, "manual", book_lock_held=True)
        if own_run is None:
            raise JournalImportBusy("Для этой таблицы уже выполняется синхронизация.")
        run_id = own_run
    if not dry_run and not blocked:
        for index, (row, label, parsed) in enumerate(prepared, start=1):
            try:
                saved_source = {"spreadsheet_id": target_id, "spreadsheet_title": title, "grade": grade,
                                "subject": label, "sheet_title": row["subject"], "sheet_id": row["sheet_id"],
                                "academic_year": year, "term_number": term_number, "expected_term": term_number,
                                "source_hash": parsed["source_hash"]}
                row["counts"] = database.save_journal_snapshot(
                    saved_source, parsed["assessments"], parsed["results"], parsed["students"], parsed["summaries"])
            except Exception as error:
                diagnostic = _journal_error_diagnostic(error)
                row.pop("counts", None)
                row.update(status="error", error_code=diagnostic["code"], error=diagnostic["message"],
                           error_details=diagnostic["details"])
            if run_id is not None:
                try:
                    database.update_journal_sync_progress(run_id, {
                        "completed_tabs": len(rows) - len(prepared) + index, "total_tabs": len(rows),
                    })
                except Exception:
                    logging.getLogger(__name__).warning("Journal import progress update unavailable")
    # A real refresh of an already connected tab must leave an actionable
    # diagnostic on that stable source. Preflight and selected imports remain
    # read-only/atomic, and record_journal_failure preserves the old snapshot.
    if not dry_run and not is_selection:
        for row in rows:
            if row.get("connected") and row.get("status") == "error":
                label, _ = subject_period_from_title(row["subject"])
                database.record_journal_failure(
                    target_id, label, row["error"], code=row.get("error_code"), details=row.get("error_details"),
                    grade=grade, spreadsheet_title=title, sheet_title=row["subject"],
                    sheet_id=row["sheet_id"],
                )
    succeeded = sum(row["status"] == "success" for row in rows) if dry_run or not blocked else 0
    failures = sum(row["status"] == "error" for row in rows)
    skipped = sum(row["status"] == "skipped" for row in rows) + len(deferred_rows)
    if not dry_run and blocked:
        for row in rows:
            if row["status"] == "success":
                row.update(status="not_imported", reason="Импорт остановлен: не все вкладки прошли проверку.")
    status = "blocked" if blocked else "partial" if failures else "success" if succeeded or skipped or excluded_rows else "empty"
    if own_run is not None:
        database.finish_journal_sync(own_run, status="error" if status == "failed" else status,
            counts={"tabs": len(rows) + len(deferred_rows) + len(excluded_rows), "succeeded": succeeded, "failed": failures,
                    "skipped": skipped, "excluded": len(excluded_rows)})
    if not dry_run:
        for item in [*rows,*deferred_rows]:
            database.record_journal_source_sync_result(target_id,item.get("sheet_id"),item.get("subject") or "(unnamed tab)",
                run_id=run_id or own_run,trigger_kind=trigger_kind,status=item.get("status","skipped"),
                error_code=item.get("error_code"),error_details=item.get("error_details"),counts=item.get("counts"))
    return {"spreadsheet_id": target_id, "spreadsheet_title": title, "grade": grade,
            "status": status,
            "successful_tabs": succeeded, "failed_tabs": failures, "skipped_tabs": skipped,
            "excluded_tabs": len(excluded_rows), "tabs": [*rows,*deferred_rows], "message": message,
            **({"preflight_token": token} if dry_run and prepared else {})}


def _journal_error_diagnostic(error: Exception) -> dict[str, str]:
    """Return admin-safe diagnostics; never copy request URLs, tokens, or roster rows to logs."""
    from backend.services.google_live import GoogleApiError
    if isinstance(error, JournalImportDiagnostic):
        return {"code": error.code, "message": str(error), "details": error.serialized()}
    if isinstance(error, JournalGroupLabelConflict):
        return {"code": "journal_group_label_conflict", "message": str(error), "details": "Прежние оценки и связи сохранены."}
    if isinstance(error, ValueError):
        detail = str(error)[:700]
        if any(token in detail.casefold() for token in ("конфликт сопоставления", "невозможно однозначно сопоставить", "неоднозначное сопоставление")):
            return {"code": "assessment_mapping_conflict", "message": "Не удалось однозначно сопоставить работу после изменения структуры. Проверьте её дату, название и исходный столбец.", "details": detail}
        if "класс или учебный год вкладки" in detail.casefold():
            return {"code": "source_scope_conflict", "message": "Вкладка уже относится к другому классу или учебному году.", "details": "Предыдущие оценки сохранены."}
        if "другой id вкладки" in detail.casefold():
            return {"code": "duplicate_subject_period", "message": "Другой ID вкладки уже связан с этим предметом и периодом.", "details": "Предыдущие оценки сохранены."}
        if "период вкладки отличается" in detail.casefold():
            return {"code": "period_conflict", "message": "ID вкладки уже относится к другому триместру. Проверьте источник.", "details": "Предыдущие оценки сохранены."}
        if "не найден блок" in detail.casefold() or "неполный блок журнала" in detail.casefold():
            return {"code": "unsupported_structure", "message": "Структура вкладки не распознана как журнал. Предыдущие данные сохранены.", "details": detail}
        return {"code": "invalid_journal_data", "message": "Данные вкладки не прошли проверку. Предыдущие данные сохранены.", "details": detail}
    if isinstance(error, GoogleApiError):
        status = int(getattr(error, "status", 0) or 0)
        reason = str(getattr(error, "reason", "") or "")
        code = str(getattr(error, "error_code", "") or "")
        if code == "invalid_grant":
            return {"code": "google_authorization", "message": "Истекла или отозвана авторизация Google. Переподключите аккаунт.", "details": "Google OAuth: invalid_grant"}
        if status == 403 or reason == "insufficientPermissions":
            return {"code": "google_access", "message": "У подключённого аккаунта нет доступа к вкладке.", "details": f"Google Sheets API: HTTP {status or 'unknown'} ({reason or code or 'access denied'})"}
        if status == 429 or status >= 500:
            return {"code": "temporary_google_error", "message": "Google Sheets временно не ответил. Повторите синхронизацию.", "details": f"Google Sheets API: HTTP {status}"}
        return {"code": "google_request_error", "message": "Google Sheets отклонил запрос. Проверьте подключение и права.", "details": f"Google Sheets API: HTTP {status or 'unknown'}"}
    if isinstance(error, GoogleLiveError):
        message = str(error).casefold()
        if any(token in message for token in ("oauth", "authorization", "token", "аккаунт")):
            return {"code": "google_authorization", "message": "Проблема авторизации Google. Переподключите аккаунт.", "details": type(error).__name__}
        return {"code": "temporary_google_error", "message": "Google Sheets временно недоступен. Повторите синхронизацию.", "details": type(error).__name__}
    if isinstance(error, (TimeoutError, ConnectionError, OSError)):
        return {"code": "temporary_server_error", "message": "Временная ошибка сервера. Повторите синхронизацию.", "details": type(error).__name__}
    diagnostic = getattr(error, "diag", None)
    if diagnostic is not None:
        return {"code": "temporary_server_error", "message": "Временная ошибка сервера. Предыдущие данные сохранены.", "details": type(error).__name__}
    return {"code": "unexpected_sync_error", "message": "Не удалось обновить вкладку. Предыдущие данные сохранены.", "details": type(error).__name__}


def _safe_journal_error_message(error: Exception) -> str:
    return _journal_error_diagnostic(error)["code"]


def refresh_teacher_directory(database: Database, settings: Settings) -> dict[str, Any]:
    """Read the authoritative teacher-assignment tab and reconcile only teachers."""
    client, _ = _client(settings, database)
    spreadsheet_id = settings.google_sheets_spreadsheet_id or ""
    metadata = client.spreadsheet(spreadsheet_id)
    title = str((metadata.get("properties") or {}).get("title", ""))
    tabs = [str((sheet.get("properties") or {}).get("title", "")) for sheet in metadata.get("sheets") or []]
    sheet_title = _resolve_sheet_title(tabs, SHEET_NAME)
    if not sheet_title:
        raise GoogleLiveError(f"Teacher directory tab {SHEET_NAME} was not found in {title}")
    escaped_title = sheet_title.replace("'", "''")
    values = client.sheet_values(spreadsheet_id, f"'{escaped_title}'!A:D")
    result = sync_teacher_directory(database, values, spreadsheet_id=spreadsheet_id, spreadsheet_title=title)
    database.record_audit_event("teacher_directory_sync.success", "teacher_directory", {"spreadsheet_id": spreadsheet_id, **result})
    return {"spreadsheet_id": spreadsheet_id, "spreadsheet_title": title, "sheet_title": sheet_title, **result}


def refresh_teacher_directory_dry_run(database: Database, settings: Settings) -> dict[str, Any]:
    """Read the structured teacher source and compare it with current state.

    This path intentionally performs no snapshot, issue, identity, assignment,
    audit, or membership writes.  It is safe to run against production DB
    credentials for an operator-facing preview.
    """
    spreadsheet_id, title, sheet_title, values = _structured_teacher_source(settings, database)
    with database.connection() as connection:
        teachers, groups, current_assignments, canonical_subjects = _reconciliation_inputs(database, connection)
    plan = build_teacher_reconciliation_plan(values, canonical_teachers=teachers, canonical_groups=groups, canonical_subjects=canonical_subjects, current_assignments=current_assignments)
    return {
        "mode": "dry_run",
        "spreadsheet_id": spreadsheet_id,
        "spreadsheet_title": title,
        "sheet_title": sheet_title,
        "report": render_teacher_reconciliation_report(plan, spreadsheet_id=spreadsheet_id, spreadsheet_title=title),
        **plan.to_dict(),
    }


def _apply_plan(database: Database, connection: Any, plan: TeacherReconciliationPlan) -> dict[str, Any]:
    if plan.counts.get("unresolved_audience", 0) or plan.counts.get("conflicts", 0) or plan.counts.get("unmatched_teacher", 0) or plan.counts.get("unmatched_subject", 0):
        raise TeacherDirectoryApplyBlocked(
            f"Teacher reconciliation is not safe to apply: unresolved={plan.counts.get('unresolved_audience', 0)}, conflicts={plan.counts.get('conflicts', 0)}, unmatched_teacher={plan.counts.get('unmatched_teacher', 0)}, unmatched_subject={plan.counts.get('unmatched_subject', 0)}"
        )

    current_by_key: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for item in plan.current_assignments:
        current_by_key.setdefault((str(item["teacher_id"]), str(item["group_id"]), str(item["subject"])), []).append(dict(item))
    duplicate_ids = {str(item["id"]) for item in plan.duplicate_assignments}
    deactivate = []
    for item in [*plan.stale_assignments, *plan.duplicate_assignments]:
        reason = "exact duplicate of an active canonical assignment" if item in plan.duplicate_assignments else "absent from the authoritative structured teacher source"
        supersedes = "same teacher + subject + canonical audience natural key" if item in plan.duplicate_assignments else "current Учителя и группы — данные source of truth"
        deactivate.append({**dict(item), "reason": reason, "superseded_by": supersedes})
        database.execute(connection, "UPDATE teacher_assignments SET active = FALSE, valid_until = CURRENT_DATE WHERE id = ?", (item["id"],))
        _audit_in_transaction(database, connection, "teacher_assignment.deactivated", "teacher_assignment", {"assignment_id": item["id"], "teacher": item.get("teacher_name"), "subject": item.get("subject"), "audience": item.get("group_name"), "reason": reason, "superseded_by": supersedes})

    creates = []
    keeps = []
    updates = []
    for desired in plan.assignments:
        key = desired.natural_key
        active = [item for item in current_by_key.get(key, []) if str(item.get("id")) not in duplicate_ids]
        if active:
            survivor = active[0]
            changed = any(survivor.get(field) != value for field, value in {
                "base_class_name": desired.base_class_name,
                "subject_subgroup": desired.subject_subgroup,
                "exam_track": desired.exam_track,
            }.items()) or survivor.get("valid_until") is not None
            if changed and survivor.get("source") not in MANUAL_ASSIGNMENT_SOURCES:
                database.execute(
                    connection,
                    """UPDATE teacher_assignments
                       SET base_class_name = ?, subject_subgroup = ?, exam_track = ?, valid_until = NULL
                       WHERE id = ?""",
                    (desired.base_class_name, desired.subject_subgroup, desired.exam_track, survivor["id"]),
                )
                updates.append({"teacher": desired.teacher_name, "subject": desired.subject, "audience": desired.group_name, "assignment_id": survivor.get("id")})
            else:
                keeps.append({"teacher": desired.teacher_name, "subject": desired.subject, "audience": desired.group_name, "assignment_id": survivor.get("id"), "source": survivor.get("source"), "source_ref": survivor.get("source_ref")})
            continue
        database.execute(
            connection,
            """INSERT INTO teacher_assignments(teacher_identity_id, group_id, subject, base_class_name, subject_subgroup,
                   exam_track, capability, source, source_ref, active)
               VALUES (?, ?, ?, ?, ?, ?, 'teach', 'official_import', ?, TRUE)
               ON CONFLICT(teacher_identity_id, group_id, subject, capability, source, source_ref)
               DO UPDATE SET active = TRUE, base_class_name = excluded.base_class_name,
                   subject_subgroup = excluded.subject_subgroup, exam_track = excluded.exam_track,
                   valid_until = NULL""",
            (desired.teacher_id, desired.group_id, desired.subject, desired.base_class_name, desired.subject_subgroup, desired.exam_track, desired.source_ref),
        )
        created = {"teacher": desired.teacher_name, "subject": desired.subject, "audience": desired.group_name, "source_ref": desired.source_ref}
        creates.append(created)
        _audit_in_transaction(database, connection, "teacher_assignment.created", "teacher_assignment", created)

    result = {
        "CREATE": creates,
        "UPDATE": updates,
        "DEACTIVATE": deactivate,
        "DELETE PHYSICALLY": [],
        "KEEP": keeps,
        "PROTECTED / CANNOT DECIDE": [dict(item) for item in plan.manual_protected_assignments],
    }
    _audit_in_transaction(database, connection, "teacher_directory_reconciliation.applied", "teacher_directory", {"created": len(creates), "updated": len(updates), "deactivated": len(deactivate), "physically_deleted": 0, "protected": len(plan.manual_protected_assignments), "student_memberships_touched": 0})
    return result


def refresh_teacher_directory_reconciliation_apply(database: Database, settings: Settings) -> dict[str, Any]:
    """Apply the guarded structured teacher-directory reconciliation to production."""
    spreadsheet_id, title, sheet_title, values = _structured_teacher_source(settings, database)
    with directory_import_connection(database) as connection:
        foundation = _ensure_literature_11_base(database, connection)
        teachers, groups, current_assignments, canonical_subjects = _reconciliation_inputs(database, connection)
        plan = build_teacher_reconciliation_plan(values, canonical_teachers=teachers, canonical_groups=groups, canonical_subjects=canonical_subjects, current_assignments=current_assignments)
        actions = _apply_plan(database, connection, plan)
        counts = database.execute(connection, """SELECT
            (SELECT COUNT(*) FROM memberships WHERE active IS TRUE) AS active_student_memberships,
            (SELECT COUNT(*) FROM teacher_assignments WHERE active IS TRUE) AS active_teacher_assignments,
            (SELECT COUNT(DISTINCT teacher_identity_id) FROM teacher_assignments WHERE active IS TRUE) AS active_teachers,
            (SELECT COUNT(*) FROM teacher_assignments ta1 JOIN teacher_assignments ta2
             ON ta1.teacher_identity_id = ta2.teacher_identity_id AND ta1.group_id = ta2.group_id
             AND ta1.subject = ta2.subject AND ta1.active IS TRUE AND ta2.active IS TRUE AND ta1.id < ta2.id) AS duplicate_active_assignments""").fetchone()
    result = {
        "mode": "apply",
        "spreadsheet_id": spreadsheet_id,
        "spreadsheet_title": title,
        "sheet_title": sheet_title,
        "foundation": foundation,
        "counts": dict(plan.counts),
        "apply_plan": actions,
        "final_counts": dict(counts),
        "student_memberships_touched": foundation["memberships_added"],
        "report": render_teacher_reconciliation_report(plan, spreadsheet_id=spreadsheet_id, spreadsheet_title=title),
        **plan.to_dict(),
    }
    database.record_audit_event("teacher_directory_reconciliation.success", "teacher_directory", {"spreadsheet_id": spreadsheet_id, "final_counts": result["final_counts"], "student_memberships_touched": result["student_memberships_touched"]})
    return result
