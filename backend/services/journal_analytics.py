"""Aggregate the current, scoped journal matrix without reinterpreting grades."""
from collections import Counter
from datetime import date
import re

from backend.services.operational_day import school_day

_REPORT_SOURCES = "excluded_from_journals IS NOT TRUE AND COALESCE(classification,'') NOT IN ('instructions','derived_results')"
_DEBT_LABEL = "долги по работам"


def _snapshot_state(source):
    if not source["last_synced_at"]:
        return "unavailable"
    if source["status"] in {"ready", "empty"} and not source.get("last_error_code"):
        return "current"
    return "last_success"


def _debt_value(number, text):
    if number is not None:
        return int(number) if number >= 0 and number % 1 == 0 else None
    match = re.fullmatch(r"(0|[1-9][0-9]*)\s+(?:работа|работы|работ)", (text or "").strip().casefold())
    return int(match[1]) if match else None


def _is_debt_field(label):
    # The legacy type assessment_debt also includes the ambiguous «Контрольные».
    return " ".join(label.casefold().split()) == _DEBT_LABEL


def _academic_year(database, connection):
    today, _ = school_day()
    year = today.year - (today.month < 9)
    calendar_year = f"{year}/{(year + 1) % 100:02d}"
    configured = database.execute(connection, f"""SELECT 1 FROM journal_sources WHERE {_REPORT_SOURCES}
        AND academic_year=? AND period_status='current' AND term_number IS NOT NULL LIMIT 1""", (calendar_year,)).fetchone()
    return calendar_year, calendar_year if configured else None


def _source_filters(grade, subject, term_number, academic_year, source_id=None, *,
                    period_scope="all", calendar_year=None, current_year=None):
    filters = [_REPORT_SOURCES]
    params = []
    for column, value in (("grade", grade), ("subject", subject), ("term_number", term_number),
                          ("academic_year", academic_year), ("CAST(id AS TEXT)", source_id)):
        if value is not None:
            filters.append(column + "=?")
            params.append(value)
    if period_scope == "current":
        filters.append("academic_year=? AND period_status='current' AND term_number IS NOT NULL")
        params.append(current_year)
    elif period_scope == "archive":
        filters.append("(period_status='archived' OR (period_status='current' AND term_number IS NOT NULL AND academic_year<?))")
        params.append(calendar_year)
    return " AND ".join(filters), params


def _debt_evidence(database, connection, filters, params, group_marker):
    marker_filter = " AND student.group_marker=?" if group_marker is not None else ""
    if group_marker is not None:
        params = [*params, group_marker]
    rows = database.execute(connection, f"""
        WITH sources AS (
            SELECT id, grade, subject, academic_year, term_number, spreadsheet_id, sheet_id,
                last_synced_at, status, last_error_code FROM journal_sources WHERE {filters}
        )
        SELECT sources.id AS source_id, sources.grade, sources.subject, sources.academic_year,
            sources.term_number, sources.spreadsheet_id, sources.sheet_id, sources.last_synced_at,
            sources.status, sources.last_error_code, student.id AS row_id, student.entry_kind,
            student.display_name, student.group_marker, student.identity_id, student.match_status, summary.label, summary.numeric_value,
            summary.text_value, summary.source_coordinate
        FROM sources JOIN journal_students student ON student.source_id=sources.id
        JOIN journal_student_summaries summary ON summary.journal_student_id=student.id
        WHERE sources.last_synced_at IS NOT NULL AND student.active IS TRUE
            AND summary.is_current IS TRUE AND summary.summary_type='assessment_debt'{marker_filter}
        ORDER BY sources.grade,sources.subject,sources.academic_year,sources.term_number,
            sources.id,lower(student.display_name),student.id,summary.label
    """, tuple(params)).fetchall()
    evidence = {}
    for row in rows:
        if not _is_debt_field(row["label"]):
            continue
        source = evidence.setdefault(row["source_id"], {"positive": [], "zero": set()})
        if row["entry_kind"] != "team" and not (row["identity_id"] and row["match_status"] == "linked"):
            continue
        value = _debt_value(row["numeric_value"], row["text_value"])
        if value == 0:
            source["zero"].add(row["row_id"])
        elif value is not None:
            source["positive"].append(dict(row))
    return evidence


def _debt_state(source, evidence):
    if not source["last_synced_at"]:
        return "unavailable", None
    if evidence is None:
        return "unsupported", None
    positives = {row["row_id"] for row in evidence["positive"]}
    if positives:
        return "confirmed_positive", len(positives)
    if source["total_rows"] and len(evidence["zero"]) == int(source["total_rows"]):
        return "confirmed_zero", 0
    return "unavailable", None


def journal_debts(database, *, grade=None, subject=None, term_number=None, academic_year=None,
                  group_marker=None, source_id=None, offset=0, limit=30, period_scope="all"):
    with database.connection() as connection:
        calendar_year, current_year = _academic_year(database, connection)
        filters, params = _source_filters(grade, subject, term_number, academic_year, source_id,
            period_scope=period_scope, calendar_year=calendar_year, current_year=current_year)
        evidence = _debt_evidence(database, connection, filters, params, group_marker)
        marker_clause = " AND student.group_marker=?" if group_marker is not None else ""
        if group_marker is not None:
            params.append(group_marker)
        sources = database.execute(connection, f"""
            WITH sources AS (SELECT id,status,last_synced_at,last_error_code FROM journal_sources WHERE {filters})
            SELECT sources.id, sources.status, sources.last_synced_at, sources.last_error_code, count(student.id) AS total_rows
            FROM sources LEFT JOIN journal_students student ON student.source_id=sources.id AND student.active IS TRUE{marker_clause}
            GROUP BY sources.id,sources.status,sources.last_synced_at,sources.last_error_code
        """, tuple(params)).fetchall()
    selected = [dict(source) for source in sources if group_marker is None or source["total_rows"]]
    coverage = Counter(_snapshot_state(source) for source in selected)
    debt_coverage = Counter(_debt_state(source, evidence.get(source["id"]))[0] for source in selected)
    rows = [row for source in evidence.values() for row in source["positive"]]
    private_fields = {"status", "last_error_code", "identity_id", "match_status"}
    items = [{**{key: val for key, val in row.items() if key not in private_fields}, "snapshot_state": _snapshot_state(row)}
             for row in rows[offset:offset + limit]]
    return {"items": items, "total_count": len(rows), "coverage": dict(coverage), "debt_coverage": dict(debt_coverage)}


def journal_filter_options(database, *, period_scope="all"):
    with database.connection() as connection:
        calendar_year, current_year = _academic_year(database, connection)
        filters, params = _source_filters(None, None, None, None,
            period_scope=period_scope, calendar_year=calendar_year, current_year=current_year)
        rows = database.execute(connection, f"""SELECT DISTINCT source.id AS source_id, source.grade, source.subject, source.academic_year,
            source.term_number, student.group_marker FROM journal_sources source
            LEFT JOIN journal_students student ON student.source_id=source.id AND student.active IS TRUE
            WHERE {filters}
            ORDER BY source.grade,source.subject,source.academic_year,source.term_number,student.group_marker""", tuple(params)).fetchall()
    return {"items": [dict(row) for row in rows], "current_academic_year": current_year}


def journal_analytics(detail: dict, start: date | None, end: date | None) -> dict:
    source = detail["source"]
    students = detail["students"]
    snapshot_state = _snapshot_state(source)
    evidence = None
    for student in students:
        for summary in student["summaries"]:
            if summary["summary_type"] != "assessment_debt" or not _is_debt_field(summary["label"]):
                continue
            if evidence is None:
                evidence = {"positive": [], "zero": set()}
            if student["entry_kind"] != "team" and not (student["identity_id"] and student["match_status"] == "linked"):
                continue
            value = _debt_value(summary["numeric_value"], summary["text_value"])
            if value == 0:
                evidence["zero"].add(student["id"])
            elif value is not None:
                evidence["positive"].append({"row_id": student["id"]})
    debt_state, debt_count = _debt_state({**source, "total_rows": len(students)}, evidence)
    works = []
    undated = 0
    for assessment in detail["assessments"]:
        day = str(assessment["assessed_on"] or "")[:10]
        if not day:
            undated += 1
            if start or end:
                continue
        if (start and day < start.isoformat()) or (end and day > end.isoformat()):
            continue
        counts = Counter()
        for student in students:
            if assessment["group_marker"] not in {"all", student["group_marker"]}:
                continue
            counts["eligible_cells"] += 1
            cell = student["results"].get(str(assessment["id"])) or {}
            if cell.get("numeric_score") is not None:
                counts["numeric_results"] += 1
            elif cell.get("status"):
                counts["status_only"] += 1
            else:
                counts["empty_cells"] += 1
        works.append({
            "assessment_id": assessment["id"], "assessed_on": day or None,
            "title": assessment["title"], "weight": assessment["weight"], "max_score": assessment["max_score"],
            "category": assessment["category"] or None, "group_marker": assessment["group_marker"],
            **{k: counts[k] for k in ("eligible_cells", "numeric_results", "status_only", "empty_cells")},
        })

    totals = {k: sum(work[k] for work in works)
              for k in ("eligible_cells", "numeric_results", "status_only", "empty_cells")}
    eligible = totals["eligible_cells"]
    summaries = Counter(item["summary_type"] for student in students for item in student["summaries"]
                        if item["numeric_value"] is not None or item["text_value"])
    source_fields = ("id", "grade", "subject", "academic_year", "term_number",
                     "period_status", "status", "last_synced_at", "last_error_code")
    return {
        "source": {**{key: source[key] for key in source_fields}, "snapshot_state": snapshot_state,
                   "debt_state": debt_state, "confirmed_debt_rows": debt_count},
        "roster": {
            "total_rows": len(students),
            "team_rows": sum(s["entry_kind"] == "team" for s in students),
            "unlinked_individual_rows": sum(s["entry_kind"] == "individual" and (s["identity_id"] is None or s["match_status"] != "linked")
                                            for s in students),
        },
        "period_summary_cells": dict(summaries),
        "undated_assessments": undated,
        "totals": {**{key: value if snapshot_state != "unavailable" else None for key, value in totals.items()},
                   "numeric_coverage": totals["numeric_results"] / eligible if eligible and snapshot_state != "unavailable" else None},
        "works": works if snapshot_state != "unavailable" else [],
    }



def _overview_rows(database, connection, filters, source_params, group_marker, start, end):
    params = list(source_params)
    marker_filter = ""
    if group_marker is not None:
        marker_filter = " AND student.group_marker=?"
        params.append(group_marker)
    work_filters = ["assessment.active IS TRUE"]
    for operand, value in ((">=", start), ("<=", end)):
        if value:
            work_filters.append("assessment.assessed_on" + operand + "?")
            params.append(value.isoformat())
    if group_marker is not None:
        work_filters.append("assessment.group_marker IN ('all',?)")
        params.append(group_marker)
    query = f"""
        WITH sources AS (
            SELECT id,grade,subject,academic_year,term_number,period_status,status,last_synced_at,last_error_code,auto_sync_enabled
            FROM journal_sources WHERE {filters}
        ), roster AS (
            SELECT student.id, student.source_id, student.group_marker, student.entry_kind, student.identity_id, student.match_status
            FROM journal_students student JOIN sources ON sources.id=student.source_id
            WHERE student.active IS TRUE{marker_filter}
        ), roster_counts AS (
            SELECT source_id, count(*) AS total_rows,
              count(CASE WHEN entry_kind='team' THEN 1 END) AS team_rows,
              count(CASE WHEN entry_kind='individual' AND (identity_id IS NULL OR COALESCE(match_status,'')<>'linked') THEN 1 END) AS unlinked_individual_rows
            FROM roster GROUP BY source_id
        ), roster_sizes AS (
            SELECT source_id, group_marker, count(*) AS members FROM roster GROUP BY source_id,group_marker
        ), works AS (
            SELECT assessment.id,assessment.source_id,assessment.group_marker
            FROM journal_assessments assessment JOIN sources ON sources.id=assessment.source_id
            WHERE {' AND '.join(work_filters)}
        ), eligible AS (
            SELECT works.source_id, sum(roster_sizes.members) AS cells FROM works
            JOIN roster_sizes ON roster_sizes.source_id=works.source_id
              AND (works.group_marker='all' OR works.group_marker=roster_sizes.group_marker)
            GROUP BY works.source_id
        ), filled AS (
            SELECT works.source_id, count(result.numeric_score) AS numeric_results,
              count(CASE WHEN result.numeric_score IS NULL AND result.status IS NOT NULL AND result.status<>'' THEN 1 END) AS status_only
            FROM journal_results result JOIN works ON result.assessment_id=works.id
            JOIN roster ON roster.id=result.journal_student_id AND roster.source_id=works.source_id
              AND (works.group_marker='all' OR works.group_marker=roster.group_marker)
            WHERE result.is_current IS TRUE GROUP BY works.source_id
        )
        SELECT sources.*, eligible.cells, filled.numeric_results, filled.status_only,
            roster_counts.total_rows, roster_counts.team_rows, roster_counts.unlinked_individual_rows
        FROM sources LEFT JOIN eligible ON eligible.source_id=sources.id
        LEFT JOIN filled ON filled.source_id=sources.id LEFT JOIN roster_counts ON roster_counts.source_id=sources.id
        ORDER BY grade,subject,academic_year,term_number,id
    """
    return database.execute(connection, query, tuple(params)).fetchall()


def _observed_changes(database, connection, filters, params, group_marker):
    check = ("SELECT to_regclass('public.journal_cell_events') IS NOT NULL AS present" if database.database_url else
             "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='journal_cell_events') AS present")
    if not database.execute(connection, check).fetchone()["present"]:
        return False, {}
    marker_clause = " AND event.group_marker=?" if group_marker is not None else ""
    values = [*params, group_marker] if group_marker is not None else params
    rows = database.execute(connection, f"""
        WITH sources AS (SELECT id FROM journal_sources WHERE {filters}),
        events AS (
            SELECT event.source_id,event.observed_at,event.assessment_id,event.change_kind
            FROM sources JOIN journal_cell_events event ON event.source_id=sources.id
            WHERE event.change_kind IN ('changed','removed'){marker_clause}
        ), latest AS (SELECT source_id,max(observed_at) AS observed_at FROM events GROUP BY source_id),
        per_work AS (
            SELECT latest.source_id,latest.observed_at,assessment.title,
                   SUM(CASE WHEN event.change_kind='changed' THEN 1 ELSE 0 END) AS changed_count,
                   SUM(CASE WHEN event.change_kind='removed' THEN 1 ELSE 0 END) AS removed_count
            FROM latest JOIN events event ON event.source_id=latest.source_id AND event.observed_at=latest.observed_at
            LEFT JOIN journal_assessments assessment ON assessment.source_id=latest.source_id AND assessment.id=event.assessment_id
            GROUP BY latest.source_id,latest.observed_at,event.assessment_id,assessment.title
        ), ranked AS (
            SELECT *, COUNT(*) OVER (PARTITION BY source_id) AS work_count,
                   ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY changed_count+removed_count DESC,title) AS position
            FROM per_work
        )
        SELECT source_id,observed_at,title,changed_count,removed_count,work_count
        FROM ranked WHERE position<=2 ORDER BY source_id,position
    """, tuple(values)).fetchall()
    changes = {}
    for row in rows:
        record = changes.setdefault(row["source_id"], {"observed_at": row["observed_at"], "works": [], "work_count": row["work_count"]})
        record["works"].append({key: row[key] for key in ("title", "changed_count", "removed_count")})
    return True, changes


def journal_overview(database, *, grade=None, subject=None, term_number=None, academic_year=None,
                     group_marker=None, start=None, end=None, period_scope="all"):
    """Read coverage and independent synchronization evidence for selected sources."""
    with database.connection() as connection:
        calendar_year, current_year = _academic_year(database, connection)
        filters, source_params = _source_filters(grade, subject, term_number, academic_year,
            period_scope=period_scope, calendar_year=calendar_year, current_year=current_year)
        rows = _overview_rows(database, connection, filters, source_params, group_marker, start, end)
        debts = _debt_evidence(database, connection, filters, source_params, group_marker)
        history_available, changes = _observed_changes(database, connection, filters, source_params, group_marker)
        marker_rows = database.execute(connection, f"""
            WITH sources AS (SELECT id FROM journal_sources WHERE {filters})
            SELECT DISTINCT source_id,group_marker FROM journal_students
              JOIN sources ON sources.id=source_id WHERE active IS TRUE ORDER BY source_id,group_marker
        """, tuple(source_params)).fetchall()
    markers = {}
    for row in marker_rows:
        markers.setdefault(row["source_id"], []).append(row["group_marker"])
    items = []
    for row in rows:
        item = dict(row)
        group_markers = markers.get(item["id"], [])
        if group_marker is not None and group_marker not in group_markers:
            continue
        item["snapshot_state"] = _snapshot_state(item)
        observed = item["snapshot_state"] != "unavailable"
        debt_state, debt_count = _debt_state(item, debts.get(item["id"]))
        cells = int(item.pop("cells") or 0)
        scores = int(item["numeric_results"] or 0)
        statuses = int(item["status_only"] or 0)
        detected = changes.get(item["id"]) if observed else None
        item.update(eligible_cells=cells if observed else None, numeric_results=scores if observed else None,
                    status_only=statuses if observed else None, empty_cells=cells-scores-statuses if observed else None,
                    numeric_coverage=scores/cells if observed and cells else None,
                    group_markers=group_markers, confirmed_debt_rows=debt_count, debt_state=debt_state,
                    latest_observed_change_at=detected["observed_at"] if detected else None,
                    latest_observed_changes=detected,
                    auto_sync_enabled=bool(item["auto_sync_enabled"]))
        for field in ("total_rows", "team_rows", "unlinked_individual_rows"):
            item[field] = int(item[field] or 0) if observed else None
        item["requires_attention"] = item["snapshot_state"] != "current" or bool(item["unlinked_individual_rows"])
        item["effective_period"] = ("current" if item["academic_year"] == current_year and item["period_status"] == "current" and item["term_number"] is not None
            else "archive" if item["period_status"] == "archived" or (item["term_number"] is not None and item["academic_year"] < calendar_year)
            else "unassigned")
        items.append(item)
    observed = [item for item in items if item["snapshot_state"] != "unavailable"]
    return {"source_count": len(items), "period_scope": period_scope, "current_academic_year": current_year,
            "items": items, "summary": {
                "successful_source_count": sum(item["snapshot_state"] == "current" for item in items),
                "attention_source_count": sum(item["requires_attention"] for item in items),
                "last_success_source_count": sum(item["snapshot_state"] == "last_success" for item in items),
                "unlinked_individual_rows": sum(item["unlinked_individual_rows"] for item in observed) if observed else None,
                "latest_success_at": max((item["last_synced_at"] for item in observed), default=None),
                "latest_observed_change_at": max((item["latest_observed_change_at"] for item in observed if item["latest_observed_change_at"]), default=None),
                "cell_history_available": history_available,
            }}
