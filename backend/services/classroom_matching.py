"""Explainable suggestions over canonical school groups. All inputs stay local."""

import re
from collections import defaultdict

from backend.services.schedule_subjects import _ALIASES, subject_label


def normalized(value):
    text = str(value or "").casefold().replace("ё", "е")
    text = re.sub(r"\b20\d\d\s*[-–/]\s*(?:20)?\d\d\b", " ", text)
    return " ".join(re.findall(r"[a-zа-я0-9]+", text))


def _subjects(text, groups):
    words = " " + text + " "
    labels = {subject_label(g.get("subject")) for g in groups if g.get("subject")}
    aliases = {**{normalized(s): s for s in labels}, **_ALIASES}
    return {s for alias, s in aliases.items() if " " + alias + " " in words}


def grade_of(group):
    match = re.search(r"(?<!\d)(1[01]|[1-9])(?!\d)", str(group.get("base_class_name") or group["name"]))
    return match.group(1) if match else ""


def marker(value):
    # School groups include both Russian labels and Latin A/B/C streams.
    return normalized(value).translate(str.maketrans({"а": "a", "в": "b", "с": "c"}))


def suggest_audience(course, groups, history=None):
    text = normalized(" ".join(str(course.get(k) or "") for k in ("title", "section", "description")))
    title = normalized(course.get("title"))
    labels = _subjects(text, groups)
    subject = next(iter(labels)) if len(labels) == 1 else ""
    grades = set(re.findall(r"(?<!\d)(1[01]|[1-9])(?!\d)", text))
    stream = re.search(r"(?<!\d)(?:1[01]|[1-9])\s*([a-zа-я])(?![a-zа-я])", text)
    stream = marker(stream.group(1)) if stream else ""
    track = next((t for t in ("егэ", "огэ", "профиль") if t in text.split()), "")
    roster = set(map(str, course.get("matched_student_ids") or []))
    teachers = set(map(str, course.get("matched_teacher_ids") or []))
    size = course.get("student_count")
    options = []

    def add(score, rule, reasons, certain=True):
        options.append((score, rule, reasons, certain))

    prior = (history or {}).get(title)
    if prior and len(prior) == 1:
        prior_rule, prior_subject = next(iter(prior.values()))
        if not subject or subject == prior_subject:
            add(140, prior_rule, ["Совпало ранее подтверждённое название курса"], bool(prior_subject))
            subject = subject or prior_subject
    base_grades = defaultdict(list)
    for g in groups:
        gid = str(g["id"])
        grade = grade_of(g)
        if grades and grade and grade not in grades:
            continue
        name = normalized(g.get("display_name") or g["name"])
        gsub = subject_label(g.get("subject"))
        group_marker = marker(g.get("subject_subgroup"))
        base = g["group_type"] == "class" and not gsub and not group_marker
        if base:
            base_grades[grade].append(gid)
        exact = bool(name and name == title)
        subject_hit = bool(subject and gsub == subject)
        if subject and gsub and not subject_hit:
            continue
        if track and track not in normalized(str(g.get("exam_track") or "") + " " + name):
            continue
        if not track and g.get("exam_track") and not exact:
            continue
        grade_hit = bool(grade and grade in grades)
        member_ids = g.get("members", set())
        same_roster = bool(roster and size == len(roster) and member_ids == roster)
        same_teacher = bool(subject and teachers & g.get("teacher_ids_by_subject", {}).get(subject, set()))
        stream_hit = bool(
            stream
            and (
                group_marker == stream
                or (base and re.search(r"\d\s*" + re.escape(stream) + r"\b", marker(name)))
            )
        )
        if stream and group_marker and not stream_hit:
            continue
        reasons = []
        score = 0
        for match, weight, reason in (
            (exact, 85, "Совпало название группы"),
            (subject_hit, 30, "Совпал предмет"),
            (grade_hit, 24, "Совпала параллель"),
            (stream_hit, 42, "Совпало обозначение группы"),
            (same_teacher, 18, "Совпало назначение преподавателя"),
            (same_roster, 60, "Полностью совпал состав"),
            (bool(track), 30, "Совпало экзаменационное или профильное направление"),
        ):
            if match:
                score += weight
                reasons.append(reason)
        if base and grade_hit and subject and not stream:
            score += 12
        if not score:
            continue
        certain = exact or same_roster or subject_hit and (stream_hit or track or same_teacher)
        if size is not None and member_ids and (size != len(member_ids) or roster - member_ids):
            certain = False
            reasons.append("Составы требуют проверки")
        add(score, {"kind": "base_class" if base else "groups", "group_ids": [gid]}, reasons, certain)
    if subject and len(grades) == 1 and not stream and not track:
        grade = next(iter(grades))
        if base_grades[grade]:
            has_split = any(
                grade_of(g) == grade
                and subject_label(g.get("subject")) == subject
                and g.get("subject_subgroup")
                for g in groups
            )
            rule = (
                {"kind": "grade", "grade_levels": [grade]}
                if len(base_grades[grade]) > 1
                else {"kind": "base_class", "group_ids": base_grades[grade]}
            )
            add(72, rule, [f"Указаны предмет и {grade} класс без деления на группы"], not has_split)
    if not options:
        return None
    options.sort(key=lambda hit: -hit[0])
    score, rule, reasons, certain = options[0]
    competing = any(other != rule and score - weight < 14 for weight, other, _, _ in options[1:])
    # Names and prior decisions only propose. Conflicting roster evidence always
    # requires individual review, even for an otherwise unique suggestion.
    if rule.get("group_ids") and size is not None:
        expected = set().union(
            *(g.get("members", set()) for g in groups if str(g["id"]) in rule["group_ids"])
        )
        if size != len(expected) or bool(roster - expected):
            certain = False
            if "Составы требуют проверки" not in reasons:
                reasons = [*reasons, "Составы требуют проверки"]
    high = bool(certain and not competing and len(labels) <= 1 and subject)
    return {
        "confidence": "high" if high else "needs_review",
        "needs_review": not high,
        "subject": subject,
        "audience": rule,
        "reasons": reasons,
        "reason": " · ".join(reasons),
    }
