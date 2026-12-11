from __future__ import annotations

from fastapi import APIRouter, BackgroundTasks, Cookie, Depends, Header, HTTPException, Query, Request, Response
from fastapi.responses import HTMLResponse
from fastapi.encoders import jsonable_encoder
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel, Field, StrictBool, field_validator
from datetime import date, datetime, timedelta, timezone
import json
import hmac
import re
import hashlib
import secrets
import time
import os
import sqlite3
import logging
from collections.abc import Mapping
from html import escape
from typing import Any, Literal
from uuid import UUID
from urllib.parse import urlparse
from psycopg import OperationalError as PostgresOperationalError

from backend.services.schedule_experiments import experiment_change_history
from backend.services.directory_revisions import add_group_members, check_revision, directory_edit, directory_history, directory_transaction, directory_version
from backend.database import Database
from backend.services.school_preview_workspace import SchoolPreviewDatabase
from backend.services.journal_analytics import journal_analytics, journal_debts, journal_filter_options, journal_overview
from backend.services.personal_workspace import LayoutUpdate, read_layout, save_layout
from backend.services.auth import AuthError, live_telegram_subject, resolve_auth
from backend.services.account_access import AccessError, access_snapshot, bootstrap_manager, change_account, review_claim as resolve_access_claim
from backend.services.admin import (
    add_membership, assign_homeroom, assign_teacher, create_group, create_identity,
    publish_information,
)
from backend.services.google_live import GoogleApiError, GoogleLiveClient, GoogleLiveError, GoogleTokenStore, exchange_code
from backend.services.google_oauth import build_google_authorization_url, google_config
from backend.services.classroom_oauth_access import ClassroomReadError, classroom_provider_reason, verify_classroom_coursework_read
from backend.services.google_contract import SHEETS_READ_SCOPE, SHEETS_WRITE_SCOPE, missing_classroom_read_scopes
from backend.services.schedule_sheet_publishing import ExportPreviewConflict, export_saved_schedule, preview_saved_export
from backend.services.school_template_selection import (
    approve_legacy_template_baseline, open_active_school_template, preview_school_template_selection,
    select_school_template, rollback_school_template,
)
from backend.services.schedule_activities import ActivityConflict, ActivityNotFound, list_activities, save_activity, seed_activities
from backend.services.google_sync_service import JournalImportBusy, CURRENT_JOURNAL_SPREADSHEETS, refresh_classroom, refresh_journal, refresh_grade_journal
from backend.services.classroom_catalog import classroom_catalog
from backend.services import classroom_accounts
from backend.services.classroom_feed import read_feed
from backend.services.canonical_schedule import effective_blocks, effective_status, project_student_range, project_teacher_range, publication_head, published_week_view, schedule_admin_observability, student_campus_projection
from backend.services.teacher_load_analytics import teacher_load_analytics
from backend.services.operational_day import operational_day, next_week_drafts, school_day
from backend.services.constructor_publication import PublicationConflict
from backend.services.class_load_analytics import class_load_analytics
from backend.services.schedule_drafts import (
    audience_preview, get_draft,
)
from backend.services.schedule_experiments import (
    ExperimentConflict, ExperimentNotFound, create_experiment, delete_experiment, manage_experiment,
    duplicate_experiment, experiment_audience_preview, experiment_week_audience_preview, get_experiment, list_experiments, save_experiment, create_effective_week_experiment,
)
from backend.services.schedule_edit_validation import is_legacy_group_link_note
from backend.services.schedule_normalization import apply_selected_schedule_notes, normalization_preview, normalized_copy_payload, verified_administrative_classes, verified_teacher_directory_evidence, verified_saved_group_warning_ids, verified_lunch_remainder_warning_ids
from backend.services.schedule_term_comparison import (
    apply_term_comparison_choice, preview_term_comparison_choices, record_term_comparison_decision,
)
from backend.services.school_experiment_workspace import (
    cached_audience_snapshot, import_school_template, school_directory, school_drafts, school_source,
)
from backend.services.student_schedule_validation import validate_student_projections
from backend.services.teacher import journal_view
from backend.config import get_settings
from backend.services.student_membership_reconciliation import run_live_dry_run, GoogleLiveError as ReconciliationGoogleLiveError
from backend.services.student_membership_apply import StudentMembershipApplyBlocked, apply_reviewed_plan, _readback
from backend.services.student_membership_manual_resolutions import load_manual_resolutions
from backend.services.student_membership_reconciliation import fetch_authoritative_sources, load_production_snapshot
from backend.services.telegram_admin_bot import handle_telegram_update, notify_registration_result

logger = logging.getLogger(__name__)
_APPROVED_SCHOOL_PROJECT = "kmrcbewmxeqqxfauiwyy"
GENERIC_PREVIEW_SCHOOL_MODE_DETAIL = (
    "Generic previews are unavailable in local read-only school mode. "
    "Use the school directory workspace backed by its approved source database."
)


def _preview_data_source(database: Database, settings: Any) -> str:
    if bool(getattr(settings, "local_test_mode", False)):
        return "local_test"
    configured_url = getattr(settings, "database_url", None)
    database_url = getattr(database, "database_url", None)
    if not database_url or database_url != configured_url:
        return "unconfigured"
    parsed = urlparse(database_url)
    approved_host = parsed.hostname in {
        f"db.{_APPROVED_SCHOOL_PROJECT}.supabase.co",
        "aws-1-eu-west-1.pooler.supabase.com",
    }
    approved_user = bool(parsed.username and parsed.username.endswith(f".{_APPROVED_SCHOOL_PROJECT}"))
    return "school" if approved_host and approved_user else "unconfigured"


class SessionPayload(BaseModel):
    init_data: str | None = None
    role: str = "student"


class AccessReviewPayload(BaseModel):
    decision: Literal["approve", "reject"]
    identity_id: str | None = None
    replace_user_id: str | None = None
    reason: str | None = Field(default=None, max_length=500)


class AccessAccountPayload(BaseModel):
    action: Literal["link", "revoke", "restore", "grant_admin", "remove_admin"]
    identity_id: str | None = None
    replace_user_id: str | None = None
    expected_identity_id: str | None = None


def _student_grade(profile: dict | None) -> str:
    user = (profile or {}).get("user") or {}
    class_name = user.get("class_name") if hasattr(user, "get") else None
    match = re.match(r"\s*(\d{1,2})", str(class_name or ""))
    return match.group(1) if match else ""


class ReviewPayload(BaseModel):
    status: str
    reason: str | None = Field(default=None, max_length=500)


class IdentityPayload(BaseModel):
    display_name: str
    class_name: str | None = None
    kind: str = "student"
    subjects: list[str] = Field(default_factory=list)
    status: str = "active"
    comment: str | None = None


class GroupPayload(BaseModel):
    add_members: list[dict] = Field(default_factory=list)
    name: str
    group_type: str
    display_name: str | None = None
    subject: str | None = None
    base_class_name: str | None = None
    subject_subgroup: str | None = None
    exam_track: str | None = None
    default_teacher_identity_id: str | int | None = None
    comment: str | None = None


class MembershipPayload(BaseModel):
    expected_revision: int | None = None
    group_id: str
    identity_id: str
    source: str = "admin_override"
    source_ref: str = ""
    member_role: str = "student"


class MembershipTransferPayload(BaseModel):
    expected_revision: int | None = None
    identity_id: str
    from_group_id: str | None = None
    to_group_id: str | None = None
    reason: str = ""


class ArchiveGroupPayload(BaseModel):
    expected_revision: int | None = None
    confirm_used: bool = False


class RolesPayload(BaseModel):
    roles: list[str]
    primary_role: str | None = None


class StudentPreviewPayload(BaseModel):
    target_user_id: str


class PreviewPayload(BaseModel):
    target_identity_id: str
    role: str


class MembershipOverridePayload(BaseModel):
    expected_revision: int | None = None
    identity_id: str
    group_id: str
    member_role: str = "student"
    action: str
    reason: str = ""


class TeacherAssignmentPayload(BaseModel):
    expected_revision: int | None = None
    teacher_identity_id: str
    group_id: str | None = None
    assignment_id: str | None = None
    subject: str = ""
    active: bool = True
    grade_level: str | None = None
    base_class_name: str | None = None
    subject_subgroup: str | None = None
    classroom_course_id: str | None = None
    exam_track: str | None = None


class HomeroomAssignmentPayload(BaseModel):
    expected_revision: int | None = None
    expected_group_revision: int | None = None
    teacher_identity_id: str
    group_id: str
    active: bool = True


class InformationPayload(BaseModel):
    title: str
    content: str
    audience_kind: str = "all"
    audience_ref: str | None = None
    publish_at: str | None = None
    starts_at: str | None = None
    ends_at: str | None = None
    pinned: bool = False
    status: str = "draft"


class JournalNotificationPreferences(BaseModel):
    daily_summary_enabled: StrictBool
    daily_summary_hour: int = Field(ge=8, le=22)


class JournalMappingPayload(BaseModel):
    source_id: str
    group_marker: str
    group_id: str | None = None
    base_class_name: str | None = None
    subject_subgroup: str | None = None
    classroom_course_id: str | None = None
    exam_track: str | None = None


class JournalConnectPayload(BaseModel):
    term_number: int | None = Field(default=None, ge=1, le=3)
    dry_run: bool = False
    selected_sheet_ids: list[str] | None = Field(default=None, max_length=365)
    preflight_token: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    spreadsheet_url: str
    grade: int = Field(default=9, ge=5, le=11)
    auto_sync_enabled: bool = True


class JournalAutoSyncPayload(BaseModel):
    spreadsheet_id: str
    enabled: bool
    grade: int | None = Field(default=None, ge=5, le=11)
    term_number: int | None = Field(default=None, ge=1, le=3)


class JournalPeriodPayload(BaseModel):
    term_number: int = Field(ge=1, le=3)
    make_current: bool = False


class JournalCurrentTermPayload(BaseModel):
    spreadsheet_id: str = Field(min_length=1, max_length=200)
    grade: int = Field(ge=5, le=11)
    academic_year: str = Field(min_length=4, max_length=9)
    term_number: int = Field(ge=1, le=3)


class JournalStudentMatchPayload(BaseModel):
    identity_id: str
    preview_token: str | None = None


class JournalMatchPreviewPayload(BaseModel):
    spreadsheet_id: str = Field(min_length=1, max_length=200)
    source_name: str = Field(min_length=1, max_length=300)
    identity_id: str = Field(min_length=1, max_length=100)
    replace_existing: bool = False


class JournalMatchConfirmPayload(JournalMatchPreviewPayload):
    preview_token: str = Field(min_length=64, max_length=64)


class ClassroomAccountDecision(BaseModel):
    google_user_id: str = Field(min_length=1, max_length=128)
    expected_revision: int = Field(ge=1)
    action: Literal["link", "unlink", "ignore", "technical", "external", "inactive", "defer", "restore", "reopen"]
    identity_id: str | None = Field(default=None, max_length=128)


class ClassroomAccountDecisions(BaseModel):
    items: list[ClassroomAccountDecision] = Field(min_length=1, max_length=200)
    reliable_only: bool = False


class ClassroomCourseMappingPayload(BaseModel):
    enabled: bool | None = None
    audience: dict[str, Any] | None = None
    subject: str | None = None
    expected_revision: int = Field(ge=1)


class ClassroomBulkPayload(ClassroomCourseMappingPayload):
    expected_revision: int | None = None
    course_ids: list[str] = Field(min_length=1, max_length=500)
    action: Literal["enable", "disable", "map"]
    expected_revisions: dict[str, int]


class ClassroomSyncPayload(BaseModel):
    course_ids: list[str] = Field(default_factory=list, max_length=500)


class ClassroomSuggestionConfirmPayload(BaseModel):
    course_ids: list[str] = Field(min_length=1, max_length=500)
    expected_revisions: dict[str, int]


class JournalBatchPayload(BaseModel):
    allow_cross_grade: bool = False
    spreadsheet_id: str = Field(min_length=1, max_length=200)
    source_names: list[str] = Field(min_length=1, max_length=50)
    identity_id: str = Field(min_length=1, max_length=100)
    preview_token: str = ""


class JournalCreateStudentPayload(BaseModel):
    spreadsheet_id: str = Field(min_length=1, max_length=200)
    source_names: list[str] = Field(min_length=1, max_length=50)
    surname: str = Field(min_length=1, max_length=100)
    given_name: str = Field(min_length=1, max_length=100)
    grade: int = Field(ge=5, le=11)
    comment: str = Field(default="", max_length=1000)
    preview_token: str = ""


class JournalSourceSettingsPayload(BaseModel):
    source_id: str = Field(min_length=1, max_length=100)
    mode: str = Field(default="auto", pattern="^(auto|manual|deferred|excluded)$")
    reason: str | None = Field(default=None, max_length=1000)


class JournalSourceSettingsBulkPayload(BaseModel):
    source_ids: list[str] = Field(min_length=1, max_length=200)
    mode: str = Field(pattern="^(auto|manual|deferred|excluded)$")
    reason: str | None = Field(default=None, max_length=1000)


class JournalSourcePreflightPayload(BaseModel):
    source_id: str = Field(min_length=1, max_length=100)


class JournalTeamMembersPayload(BaseModel):
    identity_ids: list[str] = Field(max_length=30)


class BrowserCodePayload(BaseModel):
    code: str = Field(max_length=256)


class ReconciliationReviewPayload(BaseModel):
    approved: bool = True


class ScheduleDraftPayload(BaseModel):
    scope_kind: str
    scope_key: str
    expected_revision: int
    payload: dict
    base_version_id: str | None = None
    base_effective_week_id: str | None = None
    source_context: dict = Field(default_factory=dict)


class SchedulePublishPayload(BaseModel):
    scope_kind: str
    scope_key: str
    expected_revision: int
    comment: str = ""


class ScheduleExperimentCreatePayload(BaseModel):
    name: str
    source: str = "empty"
    payload: dict | None = None


class ScheduleExperimentSavePayload(BaseModel):
    expected_revision: int
    payload: dict
    name: str | None = None
    term_comparison_key: str | None = Field(default=None, min_length=1, max_length=360)
    editor_audience_changes: list[str] | None = Field(default=None, max_length=365)


class DraftRevisionRequest(BaseModel):
    expected_revision: int


class DraftCopyRequest(DraftRevisionRequest):
    request_id: UUID | None = None


class DraftLifecycleRequest(DraftRevisionRequest):
    action: Literal["rename", "archive", "restore", "delete"]
    name: str | None = None
    confirmed: bool = False


class LaboratoryRequest(BaseModel):
    expected_revision: int
    blueprint_id: str
    meeting: dict = Field(default_factory=dict)
    deactivate: bool = False
    token: str | None = None


class ScheduleExperimentAudiencePreviewPayload(BaseModel):
    payload: dict


class ScheduleExperimentAudienceBulkPreviewPayload(BaseModel):
    expected_revision: int = Field(ge=1)
    scope: str
    day: int | None = None
    class_id: str | None = None
    lesson_id: str | None = None


class ScheduleExperimentAudienceBulkApplyPayload(ScheduleExperimentAudienceBulkPreviewPayload):
    preview_token: str
    reason: str = Field(min_length=1)


class ScheduleExportPayload(BaseModel):
    expected_revision: int = Field(ge=1)


class ScheduleExportConfirmPayload(ScheduleExportPayload):
    preview_token: str = Field(pattern=r"^[0-9a-f]{64}$")
    confirmed: StrictBool

    @field_validator("confirmed")
    @classmethod
    def must_confirm(cls, value: bool) -> bool:
        if not value:
            raise ValueError("Подтвердите экспорт после предпросмотра.")
        return value


class ScheduleWeekPayload(ScheduleExportPayload):
    week_start: str


class SchoolTemplateSelectPayload(BaseModel):
    expected_revision: int = Field(ge=1)
    expected_current_id: str | None = None
    expected_current_revision: int | None = Field(default=None, ge=1)
    expected_candidate_hash: str
    acknowledge_problems: bool = False


class SchoolTemplateBaselineApprovalPayload(BaseModel):
    expected_revision: int = Field(ge=1)
    expected_payload_hash: str
    expected_missing_revision: int = Field(ge=1)
    expected_missing_payload_hash: str
    acknowledge_missing_history: bool = False
    acknowledge_problems: bool = False


class SchoolTemplateRollbackPayload(BaseModel):
    history_id: str


class SchoolTemplateNormalizePayload(BaseModel):
    expected_revision: int = Field(ge=1)
    expected_source_hash: str
    expected_plan_hash: str


class SelectedScheduleWarning(BaseModel):
    lesson_id: str = Field(min_length=1, max_length=180)
    field: Literal["teacher_identity_warning", "teacher_assignment_warning", "elective_scope_warning",
                   "lunch_scope_warning"]


class SelectedScheduleWarningsPayload(SchoolTemplateNormalizePayload):
    selected: list[SelectedScheduleWarning] = Field(min_length=1, max_length=200)


class ScheduleTermComparisonPosition(BaseModel):
    expected_revision: int = Field(ge=1)
    key: str = Field(min_length=1, max_length=360)


class ScheduleTermComparisonApplyPayload(ScheduleTermComparisonPosition):
    choice: Literal["original", "sheet", "current"]
    preview_token: str = Field(min_length=64, max_length=64)


class ScheduleTermComparisonDecisionPayload(ScheduleTermComparisonPosition):
    action: Literal["accept", "reject", "defer"]
    reason: str = Field(min_length=1, max_length=1000)
    lesson_id: str | None = Field(default=None, min_length=1, max_length=200)


class ScheduleAudiencePreviewPayload(BaseModel):
    audience: dict
    occupied_audiences: list[dict] = Field(default_factory=list)


class ScheduleImportDraftPayload(BaseModel):
    week_start: str
    expected_revision: int
    proposed_changes: list[dict]
    source_context: dict
    scope_kind: str = "week"
    scope_key: str | None = None


class ScheduleConfirmTemplatePayload(BaseModel):
    expected_version_id: str


def _process_finalized_journal_cycle(database: Database, settings: Any, report: dict[str, Any] | None) -> bool:
    if not report:
        return False
    try:
        from backend.services.journal_notifications import process_journal_cycle
        process_journal_cycle(database, settings, report)
        database.mark_journal_cycle_notification_processed(str(report["id"]))
        return True
    except Exception as error:
        logger.error("Failed to process journal cycle notification cycle_id=%s error_type=%s",
                     report.get("id"), type(error).__name__)
        return False


def _record_journal_cycle_enqueue_failure(database: Database, settings: Any, cycle_id: str, job: dict[str, Any], run_id: Any) -> None:
    database.finish_journal_sync(run_id, status="error", error="Journal cycle worker could not be queued")
    report = database.record_journal_school_cycle_job(
        cycle_id, str(job["spreadsheet_id"]),
        {"status": "error", "code": "workbook_sync_failed", "grade": job.get("grade"),
         "term_number": job.get("term_number"), "previous_data_preserved": True},
        run_id=run_id,
    )
    _process_finalized_journal_cycle(database, settings, report)


def _refresh_grade_journal_background(database: Database, settings: Any, grade: int, spreadsheet_id: str, run_id: Any, actor_id: Any = None, trigger_kind: str = "manual", term_number: int | None = None, cycle_id: str | None = None) -> None:
    try:
        result = refresh_grade_journal(database, settings, grade, spreadsheet_id=spreadsheet_id, trigger_kind=trigger_kind, run_id=run_id, term_number=term_number)
        tabs = result.get("tabs", [])
        success_count = sum(item.get("status") == "success" for item in tabs)
        failed_count = sum(item.get("status") == "error" for item in tabs)
        run_status = {"success": "success", "blocked": "error", "failed": "error"}.get(result.get("status"), "partial")
        database.finish_journal_sync(run_id, status=run_status, counts={"completed_tabs": len(tabs), "total_tabs": len(tabs), "succeeded": success_count, "failed": failed_count, "skipped": sum(tab.get("status") == "skipped" for tab in tabs), "excluded": sum(tab.get("status") == "excluded" for tab in tabs), **({"not_imported": sum(tab.get("status") == "not_imported" for tab in tabs)} if term_number is not None else {})})
        if cycle_id:
            sources = {str(item.get("sheet_id")): item for item in database.journal_source_sync_settings(spreadsheet_id)
                       if int(item.get("grade") or -1) == int(grade)}
            safe_tabs = []
            seen_sheet_ids = set()
            for tab in tabs:
                entry = dict(tab)
                seen_sheet_ids.add(str(entry.get("sheet_id")))
                source = sources.get(str(tab.get("sheet_id")))
                if source:
                    entry["source_id"] = source.get("id")
                    entry["last_synced_at"] = source.get("last_synced_at")
                    if entry.get("status") == "skipped" and source.get("sync_mode") == "deferred":
                        entry["status"] = "deferred"
                    elif entry.get("status") == "skipped" and (source.get("sync_mode") == "excluded" or source.get("excluded_from_journals")):
                        entry["status"] = "excluded"
                    if entry.get("status") == "error":
                        entry["error_code"] = entry.get("error_code") or source.get("last_error_code")
                        entry["error_details"] = entry.get("error_details") or source.get("last_error_details")
                        entry["previous_data_preserved"] = True
                if entry.get("status") == "error":
                    entry["diagnostic_fingerprint"] = hashlib.sha256(json.dumps(
                        {"code": entry.get("error_code") or entry.get("code"), "details": entry.get("error_details")},
                        ensure_ascii=False, sort_keys=True, default=str).encode("utf-8")).hexdigest()
                entry["sheet_title"] = entry.get("sheet_title") or entry.get("subject")
                safe_tabs.append(entry)
            for sheet_id, source in sources.items():
                if sheet_id in seen_sheet_ids or source.get("period_status") != "current":
                    continue
                if term_number is not None and source.get("term_number") != term_number:
                    continue
                mode = source.get("sync_mode") or ("excluded" if source.get("excluded_from_journals") else "auto" if source.get("auto_sync_enabled") else "manual")
                if mode == "deferred":
                    status = "deferred"
                elif mode == "excluded" or source.get("excluded_from_journals"):
                    status = "excluded"
                elif trigger_kind == "scheduled" and mode != "auto":
                    status = "skipped"
                else:
                    continue
                safe_tabs.append({"source_id": source.get("id"), "sheet_id": source.get("sheet_id"),
                                  "grade": grade, "subject": source.get("subject"),
                                  "sheet_title": source.get("sheet_title"), "term_number": source.get("term_number"),
                                  "status": status, "last_synced_at": source.get("last_synced_at"),
                                  "previous_data_preserved": True,
                                  "diagnostics": {"rows": [], "columns": [], "cells": []}})
            report = database.record_journal_school_cycle_job(cycle_id, spreadsheet_id,
                {"status": "success", "subject": result.get("subject"), "sheet_title": result.get("spreadsheet_title"), "tabs": safe_tabs}, run_id=run_id)
            _process_finalized_journal_cycle(database, settings, report)
        if trigger_kind == "manual" and actor_id is not None:
            try:
                database.record_audit_event("journal_sync.completed", "journal_sync", {"spreadsheet_id": spreadsheet_id, "grade": grade, "status": run_status}, actor_id)
            except Exception:
                logger.exception("Failed to record completed journal sync audit event run_id=%s", run_id)
    except Exception as error:
        logger.error("Background journal refresh failed grade=%s run_id=%s error_type=%s", grade, run_id, type(error).__name__)
        message = str(error) if isinstance(error, (GoogleLiveError, ValueError, RuntimeError)) else f"Unexpected journal refresh failure: {type(error).__name__}"
        try:
            database.finish_journal_sync(run_id, status="error", error=message[:1000])
            if cycle_id:
                code = "workbook_sync_failed"
                if isinstance(error, GoogleApiError):
                    if error.status == 401 or error.error_code == "invalid_grant":
                        code = "google_authorization"
                    elif error.status == 403 and (error.reason in {"insufficientPermissions", "permissionDenied"} or error.error_code == "forbidden"):
                        code = "google_access"
                    else:
                        code = "temporary_google_error"
                elif isinstance(error, GoogleLiveError):
                    from backend.services.google_sync_service import _journal_error_diagnostic
                    classified = _journal_error_diagnostic(error).get("code")
                    code = classified if classified in {"google_authorization", "google_access", "temporary_google_error", "integration_unavailable", "temporary_server_error"} else "integration_unavailable"
                report = database.record_journal_school_cycle_job(cycle_id, spreadsheet_id,
                    {"status": "error", "code": code, "grade": grade, "term_number": term_number,
                     "previous_data_preserved": True, "diagnostics": {"rows": [], "columns": [], "cells": []}}, run_id=run_id)
                _process_finalized_journal_cycle(database, settings, report)
        except Exception:
            logger.exception("Failed to finalize journal sync run_id=%s after refresh failure", run_id)


def _connected_current_journal_refresh_plan(rows: list[dict[str, Any]], *, require_auto: bool = False) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Select connected operational workbooks without discovering new tabs."""
    grouped: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        spreadsheet_id = str(row.get("spreadsheet_id") or "").strip()
        if spreadsheet_id:
            grouped.setdefault(spreadsheet_id, []).append(row)

    jobs: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    for spreadsheet_id, sources in grouped.items():
        grades = {int(row["grade"]) for row in sources if row.get("grade") is not None}
        if len(grades) != 1:
            skipped.append({"spreadsheet_id": spreadsheet_id, "reason": "mixed_grade_source"})
            continue
        grade = next(iter(grades))
        if grade not in range(5, 12):
            skipped.append({"spreadsheet_id": spreadsheet_id, "grade": grade, "reason": "unsupported_grade"})
            continue
        connected = [row for row in sources if (
            row.get("academic_year") == "2026/27"
            and row.get("term_number") is not None
            and row.get("last_synced_at") is not None
            and not row.get("classification")
            and not row.get("excluded_from_journals")
            and (row.get("sync_mode") or ("auto" if row.get("auto_sync_enabled") else "manual")) not in {"deferred", "excluded"}
            and (not require_auto or (row.get("sync_mode") or ("auto" if row.get("auto_sync_enabled") else "manual")) == "auto")
        )]
        from backend.services.journal_periods import valid_journal_period
        eligible = [row for row in connected if row.get("period_status") == "current"]
        terms = {int(row["term_number"]) for row in eligible}
        if len(terms) > 1:
            skipped.append({"spreadsheet_id": spreadsheet_id, "grade": grade, "reason": "ambiguous_current_period"})
            continue
        term_number = next(iter(terms)) if terms else None
        if term_number is not None and not valid_journal_period(grade, term_number):
            skipped.append({"spreadsheet_id": spreadsheet_id, "grade": grade, "reason": "unsupported_current_period"})
            continue
        if not eligible or term_number is None:
            skipped.append({"spreadsheet_id": spreadsheet_id, "grade": grade, "reason": "no_connected_current_sources"})
            continue
        jobs.append({"spreadsheet_id": spreadsheet_id, "grade": grade, "term_number": term_number})
    jobs.sort(key=lambda item: (item["grade"], item["spreadsheet_id"]))
    skipped.sort(key=lambda item: (item.get("grade", 99), item["spreadsheet_id"]))
    return jobs, skipped


def _expand_journal_cycle_skips(rows: list[dict[str, Any]], skipped: list[dict[str, Any]], *, require_auto: bool) -> list[dict[str, Any]]:
    expanded: list[dict[str, Any]] = []
    for entry in skipped:
        if entry.get("reason") != "no_connected_current_sources":
            expanded.append(entry)
            continue
        matches = [row for row in rows if str(row.get("spreadsheet_id")) == str(entry.get("spreadsheet_id"))
                   and (entry.get("grade") is None or int(row.get("grade") or -1) == int(entry["grade"]))
                   and row.get("academic_year") == "2026/27" and row.get("period_status") == "current"]
        items = []
        for source in matches:
            mode = source.get("sync_mode") or ("excluded" if source.get("excluded_from_journals") else "auto" if source.get("auto_sync_enabled") else "manual")
            status = "deferred" if mode == "deferred" else "excluded" if mode == "excluded" or source.get("excluded_from_journals") else "skipped"
            items.append({"source_id": source.get("id"), "spreadsheet_id": source.get("spreadsheet_id"),
                          "grade": source.get("grade"), "subject": source.get("subject"),
                          "sheet_title": source.get("sheet_title"), "term_number": source.get("term_number"),
                          "last_synced_at": source.get("last_synced_at"), "status": status,
                          "code": "not_scheduled" if status == "skipped" and require_auto else None})
        expanded.extend(items or [entry])
    return expanded


def create_router(database: Database) -> APIRouter:
    async def reject_preview_writes(request: Request):
        if (request.headers.get("x-preview-id") or request.headers.get("x-student-preview-id")) and request.method.upper() not in {"GET", "HEAD", "OPTIONS"}:
            # Lifecycle end is an authenticated admin action and does not use a preview header.
            raise HTTPException(status_code=403, detail="Preview sessions are read-only")

    router = APIRouter(prefix="/api", dependencies=[Depends(reject_preview_writes)])
    from backend.services.consolidated_workspace import isolated_consolidation_enabled, require_consolidated_admin

    def authenticate(init_data: str | None, dev_auth: str | None, telegram_header: str | None = None, browser_session: str | None = None):
        browser_token = browser_session or (dev_auth.removeprefix("browser:") if dev_auth and dev_auth.startswith("browser:") else None)
        if browser_token and not (telegram_header or init_data):
            session = database.get_admin_browser_session(browser_token)
            if not session:
                raise HTTPException(status_code=401, detail="Admin browser session is invalid or expired")
            return {"id": session["telegram_user_id"], "user_id": session["user_id"], "role": "admin", "browser_session": True, "browser_session_token": browser_token}
        try:
            return resolve_auth(telegram_header or init_data, dev_auth)
        except AuthError as error:
            raise HTTPException(status_code=401, detail=str(error)) from error

    def authenticated_user(telegram_user: dict):
        if telegram_user.get("browser_session"):
            return database.get_access_subject(user_id=telegram_user["user_id"])
        return live_telegram_subject(database, telegram_user)

    def require_role(telegram_user: dict, role: str):
        user = authenticated_user(telegram_user)
        if not user or role not in user["roles"]:
            raise HTTPException(status_code=403, detail=f"{role.capitalize()} role required")
        return user

    def access_call(operation, *args, **kwargs):
        try:
            return operation(database, *args, **kwargs)
        except AccessError as error:
            raise HTTPException(status_code=error.status, detail=str(error)) from error

    def notify_claim(background: BackgroundTasks, claim: dict) -> None:
        settings = get_settings()
        if settings.telegram_bot_token:
            background.add_task(notify_registration_result, settings.telegram_bot_token,
                                claim["telegram_user_id"], claim["status"], claim["reason"], settings.frontend_public_url)

    def canonical_backend_enabled() -> bool:
        return get_settings().schedule_backend == "canonical"

    def canonical_admin_backend_enabled() -> bool:
        """Allow read-only admin shadow work without enabling user projections."""
        return get_settings().schedule_backend in {"canonical_shadow", "canonical"}

    def google_reconnect_ready(settings: Any) -> bool:
        if not (settings.google_oauth_client_id and settings.google_oauth_client_secret and settings.google_oauth_redirect_uri and settings.google_oauth_token_encryption_key):
            return False
        redirect = urlparse(settings.google_oauth_redirect_uri)
        if redirect.path != "/api/integrations/google/callback":
            return False
        frontend = urlparse(settings.frontend_public_url or "")
        if not frontend.netloc or frontend.scheme not in {"http", "https"}:
            return False
        frontend_origin = f"{frontend.scheme}://{frontend.netloc}"
        allowed_origins = set()
        for configured_origin in settings.cors_origins:
            parsed_origin = urlparse(configured_origin)
            if parsed_origin.scheme and parsed_origin.netloc:
                allowed_origins.add(f"{parsed_origin.scheme}://{parsed_origin.netloc}")
        if frontend_origin not in allowed_origins:
            return False
        if settings.app_env == "production":
            backend = urlparse(settings.backend_public_url or "")
            return redirect.scheme == "https" and bool(backend.netloc) and redirect.netloc == backend.netloc and frontend.scheme == "https"
        return redirect.scheme == "http" and redirect.hostname in {"localhost", "127.0.0.1"} and frontend.scheme == "http" and frontend.hostname in {"localhost", "127.0.0.1"}

    def google_callback_page(title: str, message: str, status_code: int = 200, *, oauth_result: str | None = None, keep_open: bool = False) -> HTMLResponse:
        settings = get_settings()
        return_url = (settings.frontend_public_url or "").rstrip("/") + "/admin/settings"
        return_link = f'<p><a href="{escape(return_url, quote=True)}">Вернуться в My Island</a></p>' if return_url else "<p>Можно закрыть эту вкладку и вернуться в админку.</p>"
        frontend_origin = ""
        try:
            candidate = urlparse(settings.frontend_public_url or "")
            if candidate.scheme in {"http", "https"} and candidate.netloc:
                frontend_origin = candidate.scheme + "://" + candidate.netloc
        except ValueError:
            pass
        notification = ""
        if oauth_result and frontend_origin:
            payload = {"type": "my-island-google-oauth", "status": oauth_result}
            if keep_open:
                payload.update(status="classroom_error", message=message)
            close_script = "" if keep_open else "setTimeout(()=>window.close(),150);"
            notification = (
                "<script>if(window.opener){window.opener.postMessage("
                + json.dumps(payload).replace("<", "\\u003c")
                + ","
                + json.dumps(frontend_origin).replace("<", "\\u003c")
                + f");{close_script}}}</script>"
            )
        body = f'<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>{escape(title)}</title><main style="font:16px system-ui;max-width:620px;margin:12vh auto;padding:24px;color:#164b50"><h1>{escape(title)}</h1><p>{escape(message)}</p>{return_link}</main>{notification}'
        return HTMLResponse(body, status_code=status_code, headers={
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        })

    def verify_google_status(settings: Any) -> dict[str, Any]:
        if settings.google_sheets_auth_mode == "service_account":
            from backend.services.google_integration_status import sheets_status
            return {**sheets_status(settings, database), "reconnect_available": False}
        config = google_config(settings)
        reconnect_available = google_reconnect_ready(settings)
        if not config.oauth_ready or not settings.google_oauth_token_encryption_key:
            return {"status": "configuration_missing", "account_email": None, "reconnect_available": False, "message": "На сервере не настроены Google OAuth или шифрование токена."}
        store = GoogleTokenStore(database=database, encryption_key=settings.google_oauth_token_encryption_key)
        try:
            token = store.load()
        except GoogleLiveError:
            return {"status": "reauthorization_required", "account_email": None, "reconnect_available": reconnect_available, "message": "Сохранённые данные Google не читаются. Переподключите аккаунт."}
        if not token or not token.get("refresh_token"):
            return {"status": "reauthorization_required", "account_email": None, "reconnect_available": reconnect_available, "message": "Серверный Google аккаунт не подключён."}
        client = GoogleLiveClient(config, token, store)
        try:
            profile = client.refresh_access_token(settings.google_oauth_allowed_email)
            account = str(profile.get("email") or "").strip().casefold()
        except GoogleApiError as error:
            if error.error_code == "invalid_grant":
                return {"status": "reauthorization_required", "account_email": None, "reconnect_available": reconnect_available, "message": "Google отклонил долгосрочный доступ. Переподключите аккаунт."}
            if error.status == 403 and error.reason == "insufficientPermissions":
                return {"status": "insufficient_permissions", "account_email": None, "reconnect_available": reconnect_available, "message": "Google не выдал необходимые разрешения."}
            return {"status": "temporary_error", "account_email": None, "reconnect_available": reconnect_available, "message": "Google временно не ответил. Повторите проверку позже."}
        except GoogleLiveError as error:
            message = str(error)
            is_wrong_account = "Подключите аккаунт" in message
            return {"status": "reauthorization_required" if is_wrong_account else "temporary_error", "account_email": None, "reconnect_available": reconnect_available, "message": message if is_wrong_account else "Не удалось проверить Google. Повторите попытку позже."}

        granted = set(str(client.token.get("scope") or "").split())
        if not granted.intersection({SHEETS_READ_SCOPE, SHEETS_WRITE_SCOPE}):
            return {"status": "insufficient_permissions", "account_email": account, "reconnect_available": reconnect_available, "message": "Аккаунту не разрешено читать Google Таблицы."}
        journal_check = {"status": "checked", "title": None}
        try:
            metadata = client.spreadsheet(CURRENT_JOURNAL_SPREADSHEETS[9])
            journal_check["title"] = str((metadata.get("properties") or {}).get("title") or "") or None
        except GoogleApiError as error:
            if error.status == 403 and error.reason == "insufficientPermissions":
                return {"status": "insufficient_permissions", "account_email": account, "reconnect_available": reconnect_available, "message": "У Google аккаунта нет разрешения читать журнал девятого класса.", "journal": {"status": "insufficient_permissions"}}
            if error.status in {403, 404}:
                return {"status": "spreadsheet_access_denied", "account_email": account, "reconnect_available": reconnect_available, "message": "Токен действителен, но у выбранного Google аккаунта нет доступа к журналу девятого класса.", "journal": {"status": "access_denied"}}
            return {"status": "temporary_error", "account_email": account, "reconnect_available": reconnect_available, "message": "Google Таблицы временно не ответили."}
        except GoogleLiveError:
            return {"status": "temporary_error", "account_email": account, "reconnect_available": reconnect_available, "message": "Не удалось проверить журнал. Повторите попытку позже."}

        schedule_check = None
        schedule_id = settings.google_sheets_spreadsheet_id
        if schedule_id and schedule_id != CURRENT_JOURNAL_SPREADSHEETS[9]:
            try:
                schedule_metadata = client.spreadsheet(schedule_id)
                schedule_check = {"status": "checked", "title": str((schedule_metadata.get("properties") or {}).get("title") or "") or None}
            except GoogleApiError as error:
                schedule_check = {"status": "access_denied" if error.status in {403, 404} else "temporary_error"}
            except GoogleLiveError:
                schedule_check = {"status": "temporary_error"}
        return {
            "status": "connected",
            "account_email": account,
            "reconnect_available": reconnect_available,
            "message": f"Google проверен: доступ к журналу подтверждён для {account}.",
            "journal": journal_check,
            "schedule_source": schedule_check,
            "capabilities": {
                "sheets_read": bool(granted.intersection({SHEETS_READ_SCOPE, SHEETS_WRITE_SCOPE})),
                "sheets_write": SHEETS_WRITE_SCOPE in granted,
                "classroom_read": not missing_classroom_read_scopes(granted),
            },
        }

    @router.post("/admin/auth/challenge")
    def create_admin_browser_challenge(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        challenge = database.create_admin_login_challenge(actor["id"])
        if challenge is None:
            raise HTTPException(status_code=429, detail="Попробуйте запросить код через минуту.")
        code, expires_at = challenge
        database.record_audit_event("admin_auth.challenge_created", "admin_browser_session", {"expires_at": expires_at}, actor["id"])
        return {"code": code, "expires_at": expires_at, "single_use": True}

    @router.post("/admin/google/reconnect")
    def google_reconnect_start(schedule_export: bool = False, integration: str = "google", init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        settings = get_settings()
        if not google_reconnect_ready(settings):
            raise HTTPException(status_code=503, detail="Самостоятельное переподключение Google ещё не настроено на сервере")
        state = secrets.token_urlsafe(32)
        if integration not in {"google", "classroom"}:
            raise HTTPException(status_code=400, detail="Unknown Google integration")
        database.create_google_oauth_state(hashlib.sha256(state.encode("utf-8")).hexdigest(), actor["id"], int(time.time()) + 600, integration=integration)
        authorization_url = build_google_authorization_url(settings, state, prompt="consent select_account", schedule_export=schedule_export, integration=integration)
        database.record_audit_event("google_oauth.reconnect_started", "google_oauth", {"expires_in_seconds": 600, "integration": integration}, actor["id"])
        return {"authorization_url": authorization_url, "expires_in_seconds": 600}

    @router.get("/integrations/google/callback", response_class=HTMLResponse)
    def google_reconnect_callback(state: str = "", code: str | None = None, error: str | None = None):
        state_record = database.consume_google_oauth_state(hashlib.sha256(state.encode("utf-8")).hexdigest()) if state else None
        if state_record is None:
            return google_callback_page("Не удалось переподключить Google", "Ссылка устарела или уже использована. Вернитесь в админку и начните подключение заново.", 400, oauth_result="error", keep_open=True)
        actor_id = state_record["actor_user_id"] if isinstance(state_record,dict) else state_record
        integration = state_record.get("integration", "google") if isinstance(state_record,dict) else "google"
        classroom = integration == "classroom"
        if error:
            database.record_audit_event("google_oauth.reconnect_cancelled", "google_oauth", {"provider_error": error[:80]}, actor_id)
            return google_callback_page("Подключение не завершено", ("Доступ Google не был подтверждён. Вернитесь в админку и начните подключение заново." if classroom else
                                         "Доступ Google не был подтверждён. Текущее подключение не изменено."),
                                        400, oauth_result="cancelled", keep_open=classroom)
        if not code:
            return google_callback_page("Не удалось переподключить Google", ("Google не вернул код авторизации. Запустите переподключение заново." if classroom else
                                         "Google не вернул код авторизации. Текущее подключение не изменено."),
                                        400, oauth_result="error", keep_open=classroom)
        settings = get_settings()
        if not google_reconnect_ready(settings):
            return google_callback_page("Подключение не настроено", "Администратору сервера нужно завершить одноразовую настройку OAuth.", 503, oauth_result="error", keep_open=classroom)
        operation = "oauth.token"
        try:
            token = exchange_code(google_config(settings), code)
            if not token.get("refresh_token"):
                raise GoogleLiveError("Google did not issue a refresh token" if not classroom else
                                      "Google не выдал токен для повторного доступа. Начните подключение заново и подтвердите доступ.")
            scopes = set(str(token.get("scope") or "").split())
            if integration == "classroom":
                missing_scopes = missing_classroom_read_scopes(scopes)
                if missing_scopes:
                    message = "Google не предоставил необходимые разрешения Classroom"
                    database.record_audit_event("google_oauth.reconnect_failed", "google_oauth", {
                        "integration": "classroom",
                        "reason": message,
                        "missing_scopes": missing_scopes,
                        "scope_field_present": "scope" in token,
                    }, actor_id)
                    return google_callback_page("Подключение не завершено",
                                                message + ". Вернитесь в админку и подтвердите все права Classroom на чтение.",
                                                400, oauth_result="error", keep_open=True)
            elif not scopes.intersection({SHEETS_READ_SCOPE, SHEETS_WRITE_SCOPE}):
                raise GoogleLiveError("Google не предоставил доступ на чтение Google Таблиц")
            store = GoogleTokenStore(database=database, encryption_key=settings.google_oauth_token_encryption_key,
                                     credential_key="classroom" if integration == "classroom" else "primary")
            client = GoogleLiveClient(google_config(settings), token, store)
            operation = "oauth.userinfo"
            account = str(client.userinfo().get("email") or "").strip().casefold()
            if not account or account != settings.google_oauth_allowed_email:
                raise GoogleLiveError(f"Подключите аккаунт {settings.google_oauth_allowed_email}")
            if classroom:
                verify_classroom_coursework_read(client)
            else:
                client.spreadsheet(CURRENT_JOURNAL_SPREADSHEETS[9])
            store.save(client.token if classroom else token, updated_by=actor_id, account_email=account)
        except ClassroomReadError as exc:
            database.record_audit_event("google_oauth.reconnect_failed", "google_oauth", {
                "integration": "classroom", **exc.audit_details(),
            }, actor_id)
            return google_callback_page("Подключение не завершено", str(exc), 400, oauth_result="error", keep_open=True)
        except GoogleApiError as exc:
            if classroom:
                diagnostic = ClassroomReadError(operation, classroom_provider_reason(exc), exc.status)
                database.record_audit_event("google_oauth.reconnect_failed", "google_oauth", {
                    "integration": "classroom", **diagnostic.audit_details(),
                }, actor_id)
                return google_callback_page("Подключение не завершено", str(diagnostic), 400, oauth_result="error", keep_open=True)
            if exc.status == 403 and exc.reason == "insufficientPermissions":
                message = "Google не выдал право чтения таблиц. Запустите переподключение и подтвердите доступ к Google Таблицам."
            elif exc.status in {403, 404}:
                message = f"У аккаунта {settings.google_oauth_allowed_email} нет доступа к журналу девятого класса. Откройте таблицу и предоставьте этому аккаунту доступ."
            else:
                message = "Google временно не ответил при проверке журнала. Попробуйте позже."
            database.record_audit_event("google_oauth.reconnect_failed", "google_oauth", {"reason": str(exc)[:180]}, actor_id)
            return google_callback_page("Подключение не завершено", message, 400, oauth_result="error")
        except GoogleLiveError as exc:
            database.record_audit_event("google_oauth.reconnect_failed", "google_oauth", {"reason": str(exc)[:180]}, actor_id)
            message = str(exc)
            if classroom:
                message += " Вернитесь в админку и начните подключение заново."
            return google_callback_page("Подключение не завершено", message, 400, oauth_result="error", keep_open=classroom)
        database.record_audit_event("google_oauth.reconnected", "google_oauth", {"account_email": account, "granted_scopes": sorted(scopes), "integration": integration}, actor_id)
        success_message = (f"Доступ к Google Classroom подтверждён для {account}. Токен сохранён отдельно от Google Таблиц." if integration == "classroom"
                           else f"Доступ к журналу подтверждён для {account}. Токен сохранён защищённо.")
        return google_callback_page("Google подключён", success_message, oauth_result="success")

    @router.post("/telegram/webhook")
    async def telegram_webhook(request: Request, x_telegram_bot_api_secret_token: str | None = Header(default=None, alias="X-Telegram-Bot-Api-Secret-Token")):
        settings = get_settings()
        if not settings.telegram_webhook_secret or not x_telegram_bot_api_secret_token or not hmac.compare_digest(
            x_telegram_bot_api_secret_token.encode("utf-8"), settings.telegram_webhook_secret.encode("utf-8")
        ):
            raise HTTPException(status_code=403, detail="Telegram webhook is not authorized")
        try:
            update = await request.json()
        except Exception as error:
            raise HTTPException(status_code=400, detail="Telegram update must be valid JSON") from error
        await run_in_threadpool(handle_telegram_update, database, update, settings.telegram_bot_token, settings.frontend_public_url)
        return {"ok": True}

    @router.post("/admin/auth/exchange")
    def exchange_admin_browser_code(payload: BrowserCodePayload, response: Response, request: Request):
        login_db = Database(database_url=database.database_url) if isinstance(database, SchoolPreviewDatabase) else database
        if not login_db.rate_limit_admin_exchange(request.client.host if request.client else "unknown"):
            raise HTTPException(status_code=429, detail="Слишком много попыток. Попробуйте через минуту.")
        consumed = database.consume_admin_login_challenge(payload.code.strip())
        if not consumed:
            raise HTTPException(status_code=401, detail="Admin login code is invalid, expired, or already used")
        session_token, user_id = consumed
        user = database.get_access_subject(user_id=user_id)
        if not user or "admin" not in user["roles"] or not database.get_admin_browser_session(session_token):
            database.revoke_admin_browser_session(session_token)
            raise HTTPException(status_code=403, detail="Admin role required")
        settings = get_settings()
        response.set_cookie(
            "my_island_admin_session",
            session_token,
            max_age=86400 * 7,
            httponly=True,
            secure=settings.app_env == "production",
            samesite="none" if settings.app_env == "production" else "lax",
            path="/",
        )
        # ChatGPT-hosted Sites call the Render API cross-site. Partitioned cookies
        # keep the HttpOnly session available in browsers that block unpartitioned
        # third-party cookies. Starlette only exposes this flag on Python 3.14+;
        # append the attribute explicitly so the current Render runtime remains
        # supported.
        if settings.app_env == "production" and response.raw_headers and response.raw_headers[-1][0] == b"set-cookie":
            name, value = response.raw_headers[-1]
            response.raw_headers[-1] = (name, value + b"; Partitioned")
        database.record_audit_event("admin_auth.login", "admin_browser_session", {"transport": "browser"}, user_id)
        return {
            "state": "approved",
            "user": {"id": user["id"], "role": "admin", "roles": user["roles"], "identity_id": user["identity_id"]},
            # The HttpOnly cookie remains the primary transport. This browser-origin
            # fallback is needed for hosted sites that block
            # cross-site cookies; the frontend keeps it in sessionStorage only.
            "browser_session_token": session_token,
        }

    @router.get("/admin/auth/session")
    def admin_browser_session(x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), my_island_admin_session: str | None = Cookie(default=None)):
        telegram_user = authenticate(None, x_dev_auth, telegram_header=x_telegram_init_data, browser_session=my_island_admin_session)
        user = require_role(telegram_user, "admin")
        return {"state": "approved", "mode": "browser" if my_island_admin_session or telegram_user.get("browser_session") else "telegram", "user": {"id": user["id"], "role": "admin", "roles": user["roles"], "identity_id": user["identity_id"]}}

    @router.post("/admin/auth/logout")
    def admin_browser_logout(response: Response, x_dev_auth: str | None = Header(default=None), my_island_admin_session: str | None = Cookie(default=None)):
        browser_token = my_island_admin_session or (x_dev_auth.removeprefix("browser:") if x_dev_auth and x_dev_auth.startswith("browser:") else None)
        if browser_token:
            session = database.get_admin_browser_session(browser_token)
            if session:
                database.revoke_admin_browser_session(browser_token)
                database.record_audit_event("admin_auth.logout", "admin_browser_session", {"transport": "browser"}, session["user_id"])
        response.delete_cookie("my_island_admin_session", path="/")
        return {"state": "logged_out"}

    def student_subject(telegram_user: dict, preview_id: str | None):
        actor = authenticated_user(telegram_user)
        if preview_id:
            if not actor or "admin" not in actor["roles"]:
                raise HTTPException(status_code=403, detail="Admin role required for student preview")
            preview = database.get_active_student_preview(preview_id, actor["id"])
            if not preview:
                raise HTTPException(status_code=403, detail="Student preview is invalid or expired")
            legacy_target = database.get_user_by_id(preview["target_user_id"]) if preview and not preview["target_identity_id"] else None
            identity_id = preview["target_identity_id"] or (legacy_target["identity_id"] if legacy_target else None)
            if not identity_id:
                raise HTTPException(status_code=403, detail="Student preview has no confirmed identity")
            target = database.get_student_identity(identity_id)
            canonical = database.get_identity(target["identity_id"]) if target and target["identity_id"] else None
            if not target or not canonical or canonical["status"] != "active" or target["kind"] != "student":
                raise HTTPException(status_code=403, detail="Student preview is invalid or expired")
            return target
        if not actor or not actor["identity_id"] or "student" not in actor["roles"]:
            raise HTTPException(status_code=403, detail="Identity approval required before personal data access")
        return actor

    def preview_subject(telegram_user: dict, preview_id: str | None, role: str):
        actor = authenticated_user(telegram_user)
        if not actor or "admin" not in actor["roles"]:
            raise HTTPException(status_code=403, detail="Admin role required for preview")
        preview = database.get_active_student_preview(preview_id, actor["id"]) if preview_id else None
        identity_id = preview["target_identity_id"] if preview else None
        target = database.get_identity(identity_id) if identity_id else None
        if not target or target["kind"] != role or target["status"] != "active":
            raise HTTPException(status_code=403, detail="Preview is invalid, expired, or has the wrong role")
        return {"id": f"identity:{target['id']}", "identity_id": target["id"], "role": role,
                "display_name": target["display_name"], "class_name": target["class_name"], "kind": target["kind"]}

    def preview_teacher_groups(user: dict) -> list[dict[str, Any]]:
        return database.list_teacher_groups(user["id"])

    @router.post("/auth/session")
    def session(payload: SessionPayload, request: Request, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(payload.init_data, x_dev_auth, x_telegram_init_data)
        selected_role = payload.role if payload.role in {"student", "teacher", "admin"} else "student"
        if telegram_user.get("dev") and telegram_user.get("role") in {"admin", "teacher"}:
            selected_role = telegram_user["role"]
        settings = get_settings()
        if not telegram_user.get("browser_session") and not isinstance(database, SchoolPreviewDatabase):
            if settings.telegram_bootstrap_user_ids or settings.local_test_mode:
                bootstrap_manager(database, settings.telegram_bootstrap_user_ids, local_test=settings.local_test_mode)
            if not telegram_user.get("dev"):
                database.register_telegram_contact(telegram_user)
        user = authenticated_user(telegram_user)
        if not user:
            raise HTTPException(status_code=403, detail="An existing school account is required")
        roles = user["roles"]
        if selected_role not in roles:
            selected_role = user["role"] or "student"
        if user["access_revoked_at"] is not None:
            state = "revoked"
        elif user.get("stale_telegram"):
            state = "reopen_telegram"
        elif roles:
            state = "approved"
        else:
            state = "needs_identity"
        return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": state,
                "bot_username": settings.telegram_bot_username or getattr(request.app.state, "telegram_bot_username", None),
                "user": {"id": user["id"], "role": selected_role, "primary_role": selected_role,
                         "roles": roles, "identity_id": user["identity_id"] if roles else None}}

    @router.post("/identity/claim")
    def create_identity_claim(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        authenticate(init_data, x_dev_auth, x_telegram_init_data)
        # Collect applicant-supplied details in Telegram without probing the roster.
        raise HTTPException(status_code=410, detail="Пожалуйста, подайте заявку через школьного Telegram-бота.")

    @router.get("/student/today")
    def student_today(day: str | None = None, summary_only: bool = False, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_student_preview_id: str | None = Header(default=None, alias="X-Student-Preview-Id"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = student_subject(telegram_user, x_preview_id or x_student_preview_id)
        requested_day = day or date.today().isoformat()
        try:
            date.fromisoformat(requested_day)
        except ValueError as error:
            raise HTTPException(status_code=400, detail="day must be ISO date") from error
        if summary_only:
            return {"announcements": [dict(row) for row in database.list_active_announcements(f"identity:{user['identity_id']}", "student")]}
        if not canonical_backend_enabled():
            return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": "canonical_backend_disabled", "schedule": [], "day_block": None, "schedule_issues": [], "homework": database.list_classroom_items_for_student(user["identity_id"]), "announcements": [dict(row) for row in database.list_active_announcements(f"identity:{user['identity_id']}", "student")]}
        projection = student_campus_projection(database, user["identity_id"], requested_day)
        schedule = [item for item in projection.get("items", []) if item.get("date") == requested_day]
        return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": projection.get("status"), "schedule": schedule, "day_block": None, "schedule_issues": projection.get("issues", []), "homework": database.list_classroom_items_for_student(user["identity_id"]), "announcements": [dict(row) for row in database.list_active_announcements(f"identity:{user['identity_id']}", "student")]}

    @router.get("/student/grades")
    def student_grades(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_student_preview_id: str | None = Header(default=None, alias="X-Student-Preview-Id"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = student_subject(telegram_user, x_preview_id or x_student_preview_id)
        return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": "approved", "items": [dict(row) for row in database.list_official_grades_for_user(f"identity:{user['identity_id']}")]}

    @router.get("/student/journals")
    def student_journals(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_student_preview_id: str | None = Header(default=None, alias="X-Student-Preview-Id"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = student_subject(telegram_user, x_preview_id or x_student_preview_id)
        if not user["identity_id"]:
            raise HTTPException(status_code=403, detail="Identity approval required before personal data access")
        mapping_state = database.preview_journal_diagnostics(user["identity_id"])["mapping_state"]
        return {"mode": "preview" if (x_preview_id or x_student_preview_id) else ("dev" if telegram_user.get("dev") else "telegram"),
                "state": "approved", "mapping_state": mapping_state,
                "items": database.student_journals(user["identity_id"])}

    @router.get("/student/homework")
    def student_homework(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_student_preview_id: str | None = Header(default=None, alias="X-Student-Preview-Id"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = student_subject(telegram_user, x_preview_id or x_student_preview_id)
        if not user.get("identity_id"):
            raise HTTPException(status_code=403, detail="Identity approval required before personal data access")
        feed=read_feed(database,"student",user["identity_id"])
        return {
            "mode": "dev" if telegram_user.get("dev") else "telegram",
            "state": feed["state"], "classroom_state":feed["state"],
            "items": feed["items"], "last_synced_at":feed["last_synced_at"],
        }

    @router.get("/student/schedule")
    def student_schedule(start_day: str, end_day: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_student_preview_id: str | None = Header(default=None, alias="X-Student-Preview-Id"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = student_subject(telegram_user, x_preview_id or x_student_preview_id)
        try:
            date.fromisoformat(start_day)
            if end_day:
                date.fromisoformat(end_day)
        except ValueError as error:
            raise HTTPException(status_code=400, detail="start_day and end_day must be ISO dates") from error
        if not canonical_backend_enabled():
            return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": "canonical_backend_disabled", "items": [], "issues": []}
        projection = student_campus_projection(database, user["identity_id"], start_day, end_day)
        return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": projection.get("status"), **projection}

    @router.get("/student/profile")
    def student_profile(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_student_preview_id: str | None = Header(default=None, alias="X-Student-Preview-Id"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = student_subject(telegram_user, x_preview_id or x_student_preview_id)
        if x_preview_id or x_student_preview_id:
            person = database.get_people_library_person(user["identity_id"])
            if not person:
                raise HTTPException(status_code=404, detail="Student identity was not found")
            return {"mode": "preview", "state": "approved", "user": {"id": str(person["id"]), "identity_id": str(person["id"]), "role": "student", "display_name": person["display_name"], "class_name": person.get("class_name")}, "groups": [{"id": str(item["id"]), "name": item.get("display_name") or item.get("name")} for item in person.get("groups", [])]}
        profile = database.get_student_profile(f"identity:{user['identity_id']}")
        if not profile:
            raise HTTPException(status_code=403, detail="Identity approval required before personal data access")
        return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": "approved", "user": {**dict(profile["user"]), "id": user["id"], "telegram_user_id": user["telegram_user_id"]}, "groups": [dict(group) for group in profile["groups"]]}

    @router.get("/admin/claims")
    def pending_claims(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"items": [dict(item) for item in database.list_pending_claims()]}

    @router.get("/admin/users")
    def admin_users(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"items": database.list_users_with_groups()}

    @router.get("/admin/people")
    def admin_people(kind: str | None = None, q: str | None = None, class_name: str | None = None, group_id: str | None = None, has_issues: bool | None = None, protected: bool | None = None, include_inactive: bool = False, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        if kind not in {None, "student", "teacher"}:
            raise HTTPException(status_code=400, detail="kind must be student or teacher")
        if include_inactive and kind != "teacher":
            raise HTTPException(status_code=400, detail="include_inactive is available only for teachers")
        return {"items": database.list_people_library_summary(kind=kind, query=q, class_name=class_name, group_id=group_id, has_issues=has_issues, protected=protected, include_inactive=include_inactive)}

    @router.get("/admin/people/filters")
    def admin_people_filters(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return database.list_people_filter_options()

    @router.get("/admin/analytics/teachers")
    def admin_teacher_load(start_day: str, end_day: str | None = None, teacher_id: str | None = None,
                           activity_type: str | None = None, activity_format: str | None = None,
                           group_id: str | None = None, compact: bool = False,
                           init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
                           x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        if not canonical_admin_backend_enabled():
            raise HTTPException(status_code=503, detail="Published schedule backend is disabled")
        try:
            return teacher_load_analytics(database, start_day, end_day, teacher_id,
                                          activity_type=activity_type, activity_format=activity_format,
                                          group_id=group_id, compact=compact)
        except ValueError as error:
            raise HTTPException(status_code=400, detail="Select between 1 and 366 calendar days with ISO start_day and end_day") from error
        except (sqlite3.OperationalError, PostgresOperationalError) as error:
            raise HTTPException(status_code=503, detail="Published schedule is temporarily unavailable") from error

    @router.get("/admin/people/{identity_id}/schedule")
    def admin_person_schedule(identity_id: str, start_day: str, end_day: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        person = database.get_people_library_person(identity_id)
        if not person or person.get("kind") != "student":
            raise HTTPException(status_code=404, detail="Active student identity was not found")
        try:
            date.fromisoformat(start_day)
            if end_day:
                date.fromisoformat(end_day)
        except ValueError as error:
            raise HTTPException(status_code=400, detail="start_day and end_day must be ISO dates") from error
        projection = project_student_range(database, identity_id, start_day, end_day)
        return {"student": {"id": person["id"], "display_name": person["display_name"], "class_name": person.get("class_name"), "status": person.get("status")}, **projection}

    @router.get("/admin/people/{identity_id}")
    def admin_person(identity_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        person = database.get_people_library_person(identity_id)
        if not person:
            raise HTTPException(status_code=404, detail="Person was not found")
        return person

    @router.patch("/admin/people/{identity_id}")
    def update_admin_person(identity_id: str, payload: dict, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_edit(database, "identities", identity_id, payload.pop("expected_revision", None), actor["id"]) as edit_db:
            try:
                allowed = {"display_name", "class_name", "status", "subjects", "comment"}
                if set(payload) - allowed:
                    raise ValueError("Unsupported person fields were supplied")
                person = edit_db.update_admin_identity(identity_id, payload, actor["id"])
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error
            if not person:
                raise HTTPException(status_code=404, detail="Person was not found")
            person_data = dict(person)
            return {"revision": edit_db.get_identity(identity_id)["revision"], "id": person_data["id"], "kind": person_data["kind"], "display_name": person_data["display_name"], "class_name": person_data["class_name"], "status": person_data["status"], "subjects": edit_db.list_teacher_subjects(identity_id) if person_data["kind"] == "teacher" else [], "comment": person_data.get("admin_note")}

    @router.get("/admin/overview")
    def admin_overview(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return database.admin_overview()

    @router.get("/admin/system")
    def admin_system(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        settings = get_settings()
        google_configured = all((settings.google_oauth_client_id, settings.google_oauth_client_secret, settings.google_oauth_redirect_uri))
        reconnect_available = google_reconnect_ready(settings)
        reconnect_message = "" if reconnect_available else "Для переподключения из админки нужна настройка OAuth callback и ключа шифрования на сервере."
        return {"health": database.system_health(), "settings": {"environment": settings.app_env, "database_configured": bool(settings.database_url), "dev_auth_enabled": settings.dev_auth_enabled, "google": {"configuration_present": google_configured, "reconnect_available": reconnect_available, "reconnect_message": reconnect_message}}}

    @router.get("/admin/google/status")
    def admin_google_status(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return verify_google_status(get_settings())

    @router.post("/admin/google/sheets/probe")
    def admin_sheets_probe(source: str = Query(pattern="^(5|6|7|8|9|10|11|school|export|structure)$"), renew: bool = False,
                           x_journal_cron_secret: str | None = Header(default=None, alias="X-Journal-Cron-Secret")):
        settings = get_settings()
        import time
        expiry_var = "GOOGLE_SHEETS_STRUCTURE_PROBE_UNTIL" if source == "structure" else "GOOGLE_SHEETS_PROBE_UNTIL"
        try:
            until = int(os.getenv(expiry_var, "0"))
        except ValueError:
            until = 0
        if until <= time.time() or not settings.journal_cron_secret or not x_journal_cron_secret or not hmac.compare_digest(settings.journal_cron_secret, x_journal_cron_secret):
            raise HTTPException(status_code=401, detail="Deployment probe authorization failed")
        if source == "structure":
            from backend.services.school_structure_probe import structure_probe
            return structure_probe(database, settings)
        from backend.services.sheets_probe import read_probe, export_probe
        try:
            result = export_probe(settings) if source == "export" else read_probe(settings, source, renew=renew)
        except Exception:
            raise HTTPException(status_code=502, detail="Sheets probe failed; check server credential configuration") from None
        return {**result, "configured_auth_mode": settings.google_sheets_auth_mode}

    @router.get("/admin/google/sheets/status")
    def admin_sheets_status(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        from backend.services.google_integration_status import sheets_status
        return sheets_status(get_settings(), database)

    @router.get("/admin/google/classroom/status")
    def admin_classroom_status(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        from backend.services.google_integration_status import classroom_status
        return classroom_status(get_settings(), database)

    @router.get("/admin/sources")
    def admin_sources(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"items": database.list_school_sources_health()}

    @router.get("/admin/issues")
    def admin_issues(status: str | None = None, issue_type: str | None = None, source_id: str | None = None, limit: int = 200, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        if status not in {None, "open", "resolved", "ignored"}:
            raise HTTPException(status_code=400, detail="status must be open, resolved or ignored")
        return {"items": database.list_resolution_issues(status=status, issue_type=issue_type, source_id=source_id, limit=limit)}

    @router.get("/admin/candidates")
    def admin_candidates(status: str | None = None, entity_type: str | None = None, source_id: str | None = None, sync_run_id: str | None = None, limit: int = 200, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        if status not in {None, "pending", "approved", "rejected", "applied", "unresolved", "conflict"}:
            raise HTTPException(status_code=400, detail="Unsupported candidate change status")
        return {"items": database.list_candidate_changes(status=status, entity_type=entity_type, source_id=source_id, sync_run_id=sync_run_id, limit=limit)}

    @router.get("/admin/sources/{source_id}")
    def admin_source_detail(source_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        detail = database.get_school_source_detail(source_id)
        if not detail:
            raise HTTPException(status_code=404, detail="Source was not found")
        return detail

    @router.get("/admin/reconciliation/student-memberships/latest")
    def latest_student_membership_reconciliation(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return database.get_latest_reconciliation_run() or {"status": "not_run", "payload": None}

    @router.get("/admin/reconciliation/student-memberships/runs/{run_id}")
    def student_membership_reconciliation_run(run_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        run = database.get_reconciliation_run(run_id)
        if not run:
            raise HTTPException(status_code=404, detail="Reconciliation run was not found")
        return run

    @router.post("/admin/reconciliation/student-memberships/dry-run")
    def student_membership_reconciliation_dry_run(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        try:
            payload = run_live_dry_run(database, get_settings())
        except (ReconciliationGoogleLiveError, ValueError, RuntimeError) as error:
            raise HTTPException(status_code=502, detail=str(error)) from error
        run_id = database.create_reconciliation_run(actor["id"], payload)
        database.record_audit_event("student_membership_reconciliation.dry_run", "reconciliation_run", {"run_id": run_id, "mode": "read_only", "summary": payload.get("summary", {})}, actor["id"])
        return {"id": run_id, "status": "ready_for_review", "payload": payload}

    @router.post("/admin/reconciliation/student-memberships/runs/{run_id}/review")
    def review_student_membership_reconciliation(run_id: str, payload: ReconciliationReviewPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        if not payload.approved:
            raise HTTPException(status_code=400, detail="Use a new dry-run after rejecting a plan")
        run = database.mark_reconciliation_reviewed(run_id, actor["id"])
        if not run:
            raise HTTPException(status_code=409, detail="Run is missing or is no longer reviewable")
        database.record_audit_event("student_membership_reconciliation.reviewed", "reconciliation_run", {"run_id": run_id}, actor["id"])
        return run

    @router.post("/admin/reconciliation/student-memberships/apply")
    def apply_student_membership_reconciliation(run_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        run = database.get_reconciliation_run(run_id)
        if not run or run.get("status") != "approved":
            raise HTTPException(status_code=409, detail="A reviewed reconciliation run is required")
        try:
            settings = get_settings()
            source_rows, source_meta = fetch_authoritative_sources(settings)
            snapshot = load_production_snapshot(database)
            manual = load_manual_resolutions()
            current_payload = run_live_dry_run(database, settings)
            if json.dumps(current_payload.get("summary", {}), sort_keys=True) != json.dumps(run["payload"].get("summary", {}), sort_keys=True):
                raise StudentMembershipApplyBlocked("Reviewed run is stale; run a new dry-run")
            result = apply_reviewed_plan(database, settings, run["payload"], source_rows, source_meta, snapshot, current_payload, manual)
            result["readback"] = _readback(database, result["teacher_before"])
        except (ReconciliationGoogleLiveError, StudentMembershipApplyBlocked, ValueError, RuntimeError) as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        stored = database.finish_reconciliation_run(run_id, result)
        database.record_audit_event("student_membership_reconciliation.applied", "reconciliation_run", {"run_id": run_id, "readback": result.get("readback")}, actor["id"])
        return stored

    @router.get("/admin/groups")
    def admin_groups(include_archived: bool = False, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"items": database.list_groups_admin_summary(include_archived=include_archived)}

    @router.get("/admin/groups/{group_id}/archive-preview")
    def preview_group_archive(group_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        preview = database.group_archive_preview(group_id)
        if not preview:
            raise HTTPException(status_code=404, detail="Group was not found")
        return {**preview, "archive_ready": True}

    @router.post("/admin/groups/{group_id}/archive")
    def archive_group(group_id: str, payload: ArchiveGroupPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_edit(database, "groups", group_id, payload.expected_revision, actor["id"]) as edit_db:
            try:
                group = edit_db.archive_admin_group(group_id, actor["id"], confirm_used=payload.confirm_used)
            except ValueError as error:
                raise HTTPException(status_code=409, detail=str(error)) from error
            if not group:
                raise HTTPException(status_code=404, detail="Group was not found")
            return {"revision": edit_db.get_group(group_id)["revision"], "id": str(group["id"]), "archived": True}

    @router.post("/admin/groups/{group_id}/restore")
    def restore_group(group_id: str, payload: ArchiveGroupPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_edit(database, "groups", group_id, payload.expected_revision, actor["id"]) as edit_db:
            group = edit_db.restore_admin_group(group_id, actor["id"])
            if not group:
                raise HTTPException(status_code=404, detail="Group was not found")
            return {"revision": edit_db.get_group(group_id)["revision"], "id": str(group["id"]), "archived": False}

    @router.get("/admin/groups/{group_id}")
    def admin_group_detail(group_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        group = database.get_group_admin(group_id)
        if not group:
            raise HTTPException(status_code=404, detail="Group was not found")
        return group

    @router.get("/admin/directory/version")
    def edit_version(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return {"actor": str(actor["id"]), "version": directory_version(database)}

    @router.get("/admin/directory/history/{entity_type}/{entity_id}")
    def edit_history(entity_type: str, entity_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return directory_history(database, entity_type, entity_id)

    @router.get("/admin/audit")
    def admin_audit(limit: int = 50, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"items": database.list_audit_events(max(1, min(limit, 100)))}

    @router.get("/admin/information")
    def admin_information(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"items": database.list_announcements_admin()}

    @router.post("/admin/information")
    def create_information(payload: InformationPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        try:
            item = publish_information(database, payload.model_dump(), actor["id"])
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        database.record_audit_event("information.created", "announcement", {"announcement_id": str(item["id"]), "status": item["status"]}, actor["id"])
        return {"id": item["id"], "status": item["status"]}

    @router.get("/admin/journals/notifications")
    def journal_notification_preferences(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        from backend.services.journal_notifications import preferences
        return preferences(database)

    @router.patch("/admin/journals/notifications")
    def update_journal_notification_preferences(payload: JournalNotificationPreferences, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        from backend.services.journal_notifications import save_preferences
        return save_preferences(database, payload.daily_summary_enabled, payload.daily_summary_hour)

    @router.get("/admin/journals")
    def admin_journals(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        items = database.journal_status()
        connected = {item['spreadsheet_id'] for item in items}
        return {"items": items, "scheduler_configured": database.journal_scheduler_configured(),
                "known_sources": [{"grade": grade, "spreadsheet_id": key, "connected": key in connected}
                                  for grade, key in CURRENT_JOURNAL_SPREADSHEETS.items()]}

    @router.post("/admin/journals/connect")
    def admin_journal_connect(payload: JournalConnectPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        from backend.services.journal_periods import valid_journal_period
        if not valid_journal_period(payload.grade, payload.term_number):
            raise HTTPException(status_code=422, detail=f"Для {payload.grade} класса доступны только два полугодия.")
        raw = payload.spreadsheet_url.strip()
        match = re.search(r"docs\.google\.com/spreadsheets/d/([A-Za-z0-9_-]+)", raw)
        spreadsheet_id = match.group(1) if match else raw
        if not re.fullmatch(r"[A-Za-z0-9_-]{20,}", spreadsheet_id):
            raise HTTPException(status_code=400, detail="Укажите ссылку на Google Таблицу или её идентификатор")
        if payload.term_number is None:
            raise HTTPException(status_code=422, detail="Укажите триместр и проверьте предметные вкладки перед импортом.")
        if not payload.dry_run and (not payload.preflight_token or not payload.selected_sheet_ids
                or len(set(payload.selected_sheet_ids)) != len(payload.selected_sheet_ids)
                or any(not re.fullmatch(r"[0-9]{1,12}", sheet_id) for sheet_id in payload.selected_sheet_ids)):
            raise HTTPException(status_code=422, detail="Выберите непустой список проверенных предметных вкладок.")
        if payload.dry_run:
            try:
                preview = refresh_grade_journal(database, get_settings(), payload.grade, spreadsheet_id=spreadsheet_id,
                                               term_number=payload.term_number, dry_run=True)
            except (GoogleLiveError, ValueError, RuntimeError) as error:
                raise HTTPException(status_code=502, detail="Не удалось проверить вкладки. Проверьте доступ и выбранный период.") from error
            return {"dry_run": True, "status": preview["status"], "preflight_token": preview.get("preflight_token"), "tabs": [
                {"sheet_id": tab.get("sheet_id"), "label": " ".join(str(tab.get("subject") or "").split())[:160],
                 "status": tab["status"], "connected": tab.get("connected", False),
                 "counts": tab.get("counts", {}), "error_code": tab.get("error_code"),
                 "reason": tab.get("error") or tab.get("reason")}
                for tab in preview["tabs"]]}
        try:
            result = refresh_grade_journal(database, get_settings(), payload.grade, spreadsheet_id=spreadsheet_id,
                                           term_number=payload.term_number, selected_sheet_ids=payload.selected_sheet_ids,
                                           preflight_token=payload.preflight_token)
            if result.get("status") not in ("blocked", "failed"):
                database.record_audit_event("journal_source.connected", "journal_source",
                    {"spreadsheet_id": spreadsheet_id, "grade": payload.grade, "auto_sync_enabled": False}, actor["id"])
            return {**result, "auto_sync_enabled": False, "scheduler_configured": database.journal_scheduler_configured()}
        except JournalImportBusy as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        except (GoogleLiveError, ValueError, RuntimeError) as error:
            raise HTTPException(status_code=502, detail=str(error)) from error
        except Exception as error:
            logger.error("Unexpected failure while connecting journal grade=%s error_type=%s", payload.grade, type(error).__name__)
            raise HTTPException(status_code=500, detail="Не удалось обновить журнал. Попробуйте ещё раз позже.") from error

    @router.post("/admin/journals/refresh-grade", status_code=202)
    def admin_journal_refresh_grade(background_tasks: BackgroundTasks, grade: int = 9, term_number: int | None = Query(default=None, ge=1, le=3), spreadsheet_id: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        from backend.services.journal_periods import valid_journal_period
        if not valid_journal_period(grade, term_number):
            raise HTTPException(status_code=422, detail=f"Для {grade} класса доступны только два полугодия.")
        target_id = spreadsheet_id or CURRENT_JOURNAL_SPREADSHEETS.get(grade)
        if not target_id:
            raise HTTPException(status_code=400, detail="Для этого класса ещё не подключена таблица")
        run_id = database.start_journal_sync(target_id, grade, None, "manual")
        if run_id is None:
            raise HTTPException(status_code=409, detail="Для этой таблицы уже выполняется синхронизация")
        background_tasks.add_task(_refresh_grade_journal_background, database, get_settings(), grade, target_id, run_id, actor["id"], term_number=term_number)
        return {"run_id": str(run_id), "spreadsheet_id": target_id, "grade": grade, "status": "running"}

    @router.post("/admin/journals/refresh-all", status_code=202)
    def admin_journal_refresh_all(background_tasks: BackgroundTasks, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        rows = database.journal_status()
        jobs, skipped = _connected_current_journal_refresh_plan(rows)
        cycle_skipped = _expand_journal_cycle_skips(rows, skipped, require_auto=False)
        settings = get_settings()
        items: list[dict[str, Any]] = []
        busy: list[dict[str, Any]] = []
        pending: list[tuple[dict[str, Any], Any]] = []
        cycle_id = database.start_journal_school_cycle("manual", jobs, skipped=cycle_skipped, created_by=actor["id"])
        for job in jobs:
            try:
                run_id = database.start_journal_sync(job["spreadsheet_id"], job["grade"], None, "manual", cycle_id=cycle_id)
            except Exception as error:
                logger.error("Failed to enqueue journal cycle job cycle_id=%s grade=%s error_type=%s",
                             cycle_id, job["grade"], type(error).__name__)
                finalized = database.record_journal_school_cycle_job(cycle_id, job["spreadsheet_id"],
                    {"status": "error", "code": "workbook_sync_failed", "previous_data_preserved": True})
                _process_finalized_journal_cycle(database, settings, finalized)
                busy.append({**job, "status": "queue_failed"})
                continue
            if run_id is None:
                busy.append({**job, "status": "already_running"})
                finalized = database.record_journal_school_cycle_job(cycle_id, job["spreadsheet_id"],
                    {"status": "skipped", "code": "already_running", "previous_data_preserved": True})
                _process_finalized_journal_cycle(database, settings, finalized)
                continue
            items.append({**job, "run_id": str(run_id), "status": "running"})
            pending.append((job, run_id))
        for job, run_id in pending:
            try:
                background_tasks.add_task(
                    _refresh_grade_journal_background, database, settings, job["grade"],
                    job["spreadsheet_id"], run_id, actor["id"], term_number=job["term_number"], cycle_id=cycle_id,
                )
            except Exception as error:
                logger.error("Failed to schedule journal cycle worker cycle_id=%s grade=%s error_type=%s",
                             cycle_id, job["grade"], type(error).__name__)
                _record_journal_cycle_enqueue_failure(database, settings, cycle_id, job, run_id)
                next(item for item in items if item["run_id"] == str(run_id))["status"] = "queue_failed"
                busy.append({**job, "status": "queue_failed"})
        database.record_audit_event("journal_sync.batch_started", "journal_sync", {
            "run_ids": [item["run_id"] for item in items], "cycle_id": cycle_id, "started": len(items),
            "busy": len(busy), "skipped": len(cycle_skipped),
        }, actor["id"])
        if not pending:
            _process_finalized_journal_cycle(database, settings, database.finalize_empty_journal_school_cycle(cycle_id))
        return {"cycle_id": cycle_id, "items": items, "busy": busy, "skipped": skipped}

    @router.get("/admin/journals/cycles/latest")
    def admin_journal_cycle_latest(trigger_kind: Literal["scheduled", "manual"] = "scheduled", init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return database.latest_journal_school_cycle(trigger_kind) or {"status": "empty", "items": [], "summary": {}}

    @router.get("/admin/journals/cycles/{cycle_id}")
    def admin_journal_cycle(cycle_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        report = database.get_journal_school_cycle(cycle_id)
        if not report:
            raise HTTPException(status_code=404, detail="Цикл синхронизации не найден")
        return report

    @router.get("/admin/journals/sync-runs/{run_id}")
    def admin_journal_sync_run(run_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        run = database.get_journal_sync_run(run_id)
        if not run:
            raise HTTPException(status_code=404, detail="Синхронизация журнала не найдена")
        return run

    @router.post("/admin/journals/auto-sync")
    def admin_journal_auto_sync(payload: JournalAutoSyncPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        if (payload.grade is None) != (payload.term_number is None):
            raise HTTPException(status_code=422, detail="Для ограниченного включения укажите и класс, и период.")
        if payload.grade is not None:
            from backend.services.journal_periods import valid_journal_period
            if not valid_journal_period(payload.grade, payload.term_number):
                raise HTTPException(status_code=422, detail=f"Для {payload.grade} класса выбран недоступный период.")
        if payload.enabled and not database.journal_scheduler_configured():
            raise HTTPException(status_code=409, detail="Почасовое расписание ещё не настроено")
        changed = database.set_journal_auto_sync(
            payload.spreadsheet_id, payload.enabled, grade=payload.grade, term_number=payload.term_number,
        )
        if not changed:
            raise HTTPException(status_code=404, detail="Источник журнала не найден")
        result = {"spreadsheet_id": payload.spreadsheet_id, "auto_sync_enabled": payload.enabled,
                  "grade": payload.grade, "term_number": payload.term_number, "updated_sources": changed}
        database.record_audit_event("journal_sync.automation_changed", "journal_source", result, actor["id"])
        return result

    @router.put("/admin/journals/current-term")
    def admin_journal_current_term(payload: JournalCurrentTermPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        from backend.services.journal_periods import valid_journal_period
        if not valid_journal_period(payload.grade, payload.term_number):
            raise HTTPException(status_code=422, detail=f"Для {payload.grade} класса доступны только два полугодия.")
        if not database.set_journal_current_term(payload.spreadsheet_id, payload.grade, payload.academic_year, payload.term_number):
            raise HTTPException(status_code=404, detail="Источник журнала не найден")
        database.record_audit_event("journal_period.current_changed", "journal_source", {"spreadsheet_id": payload.spreadsheet_id, "grade": payload.grade, "academic_year": payload.academic_year, "term_number": payload.term_number}, actor["id"])
        return {"spreadsheet_id": payload.spreadsheet_id, "academic_year": payload.academic_year, "current_term": payload.term_number}

    @router.put("/admin/journals/{source_id}/period")
    def admin_journal_source_period(source_id: str, payload: JournalPeriodPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        if not database.set_journal_source_term(source_id, payload.term_number, payload.make_current):
            raise HTTPException(status_code=409, detail="Период журнала не удалось сохранить: проверьте предмет и уже привязанные вкладки")
        database.record_audit_event("journal_period.assigned", "journal_source", {"source_id": source_id, "term_number": payload.term_number, "make_current": payload.make_current}, actor["id"])
        return {"source_id": source_id, "term_number": payload.term_number, "period_status": "current" if payload.make_current else "saved"}

    @router.get("/admin/journals/matching")
    def admin_journal_matching(spreadsheet_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return database.journal_matching_overview(spreadsheet_id)

    @router.get("/admin/journals/matching/candidates")
    def journal_candidates(grade: int, scope: str = "class", q: str = "", init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data,x_dev_auth,x_telegram_init_data),"admin")
        from backend.services.journal_admin_matching import candidates
        try:
            return {"items":candidates(database,grade,scope,q)}
        except ValueError as error:
            raise HTTPException(status_code=400,detail=str(error)) from error

    @router.post("/admin/journals/matching/batch-preview")
    def journal_batch_preview(payload: JournalBatchPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data,x_dev_auth,x_telegram_init_data),"admin")
        from backend.services.journal_admin_matching import batch
        try:
            return batch(database,payload.model_dump(),actor['id'],confirm=False)
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error

    @router.post("/admin/journals/matching/batch-confirm")
    def journal_batch_confirm(payload: JournalBatchPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data,x_dev_auth,x_telegram_init_data),"admin")
        from backend.services.journal_admin_matching import batch
        try:
            return batch(database,payload.model_dump(),actor['id'],confirm=True)
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error

    @router.post("/admin/journals/matching/create-preview")
    def journal_create_preview(payload: JournalCreateStudentPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data,x_dev_auth,x_telegram_init_data),"admin")
        from backend.services.journal_admin_matching import create_student
        try:
            return create_student(database,payload.model_dump(),actor['id'],confirm=False)
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error

    @router.post("/admin/journals/matching/create-confirm")
    def journal_create_confirm(payload: JournalCreateStudentPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data,x_dev_auth,x_telegram_init_data),"admin")
        from backend.services.journal_admin_matching import create_student
        try:
            return create_student(database,payload.model_dump(),actor['id'],confirm=True)
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error

    @router.post("/admin/journals/source-settings")
    def journal_source_settings(payload: JournalSourceSettingsPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data,x_dev_auth,x_telegram_init_data),"admin")
        try:
            result = database.set_journal_source_mode(payload.source_id,payload.mode,reason=payload.reason,actor_user_id=actor['id'])
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error
        return result

    @router.post("/admin/journals/source-settings/bulk")
    def journal_source_settings_bulk(payload: JournalSourceSettingsBulkPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data,x_dev_auth,x_telegram_init_data),"admin")
        try:
            result = database.set_journal_source_modes_bulk(payload.source_ids,payload.mode,reason=payload.reason,actor_user_id=actor['id'])
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error
        return result

    @router.post("/admin/journals/source-preflight")
    def journal_source_preflight(payload: JournalSourcePreflightPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data,x_dev_auth,x_telegram_init_data),"admin")
        detail = database.journal_detail(payload.source_id)
        if not detail:
            raise HTTPException(status_code=404, detail="Источник не найден")
        source = detail['source']
        from backend.services.journal_source_settings import source_mode
        mode = source_mode(source)
        if mode in {'deferred','excluded'}:
            raise HTTPException(status_code=409, detail="Сначала верните источник в автоматический или ручной режим.")
        if source.get('sheet_id') is None or source.get('term_number') is None:
            raise HTTPException(status_code=409, detail="Сначала подтвердите ID вкладки и её учебный период.")
        try:
            result = refresh_grade_journal(database,get_settings(),int(source['grade']),spreadsheet_id=source['spreadsheet_id'],
                trigger_kind='manual',term_number=int(source['term_number']),dry_run=True,selected_sheet_ids=[str(source['sheet_id'])])
        except (ValueError,GoogleLiveError,RuntimeError) as error:
            raise HTTPException(status_code=409,detail=str(error)) from error
        return {"source_id":payload.source_id,"mode":mode,"check":result}

    @router.post("/admin/journals/source-refresh")
    def journal_source_refresh(payload: JournalSourceSettingsPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data,x_dev_auth,x_telegram_init_data),"admin")
        detail = database.journal_detail(payload.source_id)
        if not detail:
            raise HTTPException(status_code=404,detail="Источник не найден")
        source = detail['source']
        try:
            return refresh_journal(database,get_settings(),int(source['grade']),source['sheet_title'],sheet_id=source['sheet_id'],spreadsheet_id=source['spreadsheet_id'])
        except (ValueError,GoogleLiveError,RuntimeError) as error:
            raise HTTPException(status_code=409,detail=str(error)) from error

    @router.post("/admin/journals/matching/preview")
    def admin_journal_matching_preview(payload: JournalMatchPreviewPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return database.preview_journal_match(payload.spreadsheet_id,payload.source_name,payload.identity_id,payload.replace_existing)
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error

    @router.post("/admin/journals/matching/confirm")
    def admin_journal_matching_confirm(payload: JournalMatchConfirmPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return database.confirm_journal_match(payload.spreadsheet_id,payload.source_name,payload.identity_id,payload.preview_token,actor['id'],payload.replace_existing)
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error

    @router.put("/admin/journals/teams/{team_id}/members")
    def admin_journal_team_members(team_id: str, payload: JournalTeamMembersPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return database.set_journal_team_members(team_id,payload.identity_ids,actor['id'])
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error

    @router.get("/admin/journals/{source_id}/detail")
    def admin_journal_detail(source_id: str, group_marker: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        detail = database.journal_detail(source_id, group_marker)
        if not detail:
            raise HTTPException(status_code=404, detail="Журнал не найден")
        return detail

    @router.get("/admin/analytics/journals")
    def admin_journal_overview(
        grade: int | None = None, subject: str | None = None, academic_year: str | None = None,
        term_number: int | None = None, group_marker: str | None = None,
        period_scope: Literal["current", "archive", "all"] = "all",
        start: date | None = None, end: date | None = None, init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        if start and end and start > end:
            raise HTTPException(422, "Некорректный диапазон дат")
        return journal_overview(database, grade=grade, subject=subject, academic_year=academic_year,
                                term_number=term_number, group_marker=group_marker, start=start, end=end, period_scope=period_scope)

    @router.get("/admin/journals/{source_id}/analytics")
    def admin_journal_analytics(
        source_id: str, group_marker: str | None = None, start: date | None = None,
        end: date | None = None, init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        if start and end and start > end:
            raise HTTPException(status_code=422, detail="Некорректный диапазон дат")
        detail = database.journal_detail(source_id, group_marker)
        if not detail or detail["source"]["excluded_from_journals"] or (group_marker and group_marker not in detail["groups"]):
            raise HTTPException(status_code=404, detail="Журнал или группа не найдены")
        return journal_analytics(detail, start, end)

    @router.get("/admin/analytics/journals/filters")
    def admin_journal_filter_options(period_scope: Literal["current", "archive", "all"] = "all",
                                     init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
                                     x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return journal_filter_options(database, period_scope=period_scope)

    @router.get("/admin/analytics/journals/debts")
    def admin_journal_debts(
        grade: int | None = None, subject: str | None = None, academic_year: str | None = None,
        term_number: int | None = None, group_marker: str | None = None, source_id: str | None = None,
        period_scope: Literal["current", "archive", "all"] = "all",
        offset: int = Query(default=0, ge=0), limit: int = Query(default=30, ge=1, le=100),
        init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return journal_debts(database, grade=grade, subject=subject, academic_year=academic_year,
                             term_number=term_number, group_marker=group_marker, source_id=source_id,
                             offset=offset, limit=limit, period_scope=period_scope)

    @router.get("/admin/journals/{source_id}/cell-activity")
    def admin_journal_cell_activity(
        source_id: str, group_marker: str | None = None, init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        result = database.journal_cell_activity(source_id, group_marker)
        if result is None:
            raise HTTPException(status_code=404, detail="Журнал не найден")
        return result

    @router.get("/admin/journals/{source_id}/sync-history")
    def admin_journal_sync_history(source_id: str, limit: int = 20, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        source = next((item for item in database.journal_status() if str(item["id"]) == source_id), None)
        if not source:
            raise HTTPException(status_code=404, detail="Журнал не найден")
        return {"items": database.journal_source_sync_history(source_id, limit)}

    @router.post("/admin/journals/{source_id}/students/{student_id}/match")
    def admin_journal_student_match(source_id: str, student_id: str, payload: JournalStudentMatchPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        if not payload.preview_token:
            raise HTTPException(status_code=409,detail="Подтвердите связь через предпросмотр в панели «Сопоставление».")
        detail = database.journal_detail(source_id)
        student = next((item for item in (detail or {}).get('students',[]) if str(item['id']) == student_id),None)
        if not student:
            raise HTTPException(status_code=404,detail="Запись журнала не найдена")
        try:
            return database.confirm_journal_match(detail['source']['spreadsheet_id'],student['display_name'],payload.identity_id,payload.preview_token,actor['id'])
        except ValueError as error:
            raise HTTPException(status_code=409,detail=str(error)) from error

    @router.post("/admin/journals/cron", status_code=202)
    def admin_journal_cron(background_tasks: BackgroundTasks, x_journal_cron_secret: str | None = Header(default=None, alias="X-Journal-Cron-Secret")):
        settings = get_settings()
        expected = settings.journal_cron_secret
        if not expected or not x_journal_cron_secret or not hmac.compare_digest(expected, x_journal_cron_secret):
            raise HTTPException(status_code=401, detail="Scheduled journal authorization failed")
        recovered = database.recover_stale_journal_school_cycles()
        recovered_ids = set()
        for report in recovered:
            if _process_finalized_journal_cycle(database, settings, report):
                recovered_ids.add(str(report.get("id")))
        for report in database.list_pending_journal_cycle_notifications():
            if str(report.get("id")) not in recovered_ids:
                _process_finalized_journal_cycle(database, settings, report)
        try:
            from backend.services.journal_notifications import drain_journal_notifications
            drain_journal_notifications(database, settings)
        except Exception:
            logger.exception("Failed to drain pending journal notifications")
        rows = database.journal_status()
        outcomes = []
        jobs, skipped = _connected_current_journal_refresh_plan(rows, require_auto=True)
        cycle_skipped = _expand_journal_cycle_skips(rows, skipped, require_auto=True)
        pending: list[tuple[dict[str, Any], Any]] = []
        cycle_id = database.start_journal_school_cycle("scheduled", jobs, skipped=cycle_skipped)
        for source in jobs:
            try:
                run_id = database.start_journal_sync(source["spreadsheet_id"], int(source["grade"]), None, "scheduled", cycle_id=cycle_id)
            except Exception as error:
                logger.error("Failed to enqueue scheduled journal cycle job cycle_id=%s grade=%s error_type=%s",
                             cycle_id, source["grade"], type(error).__name__)
                report = database.record_journal_school_cycle_job(cycle_id, source["spreadsheet_id"],
                    {"status": "error", "code": "workbook_sync_failed", "grade": int(source["grade"]),
                     "term_number": source.get("term_number"), "previous_data_preserved": True})
                _process_finalized_journal_cycle(database, settings, report)
                outcomes.append({**source, "status": "queue_failed"})
                continue
            if run_id is None:
                outcomes.append({"spreadsheet_id": source["spreadsheet_id"], "status": "already_running"})
                report = database.record_journal_school_cycle_job(cycle_id, source["spreadsheet_id"],
                    {"status": "skipped", "code": "already_running", "previous_data_preserved": True})
                _process_finalized_journal_cycle(database, settings, report)
                continue
            outcomes.append({**source, "run_id": str(run_id), "status": "running"})
            pending.append((source, run_id))
        for source, run_id in pending:
            try:
                background_tasks.add_task(
                    _refresh_grade_journal_background, database, settings, int(source["grade"]),
                    source["spreadsheet_id"], run_id, None, "scheduled", source.get("term_number"), cycle_id,
                )
            except Exception as error:
                logger.error("Failed to schedule journal cycle worker cycle_id=%s grade=%s error_type=%s",
                             cycle_id, source["grade"], type(error).__name__)
                _record_journal_cycle_enqueue_failure(database, settings, cycle_id, source, run_id)
                next(item for item in outcomes if item.get("run_id") == str(run_id))["status"] = "queue_failed"
        if not pending:
            _process_finalized_journal_cycle(database, settings, database.finalize_empty_journal_school_cycle(cycle_id))
        return {"cycle_id": cycle_id, "items": outcomes, "skipped": skipped}

    @router.post("/admin/classroom/cron", status_code=202)
    def admin_classroom_cron(background_tasks: BackgroundTasks, x_journal_cron_secret: str | None = Header(default=None, alias="X-Journal-Cron-Secret")):
        settings = get_settings()
        expected = settings.journal_cron_secret
        if not expected or not x_journal_cron_secret or not hmac.compare_digest(expected, x_journal_cron_secret):
            raise HTTPException(status_code=401, detail="Scheduled Classroom authorization failed")
        background_tasks.add_task(refresh_classroom, database, settings)
        return {"status": "scheduled", "scope": "enabled_classroom_courses"}

    @router.post("/admin/journals/refresh")
    def admin_journal_refresh(grade: int = 9, subject: str = "Математика", init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        try:
            return refresh_journal(database, get_settings(), grade, subject)
        except (GoogleLiveError, ValueError, RuntimeError) as error:
            raise HTTPException(status_code=502, detail=str(error)) from error

    @router.post("/admin/journals/group-mappings")
    def admin_journal_mapping(payload: JournalMappingPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        marker = payload.group_marker.strip()
        if not marker or not database.journal_group_marker_exists(payload.source_id, marker):
            raise HTTPException(status_code=400, detail="Journal group marker was not found in this source")
        dimensions = {
            "base_class_name": (payload.base_class_name or "").strip() or None,
            "subject_subgroup": (payload.subject_subgroup or "").strip() or None,
            "classroom_course_id": (payload.classroom_course_id or "").strip() or None,
            "exam_track": (payload.exam_track or "").strip() or None,
        }
        if not payload.group_id and not any(dimensions.values()):
            raise HTTPException(status_code=400, detail="Journal mapping needs an internal group or at least one explicit dimension")
        if payload.group_id and not database.get_group(payload.group_id):
            raise HTTPException(status_code=400, detail="Journal target group was not found")
        if dimensions["classroom_course_id"] and not database.get_classroom_course(dimensions["classroom_course_id"]):
            raise HTTPException(status_code=400, detail="Classroom course was not found")
        item = database.map_journal_group(payload.source_id, marker, payload.group_id, actor["id"], **dimensions)
        database.record_audit_event("journal_group_mapping.updated", "journal_group_mapping", {"source_id": payload.source_id, "group_marker": payload.group_marker, "group_id": payload.group_id, **dimensions}, actor["id"])
        return {"id": item["id"]}

    @router.get("/admin/analytics/classes")
    def admin_class_load(start_day: str, end_day: str | None = None,
                         group_id: str | None = None, group_type: str | None = None,
                         trajectory: str | None = None, compact: bool = False,
                         init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
                         x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        if not canonical_admin_backend_enabled():
            raise HTTPException(503, "Published schedule backend is disabled")
        try:
            return class_load_analytics(database, start_day, end_day, group_id=group_id,
                                        group_type=group_type, trajectory=trajectory, compact=compact)
        except ValueError as error:
            raise HTTPException(400, "Use valid ISO dates in order, up to 366 days inclusive") from error
        except (sqlite3.OperationalError, PostgresOperationalError) as error:
            raise HTTPException(503, "Published class schedule is temporarily unavailable") from error

    @router.get("/admin/schedule/parses")
    def admin_schedule_parses(audience: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"items": [dict(item) for item in database.list_schedule_parse_issues(audience)]}

    @router.get("/admin/schedule/syncs")
    def admin_schedule_syncs(limit: int = 20, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"items": [dict(item) for item in database.list_schedule_syncs(max(1, min(limit, 100)))]}

    @router.post("/admin/schedule/refresh")
    def admin_schedule_refresh(week_start: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"status": "blocked", "ok": False, "message": "Расписание публикуется из конструктора. Для Google Sheets доступен экспорт."}

    @router.post("/admin/schedule/preview")
    def admin_schedule_preview(week_start: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"status": "blocked", "ok": False, "message": "Сверка расписания с Google Sheets отключена."}

    @router.post("/admin/schedule/template/confirm")
    def admin_schedule_confirm_template(payload: ScheduleConfirmTemplatePayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        raise HTTPException(status_code=410, detail="Legacy ScheduleAdmin writes are retired; use the constructor publication workflow")

    @router.post("/admin/schedule/template/preview")
    def admin_schedule_template_preview(payload: ScheduleConfirmTemplatePayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return {"status": "blocked", "message": "Сверка шаблона с Google Sheets отключена."}

    @router.get("/admin/schedule/validate-students")
    def admin_schedule_validate_students(week_start: str, grades: str = "", init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        if not canonical_admin_backend_enabled():
            return {"status": "blocked", "ok": False, "message": "Canonical schedule backend is disabled"}
        selected_grades = [value.strip() for value in grades.split(",") if value.strip()]
        return validate_student_projections(database, week_start, grades=selected_grades or None)

    @router.post("/admin/schedule/recalculate")
    def admin_schedule_recalculate(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"status": "blocked", "ok": False,
                "message": "There is no legacy recalculation path. Reconciliation must be completed against the approved canonical template."}

    @router.get("/admin/schedule/source-policy")
    def admin_schedule_source_policy(week_start: date | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        selected = week_start or date.today()
        monday = (selected - timedelta(days=selected.weekday())).isoformat()
        head = publication_head(database, f"week:{monday}") or publication_head(database, "template")
        return {"week_start": monday, "manual_publication_active": bool(head and not head.get("withdrawn")),
                "review_required": bool(head), "source_checked": False,
                "automatic_application_enabled": False}

    def workspace_data_endpoints():
        return {route.path for route in router.routes if "GET" in getattr(route, "methods", ())}

    @router.get("/admin/workspace/layout")
    def admin_workspace_layout(response: Response, day: date | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
                              x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        user = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        response.headers["Cache-Control"] = "private, no-store"
        return read_layout(database, user["id"], school_day()[0], workspace_data_endpoints(), day)

    @router.put("/admin/workspace/layout")
    def save_admin_workspace_layout(payload: LayoutUpdate, response: Response, day: date | None = None, init_data: str | None = None,
                                   x_dev_auth: str | None = Header(default=None),
                                   x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        user = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        response.headers["Cache-Control"] = "private, no-store"
        saved, layout = save_layout(database, user["id"], payload, school_day()[0], workspace_data_endpoints(), day)
        if not saved:
            raise HTTPException(409, {"code": "layout_changed", "current": layout}, headers={"Cache-Control": "no-store"})
        return layout

    @router.get("/admin/operations/day")
    def admin_operational_day(response: Response, day: date | None = None, edition: str | None = None, record: str | None = None,
                              compare: Literal["template", "revision", "calendar"] | None = None,
                              basis_edition: str | None = None,
                              init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
                              x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        response.headers["Cache-Control"] = "private, no-store"
        if not canonical_admin_backend_enabled():
            raise HTTPException(503, "Published schedule backend is disabled")
        today, zone = school_day()
        try:
            result = operational_day(database, day or today, zone, compare or "template")
        except (sqlite3.OperationalError, PostgresOperationalError) as error:
            raise HTTPException(503, "Published schedule is temporarily unavailable") from error
        current = result["publication"]["effective_week_id"] or "unpublished"
        basis = result["comparison"].get("basis", {}).get("effective_week_id")
        if (edition is not None and current != edition) or (basis_edition is not None and basis != basis_edition):
            raise HTTPException(409, {"code": "edition_changed", "publication": result["publication"],
                                      "href": "/api/admin/operations/day?day=" + result["day"]})
        if record is not None:
            if edition is None:
                raise HTTPException(422, "An edition is required for a record link")
            rows = result["change_items"] if compare else [*result["items"], *result["alerts"]]
            row = next((r for r in rows if r["id"] == record), None)
            if row is None:
                raise HTTPException(404, "Record is unavailable in this edition")
            related_ids = set(row.get("occurrence_ids") or [])
            related = [item for item in result["items"] if item["id"] in related_ids]
            return {"day": result["day"], "publication": result["publication"], "record": row, "related": related}
        return result

    @router.get("/admin/operations/next-week-drafts")
    def admin_next_week_drafts(day: date | None = None, draft_id: str | None = None,
                               init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
                               x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                               x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, principal)
        source, store = school_stores()
        try:
            return next_week_drafts(source, store, day or school_day()[0], draft_id)
        except (KeyError, ExperimentNotFound) as error:
            raise HTTPException(404, "Week draft not found") from error
        except (ExperimentConflict, PublicationConflict) as error:
            raise HTTPException(409, "Week draft changed. Reload its current revision.") from error
        except (sqlite3.OperationalError, PostgresOperationalError) as error:
            raise HTTPException(503, "Draft preview is temporarily unavailable") from error

    @router.get("/admin/schedule/overview")
    def admin_schedule_overview(week_start: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return effective_status(database, week_start) if canonical_admin_backend_enabled() else {"status": "canonical_backend_disabled", "authoritative": False, "weeks": [], "summary": {"lessons": 0, "issues": 0}}

    @router.get("/admin/schedule/observability")
    def admin_schedule_observability(week_start: str | None = None, editor: bool = False, effective_week_id: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        """Read-only canonical/effective schedule diagnostics for the admin console."""
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return schedule_admin_observability(database, week_start, include_student_projection=not editor, effective_week_id=effective_week_id)
        except ValueError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @router.get("/admin/schedule/draft")
    def admin_schedule_draft(scope_kind: str, scope_key: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return get_draft(database, scope_kind, scope_key)

    @router.get("/admin/schedule/experiments")
    def admin_schedule_experiments(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return {"items": list_experiments(database)}

    @router.get("/admin/schedule/experiments/capabilities")
    def admin_schedule_experiment_capabilities(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        local_workspace = os.getenv("MY_ISLAND_SCHOOL_WORKSPACE") == "1" and os.getenv("MY_ISLAND_TEST_PROFILE") != "e2e"
        school_enabled = isolated_consolidation_enabled() or local_workspace or (bool(database.database_url) and not get_settings().local_test_mode)
        return {"demo_available": get_settings().local_test_mode and not isolated_consolidation_enabled(),
                "school_available": school_enabled,
                "consolidated_schedule": os.getenv("MY_ISLAND_CONSOLIDATED_SCHEDULE") == "1"
                    and (isolated_consolidation_enabled() or bool(database.database_url) and not local_workspace)}

    def school_stores() -> tuple[Database, Database]:
        if isolated_consolidation_enabled():
            return database, database
        if os.getenv("MY_ISLAND_SCHOOL_WORKSPACE") == "1" and os.getenv("MY_ISLAND_TEST_PROFILE") != "e2e":
            try:
                source = school_source()
                # The explicitly enabled local workspace retains its isolated SQLite drafts.
                store = school_drafts()
                return source, store
            except (RuntimeError, ValueError) as error:
                raise HTTPException(status_code=503, detail=str(error)) from error
        if database.database_url and not get_settings().local_test_mode:
            # Production drafts and the canonical directory live in the same Postgres database.
            return database, database
        raise HTTPException(status_code=404, detail="School workspace is disabled")

    def school_source_database() -> Database:
        if isolated_consolidation_enabled():
            return database
        if local_school_workspace_enabled():
            try:
                return school_source()
            except (RuntimeError, ValueError) as error:
                raise HTTPException(status_code=503, detail=str(error)) from error
        if database.database_url and not get_settings().local_test_mode:
            return database
        raise HTTPException(status_code=404, detail="School workspace is disabled")

    def local_school_workspace_enabled() -> bool:
        return os.getenv("MY_ISLAND_SCHOOL_WORKSPACE") == "1" and os.getenv("MY_ISLAND_TEST_PROFILE") != "e2e"

    def require_real_school_admin(token: str | None, authenticated_principal: dict | None = None) -> str:
        if isolated_consolidation_enabled():
            return require_consolidated_admin(database, token)[1]
        if not local_school_workspace_enabled():
            # Every production caller has already passed require_role(..., "admin") against
            # this same database, whether authenticated through Telegram or browser session.
            if database.database_url and not get_settings().local_test_mode and authenticated_principal:
                return str(authenticated_principal["id"])
            raise HTTPException(status_code=404, detail="School workspace is disabled")
        if not token:
            raise HTTPException(status_code=401, detail="Real school administrator login is required")
        # The preview route has already validated this same browser session and
        # required its admin role. Reusing that request-scoped result avoids two
        # identical Supabase reads while preserving the separate school-session
        # check for Telegram-authenticated callers.
        verified_token = (authenticated_principal or {}).get("browser_session_token")
        if (authenticated_principal or {}).get("browser_session") and verified_token and hmac.compare_digest(str(token), str(verified_token)):
            return str(authenticated_principal["id"])
        try:
            source = school_source()
        except (RuntimeError, ValueError) as error:
            raise HTTPException(status_code=503, detail=str(error)) from error
        school = Database(database_url=source.database_url)
        session = school.get_admin_browser_session(token)
        if not session or not school.user_has_role(session["user_id"], "admin"):
            raise HTTPException(status_code=401, detail="School administrator session is invalid or expired")
        return str(session["user_id"])

    def activity_store(workspace: str, token: str | None, principal: dict | None = None) -> Database:
        if workspace == "school":
            require_real_school_admin(token, principal)
            _, store = school_stores()
            return store
        if workspace != "default":
            raise HTTPException(status_code=422, detail="Unknown schedule workspace")
        return database

    @router.get("/admin/schedule/activities")
    def admin_activities(workspace: str = "default", include_archived: bool = False, init_data: str | None = None,
                         x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                         x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        store = activity_store(workspace, x_school_admin_session, principal)
        if not store.database_url:
            seed_activities(store)
        return {"items": list_activities(store, include_archived=include_archived)}

    @router.post("/admin/schedule/activities")
    def admin_activity_create(payload: dict, workspace: str = "default", init_data: str | None = None,
                              x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                              x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return save_activity(activity_store(workspace, x_school_admin_session, actor), payload, actor_user_id=actor["id"])
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.put("/admin/schedule/activities/{activity_id}")
    def admin_activity_edit(activity_id: str, payload: dict, workspace: str = "default", init_data: str | None = None,
                            x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            revision = payload.get("expected_revision")
            if not isinstance(revision, int) or isinstance(revision, bool) or revision < 1:
                raise ValueError("expected_revision must be a positive integer")
            return save_activity(activity_store(workspace, x_school_admin_session, actor), payload,
                                 activity_id=activity_id, expected_revision=revision, actor_user_id=actor["id"])
        except ActivityConflict as error:
            raise HTTPException(status_code=409, detail=jsonable_encoder({"message": str(error), "current": error.current})) from error
        except ActivityNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    def new_week(store: Database, experiment_id: str, payload: ScheduleWeekPayload, actor: dict):
        from backend.services.schedule_experiments import create_experiment_week
        try:
            return create_experiment_week(store, experiment_id, week_start=payload.week_start,
                                          expected_revision=payload.expected_revision, actor_user_id=actor["id"])
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail=jsonable_encoder({"message": str(error), "current": error.current})) from error
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/{experiment_id}/week")
    def admin_schedule_week(experiment_id: str, payload: ScheduleWeekPayload, init_data: str | None = None,
                            x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return new_week(database, experiment_id, payload, actor)

    @router.post("/admin/schedule/experiments/school/{experiment_id}/week")
    def admin_school_week(experiment_id: str, payload: ScheduleWeekPayload, init_data: str | None = None,
                          x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                          x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        store = activity_store("school", x_school_admin_session, actor)
        try:
            selected = open_active_school_template(store)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        if selected["id"] != experiment_id:
            raise HTTPException(status_code=409, detail="Создавать недели можно только из текущего основного шаблона")
        if selected.get("selection_stale"):
            raise HTTPException(status_code=409, detail="Основной шаблон изменён после подтверждения. Сначала сравните изменения и подтвердите новую ревизию.")
        return new_week(store, experiment_id, payload, actor)

    @router.post("/admin/schedule/experiments/school/{experiment_id}/selection-preview")
    def admin_school_template_selection_preview(experiment_id: str, init_data: str | None = None,
            x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        _, store = school_stores()
        try:
            return preview_school_template_selection(store, experiment_id)
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/term-comparison/choices")
    def admin_school_term_comparison_choices(experiment_id: str, payload: ScheduleTermComparisonPosition,
            init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        source, store = school_stores()
        try:
            return preview_term_comparison_choices(store, experiment_id, audience_database=source, **payload.model_dump())
        except ExperimentNotFound as error:
            raise HTTPException(404, "Черновик не найден.") from error
        except ExperimentConflict as error:
            raise HTTPException(409, "Черновик изменился. Откройте актуальную редакцию.") from error
        except ValueError as error:
            raise HTTPException(422, str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/term-comparison/apply")
    def admin_school_term_comparison_apply(experiment_id: str, payload: ScheduleTermComparisonApplyPayload,
            init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        source, store = school_stores()
        try:
            return apply_term_comparison_choice(store, experiment_id, actor_user_id=actor["id"],
                                                audience_database=source, **payload.model_dump())
        except ExperimentNotFound as error:
            raise HTTPException(404, "Черновик не найден.") from error
        except ExperimentConflict as error:
            raise HTTPException(409, "Черновик изменился. Откройте актуальную редакцию.") from error
        except ValueError as error:
            raise HTTPException(422, str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/term-comparison/decision")
    def admin_school_term_comparison_decision(experiment_id: str, payload: ScheduleTermComparisonDecisionPayload,
            init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        _, store = school_stores()
        try:
            return record_term_comparison_decision(store, experiment_id, actor_user_id=actor["id"], **payload.model_dump())
        except ExperimentNotFound as error:
            raise HTTPException(404, "Черновик не найден.") from error
        except ExperimentConflict as error:
            raise HTTPException(409, "Черновик изменился. Откройте актуальную версию и повторите решение.") from error
        except ValueError as error:
            raise HTTPException(422, str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/normalization-preview")
    def admin_school_normalization_preview(experiment_id: str, init_data: str | None = None,
            x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, principal)
        source, store = school_stores()
        try:
            draft = get_experiment(store, experiment_id)
            if draft["payload"].get("week_start"):
                raise HTTPException(status_code=422, detail="Нормализация недельных копий отключена; сохраните переопределения отдельно.")
            teachers, assignments = verified_teacher_directory_evidence(store, draft)
            return normalization_preview(draft, verified_active_teachers=teachers, verified_teacher_assignments=assignments,
                                         verified_classes=verified_administrative_classes(store),
                                         verified_group_links=verified_saved_group_warning_ids(source, draft),
                                         verified_lunch_remainders=verified_lunch_remainder_warning_ids(
                                             source, draft, draft_database=store))
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/normalization-apply")
    def admin_school_apply_selected_notes(experiment_id: str, payload: SelectedScheduleWarningsPayload,
            init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        source, store = school_stores()
        try:
            return apply_selected_schedule_notes(store, source, experiment_id, actor_user_id=actor["id"], **payload.model_dump())
        except ExperimentNotFound as error:
            raise HTTPException(404, "Черновик не найден.") from error
        except ExperimentConflict as error:
            raise HTTPException(409, "Черновик или подтверждённые данные изменились. Запустите проверку повторно.") from error
        except ValueError as error:
            raise HTTPException(422, str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/normalization-copy")
    def admin_school_normalize_copy(experiment_id: str, payload: SchoolTemplateNormalizePayload,
            init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, principal)
        source, store = school_stores()
        try:
            draft = get_experiment(store, experiment_id)
            if draft["payload"].get("week_start"):
                raise HTTPException(status_code=422, detail="Недельные копии не изменяются этим действием.")
            teachers, assignments = verified_teacher_directory_evidence(store, draft)
            preview = normalization_preview(draft, verified_active_teachers=teachers, verified_teacher_assignments=assignments,
                                         verified_classes=verified_administrative_classes(store),
                                         verified_group_links=verified_saved_group_warning_ids(source, draft),
                                         verified_lunch_remainders=verified_lunch_remainder_warning_ids(
                                             source, draft, draft_database=store))
            if draft["revision"] != payload.expected_revision or preview["source_hash"] != payload.expected_source_hash or preview["plan_hash"] != payload.expected_plan_hash:
                raise HTTPException(status_code=409, detail="Шаблон изменился после предпросмотра. Повторите анализ.")
            if not preview["automatic_count"]:
                raise HTTPException(status_code=422, detail="Нет подтверждённых автоматических преобразований для отдельной копии.")
            normalized = normalized_copy_payload(draft, preview)
            created = create_experiment(store, name=f"{draft['name']} · нормализованная копия", source="import",
                payload=normalized, actor_user_id=principal["id"], _base_version_id=draft.get("base_version_id"),
                _trusted_resolution_history=True, _copy_key=f"normalization:{experiment_id}:{preview['plan_hash']}",
                _source_guard=(experiment_id, payload.expected_revision))
            return {"id": created["id"], "revision": created["revision"], "name": created["name"],
                    "lesson_count": len(created["payload"].get("lessons") or []), "source_id": experiment_id,
                    "changed_count": preview["automatic_count"],
                    "changed_type_count": preview["activity_type_change_count"],
                    "cleared_teacher_warning_count": preview["teacher_warning_clear_count"],
                    "is_primary_template": False, "published": False}
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail="Шаблон изменился. Повторите проверку.") from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/select-primary")
    def admin_school_select_primary_template(experiment_id: str, payload: SchoolTemplateSelectPayload,
            init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        _, store = school_stores()
        try:
            preview = preview_school_template_selection(store, experiment_id)
            if preview["problems"] and not payload.acknowledge_problems:
                raise HTTPException(status_code=409, detail="Проблемные сопоставления требуют явного подтверждения после просмотра")
            return select_school_template(store, experiment_id, expected_revision=payload.expected_revision,
                expected_current_id=payload.expected_current_id,
                expected_current_revision=payload.expected_current_revision,
                expected_candidate_hash=payload.expected_candidate_hash, actor_user_id=actor["id"])
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/approve-legacy-baseline")
    def admin_school_approve_legacy_baseline(experiment_id: str, payload: SchoolTemplateBaselineApprovalPayload,
            init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        if not payload.acknowledge_missing_history:
            raise HTTPException(status_code=409, detail="Явно подтвердите отсутствие исторического снимка.")
        _, store = school_stores()
        try:
            return approve_legacy_template_baseline(store, experiment_id,
                expected_revision=payload.expected_revision,
                expected_payload_hash=payload.expected_payload_hash,
                expected_missing_revision=payload.expected_missing_revision,
                expected_missing_payload_hash=payload.expected_missing_payload_hash,
                actor_user_id=actor["id"], acknowledge_problems=payload.acknowledge_problems)
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    @router.get("/admin/schedule/experiments/school/template-selection-history")
    def admin_school_template_selection_history(init_data: str | None = None,
            x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        _, store = school_stores()
        with store.connection() as connection:
            rows = store.execute(connection, "SELECT id,previous_draft_id,previous_revision,next_draft_id,next_revision,created_at FROM school_template_selection_history ORDER BY created_at DESC,id DESC LIMIT 20").fetchall()
        return {"items": [dict(row) for row in rows]}

    @router.post("/admin/schedule/experiments/school/template-selection-rollback")
    def admin_school_template_selection_rollback(payload: SchoolTemplateRollbackPayload,
            init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
            x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
            x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        _, store = school_stores()
        try:
            return rollback_school_template(store, history_id=payload.history_id, actor_user_id=actor["id"])
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error

    def saved_schedule_export(store: Database, source: Database, experiment_id: str,
                              revision: int, preview_token: str | None = None):
        try:
            if preview_token is None:
                return preview_saved_export(store, experiment_id, expected_revision=revision, directory_database=source)
            return export_saved_schedule(store, experiment_id, expected_revision=revision, preview_token=preview_token,
                                         settings=get_settings(), directory_database=source)
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail=jsonable_encoder({"message": str(error), "current": error.current})) from error
        except ExportPreviewConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        except GoogleLiveError as error:
            raise HTTPException(status_code=502, detail="Google Sheets временно недоступен. Повторный экспорт безопасен.") from error

    @router.get("/admin/schedule/experiments/{experiment_id}/export/link")
    @router.get("/admin/schedule/experiments/school/{experiment_id}/export/link")
    def admin_schedule_export_link(experiment_id: str, expected_revision: int, request: Request,
                                   init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
                                   x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                                   x_school_admin_session: str | None = Header(default=None)):
        from backend.services.schedule_sheet_publishing import saved_export_link
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        store = database
        if "/experiments/school/" in request.scope["route"].path:
            require_real_school_admin(x_school_admin_session, actor)
            _, store = school_stores()
        try:
            return saved_export_link(store, experiment_id, expected_revision=expected_revision)
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail="Черновик изменился. Откройте текущую редакцию.") from error
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail="Черновик не найден.") from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/{experiment_id}/export/preview")
    def admin_schedule_export_preview(experiment_id: str, payload: ScheduleExportPayload, init_data: str | None = None,
                              x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return saved_schedule_export(database, database, experiment_id, payload.expected_revision)

    @router.post("/admin/schedule/experiments/{experiment_id}/export")
    def admin_schedule_export(experiment_id: str, payload: ScheduleExportConfirmPayload, init_data: str | None = None,
                              x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return saved_schedule_export(database, database, experiment_id, payload.expected_revision, payload.preview_token)

    @router.post("/admin/schedule/experiments/school/{experiment_id}/export/preview")
    def admin_school_export_preview(experiment_id: str, payload: ScheduleExportPayload, init_data: str | None = None,
                            x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                            x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, principal)
        source, store = school_stores()
        return saved_schedule_export(store, source, experiment_id, payload.expected_revision)

    @router.post("/admin/schedule/experiments/school/{experiment_id}/export")
    def admin_school_export(experiment_id: str, payload: ScheduleExportConfirmPayload, init_data: str | None = None,
                            x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                            x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, principal)
        source, store = school_stores()
        return saved_schedule_export(store, source, experiment_id, payload.expected_revision, payload.preview_token)

    @router.get("/admin/schedule/experiments/school")
    def admin_school_experiments(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, principal)
        _, store = school_stores()
        items = list_experiments(store)
        try:
            active = open_active_school_template(store)
        except ValueError:
            active = None
        if active:
            for item in items:
                if item.get("is_primary_template"):
                    item["selection_stale"] = bool(active.get("selection_stale"))
                    item["selected_revision"] = active.get("selected_revision")
        return {"items": items}

    @router.get("/admin/schedule/experiments/school/directory")
    def admin_school_directory(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, principal)
        source = school_source_database()
        return school_directory(source)

    @router.post("/admin/schedule/experiments/school/effective-week/{effective_week_id}")
    def admin_school_edit_effective_week(effective_week_id: str, current_only: bool = False, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        source, store = school_stores()
        if source is not store:
            raise HTTPException(status_code=422, detail="Historical editing requires the school workspace database")
        try:
            return create_effective_week_experiment(store, effective_week_id, actor_user_id=actor["id"], current_only=current_only)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/school")
    def admin_school_create_experiment(payload: ScheduleExperimentCreatePayload, init_data: str | None = None,
                                       x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                                       x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        _, store = school_stores()
        content = dict(payload.payload or {})
        content["draft_kind"] = "school"
        try:
            return create_experiment(store, name=payload.name, source=payload.source,
                                     payload=content, actor_user_id=actor["id"])
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/school/import")
    def admin_school_import(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, principal)
        source, store = school_stores()
        try:
            if local_school_workspace_enabled():
                return import_school_template(source, store)
            return open_active_school_template(store)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/school/audience-preview")
    def admin_school_audience_preview(payload: ScheduleExperimentAudiencePreviewPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_school_admin_session: str | None = Header(default=None)):
        import logging
        from time import perf_counter
        request_started = perf_counter()
        try:
            role_started = perf_counter()
            principal = authenticate(init_data, x_dev_auth, x_telegram_init_data)
            require_role(principal, "admin")
            role_ms = (perf_counter() - role_started) * 1000
            school_auth_started = perf_counter()
            require_real_school_admin(x_school_admin_session, principal)
            if os.getenv("MY_ISLAND_SCHOOL_WORKSPACE") == "1":
                logging.getLogger(__name__).info(
                    "school audience preview auth role_ms=%.1f school_admin_ms=%.1f",
                    role_ms, (perf_counter() - school_auth_started) * 1000,
                )
        except PostgresOperationalError as error:
            raise HTTPException(status_code=503, detail="Школьная авторизация временно недоступна") from error
        try:
            source = school_source_database()
        except (RuntimeError, ValueError) as error:
            raise HTTPException(status_code=503, detail=str(error)) from error
        try:
            preview_started = perf_counter()
            raw_date = payload.payload.get("reference_date") or payload.payload.get("week_start")
            reference_date = date.fromisoformat(str(raw_date)[:10]) if raw_date else date.today()
            needs_dated_evidence = any(isinstance(lesson, Mapping) and lesson.get("audience_snapshot")
                                       and is_legacy_group_link_note(lesson)
                                       for lesson in (payload.payload.get("lessons") or []))
            snapshot = None if needs_dated_evidence else cached_audience_snapshot(reference_date, source)
            # The normal grid preview is cached for its reference date. When
            # using it to clear an inherited group warning, prove the roster
            # on the actual lesson day, as the publication check does.
            result = (experiment_week_audience_preview(source, payload.payload, reference_date) if needs_dated_evidence
                      else experiment_audience_preview(source, payload.payload, snapshot=snapshot))
            if os.getenv("MY_ISLAND_SCHOOL_WORKSPACE") == "1":
                logging.getLogger(__name__).info(
                    "school audience preview complete cached_snapshot=%s preview_ms=%.1f request_ms=%.1f lessons=%d",
                    bool(snapshot),
                    (perf_counter() - preview_started) * 1000,
                    (perf_counter() - request_started) * 1000,
                    len(payload.payload.get("lessons") or []),
                )
            return result
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        except PostgresOperationalError as error:
            raise HTTPException(status_code=503, detail="Школьный справочник временно недоступен для расчёта аудитории") from error

    @router.get("/admin/schedule/experiments/school/{experiment_id}")
    def admin_school_get(experiment_id: str, revision_only: bool = False, lesson_changes_since: int | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_school_admin_session: str | None = Header(default=None)):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        viewer = require_real_school_admin(x_school_admin_session, principal)
        _, store = school_stores()
        try:
            if revision_only or lesson_changes_since is not None:
                with store.connection() as connection:
                    row = store.execute(connection, "SELECT revision FROM schedule_experiment_drafts WHERE id=?", (experiment_id,)).fetchone()
                if not row:
                    raise ExperimentNotFound(experiment_id)
                if lesson_changes_since is not None:
                    return experiment_change_history(store, experiment_id, lesson_changes_since)
                return {"revision": row["revision"], "actor": viewer}
            return {**get_experiment(store, experiment_id), "viewer_id": viewer}
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/duplicate")
    def admin_school_duplicate(experiment_id: str, payload: DraftCopyRequest, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        _, store = school_stores()
        try:
            return duplicate_experiment(store, experiment_id, expected_revision=payload.expected_revision,
                                        copy_request_id=str(payload.request_id) if payload.request_id else None, actor_user_id=actor["id"])
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail="Редакция изменилась. Обновите список шаблонов.") from error
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/laboratory")
    @router.post("/admin/schedule/experiments/{experiment_id}/laboratory")
    def admin_laboratory(experiment_id: str, payload: LaboratoryRequest, request: Request, init_data: str | None = None,
                         x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None),
                         x_school_admin_session: str | None = Header(default=None)):
        from backend.services.schedule_laboratories import laboratory_action
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        store = source = database
        if "/experiments/school/" in request.scope["route"].path:
            require_real_school_admin(x_school_admin_session, actor)
            source, store = school_stores()
        try:
            return laboratory_action(store, source, experiment_id, payload.expected_revision, payload.blueprint_id,
                                     payload.meeting, token=payload.token, deactivate=payload.deactivate, actor=actor["id"])
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail="Редакция изменилась. Откройте черновик заново.") from error
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail="Черновик не найден") from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.put("/admin/schedule/experiments/school/{experiment_id}")
    def admin_school_save(experiment_id: str, payload: ScheduleExperimentSavePayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_school_admin_session: str | None = Header(default=None)):
        try:
            actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
            require_real_school_admin(x_school_admin_session, actor)
            source, store = school_stores()
            return save_experiment(store, experiment_id, expected_revision=payload.expected_revision,
                                   payload=payload.payload, name=payload.name, actor_user_id=actor["id"],
                                   audience_database=source, term_comparison_key=payload.term_comparison_key,
                                   editor_audience_changes=payload.editor_audience_changes)
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail=jsonable_encoder({"message": str(error), "current": error.current})) from error
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        except PostgresOperationalError as error:
            raise HTTPException(status_code=503, detail="Школьный справочник временно недоступен; локальный черновик не записан") from error
        except sqlite3.OperationalError as error:
            raise HTTPException(status_code=503, detail=f"Локальная SQLite черновиков недоступна: {error}") from error
        except sqlite3.DatabaseError as error:
            raise HTTPException(status_code=500, detail="Ошибка локальной SQLite при записи черновика") from error

    @router.post("/admin/schedule/experiments/school/{experiment_id}/lifecycle")
    def admin_school_lifecycle(experiment_id: str, payload: DraftLifecycleRequest, init_data: str | None = None,
                               x_dev_auth: str | None = Header(default=None),
                               x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
                               x_school_admin_session: str | None = Header(default=None)):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        require_real_school_admin(x_school_admin_session, actor)
        source, store = school_stores()
        if payload.action == "delete" and source is not store:
            raise HTTPException(status_code=422, detail="Связи черновика с публикациями доступны только в школьном хранилище.")
        try:
            return manage_experiment(store, experiment_id, expected_revision=payload.expected_revision,
                                     action=payload.action, confirmed=payload.confirmed, name=payload.name, actor_user_id=actor["id"])
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail="Черновик не найден.") from error
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail="Редакция изменилась. Обновите список шаблонов.") from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/audience-preview")
    def admin_schedule_experiment_audience_preview(payload: ScheduleExperimentAudiencePreviewPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return experiment_audience_preview(database, payload.payload)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments")
    def admin_schedule_create_experiment(payload: ScheduleExperimentCreatePayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return create_experiment(database, name=payload.name, source=payload.source, payload=payload.payload, actor_user_id=actor["id"])
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.get("/admin/schedule/experiments/{experiment_id}")
    def admin_schedule_get_experiment(experiment_id: str, revision_only: bool = False, lesson_changes_since: int | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        principal = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            if revision_only or lesson_changes_since is not None:
                with database.connection() as connection:
                    row = database.execute(connection, "SELECT revision FROM schedule_experiment_drafts WHERE id=?", (experiment_id,)).fetchone()
                if not row:
                    raise ExperimentNotFound(experiment_id)
                if lesson_changes_since is not None:
                    return experiment_change_history(database, experiment_id, lesson_changes_since)
                return {"revision": row["revision"], "actor": str(principal["id"])}
            return {**get_experiment(database, experiment_id), "viewer_id": str(principal["id"])}
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/{experiment_id}/audiences/preview")
    def admin_schedule_experiment_bulk_audience_preview(experiment_id: str, payload: ScheduleExperimentAudienceBulkPreviewPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        from backend.services.constructor_resolution import bulk_audience_preview
        try:
            return bulk_audience_preview(database, experiment_id, **payload.model_dump())
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail=jsonable_encoder({"message": str(error), "current": error.current})) from error
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/{experiment_id}/audiences/apply")
    def admin_schedule_experiment_bulk_audience_apply(experiment_id: str, payload: ScheduleExperimentAudienceBulkApplyPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        from backend.services.constructor_resolution import apply_bulk_audience
        try:
            return apply_bulk_audience(database, experiment_id, actor_user_id=actor["id"], **payload.model_dump())
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail=jsonable_encoder({"message": str(error), "current": error.current})) from error
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/experiments/{experiment_id}/duplicate")
    def admin_schedule_duplicate_experiment(experiment_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return duplicate_experiment(database, experiment_id, actor_user_id=actor["id"])
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @router.delete("/admin/schedule/experiments/{experiment_id}")
    def admin_schedule_delete_experiment(experiment_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        if not get_settings().local_test_mode:
            raise HTTPException(status_code=405, detail="Используйте подтверждённое действие в школьном архиве.")
        try:
            delete_experiment(database, experiment_id)
            return {"deleted": experiment_id}
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.put("/admin/schedule/experiments/{experiment_id}")
    def admin_schedule_save_experiment(experiment_id: str, payload: ScheduleExperimentSavePayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return save_experiment(database, experiment_id, expected_revision=payload.expected_revision, payload=payload.payload, name=payload.name, actor_user_id=actor["id"])
        except ExperimentConflict as error:
            raise HTTPException(status_code=409, detail=jsonable_encoder({"message": str(error), "current": error.current})) from error
        except ExperimentNotFound as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.put("/admin/schedule/draft")
    def admin_schedule_save_draft(payload: ScheduleDraftPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        raise HTTPException(status_code=410, detail="Legacy ScheduleAdmin writes are retired; use the constructor publication workflow")

    @router.delete("/admin/schedule/draft")
    def admin_schedule_discard_draft(scope_kind: str, scope_key: str, expected_revision: int, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        raise HTTPException(status_code=410, detail="Legacy ScheduleAdmin writes are retired; use the constructor publication workflow")

    @router.post("/admin/schedule/draft/publish")
    def admin_schedule_publish_draft(payload: SchedulePublishPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        raise HTTPException(status_code=410, detail="Legacy ScheduleAdmin writes are retired; use the constructor publication workflow")

    @router.post("/admin/schedule/audience-preview")
    def admin_schedule_audience_preview(payload: ScheduleAudiencePreviewPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return audience_preview(database, payload.audience, payload.occupied_audiences)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @router.post("/admin/schedule/import-to-draft")
    def admin_schedule_import_to_draft(payload: ScheduleImportDraftPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        raise HTTPException(status_code=410, detail="Legacy ScheduleAdmin writes are retired; use the constructor publication workflow")

    @router.get("/admin/schedule/lessons")
    def admin_schedule_lessons(week_start: str | None = None, status: str | None = None, teacher_id: str | None = None, group_id: str | None = None, lesson_type: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        result = effective_blocks(database, week_start) if canonical_admin_backend_enabled() and week_start else {"status": "canonical_not_materialized", "items": []}
        return {"items": result.get("items", []), "status": result.get("status")}

    @router.get("/admin/schedule/published-view")
    def admin_schedule_published_view(week_start: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            selected = date.fromisoformat(week_start)
        except ValueError as error:
            raise HTTPException(status_code=400, detail="week_start must be an ISO date") from error
        if selected.weekday() != 0:
            raise HTTPException(status_code=400, detail="week_start must be Monday")
        if not canonical_admin_backend_enabled():
            return {"status": "canonical_backend_disabled", "published": False, "week_start": week_start, "effective_week_id": None, "items": []}
        result = published_week_view(database, week_start)
        if not result["published"]:
            return result
        with database.connection() as connection:
            group_rows = database.execute(connection, "SELECT id,name,display_name FROM groups WHERE canonical IS TRUE").fetchall()
            teacher_rows = database.execute(connection, "SELECT id,display_name FROM identities WHERE kind='teacher' AND status='active'").fetchall()
        group_names = {str(row["id"]): str(row["display_name"] or row["name"]) for row in group_rows}
        teacher_names = {str(row["id"]): str(row["display_name"] or row["id"]) for row in teacher_rows}
        items = []
        for block in result.get("items", []):
            assignments = []
            for raw in block.get("assignments", []):
                assignment = dict(raw)
                metadata = assignment.get("metadata") if isinstance(assignment.get("metadata"), dict) else {}
                details = metadata.get("constructor_details") if isinstance(metadata.get("constructor_details"), dict) else {}
                group_ids = [str(value) for value in assignment.get("canonical_group_ids") or []]
                raw_audience = metadata.get("audience") if isinstance(metadata.get("audience"), dict) else {}
                audience_rule = metadata.get("audience_rule") if isinstance(metadata.get("audience_rule"), dict) else {}
                audience = {**raw_audience, **audience_rule, "canonical_group_ids": group_ids,
                            "groups": [group_names[group_id] for group_id in group_ids if group_id in group_names]}
                teacher_ids = [str(value) for value in assignment.get("teacher_ids") or []]
                teachers = metadata.get("teachers") if isinstance(metadata.get("teachers"), list) else []
                if not teachers:
                    teachers = [teacher_names[teacher_id] for teacher_id in teacher_ids if teacher_id in teacher_names]
                assignments.append({**assignment,
                    "title": str(details.get("activityNameSnapshot") or details.get("title") or assignment.get("activity") or ""),
                    "audience": audience, "teachers": [str(name) for name in teachers],
                    "room": str(metadata.get("room") or "")})
            weekday = block.get("weekday")
            items.append({**block, "date": (selected + timedelta(days=int(weekday))).isoformat() if weekday is not None else None,
                          "assignments": assignments})
        return {**{key: value for key, value in result.items() if key != "items"}, "items": items}

    @router.get("/admin/schedule/issues")
    def admin_schedule_issues(week_start: str | None = None, status: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        result = effective_blocks(database, week_start) if canonical_admin_backend_enabled() and week_start else {"status": "canonical_not_materialized", "items": []}
        return {"items": [{"block_key": item.get("block_key"), "unresolved": item.get("unresolved", []), "status": item.get("status"), "change_kind": item.get("change_kind")} for item in result.get("items", []) if item.get("unresolved")], "status": result.get("status")}

    @router.get("/admin/schedule/reconciliation")
    def admin_schedule_reconciliation(week_start: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return {"status": "canonical_pending_reconciliation",
                "message": "Use the canonical v1 reconciliation queue; legacy mapping decisions are retired."}

    @router.get("/admin/schedule/allocation-qa")
    def admin_schedule_allocation_qa(week_start: str, grade: str | None = None, student_id: str | None = None,
                                     teacher_id: str | None = None, init_data: str | None = None,
                                     x_dev_auth: str | None = Header(default=None),
                                     x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        raise HTTPException(status_code=409, detail="Allocation QA is unavailable until the canonical effective schedule is enabled")

    @router.post("/admin/schedule/mappings")
    def admin_schedule_save_mapping(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        raise HTTPException(status_code=409, detail="Legacy schedule mappings are retired; resolve canonical v1 through the reconciliation queue")

    @router.delete("/admin/schedule/mappings/{mapping_id}")
    def admin_schedule_retire_mapping(mapping_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        raise HTTPException(status_code=409, detail="Legacy schedule mappings are retired")

    @router.get("/admin/classroom/accounts")
    def admin_classroom_accounts(
        q: str = Query("", max_length=120), role: Literal["student", "teacher"] | None = None,
        course_id: str | None = Query(None, max_length=128), grade: str | None = Query(None, max_length=12),
        status: str | None = Query(None, max_length=24), identity_id: str | None = Query(None, max_length=128),
        limit: int = Query(50, ge=1, le=100), offset: int = Query(0, ge=0),
        init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return classroom_accounts.list_accounts(database, q=q, role=role, course_id=course_id,
                                               grade=grade, status=status, identity_id=identity_id,
                                               limit=limit, offset=offset)

    @router.get("/admin/classroom/accounts/people")
    def admin_classroom_people(
        q: str = Query("", max_length=120), role: Literal["student", "teacher"] | None = None,
        init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return {"items": classroom_accounts.search_people(database, q=q, role=role)}

    @router.get("/admin/classroom/accounts/{google_user_id}/history")
    def admin_classroom_account_history(
        google_user_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return {"items": classroom_accounts.account_history(database, google_user_id)}

    def classroom_decisions(actor, changes, **options):
        try:
            return {"updated": classroom_accounts.apply_decisions(database, changes, actor["id"], **options)}
        except (ValueError, RuntimeError) as error:
            raise HTTPException(status_code=409 if isinstance(error, RuntimeError) else 400, detail=str(error)) from error

    @router.post("/admin/classroom/accounts/decisions")
    def admin_classroom_account_decisions(
        payload: ClassroomAccountDecisions, init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
    ):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return classroom_decisions(actor, [item.model_dump() for item in payload.items],
                                   reliable_only=payload.reliable_only)

    @router.post("/admin/classroom/accounts/confirm-reliable")
    def admin_classroom_account_confirm_reliable(
        init_data: str | None = None, x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"),
    ):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return classroom_decisions(actor, [], confirm_all=True)

    @router.get("/admin/classroom/syncs")
    def admin_classroom_syncs(limit: int = 20, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        return {"items": [dict(item) for item in database.list_classroom_sync_audit(max(1, min(limit, 100)))]}

    @router.post("/admin/classroom/refresh")
    def admin_classroom_refresh(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        try:
            return refresh_classroom(database, get_settings(), discovery_only=True)
        except (GoogleLiveError, ValueError, RuntimeError) as error:
            raise HTTPException(status_code=502, detail=str(error)) from error

    @router.get("/admin/classroom/courses")
    def admin_classroom_courses(
        init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(
            default=None, alias="X-Telegram-Init-Data"
        ),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return {"items": classroom_catalog(database)}

    @router.patch("/admin/classroom/courses/{course_id}")
    def admin_classroom_course_mapping(
        course_id: str,
        payload: ClassroomCourseMappingPayload,
        init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(
            default=None, alias="X-Telegram-Init-Data"
        ),
    ):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        admin = require_role(actor, "admin")
        try:
            result = database.update_classroom_course_mapping(
                course_id,
                enabled=payload.enabled,
                audience_rule=payload.audience,
                subject=payload.subject,
                actor_user_id=admin["id"],
                expected_revision=payload.expected_revision,
            )
        except (ValueError, RuntimeError) as error:
            raise HTTPException(
                status_code=409 if isinstance(error, RuntimeError) else 400,
                detail=str(error),
            ) from error
        if not result:
            raise HTTPException(status_code=404, detail="Classroom course not found")
        return {
            "item": {key: result[key] for key in ("id", "enabled", "mapping_revision")}
        }

    @router.post("/admin/classroom/courses/bulk")
    def admin_classroom_courses_bulk(
        payload: ClassroomBulkPayload,
        init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(
            default=None, alias="X-Telegram-Init-Data"
        ),
    ):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        admin = require_role(actor, "admin")
        if payload.action == "map" and payload.audience is None:
            raise HTTPException(status_code=400, detail="Audience mapping is required")
        try:
            count = database.bulk_update_classroom_courses(
                payload.course_ids,
                enabled=(payload.action == "enable")
                if payload.action in {"enable", "disable"}
                else payload.enabled,
                audience_rule=payload.audience,
                subject=payload.subject,
                actor_user_id=admin["id"],
                expected_revisions=payload.expected_revisions,
            )
        except (ValueError, RuntimeError) as error:
            raise HTTPException(
                status_code=409 if isinstance(error, RuntimeError) else 400,
                detail=str(error),
            ) from error
        return {"updated": count}

    @router.post("/admin/classroom/courses/confirm-suggestions")
    def admin_classroom_confirm_suggestions(
        payload: ClassroomSuggestionConfirmPayload,
        init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(
            default=None, alias="X-Telegram-Init-Data"
        ),
    ):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        admin = require_role(actor, "admin")
        wanted = set(payload.course_ids)
        selected = [
            course
            for course in classroom_catalog(database)
            if str(course["id"]) in wanted
        ]
        if len(selected) != len(wanted):
            raise HTTPException(status_code=404, detail="Выбранный курс не найден")
        mappings = {}
        for course in selected:
            suggestion = course["suggestion"]
            if not suggestion or suggestion["confidence"] != "high":
                raise HTTPException(
                    status_code=409,
                    detail="Предложение изменилось. Обновите список курсов.",
                )
            mappings[str(course["id"])] = {
                "audience": suggestion["audience"],
                "subject": suggestion["subject"],
            }
        try:
            count = database.bulk_confirm_classroom_suggestions(
                mappings, payload.expected_revisions, admin["id"]
            )
        except (ValueError, RuntimeError) as error:
            raise HTTPException(
                status_code=409 if isinstance(error, RuntimeError) else 400,
                detail=str(error),
            ) from error
        return {"updated": count}

    @router.get("/admin/classroom/items")
    def admin_classroom_items(
        init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(
            default=None, alias="X-Telegram-Init-Data"
        ),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        feed = read_feed(database, "admin")
        return {
            "items": feed["items"],
            "sync_state": {
                "status": feed["state"],
                "last_synced_at": feed["last_synced_at"],
            },
        }

    @router.post("/admin/classroom/sync")
    def admin_classroom_sync(
        payload: ClassroomSyncPayload,
        init_data: str | None = None,
        x_dev_auth: str | None = Header(default=None),
        x_telegram_init_data: str | None = Header(
            default=None, alias="X-Telegram-Init-Data"
        ),
    ):
        require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        try:
            return refresh_classroom(
                database, get_settings(), course_ids=payload.course_ids or None, discover_new=False
            )
        except (GoogleLiveError, ValueError, RuntimeError) as error:
            raise HTTPException(status_code=502, detail=str(error)) from error

    @router.post("/admin/identities")
    def create_student_identity(payload: IdentityPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_transaction(database, actor["id"]) as edit_db:
            try:
                identity = create_identity(edit_db, payload.display_name, payload.class_name, payload.kind, actor["id"], payload.subjects, payload.comment, payload.status)
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error
            identity_data = dict(identity)
            return {"revision": identity_data["revision"], "id": identity_data["id"], "kind": identity_data["kind"], "display_name": identity_data["display_name"], "class_name": identity_data["class_name"], "subjects": edit_db.list_teacher_subjects(identity_data["id"]) if identity_data["kind"] == "teacher" else [], "comment": identity_data.get("admin_note")}

    @router.post("/admin/groups")
    def create_student_group(payload: GroupPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_transaction(database, actor["id"]) as edit_db:
            try:
                group = create_group(edit_db, payload.name, payload.group_type, display_name=payload.display_name, subject=payload.subject, base_class_name=payload.base_class_name, subject_subgroup=payload.subject_subgroup, exam_track=payload.exam_track, default_teacher_identity_id=payload.default_teacher_identity_id, comment=payload.comment, actor_user_id=actor["id"])
                add_group_members(edit_db, group["id"], payload.add_members, actor["id"])
                group = edit_db.get_group(group["id"])
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error
            group_data = dict(group)
            return {**group_data, "comment": group_data.get("admin_note"), "active": bool(group_data.get("canonical"))}

    @router.patch("/admin/groups/{group_id}")
    def update_admin_group(group_id: str, payload: dict, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_edit(database, "groups", group_id, payload.pop("expected_revision", None), actor["id"]) as edit_db:
            members = payload.pop("add_members", [])
            try:
                allowed = {"name", "display_name", "group_type", "subject", "base_class_name", "subject_subgroup", "exam_track", "default_teacher_identity_id", "comment"}
                if set(payload) - allowed:
                    raise ValueError("Unsupported group fields were supplied")
                if payload or not members:
                    edit_db.update_admin_group(group_id, payload, actor["id"])
                add_group_members(edit_db, group_id, members, actor["id"])
                group = edit_db.get_group(group_id)
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error
            if not group:
                raise HTTPException(status_code=404, detail="Group was not found")
            group_data = dict(group)
            return {**group_data, "comment": group_data.get("admin_note"), "active": bool(group_data.get("canonical"))}

    @router.post("/admin/memberships/transfer")
    def transfer_student_membership(payload: MembershipTransferPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_edit(database, "identities", payload.identity_id, payload.expected_revision, actor["id"]) as edit_db:
            try:
                result = edit_db.update_student_memberships(payload.identity_id, payload.from_group_id, payload.to_group_id, actor["id"], payload.reason)
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error
            return {**result, "revision": edit_db.get_identity(payload.identity_id)["revision"]}

    @router.post("/admin/memberships")
    def create_student_membership(payload: MembershipPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_edit(database, "identities", payload.identity_id, payload.expected_revision, actor["id"]) as edit_db:
            try:
                membership = add_membership(edit_db, payload.group_id, payload.identity_id, "admin_override", payload.member_role, payload.source_ref or "admin_editor", actor["id"])
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error
            return {"revision": edit_db.get_identity(payload.identity_id)["revision"], "id": membership["id"], "group_id": membership["group_id"], "identity_id": membership["identity_id"], "member_role": membership["member_role"], "active": membership["active"]}

    @router.post("/admin/membership-overrides")
    def create_membership_override(payload: MembershipOverridePayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_edit(database, "identities", payload.identity_id, payload.expected_revision, actor["id"]) as edit_db:
            if payload.member_role != "student" or payload.action not in {"include", "exclude"} or not payload.reason.strip():
                raise HTTPException(status_code=400, detail="A student membership action and reason are required")
            try:
                result = edit_db.update_student_memberships(payload.identity_id, None if payload.action == "include" else payload.group_id, payload.group_id if payload.action == "include" else None, actor["id"], payload.reason)
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error
            return {"identity_id": result["identity_id"], "group_id": payload.group_id, "action": payload.action, "active": True}

    @router.post("/admin/teacher-assignments")
    def create_teacher_assignment(payload: TeacherAssignmentPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        with directory_edit(database, "identities", payload.teacher_identity_id, payload.expected_revision, actor["id"]) as edit_db:
            try:
                if payload.grade_level and not edit_db.teacher_grade_assignment_schema_ready():
                    raise HTTPException(status_code=409, detail="Grade-wide teacher assignments require migration 036")
                if payload.assignment_id:
                    if payload.active and payload.group_id and not payload.grade_level:
                        dimensions = {name: getattr(payload, name) for name in ("base_class_name", "subject_subgroup", "classroom_course_id", "exam_track") if name in payload.model_fields_set}
                        item = edit_db.replace_teacher_assignment(payload.assignment_id, payload.teacher_identity_id,
                            payload.group_id, payload.subject, actor["id"], **dimensions)
                    elif payload.active and payload.grade_level and not payload.group_id:
                        dimensions = {name: getattr(payload, name) for name in ("exam_track", "classroom_course_id") if name in payload.model_fields_set}
                        item = edit_db.replace_teacher_grade_assignment(payload.assignment_id, payload.teacher_identity_id,
                            payload.grade_level, payload.subject, actor["id"], **dimensions)
                    elif not payload.active and not payload.group_id and not payload.grade_level:
                        item = edit_db.deactivate_teacher_assignment(payload.assignment_id, payload.teacher_identity_id, actor["id"])
                    else:
                        raise ValueError("Assignment update requires assignment_id with either a canonical group or active=false")
                    if not item:
                        raise HTTPException(status_code=404, detail="Teacher assignment was not found")
                    return {"revision": edit_db.get_identity(payload.teacher_identity_id)["revision"], "id": str(item["id"]), "active": bool(item["active"])}
                if bool(payload.group_id) == bool(payload.grade_level):
                    raise ValueError("Provide exactly one of group_id or grade_level")
                if payload.grade_level:
                    dimensions = {name: getattr(payload, name) for name in ("exam_track", "classroom_course_id") if name in payload.model_fields_set}
                    items = edit_db.set_teacher_grade_assignments(payload.teacher_identity_id, payload.grade_level, payload.subject, payload.active, actor["id"], **dimensions)
                    return {"revision": edit_db.get_identity(payload.teacher_identity_id)["revision"], "items": [{"id": item["id"], "group_id": None, "grade_level": item["grade_level"], "active": item["active"]} for item in items]}
                item = assign_teacher(
                    edit_db,
                    payload.teacher_identity_id,
                    payload.group_id,
                    payload.subject,
                    payload.active,
                    actor["id"],
                    base_class_name=payload.base_class_name,
                    subject_subgroup=payload.subject_subgroup,
                    classroom_course_id=payload.classroom_course_id,
                    exam_track=payload.exam_track,
                )
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error
            return {"revision": edit_db.get_identity(payload.teacher_identity_id)["revision"], "id": item["id"], "active": item["active"]}

    @router.post("/admin/homeroom-assignments")
    def create_homeroom_assignment(payload: HomeroomAssignmentPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        actor = require_role(telegram_user, "admin")
        try:
            with directory_edit(database, "identities", payload.teacher_identity_id, payload.expected_revision, actor["id"]) as db:
                check_revision(db, "groups", payload.group_id, payload.expected_group_revision)
                item = assign_homeroom(db, payload.teacher_identity_id, payload.group_id, payload.active, actor["id"])
                db.record_audit_event("homeroom_assignment.updated", "homeroom_assignment", {"teacher_identity_id": payload.teacher_identity_id, "group_id": payload.group_id, "active": payload.active}, actor["id"])
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        return {"id": item["id"], "active": item["active"]}

    @router.post("/admin/schedule-scopes")
    def create_schedule_scope(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(telegram_user, "admin")
        raise HTTPException(status_code=409, detail="Legacy schedule scopes are retired; canonical audiences are approved with the canonical template")

    @router.get("/admin/access")
    def admin_access(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        return access_call(access_snapshot, actor["id"])

    @router.post("/admin/access/claims/{claim_id}")
    def admin_access_review(claim_id: str, payload: AccessReviewPayload, background: BackgroundTasks, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        claim = access_call(resolve_access_claim, actor["id"], claim_id, payload.decision,
                            identity_id=payload.identity_id, reason=payload.reason, replace_user_id=payload.replace_user_id)
        notify_claim(background, claim)
        return {"ok": True}

    @router.post("/admin/access/accounts/{user_id}")
    def admin_access_change(user_id: str, payload: AccessAccountPayload, background: BackgroundTasks, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        if payload.action == "link" and "expected_identity_id" not in payload.model_fields_set:
            raise HTTPException(status_code=400, detail="Обновите список и подтвердите текущую привязку.")
        claim = access_call(change_account, actor["id"], user_id, payload.action, identity_id=payload.identity_id,
                            replace_user_id=payload.replace_user_id, expected_identity_id=payload.expected_identity_id,
                            check_expected="expected_identity_id" in payload.model_fields_set)
        if claim:
            notify_claim(background, claim)
        return {"ok": True}

    @router.post("/admin/claims/{claim_id}/review")
    def review_claim(claim_id: str, payload: ReviewPayload, background: BackgroundTasks, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        if payload.status not in {"approved", "rejected"}:
            raise HTTPException(status_code=400, detail="Некорректное решение по заявке.")
        decision = "approve" if payload.status == "approved" else "reject"
        claim = access_call(resolve_access_claim, actor["id"], claim_id, decision, reason=payload.reason)
        notify_claim(background, claim)
        return {"id": claim["id"], "status": claim["status"]}

    @router.post("/admin/users/{user_id}/roles")
    def update_user_roles(user_id: str, payload: RolesPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = require_role(authenticate(init_data, x_dev_auth, x_telegram_init_data), "admin")
        action = "grant_admin" if "admin" in payload.roles else "remove_admin"
        access_call(change_account, actor["id"], user_id, action, expected_roles=set(payload.roles))
        user = database.get_access_subject(user_id=user_id)
        roles = database.list_user_roles(user_id)
        return {"user_id": user_id, "roles": roles, "primary_role": user["role"]}

    def require_generic_preview_scope() -> None:
        settings = get_settings()
        local_school_mode = (os.getenv("MY_ISLAND_SCHOOL_WORKSPACE") == "1" or
                             os.getenv("MY_ISLAND_READ_ONLY_SCHOOL_WORKSPACE") == "1")
        if not settings.local_test_mode and local_school_mode and not isinstance(database, SchoolPreviewDatabase):
            raise HTTPException(status_code=409, detail=GENERIC_PREVIEW_SCHOOL_MODE_DETAIL)

    @router.get("/admin/previews/people")
    def preview_people(role: str, q: str | None = None, class_name: str | None = None, group_id: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(actor, "admin")
        require_generic_preview_scope()
        if role not in {"student", "teacher"}:
            raise HTTPException(status_code=400, detail="role must be student or teacher")
        items = database.list_preview_people(role, q, class_name, group_id)
        filters = database.list_people_filter_options(role=role)
        groups = [{"id": str(item["id"]), "name": item.get("display_name") or item["name"]} for item in filters["groups"]]
        classes = [str(item["value"]) for item in filters["classes"]]
        return {"items": items, "groups": groups, "classes": classes}

    @router.post("/admin/previews")
    def start_preview(payload: PreviewPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        reviewer = require_role(actor, "admin")
        require_generic_preview_scope()
        if payload.role not in {"student", "teacher"}:
            raise HTTPException(status_code=400, detail="role must be student or teacher")
        target = database.get_identity(payload.target_identity_id)
        if not target or target["kind"] != payload.role or target["status"] != "active":
            raise HTTPException(status_code=404, detail="Active canonical identity was not found")
        created_at = datetime.now(timezone.utc).replace(microsecond=0).strftime("%Y-%m-%d %H:%M:%S")
        expires_at = (datetime.now(timezone.utc) + timedelta(hours=1)).replace(microsecond=0).strftime("%Y-%m-%d %H:%M:%S")
        if isinstance(database, SchoolPreviewDatabase):
            preview = database.create_student_preview(reviewer["id"], reviewer["id"], created_at, expires_at,
                                                      target_identity_id=target["id"], role=payload.role)
        else:
            preview = database.create_student_preview(reviewer["id"], reviewer["id"], created_at, expires_at, target_identity_id=target["id"])
        return {"id": preview["id"], "role": payload.role,
                "target": {"identity_id": str(target["id"]), "display_name": target["display_name"], "class_name": target["class_name"]},
                "expires_at": preview["expires_at"]}

    @router.post("/admin/previews/{preview_id}/end")
    def end_preview(preview_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        reviewer = require_role(actor, "admin")
        require_generic_preview_scope()
        return {"ended": database.end_student_preview(preview_id, reviewer["id"])}

    @router.get("/admin/previews/{preview_id}/diagnostics")
    def preview_diagnostics(preview_id: str, start_day: str | None = None, end_day: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        reviewer = require_role(actor, "admin")
        require_generic_preview_scope()
        preview = database.get_active_student_preview(preview_id, reviewer["id"])
        target = database.get_identity(preview["target_identity_id"]) if preview and preview["target_identity_id"] else None
        if not target or target["status"] != "active":
            raise HTTPException(status_code=404, detail="Preview is invalid or expired")
        if start_day:
            try:
                date.fromisoformat(start_day)
                if end_day:
                    date.fromisoformat(end_day)
            except ValueError as error:
                raise HTTPException(status_code=400, detail="start_day and end_day must be ISO dates") from error
        person = database.get_people_library_person(target["id"])
        memberships = (person or {}).get("groups", [])
        if target["kind"] == "teacher":
            memberships = [{"id": item.get("group_id"), "name": item.get("group_display_name") or item.get("group_name")}
                          for item in (person or {}).get("teacher_assignments", []) if item.get("group_id") is not None]
        schedule = None
        if target["kind"] == "student" and start_day:
            schedule = project_student_range(database, target["id"], start_day, end_day)
        elif target["kind"] == "teacher" and start_day:
            schedule = project_teacher_range(database, target["id"], start_day, end_day)
        journal_data = database.preview_journal_diagnostics(target["id"]) if target["kind"] == "student" else None
        journal_state = journal_data["mapping_state"] if journal_data else "not_applicable"
        schedule_data = {"state": (schedule or {}).get("status", "not_requested"),
                         "lesson_count": len((schedule or {}).get("items", [])),
                         "publications": (schedule or {}).get("publications", [schedule["publication"]] if schedule and schedule.get("publication") else []),
                         "issues": (schedule or {}).get("issues", [])}
        journal = {"state": journal_state, "count": journal_data["current_result_count"], **journal_data} if journal_data else {"state": "not_applicable", "count": 0}
        settings = get_settings()
        data_source = _preview_data_source(database, settings)
        return {"identity": {"identity_id": str(target["id"]), "kind": target["kind"], "display_name": target["display_name"], "class_name": target["class_name"]},
                "groups": [{"id": str(item.get("id")), "name": item.get("display_name") or item.get("name")} for item in memberships if item.get("id") is not None],
                "schedule": schedule_data, "journals": journal, "source_mode": "canonical", "data_source": data_source,
                "issues": schedule_data["issues"], "expires_at": preview["expires_at"]}

    @router.post("/admin/student-previews")
    def start_student_preview(payload: StudentPreviewPayload, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        reviewer = require_role(actor, "admin")
        identity_id = payload.target_user_id.removeprefix("identity:") if payload.target_user_id.startswith("identity:") else None
        target_user = None if identity_id else database.get_user_by_id(payload.target_user_id)
        target = database.get_student_identity(identity_id or (target_user["identity_id"] if target_user else ""))
        if not target or not target["identity_id"] or target["kind"] != "student":
            raise HTTPException(status_code=400, detail="Only a student identity can be previewed")
        created_at = datetime.now(timezone.utc).replace(microsecond=0).strftime("%Y-%m-%d %H:%M:%S")
        expires_at = (datetime.now(timezone.utc) + timedelta(hours=1)).replace(microsecond=0).strftime("%Y-%m-%d %H:%M:%S")
        target_user_id = target_user["id"] if target_user else reviewer["id"]
        preview = database.create_student_preview(reviewer["id"], target_user_id, created_at, expires_at, target_identity_id=target["identity_id"])
        profile = database.get_student_profile(target["id"])
        return {"id": preview["id"], "expires_at": preview["expires_at"], "target": {"id": target["id"], "display_name": profile["user"]["display_name"] if profile else target["display_name"], "class_name": profile["user"]["class_name"] if profile else target["class_name"]}}

    @router.post("/admin/student-previews/{preview_id}/end")
    def end_student_preview(preview_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        reviewer = require_role(actor, "admin")
        return {"ended": database.end_student_preview(preview_id, reviewer["id"])}

    @router.get("/admin/students/{user_id}/schedule-explanations")
    def student_schedule_explanations(user_id: str, start_day: str, end_day: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data")):
        actor = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        require_role(actor, "admin")
        target = database.get_user_by_id(user_id)
        if not target or not target["identity_id"] or not database.user_has_role(target["id"], "student"):
            raise HTTPException(status_code=404, detail="Approved student not found")
        try:
            date.fromisoformat(start_day)
            if end_day:
                date.fromisoformat(end_day)
        except ValueError as error:
            raise HTTPException(status_code=400, detail="start_day and end_day must be ISO dates") from error
        return {"items": database.list_schedule_explanations_for_user(target["id"], start_day, end_day)}

    @router.get("/teacher/courses")
    def teacher_courses(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = preview_subject(telegram_user, x_preview_id, "teacher") if x_preview_id else require_role(telegram_user, "teacher")
        if not user["identity_id"]:
            return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": "not_configured", "items": []}
        return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": "approved", "items": [dict(item) for item in database.list_teacher_courses(f"identity:{user['identity_id']}")]}

    @router.get("/teacher/classroom/items")
    def teacher_classroom_items(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user=authenticate(init_data,x_dev_auth,x_telegram_init_data)
        user=preview_subject(telegram_user,x_preview_id,"teacher") if x_preview_id else require_role(telegram_user,"teacher")
        if not user.get("identity_id"):
            return {"state":"not_configured","items":[]}
        feed=read_feed(database,"teacher",user["identity_id"])
        return {"state":feed["state"],"classroom_state":feed["state"],"last_synced_at":feed["last_synced_at"],"items":feed["items"]}

    @router.get("/teacher/home")
    def teacher_home(day: str | None = None, summary_only: bool = False, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = preview_subject(telegram_user, x_preview_id, "teacher") if x_preview_id else require_role(telegram_user, "teacher")
        requested_day = day or date.today().isoformat()
        try:
            date.fromisoformat(requested_day)
        except ValueError as error:
            raise HTTPException(status_code=400, detail="day must be ISO date") from error
        if not user["identity_id"]:
            return {"state": "not_configured", "schedule": [], "day_modes": [], "groups": [], "information": []}
        if summary_only:
            return {"groups": preview_teacher_groups(user) if x_preview_id else database.list_teacher_groups(f"identity:{user['identity_id']}"),
                    "information": [] if x_preview_id else [dict(row) for row in database.list_active_announcements(f"identity:{user['identity_id']}", "teacher")]}
        if not canonical_backend_enabled():
            return {
                "state": "canonical_backend_disabled",
                "schedule": [], "day_modes": [],
                "groups": database.list_teacher_groups(f"identity:{user['identity_id']}"),
                "information": [dict(row) for row in database.list_active_announcements(f"identity:{user['identity_id']}", "teacher")],
            }
        schedule_projection = project_teacher_range(database, user["identity_id"], requested_day)
        if x_preview_id:
            return {"state": schedule_projection.get("status"), "schedule": schedule_projection.get("items", []),
                    "day_modes": schedule_projection.get("day_modes", []), "schedule_issues": schedule_projection.get("issues", []), "groups": preview_teacher_groups(user), "information": []}
        return {
            "state": schedule_projection.get("status"),
            "schedule": schedule_projection.get("items", []),
            "day_modes": schedule_projection.get("day_modes", []), "schedule_issues": schedule_projection.get("issues", []),
            "groups": database.list_teacher_groups(f"identity:{user['identity_id']}"),
            "information": [dict(row) for row in database.list_active_announcements(f"identity:{user['identity_id']}", "teacher")],
        }

    @router.get("/teacher/groups")
    def teacher_groups(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = preview_subject(telegram_user, x_preview_id, "teacher") if x_preview_id else require_role(telegram_user, "teacher")
        return {"items": preview_teacher_groups(user) if x_preview_id else (database.list_teacher_groups(f"identity:{user['identity_id']}") if user["identity_id"] else [])}

    @router.get("/teacher/profile")
    def teacher_profile(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = preview_subject(telegram_user, x_preview_id, "teacher") if x_preview_id else require_role(telegram_user, "teacher")
        if x_preview_id:
            return {"state": "approved", "user": {"identity_id": str(user["identity_id"]), "display_name": user["display_name"], "class_name": user["class_name"]}, "groups": preview_teacher_groups(user)}
        profile = database.get_teacher_profile(user["id"], expected_identity_id=user["identity_id"])
        if not profile:
            return {"state": "not_configured", "user": None, "groups": []}
        return {"state": "approved", **profile}

    @router.get("/teacher/journals")
    def teacher_journals(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = preview_subject(telegram_user, x_preview_id, "teacher") if x_preview_id else require_role(telegram_user, "teacher")
        items = database.teacher_journal_sources(f"identity:{user['identity_id']}") if user["identity_id"] else []
        return {"state": "approved", "items": items}

    @router.get("/teacher/groups/{group_id}")
    def teacher_group(group_id: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = preview_subject(telegram_user, x_preview_id, "teacher") if x_preview_id else require_role(telegram_user, "teacher")
        if not database.teacher_can_access_group(f"identity:{user['identity_id']}", group_id):
            raise HTTPException(status_code=403, detail="Teacher is not assigned to this group")
        journal = journal_view(database.list_group_journal(group_id, teacher_user_id=f"identity:{user['identity_id']}"))
        grade_histories = journal.pop("students")
        students = database.list_group_students(group_id)
        if not students:
            students = [
                {
                    "id": item.get("journal_student_id") or f"journal:{item['name']}",
                    "display_name": item["name"],
                    "class_name": None,
                    "source": "journal_snapshot",
                    "identity_id": item.get("identity_id"),
                }
                for item in grade_histories
            ]
        return {"students": students, "grade_histories": grade_histories, **journal}

    @router.get("/teacher/journals/{source_id}/{group_marker}")
    def teacher_journal_marker(source_id: str, group_marker: str, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = preview_subject(telegram_user, x_preview_id, "teacher") if x_preview_id else require_role(telegram_user, "teacher")
        marker = group_marker.strip()
        detail = database.teacher_journal_detail(f"identity:{user['identity_id']}", source_id, marker)
        if not detail:
            raise HTTPException(status_code=403, detail="Teacher is not assigned to this journal subgroup")
        return detail

    @router.get("/teacher/information")
    def teacher_information(init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = preview_subject(telegram_user, x_preview_id, "teacher") if x_preview_id else require_role(telegram_user, "teacher")
        if x_preview_id:
            return {"items": []}
        return {"items": [dict(row) for row in database.list_active_announcements(f"identity:{user['identity_id']}", "teacher")]}

    @router.get("/teacher/schedule")
    def teacher_schedule(start_day: str, end_day: str | None = None, init_data: str | None = None, x_dev_auth: str | None = Header(default=None), x_telegram_init_data: str | None = Header(default=None, alias="X-Telegram-Init-Data"), x_preview_id: str | None = Header(default=None, alias="X-Preview-Id")):
        telegram_user = authenticate(init_data, x_dev_auth, x_telegram_init_data)
        user = preview_subject(telegram_user, x_preview_id, "teacher") if x_preview_id else require_role(telegram_user, "teacher")
        try:
            date.fromisoformat(start_day)
            if end_day:
                date.fromisoformat(end_day)
        except ValueError as error:
            raise HTTPException(status_code=400, detail="start_day and end_day must be ISO dates") from error
        if not user["identity_id"]:
            return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": "not_configured", "items": [], "day_modes": []}
        if not canonical_backend_enabled():
            return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": "canonical_backend_disabled", "items": [], "issues": [], "day_modes": []}
        projection = project_teacher_range(database, user["identity_id"], start_day, end_day)
        return {"mode": "dev" if telegram_user.get("dev") else "telegram", "state": projection.get("status"), "items": projection.get("items", []), "issues": projection.get("issues", []), "day_modes": projection.get("day_modes", []),
                "publications": projection.get("publications", [projection["publication"]] if projection.get("publication") else [])}

    @router.api_route("/student/{preview_guard_path:path}", methods=["POST", "PUT", "PATCH", "DELETE"])
    @router.api_route("/teacher/{preview_guard_path:path}", methods=["POST", "PUT", "PATCH", "DELETE"])
    def preview_write_fallback(preview_guard_path: str, request: Request):
        if request.headers.get("x-preview-id") or request.headers.get("x-student-preview-id"):
            raise HTTPException(status_code=403, detail="Preview sessions are read-only")
        raise HTTPException(status_code=404, detail="Not found")

    return router
