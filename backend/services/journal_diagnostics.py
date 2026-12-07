"""Structured reasons for refusing an ambiguous journal import."""

import json
import re


class JournalImportDiagnostic(ValueError):
    def __init__(self, message, code, **details):
        super().__init__(message)
        self.code = code
        self.details = details

    def serialized(self):
        return json.dumps(
            self.details, ensure_ascii=False, sort_keys=True, separators=(",", ":")
        )


def assessment_conflict(incoming, candidates, kind, reason):
    def metadata(item):
        return {
            "title": str(item.get("title") or "")[:160],
            "date": str(item.get("assessed_on") or "")[:18],
            "column": str(item.get("source_column") or "")[:8],
        }

    current = metadata(incoming)
    previous = sorted(
        (metadata(row) for row in candidates),
        key=lambda x: (x["column"], x["date"], x["title"]),
    )
    columns = sorted(
        {item["column"] for item in [current, *previous] if item["column"]}
    )[:80]
    return JournalImportDiagnostic(
        "Неоднозначное сопоставление работы «" + current["title"] + "». " + reason,
        "assessment_mapping_conflict",
        kind=kind,
        reason=reason,
        incoming=current,
        candidates=previous[:8],
        candidate_count=len(previous),
        columns=columns,
    )


def coordinates(value):
    """Project diagnostic metadata to verified sheet positions."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except (ValueError, TypeError):
            value = {}
    if isinstance(value, list):
        grouped = {"rows": [], "columns": [], "cells": []}
        for issue in value:
            if isinstance(issue, dict):
                grouped["rows"].append(issue.get("row") or issue.get("row_number"))
                grouped["columns"].append(
                    issue.get("column") or issue.get("column_letter")
                )
                grouped["cells"].append(issue.get("coordinate") or issue.get("cell"))
        value = grouped
    data = value if isinstance(value, dict) else {}
    result = {}
    for key, pattern in (
        ("rows", r"[1-9]\d{0,6}"),
        ("columns", r"(?:[A-Z]{1,3}|[1-9]\d{0,4})"),
        ("cells", r"[A-Z]{1,3}[1-9]\d{0,6}(?::[A-Z]{1,3}[1-9]\d{0,6})?"),
    ):
        values = data.get(key)
        result[key] = (
            list(
                dict.fromkeys(
                    v
                    for v in values
                    if isinstance(v, (int, str)) and re.fullmatch(pattern, str(v))
                )
            )
            if isinstance(values, list)
            else []
        )
    return result
