"""Build the admin course catalog and its local evidence in bounded SQL reads."""

import json
from collections import defaultdict

from backend.database import _schedule_grade
from backend.services.classroom_feed import object_value
from backend.services.classroom_matching import grade_of, normalized, suggest_audience
from backend.services.classroom_snapshot import safe_url
from backend.services.schedule_subjects import subject_label


ACTIVE_DIRECTORY_ROW = """active IS TRUE AND (valid_from IS NULL OR valid_from<=CURRENT_DATE)
                          AND (valid_until IS NULL OR valid_until>=CURRENT_DATE)"""


def school_context(db, conn):
    """Use canonical groups and effective memberships for admin evidence."""
    def rows(sql):
        return [dict(row) for row in db.execute(conn, sql)]

    groups = rows(
        "SELECT id,name,display_name,group_type,subject,exam_track,subject_subgroup,base_class_name FROM groups WHERE archived_at IS NULL AND canonical IS TRUE"
    )
    enrolled = defaultdict(set)
    for r in rows(
        "SELECT identity_id,group_id FROM memberships WHERE member_role='student' AND "
        + ACTIVE_DIRECTORY_ROW
    ):
        enrolled[str(r["group_id"])].add(str(r["identity_id"]))
    overrides = rows(
        "SELECT identity_id,group_id,action FROM membership_overrides WHERE member_role='student' AND "
        + ACTIVE_DIRECTORY_ROW
    )
    for action in ("include", "exclude"):
        for r in overrides:
            if r["action"] == action:
                members = enrolled[str(r["group_id"])]
                (members.add if action == "include" else members.discard)(
                    str(r["identity_id"])
                )
    assigned = defaultdict(lambda: defaultdict(set))
    for r in rows(
        "SELECT teacher_identity_id,group_id,subject FROM teacher_assignments "
        "WHERE group_id IS NOT NULL AND capability='teach' AND " + ACTIVE_DIRECTORY_ROW
    ):
        assigned[str(r["group_id"])][subject_label(r["subject"])].add(str(r["teacher_identity_id"]))
    students = rows(
        "SELECT id,class_name FROM identities WHERE status='active' AND kind='student'"
    )
    grades = defaultdict(set)
    everyone = {str(r["id"]) for r in students}
    base_groups = {
        str(g["id"]): grade_of(g) for g in groups if g["group_type"] == "class"
    }
    assigned_class = set()
    for gid, grade in base_groups.items():
        members = enrolled[gid] & everyone
        grades[grade].update(members)
        assigned_class.update(members)
    excluded_class = {
        str(r["identity_id"])
        for r in overrides
        if r["action"] == "exclude" and str(r["group_id"]) in base_groups
    }
    for r in students:
        sid = str(r["id"])
        if sid not in assigned_class and sid not in excluded_class:
            grades[_schedule_grade(r["class_name"])].add(sid)
    for g in groups:
        gid = str(g["id"])
        g.update(members=enrolled[gid] & everyone, teacher_ids_by_subject=assigned[gid])
    return groups, enrolled, grades, everyone


def audience_members(rule, enrolled, grades, everyone):
    members = everyone.copy() if rule.get("kind") == "all_students" else set()
    for grade in rule.get("grade_levels", []):
        members.update(grades.get(str(grade), ()))
    for gid in rule.get("group_ids", []):
        members.update(enrolled.get(str(gid), ()))
    for gid in rule.get("exclude_group_ids", []):
        members.difference_update(enrolled.get(str(gid), ()))
    return members & everyone


def classroom_catalog(db):
    from backend.services.classroom_accounts import roster_evidence

    with db.connection() as conn:
        groups, enrolled, grades, everyone = school_context(db, conn)
        observations = roster_evidence(db, conn)
    catalog = [dict(row) for row in db.list_classroom_courses()]
    group_grades = {str(group["id"]): grade_of(group) for group in groups}
    history = defaultdict(dict)
    for c in catalog:
        if (
            c.get("mapping_source") == "manual"
            and c.get("audience_rule")
            and c.get("enabled")
        ):
            rule = object_value(c["audience_rule"])
            history[normalized(c["title"])][
                json.dumps([rule, c["subject"]], sort_keys=True)
            ] = (
                rule,
                c["subject"],
            )
    for c in catalog:
        rule = object_value(c.pop("audience_rule", None))
        source = object_value(c.pop("raw_source", None))
        status = c["connection_status"]
        evidence = observations.get(str(c["id"]), {})
        roster_available = bool(source.get("roster_checked_at")) and not (
            source.get("roster_unavailable") or status in ("access_lost", "archived")
        )
        if not roster_available:
            evidence = {}
        count = evidence.get("student_count", 0) if roster_available else None
        eligible_count = evidence.get("eligible_student_count", 0) if roster_available else None
        ignored = set(evidence.get("ignored_student_ids", ()))
        roster = set(evidence.get("matched_student_ids", ()))
        ignored.difference_update(roster)
        suggestion_groups = [
            {**group, "members": group["members"] - ignored} for group in groups
        ] if ignored else groups
        c["suggestion"] = None
        if (
            not rule
            and not c["enabled"]
            and status not in {"disconnected", "access_lost"}
            and c["external_state"] == "ACTIVE"
        ):
            c["suggestion"] = suggest_audience(
                {**c, **evidence, "student_count": eligible_count}, suggestion_groups, history
            )
        suggested = c["suggestion"] or {}
        target = rule or suggested.get("audience") or {}
        members = audience_members(target, enrolled, grades, everyone)
        comparable_members = members - ignored
        matched_count = evidence.get("matched_student_accounts", 0)
        if (
            suggested
            and eligible_count is not None
            and (len(roster) != eligible_count or roster != comparable_members)
        ):
            suggested.update(confidence="needs_review", needs_review=True)
            reason = "Составы требуют проверки"
            if reason not in suggested["reasons"]:
                suggested["reasons"].append(reason)
                suggested["reason"] = " · ".join(suggested["reasons"])
        c["audience"] = rule or None
        c["grade_levels"] = sorted({
            *map(str, target.get("grade_levels", [])),
            *(group_grades[str(group_id)] for group_id in target.get("group_ids", [])
              if group_grades.get(str(group_id))),
        })
        c["roster_discrepancy"] = {
            "school_audience_students": len(members) if target else None,
            "classroom_students": count,
            "classroom_teachers": evidence.get("teacher_count", 0) if roster_available else None,
            "ignored_classroom_students": count - eligible_count if count is not None else None,
            "matched_classroom_students": matched_count if roster_available else None,
            "unmatched_classroom_students": eligible_count - matched_count
            if roster_available
            else None,
            "only_school": len(comparable_members - roster)
            if target and count is not None
            else None,
            "only_classroom": len(roster - members)
            if target and count is not None
            else None,
        }
        if c["external_state"] == "ARCHIVED":
            display_status = "archived"
        elif status in {"access_lost", "disconnected", "error"}:
            display_status = {
                "access_lost": "inaccessible",
                "disconnected": "disabled",
                "error": "error",
            }[status]
        elif c["enabled"]:
            display_status = "connected"
        else:
            display_status = (
                "suggested"
                if suggested
                else "unmapped"
                if c["mapping_revision"] > 1
                else "new"
            )
        c["connection_status"] = display_status
        c.update(
            teacher_names=evidence.get("teacher_names", []),
            student_count=count,
            roster_checked_at=source.get("roster_checked_at"),
            roster_changes=source.get("roster_changes") if roster_available else None,
            link=safe_url(source.get("alternateLink")),
            state=c["external_state"],
            sync_status=status,
            error=c["sync_error"],
        )
    return catalog
