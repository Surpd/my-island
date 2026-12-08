BEGIN;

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
REVOKE ALL ON TABLE public.google_classroom_oauth_credentials FROM PUBLIC, anon, authenticated, service_role;

-- Existing explicit group mappings were administrator-confirmed in the previous schema.
UPDATE public.classroom_courses c
SET enabled = TRUE,
    audience_rule = jsonb_build_object('kind','groups','group_ids',jsonb_build_array(c.group_id::text),'grade_levels','[]'::jsonb,'exclude_group_ids','[]'::jsonb),
    subject = COALESCE(c.subject,g.subject),
    mapping_source = 'manual',
    connection_status = CASE WHEN c.connection_status IN ('access_lost','archived') THEN c.connection_status ELSE 'connected' END,
    external_state = COALESCE(c.external_state,c.raw_source->>'courseState'),
    last_synced_at = NULL
FROM public.groups g
WHERE c.group_id = g.id AND c.audience_rule IS NULL;

COMMIT;
