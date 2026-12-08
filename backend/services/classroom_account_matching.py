"""Deterministic, local-only proposals for Classroom accounts to school identities.

This module never links accounts or grants access. Callers must persist only an
administrator-confirmed match. Audience evidence is useful only when the
course's audience was independently confirmed by an administrator.
"""

from __future__ import annotations

import re
import unicodedata
from collections import Counter, defaultdict
from typing import Any


_TECHNICAL_EMAILS = {"antischool.island@gmail.com"}
_ROLE_GROUPS = {
    "student": "student",
    "students": "student",
    "learner": "student",
    "pupil": "student",
    "ученик": "student",
    "ученица": "student",
    "школьник": "student",
    "школьница": "student",
    "teacher": "teacher",
    "teachers": "teacher",
    "instructor": "teacher",
    "преподаватель": "teacher",
    "учитель": "teacher",
    "учительница": "teacher",
}
_TRANSLIT = str.maketrans(
    {
        "а": "a",
        "б": "b",
        "в": "v",
        "г": "g",
        "д": "d",
        "е": "e",
        "ё": "e",
        "ж": "zh",
        "з": "z",
        "и": "i",
        "й": "i",
        "к": "k",
        "л": "l",
        "м": "m",
        "н": "n",
        "о": "o",
        "п": "p",
        "р": "r",
        "с": "s",
        "т": "t",
        "у": "u",
        "ф": "f",
        "х": "kh",
        "ц": "ts",
        "ч": "ch",
        "ш": "sh",
        "щ": "shch",
        "ъ": "",
        "ы": "y",
        "ь": "",
        "э": "e",
        "ю": "yu",
        "я": "ya",
    }
)


def _name_forms(value: Any) -> set[tuple[str, ...]]:
    """Return order-independent token forms in Cyrillic and Latin transliteration."""
    text = unicodedata.normalize("NFKC", str(value or "")).casefold().replace("ё", "е")
    tokens = re.findall(r"[^\W\d_]+", text, flags=re.UNICODE)
    if not tokens:
        return set()
    forms = {tuple(sorted(tokens))}
    transliterated = " ".join(tokens).translate(_TRANSLIT)
    latin = re.findall(r"[a-z]+", transliterated)
    if latin:
        forms.add(tuple(sorted(latin)))
    return forms


# This small map supplies weak evidence only when the surname also matches.
_SHORT_NAMES = {
    "саша": ("александр", "александра"),
    "женя": ("евгений", "евгения"),
    "миша": ("михаил",),
    "маша": ("мария",),
    "катя": ("екатерина",),
    "лиза": ("елизавета",),
    "настя": ("анастасия",),
    "ваня": ("иван",),
    "петя": ("петр",),
    "вова": ("владимир",),
    "дима": ("дмитрий",),
    "лена": ("елена",),
    "таня": ("татьяна",),
    "соня": ("софия", "софья"),
    "оля": ("ольга",),
    "сережа": ("сергей",),
    "леша": ("алексей",),
}
_SHORT_NAMES.update(
    {
        key.translate(_TRANSLIT): tuple(name.translate(_TRANSLIT) for name in values)
        for key, values in tuple(_SHORT_NAMES.items())
    }
)


def _short_forms(names):
    return {
        tuple(sorted((full, family)))
        for name in names
        if len(name) == 2
        for short, family in (name, name[::-1])
        for full in _SHORT_NAMES.get(short, ())
    }


def _trusted_values(value: Any) -> set[str]:
    """Read confirmed external identifiers; plain strings are not trusted."""
    if isinstance(value, dict):
        value = [value]
    if not isinstance(value, (list, tuple, set)):
        return set()
    result = set()
    for entry in value:
        if isinstance(entry, dict):
            trusted = entry.get("verified") is True
            raw = entry.get("value") or entry.get("email") or entry.get("alias")
        else:
            # Canonical aliases/emails must carry explicit confirmation metadata.
            continue
        normalized = str(raw or "").strip().casefold()
        if trusted and normalized:
            result.add(normalized)
    return result


def _roles(values: Any) -> set[str]:
    if isinstance(values, str):
        values = [values]
    return {
        _ROLE_GROUPS[str(item).strip().casefold()]
        for item in (values or [])
        if str(item).strip().casefold() in _ROLE_GROUPS
    }


def _account_course_roles(account: dict[str, Any], course_id: str) -> set[str]:
    by_course = account.get("course_roles")
    if isinstance(by_course, dict) and course_id in by_course:
        return _roles(by_course[course_id])
    return _roles(account.get("roles"))


def _independent_audiences(
    audiences: list[dict[str, Any]],
) -> dict[str, dict[str, set[str]]]:
    result: dict[str, dict[str, set[str]]] = defaultdict(
        lambda: {"student": set(), "teacher": set()}
    )
    for audience in audiences or []:
        course_id = str(audience.get("course_id") or "")
        if not course_id or audience.get("confirmed", True) is not True:
            continue
        # If role-specific sets are supplied, never use a mixed audience as
        # evidence for a participant whose role differs.
        if "student_ids" in audience or "teacher_ids" in audience:
            result[course_id]["student"].update(
                map(str, audience.get("student_ids") or [])
            )
            result[course_id]["teacher"].update(
                map(str, audience.get("teacher_ids") or [])
            )
        else:
            ids = set(map(str, audience.get("identity_ids") or []))
            roles = _roles(audience.get("roles"))
            for role in roles or {"student", "teacher"}:
                result[course_id][role].update(ids)
    return result


class MatchDirectory:
    """Request-local lookup of people who share at least one piece of evidence."""

    def __init__(self, people):
        self.people = {}
        self.names = defaultdict(set)
        self.alias_names = defaultdict(set)
        self.emails = defaultdict(set)
        self.aliases = defaultdict(set)
        for person in people:
            key = str(person.get("identity_id") or "")
            if not key:
                continue
            self.people[key] = person
            for name in _name_forms(person.get("display_name")):
                self.names[name].add(key)
            for alias in _trusted_values(person.get("aliases")):
                self.aliases[alias].add(key)
                for name in _name_forms(alias):
                    self.alias_names[name].add(key)
            for email in _trusted_values(person.get("emails")):
                self.emails[email].add(key)

    def relevant(self, names, short_names, emails, aliases, eligible_courses):
        wanted = set()
        for terms, index in (
            (names | short_names, self.names),
            (names, self.alias_names),
            (emails, self.emails),
            (aliases, self.aliases),
        ):
            for term in terms:
                wanted.update(index.get(term, ()))
        attended = Counter(
            identity for eligible in eligible_courses for identity in eligible
        )
        wanted.update(identity for identity, count in attended.items() if count >= 2)
        return (self.people[key] for key in wanted if key in self.people)


def is_integration_account(email, observed=False):
    return bool(observed or str(email or "").strip().casefold() in _TECHNICAL_EMAILS)


def propose_account_matches(
    account: dict[str, Any],
    people: list[dict[str, Any]] | MatchDirectory,
    audiences: list[dict[str, Any]],
) -> dict[str, Any]:
    """Return explainable candidates without changing accounts, profiles, or access.

    people.aliases and people.emails contain records shaped as
    {"value": str, "verified": True}; unverified and legacy bare strings are
    deliberately ignored. A provider-supplied account.email is matched only
    against those confirmed canonical values. account.course_ids and optional
    course_roles identify independent course contexts in audiences.
    """
    email = str(account.get("email") or "").strip().casefold()
    if is_integration_account(email, account.get("technical")):
        return {
            "status": "unknown",
            "classification": "technical",
            "candidates": [],
            "reasons": ["Технический аккаунт Classroom"],
        }

    names = set()
    names.update(_name_forms(account.get("display_name")))
    names.update(
        _name_forms(
            " ".join(str(account.get(k) or "") for k in ("given_name", "family_name"))
        )
    )
    short_names = _short_forms(names)
    account_roles = _roles(account.get("roles"))
    account_emails = {email} if email else set()
    account_emails.update(_trusted_values(account.get("emails")))
    account_aliases = _trusted_values(account.get("aliases"))
    courses = set(map(str, account.get("course_ids") or []))
    confirmed_audiences = _independent_audiences(audiences)
    eligible_by_course = {}
    for course_id in sorted(courses):
        roles = _account_course_roles(account, course_id) or account_roles
        scope = confirmed_audiences.get(course_id, {})
        eligible_by_course[course_id] = set().union(
            *(scope.get(role, set()) for role in roles)
        )
    directory = people if isinstance(people, MatchDirectory) else MatchDirectory(people)
    evidence: dict[str, dict[str, Any]] = {}
    incompatible_name_hits = []

    for person in directory.relevant(
        names, short_names, account_emails, account_aliases, eligible_by_course.values()
    ):
        identity_id = str(person.get("identity_id") or "")
        if not identity_id:
            continue
        person_roles = _roles(person.get("roles"))
        if account_roles and person_roles and account_roles.isdisjoint(person_roles):
            if names.intersection(_name_forms(person.get("display_name"))):
                incompatible_name_hits.append(identity_id)
            continue
        current = evidence.setdefault(
            identity_id,
            {
                "identity_id": identity_id,
                "display_name": str(person.get("display_name") or ""),
                "score": 0,
                "reasons": [],
                "_anchors": set(),
                "_name_exact": False,
                "_course_ids": set(),
                "_contradicted_courses": set(),
            },
        )
        person_emails = _trusted_values(person.get("emails"))
        person_aliases = _trusted_values(person.get("aliases"))
        if account_emails.intersection(person_emails):
            current["_anchors"].add("email")
            current["reasons"].append(
                {
                    "code": "verified_email",
                    "label": "Совпал подтверждённый email",
                    "source": "confirmed_account_email",
                }
            )
        if account_aliases.intersection(person_aliases):
            current["_anchors"].add("alias")
            current["reasons"].append(
                {
                    "code": "verified_alias",
                    "label": "Совпал ранее подтверждённый псевдоним",
                    "source": "confirmed_account_alias",
                }
            )
        person_names = _name_forms(person.get("display_name"))
        if names and names.intersection(person_names):
            current["_name_exact"] = True
            current["reasons"].append(
                {
                    "code": "full_name",
                    "label": "Совпало полное имя после нормализации",
                    "source": "provider_display_name",
                }
            )
        short_match = bool(short_names.intersection(person_names))
        if short_match and not current["_name_exact"]:
            current["reasons"].append(
                {
                    "code": "short_name",
                    "label": "Совпали фамилия и короткая форма имени",
                    "source": "provider_display_name",
                }
            )
        for alias in person.get("aliases") or []:
            if (
                isinstance(alias, dict)
                and alias.get("verified") is True
                and names.intersection(_name_forms(alias.get("value")))
            ):
                current["_anchors"].add("alias")
                current["reasons"].append(
                    {
                        "code": "verified_alias",
                        "label": "Совпал подтверждённый вариант имени",
                        "source": "confirmed_identity_alias",
                    }
                )
        for course_id, eligible in eligible_by_course.items():
            if identity_id in eligible:
                current["_course_ids"].add(course_id)
            elif (
                confirmed_audiences.get(course_id, {}).get("student")
                and "student" in person_roles
                and "student" in (_account_course_roles(account, course_id) or account_roles)
            ):
                # A Classroom teacher may be present for administrative duties.
                current["_contradicted_courses"].add(course_id)
        # Names alone are deliberately weaker than a confirmed external anchor.
        current["score"] = (100 if current["_anchors"] else 0) + (
            55 if current["_name_exact"] else 30 if short_match else 0
        )
        if current["_course_ids"]:
            current["score"] += min(30, 15 * len(current["_course_ids"]))
            current["reasons"].append(
                {
                    "code": "confirmed_course_intersection",
                    "label": "Пересеклись с подтверждённым составом курса",
                    "source": "admin_confirmed_course_audience",
                    "course_ids": sorted(current["_course_ids"]),
                }
            )
        if current["_contradicted_courses"]:
            current["score"] -= 25 * len(current["_contradicted_courses"])
            current["reasons"].append(
                {
                    "code": "course_audience_mismatch",
                    "label": "Профиль не входит в подтверждённую аудиторию курса",
                    "source": "admin_confirmed_course_audience",
                    "course_ids": sorted(current["_contradicted_courses"]),
                }
            )
        if (
            not current["_anchors"]
            and not current["_name_exact"]
            and not short_match
            and not current["_course_ids"]
        ):
            evidence.pop(identity_id, None)

    strong_by_identity = {
        identity_id: candidate["_anchors"]
        for identity_id, candidate in evidence.items()
        if candidate["_anchors"]
    }
    if len(strong_by_identity) > 1:
        status = "conflict"
        evidence = {
            identity_id: candidate
            for identity_id, candidate in evidence.items()
            if candidate["_anchors"]
        }
    elif len(strong_by_identity) == 1:
        anchored = evidence[next(iter(strong_by_identity))]
        status = "conflict" if anchored["_contradicted_courses"] else "reliable"
        evidence = {
            identity_id: candidate
            for identity_id, candidate in evidence.items()
            if candidate["_anchors"]
        }
    else:
        # One course audience narrows the candidates. An exact name alone
        # needs two independently confirmed course contexts to be reliable.
        eligible = {
            identity_id: candidate
            for identity_id, candidate in evidence.items()
            if not candidate["_contradicted_courses"]
        }
        exact_before_filter = sum(
            candidate["_name_exact"] for candidate in evidence.values()
        )
        contradicted_name = any(
            candidate["_name_exact"] and candidate["_contradicted_courses"]
            for candidate in evidence.values()
        )
        if eligible:
            evidence = eligible
        elif not contradicted_name:
            evidence = {}
        else:
            evidence = {
                key: candidate
                for key, candidate in evidence.items()
                if candidate["_name_exact"]
            }
        exact_name_people = [
            candidate for candidate in evidence.values() if candidate["_name_exact"]
        ]
        if not eligible and contradicted_name:
            status = "conflict"
        elif (
            exact_before_filter == 1
            and len(exact_name_people) == 1
            and len(exact_name_people[0]["_course_ids"]) >= 2
        ):
            status = "reliable"
        elif len(evidence) > 1:
            status = "ambiguous"
        elif len(evidence) == 1:
            status = "probable"
        else:
            status = "unknown"

    candidates = []
    for candidate in sorted(
        evidence.values(),
        key=lambda item: (
            -item["score"],
            item["display_name"].casefold(),
            item["identity_id"],
        ),
    ):
        candidate["reasons"] = _dedupe_reasons(candidate["reasons"])
        candidate.pop("_anchors", None)
        candidate.pop("_name_exact", None)
        candidate.pop("_contradicted_courses", None)
        course_ids = candidate.pop("_course_ids")
        if course_ids:
            candidate["matched_course_ids"] = sorted(course_ids)
        candidates.append(candidate)
    classification = (
        "school_person"
        if candidates
        else ("role_conflict" if incompatible_name_hits else "unmatched")
    )
    reasons = []
    if status == "probable" and candidates:
        lead = candidates[0]
        if len(lead.get("matched_course_ids", ())) == 1 and any(
            reason["code"] == "full_name" for reason in lead["reasons"]
        ):
            reasons.append("ФИО и аудитория одного курса совпали. Подтвердите личность вручную.")
        else:
            reasons.append("Кандидат требует проверки администратора")
    elif status == "ambiguous":
        reasons.append("Есть несколько подходящих школьных профилей")
    elif status == "conflict":
        reasons.append(
            "Сведения об аккаунте противоречат подтверждённым связям или составам"
        )
    elif status == "unknown":
        reasons.append("Достаточных оснований для предложения нет")
    return {
        "status": status,
        "classification": classification,
        "candidates": candidates,
        "reasons": reasons,
    }


def _dedupe_reasons(reasons: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seen = set()
    result = []
    for reason in reasons:
        key = (
            reason.get("code"),
            reason.get("source"),
            tuple(reason.get("course_ids") or []),
        )
        if key not in seen:
            seen.add(key)
            result.append(reason)
    return result
