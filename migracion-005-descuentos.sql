-- =====================================================================
--  RECAUDO · Migración 005: descuentos especiales y meses de regalo
--  Se puede correr más de una vez sin problema.
-- =====================================================================

-- Descuento por conductor: un % o un precio especial, con o sin fecha de fin
alter table public.perfiles add column if not exists descuento_tipo  text;
alter table public.perfiles add column if not exists descuento_valor numeric(12,2);
alter table public.perfiles add column if not exists descuento_hasta date;
alter table public.perfiles add column if not exists descuento_nota  text;
alter table public.perfiles drop constraint if exists perfiles_descuento_check;
alter table public.perfiles add constraint perfiles_descuento_check check (
  descuento_tipo is null
  or (descuento_tipo = 'porcentaje' and descuento_valor > 0 and descuento_valor <= 100)
  or (descuento_tipo = 'precio' and descuento_valor >= 0)
);

-- ¿El descuento está vigente hoy?
create or replace function public.descuento_vigente(p public.perfiles) returns boolean
language sql stable as $$
  select p.descuento_tipo is not null and (p.descuento_hasta is null or p.descuento_hasta >= public.hoy_uy())
$$;

-- Precio mensual que paga este conductor (con su descuento si está vigente)
create or replace function public.precio_efectivo(p public.perfiles) returns numeric
language sql stable security definer set search_path = public as $$
  select case
    when not public.descuento_vigente(p) then c.precio
    when p.descuento_tipo = 'precio' then p.descuento_valor
    else round(c.precio * (1 - p.descuento_valor / 100))
  end
  from public.config_app c where c.id = 1
$$;

-- Precio efectivo por id (lo usa la función de Mercado Pago)
create or replace function public.sistema_precio_efectivo(p_user uuid) returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'precio', public.precio_efectivo(p),
    'tiene_descuento', p.descuento_tipo is not null,
    'vigente', public.descuento_vigente(p))
  from public.perfiles p where p.id = p_user
$$;
revoke execute on function public.sistema_precio_efectivo(uuid) from public, anon, authenticated;
grant execute on function public.sistema_precio_efectivo(uuid) to service_role;

-- Cuando un descuento con fecha ya terminó, se limpia (lo llama la función de MP al ajustar el cobro)
create or replace function public.sistema_limpiar_descuento(p_user uuid) returns void
language sql security definer set search_path = public as $$
  update public.perfiles
     set descuento_tipo = null, descuento_valor = null, descuento_hasta = null, descuento_nota = null
   where id = p_user and descuento_tipo is not null and descuento_hasta is not null and descuento_hasta < public.hoy_uy()
$$;
revoke execute on function public.sistema_limpiar_descuento(uuid) from public, anon, authenticated;
grant execute on function public.sistema_limpiar_descuento(uuid) to service_role;

-- ---------------------------------------------------------------------
-- Panel de administración
-- ---------------------------------------------------------------------
create or replace function public.admin_set_descuento(
  p_user uuid, p_tipo text, p_valor numeric, p_hasta date default null, p_nota text default null)
returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.solo_admin();
  if p_tipo is null then
    update public.perfiles set descuento_tipo = null, descuento_valor = null, descuento_hasta = null, descuento_nota = null where id = p_user;
  else
    update public.perfiles set descuento_tipo = p_tipo, descuento_valor = p_valor, descuento_hasta = p_hasta,
           descuento_nota = nullif(trim(p_nota), '') where id = p_user;
  end if;
end $$;
grant execute on function public.admin_set_descuento(uuid,text,numeric,date,text) to authenticated;

-- Regalar meses: suma acceso sin cobrar y queda en el historial como "Regalo"
create or replace function public.admin_regalar_meses(p_user uuid, p_meses int, p_nota text default null)
returns date
language plpgsql security definer set search_path = public as $$
declare p public.perfiles; base date; nuevo date; hoy date := public.hoy_uy();
begin
  perform public.solo_admin();
  if p_meses is null or p_meses < 1 or p_meses > 12 then raise exception 'Elegí entre 1 y 12 meses'; end if;
  select * into p from public.perfiles where id = p_user for update;
  if p.id is null then raise exception 'Usuario no encontrado'; end if;
  base := greatest(hoy - 1,
                   coalesce(p.pago_hasta, hoy - 1),
                   (p.prueba_hasta at time zone 'America/Montevideo')::date - 1);
  nuevo := (base + make_interval(months => p_meses))::date;
  update public.perfiles set pago_hasta = nuevo, bloqueado = false where id = p_user;
  insert into public.pagos (user_id, fecha, monto, meses, metodo, nota, hasta)
  values (p_user, hoy, 0, p_meses, 'Regalo', coalesce(nullif(trim(p_nota), ''), 'Mes de regalo'), nuevo);
  return nuevo;
end $$;
grant execute on function public.admin_regalar_meses(uuid,int,text) to authenticated;

-- admin_usuarios: agrega descuento y precio efectivo (cambia el resultado: se recrea)
drop function if exists public.admin_usuarios();
create function public.admin_usuarios()
returns table (
  id uuid, email text, nombre text, telefono text, estado text, bloqueado boolean,
  prueba_hasta timestamptz, pago_hasta date, notas text, creado timestamptz, ultimo_uso timestamptz,
  dias_cargados bigint, dias_ult_7 bigint, dias_ult_30 bigint, gastos_cargados bigint,
  ultima_carga date, pagos_total numeric, ultimo_pago date, mp_estado text, recordatorio boolean,
  descuento_tipo text, descuento_valor numeric, descuento_hasta date, descuento_nota text,
  descuento_vigente boolean, precio numeric
)
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.solo_admin();
  return query
  select p.id, p.email, p.nombre, p.telefono, public.estado_de(p), p.bloqueado,
         p.prueba_hasta, p.pago_hasta, p.notas, p.creado, p.ultimo_uso,
         coalesce(i.n, 0), coalesce(i.n7, 0), coalesce(i.n30, 0), coalesce(g.n, 0),
         i.ultima, coalesce(pg.total, 0), pg.ultimo, p.mp_estado,
         exists (select 1 from public.ajustes a where a.user_id = p.id and a.recordatorio is not null),
         p.descuento_tipo, p.descuento_valor, p.descuento_hasta, p.descuento_nota,
         public.descuento_vigente(p), public.precio_efectivo(p)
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

-- ingreso mensual recurrente real (suma de precios efectivos de los pagos activos)
create or replace function public.admin_mrr() returns numeric
language plpgsql stable security definer set search_path = public as $$
declare t numeric;
begin
  perform public.solo_admin();
  select coalesce(sum(public.precio_efectivo(p)), 0) into t
  from public.perfiles p where p.rol <> 'admin' and public.estado_de(p) = 'activo';
  return t;
end $$;
grant execute on function public.admin_mrr() to authenticated;

-- mi_cuenta: el conductor ve su precio con descuento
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
    'descuento', case when public.descuento_vigente(p) then json_build_object(
        'tipo', p.descuento_tipo, 'valor', p.descuento_valor, 'hasta', p.descuento_hasta, 'nota', p.descuento_nota) end,
    'app', json_build_object('nombre', c.nombre_app, 'precio', public.precio_efectivo(p), 'precio_lista', c.precio,
                             'moneda', c.moneda, 'whatsapp', c.whatsapp, 'texto_pago', c.texto_pago, 'mp_activo', c.mp_activo));
end $$;
grant execute on function public.mi_cuenta() to authenticated;

grant all on all tables in schema public to service_role;
select 'Migración 005 OK' as resultado;
