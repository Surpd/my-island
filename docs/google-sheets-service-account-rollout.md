# Google Sheets Service Account

Production Sheets uses the approved Service Account on the existing Free Render service.
Backend runtime commit is 76eb692ef3da62a85775947127e48ba1b1234b52.
Frontend is published through the existing GPT Sites project as release 150.
The existing user OAuth credential continues to belong to Classroom.
Google Sheets defaults to `oauth` for compatibility. Switching is explicit and has no automatic fallback.

## Exact production targets

- Google Cloud project `my-island-507717`.
- Service account `my-island-sheets@my-island-507717.iam.gserviceaccount.com`.
- Render account `antischool.island@gmail.com`, workspace `tea-dae3dcgu01pc73culo30`, service `srv-daeie9m7bikc739usge0`, https://my-island-api.onrender.com.
- Supabase project `kmrcbewmxeqqxfauiwyy`. Existing database only.
- GPT Sites project `appgprj_6a9d26108af481918318b34094e1d73b`, https://my-island.mitya971108.chatgpt.site.

## Credentials and permissions

Use google-auth[requests]==2.63.1. Read clients request only spreadsheets.readonly.
Export clients request spreadsheets. Service account credentials cannot call Classroom,
Drive or userinfo through this client. Export allowlists, protected source books and
existing preview/readback checks still apply. Only idempotent reads are retried
(4 attempts, delays 1, 2, 4 seconds). Writes retain the existing ambiguous-result
readback behavior and are never blindly replayed.

The key is server-only at `/etc/secrets/google-service-account.json`. Credentials
are cached in process, refreshed under a lock, and recreated after restart.
Restart the backend after rotating the mounted file. No domain-wide delegation is needed.

Source access needs reader permissions for the service account. Export needs editor.
Do not grant project-wide Google Drive access.

| Intended source | URL | Required role |
| --- | --- | --- |
| Журнал 5 класса | https://docs.google.com/spreadsheets/d/18XFQhqvY2AFoKsX462802oNCkMc9Vvqaxosl3fLRiLc/edit | Reader |
| Журнал 6 класса | https://docs.google.com/spreadsheets/d/1I4agtpIiIokYiIrwsrpyiH4tVFMwyr4-DpdM0upcvHg/edit | Reader |
| Журнал 7 класса | https://docs.google.com/spreadsheets/d/15Kp7nXeEVpFxvDgapWCJ6MKgM75jbzePGE_S20QoTdY/edit | Reader |
| Журнал 8 класса | https://docs.google.com/spreadsheets/d/1IbjJQSh-ReldpKuP0o55o8PhixydWS09obSfmHlA--8/edit | Reader |
| Журнал 9 класса | https://docs.google.com/spreadsheets/d/1RaT1O-qNnbc3WnQs2Fhikcu03mPLl6JpatqhqBU5a8I/edit | Reader |
| Журнал 10 класса | https://docs.google.com/spreadsheets/d/1fkljnYY4WHNRVkDeQHIqFeKGLAE4kqh-TT33Wb8TRgk/edit | Reader |
| Журнал 11 класса | https://docs.google.com/spreadsheets/d/1q4zVwRwQObfgvpdg2WntKfdFAnDSW8hn7-2Ar_uutco/edit | Reader |
| Расписание и справочники | https://docs.google.com/spreadsheets/d/1j5dI2VbT0RoW2A5ZkCpMYVdt7cSY4ZjNxQaMWtu--Fo/edit | Reader |
| Согласованная тестовая выгрузка | https://docs.google.com/spreadsheets/d/11VZK05M0QNV3sGny2PLWL3_yiuyuQSVnj-6QtIa5cDQ/edit | Editor |

Actual workbook titles and access must be confirmed by the read-only probe.
These are expected source names, not claims that permissions have been verified.

## Independent admin status

Settings checks Sheets and Classroom using separate requests. An OAuth failure
cannot gate the Sheets check or manual journal refresh. Sheets lists per-book access
and the last successful journal timestamp. Existing journal screens retain their
per-tab errors, stale snapshots and sync-run history.
The check reads metadata only. It does not import or alter school records.
Manual journal refresh uses the existing connected-current-period selection.

After three unsuccessful journal cycles the current managing administrator receives
one Telegram alert. A successful cycle sends one recovery message.
Migration 061 persists failure counts and sent state across restarts. Notifications
serialize with the existing access-control row. Delivery failures leave the incident
pending for a later cycle and never alter the import result.
Messages contain source references and incident state, with no grades or student names.

## Verification so far

Isolated tests cover invalid OAuth independence, read/write scopes, refresh calls,
credential recreation after a process-cache reset, denied source isolation, bounded
read retries, write non-replay and persisted incident/recovery deduplication.
Existing journal, parsing and export/readback regression tests are included.

### Observed production results, 7 December 2026

- Migration 061 was applied transactionally. RLS is enabled, PUBLIC/anon/authenticated
  have no table access, and service_role has SELECT/INSERT/UPDATE without DELETE.
  PostgreSQL CI checks grants, RLS, repeat application and negative-count rejection.
- A repeatable-read logical backup of 12 journal tables was created in the same
  approved database under the private schema release_backup_pr75_20261207.
  This is a rollback snapshot, not an off-site whole-database disaster backup.
  Backup tables have RLS and the schema is inaccessible to API roles.
- Service Account metadata and cell reads succeeded for all seven journal books,
  class/group/exam lists and the school schedule template. The probe passes an
  explicitly invalid/empty user OAuth configuration to the Sheets factory.
- A forced expiration of the in-process credential cache caused a real token grant
  and a successful subsequent read. Reads also succeeded after backend redeploys.
  A natural one-hour token rollover has not been separately observed.
- An operator-triggered run of the existing protected cron route completed 87 of
  92 connected current-period tabs. Classes 5, 6, 7 and 8 completed 11, 12, 11 and
  13 tabs. Classes 9, 10 and 11 completed 17/18, 13/15 and 10/12.
- All 16,675 pre-existing result rows retained their content. Twenty newly observed
  results were imported from sources. The database retains the user OAuth connection.
- Unauthenticated status and probe calls return 401. The temporary deployment
  probe is configured to expire/disable independently of journal cron.

The five existing current-period source failures are distinct from authorization.

| Class | Tab | Existing failure |
| --- | --- | --- |
| 9 | II · Проекты | sheet_missing |
| 10 | История искусства | duplicate_roster_row |
| 10 | Проекты | unsupported_structure |
| 11 | История искусства | duplicate_roster_row |
| 11 | Русский язык | assessment_mapping_conflict |

The registered teacher-directory tab Учителя и группы, its structured variant
Учителя и группы — данные, and the legacy rule tab Структура школы — правила are
absent from the configured workbook. The existing source configuration and school
assignments were preserved. These source references require owner review.

The agreed test-export workbook initially returned HTTP 403 to the Service Account.
The owner then granted Editor permission. A real controlled cell write and readback
succeeded in a dedicated verification tab. This verifies the live credential's
write access and readback transport; the full schedule export pipeline is covered by
integration tests. Real school schedule publication was not exercised.
Verified title: Мой Остров · Расписание школы 2026/27 · тестовый экспорт.
URL https://docs.google.com/spreadsheets/d/11VZK05M0QNV3sGny2PLWL3_yiuyuQSVnj-6QtIa5cDQ/edit#gid=18750061
No Drive permission changes were performed by the agent.

### Next scheduled production cycle

Supabase Cron job 1 started at 2026-12-07 16:00:00 UTC (19:00 Moscow) without an
operator-triggered request. Seven backend runs completed by 16:06:43 UTC.
The cycle again updated 87 of 92 tabs with the same five pre-existing source failures.
This occurred after backend restart with service_account mode and the temporary
diagnostic window disabled.

No original result rows were lost. The first operator-triggered cycle added 20
source results without changing pre-existing row contents. The scheduled cycle added
another 15 source results and updated one earlier score/status from the source.
Its previous value is retained in journal_result_history. Final observed result
count is 16,710. User OAuth credentials remain stored for Classroom.

Temporary probes use only the existing server-to-server journal secret, have fixed
targets, an explicit expiry gate and sanitized responses. The window was closed
after verification. Notifications were tested in isolation; a real persistent
failure/recovery notification was not deliberately induced. Persistent counters
are stored in the production database.

## Deployment procedure for subsequent controlled changes

1. Obtain owner approval for the backend deployment and mode switch.
2. Apply `backend/migrations/061_google_sync_alerts.sql` to the existing approved
   Supabase database using the normal migration process.
3. Deploy the approved PR SHA to the existing Render service with the existing
   OAuth configuration and `GOOGLE_SHEETS_AUTH_MODE=oauth`. Do not replace credentials.
4. On Free Render, use the protected POST /api/admin/google/sheets/probe endpoint.
   Enable only a time-limited GOOGLE_SHEETS_PROBE_UNTIL deployment window, and invoke
   it server-to-server with the existing journal cron secret from Vault. Do not copy
   that secret or the mounted Service Account key into the browser or a report.
   Accepted sources are fixed grades 5–11, school, and the fixed approved test export.
   The export action additionally requires service_account mode. Clear the window
   after verification. No shell, SSH or paid plan is required.

   Where a shell is available, the optional CLI below performs read-only source
   checks without mutating grades, assignments, Drive permissions or publications.

   ```sh
   GOOGLE_SHEETS_AUTH_MODE=service_account GOOGLE_SHEETS_SERVICE_ACCOUNT_FILE=/etc/secrets/google-service-account.json python -m backend.scripts.sheets_access_check
   ```

5. Review every source result and actual title. If a source is denied, the owner
   shares only that workbook with the service account using the role above, then
   reruns the check. The implementation never changes sharing.
6. After approval, set exactly these environment values on the same Render service.

   ```text
   GOOGLE_SHEETS_AUTH_MODE=service_account
   GOOGLE_SHEETS_SERVICE_ACCOUNT_FILE=/etc/secrets/google-service-account.json
   ```

7. Restart/deploy the backend. Verify Sheets and Classroom statuses separately.
   Preserve the OAuth client, encrypted token and encryption key.
8. Build the matching frontend with
   `VITE_API_BASE_URL=https://my-island-api.onrender.com` and publish through the
   existing GPT Sites project after checking its account/project identity.
9. In the approved test workbook only, use the normal export preview/confirmation
   and readback workflow. Record resulting tab/link. Never use a school source as
   an export target or change published school weeks for this check.
10. Validate a manual import of already connected tabs, compare saved counts and
    previous results, then observe the next existing scheduled cron cycle.
    Check a token rollover and restart using the deployed process, with no
    user OAuth invocation. Retain the observed run IDs and aggregate counts.
11. Demonstrate invalid Classroom OAuth only with an isolated token store or test
    fixture. Do not revoke the owner's real OAuth grant to perform this test.
    Simulate a denied workbook in isolation and confirm the last valid snapshot
    remains available.
12. Declare production ready only after the manual and next scheduled runs succeed.

## Rollback

Explicitly set `GOOGLE_SHEETS_AUTH_MODE=oauth` on the same service and restart.
This requires a valid existing user refresh token with the Sheets scopes.
No automatic fallback is performed. Migration 061 is additive and can remain.
If frontend is rolled back, restore its previous saved GPT Sites version.
