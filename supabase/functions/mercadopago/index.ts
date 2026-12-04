// =====================================================================
//  Recaudo · Cobro automático con Mercado Pago (Supabase Edge Function)
//
//  Desde la app (con la sesión del conductor):
//    { accion: 'suscribir', email }  → crea la suscripción y devuelve el link de pago
//    { accion: 'cancelar' }          → cancela el débito automático
//  Desde Mercado Pago (aviso / webhook):
//    subscription_preapproval          → guarda el estado de la suscripción
//    subscription_authorized_payment   → si el cobro se aprobó, suma 1 mes de acceso
//
//  Secretos (Supabase > Edge Functions > Secrets), los carga el dueño:
//    MP_ACCESS_TOKEN     Access Token de producción de tu app de Mercado Pago (obligatorio)
//    MP_WEBHOOK_SECRET   Clave secreta de los avisos (opcional, recomendado)
//    APP_URL             Dirección de la app (opcional; por defecto GitHub Pages)
//  Configuración en Supabase: "Verify JWT" desactivado (Mercado Pago llama sin sesión).
//  Cada aviso se verifica consultando a Mercado Pago con el token: no se confía en lo que llega.
// =====================================================================
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

// clave de servidor: sistema nuevo (SUPABASE_SECRET_KEYS) o el anterior (SERVICE_ROLE_KEY)
function claveServidor(): string {
  try {
    const j = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}');
    const v = j.default ?? Object.values(j)[0];
    if (v) return String(v);
  } catch { /* sin claves nuevas */ }
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
}
const db = createClient(Deno.env.get('SUPABASE_URL')!, claveServidor(), {
  auth: { persistSession: false },
});
const TOKEN = Deno.env.get('MP_ACCESS_TOKEN') ?? '';
const SECRETO = Deno.env.get('MP_WEBHOOK_SECRET') ?? '';
const APP_URL = Deno.env.get('APP_URL') ?? 'https://sebcab-hub.github.io/recaudo/';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function mp(path: string, init: RequestInit = {}) {
  const r = await fetch('https://api.mercadopago.com' + path, {
    ...init,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  const t = await r.text();
  let j: any; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok) throw Object.assign(new Error(j?.message ?? `Mercado Pago respondió ${r.status}`), { status: r.status, detalle: j });
  return j;
}

// Precio mensual de un conductor (con su descuento si está vigente)
async function precioDe(uid: string) {
  const { data, error } = await db.rpc('sistema_precio_efectivo', { p_user: uid });
  if (error) throw error;
  return data as { precio: number; tiene_descuento: boolean; vigente: boolean };
}

// Ajusta el monto del débito automático al precio actual del conductor.
// Solo se usa cuando el conductor tiene (o tuvo) un descuento, para no cambiarle
// el precio a todos los suscriptos cuando se modifica la lista.
async function ajustarMonto(pre: any, uid: string, forzar = false) {
  const p = await precioDe(uid);
  if (!forzar && !p.tiene_descuento) return null;
  if (p.tiene_descuento && !p.vigente) await db.rpc('sistema_limpiar_descuento', { p_user: uid });
  const actual = Number(pre?.auto_recurring?.transaction_amount ?? NaN);
  const nuevo = Number(p.precio);
  if (!pre?.id || !['authorized', 'pending', 'paused'].includes(pre.status) || actual === nuevo) return actual;
  await mp(`/preapproval/${encodeURIComponent(pre.id)}`, {
    method: 'PUT', body: JSON.stringify({ auto_recurring: { transaction_amount: nuevo, currency_id: 'UYU' } }),
  });
  return nuevo;
}

async function guardarEstado(pre: any) {
  const uid = String(pre?.external_reference ?? '');
  if (!UUID.test(uid)) return null;
  await db.from('perfiles').update({ mp_preapproval_id: pre.id, mp_estado: pre.status }).eq('id', uid);
  return uid;
}

// Firma de los avisos de Mercado Pago (x-signature: "ts=...,v1=...")
async function firmaValida(req: Request, dataId: string) {
  const firma = req.headers.get('x-signature') ?? '';
  const reqId = req.headers.get('x-request-id') ?? '';
  const partes = Object.fromEntries(firma.split(',').map((p) => p.trim().split('=') as [string, string]));
  if (!partes.ts || !partes.v1) return false;
  const manifiesto = `id:${dataId.toLowerCase()};request-id:${reqId};ts:${partes.ts};`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRETO), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(manifiesto)));
  const hex = [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex === partes.v1;
}

async function aviso(req: Request, url: URL, body: any, tipo: string) {
  if (!TOKEN) return json({ ok: true, ignorado: 'sin token' });
  const id = String(url.searchParams.get('data.id') ?? body?.data?.id ?? url.searchParams.get('id') ?? '');
  if (!id) return json({ ok: true });
  if (SECRETO && !(await firmaValida(req, id))) return json({ error: 'firma inválida' }, 401);

  if (tipo === 'subscription_preapproval') {
    await guardarEstado(await mp(`/preapproval/${encodeURIComponent(id)}`));
  } else if (tipo === 'subscription_authorized_payment') {
    const cuota = await mp(`/authorized_payments/${encodeURIComponent(id)}`);
    const pre = await mp(`/preapproval/${encodeURIComponent(cuota.preapproval_id)}`);
    const uid = await guardarEstado(pre);
    if (uid && cuota?.payment?.status === 'approved') {
      const { error } = await db.rpc('sistema_registrar_pago', {
        p_user: uid, p_meses: 1,
        p_monto: Number(cuota.transaction_amount ?? pre?.auto_recurring?.transaction_amount ?? 0),
        p_metodo: 'Mercado Pago (automático)',
        p_referencia: `mp:${cuota.id}`,
      });
      if (error) throw error;
      // si tenía descuento (o se le terminó), el próximo cobro va con el precio que corresponde
      await ajustarMonto(pre, uid);
    }
  }
  // otros avisos (pagos sueltos, etc.) se ignoran: los cobros de la suscripción llegan como authorized_payment
  return json({ ok: true });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const url = new URL(req.url);
  let body: any = {};
  try { body = await req.json(); } catch { /* aviso sin cuerpo */ }

  try {
    const tipo = body?.type ?? url.searchParams.get('type') ?? url.searchParams.get('topic') ?? body?.topic;
    if (tipo && !body?.accion) return await aviso(req, url, body, String(tipo));

    // ---- pedido del conductor desde la app
    const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    const { data: u, error: eu } = await db.auth.getUser(jwt);
    if (eu || !u?.user) return json({ error: 'Iniciá sesión de nuevo' }, 401);
    const user = u.user;

    const { data: cfg } = await db.from('config_app').select('*').eq('id', 1).single();
    const { data: perfil } = await db.from('perfiles').select('*').eq('id', user.id).single();

    // verificación de la conexión (solo administradores, desde el panel)
    if (body.accion === 'verificar') {
      if (perfil?.rol !== 'admin') return json({ error: 'Solo administradores' }, 403);
      if (!TOKEN) return json({ token: false, firma: !!SECRETO, activo: !!cfg?.mp_activo });
      try {
        const yo = await mp('/users/me');
        return json({ token: true, prueba: TOKEN.startsWith('TEST-'), cuenta: yo.nickname ?? yo.email ?? String(yo.id), pais: yo.site_id, firma: !!SECRETO, activo: !!cfg?.mp_activo });
      } catch (e: any) {
        return json({ token: false, error: 'Mercado Pago rechazó el Access Token: ' + (e?.detalle?.message ?? e?.message), firma: !!SECRETO, activo: !!cfg?.mp_activo });
      }
    }

    // el panel pide ajustar el débito de un conductor después de cambiarle el descuento
    if (body.accion === 'sincronizar_precio') {
      if (perfil?.rol !== 'admin') return json({ error: 'Solo administradores' }, 403);
      const uid = String(body.user_id ?? '');
      if (!UUID.test(uid)) return json({ error: 'Conductor inválido' }, 400);
      const { data: otro } = await db.from('perfiles').select('mp_preapproval_id, mp_estado').eq('id', uid).single();
      if (!TOKEN || !otro?.mp_preapproval_id) return json({ ok: true, sin_debito: true });
      const pre = await mp(`/preapproval/${encodeURIComponent(otro.mp_preapproval_id)}`);
      const monto = await ajustarMonto(pre, uid, true);
      return json({ ok: true, monto });
    }

    if (!cfg?.mp_activo || !TOKEN) return json({ error: 'El pago con Mercado Pago todavía no está habilitado.' }, 400);

    if (body.accion === 'suscribir') {
      const email = String(body.email ?? user.email ?? '').trim().toLowerCase();
      if (!EMAIL.test(email)) return json({ error: 'Revisá el email de Mercado Pago' }, 400);
      // si todavía tiene días (prueba o pagados), el primer cobro es cuando se terminan
      const fechas = [Date.now() + 5 * 60_000];
      if (perfil?.prueba_hasta) fechas.push(Date.parse(perfil.prueba_hasta));
      if (perfil?.pago_hasta) fechas.push(Date.parse(perfil.pago_hasta + 'T23:59:00-03:00'));
      const inicio = new Date(Math.max(...fechas.filter(Number.isFinite)));
      const pre = await mp('/preapproval', {
        method: 'POST',
        body: JSON.stringify({
          reason: `${cfg.nombre_app ?? 'Recaudo'} · suscripción mensual`,
          external_reference: user.id,
          payer_email: email,
          back_url: APP_URL,
          status: 'pending',
          auto_recurring: {
            frequency: 1, frequency_type: 'months',
            start_date: inicio.toISOString(),
            transaction_amount: Number((await precioDe(user.id)).precio),
            currency_id: 'UYU',
          },
        }),
      });
      await db.from('perfiles').update({ mp_preapproval_id: pre.id, mp_estado: pre.status }).eq('id', user.id);
      return json({ url: pre.init_point });
    }

    if (body.accion === 'cancelar') {
      if (perfil?.mp_preapproval_id) {
        const pre = await mp(`/preapproval/${encodeURIComponent(perfil.mp_preapproval_id)}`, {
          method: 'PUT', body: JSON.stringify({ status: 'cancelled' }),
        });
        await guardarEstado(pre);
      }
      return json({ ok: true });
    }

    return json({ error: 'Acción desconocida' }, 400);
  } catch (e: any) {
    console.error(e?.message, e?.detalle ?? '');
    const msg = e?.detalle?.message ?? e?.message ?? 'Error';
    return json({ error: `No se pudo completar con Mercado Pago: ${msg}` }, e?.status && e.status < 500 ? 400 : 500);
  }
});
