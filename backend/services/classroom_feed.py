"""Resolve confirmed Classroom audiences against live school directory records."""

import json
from contextlib import nullcontext

from backend.database import _schedule_grade
from backend.services.classroom_snapshot import safe_url
from backend.services.classroom_matching import grade_of
from backend.services.schedule_subjects import subject_label


def object_value(value):
    return json.loads(value) if isinstance(value, str) else value or {}


def _student_scope(run, identity_id, profile, groups):
    active = """active IS TRUE AND member_role='student' AND identity_id=?
                AND (valid_from IS NULL OR valid_from<=CURRENT_DATE)
                AND (valid_until IS NULL OR valid_until>=CURRENT_DATE)"""
    memberships = {
        str(r["group_id"]) for r in run("SELECT group_id FROM memberships WHERE " + active, identity_id)
    }
    excluded = set()
    for row in run("SELECT group_id,action FROM membership_overrides WHERE " + active, identity_id):
        (excluded if row["action"] == "exclude" else memberships).add(str(row["group_id"]))
    memberships = (memberships - excluded) & groups.keys()
    class_grades = {groups[k]["grade"] for k in memberships if groups[k]["base"]}
    if not class_grades and not any(groups[k]["base"] for k in excluded if k in groups):
        class_grades = {_schedule_grade(profile["class_name"])}

    def matches(course, rule):
        if memberships.intersection(map(str, rule.get("exclude_group_ids", []))):
            return False
        return (
            rule.get("kind") == "all_students"
            or bool(memberships.intersection(map(str, rule.get("group_ids", []))))
            or bool(class_grades.intersection(map(str, rule.get("grade_levels", []))))
        )

    return matches


def _teacher_scope(run, identity_id, groups):
    rows = list(
        run(
            """SELECT group_id,grade_level,subject,classroom_course_id,exam_track,subject_subgroup,base_class_name FROM teacher_assignments
        WHERE teacher_identity_id=? AND active IS TRUE AND capability='teach'
        AND (valid_from IS NULL OR valid_from<=CURRENT_DATE)
        AND (valid_until IS NULL OR valid_until>=CURRENT_DATE)""",
            identity_id,
        )
    )

    return teacher_assignment_matcher(rows, groups)


def teacher_assignment_matcher(rows, groups):
    def matches(course, rule):
        included = set(map(str, rule.get("group_ids", []))) & groups.keys()
        excluded = set(map(str, rule.get("exclude_group_ids", [])))
        grades = set(map(str, rule.get("grade_levels", [])))
        for assignment in rows:
            if assignment["classroom_course_id"]:
                if assignment["classroom_course_id"] == course["id"]:
                    return True
                continue
            subject = subject_label(assignment["subject"]).casefold()
            if not subject or subject != subject_label(course["subject"]).casefold():
                continue
            key = str(assignment["group_id"])
            if key in excluded:
                continue
            grade = str(assignment["grade_level"] or "")
            if grade and (
                assignment["exam_track"] or assignment["subject_subgroup"] or assignment["base_class_name"]
            ):
                # A constrained grade assignment covers only explicitly compatible groups.
                eligible = [groups[k] for k in included - excluded if groups[k]["grade"] == grade]
                for field in ("exam_track", "subject_subgroup", "base_class_name"):
                    if assignment[field]:
                        eligible = [g for g in eligible if g[field] == assignment[field]]
                if eligible:
                    return True
                continue
            if grade:
                if grade in grades or any(groups[k]["grade"] == grade for k in included - excluded):
                    return True
            elif key in groups and (key in included or groups[key]["grade"] in grades):
                return True
            if rule.get("kind") == "all_students":
                return True
        return False

    return matches


def read_feed(database, role, identity_id=None, course_ids=None, *, include_items=True):
    if role not in {"admin", "student", "teacher"}:
        raise ValueError("Invalid Classroom reader")
    with database.connection() as conn, conn.transaction() if database.database_url else nullcontext():

        def run(sql, *args):
            return database.execute(conn, sql, args)

        if database.database_url:
            run("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        else:
            run("BEGIN")
        groups = {}
        for g in run(
            "SELECT id,name,display_name,base_class_name,group_type,subject_subgroup,exam_track FROM groups WHERE archived_at IS NULL AND canonical IS TRUE"
        ):
            groups[str(g["id"])] = {
                **dict(g),
                "label": g["display_name"] or g["name"],
                "grade": grade_of(dict(g)),
                "base": g["group_type"] == "class",
            }
        if role != "admin":
            profile = run(
                "SELECT class_name FROM identities WHERE id=? AND kind=? AND status='active'",
                identity_id,
                role,
            ).fetchone()
            if not profile:
                return {"items": [], "state": "not_configured", "last_synced_at": None}
            matches = (
                _student_scope(run, identity_id, profile, groups)
                if role == "student"
                else _teacher_scope(run, identity_id, groups)
            )
        selected = {}
        lost_access = False
        catalog = list(
            run("""SELECT id,external_course_id,title,subject,audience_rule,enabled,connection_status,
            external_state,last_synced_at,raw_source FROM classroom_courses""")
        )
        wanted = None if course_ids is None else set(map(str, course_ids))
        for c in catalog:
            rule = object_value(c["audience_rule"])
            if not c["enabled"] or not rule or (wanted is not None and str(c["id"]) not in wanted):
                continue
            if role != "admin" and not matches(c, rule):
                continue
            if c["connection_status"] == "access_lost":
                lost_access = True
            if c["external_state"] != "ACTIVE" or c["connection_status"] not in {
                "connected",
                "synced",
                "error",
            }:
                continue
            included = [groups[k]["label"] for k in map(str, rule.get("group_ids", [])) if k in groups]
            included += [f"{grade} параллель" for grade in rule.get("grade_levels", [])]
            excluded = [
                groups[k]["label"] for k in map(str, rule.get("exclude_group_ids", [])) if k in groups
            ]
            label = "Вся школа" if rule.get("kind") == "all_students" else ", ".join(included)
            selected[c["id"]] = {
                **dict(c),
                "audience": label + (" кроме " + ", ".join(excluded) if excluded else ""),
            }
        if not include_items:
            return {
                "courses": [
                    {
                        "external_course_id": c["external_course_id"],
                        "title": c["title"],
                        "group_name": c["audience"],
                    }
                    for c in selected.values()
                ]
            }
        from backend.services.classroom_accounts import roster_evidence
        observations = roster_evidence(database, conn) if role == "admin" else {}
        items = []
        ids = [key for key, course in selected.items() if course["last_synced_at"]]
        for start in range(0, len(ids), 400):
            chunk = ids[start : start + 400]
            marks = ",".join("?" for _ in chunk)
            rows = run(
                f"""SELECT w.id,w.course_id,w.external_coursework_id,w.title,w.description,w.work_type,
                w.due_at,w.raw_source,w.alternate_link,m.title AS attachment,m.material_type,m.url
                FROM classroom_coursework w LEFT JOIN classroom_coursework_materials m ON m.coursework_id=w.id
                WHERE w.course_id IN ({marks}) AND w.state='PUBLISHED' AND w.is_individual IS FALSE
                ORDER BY w.due_at NULLS LAST,w.id,m.id""",
                *chunk,
            )
            current = None
            for row in rows:
                if current is None or current["id"] != row["id"]:
                    c = selected[row["course_id"]]
                    meta = object_value(row["raw_source"])
                    current = {
                        key: row[key]
                        for key in (
                            "id",
                            "course_id",
                            "external_coursework_id",
                            "title",
                            "description",
                            "work_type",
                            "due_at",
                        )
                    }
                    current.update(
                        external_course_id=c["external_course_id"],
                        course_title=c["title"],
                        subject=c["subject"],
                        audience=c["audience"],
                        kind="material" if row["work_type"] == "MATERIAL" else "assignment",
                        link=safe_url(row["alternate_link"]),
                        alternate_link=safe_url(row["alternate_link"]),
                        published_at=meta.get("scheduledTime") or meta.get("creationTime"),
                        last_synced_at=c["last_synced_at"],
                        materials=[],
                    )
                    if role == "admin":
                        current["teacher_names"] = observations.get(str(c["id"]), {}).get("teacher_names", [])
                        current["grade_levels"] = sorted({
                            *map(str, object_value(c["audience_rule"]).get("grade_levels", [])),
                            *(groups[str(gid)]["grade"] for gid in object_value(c["audience_rule"]).get("group_ids", [])
                              if str(gid) in groups and groups[str(gid)]["grade"]),
                        })
                    items.append(current)
                if row["attachment"] is not None:
                    current["materials"].append(
                        {
                            "title": row["attachment"],
                            "type": row["material_type"],
                            "url": safe_url(row["url"]),
                        }
                    )
        items.sort(key=lambda i: (not i["due_at"], str(i["due_at"] or ""), i["title"]))
        last_sync = max((c["last_synced_at"] for c in selected.values() if c["last_synced_at"]), default=None)
        if any(c["connection_status"] == "error" for c in selected.values()):
            state = "partial_error" if last_sync else "error"
        elif lost_access:
            state = "partial_error" if last_sync else "access_lost"
        elif not catalog:
            state = "not_synced" if database.get_classroom_oauth_credential() else "not_connected"
        elif not any(c["enabled"] for c in catalog):
            state = "unmapped"
        elif selected and not last_sync:
            state = "not_synced"
        else:
            state = "ready" if items else "empty"
        return {"items": items, "state": state, "last_synced_at": last_sync}
