"""Populate the marked manual SQLite fixture with synthetic Classroom snapshots."""

from datetime import datetime, timedelta, timezone

from backend.scripts import local_test_env
from backend.database import Database
from backend.services.classroom_snapshot import write_snapshot
from backend.services.google_classroom_sync import normalize_course


def seed():
    if local_test_env.PROFILE != "manual":
        raise RuntimeError("The Classroom preview uses the manual SQLite test profile")
    local_test_env.seed_database()
    db = Database(local_test_env.DB_PATH)
    with db.connection() as conn:
        group = conn.execute("SELECT id FROM groups WHERE name='7' AND group_type='class'").fetchone()["id"]
    now = datetime.now(timezone.utc)
    for i in range(105):
        subject = ["Математика", "История", "Обществознание", "Литература", "Информатика"][i % 5]
        cohort = [7, 8, 9, 10, 11][i % 5]
        title = f"{subject} · {cohort} класс"
        course = {
            "id": f"preview-{i}",
            "name": title,
            "section": f"Модуль {i // 5 + 1} · 2026/27",
            "courseState": "ARCHIVED" if i % 13 == 12 else "ACTIVE",
            "teacher_names": ["Тестовый преподаватель"],
            "student_count": 1 if i < 5 else 0,
        }
        row = db.upsert_discovered_classroom_course(normalize_course(course))
        if row["mapping_revision"] != 1:
            continue
        if i % 13 == 11:
            db.update_classroom_course_mapping(row["id"], enabled=False, expected_revision=1)
        if i >= 10:
            continue
        rule = (
            {"kind": "base_class", "group_ids": [str(group)]}
            if i % 5 == 0
            else {"kind": "grade", "grade_levels": [str(cohort)]}
        )
        db.update_classroom_course_mapping(
            row["id"], enabled=True, audience_rule=rule, subject=subject, expected_revision=1
        )
        date = now + timedelta(days=(i - 2))
        work = {
            "id": "work",
            "state": "PUBLISHED",
            "title": [
                "Задачи на проценты и пропорции",
                "Сравнить два исторических источника",
                "Подготовить аргументированный ответ",
                "Прочитать рассказ и выбрать цитаты",
                "Составить алгоритм",
            ][i % 5],
            "description": "Запишите ход решения и подготовьте вопросы к следующему занятию.",
            "creationTime": now.isoformat(),
            "materials": [
                {
                    "link": {
                        "title": "Материалы для самостоятельной работы",
                        "url": "https://example.org/study",
                    }
                }
            ],
        }
        if i % 3:
            work["dueDate"] = {"year": date.year, "month": date.month, "day": date.day}
            work["dueTime"] = {"hours": 15}
        write_snapshot(
            db,
            row["id"],
            [work, dict(work, id="personal", assigneeMode="INDIVIDUAL_STUDENTS")],
            [
                {
                    "id": "notes",
                    "title": "Памятка к следующему занятию",
                    "state": "PUBLISHED",
                    "description": "Основные понятия и вопросы для повторения.",
                }
            ],
        )
        db.set_classroom_sync_status(row["id"], "synced")
        if i == 8:
            db.set_classroom_sync_status(row["id"], "error", "Временная ошибка учебного источника")
        if i == 9:
            db.set_classroom_sync_status(row["id"], "access_lost", "Доступ к учебному источнику отозван")


if __name__ == "__main__":
    seed()
