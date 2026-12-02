// =====================================================================
//  Recaudo · Resumen mensual en PDF (jsPDF + AutoTable, se cargan a pedido)
// =====================================================================
(function () {
  'use strict';
  const C = window.Calc;
  const MESES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const DIAS = ['dom','lun','mar','mié','jue','vie','sáb'];
  const CATS = { carga: 'Carga eléctrica', combustible: 'Combustible', lavado: 'Lavado', mantenimiento: 'Mantenimiento', otro: 'Otro' };
  const TEAL = [14, 124, 154], NAVY = [12, 59, 90], GRIS = [94, 113, 131], VERDE = [18, 154, 99], ROJO = [210, 63, 63];

  const fmt = n => '$ ' + Math.round(Number(n) || 0).toLocaleString('es-UY');
  const fmtS = n => (n < 0 ? '- ' : '') + fmt(Math.abs(n));
  const num1 = n => (Math.round(Number(n) * 10) / 10).toLocaleString('es-UY');
  const dec2 = n => '$ ' + (Math.round(Number(n) * 100) / 100).toLocaleString('es-UY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

  function cargarScript(src) {
    return new Promise((ok, mal) => {
      if ([...document.scripts].some(s => s.src.endsWith(src))) return ok();
      const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => mal(new Error('No se pudo cargar ' + src));
      document.head.appendChild(s);
    });
  }
  async function asegurarLibs() {
    if (!(window.jspdf && window.jspdf.jsPDF)) await cargarScript('vendor/jspdf.umd.min.js');
    const prueba = new window.jspdf.jsPDF();
    if (typeof prueba.autoTable !== 'function') await cargarScript('vendor/jspdf.plugin.autotable.min.js');
  }

  async function generar({ data, cuenta, mesIni }) {
    await asegurarLibs();
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    const W = doc.internal.pageSize.getWidth();
    const M = 14;
    const fin = C.finMes(mesIni);
    const d0 = C.parse(mesIni);
    const tituloMes = cap(MESES[d0.getMonth()]) + ' ' + d0.getFullYear();
    const p = C.periodo(data, mesIni, fin);
    const objetivo = C.num(data.ajustes && data.ajustes.objetivo);
    const nombreApp = (cuenta && cuenta.app && cuenta.app.nombre) || 'Recaudo';

    // ---- encabezado
    doc.setFillColor(...NAVY); doc.rect(0, 0, W, 30, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(20); doc.text(nombreApp, M, 14);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(11); doc.text('Resumen de ' + tituloMes, M, 22);
    const quien = [(cuenta && cuenta.nombre) || '', (cuenta && cuenta.email) || ''].filter(Boolean).join(' · ');
    doc.setFontSize(9); doc.text(quien, W - M, 14, { align: 'right' });
    doc.text('Generado el ' + new Date().toLocaleDateString('es-UY'), W - M, 22, { align: 'right' });
    let y = 40;

    // ---- números grandes
    const cajas = [
      ['Ingresos', fmt(p.ing.total), NAVY],
      ['Gastos', fmt(p.gastos), GRIS],
      ['Ganancia', fmtS(p.ganancia), p.ganancia < 0 ? ROJO : VERDE]
    ];
    const bw = (W - 2 * M - 8) / 3;
    cajas.forEach(([lbl, val, col], i) => {
      const x = M + i * (bw + 4);
      doc.setDrawColor(226, 232, 238); doc.setFillColor(248, 250, 252); doc.roundedRect(x, y, bw, 22, 2, 2, 'FD');
      doc.setTextColor(...GRIS); doc.setFontSize(9); doc.text(lbl, x + 4, y + 7);
      doc.setTextColor(...col); doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.text(val, x + 4, y + 17);
      doc.setFont('helvetica', 'normal');
    });
    y += 30;
    if (objetivo > 0) {
      const pct = Math.max(0, Math.min(1, p.ganancia / objetivo));
      doc.setTextColor(...GRIS); doc.setFontSize(9);
      doc.text(`Objetivo del mes: ${fmt(objetivo)} de ganancia · cumplido ${Math.round(Math.max(0, p.ganancia) / objetivo * 100)}%`, M, y);
      doc.setFillColor(226, 232, 238); doc.roundedRect(M, y + 2, W - 2 * M, 3, 1.5, 1.5, 'F');
      doc.setFillColor(...(pct >= 1 ? VERDE : TEAL)); if (pct > 0) doc.roundedRect(M, y + 2, (W - 2 * M) * pct, 3, 1.5, 1.5, 'F');
      y += 12;
    }

    const base = {
      theme: 'grid', margin: { left: M, right: M },
      styles: { fontSize: 9, cellPadding: 2, lineColor: [226, 232, 238], lineWidth: 0.2, textColor: [14, 30, 43] },
      headStyles: { fillColor: TEAL, textColor: 255, fontStyle: 'bold' },
      footStyles: { fillColor: [221, 241, 246], textColor: [14, 30, 43], fontStyle: 'bold' }
    };
    const seccion = t => {
      if (y > 260) { doc.addPage(); y = 18; }
      doc.setTextColor(...NAVY); doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.text(t, M, y); doc.setFont('helvetica', 'normal'); y += 3;
    };
    const tabla = opts => {
      const cs = opts.columnStyles || {};
      doc.autoTable(Object.assign({}, base, opts, {
        startY: y,
        didParseCell: c => { if (c.section !== 'body' && cs[c.column.index] && cs[c.column.index].halign) c.cell.styles.halign = cs[c.column.index].halign; }
      }));
      y = doc.lastAutoTable.finalY + 9;
    };

    // ---- resultado
    seccion('Resultado del mes');
    tabla({
      head: [['Concepto', 'Monto']],
      body: [
        ['Ingresos Uber', fmt(p.ing.uber)],
        ['Ingresos Cabify', fmt(p.ing.cabify)],
        ['Total ingresos', fmt(p.ing.total)],
        ['Gastos fijos (mensualizados)', fmt(p.fijos)],
        ['Gastos del mes', fmt(p.vari.total)],
        ['Total gastos', fmt(p.gastos)]
      ],
      foot: [['Ganancia', fmtS(p.ganancia)]],
      columnStyles: { 1: { halign: 'right' } }
    });

    // ---- indicadores
    seccion('Indicadores');
    const ind = [
      ['Días trabajados', String(p.ing.dias)],
      ['Promedio por día trabajado', p.ing.dias ? fmt(p.ing.promDia) : '-'],
      ['Horas manejadas', p.ing.horas ? num1(p.ing.horas) + ' h' : '-'],
      ['Ganancia bruta por hora', p.ing.porHora ? fmt(p.ing.porHora) : '-'],
      ['Viajes', p.ing.viajes ? String(p.ing.viajes) : '-'],
      ['Promedio por viaje', p.ing.porViaje ? fmt(p.ing.porViaje) : '-'],
      ['Kilómetros recorridos', p.ing.km ? num1(p.ing.km) + ' km' : '-'],
      ['Ingreso por km', p.ing.porKm ? dec2(p.ing.porKm) : '-'],
      ['Gasto en energía/combustible por km', p.energiaPorKm != null ? dec2(p.energiaPorKm) : '-'],
      ['Gasto total por km', p.gastoPorKm != null ? dec2(p.gastoPorKm) : '-']
    ];
    tabla({ head: [['Indicador', 'Valor']], body: ind, columnStyles: { 1: { halign: 'right' } } });

    // ---- gastos
    seccion('Gastos fijos');
    const fijos = (data.fijos || []).filter(f => C.num(f.monto) > 0);
    tabla({
      head: [['Gasto', 'Se paga', 'Monto', 'Por mes']],
      body: fijos.length ? fijos.map(f => [f.nombre, f.periodo === 'anual' ? 'Por año' : 'Por mes', fmt(f.monto), fmt(f.periodo === 'anual' ? f.monto / 12 : f.monto)])
                         : [['Sin gastos fijos cargados', '', '', '']],
      foot: [['Total mensualizado', '', '', fmt(C.fijosMensual(data.fijos))]],
      columnStyles: { 2: { halign: 'right' }, 3: { halign: 'right' } }
    });

    seccion('Gastos del mes');
    const items = [...p.vari.items].sort((a, b) => a.fecha.localeCompare(b.fecha));
    const porCat = Object.entries(p.vari.porCat).filter(([, v]) => v > 0).map(([k, v]) => `${CATS[k] || k}: ${fmt(v)}`).join('   ·   ');
    if (porCat) { doc.setFontSize(9); doc.setTextColor(...GRIS); doc.text(porCat, M, y + 2); y += 5; }
    tabla({
      head: [['Fecha', 'Tipo', 'Nota', 'Monto']],
      body: items.length ? items.map(g => {
        const d = C.parse(g.fecha); return [`${DIAS[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1}`, CATS[g.categoria] || g.categoria, g.nota || '', fmt(g.monto)];
      }) : [['', 'Sin gastos cargados', '', '']],
      foot: [['Total', '', '', fmt(p.vari.total)]],
      columnStyles: { 3: { halign: 'right' } }
    });

    // ---- ingresos por día
    seccion('Ingresos por día');
    const dias = Object.keys(data.ingresos).filter(f => f >= mesIni && f <= fin).sort();
    tabla({
      head: [['Día', 'Uber', 'Cabify', 'Total', 'Horas', 'Viajes', 'Km']],
      body: dias.length ? dias.map(f => {
        const x = data.ingresos[f]; const d = C.parse(f);
        return [`${DIAS[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1}`, fmt(x.uber), fmt(x.cabify), fmt(C.totalDia(x)),
          x.horas ? num1(x.horas) : '', x.viajes || '', x.km ? num1(x.km) : ''];
      }) : [['Sin ingresos cargados', '', '', '', '', '', '']],
      foot: [['Total', fmt(p.ing.uber), fmt(p.ing.cabify), fmt(p.ing.total), p.ing.horas ? num1(p.ing.horas) : '', p.ing.viajes || '', p.ing.km ? num1(p.ing.km) : '']],
      columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' } }
    });

    // ---- pie de página
    const n = doc.getNumberOfPages();
    for (let i = 1; i <= n; i++) {
      doc.setPage(i); doc.setFontSize(8); doc.setTextColor(...GRIS);
      doc.text(`${nombreApp} · Resumen de ${tituloMes}`, M, 290);
      doc.text(`Página ${i} de ${n}`, W - M, 290, { align: 'right' });
    }

    const archivo = `${nombreApp}-${mesIni.slice(0, 7)}.pdf`.replace(/\s+/g, '-');
    return { blob: doc.output('blob'), archivo, titulo: `${nombreApp} · ${tituloMes}` };
  }

  window.RecaudoPDF = { generar };
})();
