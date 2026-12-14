// =====================================================================
//  Recaudo · app del conductor
//  Datos en Supabase (cada conductor ve solo lo suyo) + copia local para
//  abrir rápido y seguir cargando sin señal; se sincroniza al volver.
// =====================================================================
(() => {
  'use strict';
  const VERSION = '1.4.0';
  const C = window.Calc;
  const $ = id => document.getElementById(id);
  const CFG = window.RECAUDO_CONFIG || {};
  const MESES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const DIAS = ['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
  const CATS = { carga: ['⚡', 'Carga eléctrica'], combustible: ['⛽', 'Combustible'], lavado: ['🧽', 'Lavado'], mantenimiento: ['🔧', 'Mantenimiento'], otro: ['📦', 'Otro'] };

  const fmt = n => '$ ' + Math.round(Number(n) || 0).toLocaleString('es-UY');
  const fmtS = n => (n < 0 ? '− ' : '') + fmt(Math.abs(n));
  const fmtNum = n => (Math.round(Number(n) * 10) / 10).toLocaleString('es-UY');
  const fmtDec = n => '$ ' + (Math.round(Number(n) * 100) / 100).toLocaleString('es-UY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const plural = (n, a, b) => `${n} ${n === 1 ? a : b}`;
  const hoyISO = () => C.iso(new Date());
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }));
  const fechaLarga = s => { const d = C.parse(s); return `${DIAS[d.getDay()]} ${d.getDate()} de ${MESES[d.getMonth()]}`; };
  const fechaCorta = s => { const d = C.parse(s); return `${DIAS[d.getDay()].slice(0, 3)} ${d.getDate()}/${d.getMonth() + 1}`; };
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

  // ------------------------------------------------------------------
  // Estado
  // ------------------------------------------------------------------
  const vacio = () => ({ ingresos: {}, fijos: [], gastos: [], ajustes: { objetivo: 40000, dias_trabajo: [1, 2, 3, 4, 5, 6], vehiculo: null, dep_porcentaje: 10 }, dep: {} });
  const S = { user: null, cuenta: null, data: vacio(), queue: [], view: 'inicio', fecha: hoyISO(), rPer: 'semana', rRef: hoyISO(), gMes: C.inicioMes(hoyISO()), cat: 'carga', fijoEdit: null, sync: 'ok', prevCumplido: null };

  const K = () => `recaudo.${S.user.id}`;
  function guardarLocal() {
    if (!S.user) return;
    try {
      localStorage.setItem(K() + '.data', JSON.stringify(S.data));
      localStorage.setItem(K() + '.queue', JSON.stringify(S.queue));
      if (S.cuenta) localStorage.setItem(K() + '.cuenta', JSON.stringify(S.cuenta));
    } catch (e) { console.warn(e); }
  }
  function cargarLocal() {
    const get = (k, def) => { try { const v = localStorage.getItem(K() + k); return v ? JSON.parse(v) : def; } catch { return def; } };
    S.data = Object.assign(vacio(), get('.data', {}));
    S.queue = get('.queue', []);
    S.cuenta = get('.cuenta', null);
  }

  // ------------------------------------------------------------------
  // Supabase
  // ------------------------------------------------------------------
  const configurado = CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && !/TU-PROYECTO|PEGAR/i.test(CFG.SUPABASE_URL + CFG.SUPABASE_ANON_KEY);
  const sb = configurado ? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'recaudo.auth' }
  }) : null;

  const esRed = e => e && !e.code && /fetch|network|load failed|timeout|abort/i.test(e.message || String(e));
  const esPermiso = e => e && (e.code === '42501' || /row-level security|permission/i.test(e.message || ''));

  async function traerTodo(tabla, cols, filtro) {
    const out = []; const N = 1000;
    for (let i = 0; ; i += N) {
      let q = sb.from(tabla).select(cols);
      if (filtro) q = filtro(q);
      const { data, error } = await q.range(i, i + N - 1);
      if (error) throw error;
      out.push(...data);
      if (data.length < N) return out;
    }
  }

  const COLS_ING = 'fecha,uber,cabify,horas,viajes,km';
  const COLS_FIJ = 'id,nombre,monto,periodo,orden,creado';
  const COLS_GAS = 'id,fecha,categoria,monto,nota,creado';
  const COLS_AJU = 'objetivo,dias_trabajo,vehiculo,recordatorio,dep_porcentaje';
  const COLS_DEP = 'mes,ingresos,porcentaje,monto,aporto,decidido';
  const mapDep = r => ({ ingresos: +r.ingresos, porcentaje: +r.porcentaje, monto: +r.monto, aporto: !!r.aporto, decidido: r.decidido });
  const mapIng = r => ({ uber: +r.uber, cabify: +r.cabify, horas: r.horas == null ? null : +r.horas, viajes: r.viajes, km: r.km == null ? null : +r.km });
  const mapAju = a => ({ objetivo: +a.objetivo, dias_trabajo: a.dias_trabajo, vehiculo: a.vehiculo || null, recordatorio: a.recordatorio || null, dep_porcentaje: a.dep_porcentaje == null ? 10 : +a.dep_porcentaje });
  const ordenFijos = l => l.sort((a, b) => (a.orden || 0) - (b.orden || 0) || String(a.creado).localeCompare(String(b.creado)));
  const DIA_MS = 864e5;

  // Trae los datos del servidor. Normalmente solo lo que cambió desde la última vez
  // (incremental); una descarga completa la primera vez, una vez por semana o a pedido.
  async function descargar(completo) {
    if (!navigator.onLine || S.queue.length) return false;
    if (!S.cuentaAt || Date.now() - S.cuentaAt > 5000) await refrescarCuenta();
    const ahora = S.cuenta && S.cuenta.ahora;          // hora del servidor
    const sync = S.data.sync || {};
    const incremental = !completo && ahora && sync.desde && sync.completo &&
      (Date.parse(ahora) - Date.parse(sync.completo)) < 7 * DIA_MS;

    if (!incremental) {
      const [ing, fij, gas, aj, dep] = await Promise.all([
        traerTodo('ingresos', COLS_ING),
        traerTodo('gastos_fijos', COLS_FIJ),
        traerTodo('gastos', COLS_GAS),
        sb.from('ajustes').select(COLS_AJU).maybeSingle(),
        traerTodo('depreciacion', COLS_DEP)
      ]);
      if (S.queue.length) return false; // se cargó algo mientras descargábamos
      if (aj.error) throw aj.error;
      const d = vacio();
      for (const r of ing) d.ingresos[r.fecha] = mapIng(r);
      d.fijos = ordenFijos(fij.map(f => ({ ...f, monto: +f.monto })));
      d.gastos = gas.map(g => ({ ...g, monto: +g.monto }));
      if (aj.data) d.ajustes = mapAju(aj.data);
      for (const r of dep) d.dep[r.mes] = mapDep(r);
      d.sync = { desde: ahora || null, completo: ahora || null };
      S.data = d; guardarLocal();
      return true;
    }

    // incremental: 2 minutos de margen hacia atrás por seguridad (los cambios repetidos no molestan)
    const desde = new Date(Date.parse(sync.desde) - 120000).toISOString();
    const nuevos = q => q.gt('actualizado', desde);
    const [ing, fij, gas, aj, del, dep] = await Promise.all([
      traerTodo('ingresos', COLS_ING, nuevos),
      traerTodo('gastos_fijos', COLS_FIJ, nuevos),
      traerTodo('gastos', COLS_GAS, nuevos),
      sb.from('ajustes').select(COLS_AJU).gt('actualizado', desde).maybeSingle(),
      traerTodo('eliminados', 'tabla,clave', q => q.gt('momento', desde)),
      traerTodo('depreciacion', COLS_DEP, nuevos)
    ]);
    if (S.queue.length) return false;
    if (aj.error) throw aj.error;
    const d = S.data; d.dep = d.dep || {};
    for (const e of del) {
      if (e.tabla === 'ingresos') delete d.ingresos[e.clave];
      else if (e.tabla === 'gastos') d.gastos = d.gastos.filter(g => g.id !== e.clave);
      else if (e.tabla === 'gastos_fijos') d.fijos = d.fijos.filter(f => f.id !== e.clave);
      else if (e.tabla === 'depreciacion') delete d.dep[e.clave];
    }
    for (const r of ing) d.ingresos[r.fecha] = mapIng(r);
    for (const f of fij) { const x = { ...f, monto: +f.monto }; const i = d.fijos.findIndex(y => y.id === x.id); if (i >= 0) d.fijos[i] = x; else d.fijos.push(x); }
    ordenFijos(d.fijos);
    for (const g of gas) { const x = { ...g, monto: +g.monto }; const i = d.gastos.findIndex(y => y.id === x.id); if (i >= 0) d.gastos[i] = x; else d.gastos.push(x); }
    if (aj.data) d.ajustes = mapAju(aj.data);
    for (const r of dep) d.dep[r.mes] = mapDep(r);
    d.sync = { desde: ahora, completo: sync.completo };
    guardarLocal();
    return ing.length + fij.length + gas.length + del.length + dep.length + (aj.data ? 1 : 0) > 0;
  }

  async function refrescarCuenta() {
    if (!navigator.onLine) return;
    const { data, error } = await sb.rpc('mi_cuenta');
    if (error) { if (!esRed(error)) console.warn(error); return; }
    S.cuenta = data; S.cuentaAt = Date.now(); guardarLocal(); pintarCuenta(); if (S.view === 'inicio') pintarInicio();
  }

  function encolar(op) { S.queue.push(op); guardarLocal(); vaciarCola(); }

  async function ejecutar(op) {
    const uid = S.user.id;
    switch (op.t) {
      case 'ingreso':     return sb.from('ingresos').upsert({ ...op.row, user_id: uid, actualizado: new Date().toISOString() }, { onConflict: 'user_id,fecha' });
      case 'ingreso_del': return sb.from('ingresos').delete().eq('fecha', op.fecha);
      case 'fijo':        return sb.from('gastos_fijos').upsert({ ...op.row, user_id: uid });
      case 'fijo_del':    return sb.from('gastos_fijos').delete().eq('id', op.id);
      case 'gasto':       return sb.from('gastos').upsert({ ...op.row, user_id: uid });
      case 'gasto_del':   return sb.from('gastos').delete().eq('id', op.id);
      case 'dep':         return sb.from('depreciacion').upsert({ ...op.row, user_id: uid }, { onConflict: 'user_id,mes' });
      case 'dep_del':     return sb.from('depreciacion').delete().eq('mes', op.mes);
      case 'ajustes':     return sb.from('ajustes').upsert({ ...op.row, user_id: uid, actualizado: new Date().toISOString() }, { onConflict: 'user_id' });
      default: return { error: null };
    }
  }

  let vaciando = false;
  async function vaciarCola() {
    if (vaciando || !S.queue.length) { pintarSync(); return; }
    if (!navigator.onLine) { pintarSync(); return; }
    vaciando = true; S.sync = 'subiendo'; pintarSync();
    let rechazado = false;
    try {
      while (S.queue.length) {
        const op = S.queue[0];
        let res;
        try { res = await ejecutar(op); } catch (e) { res = { error: e }; }
        if (res.error) {
          if (esRed(res.error)) break;
          if (esPermiso(res.error)) rechazado = true;
          else { console.error(res.error); toast('No se pudo guardar un cambio: ' + (res.error.message || 'error')); }
          S.queue.shift(); guardarLocal(); continue;
        }
        S.queue.shift(); guardarLocal();
      }
    } finally { vaciando = false; }
    if (rechazado) {
      toast('Tu cuenta no está activa: algunos cambios no se guardaron');
      await refrescarCuenta();
      try { await descargar(); } catch {}
      pintar();
    }
    S.sync = S.queue.length ? 'pendiente' : 'ok';
    pintarSync();
  }

  // ------------------------------------------------------------------
  // Acceso / cuenta
  // ------------------------------------------------------------------
  const puedeEditar = () => !S.cuenta || S.cuenta.acceso !== false;
  function bloqueado() {
    if (puedeEditar()) return false;
    abrirCuenta();
    return true;
  }
  function diasHasta(ts) { return Math.ceil((new Date(ts) - new Date()) / 86400000); }

  function pintarCuenta() {
    $('btnAdmin').hidden = !(S.cuenta && S.cuenta.estado === 'admin');
    const c = S.cuenta, b = $('banner');
    if (!c) { b.hidden = true; return; }
    b.classList.remove('bad');
    if (c.estado === 'prueba') {
      const n = Math.max(0, diasHasta(c.prueba_hasta));
      b.innerHTML = `<span>🎁 Prueba gratis: te ${n === 1 ? 'queda' : 'quedan'} ${plural(n, 'día', 'días')}</span><b>Ver planes ›</b>`;
      b.hidden = false;
    } else if (c.estado === 'vencido' || c.estado === 'suspendido') {
      b.classList.add('bad');
      b.innerHTML = `<span>🔒 Tu cuenta no está activa. Podés ver tus datos pero no cargar nuevos.</span><b>Activar ›</b>`;
      b.hidden = false;
    } else if (c.estado === 'activo' && c.pago_hasta) {
      const n = Math.round((C.parse(c.pago_hasta) - C.parse(hoyISO())) / 86400000);
      if (n <= 3) { b.innerHTML = `<span>⏰ Tu suscripción vence ${n <= 0 ? 'hoy' : 'en ' + plural(n, 'día', 'días')}</span><b>Renovar ›</b>`; b.hidden = false; }
      else b.hidden = true;
    } else b.hidden = true;

    const est = { prueba: 'Prueba gratis', activo: 'Activa', vencido: 'Vencida', suspendido: 'Suspendida', admin: 'Administrador' }[c.estado] || c.estado;
    $('sEstado').textContent = est;
    document.querySelectorAll('#btnGuardarDia,#btnGuardarGasto').forEach(x => x.classList.toggle('locked', !c.acceso));
    if (c.app && c.app.nombre) document.querySelectorAll('.app-name').forEach(x => x.textContent = c.app.nombre);
  }

  function abrirCuenta() {
    pintarHojaCuenta();
    abrir('dlgCuenta');
    // trae el estado y el precio actualizados del servidor y repinta
    refrescarCuenta().then(() => { if ($('dlgCuenta').open) pintarHojaCuenta(); });
  }
  function pintarHojaCuenta() {
    const c = S.cuenta || {}; const app = c.app || {};
    const pill = $('cEstado');
    const est = { prueba: 'Prueba gratis', activo: 'Suscripción activa', vencido: 'Cuenta vencida', suspendido: 'Cuenta suspendida', admin: 'Administrador' }[c.estado] || 'Sin conexión';
    pill.textContent = est;
    pill.className = 'status-pill ' + (c.estado === 'activo' || c.estado === 'admin' ? 'good' : (c.estado === 'prueba' ? '' : 'bad'));
    let det = '';
    if (c.estado === 'prueba') det = `Tu prueba gratis termina el ${fechaLarga(C.iso(new Date(c.prueba_hasta)))}.`;
    else if (c.estado === 'activo') det = `Pagado hasta el ${fechaLarga(c.pago_hasta)}.`;
    else if (c.estado === 'vencido') det = 'Tus datos están guardados. Activá la suscripción para seguir cargando.';
    else if (c.estado === 'suspendido') det = 'Tu cuenta fue suspendida. Escribinos para reactivarla.';
    $('cDetalle').textContent = det;
    const $$ = n => (app.moneda || '$') + ' ' + Math.round(n || 0).toLocaleString('es-UY');
    $('cPrecio').textContent = $$(app.precio);
    const d = c.descuento;
    const conDesc = !!d && app.precio_lista != null && Number(app.precio) !== Number(app.precio_lista);
    $('cPrecioLista').hidden = !conDesc; $('cPrecioLista').textContent = conDesc ? $$(app.precio_lista) : '';
    $('cDesc').hidden = !d;
    if (d) $('cDesc').textContent = '🏷️ ' + (d.tipo === 'porcentaje' ? `${Math.round(d.valor)}% de descuento` : 'Precio especial') +
      (d.hasta ? ` hasta el ${fechaLarga(d.hasta)}` : '') + (d.nota ? ` · ${d.nota}` : '');
    $('cTexto').textContent = app.texto_pago || '';
    const wa = (app.whatsapp || '').replace(/\D/g, '');
    const msg = `Hola! Quiero activar mi cuenta de ${app.nombre || 'Recaudo'}. Mi email es ${c.email || S.user?.email || ''}`;
    $('cWa').hidden = !wa;
    $('cWa').href = `https://wa.me/${wa}?text=${encodeURIComponent(msg)}`;
    const mpActivo = !!app.mp_activo && c.estado !== 'admin';
    $('cMp').hidden = !mpActivo;
    if (mpActivo) {
      const auto = c.mp_estado === 'authorized';
      $('cMpOk').hidden = !auto;
      $('cMpAlta').hidden = auto;
      if (!$('cMpEmail').value) $('cMpEmail').value = c.email || (S.user && S.user.email) || '';
      $('cRefrescar').hidden = auto;
    } else $('cRefrescar').hidden = false;
  }
  async function llamarMp(cuerpo) {
    const { data, error } = await sb.functions.invoke('mercadopago', { body: cuerpo });
    if (error) {
      let msg = 'No se pudo conectar con Mercado Pago';
      try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch {}
      throw new Error(msg);
    }
    return data;
  }
  $('cMpBtn').addEventListener('click', async () => {
    const btn = $('cMpBtn'); const txt = btn.textContent;
    const email = $('cMpEmail').value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast('Escribí el email de tu cuenta de Mercado Pago'); return; }
    btn.disabled = true; btn.textContent = 'Abriendo Mercado Pago…';
    try {
      const r = await llamarMp({ accion: 'suscribir', email });
      if (r && r.url) location.href = r.url; else throw new Error('Mercado Pago no devolvió el link de pago');
    } catch (e) { toast(e.message); btn.disabled = false; btn.textContent = txt; }
  });
  $('cMpCancelar').addEventListener('click', async () => {
    if (!confirm('¿Cancelar el débito automático? Vas a poder usar la app hasta el día que ya tenés pago.')) return;
    try { await llamarMp({ accion: 'cancelar' }); await refrescarCuenta(); pintarHojaCuenta(); toast('Débito automático cancelado'); }
    catch (e) { toast(e.message); }
  });

  // ------------------------------------------------------------------
  // Utilidades de UI
  // ------------------------------------------------------------------
  let toastT;
  function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2800); }
  function abrir(id) { const d = $(id); if (!d.open) d.showModal(); }
  function cerrar(id) { const d = $(id); if (d.open) d.close(); }
  document.querySelectorAll('dialog.sheet').forEach(d => d.addEventListener('click', e => { if (e.target === d) d.close(); }));

  function confeti() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const box = $('confetti'); const cols = ['#F5A524', '#0E7C9A', '#129A63', '#7145D6', '#E5484D'];
    for (let i = 0; i < 90; i++) {
      const p = document.createElement('i');
      p.style.left = Math.random() * 100 + 'vw';
      p.style.background = cols[i % cols.length];
      p.style.animationDuration = 1.8 + Math.random() * 1.6 + 's';
      p.style.animationDelay = Math.random() * .5 + 's';
      box.appendChild(p);
    }
    setTimeout(() => box.innerHTML = '', 4200);
  }

  function pintarSync() {
    const b = $('syncBadge');
    const n = S.queue.length;
    if (!navigator.onLine) { b.textContent = n ? `Sin señal · ${n} por subir` : 'Sin señal'; b.hidden = false; }
    else if (S.sync === 'subiendo') { b.textContent = 'Guardando…'; b.hidden = false; }
    else if (n) { b.textContent = `${n} por subir`; b.hidden = false; }
    else b.hidden = true;
    $('sSync').textContent = n ? `${n} pendientes` : 'Todo guardado';
  }

  // ------------------------------------------------------------------
  // Navegación
  // ------------------------------------------------------------------
  const TITULOS = { inicio: 'Inicio', cargar: 'Cargar ingresos', resumen: 'Resumen', gastos: 'Gastos', depre: 'Depreciación del vehículo' };
  function ir(v) {
    S.view = v;
    document.querySelectorAll('.view').forEach(s => s.hidden = s.id !== 'v-' + v);
    document.querySelectorAll('#tabs button').forEach(b => { if (b.dataset.v === v) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    $('heroTitle').textContent = TITULOS[v];
    $('main').scrollTop = 0;
    pintar();
  }
  $('tabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) ir(b.dataset.v); });

  function pintar() {
    const nombre = (S.cuenta && S.cuenta.nombre) || '';
    $('heroSub').textContent = S.view === 'inicio' ? (nombre ? `Hola, ${nombre.split(' ')[0]} · ` : '') + cap(fechaLarga(hoyISO())) : '';
    if (S.view === 'inicio') pintarInicio();
    if (S.view === 'cargar') pintarCargar();
    if (S.view === 'resumen') pintarResumen();
    if (S.view === 'gastos') pintarGastos();
    if (S.view === 'depre') pintarDepre();
    pintarDepDot();
  }

  // ------------------------------------------------------------------
  // INICIO
  // ------------------------------------------------------------------
  function pintarInicio() {
    const hoy = hoyISO();
    const m = C.metricasMes(S.data, hoy);
    const CIRC = 326.7;

    $('ringFg').style.strokeDashoffset = CIRC * (1 - m.progreso);
    $('ringExp').style.strokeDashoffset = CIRC * (1 - Math.min(1, m.progresoEsperado));
    $('ring').classList.toggle('done', m.cumplido);
    $('ringPct').textContent = Math.floor(m.progreso * 100) + '%';
    const g = $('gGanancia'); g.textContent = fmtS(m.ganancia);
    g.className = 'big ' + (m.ganancia < 0 ? 'neg' : (m.ganancia >= m.objetivo && m.objetivo > 0 ? 'pos' : ''));
    $('gObjetivo').textContent = fmt(m.objetivo);

    // Mensaje principal
    const msg = $('gMsg'); msg.classList.remove('good');
    const sinDatos = m.ing.total === 0;
    if (m.cumplido) {
      msg.classList.add('good');
      msg.innerHTML = `🎉 <b>¡Objetivo del mes cumplido!</b> Cubriste los gastos y tus ${fmt(m.objetivo)}. ${m.extra > 0 ? `Ya llevás <b>${fmt(m.extra)} extra</b>. ` : ''}Todo lo que sumes ahora es ganancia libre.`;
    } else if (sinDatos) {
      msg.innerHTML = `Este mes necesitás facturar <b>${fmt(m.meta)}</b>: ${fmt(m.gastosEst)} de gastos + ${fmt(m.objetivo)} de objetivo. Eso es <b>${fmt(m.porDia)} por día</b> de trabajo. ¡Vamos!`;
    } else {
      const ideal = m.meta * m.progresoEsperado;
      const dif = m.ing.total - ideal;
      const margen = Math.max(200, m.meta / Math.max(1, m.diasLabMes) * 0.15);
      if (Math.abs(dif) <= margen) {
        msg.innerHTML = `👌 Vas <b>justo en ritmo</b>: llevás ${fmt(m.ing.total)} de los ${fmt(m.meta)} que necesitás facturar este mes. Mantené ${fmt(m.porDia)} por día y llegás.`;
        msg.classList.add('good');
      } else if (dif > 0) {
        msg.innerHTML = `💪 Vas <b>adelantado</b>: llevás ${fmt(m.ing.total)} de ${fmt(m.meta)}, ${fmt(dif)} por encima del ritmo que necesitás.`;
        msg.classList.add('good');
      } else {
        msg.innerHTML = `Llevás ${fmt(m.ing.total)} de ${fmt(m.meta)}: ${fmt(-dif)} por debajo del ritmo ideal. Quedan ${plural(m.diasRest, 'día', 'días')} de trabajo, ¡se recupera!`;
      }
    }
    if (S.prevCumplido === false && m.cumplido) { confeti(); toast('🎉 ¡Llegaste al objetivo del mes!'); }
    S.prevCumplido = m.cumplido;

    // Tiles
    $('tDia').textContent = fmt(m.porDia);
    $('tDiaSub').textContent = m.cumplido ? 'meta cumplida' : 'por día de trabajo';
    $('tSemana').textContent = fmt(m.porSemana);
    $('tSemanaSub').textContent = `esta semana: ${fmt(m.semana.total)}`;
    $('tResta').textContent = fmt(m.falta);
    $('tRestaSub').textContent = m.falta > 0 ? `en ${plural(m.diasRest, 'día', 'días')}` : 'listo ✅';

    // Hoy
    $('hoyIng').textContent = fmt(m.hoyIng);
    const metaHoy = m.cumplido ? 0 : m.porDia;
    $('hoyMeta').textContent = metaHoy > 0 ? `de ${fmt(metaHoy)}` : '';
    const pctHoy = metaHoy > 0 ? Math.min(1, m.hoyIng / metaHoy) : (m.hoyIng > 0 ? 1 : 0);
    $('hoyBar').style.width = (pctHoy * 100) + '%';
    $('hoyBar').parentElement.classList.toggle('done', pctHoy >= 1);
    let hm = '';
    if (m.cumplido) hm = m.hoyIng > 0 ? 'Todo lo de hoy es ganancia extra 🙌' : 'Objetivo cumplido: si salís hoy, es todo extra.';
    else if (!m.hoyLaboral) hm = 'Hoy es tu día libre. ¡Descansá! 😴';
    else if (m.hoyIng >= metaHoy) hm = '✅ Meta de hoy cumplida. Lo que sumes baja la meta de los próximos días.';
    else {
      const f = m.faltaHoy; const eq = [];
      if (m.ing.porViaje && f >= m.ing.porViaje * .5) { const v = Math.ceil(f / m.ing.porViaje); eq.push(`≈ ${plural(v, 'viaje', 'viajes')}`); }
      if (m.ing.porHora && f / m.ing.porHora >= .5) eq.push(`≈ ${(f / m.ing.porHora).toFixed(1).replace('.', ',')} h`);
      if (m.hoyIng > 0 && f < 150) hm = `¡Estás a <b>${fmt(f)}</b> de la meta de hoy! Un viaje más y listo.`;
      else hm = m.hoyIng > 0 ? `Te faltan <b>${fmt(f)}</b> para la meta de hoy${eq.length ? ' (' + eq.join(' · ') + ')' : ''}.`
                        : `La meta de hoy es <b>${fmt(f)}</b>${eq.length ? ' (' + eq.join(' · ') + ' a tu ritmo)' : ''}.`;
    }
    $('hoyMsg').innerHTML = hm;

    // Mensajes de aliento
    const ch = [];
    if (m.ing.dias >= 2 && !m.cumplido) {
      if (m.proyGanancia >= m.objetivo) ch.push(['🚀', `A este ritmo (${fmt(m.ing.promDia)} por día) cerrás el mes con <b>${fmt(m.proyGanancia)}</b> de ganancia: ${fmt(m.proyGanancia - m.objetivo)} más que tu objetivo.`]);
      else {
        const sube = m.porDia - m.ing.promDia;
        ch.push(['📈', `A este ritmo cerrás con <b>${fmtS(m.proyGanancia)}</b> de ganancia. Si subís tu promedio de ${fmt(m.ing.promDia)} a <b>${fmt(m.porDia)}</b> por día${sube > 0 ? ` (+${fmt(sube)})` : ''}, llegás al objetivo.`]);
      }
    }
    if (m.racha >= 3) ch.push(['🔥', `Llevás <b>${plural(m.racha, 'día', 'días')} seguidos</b> cargando ingresos. ¡Bien ahí!`]);
    if (m.ing.mejor && m.ing.dias >= 3 && m.ing.mejor.fecha === hoy) ch.push(['🏆', `¡Hoy es tu <b>mejor día del mes</b> con ${fmt(m.ing.mejor.total)}!`]);
    else if (m.ing.mejor && m.ing.dias >= 3) ch.push(['🏆', `Tu mejor día del mes: ${fechaLarga(m.ing.mejor.fecha)} con <b>${fmt(m.ing.mejor.total)}</b>. ¿Lo superás?`]);
    if (m.ing.porHora && m.ing.horas >= 4) ch.push(['⏱️', `Estás ganando <b>${fmt(m.ing.porHora)} por hora</b> este mes.`]);
    if (!S.data.ajustes.vehiculo) ch.push(['🚗', `¿Tu auto es eléctrico, a nafta o híbrido? Indicalo en <a href="#" data-go="ajustes">Ajustes</a> para ver el gasto de energía que corresponde.`]);
    if (S.data.fijos.length && S.data.fijos.every(f => !f.monto)) ch.push(['📝', `Cargá tus gastos fijos (seguro, patente…) en <a href="#" data-go="gastos">Gastos</a> para que la ganancia sea real.`]);
    $('cheers').innerHTML = ch.map(([e, t]) => `<div class="cheer"><span class="em">${e}</span><div>${t}</div></div>`).join('');

    // Mes
    $('mIng').textContent = fmt(m.ing.total);
    const tot = m.ing.total || 1;
    $('mSplitU').style.width = (m.ing.uber / tot * 100) + '%';
    $('mSplitC').style.width = (m.ing.cabify / tot * 100) + '%';
    $('mUber').textContent = fmt(m.ing.uber); $('mCabify').textContent = fmt(m.ing.cabify);
    $('mFijos').textContent = fmt(m.fijos); $('mVar').textContent = fmt(m.vari.total);
    const mg = $('mGan'); mg.textContent = fmtS(m.ganancia); mg.className = m.ganancia < 0 ? 'neg' : 'pos';
    $('sProm').textContent = m.ing.dias ? fmt(m.ing.promDia) : '–';
    $('sHora').textContent = m.ing.porHora ? fmt(m.ing.porHora) : '–';
    $('sViaje').textContent = m.ing.porViaje ? fmt(m.ing.porViaje) : '–';
    $('sDias').textContent = m.ing.dias;
    const pm = C.periodo(S.data, m.ini, m.fin);
    $('sKm').textContent = m.ing.porKm ? fmt(m.ing.porKm) : '–';
    $('sKmSub').textContent = m.ing.km ? `${fmtNum(m.ing.km)} km este mes` : 'cargá los km del día';
    $('sEnergiaKm').textContent = pm.energiaPorKm != null ? fmtDec(pm.energiaPorKm) : '–';
    $('sEnergiaKmSub').textContent = pm.energiaPorKm != null ? (S.data.ajustes.vehiculo === 'combustible' ? 'combustible' : (S.data.ajustes.vehiculo === 'hibrido' ? 'carga + combustible' : 'carga eléctrica')) : '';
    $('mNota').textContent = m.varEst > m.vari.total
      ? `Para la meta estimo ${fmt(m.varEst)} de gastos del mes (tu promedio de ${S.data.ajustes.vehiculo === 'combustible' ? 'combustible' : (S.data.ajustes.vehiculo === 'hibrido' ? 'carga, combustible' : 'cargas')}, lavados, etc.); llevás ${fmt(m.vari.total)}.`
      : '';
  }
  $('cheers').addEventListener('click', e => { const a = e.target.closest('[data-go]'); if (!a) return; e.preventDefault(); if (a.dataset.go === 'ajustes') abrirAjustes(); else ir(a.dataset.go); });
  $('btnCargarHoy').addEventListener('click', () => { S.fecha = hoyISO(); ir('cargar'); setTimeout(() => $('iUber').focus(), 50); });
  $('btnObjetivo').addEventListener('click', abrirAjustes);
  $('goalCard').addEventListener('dblclick', abrirAjustes);

  // ------------------------------------------------------------------
  // CARGAR
  // ------------------------------------------------------------------
  function pintarCargar() {
    const f = S.fecha, r = S.data.ingresos[f];
    const hoy = hoyISO();
    $('dTexto').textContent = f === hoy ? 'Hoy, ' + fechaCorta(f).slice(4) : (f === C.addDays(hoy, -1) ? 'Ayer, ' + fechaCorta(f).slice(4) : cap(fechaLarga(f)));
    $('dFecha').value = f;
    $('dNext').disabled = f >= hoy;
    $('dNext').style.opacity = f >= hoy ? .3 : 1;
    const v = x => x == null || x === 0 ? '' : String(x).replace('.', ',');
    $('iUber').value = r ? v(r.uber) : '';
    $('iCabify').value = r ? v(r.cabify) : '';
    $('iHoras').value = r ? v(r.horas) : '';
    $('iViajes').value = r && r.viajes ? r.viajes : '';
    $('iKm').value = r ? v(r.km) : '';
    $('btnBorrarDia').hidden = !r;
    $('btnGuardarDia').textContent = r ? 'Actualizar' : 'Guardar';
    totalCarga();

    const dias = Object.keys(S.data.ingresos).sort().reverse().slice(0, 10);
    $('ultDias').innerHTML = dias.length ? dias.map(d => {
      const x = S.data.ingresos[d]; const extra = [];
      extra.push(`Uber ${fmt(x.uber)} · Cabify ${fmt(x.cabify)}`);
      if (x.horas) extra.push(`${String(x.horas).replace('.', ',')} h`);
      return `<button class="item" data-f="${d}" type="button"><span class="ic">🚗</span><span class="tx"><b>${cap(fechaCorta(d))}</b><small>${extra.join(' · ')}</small></span><span class="am">${fmt(C.totalDia(x))}</span></button>`;
    }).join('') : '<div class="empty">Todavía no cargaste ningún día.</div>';
  }
  function totalCarga() {
    const u = C.parseMonto($('iUber').value) || 0, c = C.parseMonto($('iCabify').value) || 0;
    $('iTotal').textContent = fmt(u + c);
  }
  ['iUber', 'iCabify'].forEach(id => $(id).addEventListener('input', totalCarga));
  $('dPrev').addEventListener('click', () => { S.fecha = C.addDays(S.fecha, -1); pintarCargar(); });
  $('dNext').addEventListener('click', () => { if (S.fecha < hoyISO()) { S.fecha = C.addDays(S.fecha, 1); pintarCargar(); } });
  $('dFecha').addEventListener('change', e => { if (e.target.value) { S.fecha = e.target.value > hoyISO() ? hoyISO() : e.target.value; pintarCargar(); } });
  $('ultDias').addEventListener('click', e => { const b = e.target.closest('[data-f]'); if (b) { S.fecha = b.dataset.f; pintarCargar(); $('main').scrollTop = 0; } });

  $('fIngreso').addEventListener('submit', e => {
    e.preventDefault();
    if (bloqueado()) return;
    const leer = (id, entero) => { const t = $(id).value.trim(); if (!t) return 0; const n = C.parseMonto(t); return Number.isNaN(n) ? NaN : (entero ? Math.round(n) : n); };
    const uber = leer('iUber'), cabify = leer('iCabify'), horas = leer('iHoras'), viajes = leer('iViajes', true), km = leer('iKm');
    if ([uber, cabify, horas, viajes, km].some(Number.isNaN)) { toast('Revisá los números: hay un valor que no entiendo'); return; }
    if (horas > 24) { toast('Las horas no pueden ser más de 24'); return; }
    if (km > 2000) { toast('Revisá los kilómetros: el máximo es 2.000 por día'); return; }
    if (!uber && !cabify) { toast('Cargá al menos un ingreso de Uber o Cabify'); return; }
    const antes = C.metricasMes(S.data, hoyISO());
    const row = { fecha: S.fecha, uber, cabify, horas: horas || null, viajes: viajes || null, km: km || null };
    S.data.ingresos[S.fecha] = { uber, cabify, horas: row.horas, viajes: row.viajes, km: row.km };
    encolar({ t: 'ingreso', row });
    const m = C.metricasMes(S.data, hoyISO());
    let t = `Guardado: ${fmt(uber + cabify)}`;
    if (m.cumplido && !antes.cumplido) t = '🎉 ¡Objetivo del mes cumplido!';
    else if (!m.cumplido && S.fecha === hoyISO() && m.hoyIng >= m.porDia && m.porDia > 0) t = '✅ ¡Meta de hoy cumplida!';
    else if (!m.cumplido) t += ` · vas ${Math.floor(m.progreso * 100)}% de la meta del mes`;
    toast(t);
    if (S.fecha === hoyISO() && hoyISO() === C.finMes(hoyISO())) setTimeout(avisarDep, 1800);   // último día del mes
    if (m.cumplido && !antes.cumplido) confeti();
    S.prevCumplido = m.cumplido;
    if (S.fecha === hoyISO()) ir('inicio'); else pintarCargar();
  });
  $('btnBorrarDia').addEventListener('click', () => {
    if (bloqueado()) return;
    if (!confirm(`¿Borrar los ingresos del ${fechaLarga(S.fecha)}?`)) return;
    delete S.data.ingresos[S.fecha];
    encolar({ t: 'ingreso_del', fecha: S.fecha });
    toast('Día borrado'); pintarCargar();
  });

  // ------------------------------------------------------------------
  // RESUMEN
  // ------------------------------------------------------------------
  function rango(per, ref) {
    if (per === 'dia') return [ref, ref];
    if (per === 'semana') { const a = C.inicioSemana(ref); return [a, C.addDays(a, 6)]; }
    if (per === 'mes') return [C.inicioMes(ref), C.finMes(ref)];
    const y = ref.slice(0, 4); return [`${y}-01-01`, `${y}-12-31`];
  }
  function etiqueta(per, a, b) {
    const hoy = hoyISO();
    if (per === 'dia') return a === hoy ? 'Hoy' : cap(fechaLarga(a));
    if (per === 'semana') { const da = C.parse(a), db = C.parse(b); const esta = a === C.inicioSemana(hoy) ? 'Esta semana · ' : ''; return `${esta}${da.getDate()}/${da.getMonth() + 1} al ${db.getDate()}/${db.getMonth() + 1}`; }
    if (per === 'mes') { const d = C.parse(a); return cap(MESES[d.getMonth()]) + ' ' + d.getFullYear(); }
    return a.slice(0, 4);
  }
  function moverR(dir) {
    const r = S.rRef;
    if (S.rPer === 'dia') S.rRef = C.addDays(r, dir);
    else if (S.rPer === 'semana') S.rRef = C.addDays(r, 7 * dir);
    else if (S.rPer === 'mes') S.rRef = C.addMonths(r, dir);
    else S.rRef = `${+r.slice(0, 4) + dir}-01-01`;
    pintarResumen();
  }
  $('rPrev').addEventListener('click', () => moverR(-1));
  $('rNext').addEventListener('click', () => moverR(1));
  $('rSeg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; S.rPer = b.dataset.p; S.rRef = hoyISO(); pintarResumen(); });

  function pintarResumen() {
    document.querySelectorAll('#rSeg button').forEach(b => b.setAttribute('aria-selected', b.dataset.p === S.rPer));
    const [a, b] = rango(S.rPer, S.rRef);
    $('rLabel').textContent = etiqueta(S.rPer, a, b);
    $('rNext').style.opacity = b >= hoyISO() ? .3 : 1;
    const p = C.periodo(S.data, a, b);
    $('rIng').textContent = fmt(p.ing.total);
    const tot = p.ing.total || 1;
    $('rSplitU').style.width = (p.ing.uber / tot * 100) + '%';
    $('rSplitC').style.width = (p.ing.cabify / tot * 100) + '%';
    $('rUber').textContent = fmt(p.ing.uber); $('rCabify').textContent = fmt(p.ing.cabify);
    $('rIng2').textContent = fmt(p.ing.total);
    $('rFijos').textContent = fmt(p.fijos);
    $('rVar').textContent = fmt(p.vari.total);
    const rg = $('rGan'); rg.textContent = fmtS(p.ganancia); rg.className = p.ganancia < 0 ? 'neg' : 'pos';
    $('rDias').textContent = p.ing.dias;
    $('rProm').textContent = p.ing.dias ? fmt(p.ing.promDia) : '–';
    $('rHora').textContent = p.ing.porHora ? fmt(p.ing.porHora) : '–';
    $('rViaje').textContent = p.ing.porViaje ? fmt(p.ing.porViaje) : '–';
    $('rKm').textContent = p.ing.km ? fmtNum(p.ing.km) : '–';
    $('rKmSub').textContent = p.ing.porKm ? `${fmt(p.ing.porKm)} por km` : '';
    $('rEnergiaKm').textContent = p.energiaPorKm != null ? fmtDec(p.energiaPorKm) : '–';
    { const d = C.parse(C.inicioMes(S.rRef)); $('btnPdf').textContent = `📄 Resumen de ${MESES[d.getMonth()]} en PDF`; }
    grafico(a, b);

    // detalle
    let html = '';
    if (S.rPer === 'anio') {
      $('rListTitle').textContent = 'Por mes';
      for (let k = 11; k >= 0; k--) {
        const ini = `${a.slice(0, 4)}-${C.pad(k + 1)}-01`; if (ini > hoyISO()) continue;
        const pm = C.periodo(S.data, ini, C.finMes(ini));
        if (!pm.ing.total && !pm.vari.total) continue;
        html += `<button class="item" type="button" data-mes="${ini}"><span class="ic">📅</span><span class="tx"><b>${cap(MESES[k])}</b><small>${plural(pm.ing.dias, 'día', 'días')} · gastos ${fmt(pm.gastos)}</small></span><span class="am">${fmt(pm.ing.total)}<small class="${pm.ganancia < 0 ? 'neg' : ''}">ganancia ${fmtS(pm.ganancia)}</small></span></button>`;
      }
    } else {
      $('rListTitle').textContent = 'Detalle';
      const dias = Object.keys(S.data.ingresos).filter(d => d >= a && d <= b).sort().reverse();
      html = dias.map(d => { const x = S.data.ingresos[d]; return `<button class="item" data-f="${d}" type="button"><span class="ic">🚗</span><span class="tx"><b>${cap(fechaCorta(d))}</b><small>Uber ${fmt(x.uber)} · Cabify ${fmt(x.cabify)}${x.horas ? ' · ' + String(x.horas).replace('.', ',') + ' h' : ''}${x.viajes ? ' · ' + x.viajes + ' viajes' : ''}${x.km ? ' · ' + fmtNum(x.km) + ' km' : ''}</small></span><span class="am">${fmt(C.totalDia(x))}</span></button>`; }).join('');
      html += p.vari.items.map(g => `<div class="item warn"><span class="ic">${CATS[g.categoria][0]}</span><span class="tx"><b>${CATS[g.categoria][1]}</b><small>${cap(fechaCorta(g.fecha))}${g.nota ? ' · ' + esc(g.nota) : ''}</small></span><span class="am">− ${fmt(g.monto)}</span></div>`).join('');
    }
    $('rList').innerHTML = html || '<div class="empty">Sin movimientos en este período.</div>';
  }
  $('rList').addEventListener('click', e => {
    const f = e.target.closest('[data-f]'); if (f) { S.fecha = f.dataset.f; ir('cargar'); return; }
    const m = e.target.closest('[data-mes]'); if (m) { S.rPer = 'mes'; S.rRef = m.dataset.mes; pintarResumen(); }
  });

  $('btnPdf').addEventListener('click', () => generarPdf($('btnPdf'), C.inicioMes(S.rRef)));
  $('btnPdfInicio').addEventListener('click', () => generarPdf($('btnPdfInicio'), C.inicioMes(hoyISO())));
  async function generarPdf(btn, mesIni) {
    const txt = btn.textContent;
    btn.disabled = true; btn.textContent = 'Generando PDF…';
    try {
      const { blob, archivo, titulo } = await window.RecaudoPDF.generar({ data: S.data, cuenta: S.cuenta, mesIni });
      const file = new File([blob], archivo, { type: 'application/pdf' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: titulo }); return; }
        catch (e) { if (e && e.name === 'AbortError') return; }
      }
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = archivo; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('PDF descargado');
    } catch (e) {
      console.error(e); toast(navigator.onLine ? 'No se pudo generar el PDF' : 'Para el primer PDF necesitás conexión');
    } finally { btn.disabled = false; btn.textContent = txt; }
  }

  function grafico(a, b) {
    const box = $('rChart');
    const barras = [];
    if (S.rPer === 'dia') { box.innerHTML = ''; return; }
    if (S.rPer === 'anio') {
      for (let k = 0; k < 12; k++) {
        const ini = `${a.slice(0, 4)}-${C.pad(k + 1)}-01`; const r = C.ingresosRango(S.data.ingresos, ini, C.finMes(ini));
        barras.push({ l: MESES[k].slice(0, 1).toUpperCase(), t: cap(MESES[k]) + ' ' + a.slice(0, 4), u: r.uber, c: r.cabify, hoy: ini === C.inicioMes(hoyISO()), futuro: ini > hoyISO() });
      }
    } else {
      for (let d = a; d <= b; d = C.addDays(d, 1)) {
        const x = S.data.ingresos[d] || {}; const day = C.parse(d);
        const l = S.rPer === 'semana' ? 'LMMJVSD'[(day.getDay() + 6) % 7] : (day.getDate() % 5 === 0 || day.getDate() === 1 ? String(day.getDate()) : '');
        barras.push({ l, t: cap(fechaCorta(d)), u: C.num(x.uber), c: C.num(x.cabify), hoy: d === hoyISO(), futuro: d > hoyISO() });
      }
    }
    // línea de meta diaria (o mensual en el año)
    let meta = 0;
    if (S.rRef.slice(0, 7) === hoyISO().slice(0, 7) || S.rPer !== 'mes') {
      const mm = C.metricasMes(S.data, hoyISO());
      meta = S.rPer === 'anio' ? mm.meta : (mm.cumplido ? 0 : mm.porDia);
    }
    const max = Math.max(meta, ...barras.map(x => x.u + x.c), 1);
    const W = 320, H = 150, top = 8, bot = 18, n = barras.length, gw = W / n, bw = Math.max(3, Math.min(26, gw * .64));
    const y = v => top + (H - top - bot) * (1 - v / max);
    let s = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Ingresos por ${S.rPer === 'anio' ? 'mes' : 'día'}">`;
    s += `<line class="gl" x1="0" x2="${W}" y1="${H - bot}" y2="${H - bot}"/>`;
    barras.forEach((x, i) => {
      const cx = gw * i + gw / 2, x0 = cx - bw / 2;
      if (x.hoy) s += `<rect class="today-bar" x="${gw * i}" y="${top}" width="${gw}" height="${H - top - bot}"/>`;
      const hu = (H - top - bot) * x.u / max, hc = (H - top - bot) * x.c / max;
      if (hu > 0) s += `<rect class="bu" data-i="${i}" x="${x0}" y="${H - bot - hu}" width="${bw}" height="${hu}" rx="2"/>`;
      if (hc > 0) s += `<rect class="bc" data-i="${i}" x="${x0}" y="${H - bot - hu - hc}" width="${bw}" height="${hc}" rx="2"/>`;
      if (x.l) s += `<text class="ax" x="${cx}" y="${H - 4}" text-anchor="middle">${x.l}</text>`;
      s += `<rect class="hit" data-i="${i}" x="${gw * i}" y="0" width="${gw}" height="${H}"/>`;
    });
    if (meta > 0) s += `<line class="meta" x1="0" x2="${W}" y1="${y(meta)}" y2="${y(meta)}"/>`;
    s += '</svg>';
    box.innerHTML = '<div class="tip" id="rTip" hidden></div>' + s +
      `<div class="small muted chart-foot"><span>${meta > 0 ? `- - - meta ${S.rPer === 'anio' ? 'del mes' : 'por día'}: ${fmt(meta)}` : ''}</span></div>`;
    // barra elegida: se mantiene hasta que se elige otra (o se cambia de período)
    const clave = S.rPer + '|' + a;
    if (S.rSelClave !== clave) { S.rSelClave = clave; S.rSel = null; }
    S.rBarras = barras; S.rW = W;
    marcarBarra(S.rSel);
  }
  function marcarBarra(i) {
    const box = $('rChart'), tip = $('rTip'); if (!tip) return;
    const barras = S.rBarras || [];
    const x = i == null ? null : barras[i];
    box.classList.toggle('has-sel', !!x);
    box.querySelectorAll('.bu,.bc').forEach(el => el.classList.toggle('sel', !!x && +el.dataset.i === i));
    if (!x) { tip.className = 'tip vacio'; tip.style.left = ''; tip.innerHTML = '👆 Tocá una barra para ver el monto'; tip.hidden = false; return; }
    tip.className = 'tip';
    S.rSel = i;
    const tot = x.u + x.c;
    tip.innerHTML = `<small>${esc(x.t)}</small><b>${tot ? fmt(tot) : (x.futuro ? 'Todavía no llegó' : 'Sin ingresos')}</b>` +
      (tot ? `<span><i class="dot uber"></i>${fmt(x.u)} <i class="dot cabify"></i>${fmt(x.c)}</span>` : '');
    tip.hidden = false;
    // ubicar el cartel sobre la barra, sin salirse de la tarjeta
    const n = barras.length, pct = (i + .5) / n;
    const bw = box.clientWidth, tw = tip.offsetWidth;
    const left = Math.max(0, Math.min(bw - tw, pct * bw - tw / 2));
    tip.style.left = left + 'px';
    tip.style.setProperty('--flecha', Math.max(10, Math.min(tw - 10, pct * bw - left)) + 'px');
  }
  {
    const elegir = e => { const h = e.target.closest && e.target.closest('.hit'); if (h) marcarBarra(+h.dataset.i); };
    $('rChart').addEventListener('click', elegir);
    $('rChart').addEventListener('pointermove', e => { if (e.pointerType === 'mouse') elegir(e); });
  }

  // ------------------------------------------------------------------
  // DEPRECIACIÓN DEL VEHÍCULO (fondo de ahorro mes a mes)
  // ------------------------------------------------------------------
  const DEP_PCTS = [5, 10, 15, 20];
  const depPct = () => +(S.data.ajustes.dep_porcentaje || 10);
  const ingresosMes = ini => C.ingresosRango(S.data.ingresos, ini, C.finMes(ini)).total;
  const nombreMes = ini => { const d = C.parse(ini); return cap(MESES[d.getMonth()]) + ' ' + d.getFullYear(); };
  // Meses con ingresos, desde el primero hasta el último "cerrado".
  // El mes actual se puede decidir recién el último día, una vez cargado ese día.
  function mesesDep() {
    const fechas = Object.keys(S.data.ingresos).filter(f => C.totalDia(S.data.ingresos[f]) > 0).sort();
    const decididos = Object.keys(S.data.dep || {}).sort();
    const primero = [fechas[0], decididos[0]].filter(Boolean).sort()[0];
    if (!primero) return [];
    const hoy = hoyISO(), mesHoy = C.inicioMes(hoy);
    const actualCerrable = hoy === C.finMes(hoy) && !!S.data.ingresos[hoy];
    const out = [];
    for (let m = C.inicioMes(primero); m <= mesHoy; m = C.addMonths(m, 1)) {
      const dec = S.data.dep[m];
      const ing = ingresosMes(m);
      if (m === mesHoy && !actualCerrable && !dec) continue;
      if (!dec && !ing) continue;
      out.push({ mes: m, ing, dec });
    }
    return out;
  }
  const pendientesDep = () => mesesDep().filter(x => !x.dec);
  function pintarDepDot() { const d = $('depDot'); if (d) d.hidden = !pendientesDep().length; }

  let dq = null;   // mes que se está decidiendo
  function abrirDep(mes) {
    const ing = ingresosMes(mes), dec = S.data.dep[mes];
    dq = { mes, ing, pct: dec && dec.aporto ? dec.porcentaje : depPct() };
    const d = C.parse(mes);
    $('dqTitulo').textContent = `Cierre de ${MESES[d.getMonth()]}${d.getFullYear() !== C.parse(hoyISO()).getFullYear() ? ' ' + d.getFullYear() : ''}`;
    $('dqIng').textContent = fmt(ing);
    pintarDq();
    abrir('dlgDep');
  }
  function pintarDq() {
    const pcts = [...new Set([...DEP_PCTS, dq.pct])].sort((a, b) => a - b);
    $('dqChips').innerHTML = pcts.map(p => `<button type="button" role="radio" data-p="${p}" aria-checked="${p === dq.pct}">${String(p).replace('.', ',')}%</button>`).join('');
    $('dqPctTxt').textContent = String(dq.pct).replace('.', ',') + '%';
    $('dqMonto').textContent = fmt(Math.round(dq.ing * dq.pct / 100));
  }
  $('dqChips').addEventListener('click', e => { const b = e.target.closest('[data-p]'); if (!b) return; dq.pct = +b.dataset.p; pintarDq(); });
  function decidirDep(aporto) {
    if (!dq || bloqueado()) return;
    const row = { mes: dq.mes, ingresos: Math.round(dq.ing), porcentaje: dq.pct, monto: aporto ? Math.round(dq.ing * dq.pct / 100) : 0, aporto, decidido: new Date().toISOString() };
    S.data.dep[dq.mes] = mapDep(row);
    encolar({ t: 'dep', row });
    cerrar('dlgDep');
    toast(aporto ? `🐷 Sumaste ${fmt(row.monto)} a tu fondo` : 'Anotado: este mes no aportaste');
    dq = null;
    pintar();
    setTimeout(avisarDep, 600);   // si quedan otros meses sin decidir
  }
  $('dqSi').addEventListener('click', () => decidirDep(true));
  $('dqNo').addEventListener('click', () => decidirDep(false));

  // Aviso automático al abrir la app: una vez por día y por mes pendiente
  function avisarDep() {
    if (!S.user || !puedeEditar() || $('dlgDep').open || document.querySelector('dialog[open]')) return;
    const p = pendientesDep(); if (!p.length) return;
    const mes = p[p.length - 1].mes;
    const k = K() + '.depAviso';
    let vistos = {}; try { vistos = JSON.parse(localStorage.getItem(k) || '{}'); } catch {}
    if (vistos[mes] === hoyISO()) return;
    vistos[mes] = hoyISO(); try { localStorage.setItem(k, JSON.stringify(vistos)); } catch {}
    abrirDep(mes);
  }

  function pintarDepre() {
    const meses = mesesDep();
    const aportes = meses.filter(x => x.dec && x.dec.aporto);
    const total = aportes.reduce((t, x) => t + x.dec.monto, 0);
    const decididos = meses.filter(x => x.dec).length;
    $('depTotal').textContent = fmt(total);
    $('depSub').textContent = decididos
      ? `Aportaste ${aportes.length} de ${plural(decididos, 'mes', 'meses')}`
      : 'Todavía no hay meses cerrados';
    // proyección con el promedio de los meses decididos
    const prom = aportes.length ? total / aportes.length : 0;
    const base = prom || (meses.length ? ingresosMes(meses[meses.length - 1].mes) * depPct() / 100 : 0);
    $('depProy').innerHTML = base > 0 ? `
      <div class="lbl">${prom ? 'Si seguís aportando' : 'Si aportás'} ${fmt(base)} por mes, vas a juntar</div>
      <div class="dep-proy-row">
        <div><span>En 1 año</span><b>${fmt(total + base * 12)}</b></div>
        <div><span>En 3 años</span><b>${fmt(total + base * 36)}</b></div>
        <div><span>En 4 años</span><b>${fmt(total + base * 48)}</b></div>
      </div>` : '<div class="lbl">Cuando cierres tu primer mes vas a ver acá cuánto podrías juntar en 3 y 4 años.</div>';

    const pend = meses.filter(x => !x.dec);
    const bp = $('depPend');
    bp.hidden = !pend.length;
    if (pend.length) {
      const u = pend[pend.length - 1];
      bp.innerHTML = `<span class="ic">🗓️</span><span class="tx"><b>${pend.length > 1 ? `Tenés ${pend.length} meses sin decidir` : `Cerraste ${MESES[C.parse(u.mes).getMonth()]}`}</b><small>Ingresaste ${fmt(u.ing)} · sugerido ${fmt(u.ing * depPct() / 100)}</small></span><span class="go">Decidir ›</span>`;
      bp.dataset.mes = u.mes;
    }

    // gráfica: aporte de cada mes (últimos 12)
    const ult = meses.slice(-12);
    if (!ult.length) $('depChart').innerHTML = '<div class="empty">Tus aportes mes a mes van a aparecer acá.</div>';
    else {
      const max = Math.max(1, ...ult.map(x => x.dec ? x.dec.monto : x.ing * depPct() / 100));
      const W = 320, H = 130, top = 16, bot = 18, n = Math.max(ult.length, 6), gw = W / n, bw = Math.min(30, gw * .62);
      let g = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Aportes por mes">`;
      g += `<line class="gl" x1="0" x2="${W}" y1="${H - bot}" y2="${H - bot}"/>`;
      ult.forEach((x, i) => {
        const cx = gw * i + gw / 2;
        const v = x.dec ? x.dec.monto : x.ing * depPct() / 100;
        const h = Math.max(3, (H - top - bot) * v / max);
        const cls = !x.dec ? 'pe' : (x.dec.aporto ? 'si' : 'no');
        if (cls === 'no') g += `<text class="nx" x="${cx}" y="${H - bot - 6}" text-anchor="middle">✕</text>`;
        else g += `<rect class="${cls}" x="${cx - bw / 2}" y="${H - bot - h}" width="${bw}" height="${h}" rx="3"/>`;
        if (cls === 'si') g += `<text class="vl" x="${cx}" y="${H - bot - h - 4}" text-anchor="middle">${v >= 1000 ? (v / 1000).toFixed(1).replace('.', ',') + 'k' : Math.round(v)}</text>`;
        const mm = C.parse(x.mes);
        g += `<text class="ax" x="${cx}" y="${H - 4}" text-anchor="middle">${MESES[mm.getMonth()].slice(0, 3)}</text>`;
      });
      $('depChart').innerHTML = g + '</svg>';
    }

    // lista
    $('depList').innerHTML = meses.length ? [...meses].reverse().map(x => {
      const cambio = x.dec && x.dec.aporto && Math.abs(Math.round(x.ing) - x.dec.ingresos) >= 1;
      if (!x.dec) return `<button class="item" type="button" data-dm="${x.mes}"><span class="ic dep-ic pe">⏳</span><span class="tx"><b>${nombreMes(x.mes)}</b><small>Ingresaste ${fmt(x.ing)} · falta decidir</small></span><span class="am dep-am pe">Decidir</span></button>`;
      if (x.dec.aporto) return `<button class="item" type="button" data-dm="${x.mes}"><span class="ic dep-ic si">✅</span><span class="tx"><b>${nombreMes(x.mes)}</b><small>${cambio ? `⚠️ Cargaste ingresos después · tocá para actualizar` : `${String(x.dec.porcentaje).replace('.', ',')}% de ${fmt(x.dec.ingresos)}`}</small></span><span class="am dep-am si">+ ${fmt(x.dec.monto)}</span></button>`;
      return `<button class="item" type="button" data-dm="${x.mes}"><span class="ic dep-ic no">✕</span><span class="tx"><b>${nombreMes(x.mes)}</b><small>Ingresaste ${fmt(x.dec.ingresos)}</small></span><span class="am dep-am no">No aportó</span></button>`;
    }).join('') : '<div class="empty">Cuando termine tu primer mes con ingresos te vamos a preguntar si querés apartar el ' + depPct() + '%.</div>';

    // % sugerido
    $('depPctChips').innerHTML = [...new Set([...DEP_PCTS, depPct()])].sort((a, b) => a - b)
      .map(p => `<button type="button" role="radio" data-p="${p}" aria-checked="${p === depPct()}">${String(p).replace('.', ',')}%</button>`).join('');
  }
  $('depPend').addEventListener('click', () => abrirDep($('depPend').dataset.mes));
  $('depList').addEventListener('click', e => { const b = e.target.closest('[data-dm]'); if (b) abrirDep(b.dataset.dm); });
  $('depPctChips').addEventListener('click', e => {
    const b = e.target.closest('[data-p]'); if (!b || bloqueado()) return;
    S.data.ajustes.dep_porcentaje = +b.dataset.p;
    encolar({ t: 'ajustes', row: { dep_porcentaje: +b.dataset.p } });
    pintarDepre(); toast(`Te vamos a sugerir apartar el ${b.dataset.p}%`);
  });

  // ------------------------------------------------------------------
  // GASTOS
  // ------------------------------------------------------------------
  function pintarGastos() {
    const a = S.gMes, b = C.finMes(a); const d = C.parse(a);
    const lab = cap(MESES[d.getMonth()]) + ' ' + d.getFullYear();
    $('gLabel').textContent = lab; $('gLabel2').textContent = MESES[d.getMonth()];
    $('gNext').style.opacity = a >= C.inicioMes(hoyISO()) ? .3 : 1;
    const fm = C.fijosMensual(S.data.fijos); const v = C.variablesRango(S.data.gastos, a, b);
    $('gFijosM').textContent = fmt(fm); $('gVarM').textContent = fmt(v.total); $('gTotM').textContent = fmt(fm + v.total);
    if (!$('gFecha').value) $('gFecha').value = hoyISO();
    const veh = S.data.ajustes.vehiculo;
    const ocultar = veh === 'electrico' ? 'combustible' : (veh === 'combustible' ? 'carga' : null);
    if (S.cat === ocultar) S.cat = veh === 'combustible' ? 'combustible' : 'carga';
    document.querySelectorAll('#gCats button').forEach(x => { x.hidden = x.dataset.cat === ocultar; x.setAttribute('aria-checked', x.dataset.cat === S.cat); });

    $('gList').innerHTML = v.items.length ? v.items.map(g => `<div class="item"><span class="ic">${CATS[g.categoria][0]}</span><span class="tx"><b>${CATS[g.categoria][1]}</b><small>${cap(fechaCorta(g.fecha))}${g.nota ? ' · ' + esc(g.nota) : ''}</small></span><span class="am">${fmt(g.monto)}</span><button class="x" type="button" data-del="${g.id}" aria-label="Borrar gasto"><svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button></div>`).join('')
      : '<div class="empty">Sin gastos cargados este mes.</div>';

    $('fList').innerHTML = S.data.fijos.length ? S.data.fijos.map(f => {
      const eq = f.periodo === 'anual' ? `${fmt(f.monto)} por año → ${fmt(f.monto / 12)} por mes` : 'por mes';
      return `<button class="item${f.monto ? '' : ' warn'}" type="button" data-fijo="${f.id}"><span class="ic">${f.periodo === 'anual' ? '🗓️' : '🔁'}</span><span class="tx"><b>${esc(f.nombre)}</b><small>${f.monto ? eq : 'Tocá para completar el monto'}</small></span><span class="am">${f.monto ? fmt(f.periodo === 'anual' ? f.monto / 12 : f.monto) : 'Completar'}<small>${f.monto ? 'al mes' : ''}</small></span></button>`;
    }).join('') : '<div class="empty">Agregá tu seguro, patente, gastos de empresa…</div>';
  }
  $('gPrev').addEventListener('click', () => { S.gMes = C.addMonths(S.gMes, -1); pintarGastos(); });
  $('gNext').addEventListener('click', () => { if (S.gMes < C.inicioMes(hoyISO())) { S.gMes = C.addMonths(S.gMes, 1); pintarGastos(); } });
  $('gCats').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { S.cat = b.dataset.cat; pintarGastos(); } });
  $('fGasto').addEventListener('submit', e => {
    e.preventDefault();
    if (bloqueado()) return;
    const monto = C.parseMonto($('gMonto').value);
    if (!(monto > 0)) { toast('Ingresá el monto del gasto'); $('gMonto').focus(); return; }
    const fecha = $('gFecha').value || hoyISO();
    const row = { id: uuid(), fecha, categoria: S.cat, monto, nota: $('gNota').value.trim() || null, creado: new Date().toISOString() };
    S.data.gastos.push(row);
    encolar({ t: 'gasto', row });
    $('gMonto').value = ''; $('gNota').value = '';
    S.gMes = C.inicioMes(fecha);
    toast(`${CATS[S.cat][1]}: ${fmt(monto)} agregado`);
    pintarGastos();
  });
  $('gList').addEventListener('click', e => {
    const b = e.target.closest('[data-del]'); if (!b) return;
    if (bloqueado()) return;
    const g = S.data.gastos.find(x => x.id === b.dataset.del); if (!g) return;
    if (!confirm(`¿Borrar ${CATS[g.categoria][1].toLowerCase()} de ${fmt(g.monto)}?`)) return;
    S.data.gastos = S.data.gastos.filter(x => x.id !== g.id);
    encolar({ t: 'gasto_del', id: g.id });
    pintarGastos();
  });

  // Gastos fijos
  let fjPeriodo = 'anual';
  function eqFijo() {
    const m = C.parseMonto($('fjMonto').value) || 0;
    $('fjEq').textContent = fjPeriodo === 'anual' && m ? `Equivale a ${fmt(m / 12)} por mes` : '';
    document.querySelectorAll('#fjPeriodo button').forEach(b => b.setAttribute('aria-selected', b.dataset.p === fjPeriodo));
  }
  function abrirFijo(f) {
    S.fijoEdit = f || null;
    $('fijoTitulo').textContent = f ? 'Editar gasto fijo' : 'Nuevo gasto fijo';
    $('fjNombre').value = f ? f.nombre : '';
    $('fjMonto').value = f && f.monto ? String(f.monto).replace('.', ',') : '';
    fjPeriodo = f ? f.periodo : 'mensual';
    $('btnBorrarFijo').hidden = !f;
    eqFijo(); abrir('dlgFijo');
    setTimeout(() => (f ? $('fjMonto') : $('fjNombre')).focus(), 80);
  }
  $('fjMonto').addEventListener('input', eqFijo);
  $('fjPeriodo').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { fjPeriodo = b.dataset.p; eqFijo(); } });
  $('btnNuevoFijo').addEventListener('click', () => { if (!bloqueado()) abrirFijo(null); });
  $('fList').addEventListener('click', e => { const b = e.target.closest('[data-fijo]'); if (b && !bloqueado()) abrirFijo(S.data.fijos.find(f => f.id === b.dataset.fijo)); });
  $('btnGuardarFijo').addEventListener('click', () => {
    const nombre = $('fjNombre').value.trim();
    const t = $('fjMonto').value.trim(); const monto = t ? C.parseMonto(t) : 0;
    if (!nombre) { toast('Poné un nombre'); return; }
    if (Number.isNaN(monto)) { toast('Revisá el monto'); return; }
    let row;
    if (S.fijoEdit) { Object.assign(S.fijoEdit, { nombre, monto, periodo: fjPeriodo }); row = S.fijoEdit; }
    else { row = { id: uuid(), nombre, monto, periodo: fjPeriodo, orden: S.data.fijos.length + 1, creado: new Date().toISOString() }; S.data.fijos.push(row); }
    encolar({ t: 'fijo', row: { id: row.id, nombre: row.nombre, monto: row.monto, periodo: row.periodo, orden: row.orden || 0 } });
    cerrar('dlgFijo'); toast('Gasto fijo guardado'); pintar();
  });
  $('btnBorrarFijo').addEventListener('click', () => {
    const f = S.fijoEdit; if (!f) return;
    if (!confirm(`¿Eliminar "${f.nombre}"?`)) return;
    S.data.fijos = S.data.fijos.filter(x => x.id !== f.id);
    encolar({ t: 'fijo_del', id: f.id });
    cerrar('dlgFijo'); pintar();
  });

  // ------------------------------------------------------------------
  // NOTIFICACIONES (recordatorio diario)
  // ------------------------------------------------------------------
  const pushSoportado = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  function claveABytes(b64) {
    const pad = '='.repeat((4 - b64.length % 4) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, ch => ch.charCodeAt(0));
  }
  async function activarPush() {
    if (!pushSoportado()) throw new Error('Este celular no permite notificaciones desde aquí. En iPhone, primero agregá la app a la pantalla de inicio.');
    if (!navigator.onLine) throw new Error('Necesitás conexión para activar el recordatorio');
    const permiso = await Notification.requestPermission();
    if (permiso !== 'granted') throw new Error('Sin permiso de notificaciones no podemos recordarte. Podés habilitarlo en la configuración del navegador.');
    const reg = await navigator.serviceWorker.ready;
    const r = await fetch(CFG.SUPABASE_URL + '/functions/v1/recordatorios', { headers: { apikey: CFG.SUPABASE_ANON_KEY } });
    const { clave } = await r.json();
    if (!clave) throw new Error('No se pudo activar el recordatorio');
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: claveABytes(clave) });
    const j = sub.toJSON();
    const { error } = await sb.from('push_suscripciones').upsert({ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, user_id: S.user.id });
    if (error) throw new Error('No se pudo activar el recordatorio');
  }
  async function desactivarPush() {
    if (!pushSoportado()) return;
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = reg && await reg.pushManager.getSubscription();
    if (!sub) return;
    await sb.from('push_suscripciones').delete().eq('endpoint', sub.endpoint);
    await sub.unsubscribe();
  }

  // ------------------------------------------------------------------
  // AJUSTES
  // ------------------------------------------------------------------
  let diasSel = [], vehSel = null;
  function pintarDias() {
    document.querySelectorAll('#sDiasT button').forEach(b => b.setAttribute('aria-pressed', diasSel.includes(+b.dataset.d)));
    document.querySelectorAll('#sVeh button').forEach(b => b.setAttribute('aria-selected', b.dataset.veh === vehSel));
  }
  $('sVeh').addEventListener('click', e => { const b = e.target.closest('button'); if (b) { vehSel = b.dataset.veh; pintarDias(); } });
  function abrirAjustes() {
    $('sObjetivo').value = Math.round(S.data.ajustes.objetivo).toLocaleString('es-UY');
    diasSel = [...(S.data.ajustes.dias_trabajo || [])]; vehSel = S.data.ajustes.vehiculo || null; pintarDias();
    $('sRecOn').checked = !!S.data.ajustes.recordatorio;
    $('sRecHora').value = S.data.ajustes.recordatorio || '21:00';
    $('sRecHora').disabled = !$('sRecOn').checked;
    if (!pushSoportado()) $('sRecInfo').textContent = 'Este celular no permite notificaciones desde aquí. En iPhone, primero agregá la app a la pantalla de inicio.';
    $('sNombre').value = (S.cuenta && S.cuenta.nombre) || '';
    $('sTel').value = (S.cuenta && S.cuenta.telefono) || '';
    $('sEmail').textContent = S.user ? S.user.email : '';
    $('sVersion').textContent = `Recaudo ${VERSION}`;
    pintarSync(); pintarCuenta();
    abrir('dlgAjustes');
  }
  $('btnAjustes').addEventListener('click', abrirAjustes);
  $('sDiasT').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; const d = +b.dataset.d; diasSel = diasSel.includes(d) ? diasSel.filter(x => x !== d) : [...diasSel, d].sort(); pintarDias(); });
  $('sRecOn').addEventListener('change', () => { $('sRecHora').disabled = !$('sRecOn').checked; });
  $('btnGuardarAjustes').addEventListener('click', async () => {
    if (bloqueado()) return;
    const obj = C.parseMonto($('sObjetivo').value);
    if (Number.isNaN(obj)) { toast('Revisá el objetivo'); return; }
    if (!diasSel.length) { toast('Elegí al menos un día de trabajo'); return; }
    let recordatorio = $('sRecOn').checked ? ($('sRecHora').value || '21:00') : null;
    const antes = S.data.ajustes.recordatorio || null;
    if (recordatorio && !antes) {
      try { await activarPush(); }
      catch (e) { toast(String(e.message || e)); recordatorio = null; $('sRecOn').checked = false; $('sRecHora').disabled = true; return; }
    } else if (!recordatorio && antes) {
      desactivarPush().catch(() => {});
    }
    S.data.ajustes = { ...S.data.ajustes, objetivo: obj, dias_trabajo: diasSel, vehiculo: vehSel, recordatorio };
    encolar({ t: 'ajustes', row: { objetivo: obj, dias_trabajo: diasSel, vehiculo: vehSel, recordatorio } });
    cerrar('dlgAjustes');
    toast(recordatorio && !antes ? `Listo: te recordamos a las ${recordatorio}` : `Objetivo del mes: ${fmt(obj)}`);
    S.prevCumplido = null; pintar();
  });
  $('btnGuardarPerfil').addEventListener('click', async () => {
    const nombre = $('sNombre').value.trim() || null, telefono = $('sTel').value.trim() || null;
    const { error } = await sb.from('perfiles').update({ nombre, telefono }).eq('id', S.user.id);
    if (error) { toast(esRed(error) ? 'Sin conexión: probá más tarde' : 'No se pudo guardar'); return; }
    if (S.cuenta) Object.assign(S.cuenta, { nombre, telefono }); guardarLocal();
    toast('Datos guardados'); pintar();
  });
  $('btnCuenta').addEventListener('click', () => { cerrar('dlgAjustes'); abrirCuenta(); });
  $('banner').addEventListener('click', abrirCuenta);
  $('cRefrescar').addEventListener('click', async () => {
    await refrescarCuenta();
    if (S.cuenta && S.cuenta.acceso) { cerrar('dlgCuenta'); toast('¡Cuenta activa! Gracias 🙌'); vaciarCola(); }
    else { abrirCuenta(); toast('Todavía figura sin activar'); }
  });
  $('btnSync').addEventListener('click', async () => {
    await vaciarCola();
    try { if (await descargar(true)) toast('Datos sincronizados'); else toast(navigator.onLine ? 'Hay cambios por subir, reintentando…' : 'Sin conexión'); } catch (e) { toast('No se pudo sincronizar'); }
    await refrescarCuenta(); pintar();
  });
  $('btnSalir').addEventListener('click', async () => {
    if (S.queue.length && !confirm(`Tenés ${plural(S.queue.length, 'cambio', 'cambios')} sin subir. Si cerrás sesión ahora se pierden. ¿Cerrar igual?`)) return;
    const uid = S.user.id;
    await desactivarPush().catch(() => {});
    await sb.auth.signOut().catch(() => {});
    ['.data', '.queue', '.cuenta'].forEach(k => localStorage.removeItem(`recaudo.${uid}${k}`));
    location.reload();
  });
  $('btnExport').addEventListener('click', () => {
    const filas = [['tipo', 'fecha', 'uber', 'cabify', 'total', 'horas', 'viajes', 'km', 'categoria', 'monto', 'nota']];
    Object.keys(S.data.ingresos).sort().forEach(f => { const x = S.data.ingresos[f]; filas.push(['ingreso', f, x.uber, x.cabify, C.totalDia(x), x.horas || '', x.viajes || '', x.km || '', '', '', '']); });
    [...S.data.gastos].sort((a, b) => a.fecha.localeCompare(b.fecha)).forEach(g => filas.push(['gasto', g.fecha, '', '', '', '', '', '', g.categoria, g.monto, g.nota || '']));
    S.data.fijos.forEach(f => filas.push(['gasto_fijo_' + f.periodo, '', '', '', '', '', '', '', f.nombre, f.monto, '']));
    Object.keys(S.data.dep || {}).sort().forEach(m => { const x = S.data.dep[m]; filas.push(['depreciacion', m, '', '', x.ingresos, '', '', '', x.aporto ? `aportó ${x.porcentaje}%` : 'no aportó', x.monto, '']); });
    const csv = '﻿' + filas.map(r => r.map(v => { const s = String(v ?? ''); return /[;"\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(';')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `recaudo-${hoyISO()}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });

  // ------------------------------------------------------------------
  // INGRESO / REGISTRO
  // ------------------------------------------------------------------
  let modo = 'login', vehReg = 'electrico';
  $('aVeh').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; vehReg = b.dataset.veh; document.querySelectorAll('#aVeh button').forEach(x => x.setAttribute('aria-selected', x === b)); });
  function setModo(m) {
    modo = m; $('auth').dataset.mode = m; $('authMsg').textContent = ''; $('authMsg').className = 'form-msg';
    document.querySelectorAll('#authTabs button').forEach(b => b.setAttribute('aria-selected', b.dataset.mode === m));
    $('authTabs').hidden = m === 'forgot' || m === 'newpass';
    $('authBtn').textContent = { login: 'Ingresar', signup: 'Crear cuenta gratis', forgot: 'Enviarme el link', newpass: 'Guardar nueva contraseña' }[m];
    $('forgotBtn').textContent = 'Olvidé mi contraseña';
    $('aPass').autocomplete = m === 'login' ? 'current-password' : 'new-password';
    if (m === 'forgot') { $('forgotBtn').textContent = '‹ Volver'; $('forgotBtn').style.display = 'block'; }
    else $('forgotBtn').style.display = '';
  }
  $('authTabs').addEventListener('click', e => { const b = e.target.closest('button'); if (b) setModo(b.dataset.mode); });
  $('forgotBtn').addEventListener('click', () => setModo(modo === 'forgot' ? 'login' : 'forgot'));
  function authMsg(t, ok) { $('authMsg').textContent = t; $('authMsg').className = 'form-msg' + (ok ? ' ok' : ''); }
  function traducir(e) {
    const m = (e && e.message) || '';
    if (/invalid login/i.test(m)) return 'Email o contraseña incorrectos.';
    if (/email not confirmed/i.test(m)) return 'Tenés que confirmar tu email: revisá tu casilla.';
    if (/already registered|already exists/i.test(m)) return 'Ese email ya tiene cuenta. Probá ingresar.';
    if (/password should be at least/i.test(m)) return 'La contraseña debe tener al menos 6 caracteres.';
    if (/rate limit|too many/i.test(m)) return 'Demasiados intentos. Esperá un minuto.';
    if (esRed(e)) return 'Sin conexión a internet.';
    return m || 'Ocurrió un error.';
  }
  $('authForm').addEventListener('submit', async e => {
    e.preventDefault();
    const email = $('aEmail').value.trim().toLowerCase(), pass = $('aPass').value;
    const btn = $('authBtn'); btn.disabled = true;
    try {
      if (modo === 'forgot') {
        if (!email) return authMsg('Ingresá tu email.');
        const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
        if (error) return authMsg(traducir(error));
        return authMsg('Listo: te mandamos un email con el link para crear una contraseña nueva.', true);
      }
      if (modo === 'newpass') {
        if (pass.length < 6) return authMsg('La contraseña debe tener al menos 6 caracteres.');
        const { error } = await sb.auth.updateUser({ password: pass });
        if (error) return authMsg(traducir(error));
        toast('Contraseña actualizada'); history.replaceState(null, '', location.pathname);
        const { data } = await sb.auth.getSession(); if (data.session) return iniciar(data.session.user);
        return setModo('login');
      }
      if (!email || !pass) return authMsg('Completá email y contraseña.');
      if (modo === 'signup') {
        const nombre = $('aNombre').value.trim();
        if (!nombre) return authMsg('Decinos tu nombre.');
        const { data, error } = await sb.auth.signUp({ email, password: pass, options: { data: { nombre, telefono: $('aTel').value.trim(), vehiculo: vehReg }, emailRedirectTo: location.origin + location.pathname } });
        if (error) return authMsg(traducir(error));
        if (!data.session) return authMsg('¡Cuenta creada! Te mandamos un email para confirmarla. Después ingresá acá.', true);
        return iniciar(data.session.user);
      }
      const { data, error } = await sb.auth.signInWithPassword({ email, password: pass });
      if (error) return authMsg(traducir(error));
      iniciar(data.user);
    } finally { btn.disabled = false; }
  });

  // ------------------------------------------------------------------
  // Arranque
  // ------------------------------------------------------------------
  async function iniciar(user) {
    if (S.user && S.user.id === user.id) return;
    S.user = user;
    cargarLocal();
    $('auth').hidden = true; $('app').hidden = false;
    pintarCuenta(); ir(S.view);
    await vaciarCola();
    await refrescarCuenta();
    try { if (await descargar()) pintar(); } catch (e) { if (!esRed(e)) { console.error(e); toast('No se pudieron traer tus datos'); } }
    pintarDepDot(); setTimeout(avisarDep, 900);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }
  function mostrarAuth(m) { $('app').hidden = true; $('auth').hidden = false; setModo(m || 'login'); }

  window.addEventListener('online', async () => { pintarSync(); await vaciarCola(); try { if (await descargar()) pintar(); } catch {} refrescarCuenta(); });
  window.addEventListener('offline', pintarSync);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !S.user) return;
    if (S.view === 'inicio') pintar();               // por si cambió el día
    vaciarCola(); refrescarCuenta(); setTimeout(avisarDep, 900);
  });

  async function arranque() {
    if (!sb) {
      document.body.innerHTML = '<div class="auth"><div class="card"><h2>Falta configurar</h2><p>Completá <b>config.js</b> con la URL y la clave pública (anon key) de tu proyecto de Supabase. Ver <b>LEEME.md</b>.</p></div></div>';
      return;
    }
    sb.auth.onAuthStateChange((ev, session) => {
      if (ev === 'PASSWORD_RECOVERY') { mostrarAuth('newpass'); authMsg('Elegí tu nueva contraseña.', true); return; }
      if (ev === 'SIGNED_OUT') { S.user = null; mostrarAuth('login'); return; }
      if (session && session.user && ev === 'SIGNED_IN' && $('auth').dataset.mode !== 'newpass') iniciar(session.user);
    });
    const { data } = await sb.auth.getSession();
    if (data.session && !/type=recovery/.test(location.hash)) iniciar(data.session.user);
    else if (!/type=recovery/.test(location.hash)) mostrarAuth('login');
  }

  // ------------------------------------------------------------------
  // INSTALAR LA APP (celular y PC)
  // ------------------------------------------------------------------
  let eventoInstalar = null;
  const instalada = () => matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: window-controls-overlay)').matches || navigator.standalone === true;
  function plataforma() {
    const ua = navigator.userAgent;
    const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const android = /Android/i.test(ua);
    const dentroDe = /WhatsApp/i.test(ua) ? 'WhatsApp' : /Instagram/i.test(ua) ? 'Instagram' : /FBAN|FBAV|FB_IAB/.test(ua) ? 'Facebook'
      : /TikTok|musical_ly|Bytedance/i.test(ua) ? 'TikTok' : (android && /; wv\)/.test(ua)) ? 'otra app' : null;
    return {
      ios, android, dentroDe, movil: ios || android,
      safari: ios && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua),
      chromeIos: ios && /CriOS/.test(ua),
      samsung: /SamsungBrowser/.test(ua),
      edge: /Edg\//.test(ua), firefox: /Firefox|FxiOS/.test(ua),
      macSafari: !ios && /Macintosh/.test(ua) && /Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua)
    };
  }
  function pintarInstalar() {
    const mostrar = !instalada();
    $('btnInstalar').hidden = !mostrar;
    $('btnInstalarAuth').hidden = !mostrar;
  }
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); eventoInstalar = e; pintarInstalar(); });
  window.addEventListener('appinstalled', () => { eventoInstalar = null; cerrar('dlgInstalar'); pintarInstalar(); toast('¡Listo! Recaudo quedó instalada 🎉'); });
  matchMedia('(display-mode: standalone)').addEventListener?.('change', pintarInstalar);

  async function instalar() {
    if (eventoInstalar) {
      const ev = eventoInstalar; eventoInstalar = null;
      ev.prompt();
      const { outcome } = await ev.userChoice.catch(() => ({}));
      if (outcome === 'accepted') return;      // 'appinstalled' avisa cuando termina
    }
    mostrarAyudaInstalar();
  }
  function mostrarAyudaInstalar() {
    const p = plataforma();
    const url = location.origin + location.pathname.replace(/index\.html$/, '');
    const pasos = [];
    let nota = '';
    const paso = t => pasos.push(t);
    if (p.dentroDe) {
      nota = `Estás viendo la app <b>dentro de ${p.dentroDe}</b>, y desde ahí no se puede instalar. Abrila en ${p.ios ? 'Safari' : 'Chrome'}:`;
      if (p.android) {
        paso(`<a class="btn primary block" href="intent://${url.replace(/^https?:\/\//, '')}#Intent;scheme=https;package=com.android.chrome;end">Abrir en Chrome</a>`);
        paso('Si no se abre: tocá <span class="k">⋮</span> arriba a la derecha y elegí <b>"Abrir en Chrome"</b> (o "Abrir en el navegador").');
      } else {
        paso('Tocá <span class="k">⋯</span> o el ícono de brújula y elegí <b>"Abrir en Safari"</b>.');
        paso('O copiá el link (botón de abajo) y pegalo en Safari.');
      }
      paso('Ya en el navegador, tocá de nuevo <b>Instalar</b>.');
    } else if (p.ios) {
      paso(`Tocá el botón <b>Compartir</b> <span class="k">⬆︎</span> ${p.safari ? 'abajo en el centro' : 'arriba a la derecha'}.`);
      paso('Bajá y elegí <b>"Agregar a inicio"</b> (o "Agregar a pantalla de inicio").');
      paso('Tocá <b>Agregar</b>. El ícono de Recaudo aparece en tu pantalla.');
      if (!p.safari && !p.chromeIos) nota = 'En iPhone conviene usar Safari para instalar.';
    } else if (p.samsung) {
      paso('Tocá el menú <span class="k">≡</span> abajo a la derecha.');
      paso('Elegí <b>"Agregar página a"</b> → <b>"Pantalla de inicio"</b>.');
    } else if (p.android) {
      paso('Tocá <span class="k">⋮</span> arriba a la derecha de Chrome.');
      paso('Elegí <b>"Instalar app"</b> o <b>"Agregar a la pantalla principal"</b> y confirmá.');
      nota = '<b>¿Ya la habías instalado y no encontrás el ícono?</b> En Android, borrar el ícono no desinstala la app: buscá <b>"Recaudo"</b> en la lista de todas tus apps (deslizá hacia arriba en la pantalla de inicio), mantené apretado y arrastrala a la pantalla. Si en el menú <span class="k">⋮</span> aparece <b>"Abrir app"</b>, también es porque ya está instalada.';
    } else if (p.firefox) {
      nota = 'Firefox no permite instalar apps web. Abrí este link en <b>Chrome</b> o <b>Edge</b> y tocá Instalar.';
    } else if (p.macSafari) {
      paso('En la barra de menú elegí <b>Archivo → "Agregar al Dock"</b>.');
      paso('Confirmá con <b>Agregar</b>. Queda en el Dock y en Aplicaciones.');
    } else {
      paso(`Hacé clic en el ícono de <b>instalar</b> <span class="k">⊕</span> a la derecha de la barra de direcciones.`);
      paso(p.edge ? 'O en el menú <span class="k">⋯</span> → <b>Aplicaciones</b> → <b>"Instalar este sitio como aplicación"</b>.'
                  : 'O en el menú <span class="k">⋮</span> → <b>"Transmitir, guardar y compartir"</b> → <b>"Instalar página como app"</b>.');
      paso('Queda un ícono de Recaudo en el escritorio y en el menú de inicio.');
      nota = 'Si ya la tenías instalada, buscá <b>Recaudo</b> en el menú de inicio de Windows.';
    }
    $('instPasos').innerHTML = (nota ? `<div class="inst-nota">${nota}</div>` : '') +
      (() => { let n = 0; return pasos.map(t => t.startsWith('<a ') ? t : `<div class="inst-paso"><span class="n">${++n}</span><div>${t}</div></div>`).join(''); })();
    abrir('dlgInstalar');
  }
  $('btnInstalar').addEventListener('click', instalar);
  $('btnInstalarAuth').addEventListener('click', instalar);
  $('instCopiar').addEventListener('click', async () => {
    const url = location.origin + location.pathname.replace(/index\.html$/, '');
    try { await navigator.clipboard.writeText(url); toast('Link copiado'); } catch { prompt('Copiá el link:', url); }
  });
  pintarInstalar();

  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  if (/[?&]cargar=hoy/.test(location.search)) { S.view = 'cargar'; S.fecha = hoyISO(); history.replaceState(null, '', location.pathname); }
  arranque();
})();
