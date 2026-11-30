"""Admin read models for one published school day and the independent planning card."""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from urllib.parse import quote, urlencode
from zoneinfo import ZoneInfo

from backend.database import Database
from backend.services import canonical_schedule as canonical
from backend.services.constructor_publication import preview_publication
from backend.services.schedule_occurrence_lineage import pair_occurrences
from backend.services.schedule_rooms import display_room, room_key


def school_day(now: datetime | None = None) -> tuple[date, str]:
    zone = ZoneInfo(os.environ.get("SCHOOL_TIMEZONE", "Europe/Moscow"))
    return (now or datetime.now(timezone.utc)).astimezone(zone).date(), zone.key


def _record_id(*parts) -> str:
    return sha256(json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def _occurrence(assignment, block, index):
    meta = assignment.get("metadata") or {}
    mode = meta.get("day_plan_mode") or "normal"
    activity = assignment.get("activity")
    kind = meta.get("activity_type") or "lesson"
    if activity == "NO_LESSON" or kind in {"lunch", "break"} or meta.get("special_mark") in {"no_lesson", "lunch", "break"}:
        return None
    room = display_room(meta.get("room"))
    if mode in {"sdep", "online"} or room_key(room) in {"online", "онлайн"}:
        room = ""
    start, end = str(block.get("start_time") or ""), str(block.get("end_time") or "")
    start_min, end_min = canonical._clock_minutes(start), canonical._clock_minutes(end)
    teachers = sorted({str(x) for x in assignment.get("teacher_ids") or []}) if mode != "sdep" else []
    group_ids = sorted(set(canonical._assignment_group_ids(assignment)))
    responsible = sorted({str(x) for x in meta.get("responsible_teacher_ids") or []})
    joint = meta.get("joint_activity_id") if meta.get("audience_coverage") == "explicit" else None
    origin = meta.get("constructor_lesson_id")
    key = _record_id("joint", joint, start, end, "cancelled" if block.get("change_kind") == "cancelled" else "scheduled") if joint else _record_id("assignment", block["block_key"], origin or index)
    return {"id": key, "activity": activity, "activity_type": kind, "delivery_mode": mode,
            "teacher_ids": teachers, "responsible_teacher_ids": responsible,
            "group_ids": group_ids, "grade_scope": str(block.get("grade_scope") or "") or None,
            "activity_format": meta.get("activity_format"), "joint_activity_id": joint,
            "room": room or None, "start": start, "end": end,
            "duration_minutes": end_min - start_min if start_min is not None and end_min is not None and end_min > start_min else None,
            "lesson_id": origin, "lesson_ids": [origin] if origin else [], "block_keys": [block["block_key"]], "change": "unchanged"}


def _overlaps(occurrences):
    resources = defaultdict(list)
    for item in occurrences:
        if item["change"] == "cancelled" or item["duration_minutes"] is None:
            continue
        if item["room"]:
            resources[("room", room_key(item["room"]))].append(item)
        for teacher in item["teacher_ids"]:
            resources[("teacher", teacher)].append(item)
    alerts = []
    for (kind, resource), items in resources.items():
        active = []
        for current in sorted(items, key=lambda x: (canonical._clock_minutes(x["start"]), x["id"])):
            start = canonical._clock_minutes(current["start"])
            active = [other for other in active if canonical._clock_minutes(other["end"]) > start]
            for other in active:
                ids = sorted([current["id"], other["id"]])
                alerts.append({"code": kind + "_overlap", "id": _record_id(kind, resource, ids),
                               "resource": resource, "occurrence_ids": ids})
            active.append(current)
    return alerts


def _decorate_directory(database, occurrences):
    groups = sorted({key for row in occurrences for field in ("group_ids", "previous_group_ids") for key in row.get(field, [])})
    teacher_fields = ("teacher_ids", "responsible_teacher_ids", "previous_teacher_ids", "previous_responsible_teacher_ids")
    teachers = sorted({key for row in occurrences for field in teacher_fields for key in row.get(field, [])})
    labels = {}
    with database.connection() as connection:
        for keys, table, fields in (
            (groups, "groups", "COALESCE(display_name,name) AS name,group_type,base_class_name"),
            (teachers, "identities", "display_name AS name,status"),
        ):
            labels[table] = {}
            for offset in range(0, len(keys), 500):
                batch = keys[offset:offset + 500]
                placeholders = ",".join("?" for _ in batch)
                rows = database.execute(connection, f"""SELECT CAST(id AS TEXT) AS id,{fields}
                    FROM {table} WHERE CAST(id AS TEXT) IN ({placeholders})""", tuple(batch)).fetchall()
                labels[table].update({row["id"]: dict(row) for row in rows})
    for row in occurrences:
        row["groups"] = [dict(labels["groups"].get(key, {"id": key, "name": None})) for key in row.get("group_ids", [])]
        if "previous_group_ids" in row:
            row["previous_groups"] = [dict(labels["groups"].get(key, {"id": key, "name": None})) for key in row["previous_group_ids"]]
        for field in teacher_fields:
            if field in row:
                row[field.replace("teacher_ids", "teachers")] = [
                    labels["identities"].get(key, {"id": key, "name": None}) for key in row[field]]


def _baseline_intervals(database, version_id):
    with database.connection() as connection:
        rows = database.execute(connection, """SELECT id AS canonical_block_id,block_key,weekday,start_time,end_time
            FROM canonical_schedule_blocks WHERE version_id=?""", (version_id,)).fetchall()
    return {str(row["canonical_block_id"]): dict(row) for row in rows}


def _cross_block_moves(database, blocks, monday):
    """Pair explicit lesson lineage when the overlay cancels and adds different block keys."""
    changed = {"cancelled": defaultdict(list), "added": defaultdict(list)}
    for block in blocks:
        change = "added" if block["change_kind"] == "weekly_only" else block["change_kind"]
        if change not in changed or block.get("weekday") is None:
            continue
        patch = block.get("patch") if change == "added" else None
        for index, assignment in enumerate(canonical._assignments(database, block["canonical_block_id"], patch)):
            item = _occurrence(assignment, block, index)
            if item and item["lesson_id"]:
                interval = {"day": (monday + timedelta(days=block["weekday"])).isoformat(),
                            "start": item["start"], "end": item["end"]}
                changed[change][item["lesson_id"]].append((interval, block["block_key"]))
    pairs = {}
    for lesson_id, previous in changed["cancelled"].items():
        current = changed["added"].get(lesson_id, [])
        if len(previous) == len(current) == 1 and previous[0][0] != current[0][0]:
            pairs[lesson_id] = previous[0][0], current[0][0], current[0][1]
    return pairs


def _compare_fields(item, previous, interval_changed):
    changes = []
    if interval_changed:
        changes.append("moved")
        item["previous_interval"] = {key: previous[key] for key in ("day", "start", "end")}
    if previous["teacher_ids"] != item["teacher_ids"]:
        changes.append("teacher_replaced")
        item["previous_teacher_ids"] = previous["teacher_ids"]
    fields = ("activity", "activity_type", "delivery_mode", "activity_format", "room",
              "grade_scope", "group_ids", "responsible_teacher_ids")
    details = [key for key in fields if previous[key] != item[key]]
    if details:
        changes.append("changed")
        item["previous_fields"] = {key: previous[key] for key in details}
        for field in ("group_ids", "responsible_teacher_ids"):
            if field in details:
                item["previous_" + field] = previous[field]
    if changes:
        item.update(change=changes[0], changes=changes)
    return changes


def _comparison_snapshot(database, edition):
    monday = date.fromisoformat(edition.metadata["week_start"])
    occurrences = {}
    for block in canonical._block_rows(database, edition.metadata["effective_week_id"]):
        weekday = block.get("weekday")
        if weekday not in range(7):
            continue
        cancelled = block["change_kind"] == "cancelled"
        assignments = canonical._assignments(database, block["canonical_block_id"],
                                               None if cancelled else block.get("patch"))
        for index, assignment in enumerate(assignments):
            item = _occurrence(assignment, block, index)
            if not item:
                continue
            item.update(weekday=weekday, day=(monday + timedelta(days=weekday)).isoformat(),
                        cancelled=cancelled, block_change=block["change_kind"])
            key = (weekday, item["id"])
            row = occurrences.setdefault(key, {**item, "lineage": (set(), set(), set())})
            row["id"] = _record_id("comparison", *key)
            if item["lesson_id"]:
                row["lineage"][0].add(("lesson", str(item["lesson_id"])))
            if item["joint_activity_id"]:
                row["lineage"][0].add(("joint", str(item["joint_activity_id"])))
            if assignment.get("id") is not None:
                row["lineage"][1].add(str(assignment["id"]))
            cells = frozenset(str(cell.get("coordinate") or cell.get("cell") or "") if isinstance(cell, dict)
                              else str(cell) for cell in assignment.get("source_cells") or []) - {""}
            if cells and item["group_ids"]:
                row["lineage"][2].add((cells, frozenset(item["group_ids"])))
            for field in ("block_keys", "teacher_ids", "responsible_teacher_ids", "group_ids", "lesson_ids"):
                row[field] = sorted(set(row[field]) | set(item[field]))
    return list(occurrences.values())


def _publication_comparison(database, current, previous, selected, metadata):
    if not previous or not previous.effective:
        metadata.update(status="unavailable", reason="no_comparable_publication")
        return []
    metadata["basis"] = previous.metadata
    before, after = (_comparison_snapshot(database, edition) for edition in (previous, current))
    active = lambda rows: [row for row in rows if not row["cancelled"]]
    cancelled = lambda rows: [row for row in rows if row["cancelled"]]
    pairs, removed, added = pair_occurrences(active(before), active(after))
    removals, unknown_before, _ = pair_occurrences(removed, cancelled(after))
    additions, _, unknown_after = pair_occurrences(cancelled(before), added)
    rows = []
    weekday = selected.weekday()
    for left, right in pairs:
        if weekday not in (left["weekday"], right["weekday"]):
            continue
        interval_changed = any(left[key] != right[key] for key in ("weekday", "start", "end"))
        if _compare_fields(right, left, interval_changed):
            rows.append(right)
    for kind, linked, candidates in (("cancelled", removals, unknown_before), ("added", additions, unknown_after)):
        for _, right in linked:
            if right["weekday"] == weekday:
                rows.append({**right, "change": kind, "changes": [kind]})
        # A new week-specific block carries explicit evidence of addition.
        # A similarly named lesson elsewhere is not evidence of a match.
        if kind == "added":
            for right in list(candidates):
                if right["block_change"] in {"added", "weekly_only"} and not unknown_before:
                    candidates.remove(right)
                    if right["weekday"] == weekday:
                        rows.append({**right, "change": kind, "changes": [kind]})
    unmatched = sum(item["weekday"] == weekday for item in (*unknown_before, *unknown_after))
    metadata["unmatched_count"] = unmatched
    if unmatched or any(edition.metadata["coverage"] != "complete" for edition in (current, previous)):
        metadata.update(status="partial", reason="unmatched_or_incomplete")
    for row in rows:
        for field in ("lineage", "weekday", "cancelled", "block_change"):
            del row[field]
    _decorate_directory(database, rows)
    return rows


def operational_day(database: Database, selected: date, zone: str, compare: str = "template") -> dict:
    edition = canonical.resolve_published_week(database, selected.isoformat())
    monday = date.fromisoformat(edition.metadata["week_start"])
    edition_id = edition.metadata["effective_week_id"]
    items = {}
    alerts = []
    if edition.effective:
        blocks = canonical._block_rows(database, edition_id)
        canonical._prefetch_block_assignments(database, blocks)
        previous_blocks = None
        cross_block_moves = _cross_block_moves(database, blocks, monday)
        for block in blocks:
            if block.get("weekday") != selected.weekday():
                continue
            change = "added" if block["change_kind"] == "weekly_only" else block["change_kind"]
            assignments = canonical._assignments(database, block["canonical_block_id"],
                                                   None if change == "cancelled" else block.get("patch"))
            compare_base = change in {"replaced", "moved", "metadata"}
            baseline = canonical._assignments(database, block["canonical_block_id"]) if compare_base else []
            for index, assignment in enumerate(assignments):
                item = _occurrence(assignment, block, index)
                if not item:
                    continue
                if compare_base:
                    matches = [a for a in baseline if item["lesson_id"] and (a.get("metadata") or {}).get("constructor_lesson_id") == item["lesson_id"]]
                    if not matches and len(baseline) == len(assignments) == 1:
                        matches = baseline
                    if previous_blocks is None:
                        previous_blocks = _baseline_intervals(database, edition.metadata["base_version_id"])
                    base_block = previous_blocks.get(str(block["canonical_block_id"]))
                    previous = _occurrence(matches[0], base_block, index) if len(matches) == 1 and base_block else None
                    if previous is None:
                        item["change"] = "unmatched"
                    else:
                        previous["day"] = (monday + timedelta(days=base_block["weekday"])).isoformat()
                        interval_changed = (base_block["weekday"], previous["start"], previous["end"]) != (
                            block["weekday"], item["start"], item["end"])
                        _compare_fields(item, previous, interval_changed)
                elif change in {"cancelled", "added"}:
                    item["change"] = change
                    move = cross_block_moves.get(item["lesson_id"])
                    if move and change == "added":
                        item.update(change="moved", changes=["moved"], previous_interval=move[0])
                    elif move:
                        item.update(replacement_interval=move[1], replacement_block_key=move[2])
                existing = items.get(item["id"])
                if existing:
                    for field in ("block_keys", "teacher_ids", "responsible_teacher_ids", "previous_teacher_ids",
                                  "group_ids", "lesson_ids", "changes"):
                        if field in item:
                            existing[field] = sorted(set(existing.get(field, [])) | set(item[field]))
                    if existing["change"] == "unchanged":
                        existing["change"] = item["change"]
                    if "previous_interval" in item:
                        existing.setdefault("previous_interval", item["previous_interval"])
                else:
                    items[item["id"]] = item
        _decorate_directory(database, items.values())
        source = edition.source or {}
        source_lessons = {str(lesson.get("id")): lesson for lesson in (source.get("payload") or {}).get("lessons", [])}
        for record in source.get("records", []):
            if record.get("status") == "unresolved" and record.get("day") == selected.weekday():
                lesson = source_lessons.get(str(record["lesson_id"]), {})
                alerts.append({"code": "deferred_lesson", "id": _record_id("deferred", record["lesson_id"]),
                               "lesson_id": record["lesson_id"], "start": record.get("start"), "end": record.get("end"),
                               "activity": lesson.get("subject") or lesson.get("activity"),
                               "reasons": record.get("diagnostic_codes") or []})
        alerts.extend(_overlaps(items.values()))
    else:
        alerts.append({"code": edition.metadata["origin"] if edition.metadata["origin"] in {"broken_head", "withdrawn"} else "no_published_week",
                       "id": _record_id("no_publication", selected.isoformat())})
    for row in items.values():
        for group in row["groups"]:
            if group["name"]:
                group["href"] = "/api/admin/groups/" + quote(group["id"], safe="")
    for row in [*items.values(), *alerts]:
        params = {"day": selected.isoformat(), "edition": edition_id or "unpublished", "record": row["id"]}
        row["href"] = "/api/admin/operations/day?" + urlencode(params)
    comparison = {"mode": compare, "status": "available" if edition.effective else "unavailable"}
    change_items = []
    if edition.effective:
        if compare == "template":
            comparison["basis"] = {"base_version_id": edition.metadata["base_version_id"]}
            change_items = [row for row in items.values() if row["change"] != "unchanged"
                            and (row.get("replacement_interval") or {}).get("day") != selected.isoformat()]
            change_items = [{**row, "change": "moved", "changes": ["moved"]} if row.get("replacement_interval") else {**row}
                            for row in change_items]
            if edition.metadata["coverage"] != "complete" or any(row["change"] == "unmatched" for row in change_items):
                comparison.update(status="partial", reason="unmatched_or_incomplete")
        else:
            previous = (canonical.previous_published_week(database, edition) if compare == "revision" else
                        canonical.resolve_published_week(database, (selected - timedelta(days=7)).isoformat())
                        if (selected - date.min).days >= 7 else None)
            change_items = _publication_comparison(database, edition, previous, selected, comparison)
        for row in change_items:
            params = {"day": selected.isoformat(), "edition": edition_id, "record": row["id"], "compare": compare}
            basis_edition = comparison.get("basis", {}).get("effective_week_id")
            if basis_edition:
                params["basis_edition"] = basis_edition
            row["href"] = "/api/admin/operations/day?" + urlencode(params)
    scheduled = [item for item in items.values() if item["change"] != "cancelled"]
    return {"day": selected.isoformat(), "timezone": zone, "week_days": [(monday + timedelta(days=i)).isoformat() for i in range(7)],
            "publication": edition.metadata, "status": edition.status,
            "scheduled_count": len(scheduled) if edition.effective else None,
            "rooms": {"catalog_coverage": "unknown", "occupied": sorted({room_key(x["room"]) for x in scheduled if x["room"]})},
            "items": sorted(items.values(), key=lambda x: (canonical._clock_minutes(x["start"]) if x["duration_minutes"] else 1440, x["id"])),
            "alerts": alerts, "comparison": comparison,
            "change_items": sorted(change_items, key=lambda row: (row["start"], row["id"]))}


def next_week_drafts(source: Database, store: Database, selected: date, draft_id: str | None = None):
    week = selected + timedelta(days=7-selected.weekday())
    # Read only matching non-archived school variants and only the summary columns.
    predicate = ("payload->>'week_start'=? AND payload->>'draft_kind'='school' AND payload->>'draft_archive' IS NULL"
                 if store.database_url else
                 "json_extract(payload,'$.week_start')=? AND json_extract(payload,'$.draft_kind')='school' AND json_extract(payload,'$.draft_archive') IS NULL")
    with store.connection() as conn:
        rows = store.execute(conn, f"SELECT id,name,revision FROM schedule_experiment_drafts WHERE {predicate} ORDER BY updated_at DESC,id",
                             (week.isoformat(),)).fetchall()
    drafts = [{**dict(r), "readiness": "requires_preview", "href": "/admin/schedule/constructor?" + urlencode({"draft": r["id"]})} for r in rows]
    if draft_id or len(drafts) == 1:
        target = next((r for r in drafts if not draft_id or r["id"] == draft_id), None)
        if not target:
            raise KeyError("Unknown draft for selected week")
        preview = preview_publication(source, target["id"], scope_kind="week", week_start=week.isoformat(),
                                      expected_revision=target["revision"], draft_database=store)
        target["can_publish"] = preview["can_publish"]
        target["readiness"] = "ready" if preview["can_publish"] else "blocked"
        target["blockers"] = [{"code": x.get("code"), "lesson_id": x.get("lesson_id"), "message": x.get("message")}
                              for x in preview["blockers"]]
        target["deferred_count"] = len(preview["deferred"])
    return {"week_start": week.isoformat(), "kind": "draft", "items": drafts}
