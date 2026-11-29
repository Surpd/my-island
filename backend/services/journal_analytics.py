"""Aggregate the current, scoped journal matrix without reinterpreting grades."""
from collections import Counter
from datetime import date
import re

_REPORT_SOURCES = "excluded_from_journals IS NOT TRUE AND COALESCE(classification,'') NOT IN ('instructions','derived_results')"


def _snapshot_state(source):
    if source["status"] in {"ready", "empty"} and not source.get("last_error_code"):
        return "current"
    return "last_success" if source["last_synced_at"] else "unavailable"


def _confirmed_debt(label, number, text):
    # The legacy parser also types «Контрольные» as assessment_debt. That
    # header does not establish whether a value means a debt or a result.
    if " ".join(label.casefold().split()) != "долги по работам":
        return False
    if number is not None:
        return number > 0 and number % 1 == 0
    return bool(re.fullmatch(r"[1-9]\d*\s+(?:работа|работы|работ)", (text or "").strip().casefold()))


def _source_filters(grade, subject, term_number, academic_year, source_id=None):
    filters = [_REPORT_SOURCES]
    params = []
    for column, value in (("grade", grade), ("subject", subject), ("term_number", term_number),
                          ("academic_year", academic_year), ("CAST(id AS TEXT)", source_id)):
        if value is not None:
            filters.append(column + "=?")
            params.append(value)
    return " AND ".join(filters), params


def _debt_rows(database, connection, filters, params, group_marker):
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
            student.display_name, student.group_marker, summary.label, summary.numeric_value,
            summary.text_value, summary.source_coordinate
        FROM sources JOIN journal_students student ON student.source_id=sources.id
        JOIN journal_student_summaries summary ON summary.journal_student_id=student.id
        WHERE sources.last_synced_at IS NOT NULL AND student.active IS TRUE
            AND (student.entry_kind='team' OR (student.entry_kind='individual'
                AND student.identity_id IS NOT NULL AND student.match_status='linked'))
            AND summary.is_current IS TRUE AND summary.summary_type='assessment_debt'
            AND (summary.numeric_value>0 OR summary.text_value IS NOT NULL){marker_filter}
        ORDER BY sources.grade,sources.subject,sources.academic_year,sources.term_number,
            sources.id,lower(student.display_name),student.id,summary.label
    """, tuple(params)).fetchall()
    # A team is one source row. Repeated columns for a row remain separate
    # original observations but the overview counts the row only once.
    return [dict(row) for row in rows if _confirmed_debt(row["label"], row["numeric_value"], row["text_value"])]


def journal_debts(database, *, grade=None, subject=None, term_number=None, academic_year=None,
                  group_marker=None, source_id=None, offset=0, limit=30):
    filters, params = _source_filters(grade, subject, term_number, academic_year, source_id)
    with database.connection() as connection:
        rows = _debt_rows(database, connection, filters, params, group_marker)
        # Resolve the coverage independently so an empty list is not confused
        # with a missing snapshot, including when a group was selected.
        marker_clause = ""
        if group_marker is not None:
            marker_clause = """ AND EXISTS (SELECT 1 FROM journal_students season_row
                WHERE season_row.source_id=journal_sources.id AND season_row.active IS TRUE
                    AND season_row.group_marker=?)"""
            params.append(group_marker)
        sources = database.execute(connection, f"""SELECT status, last_synced_at, last_error_code
            FROM journal_sources WHERE {filters}{marker_clause}""", tuple(params)).fetchall()
    coverage = Counter(_snapshot_state(dict(source)) if source["last_synced_at"] else "unavailable" for source in sources)
    items = []
    for row in rows[offset:offset + limit]:
        item = {**row, "snapshot_state": _snapshot_state(row)}
        item.pop("status")
        item.pop("last_error_code")
        items.append(item)
    return {"items": items, "total_count": len(rows), "coverage": dict(coverage)}


def journal_filter_options(database):
    with database.connection() as connection:
        rows = database.execute(connection, f"""SELECT DISTINCT source.id AS source_id, source.grade, source.subject, source.academic_year,
            source.term_number, student.group_marker FROM journal_sources source
            LEFT JOIN journal_students student ON student.source_id=source.id AND student.active IS TRUE
            WHERE {_REPORT_SOURCES}
            ORDER BY source.grade,source.subject,source.academic_year,source.term_number,student.group_marker""").fetchall()
    return {"items": [dict(row) for row in rows]}


def journal_analytics(detail: dict, start: date | None, end: date | None) -> dict:
    source = detail["source"]
    students = detail["students"]
    snapshot_state = _snapshot_state(source)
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
        "source": {**{key: source[key] for key in source_fields}, "snapshot_state": snapshot_state},
        "roster": {
            "total_rows": len(students),
            "team_rows": sum(s["entry_kind"] == "team" for s in students),
            "unlinked_individual_rows": sum(s["entry_kind"] == "individual" and s["identity_id"] is None
                                            for s in students),
        },
        "period_summary_cells": dict(summaries),
        "undated_assessments": undated,
        "totals": {**{key: value if snapshot_state != "unavailable" else None for key, value in totals.items()},
                   "numeric_coverage": totals["numeric_results"] / eligible if eligible and snapshot_state != "unavailable" else None},
        "works": works,
    }



def journal_overview(database, *, grade=None, subject=None, term_number=None, academic_year=None,
                     group_marker=None, start=None, end=None):
    """Read coverage for the selected sources in one database snapshot."""
    filters, source_params = _source_filters(grade, subject, term_number, academic_year)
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
            SELECT id,grade,subject,academic_year,term_number,period_status,status,last_synced_at,last_error_code
            FROM journal_sources WHERE {filters}
        ), roster AS (
            SELECT student.id, student.source_id, student.group_marker, student.entry_kind, student.identity_id
            FROM journal_students student JOIN sources ON sources.id=student.source_id
            WHERE student.active IS TRUE{marker_filter}
        ), roster_counts AS (
            SELECT source_id, count(*) AS total_rows,
              count(CASE WHEN entry_kind='team' THEN 1 END) AS team_rows,
              count(CASE WHEN entry_kind='individual' AND identity_id IS NULL THEN 1 END) AS unlinked_individual_rows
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
    with database.connection() as connection:
        rows = database.execute(connection, query, tuple(params)).fetchall()
        debts = _debt_rows(database, connection, filters, source_params, group_marker)
        marker_rows = database.execute(connection, f"""
            WITH sources AS (SELECT id FROM journal_sources WHERE {filters})
            SELECT DISTINCT source_id,group_marker FROM journal_students
              JOIN sources ON sources.id=source_id WHERE active IS TRUE ORDER BY source_id,group_marker
        """, tuple(source_params)).fetchall()
    markers = {}
    for row in marker_rows:
        markers.setdefault(row["source_id"], []).append(row["group_marker"])
    debt_counts = Counter(source_id for source_id, _ in {(row["source_id"], row["row_id"]) for row in debts})
    items = []
    for row in rows:
        item = dict(row)
        group_markers = markers.get(item["id"], [])
        if group_marker is not None and group_marker not in group_markers:
            continue
        item["snapshot_state"] = _snapshot_state(item)
        observed = item["snapshot_state"] != "unavailable"
        cells = int(item.pop("cells") or 0)
        scores = int(item["numeric_results"] or 0)
        statuses = int(item["status_only"] or 0)
        item.update(eligible_cells=cells if observed else None, numeric_results=scores if observed else None,
                    status_only=statuses if observed else None, empty_cells=cells-scores-statuses if observed else None,
                    numeric_coverage=scores/cells if observed and cells else None,
                    group_markers=group_markers,
                    confirmed_debt_rows=debt_counts[item["id"]] if observed and item["last_synced_at"] else None)
        for field in ("total_rows", "team_rows", "unlinked_individual_rows"):
            item[field] = int(item[field] or 0) if observed else None
        items.append(item)
    return {"source_count": len(items), "items": items}
