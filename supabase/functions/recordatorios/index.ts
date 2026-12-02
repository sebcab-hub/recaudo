// =====================================================================
//  Recaudo · Recordatorio diario (Supabase Edge Function)
//
//  GET  → devuelve la clave pública para que la app active las notificaciones.
//  POST → (lo llama el reloj de la base cada 15 min) manda el recordatorio a
//         quien ya pasó su hora, trabaja hoy y todavía no cargó el día.
//
//  Las claves de notificación se generan solas la primera vez y se guardan en
//  la tabla privada app_privado. No hace falta configurar nada.
//  Configuración en Supabase: "Verify JWT" desactivado (lo llama el reloj).
// =====================================================================
import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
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

const hoyUy = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Montevideo' });

type Vapid = { publicKey: string; privateKey: string };
async function claves(): Promise<Vapid> {
  const { data, error } = await db.from('app_privado').select('valor').eq('clave', 'vapid').maybeSingle();
  if (error) throw error;
  if (data) return JSON.parse(data.valor);
  const k = webpush.generateVAPIDKeys();
  const ins = await db.from('app_privado').insert({ clave: 'vapid', valor: JSON.stringify(k) });
  if (ins.error) { // otra ejecución la creó al mismo tiempo
    const r = await db.from('app_privado').select('valor').eq('clave', 'vapid').single();
    if (r.error) throw r.error;
    return JSON.parse(r.data.valor);
  }
  return k;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const k = await claves();
    if (req.method === 'GET') return json({ clave: k.publicKey });

    webpush.setVapidDetails('mailto:soporte@urbantecno.com.uy', k.publicKey, k.privateKey);
    const { data: pendientes, error } = await db.rpc('sistema_recordatorios_pendientes');
    if (error) throw error;

    const porUsuario = new Map<string, any[]>();
    for (const r of pendientes ?? []) {
      if (!porUsuario.has(r.user_id)) porUsuario.set(r.user_id, []);
      porUsuario.get(r.user_id)!.push(r);
    }

    let enviados = 0;
    for (const [uid, subs] of porUsuario) {
      // se marca antes de enviar: si dos ejecuciones se cruzan, solo una manda
      const marca = await db.from('recordatorios_enviados').insert({ user_id: uid, fecha: hoyUy() });
      if (marca.error) continue;
      const nombre = String(subs[0].nombre ?? '').trim().split(' ')[0];
      const payload = JSON.stringify({
        title: 'Recaudo',
        body: `${nombre ? nombre + ', ¿c' : '¿C'}ómo te fue hoy? Cargá tus ingresos y mirá cuánto te falta para el objetivo.`,
        url: './?cargar=hoy',
      });
      for (const s of subs) {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 6 * 3600 });
          enviados++;
        } catch (e: any) {
          if (e?.statusCode === 404 || e?.statusCode === 410) {
            await db.from('push_suscripciones').delete().eq('endpoint', s.endpoint); // el celular ya no la usa
          } else console.error('push', e?.statusCode, e?.body ?? e);
        }
      }
    }
    return json({ ok: true, usuarios: porUsuario.size, enviados });
  } catch (e: any) {
    console.error(e);
    return json({ error: String(e?.message ?? e) }, 500);
  }
});
