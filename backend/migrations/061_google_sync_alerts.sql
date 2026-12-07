begin;

create table if not exists public.google_sync_alerts (
  source_key text primary key,
  failures integer not null default 0 check (failures >= 0),
  notified boolean not null default false
);
alter table public.google_sync_alerts enable row level security;
revoke all on public.google_sync_alerts from public, anon, authenticated, service_role;
grant select, insert, update on public.google_sync_alerts to service_role;

commit;
