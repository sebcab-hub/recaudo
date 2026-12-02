-- =====================================================================
--  RECAUDO · Migración 004: reloj del recordatorio diario
--  Cada 15 minutos llama a la función "recordatorios".
--  Correr DESPUÉS de publicar la Edge Function "recordatorios".
-- =====================================================================
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule(jobid) from cron.job where jobname = 'recaudo-recordatorios';
select cron.schedule(
  'recaudo-recordatorios',
  '*/15 * * * *',
  $$ select net.http_post(
       url     := 'https://dsxfwleqdtiujbolyqcf.supabase.co/functions/v1/recordatorios',
       headers := '{"Content-Type": "application/json"}'::jsonb,
       body    := '{}'::jsonb
     ) $$
);

select jobname, schedule, active from cron.job where jobname = 'recaudo-recordatorios';
