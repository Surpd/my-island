# Integration contract

## Google OAuth

Classroom uses the school co-teacher account `antischool.island@gmail.com`. Connect it from the Classroom card under Settings. An encrypted Classroom credential is separate from the Sheets service account. Classroom reads courses, rosters, coursework and materials. Campus reads the local snapshot using current school access rules.

For an aggregate read-only Classroom check, run `python -m backend.scripts.classroom_access_check` from the workspace with the local school OAuth credential. For local consent with a localhost callback use `python -m backend.scripts.google_oauth_smoke --reauthorize`. For Sheets diagnostics and rollout use [the Sheets service account guide](google-sheets-service-account-rollout.md).

Current journal sync uses the separate 2026/27 grade spreadsheets recorded in the project context. Grade 9 Mathematics is normalized into `journal_sources`, `journal_assessments`, `journal_students`, and `journal_results`; the roster is usable even when `identity_id` is null. Its confirmed canonical instructional groups are A/B/C. Legacy `9-1`/`9-2`/`9-3` source markers normalize to A/B/C in the bounded compatibility path; base class, Classroom course, and exam track remain separate optional mapping fields.

School Directory sources use the shared `school_sources` registry and immutable snapshots/records. Bootstrap stages candidates with source coordinates/evidence before canonical apply. Incremental sync is fingerprint/diff-first; unchanged records bypass semantic work, and conflicting or structurally uncertain records remain unresolved. Groq is the intended semantic provider, with the model selected by configuration after a representative benchmark. Neither Groq nor a Google adapter may create canonical people/groups directly.

## Runtime env checklist

Fill now for local Telegram verification: `DEV_AUTH_ENABLED=true` is safe only with `APP_ENV=development`; `TELEGRAM_BOT_TOKEN` is needed for signed Telegram `initData` tests and stays server-only.

Fill for real Postgres after the migration is approved/applied: `DATABASE_URL`, copied from Supabase’s Connect dialog. The backend uses it server-side via psycopg and does not run migrations on startup.

Hosted deployment also requires correct `CORS_ORIGINS`, `BACKEND_PUBLIC_URL`, and `FRONTEND_PUBLIC_URL`. Apply database migrations before rolling out backend code that queries the new schema.

### Admin self-service Google reconnect

The admin Settings page can start a Google OAuth reconnect. For a hosted deployment, configure these one-time prerequisites before enabling it:

- Add `https://<BACKEND_PUBLIC_URL-host>/api/integrations/google/callback` to the OAuth client's authorized redirect URIs and set the exact same value as `GOOGLE_OAUTH_REDIRECT_URI` in Render.
- Generate one Fernet key with `python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"` and store it as the Render secret `GOOGLE_OAUTH_TOKEN_ENCRYPTION_KEY`. Keep this key stable: it is required to decrypt the token stored in Postgres.
- Set `GOOGLE_OAUTH_ALLOWED_EMAIL` to the exact school Google account and apply migration `032_google_oauth_self_service.sql`.

The callback validates one-time state and school account, checks the permissions for the chosen integration and encrypts the credential on the server. Classroom requires migration 062. See [production OAuth configuration](google-oauth-production-checklist.md) for Google's publishing and consent requirements.
