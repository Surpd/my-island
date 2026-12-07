BEGIN;
CREATE TABLE IF NOT EXISTS journal_notification_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    daily_summary_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    daily_summary_hour INTEGER NOT NULL DEFAULT 19 CHECK (daily_summary_hour BETWEEN 8 AND 22),
    last_summary_date TEXT
);
CREATE TABLE IF NOT EXISTS journal_notification_cycles (
    cycle_id TEXT PRIMARY KEY,
    report_date TEXT NOT NULL,
    updated INTEGER NOT NULL,
    errors INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS journal_notification_incidents (
    source_key TEXT PRIMARY KEY,
    observed_at TEXT NOT NULL,
    fingerprint TEXT
);
CREATE TABLE IF NOT EXISTS journal_notification_outbox (
    cycle_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    body TEXT NOT NULL,
    links TEXT NOT NULL DEFAULT '[]',
    retry_at BIGINT NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','claimed','sent','uncertain','rejected'))
);
CREATE INDEX IF NOT EXISTS journal_notification_pending
    ON journal_notification_outbox(created_at) WHERE status = 'pending';
ALTER TABLE public.journal_notification_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.journal_notification_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.journal_notification_settings TO service_role;
ALTER TABLE public.journal_notification_cycles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.journal_notification_cycles FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.journal_notification_cycles TO service_role;
ALTER TABLE public.journal_notification_incidents ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.journal_notification_incidents FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.journal_notification_incidents TO service_role;
ALTER TABLE public.journal_notification_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.journal_notification_outbox FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.journal_notification_outbox TO service_role;
COMMIT;
