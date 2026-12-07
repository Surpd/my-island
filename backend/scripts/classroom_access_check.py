"""Read-only school Classroom probe. Outputs counts, never course or roster data."""

import argparse
import json
from pathlib import Path

from dotenv import dotenv_values

from backend.services.google_contract import GoogleIntegrationConfig
from backend.services.google_live import GoogleLiveClient, GoogleLiveError, GoogleTokenStore


def check(config, expected_email, token):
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
    if courses:
        course_id = str(courses[0]["id"])
        report.update(
            sampled_courses=1,
            coursework=len(client.coursework(course_id)),
            standalone_materials=len(client.coursework_materials(course_id)),
        )
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workspace", type=Path, default=Path.cwd())
    parser.add_argument(
        "--legacy-token", action="store_true", help="Probe an existing pre-migration local token"
    )
    args = parser.parse_args()
    identity = json.loads((args.workspace / ".project-identity.json").read_text(encoding="utf-8"))
    target = identity["approvedExternalTargets"]["googleCloudOAuth"]
    env = dotenv_values(args.workspace / ".env")
    if identity["projectId"] != "my-island-school" or target["oauthClientId"] != env.get(
        "GOOGLE_OAUTH_CLIENT_ID"
    ):
        raise GoogleLiveError("OAuth client does not match My Island")
    config = GoogleIntegrationConfig(
        None, None, target["oauthClientId"], env.get("GOOGLE_OAUTH_CLIENT_SECRET"), None
    )
    token = GoogleTokenStore(
        args.workspace / "data/google-oauth-token.json",
        credential_key="primary" if args.legacy_token else "classroom",
    ).load()
    print(json.dumps(check(config, target["ownerAccountEmail"], token)))


if __name__ == "__main__":
    try:
        main()
    except GoogleLiveError as exc:
        raise SystemExit(str(exc)) from None
