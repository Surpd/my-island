"""Seed a realistic, entirely fictional Classroom catalog in the manual SQLite profile."""

import hashlib
from datetime import datetime, timedelta, timezone

from backend.database import Database
from backend.scripts import local_test_env
from backend.services.classroom_accounts import apply_decisions, save_classroom_roster
from backend.services.classroom_snapshot import write_snapshot
from backend.services.google_classroom_sync import normalize_course


SCHOOL = "antischool.island@gmail.com"

# id, title, section, subject, grade, teacher names, published coursework count, state
COURSES = [
    (
        "grade7-math",
        "Математика · 7 класс",
        "7",
        "Математика",
        "7",
        ["Тестовый преподаватель"],
        2,
        "ACTIVE",
    ),
    (
        "grade7-russian",
        "Русский язык · 7 класс",
        "7",
        "Русский язык",
        "7",
        ["Мария Иванова"],
        1,
        "ACTIVE",
    ),
    (
        "grade7-history",
        "История России · 7 класс",
        "7",
        "История",
        "7",
        ["Дмитрий Орлов"],
        1,
        "ACTIVE",
    ),
    (
        "grade7-english-a",
        "English · 7A",
        "Группа A",
        "Английский язык",
        "7",
        ["Ann Lee"],
        1,
        "ACTIVE",
    ),
    (
        "grade7-english-b",
        "English · 7Б",
        "Группа Б",
        "Английский язык",
        "7",
        ["Ann Lee"],
        0,
        "ACTIVE",
    ),
    (
        "grade8-math-a",
        "Математика · 8 класс · группа A",
        "Группа A",
        "Математика",
        "8",
        ["Татьяна Смирнова"],
        2,
        "ACTIVE",
    ),
    (
        "grade8-math-b",
        "Математика · 8 класс · группа B",
        "Группа B",
        "Математика",
        "8",
        ["Татьяна Смирнова"],
        1,
        "ACTIVE",
    ),
    (
        "grade9-math-c",
        "Математика · 9 класс · группа C",
        "Группа C",
        "Математика",
        "9",
        ["Дмитрий Орлов"],
        2,
        "ACTIVE",
    ),
    (
        "grade9-oge",
        "Подготовка к ОГЭ по математике · 9 класс",
        "ОГЭ · очная группа",
        "Математика",
        "9",
        ["Татьяна Смирнова"],
        2,
        "ACTIVE",
    ),
    (
        "grade9-russian",
        "Русский язык · 9 класс",
        "Подготовка к ОГЭ",
        "Русский язык",
        "9",
        ["Мария Иванова"],
        1,
        "ACTIVE",
    ),
    (
        "grade10-literature",
        "Литература · 10 класс",
        "10",
        "Литература",
        "10",
        ["Елена Кузнецова"],
        1,
        "ACTIVE",
    ),
    (
        "grade10-english-a",
        "English · 10A",
        "Группа A",
        "Английский язык",
        "10",
        ["Ann Lee"],
        1,
        "ACTIVE",
    ),
    (
        "grade10-english-b",
        "English · 10Б",
        "Группа Б",
        "Английский язык",
        "10",
        ["Ann Lee"],
        1,
        "ACTIVE",
    ),
    (
        "grade10-11-math",
        "Математика · 10–11 класс",
        "Общая группа",
        "Математика",
        "10,11",
        ["Дмитрий Орлов"],
        2,
        "ACTIVE",
    ),
    (
        "grade11-ege",
        "ЕГЭ · профильная математика · 11 класс",
        "ЕГЭ · профиль",
        "Математика",
        "11",
        ["Татьяна Смирнова"],
        2,
        "ACTIVE",
    ),
    (
        "grade11-ege-russian",
        "ЕГЭ · русский язык · 11 класс",
        "ЕГЭ · общая группа",
        "Русский язык",
        "11",
        ["Мария Иванова"],
        1,
        "ACTIVE",
    ),
    (
        "grade8-science",
        "Естествознание · 8 класс",
        "8",
        "Естествознание",
        "8",
        ["Елена Кузнецова"],
        0,
        "ACTIVE",
    ),
    (
        "grade9-social",
        "Обществознание · 9 класс",
        "9",
        "Обществознание",
        "9",
        ["Дмитрий Орлов"],
        0,
        "ACTIVE",
    ),
    (
        "grade10-projects",
        "Исследовательский проект · 10 класс",
        "Межпредметный курс",
        "Проектная работа",
        "10",
        ["Елена Кузнецова", "Ann Lee"],
        0,
        "ACTIVE",
    ),
    (
        "grade11-history-art",
        "История искусства · 11 класс",
        "Электив",
        "История искусства",
        "11",
        ["Мария Иванова"],
        0,
        "ACTIVE",
    ),
    (
        "grade8-math-evening",
        "Математика · 8 класс",
        "Вечерняя группа",
        "Математика",
        "8",
        ["Дмитрий Орлов"],
        0,
        "ACTIVE",
    ),
    (
        "grade9-math-review",
        "Математика · 9 класс",
        "Повторение перед ОГЭ",
        "Математика",
        "9",
        ["Татьяна Смирнова"],
        0,
        "ACTIVE",
    ),
    (
        "grade7-english-review",
        "Английский язык · 7 класс",
        "Подгруппы A/B",
        "Английский язык",
        "7",
        ["Ann Lee"],
        0,
        "ACTIVE",
    ),
    (
        "grade10-history",
        "История · 10 класс",
        "10",
        "История",
        "10",
        ["Елена Кузнецова"],
        0,
        "ACTIVE",
    ),
    (
        "grade11-literature",
        "Литература · 11 класс",
        "11",
        "Литература",
        "11",
        ["Елена Кузнецова"],
        0,
        "ACTIVE",
    ),
    (
        "grade9-oge-russian-archive",
        "Архив · ОГЭ по русскому языку · 9 класс",
        "2025/26",
        "Русский язык",
        "9",
        ["Мария Иванова"],
        0,
        "ARCHIVED",
    ),
    (
        "grade8-math-archive",
        "Архив · Математика · 8 класс",
        "2025/26",
        "Математика",
        "8",
        ["Дмитрий Орлов"],
        0,
        "ARCHIVED",
    ),
    (
        "grade10-math-new",
        "Математика · 10 класс · новая аудитория",
        "Новый курс",
        "Математика",
        "10",
        ["Татьяна Смирнова"],
        0,
        "ACTIVE",
    ),
    (
        "grade11-english-new",
        "English · 11 класс",
        "Новый курс",
        "Английский язык",
        "11",
        ["Ann Lee"],
        0,
        "ACTIVE",
    ),
]

PEOPLE = [
    # source ref, role, display name, grade/class
    ("student-alexey-8", "student", "Алексей Иванов", "8"),
    ("student-alexey-9", "student", "Алексей Иванов", "9"),  # intentionally ambiguous
    ("student-sasha-8", "student", "Саша Смирнов", "8"),
    ("student-david-9", "student", "David Smith", "9"),
    ("student-nickname-10", "student", "m1shka", "10"),
    ("student-maria-11", "student", "Мария Петрова", "11"),
    ("teacher-maria", "teacher", "Мария Иванова", None),
    ("teacher-dmitry", "teacher", "Дмитрий Орлов", None),
    ("teacher-tatiana", "teacher", "Татьяна Смирнова", None),
    ("teacher-elena", "teacher", "Елена Кузнецова", None),
    ("teacher-ann", "teacher", "Ann Lee", None),
    ("teacher-duplicate", "teacher", "Мария Иванова", None),  # intentionally ambiguous
]


SUBGROUPS = {
    # course, grades are inherited from COURSES; membership is canonical school data.
    "grade7-english-a": ("A", None, ("local-student",)),
    "grade7-english-b": ("Б", None, ()),
    "grade8-math-a": ("A", None, ("student-alexey-8",)),
    "grade8-math-b": ("B", None, ("student-sasha-8",)),
    "grade9-math-c": ("C", None, ("student-david-9",)),
    "grade9-oge": (None, "ОГЭ", ("student-alexey-9",)),
    "grade10-english-a": ("A", None, ("student-nickname-10",)),
    "grade10-english-b": ("Б", None, ()),
    "grade11-ege": (None, "ЕГЭ", ("student-maria-11",)),
}
WORK_TITLES = {
    "Математика": (
        "Задачи на проценты и пропорции",
        "Система уравнений: задачи с параметром",
    ),
    "История": ("Сравнить два исторических источника", "Составить хронологию событий"),
    "Русский язык": (
        "Найти грамматические основы предложений",
        "Подготовить аргументы для сочинения",
    ),
    "Английский язык": (
        "Describe a day at school",
        "Read the article and prepare three questions",
    ),
    "Литература": ("Сравнить позиции героев", "Найти примеры авторской иронии"),
}


def _insert_subject_group(db, course_suffix, grade, subject, stream, exam):
    name = "classroom-preview-" + course_suffix
    label = f"{grade} класс · {subject} · " + (exam if exam else f"группа {stream}")
    with db.connection() as conn:
        return db.execute(
            conn,
            """INSERT INTO groups
            (name,group_type,display_name,subject,base_class_name,subject_subgroup,exam_track,canonical)
            VALUES (?,'subject',?,?,?,?,?,TRUE)
            ON CONFLICT(name,group_type) DO UPDATE SET display_name=excluded.display_name
            RETURNING id""",
            (name, label, subject, grade, stream, exam),
        ).fetchone()["id"]


def _insert_group(db, name, display, grade):
    with db.connection() as conn:
        db.execute(
            conn,
            """INSERT INTO groups(name,group_type,display_name,base_class_name,canonical)
            VALUES (?,'class',?,?,TRUE) ON CONFLICT(name,group_type) DO UPDATE SET
            display_name=excluded.display_name,base_class_name=excluded.base_class_name,archived_at=NULL""",
            (name, display, grade),
        )
        return db.execute(
            conn, "SELECT id FROM groups WHERE name=? AND group_type='class'", (name,)
        ).fetchone()["id"]


def _identity(db, source_ref, role, display_name, class_name):
    with db.connection() as conn:
        row = db.execute(
            conn,
            "SELECT id FROM identities WHERE origin='classroom_preview' AND source_ref=?",
            (source_ref,),
        ).fetchone()
        if row:
            db.execute(
                conn,
                "UPDATE identities SET kind=?,display_name=?,class_name=?,status='active' WHERE id=?",
                (role, display_name, class_name, row["id"]),
            )
            return row["id"]
        return db.execute(
            conn,
            """INSERT INTO identities(kind,display_name,class_name,origin,source_ref)
            VALUES (?,?,?,?,?) RETURNING id""",
            (role, display_name, class_name, "classroom_preview", source_ref),
        ).fetchone()["id"]


def _add_membership(db, group_id, identity_id):
    with db.connection() as conn:
        db.execute(
            conn,
            """INSERT INTO memberships(group_id,identity_id,member_role,source,source_ref,active)
            VALUES (?,?,'student','classroom_preview','synthetic',TRUE) ON CONFLICT DO NOTHING""",
            (group_id, identity_id),
        )


def _cleanup_old_catalog(db, keep_ids):
    with db.connection() as conn:
        marks = ",".join("?" for _ in keep_ids)
        old = [
            row["id"]
            for row in db.execute(
                conn,
                f"SELECT id FROM classroom_courses WHERE external_course_id LIKE 'preview-%' AND external_course_id NOT IN ({marks})",
                tuple(keep_ids),
            )
        ]
        if not old:
            return
        ids = ",".join("?" for _ in old)
        work_ids = [
            row["id"]
            for row in db.execute(
                conn,
                f"SELECT id FROM classroom_coursework WHERE course_id IN ({ids})",
                tuple(old),
            )
        ]
        if work_ids:
            work_marks = ",".join("?" for _ in work_ids)
            db.execute(
                conn,
                f"DELETE FROM classroom_student_submissions WHERE coursework_id IN ({work_marks})",
                tuple(work_ids),
            )
            db.execute(
                conn,
                f"DELETE FROM classroom_coursework_materials WHERE coursework_id IN ({work_marks})",
                tuple(work_ids),
            )
        db.execute(
            conn,
            f"DELETE FROM classroom_coursework_materials WHERE course_id IN ({ids})",
            tuple(old),
        )
        db.execute(
            conn,
            f"DELETE FROM classroom_coursework WHERE course_id IN ({ids})",
            tuple(old),
        )
        db.execute(
            conn, f"DELETE FROM classroom_courses WHERE id IN ({ids})", tuple(old)
        )


def seed():
    if local_test_env.PROFILE != "manual":
        raise RuntimeError("The Classroom preview uses the manual SQLite test profile")
    local_test_env.seed_database()
    db = Database(local_test_env.DB_PATH)
    group_ids = {
        str(grade): _insert_group(db, str(grade), f"{grade} класс", str(grade))
        for grade in range(7, 12)
    }
    identities = {
        ref: _identity(db, ref, role, name, grade) for ref, role, name, grade in PEOPLE
    }
    with db.connection() as conn:
        test_student = db.execute(
            conn,
            "SELECT id FROM identities WHERE origin='local_e2e' AND source_ref='local-e2e:student'",
        ).fetchone()["id"]
        test_teacher = db.execute(
            conn,
            "SELECT id FROM identities WHERE origin='local_e2e' AND source_ref='local-e2e:teacher'",
        ).fetchone()["id"]
    for grade, refs in {
        "7": [],
        "8": ["student-alexey-8", "student-sasha-8"],
        "9": ["student-alexey-9", "student-david-9"],
        "10": ["student-nickname-10"],
        "11": ["student-maria-11"],
    }.items():
        for ref in refs:
            _add_membership(db, group_ids[grade], identities[ref])
    _add_membership(db, group_ids["7"], test_student)
    identities["local-student"] = test_student
    subject_groups = {}
    for suffix, _, _, subject, grades, _, _, _ in COURSES:
        if suffix not in SUBGROUPS:
            continue
        stream, exam, served = SUBGROUPS[suffix]
        group_id = _insert_subject_group(db, suffix, grades, subject, stream, exam)
        for ref in served:
            _add_membership(db, group_id, identities[ref])
        subject_groups[suffix] = group_id
    with db.connection() as conn:
        db.execute(
            conn,
            """INSERT INTO teacher_assignments(teacher_identity_id,group_id,subject,active,source,source_ref)
            VALUES (?,?,'Английский язык',TRUE,'classroom_preview','test-teacher-english-a') ON CONFLICT DO NOTHING""",
            (test_teacher, subject_groups["grade7-english-a"]),
        )
    for teacher_ref in (
        "teacher-maria",
        "teacher-dmitry",
        "teacher-tatiana",
        "teacher-elena",
        "teacher-ann",
        "teacher-duplicate",
    ):
        with db.connection() as conn:
            db.execute(
                conn,
                """INSERT INTO teacher_subjects(teacher_identity_id,subject,source,active)
                VALUES (?, 'Демо', 'classroom_preview', TRUE) ON CONFLICT DO NOTHING""",
                (identities[teacher_ref],),
            )
    for ref, subject in (
        ("teacher-maria", "Русский язык"),
        ("teacher-dmitry", "Математика"),
        ("teacher-tatiana", "Математика"),
        ("teacher-elena", "История"),
        ("teacher-ann", "Английский язык"),
        ("teacher-duplicate", "Русский язык"),
    ):
        with db.connection() as conn:
            db.execute(
                conn,
                """INSERT INTO teacher_assignments(teacher_identity_id,group_id,subject,base_class_name,active,source,source_ref)
                VALUES (?,?,?,?,TRUE,'classroom_preview',?) ON CONFLICT DO NOTHING""",
                (identities[ref], group_ids["7"], subject, "7", ref),
            )
    for subject in ("Русский язык", "История", "Английский язык"):
        with db.connection() as conn:
            db.execute(
                conn,
                """INSERT INTO teacher_assignments(teacher_identity_id,group_id,subject,base_class_name,active,source,source_ref)
                VALUES (?,?,?,?,TRUE,'classroom_preview',?) ON CONFLICT DO NOTHING""",
                (test_teacher, group_ids["7"], subject, "7", f"test-teacher-{subject}"),
            )

    keep_ids = [f"preview-{spec[0]}" for spec in COURSES]
    _cleanup_old_catalog(db, keep_ids)
    with db.connection() as conn:
        db.execute(
            conn,
            """UPDATE classroom_google_accounts SET decision='pending',identity_id=NULL,
            previous_identity_id=NULL,confirmed_name=NULL,confirmed_email=NULL,revision=revision+1
            WHERE google_user_id LIKE 'demo-classroom-%' AND is_school_account IS FALSE""",
        )
    now = datetime.now(timezone.utc)
    student_roster = {
        "7": [("demo-classroom-student-local-7", "Тестовый ученик", "student", None)],
        "8": [
            (
                "demo-classroom-student-alexey-8",
                "Alexey Ivanov",
                "student-alexey-8",
                None,
            ),
            (
                "demo-classroom-student-sasha-8",
                "Sasha Smirnov",
                "student-sasha-8",
                None,
            ),
            ("demo-classroom-student-outsider-8", "Riley Taylor", None, None),
        ],
        "9": [
            (
                "demo-classroom-student-alexey-9",
                "Alexey Ivanov",
                "student-alexey-9",
                None,
            ),
            ("demo-classroom-student-david-9", "David Smith", "student-david-9", None),
        ],
        "10": [
            ("demo-classroom-student-nick-10", "m1shka", "student-nickname-10", None)
        ],
        "11": [
            (
                "demo-classroom-student-maria-11",
                "Maria Petrova",
                "student-maria-11",
                None,
            )
        ],
    }
    for index, (
        suffix,
        title,
        section,
        subject,
        grades,
        teachers,
        work_count,
        state,
    ) in enumerate(COURSES):
        course_id = f"preview-{suffix}"
        grade_set = grades.split(",")
        grade = grade_set[0]
        course = {
            "id": course_id,
            "name": title,
            "section": section,
            "courseState": state,
            "alternateLink": f"https://classroom.google.com/c/{course_id}",
            "teacher_names": teachers,
            "student_count": len(student_roster[grade]),
            "roster_checked_at": now.isoformat(),
        }
        row = db.upsert_discovered_classroom_course(
            normalize_course(course), teacher_account=teachers[0]
        )
        revision = row["mapping_revision"]
        if index < 16:
            group_id = subject_groups.get(suffix)
            rule = {
                "kind": "groups" if group_id else "grade",
                "grade_levels": [] if group_id else grade_set,
                "group_ids": [str(group_id)] if group_id else [],
                "exclude_group_ids": [],
            }
            db.update_classroom_course_mapping(
                row["id"],
                enabled=True,
                audience_rule=rule,
                subject=subject,
                expected_revision=revision,
            )
            db.set_classroom_sync_status(row["id"], "synced")
        else:
            current = db.get_classroom_course(row["id"])
            if current["enabled"]:
                db.update_classroom_course_mapping(
                    row["id"],
                    enabled=False,
                    expected_revision=current["mapping_revision"],
                )
        if state == "ARCHIVED":
            continue

        roster = [
            {
                "google_user_id": SCHOOL,
                "display_name": "My Island School",
                "email": SCHOOL,
                "role": "teacher",
                "technical": True,
            }
        ]
        roster.extend(
            {
                "google_user_id": "demo-classroom-teacher-"
                + hashlib.sha256(name.encode()).hexdigest()[:10],
                "display_name": name,
                "given_name": name.split()[0],
                "family_name": name.split()[-1],
                "email": None,
                "role": "teacher",
            }
            for i, name in enumerate(teachers)
        )
        pupils = [pupil for level in grade_set for pupil in student_roster[level]]
        for google_id, name, identity_ref, email in pupils:
            roster.append(
                {
                    "google_user_id": google_id,
                    "display_name": name,
                    "given_name": name.split()[0],
                    "family_name": name.split()[-1],
                    "email": email,
                    "role": "student",
                }
            )
        save_classroom_roster(db, row["id"], roster)

        if index < 16:
            works = []
            for work_index in range(work_count):
                date = now + timedelta(days=(index + work_index - 3))
                work = {
                    "id": f"work-{work_index}",
                    "state": "PUBLISHED",
                    "title": WORK_TITLES.get(
                        subject,
                        ("Подготовить вопросы к уроку", "Проверить себя по теме"),
                    )[(index + work_index) % 2],
                    "description": f"Материал курса «{title}». Сформулируйте решение и отметьте вопросы к занятию.",
                    "creationTime": now.isoformat(),
                    "alternateLink": f"https://classroom.google.com/c/{course_id}/a/{work_index}",
                    "materials": [
                        {
                            "link": {
                                "title": "Памятка к занятию",
                                "url": "https://example.org/classroom-demo/guide",
                            }
                        }
                    ],
                }
                if (index + work_index) % 4:
                    work["dueDate"] = {
                        "year": date.year,
                        "month": date.month,
                        "day": date.day,
                    }
                    work["dueTime"] = {"hours": 15, "minutes": 30}
                if index == 0 and work_index == 0:
                    work["assigneeMode"] = "INDIVIDUAL_STUDENTS"
                    work["individualStudentsOptions"] = {
                        "studentIds": ["private-demo-student"]
                    }
                works.append(work)
            write_snapshot(db, row["id"], works, [])
        if index == 6:
            db.set_classroom_sync_status(
                row["id"], "error", "Временная ошибка учебного источника"
            )

    decisions = [
        ("demo-classroom-student-local-7", "link", test_student),
        (
            "demo-classroom-teacher-"
            + hashlib.sha256("Тестовый преподаватель".encode()).hexdigest()[:10],
            "link",
            test_teacher,
        ),
        ("demo-classroom-student-outsider-8", "external", None),
    ]
    for google_user_id, action, identity_id in decisions:
        with db.connection() as conn:
            account = db.execute(
                conn,
                "SELECT revision FROM classroom_google_accounts WHERE google_user_id=?",
                (google_user_id,),
            ).fetchone()
        if not account:
            continue
        change = {
            "google_user_id": google_user_id,
            "action": action,
            "expected_revision": account["revision"],
        }
        if identity_id is not None:
            change["identity_id"] = identity_id
        apply_decisions(db, [change])


if __name__ == "__main__":
    seed()
