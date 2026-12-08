"""Persist Google Classroom observations and independent canonical identity decisions."""

import json
from collections import Counter, defaultdict
from contextlib import contextmanager, nullcontext

from backend.services.classroom_account_matching import is_integration_account
from backend.services.classroom_catalog import (
    ACTIVE_DIRECTORY_ROW,
    audience_members,
    school_context,
)
from backend.services.classroom_feed import object_value, teacher_assignment_matcher
from backend.services.classroom_matching import grade_of, normalized

IGNORED_DECISIONS = {"technical", "external", "inactive", "deferred"}

ACTIONS = {
    "ignore": "external",  # Existing persisted value, also understood by older releases.
    "unlink": "revoked",
    "technical": "technical",
    "external": "external",
    "inactive": "inactive",
    "defer": "deferred",
    "reopen": "pending",
}


def _decision_status(row):
    if is_integration_account(row["email"], row["is_school_account"]):
        return "technical"
    return "ignored" if row["decision"] in IGNORED_DECISIONS else row["decision"]


@contextmanager
def _write(db):
    with (
        db.connection() as conn,
        conn.transaction() if db.database_url else nullcontext(),
    ):
        if db.database_url:
            db.execute(
                conn,
                "SELECT pg_advisory_xact_lock(hashtext('classroom-account-decisions'))",
            )
        else:
            db.execute(conn, "BEGIN IMMEDIATE")
        yield conn


def save_classroom_roster(db, course_id, members):
    """Replace active observations only after both provider rosters were read."""
    with _write(db) as conn:
        old = {
            (row["google_user_id"], row["role"])
            for row in db.execute(
                conn,
                """SELECT google_user_id,role FROM classroom_google_course_members
                WHERE course_id=? AND active IS TRUE""",
                (course_id,),
            )
        }
        seen = set()
        for member in sorted(
            members, key=lambda member: (member["google_user_id"], member["role"])
        ):
            google_id, role = member["google_user_id"], member["role"]
            if (google_id, role) in seen:
                continue
            seen.add((google_id, role))
            db.execute(
                conn,
                """INSERT INTO classroom_google_accounts
                (google_user_id,display_name,given_name,family_name,email,is_school_account)
                VALUES (?,?,?,?,?,?) ON CONFLICT(google_user_id) DO UPDATE SET
                display_name=COALESCE(NULLIF(excluded.display_name,''),classroom_google_accounts.display_name),
                given_name=COALESCE(NULLIF(excluded.given_name,''),classroom_google_accounts.given_name),
                family_name=COALESCE(NULLIF(excluded.family_name,''),classroom_google_accounts.family_name),
                email=COALESCE(excluded.email,classroom_google_accounts.email),
                is_school_account=classroom_google_accounts.is_school_account OR excluded.is_school_account,
                last_seen_at=CURRENT_TIMESTAMP,
                revision=classroom_google_accounts.revision + CASE WHEN
                  (excluded.display_name<>'' AND excluded.display_name<>classroom_google_accounts.display_name)
                  OR (excluded.given_name<>'' AND excluded.given_name<>classroom_google_accounts.given_name)
                  OR (excluded.family_name<>'' AND excluded.family_name<>classroom_google_accounts.family_name)
                  OR (excluded.email IS NOT NULL AND COALESCE(classroom_google_accounts.email,'')<>excluded.email)
                  OR (excluded.is_school_account AND NOT classroom_google_accounts.is_school_account)
                  THEN 1 ELSE 0 END""",
                (
                    google_id,
                    member.get("display_name") or "",
                    member.get("given_name") or "",
                    member.get("family_name") or "",
                    member.get("email"),
                    is_integration_account(member.get("email"), member.get("technical")),
                ),
            )
            db.execute(
                conn,
                """INSERT INTO classroom_google_course_members(course_id,google_user_id,role)
                VALUES (?,?,?) ON CONFLICT(course_id,google_user_id,role)
                DO UPDATE SET active=TRUE,last_seen_at=CURRENT_TIMESTAMP""",
                (course_id, google_id, role),
            )
        for google_id, role in sorted(old - seen):
            db.execute(
                conn,
                """UPDATE classroom_google_course_members SET active=FALSE
                WHERE course_id=? AND google_user_id=? AND role=?""",
                (course_id, google_id, role),
            )
        for google_id in sorted({gid for gid, role in old ^ seen}):
            db.execute(
                conn,
                """UPDATE classroom_google_accounts SET revision=revision+1
                WHERE google_user_id=?""",
                (google_id,),
            )

        return {
            role: {"added": sum(r == role for _, r in seen - old),
                   "removed": sum(r == role for _, r in old - seen)}
            for role in ("student", "teacher")
        }


def roster_evidence(db, conn):
    result = {}
    rows = db.execute(
        conn,
        """SELECT m.course_id,m.role,a.decision,a.is_school_account,a.display_name,a.email,a.previous_identity_id,
        i.id AS identity_id,i.kind AS identity_kind FROM classroom_google_course_members m
        JOIN classroom_google_accounts a ON a.google_user_id=m.google_user_id
        LEFT JOIN identities i ON i.id=a.identity_id AND i.status='active'
        WHERE m.active IS TRUE""",
    )
    for row in rows:
        item = result.setdefault(
            str(row["course_id"]),
            {
                "teacher_names": set(),
                "matched_teacher_ids": set(),
                "matched_student_ids": set(),
                "student_count": 0,
                "teacher_count": 0,
                "eligible_student_count": 0,
                "ignored_student_ids": set(),
                "matched_student_accounts": 0,
            },
        )
        role = row["role"]
        item[f"{role}_count"] += 1
        status = _decision_status(row)
        if status in {"technical", "ignored"}:
            if role == "student" and row["previous_identity_id"] is not None:
                item["ignored_student_ids"].add(str(row["previous_identity_id"]))
            continue
        if role == "student":
            item["eligible_student_count"] += 1
        elif row["display_name"]:
            item["teacher_names"].add(row["display_name"])
        if row["identity_id"] is not None and row["identity_kind"] == role:
            item[f"matched_{role}_ids"].add(str(row["identity_id"]))
            if role == "student":
                item["matched_student_accounts"] += 1
    return {
        key: {
            name: sorted(value) if isinstance(value, set) else value
            for name, value in item.items()
        }
        for key, item in result.items()
    }


def _people(db, conn):
    return {
        str(row["id"]): {
            "identity_id": str(row["id"]),
            "display_name": row["display_name"],
            "grade": row["class_name"],
            "roles": [row["kind"]],
            "aliases": [],
            "emails": [],
        }
        for row in db.execute(
            conn,
            "SELECT id,display_name,class_name,kind FROM identities WHERE status='active'",
        )
    }


def search_people(db, q="", role=None):
    query = normalized(q)
    with db.connection() as conn:
        people = _people(db, conn)
    rows = [
        {key: value for key, value in item.items() if key not in {"aliases", "emails"}}
        for item in people.values()
        if (not role or role in item["roles"])
        and all(part in normalized(item["display_name"]) for part in query.split())
    ]
    return sorted(
        rows, key=lambda item: (normalized(item["display_name"]), item["identity_id"])
    )[:30]


def _school_audiences(db, conn, courses):
    groups, enrolled, grades, everyone = school_context(db, conn)
    group_lookup = {str(g["id"]): {**g, "grade": grade_of(g)} for g in groups}
    assignments = defaultdict(list)
    for row in db.execute(
        conn,
        f"""SELECT teacher_identity_id,group_id,grade_level,subject,
        classroom_course_id,exam_track,subject_subgroup,base_class_name FROM teacher_assignments
        WHERE capability='teach' AND {ACTIVE_DIRECTORY_ROW}""",
    ):
        assignments[str(row["teacher_identity_id"])].append(row)
    teachers = {
        key: teacher_assignment_matcher(rows, group_lookup)
        for key, rows in assignments.items()
    }
    audiences = {}
    for course in courses:
        # Only a persisted, enabled school rule is admissible. Catalog proposals
        # and course titles alone are deliberately absent from this step.
        rule = object_value(course["audience_rule"])
        if not (
            course["enabled"]
            and course["mapping_source"] == "manual"
            and rule
            and course["external_state"] == "ACTIVE"
            and course["connection_status"] in {"connected", "synced", "error"}
        ):
            continue
        student_ids = audience_members(rule, enrolled, grades, everyone)
        teacher_ids = {
            key for key, matches in teachers.items() if matches(course, rule)
        }
        key = str(course["id"])
        grade_levels = {
            *map(str, rule.get("grade_levels", [])),
            *(
                group_lookup[str(group_id)]["grade"]
                for group_id in rule.get("group_ids", [])
                if str(group_id) in group_lookup
                and group_lookup[str(group_id)]["grade"]
            ),
        }
        audiences[key] = {
            "course_id": key,
            "title": course["title"],
            "student_ids": student_ids,
            "teacher_ids": teacher_ids,
            "identity_ids": student_ids | teacher_ids,
            "confirmed": True,
            "grade_levels": sorted(grade_levels),
        }
    return audiences


def _catalog(db, conn):
    from backend.services.classroom_account_matching import (
        MatchDirectory,
        propose_account_matches,
    )

    people = _people(db, conn)
    accounts = [
        dict(row)
        for row in db.execute(
            conn,
            """SELECT a.*, i.display_name AS linked_display_name
        FROM classroom_google_accounts a LEFT JOIN identities i ON a.identity_id=i.id""",
        )
    ]
    if not accounts:
        return [], []
    for account in accounts:
        linked = people.get(str(account["identity_id"]))
        if linked and not account["is_school_account"]:
            for key, field in (
                ("aliases", "confirmed_name"),
                ("emails", "confirmed_email"),
            ):
                if account.get(field):
                    linked[key].append({"value": account[field], "verified": True})
    for row in db.execute(
        conn,
        """SELECT m.identity_id,m.external_key
        FROM school_source_mappings m JOIN identities i ON i.id=m.identity_id
        WHERE i.status='active' AND m.mapping_type='identity' AND m.manually_confirmed IS TRUE
          AND m.status='confirmed' AND (m.valid_from IS NULL OR m.valid_from<=CURRENT_DATE)
          AND (m.valid_until IS NULL OR m.valid_until>=CURRENT_DATE) AND m.external_key LIKE ?""",
        ("alias:%",),
    ):
        people[str(row["identity_id"])]["aliases"].append(
            {"value": row["external_key"].removeprefix("alias:"), "verified": True}
        )

    courses = [
        dict(row)
        for row in db.execute(
            conn,
            """SELECT id,title,subject,enabled,audience_rule,
        mapping_source,external_state,connection_status,raw_source FROM classroom_courses ORDER BY title,id""",
        )
    ]
    by_id = {str(course["id"]): course for course in courses}
    audiences = _school_audiences(db, conn, courses)
    memberships = defaultdict(list)
    seen_roles = defaultdict(set)
    course_options = {}
    for row in db.execute(
        conn,
        """SELECT course_id,google_user_id,role,active
        FROM classroom_google_course_members ORDER BY course_id,role""",
    ):
        key, account_id = str(row["course_id"]), row["google_user_id"]
        course = by_id[key]
        seen_roles[account_id].add(row["role"])
        if row["active"]:
            label = {"id": key, "title": course["title"]}
            course_options[key] = label
            memberships[account_id].append(
                {**label, "role": row["role"], "state": course["external_state"]}
            )

    directory = MatchDirectory(people.values())
    for account in accounts:
        account_id = account["google_user_id"]
        account["courses"] = memberships[account_id]
        account["roles"] = sorted(seen_roles[account_id])
        account["linked_identity_id"] = (
            str(account["identity_id"]) if account["identity_id"] is not None else None
        )
        account["previous_identity_id"] = (
            str(account["previous_identity_id"])
            if account["previous_identity_id"] is not None
            else None
        )
        current = people.get(account["linked_identity_id"])
        account["grade"] = current["grade"] if current else None
        account["grade_levels"] = sorted(
            {
                grade
                for course in account["courses"]
                for grade in audiences.get(course["id"], {}).get("grade_levels", ())
            }
        )
        account["candidates"] = []
        decision = _decision_status(account)
        if decision != "pending":
            account["status"] = decision
        elif not any(course["state"] == "ACTIVE" for course in account["courses"]):
            account["status"] = "out_of_roster"
        else:
            valid = [
                item
                for item in account["courses"]
                if item["id"] in audiences
                and not object_value(by_id[item["id"]]["raw_source"]).get(
                    "roster_unavailable"
                )
            ]
            course_roles = defaultdict(list)
            for item in valid:
                course_roles[item["id"]].append(item["role"])
            evidence = [audiences[key] for key in course_roles]
            result = propose_account_matches(
                {
                    **account,
                    "course_ids": list(course_roles),
                    "course_roles": dict(course_roles),
                },
                directory,
                evidence,
            )
            proposals = result["candidates"]
            classification = result.get("classification")
            status = (
                "conflict" if classification == "role_conflict" else result["status"]
            )
            account.update(
                status=status, candidate_count=len(proposals), reasons=result["reasons"]
            )
            for candidate in proposals[:12]:
                evidence = candidate["reasons"]
                lead = people[candidate["identity_id"]]
                account["candidates"].append(
                    {
                        **candidate,
                        "grade": lead["grade"],
                        "evidence": evidence,
                        "reasons": [reason["label"] for reason in evidence],
                    }
                )
            if len(proposals) == 1:
                account["grade"] = people[proposals[0]["identity_id"]]["grade"]
        for field in (
            "confirmed_name",
            "confirmed_email",
            "identity_id",
            "is_school_account",
            "decision",
        ):
            account.pop(field)
    reliable = defaultdict(list)
    for account in accounts:
        if account["status"] == "reliable":
            reliable[account["candidates"][0]["identity_id"]].append(account)
    for suggested in reliable.values():
        if len(suggested) > 1:
            for account in suggested:
                account["status"] = "ambiguous"
                account["reasons"] = [
                    "Несколько новых Google-аккаунтов претендуют на один школьный профиль."
                ]
    return accounts, sorted(
        course_options.values(),
        key=lambda item: (normalized(item["title"]), item["id"]),
    )


def list_accounts(
    db,
    *,
    q="",
    role=None,
    course_id=None,
    grade=None,
    status=None,
    identity_id=None,
    limit=50,
    offset=0,
):
    if identity_id and not any((q, role, course_id, grade, status)):
        return _profile_accounts(db, identity_id, limit, offset)
    with db.connection() as conn:
        rows, courses = _catalog(db, conn)
    query = normalized(q)
    scoped = []
    for row in rows:
        if role and role not in row["roles"]:
            continue
        if course_id and all(course["id"] != course_id for course in row["courses"]):
            continue
        if grade and not (
            str(row["grade"] or "").startswith(grade) or grade in row["grade_levels"]
        ):
            continue
        if identity_id and identity_id not in {
            row["linked_identity_id"],
            row["previous_identity_id"],
        }:
            continue
        haystack = normalized(
            " ".join(
                str(row[key] or "")
                for key in ("display_name", "email", "linked_display_name")
            )
        )
        if all(part in haystack for part in query.split()):
            scoped.append(row)
    counts = dict(Counter(item["status"] for item in scoped))
    wanted = (
        {"reliable", "probable", "ambiguous", "conflict", "unknown"}
        if status == "attention"
        else {"ignored" if status in IGNORED_DECISIONS - {"technical"} else status}
    )
    selected = [item for item in scoped if not status or item["status"] in wanted]
    selected.sort(
        key=lambda item: (normalized(item["display_name"]), item["google_user_id"])
    )
    return {
        "items": selected[offset : offset + limit],
        "total": len(selected),
        "counts": counts,
        "courses": courses,
    }


def _profile_accounts(db, identity_id, limit, offset):
    # The profile card only displays confirmed/current or formerly linked
    # accounts. It does not need to score or load the school-wide roster.
    with db.connection() as conn:
        rows = db.execute(
            conn,
            """SELECT google_user_id,display_name,email,is_school_account,decision,
            first_seen_at,last_seen_at,identity_id,previous_identity_id,revision FROM classroom_google_accounts
            WHERE CAST(identity_id AS TEXT)=? OR CAST(previous_identity_id AS TEXT)=?
            ORDER BY display_name,google_user_id""",
            (identity_id, identity_id),
        ).fetchall()
        catalog, courses = [], {}
        for result in rows[offset : offset + limit]:
            item = dict(result)
            current = item.pop("identity_id")
            previous = item["previous_identity_id"]
            item["status"] = _decision_status(item)
            item.pop("is_school_account")
            item.pop("decision")
            item["linked_identity_id"] = str(current) if current is not None else None
            item["previous_identity_id"] = (
                str(previous) if previous is not None else None
            )
            item["roles"], item["courses"], item["candidates"] = [], [], []
            for course in db.execute(
                conn,
                """SELECT c.id,c.title,m.role,m.active
                FROM classroom_google_course_members m JOIN classroom_courses c ON c.id=m.course_id
                WHERE m.google_user_id=? ORDER BY c.title,c.id,m.role""",
                (item["google_user_id"],),
            ):
                if course["role"] not in item["roles"]:
                    item["roles"].append(course["role"])
                if course["active"]:
                    key = str(course["id"])
                    courses[key] = {"id": key, "title": course["title"]}
                    item["courses"].append({**courses[key], "role": course["role"]})
            catalog.append(item)
        return {
            "items": catalog,
            "total": len(rows),
            "counts": dict(
                Counter(
                    _decision_status(row)
                    for row in rows
                )
            ),
            "courses": list(courses.values()),
        }


def _apply_decisions(db, conn, changes, actor_id, method):
    people = _people(db, conn)
    if len({item["google_user_id"] for item in changes}) != len(changes):
        raise ValueError("Аккаунт выбран несколько раз.")
    for item in sorted(changes, key=lambda entry: entry["google_user_id"]):
        gid, action = item["google_user_id"], item["action"]
        row = db.execute(
            conn,
            "SELECT * FROM classroom_google_accounts WHERE google_user_id=?",
            (gid,),
        ).fetchone()
        if not row or row["revision"] != item["expected_revision"]:
            raise RuntimeError("Привязки изменились. Обновите список участников.")
        if _decision_status(row) == "technical":
            raise ValueError("Служебный аккаунт школы определяется автоматически.")
        identity = (
            item.get("identity_id")
            if action == "link"
            else row["previous_identity_id"]
            if action == "restore"
            else None
        )
        if action in {"link", "restore"}:
            person = people.get(str(identity))
            if not person:
                raise ValueError("Выберите действующий школьный профиль.")
            roles = {
                value["role"]
                for value in db.execute(
                    conn,
                    "SELECT DISTINCT role FROM classroom_google_course_members WHERE google_user_id=?",
                    (gid,),
                )
            }
            if not roles.intersection(person["roles"]):
                raise ValueError(
                    "Роль школьного профиля не совпадает с ролью участника Classroom."
                )
            decision = "linked"
        else:
            if action not in ACTIONS:
                raise ValueError("Неизвестное действие.")
            if action == "reopen" and row["decision"] not in IGNORED_DECISIONS:
                raise ValueError("Аккаунт уже в работе или привязан к школьному профилю.")
            decision = ACTIONS[action]
        before = row["identity_id"]
        previous = (
            before
            if before is not None and str(before) != str(identity)
            else row["previous_identity_id"]
        )
        if previous is not None and str(identity) == str(previous):
            previous = None
        updated = db.execute(
            conn,
            """UPDATE classroom_google_accounts
            SET decision=?,identity_id=?,previous_identity_id=?,confirmed_name=?,confirmed_email=?,revision=revision+1
            WHERE google_user_id=? AND revision=? RETURNING revision""",
            (
                decision,
                identity,
                previous,
                row["display_name"] if identity else None,
                row["email"] if identity else None,
                gid,
                row["revision"],
            ),
        ).fetchone()
        if not updated:
            raise RuntimeError("Привязки изменились. Обновите список участников.")
        details = {
            "google_user_id": gid,
            "before_identity_id": str(before) if before is not None else None,
            "identity_id": str(identity) if identity is not None else None,
            "before_status": row["decision"],
            "status": decision,
            "method": method,
            "revision": updated["revision"],
        }
        db.execute(
            conn,
            """INSERT INTO audit_log(actor_user_id,action,entity_type,details)
            VALUES (?,?,'classroom_account',?)""",
            (
                actor_id,
                "classroom_account." + action,
                json.dumps(details, ensure_ascii=False),
            ),
        )


def apply_decisions(
    db, changes, actor_id=None, *, reliable_only=False, confirm_all=False
):
    with _write(db) as conn:
        method = "admin"
        if reliable_only or confirm_all:
            rows, _ = _catalog(db, conn)
            eligible = {
                entry["google_user_id"]: entry
                for entry in rows
                if entry["status"] == "reliable"
            }
            if confirm_all:
                changes = [
                    {
                        "google_user_id": gid,
                        "action": "link",
                        "expected_revision": row["revision"],
                        "identity_id": row["candidates"][0]["identity_id"],
                    }
                    for gid, row in eligible.items()
                ]
            else:
                for item in changes:
                    candidate = eligible.get(item["google_user_id"])
                    if (
                        not candidate
                        or item["action"] != "link"
                        or str(candidate["candidates"][0]["identity_id"])
                        != str(item.get("identity_id"))
                    ):
                        raise RuntimeError(
                            "Предложение изменилось. Обновите список участников."
                        )
            method = "confirmed_suggestion"
        _apply_decisions(db, conn, changes, actor_id, method)
    return len(changes)


def account_history(db, google_user_id):
    with db.connection() as conn:
        rows = db.execute(
            conn,
            """SELECT l.action,l.details,l.created_at,l.actor_user_id,i.display_name AS actor_name
            FROM audit_log l LEFT JOIN users u ON u.id=l.actor_user_id LEFT JOIN identities i ON i.id=u.identity_id
            WHERE l.entity_type='classroom_account' AND l.details->>'google_user_id'=?
            ORDER BY l.created_at DESC,l.id DESC LIMIT 50""",
            (google_user_id,),
        )
        return [{**dict(row), "details": object_value(row["details"])} for row in rows]
