BEGIN;

CREATE TABLE IF NOT EXISTS public.classroom_google_accounts (
    google_user_id text PRIMARY KEY,
    display_name text NOT NULL DEFAULT '',
    given_name text NOT NULL DEFAULT '',
    family_name text NOT NULL DEFAULT '',
    email text,
    is_school_account boolean NOT NULL DEFAULT false,
    decision text NOT NULL DEFAULT 'pending'
        CHECK (decision IN ('pending','linked','technical','external','inactive','deferred','revoked')),
    identity_id uuid REFERENCES public.identities(id),
    previous_identity_id uuid REFERENCES public.identities(id),
    confirmed_name text,
    confirmed_email text,
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((decision = 'linked') = (identity_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS classroom_google_accounts_identity_idx
    ON public.classroom_google_accounts (identity_id) WHERE identity_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.classroom_google_course_members (
    course_id uuid NOT NULL REFERENCES public.classroom_courses(id) ON DELETE CASCADE,
    google_user_id text NOT NULL REFERENCES public.classroom_google_accounts(google_user_id),
    role text NOT NULL CHECK (role IN ('student','teacher')),
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    active boolean NOT NULL DEFAULT true,
    PRIMARY KEY (course_id, google_user_id, role)
);
CREATE INDEX IF NOT EXISTS classroom_google_course_members_account_idx
    ON public.classroom_google_course_members (google_user_id, active);

-- Participant data is read through the authenticated My Island API only.
ALTER TABLE public.classroom_google_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.classroom_google_course_members ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.classroom_google_accounts, public.classroom_google_course_members
    FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
