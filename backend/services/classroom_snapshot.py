"""Apply a complete Google course snapshot after both paginated reads succeed."""

import hashlib
import json
from contextlib import nullcontext
from datetime import datetime, timezone
from urllib.parse import urlsplit


def safe_url(value):
    if not isinstance(value, str) or "\\" in value or any(ord(c) < 33 for c in value):
        return None
    try:
        parts = urlsplit(value)
        if parts.scheme in {"https", "http"} and parts.hostname and not (parts.username or parts.password):
            return value
    except ValueError:
        pass
    return None


def due_at(item):
    date = item.get("dueDate")
    if not date:
        return None
    # Classroom specifies 23:59 UTC when only a date is provided. An explicit
    # empty protobuf TimeOfDay denotes midnight (all fields default to zero).
    time = item.get("dueTime", {"hours": 23, "minutes": 59})
    return datetime(
        date["year"],
        date["month"],
        date["day"],
        time.get("hours", 0),
        time.get("minutes", 0),
        time.get("seconds", 0),
        time.get("nanos", 0) // 1000,
        tzinfo=timezone.utc,
    ).isoformat()


def attachments(item):
    for material in item.get("materials") or []:
        for kind in ("driveFile", "youtubeVideo", "link", "form"):
            if kind not in material:
                continue
            data = material[kind]
            if kind == "driveFile":
                data = data.get("driveFile") or {}
            url = safe_url(data.get("alternateLink") or data.get("url") or data.get("formUrl"))
            title = data.get("title") or data.get("text") or url or "Материал"
            identity = str(data.get("id") or url or title)
            digest = hashlib.sha256((kind + ":" + identity).encode()).hexdigest()
            yield digest, kind, title, url
            break


def write_snapshot(database, course_internal_id, works, dedicated_materials):
    counts = {"coursework": 0, "embedded_materials": 0, "dedicated_materials": 0}
    with database.connection() as conn, conn.transaction() if database.database_url else nullcontext():

        def run(sql, *args):
            return database.execute(conn, sql, args)

        if database.database_url:
            run("SELECT id FROM classroom_courses WHERE id=? FOR UPDATE", course_internal_id)
        # Disappeared and newly private posts stop being visible atomically.
        run("UPDATE classroom_coursework SET state='DELETED' WHERE course_id=?", course_internal_id)
        stale = {
            r["external_material_key"]
            for r in run(
                """
            SELECT external_material_key FROM classroom_coursework_materials WHERE course_id=?
            OR coursework_id IN (SELECT id FROM classroom_coursework WHERE course_id=?)""",
                course_internal_id,
                course_internal_id,
            )
        }
        for resource, items in (("work", works), ("material", dedicated_materials)):
            for item in items:
                if (
                    item.get("state") != "PUBLISHED"
                    or item.get("assigneeMode", "ALL_STUDENTS") != "ALL_STUDENTS"
                    or "individualStudentsOptions" in item
                ):
                    continue
                if not item.get("id") or not str(item.get("title") or "").strip():
                    raise ValueError("Classroom published item is missing its ID or title")
                key = f"{course_internal_id}:{resource}:{item['id']}"
                meta = {k: item[k] for k in ("creationTime", "scheduledTime") if item.get(k)}
                entry = run(
                    """INSERT INTO classroom_coursework
                    (course_id,external_coursework_id,title,description,due_at,alternate_link,state,work_type,update_time,raw_source,is_individual)
                    VALUES (?,?,?,?,?,?,'PUBLISHED',?,?,?,FALSE)
                    ON CONFLICT(external_coursework_id) DO UPDATE SET title=excluded.title,
                    description=excluded.description,due_at=excluded.due_at,alternate_link=excluded.alternate_link,
                    state='PUBLISHED',work_type=excluded.work_type,update_time=excluded.update_time,
                    raw_source=excluded.raw_source,is_individual=FALSE RETURNING id""",
                    course_internal_id,
                    key,
                    item["title"],
                    item.get("description") or "",
                    due_at(item),
                    safe_url(item.get("alternateLink")),
                    "MATERIAL" if resource == "material" else item.get("workType") or "ASSIGNMENT",
                    item.get("updateTime"),
                    json.dumps(meta),
                ).fetchone()
                counts["dedicated_materials" if resource == "material" else "coursework"] += 1
                for digest, kind, title, url in attachments(item):
                    material_key = key + ":" + digest
                    run(
                        """INSERT INTO classroom_coursework_materials
                        (coursework_id,external_material_key,source_type,title,material_type,url)
                        VALUES (?,?,'embedded',?,?,?) ON CONFLICT(external_material_key) DO UPDATE SET
                        title=excluded.title,url=excluded.url,updated_at=CURRENT_TIMESTAMP""",
                        entry["id"],
                        material_key,
                        title,
                        kind,
                        url,
                    )
                    stale.discard(material_key)
                    counts["embedded_materials"] += 1
        for key in stale:
            run("DELETE FROM classroom_coursework_materials WHERE external_material_key=?", key)
    return counts
