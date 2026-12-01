-- =====================================================================
--  RECAUDO · Finanzas para conductores de Uber y Cabify
--  Esquema de base de datos para Supabase
--
--  Cómo usarlo: Supabase > SQL Editor > New query > pegar TODO este
--  archivo > Run. Se puede volver a correr sin romper nada.
--
--  Reglas principales:
--   * Cada conductor ve y edita SOLO sus propios datos.
--   * El administrador NO ve los números de los conductores: solo
--     estadísticas de uso (cuántos días cargó, último uso, etc.).
--   * Un conductor puede cargar datos mientras esté en prueba o tenga
--     el pago al día. Si vence, puede seguir viendo sus datos pero no
--     cargar nuevos (no se le "secuestra" la información).
-- =====================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- Configuración general de la app (una sola fila, la edita el admin)
-- ---------------------------------------------------------------------
create table if not exists public.config_app (
  id           int primary key default 1 check (id = 1),
  nombre_app   text    not null default 'Recaudo',
  precio       numeric(12,2) not null default 390,
  moneda       text    not null default '$',
  dias_prueba  int     not null default 14 check (dias_prueba between 0 and 365),
  whatsapp     text    not null default '',   -- ej: 59899123456 (sin + ni espacios)
  texto_pago   text    not null default 'Para activar tu cuenta transferí la cuota mensual y avisanos por WhatsApp con el comprobante.'
);
insert into public.config_app (id) values (1) on conflict (id) do nothing;

-- ---------------------------------------------------------------------
-- Perfiles (uno por usuario registrado)
-- ---------------------------------------------------------------------
create table if not exists public.perfiles (
  id            uuid primary key references auth.users(id) on delete cascade,
  email         text,
  nombre        text,
  telefono      text,
  rol           text not null default 'conductor' check (rol in ('conductor','admin')),
  bloqueado     boolean not null default false,          -- el admin lo desactiva
  prueba_hasta  timestamptz not null default now() + interval '14 days',
  pago_hasta    date,                                    -- último día pago (inclusive)
  notas         text,                                    -- notas internas del admin
  creado        timestamptz not null default now(),
  ultimo_uso    timestamptz
);

-- ---------------------------------------------------------------------
-- Datos del conductor
-- ---------------------------------------------------------------------
create table if not exists public.ingresos (
  user_id     uuid not null default auth.uid() references public.perfiles(id) on delete cascade,
  fecha       date not null,
  uber        numeric(12,2) not null default 0 check (uber >= 0),
  cabify      numeric(12,2) not null default 0 check (cabify >= 0),
  horas       numeric(5,2)  check (horas is null or (horas >= 0 and horas <= 24)),
  viajes      int           check (viajes is null or viajes >= 0),
  actualizado timestamptz not null default now(),
  primary key (user_id, fecha)
);

create table if not exists public.gastos_fijos (
  id        uuid primary key default gen_random_uuid(),
  user_id   uuid not null default auth.uid() references public.perfiles(id) on delete cascade,
  nombre    text not null check (length(nombre) between 1 and 80),
  monto     numeric(12,2) not null default 0 check (monto >= 0),
  periodo   text not null default 'mensual' check (periodo in ('anual','mensual')),
  orden     int  not null default 0,
  creado    timestamptz not null default now()
);

create table if not exists public.gastos (
  id        uuid primary key default gen_random_uuid(),
  user_id   uuid not null default auth.uid() references public.perfiles(id) on delete cascade,
  fecha     date not null,
  categoria text not null,
  monto     numeric(12,2) not null check (monto >= 0),
  nota      text check (nota is null or length(nota) <= 200),
  creado    timestamptz not null default now()
);

create table if not exists public.ajustes (
  user_id      uuid primary key default auth.uid() references public.perfiles(id) on delete cascade,
  objetivo     numeric(12,2) not null default 40000 check (objetivo >= 0),
  dias_trabajo int[] not null default '{1,2,3,4,5,6}',   -- 0=domingo … 6=sábado
  actualizado  timestamptz not null default now()
);

-- Pagos registrados por el admin
create table if not exists public.pagos (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.perfiles(id) on delete cascade,
  fecha      date not null,
  monto      numeric(12,2) not null default 0,
  meses      int  not null default 1 check (meses between 0 and 36),
  metodo     text,
  nota       text,
  hasta      date,                     -- pago_hasta resultante
  creado     timestamptz not null default now()
);

-- categorías de gastos variables (carga eléctrica, combustible, etc.)
alter table public.gastos drop constraint if exists gastos_categoria_check;
alter table public.gastos add constraint gastos_categoria_check
  check (categoria in ('carga','combustible','lavado','mantenimiento','otro'));
-- tipo de vehículo del conductor: define qué gasto de energía se le muestra
alter table public.ajustes add column if not exists vehiculo text;
alter table public.ajustes drop constraint if exists ajustes_vehiculo_check;
alter table public.ajustes add constraint ajustes_vehiculo_check
  check (vehiculo is null or vehiculo in ('electrico','combustible','hibrido'));

create index if not exists gastos_user_fecha on public.gastos (user_id, fecha);
create index if not exists pagos_user on public.pagos (user_id, fecha desc);
create index if not exists pagos_fecha on public.pagos (fecha);

-- ---------------------------------------------------------------------
-- Funciones de apoyo
-- ---------------------------------------------------------------------
create or replace function public.hoy_uy() returns date
language sql stable as $$ select (now() at time zone 'America/Montevideo')::date $$;

create or replace function public.es_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.perfiles where id = auth.uid() and rol = 'admin')
$$;

create or replace function public.estado_de(p public.perfiles) returns text
language sql stable as $$
  select case
    when p.rol = 'admin' then 'admin'
    when p.bloqueado then 'suspendido'
    when p.pago_hasta is not null and p.pago_hasta >= public.hoy_uy() then 'activo'
    when p.prueba_hasta > now() then 'prueba'
    else 'vencido'
  end
$$;

create or replace function public.tiene_acceso() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select public.estado_de(p) in ('admin','activo','prueba')
                   from public.perfiles p where p.id = auth.uid()), false)
$$;

-- Alta automática al registrarse: perfil, ajustes y gastos fijos base
create or replace function public.nuevo_usuario() returns trigger
language plpgsql security definer set search_path = public as $$
declare dias int;
begin
  select dias_prueba into dias from public.config_app where id = 1;
  insert into public.perfiles (id, email, nombre, telefono, prueba_hasta)
  values (new.id, new.email,
          nullif(trim(new.raw_user_meta_data->>'nombre'), ''),
          nullif(trim(new.raw_user_meta_data->>'telefono'), ''),
          now() + make_interval(days => coalesce(dias, 14)))
  on conflict (id) do nothing;
  insert into public.ajustes (user_id, vehiculo)
  values (new.id, case when new.raw_user_meta_data->>'vehiculo' in ('electrico','combustible','hibrido')
                       then new.raw_user_meta_data->>'vehiculo' end)
  on conflict do nothing;
  insert into public.gastos_fijos (user_id, nombre, monto, periodo, orden) values
    (new.id, 'Seguro', 0, 'anual', 1),
    (new.id, 'Patente', 0, 'anual', 2),
    (new.id, 'Gastos de empresa (BPS / DGI)', 0, 'mensual', 3);
  return new;
end $$;

drop trigger if exists al_registrarse on auth.users;
create trigger al_registrarse after insert on auth.users
  for each row execute function public.nuevo_usuario();

-- ---------------------------------------------------------------------
-- Seguridad por filas (RLS)
-- ---------------------------------------------------------------------
alter table public.config_app   enable row level security;
alter table public.perfiles     enable row level security;
alter table public.ingresos     enable row level security;
alter table public.gastos_fijos enable row level security;
alter table public.gastos       enable row level security;
alter table public.ajustes      enable row level security;
alter table public.pagos        enable row level security;

drop policy if exists config_leer on public.config_app;
create policy config_leer on public.config_app for select using (true);
drop policy if exists config_admin on public.config_app;
create policy config_admin on public.config_app for update using (public.es_admin()) with check (public.es_admin());

drop policy if exists perfil_leer on public.perfiles;
create policy perfil_leer on public.perfiles for select using (id = auth.uid() or public.es_admin());
drop policy if exists perfil_editar on public.perfiles;
create policy perfil_editar on public.perfiles for update using (id = auth.uid()) with check (id = auth.uid());
-- el conductor solo puede cambiar su nombre y teléfono
revoke update on public.perfiles from authenticated, anon;
grant  update (nombre, telefono) on public.perfiles to authenticated;

do $$
declare t text;
begin
  foreach t in array array['ingresos','gastos_fijos','gastos','ajustes'] loop
    execute format('drop policy if exists %1$s_leer on public.%1$s', t);
    execute format('create policy %1$s_leer on public.%1$s for select using (user_id = auth.uid())', t);
    execute format('drop policy if exists %1$s_alta on public.%1$s', t);
    execute format('create policy %1$s_alta on public.%1$s for insert with check (user_id = auth.uid() and public.tiene_acceso())', t);
    execute format('drop policy if exists %1$s_cambio on public.%1$s', t);
    execute format('create policy %1$s_cambio on public.%1$s for update using (user_id = auth.uid() and public.tiene_acceso()) with check (user_id = auth.uid())', t);
    execute format('drop policy if exists %1$s_baja on public.%1$s', t);
    execute format('create policy %1$s_baja on public.%1$s for delete using (user_id = auth.uid() and public.tiene_acceso())', t);
  end loop;
end $$;

drop policy if exists pagos_leer on public.pagos;
create policy pagos_leer on public.pagos for select using (user_id = auth.uid() or public.es_admin());
-- los pagos solo se crean con las funciones admin_* de abajo

-- ---------------------------------------------------------------------
-- Funciones para la app del conductor
-- ---------------------------------------------------------------------
-- Devuelve el estado de la cuenta y marca el último uso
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
    'app', json_build_object('nombre', c.nombre_app, 'precio', c.precio, 'moneda', c.moneda,
                             'whatsapp', c.whatsapp, 'texto_pago', c.texto_pago));
end $$;

-- ---------------------------------------------------------------------
-- Funciones del panel de administración
-- ---------------------------------------------------------------------
create or replace function public.solo_admin() returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.es_admin() then raise exception 'Solo administradores' using errcode = '42501'; end if;
end $$;

-- Lista de usuarios con estadísticas de USO (no ve montos del conductor)
create or replace function public.admin_usuarios()
returns table (
  id uuid, email text, nombre text, telefono text, estado text, bloqueado boolean,
  prueba_hasta timestamptz, pago_hasta date, notas text, creado timestamptz, ultimo_uso timestamptz,
  dias_cargados bigint, dias_ult_7 bigint, dias_ult_30 bigint, gastos_cargados bigint,
  ultima_carga date, pagos_total numeric, ultimo_pago date
)
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.solo_admin();
  return query
  select p.id, p.email, p.nombre, p.telefono, public.estado_de(p), p.bloqueado,
         p.prueba_hasta, p.pago_hasta, p.notas, p.creado, p.ultimo_uso,
         coalesce(i.n, 0), coalesce(i.n7, 0), coalesce(i.n30, 0), coalesce(g.n, 0),
         i.ultima, coalesce(pg.total, 0), pg.ultimo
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

-- Números generales del negocio
create or replace function public.admin_resumen() returns json
language plpgsql stable security definer set search_path = public as $$
declare r json; hoy date := public.hoy_uy();
begin
  perform public.solo_admin();
  with u as (select p.*, public.estado_de(p) est from public.perfiles p where p.rol <> 'admin')
  select json_build_object(
    'total',        (select count(*) from u),
    'activos',      (select count(*) from u where est = 'activo'),
    'prueba',       (select count(*) from u where est = 'prueba'),
    'vencidos',     (select count(*) from u where est = 'vencido'),
    'suspendidos',  (select count(*) from u where est = 'suspendido'),
    'nuevos_mes',   (select count(*) from u where (creado at time zone 'America/Montevideo')::date >= date_trunc('month', hoy)::date),
    'usaron_7',     (select count(*) from u where ultimo_uso > now() - interval '7 days'),
    'vencen_7',     (select count(*) from u where est = 'activo' and pago_hasta <= hoy + 7),
    'prueba_vence_3',(select count(*) from u where est = 'prueba' and prueba_hasta <= now() + interval '3 days'),
    'cobrado_mes',  (select coalesce(sum(monto),0) from public.pagos where fecha >= date_trunc('month', hoy)::date),
    'cobrado_mes_ant',(select coalesce(sum(monto),0) from public.pagos where fecha >= (date_trunc('month', hoy) - interval '1 month')::date and fecha < date_trunc('month', hoy)::date),
    'precio',       (select precio from public.config_app where id = 1),
    'altas_semanas', (select coalesce(json_agg(json_build_object('semana', s, 'n', n) order by s), '[]'::json) from (
                        select gs::date s,
                               (select count(*) from u where (creado at time zone 'America/Montevideo')::date >= gs::date
                                                         and (creado at time zone 'America/Montevideo')::date < gs::date + 7) n
                        from generate_series(date_trunc('week', hoy) - interval '11 weeks', date_trunc('week', hoy), interval '1 week') gs) w),
    'cobros_meses', (select coalesce(json_agg(json_build_object('mes', m, 'monto', mt) order by m), '[]'::json) from (
                        select gs::date m,
                               (select coalesce(sum(monto),0) from public.pagos where fecha >= gs::date and fecha < (gs + interval '1 month')::date) mt
                        from generate_series(date_trunc('month', hoy) - interval '5 months', date_trunc('month', hoy), interval '1 month') gs) mm)
  ) into r;
  return r;
end $$;

-- Registrar un pago: extiende pago_hasta N meses
-- (si todavía le quedaban días de prueba o de pago, se suman a continuación)
create or replace function public.admin_registrar_pago(
  p_user uuid, p_meses int, p_monto numeric, p_metodo text default null, p_nota text default null, p_fecha date default null)
returns date
language plpgsql security definer set search_path = public as $$
declare p public.perfiles; base date; nuevo date; hoy date := public.hoy_uy();
begin
  perform public.solo_admin();
  select * into p from public.perfiles where id = p_user for update;
  if p.id is null then raise exception 'Usuario no encontrado'; end if;
  base := greatest(hoy - 1,
                   coalesce(p.pago_hasta, hoy - 1),
                   (p.prueba_hasta at time zone 'America/Montevideo')::date - 1);
  nuevo := (base + make_interval(months => coalesce(p_meses, 1)))::date;
  update public.perfiles set pago_hasta = nuevo, bloqueado = false where id = p_user;
  insert into public.pagos (user_id, fecha, monto, meses, metodo, nota, hasta)
  values (p_user, coalesce(p_fecha, hoy), coalesce(p_monto, 0), coalesce(p_meses, 1), p_metodo, p_nota, nuevo);
  return nuevo;
end $$;

-- Anular un pago (por error de carga). Recalcula pago_hasta restando esos meses.
create or replace function public.admin_anular_pago(p_pago uuid) returns date
language plpgsql security definer set search_path = public as $$
declare pg public.pagos; nuevo date;
begin
  perform public.solo_admin();
  delete from public.pagos where id = p_pago returning * into pg;
  if pg.id is null then raise exception 'Pago no encontrado'; end if;
  update public.perfiles
     set pago_hasta = case when pago_hasta is null then null
                           else (pago_hasta - make_interval(months => pg.meses))::date end
   where id = pg.user_id
  returning pago_hasta into nuevo;
  return nuevo;
end $$;

create or replace function public.admin_bloquear(p_user uuid, p_bloqueado boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.solo_admin();
  update public.perfiles set bloqueado = p_bloqueado where id = p_user and rol <> 'admin';
end $$;

-- Fija a mano la fecha de vencimiento (null = sin pago)
create or replace function public.admin_set_pago_hasta(p_user uuid, p_fecha date) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.solo_admin();
  update public.perfiles set pago_hasta = p_fecha where id = p_user;
end $$;

-- Extiende (o recorta, con días negativos) la prueba gratis
create or replace function public.admin_extender_prueba(p_user uuid, p_dias int) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare r timestamptz;
begin
  perform public.solo_admin();
  update public.perfiles
     set prueba_hasta = greatest(prueba_hasta, case when p_dias > 0 then now() else prueba_hasta end)
                        + make_interval(days => p_dias)
   where id = p_user
  returning prueba_hasta into r;
  return r;
end $$;

create or replace function public.admin_notas(p_user uuid, p_notas text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.solo_admin();
  update public.perfiles set notas = p_notas where id = p_user;
end $$;

-- ---------------------------------------------------------------------
-- Permisos de acceso a tablas (las reglas RLS de arriba deciden qué filas)
-- Los proyectos nuevos de Supabase ya no los otorgan automáticamente.
-- ---------------------------------------------------------------------
grant usage on schema public to anon, authenticated;
grant select on public.config_app to anon, authenticated;
grant update on public.config_app to authenticated;
grant select on public.perfiles to authenticated;
grant select, insert, update, delete on public.ingresos, public.gastos_fijos, public.gastos, public.ajustes to authenticated;
grant select on public.pagos to authenticated;

-- ---------------------------------------------------------------------
-- Permisos de ejecución
-- ---------------------------------------------------------------------
revoke execute on all functions in schema public from anon;
grant execute on function public.mi_cuenta() to authenticated;
grant execute on function public.admin_usuarios(), public.admin_resumen(),
  public.admin_registrar_pago(uuid,int,numeric,text,text,date), public.admin_anular_pago(uuid),
  public.admin_bloquear(uuid,boolean), public.admin_set_pago_hasta(uuid,date),
  public.admin_extender_prueba(uuid,int), public.admin_notas(uuid,text) to authenticated;

-- =====================================================================
--  ÚLTIMO PASO (una sola vez): después de registrarte en la app con tu
--  email, convertite en administrador corriendo esta línea con TU email:
--
--    update public.perfiles set rol = 'admin' where email = 'tu@email.com';
-- =====================================================================
