"""Read-only school Classroom probe. Outputs counts, never course or roster data."""

import argparse
import json
from pathlib import Path

from dotenv import dotenv_values

from backend.services.classroom_roster import read_roster
from backend.services.google_contract import (
    GoogleIntegrationConfig,
    missing_classroom_read_scopes,
)
from backend.services.google_live import (
    GoogleLiveClient,
    GoogleLiveError,
    GoogleTokenStore,
)


def check(config, expected_email, token, *, requested_course=None):
    if not token:
        raise GoogleLiveError("No existing Classroom credential")

    # Keep refresh responses in process memory for this read-only check.
    class MemoryTokenStore:
        def save(self, _token):
            pass

    client = GoogleLiveClient(config, token, MemoryTokenStore())
    profile = client.userinfo()
    if (
        profile.get("email_verified") is not True
        or str(profile.get("email", "")).casefold() != expected_email.casefold()
    ):
        raise GoogleLiveError("School identity could not be verified")
    courses = client.classroom_courses_for_teacher()
    report = {
        "active_teacher_courses": len(courses),
        "sampled_courses": 0,
        "coursework": 0,
        "standalone_materials": 0,
    }
    selected = next(
        (
            course
            for course in courses
            if not requested_course or str(course["id"]) == requested_course
        ),
        None,
    )
    if requested_course and selected is None:
        raise GoogleLiveError(
            "Pilot course is not available to the verified school account"
        )
    if selected:
        course_id = str(selected["id"])
        granted = set(str(client.token.get("scope") or "").split())
        report.update(
            sampled_courses=1,
            coursework=len(client.coursework(course_id)),
            standalone_materials=len(client.coursework_materials(course_id)),
            missing_classroom_scopes=len(missing_classroom_read_scopes(granted)),
        )
        if "https://www.googleapis.com/auth/classroom.rosters.readonly" in granted:
            me = client.get(
                "https://classroom.googleapis.com/",
                "v1/userProfiles/me",
                {"fields": "id"},
            )
            school_id = str(me.get("id") or "")
            if not school_id:
                raise GoogleLiveError("School Classroom profile could not be verified")
            roster = read_roster(
                client,
                course_id,
                school_google_id=school_id,
                school_email=expected_email,
            )
            report.update(
                roster_read=True,
                students=sum(item["role"] == "student" for item in roster),
                teachers=sum(
                    item["role"] == "teacher" and not item["technical"]
                    for item in roster
                ),
                roster_emails_available=any(item["email"] for item in roster),
            )
        else:
            report["roster_read"] = False
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, default=Path.cwd())
    parser.add_argument(
        "--legacy-token",
        action="store_true",
        help="Probe an existing pre-migration local token",
    )
    parser.add_argument(
        "--course-id", help="Optional exact pilot course ID; this is never printed"
    )
    args = parser.parse_args()
    identity = json.loads(
        (args.workspace / ".project-identity.json").read_text(encoding="utf-8")
    )
    target = identity["approvedExternalTargets"]["googleCloudOAuth"]
    env = dotenv_values(args.workspace / ".env")
    if identity["projectId"] != "my-island-school" or target[
        "oauthClientId"
    ] != env.get("GOOGLE_OAUTH_CLIENT_ID"):
        raise GoogleLiveError("OAuth client does not match My Island")
    config = GoogleIntegrationConfig(
        None, None, target["oauthClientId"], env.get("GOOGLE_OAUTH_CLIENT_SECRET"), None
    )
    token = GoogleTokenStore(
        args.workspace / "data/google-oauth-token.json",
        credential_key="primary" if args.legacy_token else "classroom",
    ).load()
    print(
        json.dumps(
            check(
                config,
                target["ownerAccountEmail"],
                token,
                requested_course=args.course_id,
            )
        )
    )


if __name__ == "__main__":
    try:
        main()
    except GoogleLiveError as exc:
        raise SystemExit(str(exc)) from None
