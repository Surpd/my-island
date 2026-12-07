-- Optional release step: apply only after OAuth is connected and a mapped
-- course is enabled. Requires the existing Vault secret and pg_cron/pg_net.
begin;
create extension if not exists pg_cron;
create extension if not exists pg_net;
do $$
begin
  if not exists (select 1 from vault.decrypted_secrets where name = 'my_island_journal_cron_secret') then
    raise exception 'Journal Cron secret is not provisioned';
  end if;
  if not exists (select 1 from public.classroom_courses where enabled is true) then
    raise exception 'No Classroom courses are enabled for synchronization';
  end if;
end $$;
select cron.schedule('my-island-classroom-half-hourly', '0,30 5-19 * * *', $job$
  select net.http_post(
    url := 'https://my-island-api.onrender.com/api/admin/classroom/cron',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Journal-Cron-Secret', (select decrypted_secret from vault.decrypted_secrets where name = 'my_island_journal_cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
$job$);
commit;
