begin;

alter table public.journal_sources
  add column if not exists sync_mode text not null default 'manual',
  add column if not exists deferred_reason text,
  add column if not exists deferred_at timestamptz,
  add column if not exists deferred_by uuid references public.users(id) on delete set null;

update public.journal_sources
set sync_mode = case
  when excluded_from_journals then 'excluded'
  when auto_sync_enabled then 'auto'
  else 'manual'
end
where sync_mode = 'manual';

alter table public.journal_sources
  drop constraint if exists journal_sources_sync_mode_check;
alter table public.journal_sources
  add constraint journal_sources_sync_mode_check
  check (sync_mode in ('auto','manual','deferred','excluded'));

create table if not exists public.journal_source_sync_history (
  id uuid primary key default extensions.gen_random_uuid(),
  source_id uuid references public.journal_sources(id) on delete set null,
  spreadsheet_id text not null,
  sheet_id text,
  sheet_title text not null,
  run_id uuid references public.journal_sync_runs(id) on delete set null,
  trigger_kind text not null default 'manual' check (trigger_kind in ('manual','scheduled')),
  status text not null,
  error_code text,
  error_details text,
  counts jsonb not null default '{}'::jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz not null default now()
);
create index if not exists journal_source_sync_history_source_idx
  on public.journal_source_sync_history(source_id,finished_at desc);
alter table public.journal_source_sync_history enable row level security;
revoke all on public.journal_source_sync_history from public, anon, authenticated, service_role;
grant select,insert,update on public.journal_source_sync_history to service_role;

commit;
