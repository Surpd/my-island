"""Versioned per-admin widget settings. Data requests keep their own role checks."""
import json
from datetime import date, timedelta
from typing import Literal
from urllib.parse import urlencode

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Widget(BaseModel):
    model_config = ConfigDict(extra="forbid")
    instance_id: str = Field(min_length=1, max_length=64, pattern=r"^[a-zA-Z0-9_-]+$")
    type: Literal["operational_day", "attention", "day_changes", "next_week_drafts",
                  "teacher_load", "class_load", "journals", "occupied_rooms"]
    size: Literal["compact", "wide"] = "compact"
    filters: dict[str, str] = Field(default_factory=dict)
    expanded: bool | None = None

    @model_validator(mode="after")
    def validate_filters(self):
        allowed = REGISTRY[self.type]["filters"]
        if any(key not in allowed or not value.strip() or len(value) > 128 for key, value in self.filters.items()):
            raise ValueError("Unsupported widget filter")
        self.filters = {key: value.strip() for key, value in self.filters.items()}
        for key in ("day", "start_day", "end_day", "start", "end"):
            if key in self.filters:
                self.filters[key] = date.fromisoformat(self.filters[key]).isoformat()
        start, end = self.filters.get("start_day"), self.filters.get("end_day")
        if end and (not start or not 0 <= (date.fromisoformat(end) - date.fromisoformat(start)).days < 366):
            raise ValueError("Select between 1 and 366 days")
        first, last = self.filters.get("start"), self.filters.get("end")
        if first and last and first > last:
            raise ValueError("Invalid journal date interval")
        if "period_scope" in self.filters and self.filters["period_scope"] not in {"current", "archive", "all"}:
            raise ValueError("Invalid journal period scope")
        for key, minimum, maximum in (("grade", 1, 11), ("term_number", 1, 4)):
            if key in self.filters:
                value = int(self.filters[key])
                if not minimum <= value <= maximum:
                    raise ValueError("Invalid journal grade or term")
                self.filters[key] = str(value)
        return self


class LayoutUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: Literal[1] = 1
    expected_revision: int = Field(ge=0)
    # An empty list is a valid empty dashboard. Null explicitly restores defaults.
    widgets: list[Widget] | None = Field(max_length=24)

    @model_validator(mode="after")
    def unique_instances(self):
        ids = [w.instance_id for w in self.widgets or []]
        if len(ids) != len(set(ids)):
            raise ValueError("Duplicate widget instance")
        return self


DAY_ENDPOINT = "/api/admin/operations/day"
JOURNALS_ENDPOINT = "/api/admin/analytics/journals"
REGISTRY = {
    "operational_day": {"endpoint": DAY_ENDPOINT, "filters": ["day"],
                        "title": "Сегодня в школе", "description": "Текущие и ближайшие занятия школы или ваше расписание."},
    "attention": {"endpoint": DAY_ENDPOINT, "filters": ["day"],
                  "title": "Требует внимания", "description": "Пересечения, отложенные занятия, публикация и состояние журналов."},
    "day_changes": {"endpoint": DAY_ENDPOINT, "filters": ["day"],
                    "title": "Отличия в расписании", "description": "Замены, переносы и отмены по выбранному основанию сравнения."},
    "next_week_drafts": {"endpoint": "/api/admin/operations/next-week-drafts", "filters": ["day"],
                         "title": "Следующая неделя", "description": "Черновики и готовность каждого варианта к публикации."},
    "teacher_load": {"endpoint": "/api/admin/analytics/teachers", "filters": ["start_day", "end_day", "teacher_id",
                                                                            "activity_type", "activity_format", "group_id"],
                     "title": "Нагрузка преподавателей", "description": "Нагрузка по расписанию и изменения относительно базового плана."},
    "class_load": {"endpoint": "/api/admin/analytics/classes",
                   "filters": ["start_day", "end_day", "group_id", "group_type", "trajectory"],
                   "title": "Нагрузка классов", "description": "Уроки, другие занятия и отмены по классам и группам."},
    "journals": {"endpoint": JOURNALS_ENDPOINT, "filters": ["grade", "subject", "academic_year", "term_number",
                                                         "group_marker", "start", "end", "period_scope"],
                 "title": "Журналы", "description": "Последняя успешная загрузка, ошибки и строки без сопоставления."},
    "occupied_rooms": {"endpoint": DAY_ENDPOINT, "filters": ["day"],
                       "title": "Занятые кабинеты", "description": "Кабинеты, назначенные на занятия в опубликованном дне."},
}
DEFAULTS = [
    {"instance_id": instance, "type": kind, "size": size, "filters": {}}
    for instance, kind, size in (
        ("today", "operational_day", "wide"), ("attention", "attention", "compact"),
        ("changes", "day_changes", "compact"), ("next-week", "next_week_drafts", "wide"),
        ("teachers", "teacher_load", "compact"), ("journals", "journals", "compact"),
    )
]


def layout_view(row, today, endpoints=None, selected_day=None):
    catalog = {kind: entry for kind, entry in REGISTRY.items()
               if endpoints is None or entry["endpoint"] in endpoints}
    selected = selected_day or today
    context = {"school_day": today.isoformat(), "selected_day": selected.isoformat(),
               "catalog": catalog, "sizes": ["compact", "wide"]}
    if row and row["schema_version"] != 1:
        return {"schema_version": row["schema_version"], "revision": row["revision"], "read_only": True,
                "widgets": [], "requests": {}, **context}
    stored = json.loads(row["widgets_json"]) if row else None
    widgets = [widget for widget in DEFAULTS if widget["type"] in catalog] if stored is None else stored
    requests = {}
    visible = []
    unavailable = []
    for widget in widgets:
        definition = REGISTRY.get(widget["type"])
        if definition is None:
            continue
        visible.append(widget)
        if widget["type"] not in catalog:
            unavailable.append(widget["instance_id"])
            continue
        params = dict(widget["filters"])
        if widget["type"] in {"teacher_load", "class_load"}:
            if "start_day" not in params:
                monday = selected - timedelta(days=selected.weekday())
                params.update(start_day=monday.isoformat(), end_day=(monday + timedelta(days=6)).isoformat())
            params["compact"] = "true"
        elif widget["type"] == "journals":
            params.setdefault("period_scope", "all" if {"term_number", "academic_year"} & params.keys() else "current")
        elif "day" in definition["filters"]:
            params.setdefault("day", selected.isoformat())
        query = urlencode(sorted(params.items()))
        href = definition["endpoint"] + ("?" + query if query else "")
        requests.setdefault(href, []).append(widget["instance_id"])
        if widget["type"] == "attention" and (endpoints is None or JOURNALS_ENDPOINT in endpoints):
            requests.setdefault(JOURNALS_ENDPOINT + "?period_scope=current", []).append(widget["instance_id"])
    return {"schema_version": 1, "revision": row["revision"] if row else 0,
            "widgets": visible, "requests": requests, "unavailable_instances": unavailable, **context}


def read_layout(db, user_id, today, endpoints=None, selected_day=None):
    with db.connection() as conn:
        row = db.execute(conn, "SELECT schema_version, revision, widgets_json FROM admin_widget_layouts WHERE user_id=?", (user_id,)).fetchone()
    return layout_view(row, today, endpoints, selected_day)


def save_layout(db, user_id, change, today, endpoints=None, selected_day=None):
    widgets = None if change.widgets is None else [widget.model_dump(exclude_none=True) for widget in change.widgets]
    payload = json.dumps(widgets)
    with db.connection() as conn:
        if change.expected_revision == 0:
            row = db.execute(conn, """INSERT INTO admin_widget_layouts (user_id, revision, widgets_json)
                VALUES (?,1,?) ON CONFLICT(user_id) DO NOTHING RETURNING schema_version, revision, widgets_json""",
                (user_id, payload)).fetchone()
        else:
            row = db.execute(conn, """UPDATE admin_widget_layouts SET revision=revision+1, widgets_json=?
                WHERE user_id=? AND revision=? AND schema_version=1 RETURNING schema_version, revision, widgets_json""",
                (payload, user_id, change.expected_revision)).fetchone()
        if row is None:
            current = db.execute(conn, "SELECT schema_version, revision, widgets_json FROM admin_widget_layouts WHERE user_id=?", (user_id,)).fetchone()
            return False, layout_view(current, today, endpoints, selected_day)
    return True, layout_view(row, today, endpoints, selected_day)
