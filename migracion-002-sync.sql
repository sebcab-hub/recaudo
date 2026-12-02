-- =====================================================================
--  RECAUDO · Migración 002: sincronización incremental
--  La app descarga solo lo que cambió desde la última vez.
--  Se puede correr más de una vez sin problema.
-- =====================================================================

-- 1) Marca de "última modificación" en todas las tablas del conductor
alter table public.gastos_fijos add column if not exists actualizado timestamptz not null default now();
alter table public.gastos       add column if not exists actualizado timestamptz not null default now();

create or replace function public.marcar_actualizado() returns trigger
language plpgsql as $$
begin
  new.actualizado := now();   -- siempre la hora del servidor, no la del celular
  return new;
end $$;

drop trigger if exists marcar_actualizado on public.ingresos;
create trigger marcar_actualizado before insert or update on public.ingresos
  for each row execute function public.marcar_actualizado();
drop trigger if exists marcar_actualizado on public.gastos_fijos;
create trigger marcar_actualizado before insert or update on public.gastos_fijos
  for each row execute function public.marcar_actualizado();
drop trigger if exists marcar_actualizado on public.gastos;
create trigger marcar_actualizado before insert or update on public.gastos
  for each row execute function public.marcar_actualizado();
drop trigger if exists marcar_actualizado on public.ajustes;
create trigger marcar_actualizado before insert or update on public.ajustes
  for each row execute function public.marcar_actualizado();

create index if not exists ingresos_user_act on public.ingresos (user_id, actualizado);
create index if not exists gastos_user_act   on public.gastos (user_id, actualizado);
create index if not exists fijos_user_act    on public.gastos_fijos (user_id, actualizado);

-- 2) Registro de borrados, para que los demás dispositivos del conductor se enteren
create table if not exists public.eliminados (
  id       bigserial primary key,
  user_id  uuid not null,
  tabla    text not null,
  clave    text not null,
  momento  timestamptz not null default now()
);
create index if not exists eliminados_user_mom on public.eliminados (user_id, momento);
alter table public.eliminados enable row level security;
drop policy if exists eliminados_leer on public.eliminados;
create policy eliminados_leer on public.eliminados for select using (user_id = auth.uid());
grant select on public.eliminados to authenticated;

create or replace function public.registrar_eliminado() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.eliminados (user_id, tabla, clave)
  values (old.user_id, tg_table_name, coalesce(to_jsonb(old)->>'id', to_jsonb(old)->>'fecha'));
  -- limpieza: los registros de más de 120 días ya no hacen falta
  delete from public.eliminados where user_id = old.user_id and momento < now() - interval '120 days';
  return old;
end $$;

drop trigger if exists registrar_eliminado on public.ingresos;
create trigger registrar_eliminado after delete on public.ingresos
  for each row execute function public.registrar_eliminado();
drop trigger if exists registrar_eliminado on public.gastos_fijos;
create trigger registrar_eliminado after delete on public.gastos_fijos
  for each row execute function public.registrar_eliminado();
drop trigger if exists registrar_eliminado on public.gastos;
create trigger registrar_eliminado after delete on public.gastos
  for each row execute function public.registrar_eliminado();

-- 3) mi_cuenta devuelve también la hora del servidor (punto de partida de la próxima sincronización)
create or replace function public.mi_cuenta() returns json
language plpgsql security definer set search_path = public as $$
declare p public.perfiles; c public.config_app;
begin
  if auth.uid() is null then raise exception 'sin sesión'; end if;
  update public.perfiles set ultimo_uso = now() where id = auth.uid() returning * into p;
  if p.id is null then raise exception 'perfil no encontrado'; end if;
  select * into c from public.config_app where id = 1;
  return json_build_object(
    'email', p.email, 'nombre', p.nombre, 'telefono', p.telefono, 'rol', p.rol,
    'estado', public.estado_de(p),
    'acceso', public.estado_de(p) in ('admin','activo','prueba'),
    'prueba_hasta', p.prueba_hasta, 'pago_hasta', p.pago_hasta,
    'hoy', public.hoy_uy(),
    'ahora', now(),
    'app', json_build_object('nombre', c.nombre_app, 'precio', c.precio, 'moneda', c.moneda,
                             'whatsapp', c.whatsapp, 'texto_pago', c.texto_pago));
end $$;
grant execute on function public.mi_cuenta() to authenticated;

select 'Migración 002 OK' as resultado;
