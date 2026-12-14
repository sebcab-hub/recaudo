-- =====================================================================
--  RECAUDO · Migración 006: Depreciación del vehículo (fondo de ahorro)
--  Cada mes el conductor decide si aparta un % de lo que ingresó.
--  Se puede correr más de una vez sin problema.
-- =====================================================================

create table if not exists public.depreciacion (
  user_id     uuid not null default auth.uid() references public.perfiles(id) on delete cascade,
  mes         date not null check (extract(day from mes) = 1),      -- primer día del mes
  ingresos    numeric(12,2) not null default 0 check (ingresos >= 0), -- lo que ingresó ese mes (sin gastos)
  porcentaje  numeric(5,2)  not null default 10 check (porcentaje >= 0 and porcentaje <= 100),
  monto       numeric(12,2) not null default 0 check (monto >= 0),
  aporto      boolean not null,
  decidido    timestamptz not null default now(),
  actualizado timestamptz not null default now(),
  primary key (user_id, mes)
);
create index if not exists depreciacion_user_act on public.depreciacion (user_id, actualizado);

-- % sugerido (editable por el conductor)
alter table public.ajustes add column if not exists dep_porcentaje numeric(5,2) not null default 10;
alter table public.ajustes drop constraint if exists ajustes_dep_porcentaje_check;
alter table public.ajustes add constraint ajustes_dep_porcentaje_check check (dep_porcentaje >= 1 and dep_porcentaje <= 50);

alter table public.depreciacion enable row level security;
drop policy if exists depreciacion_leer on public.depreciacion;
create policy depreciacion_leer on public.depreciacion for select using (user_id = auth.uid());
drop policy if exists depreciacion_alta on public.depreciacion;
create policy depreciacion_alta on public.depreciacion for insert with check (user_id = auth.uid() and public.tiene_acceso());
drop policy if exists depreciacion_cambio on public.depreciacion;
create policy depreciacion_cambio on public.depreciacion for update using (user_id = auth.uid() and public.tiene_acceso()) with check (user_id = auth.uid());
drop policy if exists depreciacion_baja on public.depreciacion;
create policy depreciacion_baja on public.depreciacion for delete using (user_id = auth.uid() and public.tiene_acceso());

grant select, insert, update, delete on public.depreciacion to authenticated;
grant all on public.depreciacion to service_role;

drop trigger if exists marcar_actualizado on public.depreciacion;
create trigger marcar_actualizado before insert or update on public.depreciacion
  for each row execute function public.marcar_actualizado();

-- borrar: queda registrado para la sincronización (la clave es el mes)
create or replace function public.registrar_eliminado() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.eliminados (user_id, tabla, clave)
  values (old.user_id, tg_table_name, coalesce(to_jsonb(old)->>'id', to_jsonb(old)->>'fecha', to_jsonb(old)->>'mes'));
  delete from public.eliminados where user_id = old.user_id and momento < now() - interval '120 days';
  return old;
end $$;
drop trigger if exists registrar_eliminado on public.depreciacion;
create trigger registrar_eliminado after delete on public.depreciacion
  for each row execute function public.registrar_eliminado();

select 'Migración 006 OK' as resultado;
