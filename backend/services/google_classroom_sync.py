from __future__ import annotations

import json
from typing import Any

from backend.database import Database
from backend.services.google_live import GoogleLiveClient
from backend.services.classroom_snapshot import write_snapshot


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


ROSTER_METADATA = ("roster_checked_at", "roster_catalog_version", "roster_unavailable", "roster_changes")


def normalize_course(course: dict[str, Any]) -> dict[str, Any]:
    source = {key: course[key] for key in ("id", "name", "section", "description", "room", "courseState", "updateTime", "alternateLink") if key in course}
    for key in ROSTER_METADATA:
        if key in course:
            source[key] = course[key]
    return {
        "external_id": str(course.get("id", "")),
        "title": str(course.get("name", "")).strip(),
        "section": course.get("section"),
        "description": course.get("description"),
        "room": course.get("room"),
        "update_time": course.get("updateTime"),
        "state": course.get("courseState"),
        "alternate_link": course.get("alternateLink"),
        "raw_source": _json(source),
    }


def sync_classroom_course(
    database: Database,
    client: GoogleLiveClient,
    course: dict[str, Any],
    *,
    teacher_account: str,
    identity_map: dict[str, Any] | None = None,
    group_id: Any | None = None,
) -> dict[str, int]:
    normalized_course = normalize_course(course)
    if not normalized_course["external_id"] or not normalized_course["title"]:
        raise ValueError("Classroom course is missing id or name")
    course_id = normalized_course["external_id"]
    try:
        # Complete the read phase first. An API failure therefore cannot partially replace
        # the last normalized snapshot.
        works = client.coursework(course_id)
        dedicated_materials = client.coursework_materials(course_id)
    except Exception:
        database.record_audit_event("classroom_sync.failed", "classroom_sync", {"course_id": course_id})
        raise

    try:
        course_row = (database.upsert_discovered_classroom_course(normalized_course, teacher_account)
                      if group_id is None else database.upsert_classroom_course(normalized_course, teacher_account, group_id=group_id))
        counts = write_snapshot(database, course_row["id"], works, dedicated_materials)
        database.record_audit_event("classroom_sync.success", "classroom_sync", {"course_id": course_id, "counts": counts})
        return counts
    except Exception:
        database.record_audit_event("classroom_sync.failed", "classroom_sync", {"course_id": course_id})
        raise
