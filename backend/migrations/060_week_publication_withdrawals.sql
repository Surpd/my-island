begin;

alter table public.schedule_publication_heads
    add column if not exists withdrawn boolean not null default false;

create table if not exists public.schedule_week_publication_withdrawals (
    scope_key text not null references public.schedule_publication_heads(scope_key),
    revision bigint not null check (revision > 0),
    source_head_revision bigint not null check (source_head_revision >= 0),
    source_publication_id text references public.schedule_constructor_publications(id),
    effective_week_id text not null,
    version_id text not null,
    actor_user_id text not null,
    withdrawn_at text not null,
    reason text not null,
    primary key (scope_key, revision)
);

alter table public.schedule_week_publication_withdrawals enable row level security;
revoke all on public.schedule_week_publication_withdrawals from anon, authenticated;
grant select, insert on public.schedule_week_publication_withdrawals to service_role;

commit;
