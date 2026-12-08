"""Fetch complete paginated Google rosters before replacing local observations."""

from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from backend.services.classroom_feed import object_value


def read_roster(
    client, external_course_id, *, school_google_id=None, school_email=None
):
    members = []
    for resource, role in (("teachers", "teacher"), ("students", "student")):
        fields = f"nextPageToken,{resource}(userId,profile(id,name(fullName,givenName,familyName),emailAddress))"
        params = {"pageSize": "100", "fields": fields}
        page_tokens = set()
        while True:
            response = client.get(
                "https://classroom.googleapis.com/",
                f"v1/courses/{quote(str(external_course_id), safe='')}/{resource}",
                dict(params),
            )
            for entry in response.get(resource, []):
                profile = entry.get("profile") or {}
                google_id = str(entry.get("userId") or profile.get("id") or "").strip()
                if not google_id:
                    raise ValueError(
                        "Classroom roster entry is missing its stable Google user ID"
                    )
                names = profile.get("name") or {}
                email = str(profile.get("emailAddress") or "").strip() or None
                members.append(
                    {
                        "google_user_id": google_id,
                        "role": role,
                        "email": email,
                        "display_name": str(names.get("fullName") or "").strip(),
                        "given_name": str(names.get("givenName") or "").strip(),
                        "family_name": str(names.get("familyName") or "").strip(),
                        "technical": bool(
                            (school_google_id and google_id == school_google_id)
                            or (
                                school_email
                                and email
                                and school_email.casefold() == email.casefold()
                            )
                        ),
                    }
                )
            token = response.get("nextPageToken")
            if not token:
                break
            if token in page_tokens:
                raise ValueError("Classroom roster pagination repeated a page")
            page_tokens.add(token)
            params["pageToken"] = token
    return members


def roster_refresh_due(previous):
    source = object_value(previous)
    if source.get("roster_unavailable") or not source.get("roster_catalog_version"):
        return True
    try:
        timestamp = datetime.fromisoformat(
            str(source["roster_checked_at"]).replace("Z", "+00:00")
        )
        if timestamp.tzinfo is None:
            timestamp = timestamp.replace(tzinfo=timezone.utc)
        return datetime.now(timezone.utc) - timestamp >= timedelta(hours=6)
    except (KeyError, TypeError, ValueError):
        return True
