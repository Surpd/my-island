-- Classroom catalog is independent of school groups until an administrator confirms a mapping.
ALTER TABLE public.classroom_courses ALTER COLUMN group_id DROP NOT NULL;
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS audience_rule JSONB;
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS subject TEXT;
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS mapping_source TEXT NOT NULL DEFAULT 'suggested';
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS connection_status TEXT NOT NULL DEFAULT 'discovered';
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ;
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS sync_error TEXT;
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS mapping_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE public.classroom_courses ADD COLUMN IF NOT EXISTS external_state TEXT;
ALTER TABLE public.classroom_coursework ADD COLUMN IF NOT EXISTS is_individual BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.google_oauth_pending_states ADD COLUMN IF NOT EXISTS integration_key TEXT NOT NULL DEFAULT 'google';
CREATE TABLE IF NOT EXISTS public.google_classroom_oauth_credentials (
  credential_key TEXT PRIMARY KEY CHECK (credential_key = 'classroom'),
  token_ciphertext TEXT NOT NULL,
  account_email TEXT NOT NULL,
  granted_scopes TEXT NOT NULL DEFAULT '',
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE public.google_classroom_oauth_credentials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.google_classroom_oauth_credentials FROM PUBLIC, anon, authenticated;
