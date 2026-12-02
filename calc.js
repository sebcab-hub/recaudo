// =====================================================================
//  Recaudo · cálculos (sin dependencias, se puede probar con node)
// =====================================================================
(function (root) {
  const pad = n => String(n).padStart(2, '0');
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d); };
  const dow = s => parse(s).getDay();
  const diasMes = (y, m) => new Date(y, m, 0).getDate();      // m: 1..12
  const inicioMes = s => s.slice(0, 8) + '01';
  const finMes = s => { const [y, m] = s.split('-').map(Number); return `${y}-${pad(m)}-${pad(diasMes(y, m))}`; };
  const inicioSemana = s => { const d = parse(s); const k = (d.getDay() + 6) % 7; d.setDate(d.getDate() - k); return iso(d); }; // lunes
  const addMonths = (s, n) => { const d = parse(inicioMes(s)); d.setMonth(d.getMonth() + n); return iso(d); };
  const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

  // Interpreta montos escritos a la uruguaya: "1.500" = 1500, "1500,50" = 1500.5
  function parseMonto(txt) {
    if (txt == null) return NaN;
    let s = String(txt).replace(/[\s$]/g, '');
    if (!s) return NaN;
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : NaN;
  }

  const totalDia = r => r ? num(r.uber) + num(r.cabify) : 0;

  function fijosMensual(fijos) {
    return (fijos || []).reduce((s, f) => s + (f.periodo === 'anual' ? num(f.monto) / 12 : num(f.monto)), 0);
  }

  function eachDay(desde, hasta, fn) {
    for (let d = desde; d <= hasta; d = addDays(d, 1)) fn(d);
  }

  // Ingresos de un rango (fechas ISO inclusive)
  function ingresosRango(ingresos, desde, hasta) {
    const r = { uber: 0, cabify: 0, total: 0, horas: 0, viajes: 0, km: 0, dias: 0, totalConHoras: 0, totalConViajes: 0, totalConKm: 0, mejor: null };
    for (const f in ingresos) {
      if (f < desde || f > hasta) continue;
      const x = ingresos[f]; const t = totalDia(x);
      r.uber += num(x.uber); r.cabify += num(x.cabify); r.total += t;
      if (t > 0) r.dias++;
      if (num(x.horas) > 0) { r.horas += num(x.horas); r.totalConHoras += t; }
      if (num(x.viajes) > 0) { r.viajes += num(x.viajes); r.totalConViajes += t; }
      if (num(x.km) > 0) { r.km += num(x.km); r.totalConKm += t; }
      if (!r.mejor || t > r.mejor.total) r.mejor = { fecha: f, total: t };
    }
    r.porHora = r.horas > 0 ? r.totalConHoras / r.horas : null;
    r.porViaje = r.viajes > 0 ? r.totalConViajes / r.viajes : null;
    r.porKm = r.km > 0 ? r.totalConKm / r.km : null;
    r.promDia = r.dias > 0 ? r.total / r.dias : 0;
    return r;
  }

  function variablesRango(gastos, desde, hasta) {
    const r = { total: 0, porCat: { carga: 0, combustible: 0, lavado: 0, mantenimiento: 0, otro: 0 }, items: [] };
    for (const g of gastos || []) {
      if (g.fecha < desde || g.fecha > hasta) continue;
      r.total += num(g.monto); r.porCat[g.categoria] = (r.porCat[g.categoria] || 0) + num(g.monto); r.items.push(g);
    }
    r.items.sort((a, b) => (b.fecha + b.creado).localeCompare(a.fecha + a.creado));
    return r;
  }

  // Gastos fijos prorrateados por día: un mes completo = gasto mensual; un año = gasto anual
  function fijosRango(fijos, desde, hasta) {
    const mensual = fijosMensual(fijos); let t = 0;
    eachDay(desde, hasta, d => { const [y, m] = d.split('-').map(Number); t += mensual / diasMes(y, m); });
    return t;
  }

  function periodo(data, desde, hasta) {
    const ing = ingresosRango(data.ingresos, desde, hasta);
    const vari = variablesRango(data.gastos, desde, hasta);
    const fijos = fijosRango(data.fijos, desde, hasta);
    const energia = (vari.porCat.carga || 0) + (vari.porCat.combustible || 0);
    return { desde, hasta, ing, vari, fijos, gastos: fijos + vari.total, ganancia: ing.total - fijos - vari.total,
      energia, energiaPorKm: ing.km > 0 ? energia / ing.km : null, gastoPorKm: ing.km > 0 ? (fijos + vari.total) / ing.km : null };
  }

  // Promedio de gastos variables de los últimos 3 meses que tuvieron actividad
  function promedioVariablesPrevio(data, mesIni) {
    const vals = [];
    for (let k = 1; k <= 3; k++) {
      const ini = addMonths(mesIni, -k), fin = finMes(ini);
      const v = variablesRango(data.gastos, ini, fin).total;
      const i = ingresosRango(data.ingresos, ini, fin).total;
      if (v > 0 || i > 0) vals.push(v);
    }
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
  }

  // Métricas del mes en curso para alcanzar el objetivo
  function metricasMes(data, hoy) {
    const ini = inicioMes(hoy), fin = finMes(hoy);
    const dias = (data.ajustes && data.ajustes.dias_trabajo && data.ajustes.dias_trabajo.length) ? data.ajustes.dias_trabajo : [0, 1, 2, 3, 4, 5, 6];
    const objetivo = num(data.ajustes && data.ajustes.objetivo);
    const ing = ingresosRango(data.ingresos, ini, fin);
    const fijos = fijosMensual(data.fijos);
    const vari = variablesRango(data.gastos, ini, fin);
    const varPrev = promedioVariablesPrevio(data, ini);
    const varEst = Math.max(vari.total, varPrev);
    const gastosReal = fijos + vari.total;
    const gastosEst = fijos + varEst;
    const meta = gastosEst + objetivo;                 // facturación necesaria en el mes
    const ganancia = ing.total - gastosReal;
    const hoyIng = totalDia(data.ingresos[hoy]);
    const hoyLaboral = dias.includes(dow(hoy)) || hoyIng > 0;

    let diasRest = 0, diasLabMes = 0, diasLabPasados = 0;
    eachDay(ini, fin, d => {
      const lab = dias.includes(dow(d)) || (d === hoy && hoyIng > 0) || (d < hoy && totalDia(data.ingresos[d]) > 0);
      if (!lab) return;
      diasLabMes++;
      if (d >= hoy) diasRest++; else diasLabPasados++;
    });

    const falta = Math.max(0, meta - ing.total);
    const faltaSinHoy = Math.max(0, meta - (ing.total - hoyIng));
    const porDia = diasRest > 0 ? faltaSinHoy / diasRest : faltaSinHoy;   // meta por día de trabajo (incluye hoy)
    const porSemana = porDia * dias.length;
    const faltaHoy = Math.max(0, porDia - hoyIng);

    const semIni = inicioSemana(hoy);
    const semana = ingresosRango(data.ingresos, semIni < ini ? ini : semIni, hoy);

    const diasFuturos = Math.max(0, diasRest - (hoyIng > 0 ? 1 : 0));
    const proyIngresos = ing.total + ing.promDia * diasFuturos;
    const proyGanancia = proyIngresos - gastosEst;

    // racha: días laborables consecutivos con ingresos, hacia atrás desde hoy (o ayer)
    let racha = 0; let d = hoyIng > 0 ? hoy : addDays(hoy, -1);
    for (let i = 0; i < 400; i++) {
      if (totalDia(data.ingresos[d]) > 0) racha++;
      else if (dias.includes(dow(d))) break;
      d = addDays(d, -1);
    }

    return {
      hoy, ini, fin, objetivo, ing, fijos, vari, varPrev, varEst, gastosReal, gastosEst, meta, ganancia,
      falta, porDia, porSemana, diasRest, diasLabMes, diasLabPasados, hoyIng, hoyLaboral, faltaHoy,
      semana, proyIngresos, proyGanancia, racha,
      progreso: meta > 0 ? Math.min(1, ing.total / meta) : 1,
      progresoEsperado: diasLabMes > 0 ? (diasLabPasados + (hoyIng > 0 ? 1 : 0)) / diasLabMes : 0,
      cumplido: ing.total >= meta && meta > 0,
      extra: Math.max(0, ing.total - meta)
    };
  }

  root.Calc = { pad, iso, parse, addDays, addMonths, dow, diasMes, inicioMes, finMes, inicioSemana, parseMonto,
    totalDia, fijosMensual, ingresosRango, variablesRango, fijosRango, periodo, metricasMes, num };
})(typeof window !== 'undefined' ? window : globalThis);
