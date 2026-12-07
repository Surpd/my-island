"""Local-only roster evidence. Matching here never grants Campus access."""

import re
from collections import defaultdict
from datetime import datetime, timezone
from urllib.parse import quote


def name_key(value):
    tokens = re.findall(r"[^\W\d_]+", str(value or "").casefold().replace("ё", "е"))
    return tuple(sorted(tokens)) if len(tokens) >= 2 else ()


def load_directory(database):
    directory = defaultdict(list)
    with database.connection() as conn:
        for row in database.execute(
            conn, "SELECT id,kind,display_name FROM identities WHERE status='active'"
        ):
            directory[row["kind"], name_key(row["display_name"])].append(str(row["id"]))
    return directory


def _names(client, course_id, role):
    params = {"pageSize": "100", "fields": f"nextPageToken,{role}(profile(name(fullName)))"}
    while True:
        response = client.get(
            "https://classroom.googleapis.com/", f"v1/courses/{quote(str(course_id), safe='')}/{role}", params
        )
        for row in response.get(role, []):
            yield ((row.get("profile") or {}).get("name") or {}).get("fullName") or ""
        if not response.get("nextPageToken"):
            return
        params["pageToken"] = response["nextPageToken"]


def enrich_roster(client, course, directory):
    result = dict(course)
    for role, kind in (("teachers", "teacher"), ("students", "student")):
        names = list(_names(client, course["id"], role))
        matches = set()
        for name in names:
            key = name_key(name)
            candidates = directory.get((kind, key), []) if key else []
            if len(candidates) == 1:
                matches.add(candidates[0])
        result[f"matched_{kind}_ids"] = sorted(matches)
        if kind == "teacher":
            result["teacher_names"] = sorted({name for name in names if name})
        else:
            result["student_count"] = len(names)
    result["roster_checked_at"] = datetime.now(timezone.utc).isoformat()
    return result


def cached_roster(client, course, directory, previous_source=None):
    """Reuse complete evidence briefly and mark a failed recheck as unknown."""
    import json
    from datetime import timedelta
    from backend.services.google_live import GoogleLiveError

    try:
        previous = json.loads(previous_source) if isinstance(previous_source, str) else previous_source or {}
    except (TypeError, json.JSONDecodeError):
        previous = {}
    if not isinstance(previous, dict):
        previous = {}
    fields = (
        "matched_teacher_ids",
        "matched_student_ids",
        "teacher_names",
        "student_count",
        "roster_checked_at",
    )
    evidence = {k: previous[k] for k in fields if k in previous}
    if evidence.get("roster_checked_at"):
        try:
            timestamp = datetime.fromisoformat(str(evidence["roster_checked_at"]).replace("Z", "+00:00"))
            if timestamp.tzinfo is None:
                timestamp = timestamp.replace(tzinfo=timezone.utc)
            if datetime.now(timezone.utc) - timestamp < timedelta(hours=6):
                return {**course, **evidence}
        except (TypeError, ValueError):
            pass
    try:
        return enrich_roster(client, course, directory)
    except GoogleLiveError:
        # Incomplete or stale roster evidence must never promote a suggestion.
        return {**course, **evidence, "roster_unavailable": True}
