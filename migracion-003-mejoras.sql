-- =====================================================================
--  RECAUDO · Migración 003
--  Kilómetros · Recordatorio diario (notificaciones) · Mercado Pago
--  Se puede correr más de una vez sin problema.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Kilómetros recorridos por día
-- ---------------------------------------------------------------------
alter table public.ingresos add column if not exists km numeric(7,1);
alter table public.ingresos drop constraint if exists ingresos_km_check;
alter table public.ingresos add constraint ingresos_km_check check (km is null or (km >= 0 and km <= 2000));

-- ---------------------------------------------------------------------
-- 2) Recordatorio diario
-- ---------------------------------------------------------------------
-- hora del recordatorio ('21:00'); null = apagado
alter table public.ajustes add column if not exists recordatorio text;
alter table public.ajustes drop constraint if exists ajustes_recordatorio_check;
alter table public.ajustes add constraint ajustes_recordatorio_check
  check (recordatorio is null or recordatorio ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');

-- dispositivos donde el conductor activó las notificaciones
create table if not exists public.push_suscripciones (
  endpoint text primary key,
  user_id  uuid not null default auth.uid() references public.perfiles(id) on delete cascade,
  p256dh   text not null,
  auth     text not null,
  creado   timestamptz not null default now()
);
alter table public.push_suscripciones enable row level security;
drop policy if exists push_leer on public.push_suscripciones;
create policy push_leer on public.push_suscripciones for select using (user_id = auth.uid());
drop policy if exists push_alta on public.push_suscripciones;
create policy push_alta on public.push_suscripciones for insert with check (user_id = auth.uid());
drop policy if exists push_cambio on public.push_suscripciones;
create policy push_cambio on public.push_suscripciones for update using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists push_baja on public.push_suscripciones;
create policy push_baja on public.push_suscripciones for delete using (user_id = auth.uid());
grant select, insert, update, delete on public.push_suscripciones to authenticated;

-- control para no mandar dos recordatorios el mismo día
create table if not exists public.recordatorios_enviados (
  user_id uuid not null,
  fecha   date not null,
  primary key (user_id, fecha)
);
alter table public.recordatorios_enviados enable row level security;   -- sin políticas: solo el sistema

-- datos internos del sistema (claves de notificaciones). Sin políticas ni permisos: solo el sistema.
create table if not exists public.app_privado (
  clave text primary key,
  valor text not null
);
alter table public.app_privado enable row level security;
revoke all on public.app_privado from anon, authenticated;
revoke all on public.recordatorios_enviados from anon, authenticated;

-- quiénes deben recibir el recordatorio ahora
create or replace function public.sistema_recordatorios_pendientes()
returns table (user_id uuid, endpoint text, p256dh text, auth text, nombre text)
language sql stable security definer set search_path = public as $$
  select a.user_id, s.endpoint, s.p256dh, s.auth, p.nombre
  from public.ajustes a
  join public.perfiles p on p.id = a.user_id
  join public.push_suscripciones s on s.user_id = a.user_id
  where a.recordatorio is not null
    and to_char((now() at time zone 'America/Montevideo')::time, 'HH24:MI') >= a.recordatorio
    and extract(dow from public.hoy_uy())::int = any (a.dias_trabajo)
    and public.estado_de(p) in ('activo', 'prueba', 'admin')
    and not exists (select 1 from public.ingresos i where i.user_id = a.user_id and i.fecha = public.hoy_uy())
    and not exists (select 1 from public.recordatorios_enviados r where r.user_id = a.user_id and r.fecha = public.hoy_uy())
$$;
revoke execute on function public.sistema_recordatorios_pendientes() from public, anon, authenticated;
grant execute on function public.sistema_recordatorios_pendientes() to service_role;

-- ---------------------------------------------------------------------
-- 3) Mercado Pago (débito automático)
-- ---------------------------------------------------------------------
alter table public.config_app add column if not exists mp_activo boolean not null default false;
alter table public.perfiles add column if not exists mp_preapproval_id text;
alter table public.perfiles add column if not exists mp_estado text;
alter table public.pagos add column if not exists referencia text;
create unique index if not exists pagos_referencia on public.pagos (referencia) where referencia is not null;

-- registra un pago confirmado por Mercado Pago (solo lo puede usar el sistema)
create or replace function public.sistema_registrar_pago(
  p_user uuid, p_meses int, p_monto numeric, p_metodo text, p_referencia text)
returns date
language plpgsql security definer set search_path = public as $$
declare p public.perfiles; base date; nuevo date; hoy date := public.hoy_uy();
begin
  if exists (select 1 from public.pagos where referencia = p_referencia) then
    select pago_hasta into nuevo from public.perfiles where id = p_user;
    return nuevo;                                   -- ya registrado (aviso repetido)
  end if;
  select * into p from public.perfiles where id = p_user for update;
  if p.id is null then raise exception 'Usuario no encontrado'; end if;
  base := greatest(hoy - 1,
                   coalesce(p.pago_hasta, hoy - 1),
                   (p.prueba_hasta at time zone 'America/Montevideo')::date - 1);
  nuevo := (base + make_interval(months => coalesce(p_meses, 1)))::date;
  update public.perfiles set pago_hasta = nuevo where id = p_user;
  insert into public.pagos (user_id, fecha, monto, meses, metodo, nota, hasta, referencia)
  values (p_user, hoy, coalesce(p_monto, 0), coalesce(p_meses, 1), p_metodo, 'Cobro automático', nuevo, p_referencia);
  return nuevo;
end $$;
revoke execute on function public.sistema_registrar_pago(uuid,int,numeric,text,text) from public, anon, authenticated;
grant execute on function public.sistema_registrar_pago(uuid,int,numeric,text,text) to service_role;

-- mi_cuenta: agrega datos de Mercado Pago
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
    'mp_estado', p.mp_estado,
    'app', json_build_object('nombre', c.nombre_app, 'precio', c.precio, 'moneda', c.moneda,
                             'whatsapp', c.whatsapp, 'texto_pago', c.texto_pago, 'mp_activo', c.mp_activo));
end $$;
grant execute on function public.mi_cuenta() to authenticated;

-- admin_usuarios: agrega estado de Mercado Pago y km (cambia el tipo de resultado: se recrea)
drop function if exists public.admin_usuarios();
create function public.admin_usuarios()
returns table (
  id uuid, email text, nombre text, telefono text, estado text, bloqueado boolean,
  prueba_hasta timestamptz, pago_hasta date, notas text, creado timestamptz, ultimo_uso timestamptz,
  dias_cargados bigint, dias_ult_7 bigint, dias_ult_30 bigint, gastos_cargados bigint,
  ultima_carga date, pagos_total numeric, ultimo_pago date, mp_estado text, recordatorio boolean
)
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.solo_admin();
  return query
  select p.id, p.email, p.nombre, p.telefono, public.estado_de(p), p.bloqueado,
         p.prueba_hasta, p.pago_hasta, p.notas, p.creado, p.ultimo_uso,
         coalesce(i.n, 0), coalesce(i.n7, 0), coalesce(i.n30, 0), coalesce(g.n, 0),
         i.ultima, coalesce(pg.total, 0), pg.ultimo, p.mp_estado,
         exists (select 1 from public.ajustes a where a.user_id = p.id and a.recordatorio is not null)
  from public.perfiles p
  left join lateral (
    select count(*) n,
           count(*) filter (where x.fecha > public.hoy_uy() - 7)  n7,
           count(*) filter (where x.fecha > public.hoy_uy() - 30) n30,
           max(x.fecha) ultima
    from public.ingresos x where x.user_id = p.id) i on true
  left join lateral (select count(*) n from public.gastos y where y.user_id = p.id) g on true
  left join lateral (select sum(z.monto) total, max(z.fecha) ultimo from public.pagos z where z.user_id = p.id) pg on true
  where p.rol <> 'admin'
  order by p.creado desc;
end $$;
grant execute on function public.admin_usuarios() to authenticated;

-- ---------------------------------------------------------------------
-- 4) Permisos del rol del servidor (Edge Functions). Los proyectos nuevos no los dan solos.
-- ---------------------------------------------------------------------
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;

select 'Migración 003 OK' as resultado;
