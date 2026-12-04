-- Schedules the ingest Edge Function with Supabase Cron (pg_cron + pg_net).
-- The shared token is generated inside the database and kept in Vault, so
-- nobody has to copy it anywhere. Safe to re-run.

create extension if not exists pg_cron;
create extension if not exists pg_net;

select vault.create_secret('https://lsvnylafisuvdhhkwgxg.supabase.co', 'hypr_project_url')
where not exists (select 1 from vault.secrets where name = 'hypr_project_url');

select vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hypr_ingest_token')
where not exists (select 1 from vault.secrets where name = 'hypr_ingest_token');

-- Lets the Edge Function (service role only) read the token to check requests.
create or replace function public.hypr_ingest_token()
returns text
language sql
security definer
set search_path = public
as $$ select decrypted_secret from vault.decrypted_secrets where name = 'hypr_ingest_token' $$;

revoke all on function public.hypr_ingest_token() from public, anon, authenticated;
grant execute on function public.hypr_ingest_token() to service_role;

create or replace function public.hypr_invoke_ingest(p_step text)
returns bigint
language sql
security definer
set search_path = public
as $$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'hypr_project_url')
               || '/functions/v1/ingest?step=' || p_step,
    headers := jsonb_build_object(
                 'Content-Type',   'application/json',
                 'x-ingest-token', (select decrypted_secret from vault.decrypted_secrets where name = 'hypr_ingest_token')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 150000
  );
$$;

revoke all on function public.hypr_invoke_ingest(text) from public, anon, authenticated;

-- Offsets keep the steps from overlapping: poll, then classify, then images.
select cron.schedule('hypr-poll',     '*/15 * * * *',     $$ select public.hypr_invoke_ingest('poll') $$);
select cron.schedule('hypr-classify', '3-59/5 * * * *',   $$ select public.hypr_invoke_ingest('classify') $$);
select cron.schedule('hypr-images',   '7-59/15 * * * *',  $$ select public.hypr_invoke_ingest('images') $$);
select cron.schedule('hypr-health',   '*/30 * * * *',     $$ select public.hypr_invoke_ingest('health') $$);

-- Keep pg_net / cron history from growing forever.
select cron.schedule('hypr-cleanup', '17 3 * * *', $$
  delete from public.ingest_runs where started_at < now() - interval '30 days';
  delete from cron.job_run_details where end_time < now() - interval '7 days';
$$);
