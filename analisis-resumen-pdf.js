// Resumen ejecutivo del proyecto para el cliente, con el lenguaje visual del que se armó
// a mano para el Sindicato de Luz y Fuerza: 16:9, Poppins, azul #002941 y lima #D4F100.
//
// Dos clases de contenido, y nunca se mezclan:
//  - Los NÚMEROS salen solo de las métricas del tablero de Análisis (n8n, receta o carga a
//    mano). Si una métrica no tiene datos, su tarjeta o su gráfico no aparece: no se inventa.
//  - Los TEXTOS (punto de partida, qué se entregó, cómo funciona, cronología, mejoras,
//    próximos pasos, cierre) son los que se cargan a mano por cliente en el diálogo del
//    resumen. Una sección sin texto no genera página.
const path = require('path');
const PDFDocument = require('pdfkit');

const W = 960, H = 540, M = 56;
const C = {
  azul: '#002941', azul2: '#0b3a57', azul3: '#13496b', aro: '#0d3a59', lima: '#D4F100',
  tinta: '#0f2533', gris: '#5b6b77', grisClaro: '#9fb2bf', linea: '#dde5ea', fondo: '#f4f7f9',
  blanco: '#ffffff', suave: '#b9cbd8', medio: '#4a8bb5', texto2: '#c9d6df',
};
const ASSETS = path.join(__dirname, 'assets', 'resumen');
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const MES_CORTO = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

const num = n => new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 }).format(Math.round(Number(n) || 0));
const mesLargo = m => MESES[Number(m.slice(5, 7)) - 1];
const cap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const pct = (a, b) => (b ? Math.min(100, Math.round((100 * a) / b)) : 0);
const total = valores => valores.reduce((a, v) => a + (v || 0), 0);
const tiene = valores => valores.some(v => v != null && v > 0);

function periodoTexto(desde, hasta) {
  if (desde === hasta) return `${mesLargo(desde)} de ${desde.slice(0, 4)}`;
  if (desde.slice(0, 4) === hasta.slice(0, 4)) return `${mesLargo(desde)} a ${mesLargo(hasta)} de ${hasta.slice(0, 4)}`;
  return `${mesLargo(desde)} de ${desde.slice(0, 4)} a ${mesLargo(hasta)} de ${hasta.slice(0, 4)}`;
}
const fechaCorta = hoy => `${hoy.slice(8, 10)}/${hoy.slice(5, 7)}/${hoy.slice(0, 4)}`;

// ── Números: tarjetas y gráficos, solo con lo que tenga datos ──
function resumenIndicadores(cliente, meses, hoy) {
  const s = k => meses.map(mes => cliente.metricas?.[k]?.[mes]?.valor ?? null);
  const parcial = meses[meses.length - 1] === hoy.slice(0, 7);
  const hasta = parcial ? `hasta el ${Number(hoy.slice(8, 10))}/${Number(hoy.slice(5, 7))}` : `a ${mesLargo(meses[meses.length - 1])}`;
  const kpis = [];
  const k = (valor, label, sub) => kpis.push({ valor, label, sub });

  const res = s('reservas'), resBot = s('reservas_bot'), noches = s('noches');
  const tt = s('turnos_total'), tb = s('turnos_bot'), conv = s('conversaciones'), cb = s('conv_bot');
  const rec = s('recordatorios'), asis = s('asistencias'), msj = s('mensajes_bot'), err = s('errores_bot');
  const cob = s('cobros'), cobBot = s('cobros_bot');

  if (tiene(res)) k(num(total(res)), 'reservas confirmadas', `cargadas ${hasta}`);
  if (tiene(res) && tiene(resBot)) k(pct(total(resBot), total(res)) + '%', 'se reservó sin intervención', `${num(total(resBot))} de ${num(total(res))} las tomó el sistema solo`);
  if (tiene(noches)) k(num(total(noches)), 'noches de habitación', 'ocupadas en el período');
  if (tiene(cobBot)) k(num(total(cobBot)), 'comprobantes validados solos', tiene(cob) ? `de ${num(total(cob))} validados en total` : 'el sistema leyó el comprobante y confirmó');
  else if (tiene(cob)) k(num(total(cob)), 'comprobantes procesados', 'en el período');
  if (tiene(tb)) k(num(total(tb)), 'turnos dados por el bot', `en el período, ${hasta}`);
  if (tiene(tt) && tiene(tb)) k(pct(total(tb), total(tt)) + '%', 'de los turnos los dio el bot', `${num(total(tb))} de ${num(total(tt))} turnos atendidos`);
  if (tiene(conv) && tiene(cb)) k(pct(total(cb), total(conv)) + '%', 'de las conversaciones, resueltas por el bot', `${num(total(cb))} de ${num(total(conv))} sin pasar a una persona`);
  else if (tiene(conv)) k(num(total(conv)), 'conversaciones atendidas', 'en el período');
  if (tiene(rec)) k(num(total(rec)), 'recordatorios enviados', 'por WhatsApp, antes del turno');
  if (tiene(asis)) k(num(total(asis)), 'asistencias confirmadas', tiene(rec) ? `de ${num(total(rec))} recordatorios` : 'por WhatsApp');
  if (tiene(msj)) {
    k(num(total(msj)), 'mensajes atendidos por el bot', `en el período, ${hasta}`);
    const i = msj.indexOf(Math.max(...msj.map(v => v || 0)));
    if (msj.filter(v => v > 0).length >= 2) k(num(msj[i]), `mensajes en ${mesLargo(meses[i])}`, 'el mes de más movimiento');
    const e = total(err);
    if (e > 0) k(pct(total(msj), total(msj) + e) + '%', 'de los mensajes, procesados sin error', `${num(total(msj))} de ${num(total(msj) + e)}`);
  }
  const catalogo = require('./analisis').METRICAS;
  for (const clave of ['ventas', 'leads', 'usuarios', 'visitas']) {
    const v = s(clave);
    if (tiene(v)) k(num(total(v)), catalogo[clave].corto, clave === 'usuarios' ? 'suma de cada mes' : 'en el período');
  }

  const graficos = [];
  const callout = (titulo, texto) => ({ titulo, texto });
  if (tiene(res)) {
    const series = tiene(resBot)
      ? [{ label: 'Sin intervención', color: C.azul, valores: resBot }, { label: 'Cargadas por una persona', color: C.suave, valores: res.map((t, i) => (t == null ? null : Math.max(0, t - (resBot[i] || 0)))) }]
      : [{ label: 'Reservas', color: C.azul, valores: res }];
    graficos.push({ titulo: 'Reservas confirmadas por mes', series, callout: tiene(resBot)
      ? callout(`${pct(total(resBot), total(res))}% sin pasar por una persona`, `${num(total(resBot))} de las ${num(total(res))} reservas del período las tomó el sistema, sin que nadie tuviera que cargarlas.`)
      : callout(`${num(total(res))} reservas confirmadas`, `En ${periodoTexto(meses[0], meses[meses.length - 1])}.`) });
  }
  if (tiene(cobBot) && tiene(cob)) {
    const p = cob.map((t, i) => (t ? pct(cobBot[i] || 0, t) : null));
    const conDato = p.filter(v => v != null);
    const sube = conDato.length >= 2 && conDato[conDato.length - 1] - conDato[0] >= 10;
    graficos.push({ titulo: 'Comprobantes validados por mes', porcentaje: p,
      series: [{ label: 'Validados solos', color: C.azul, valores: cobBot }, { label: 'Revisados a mano', color: C.suave, valores: cob.map((t, i) => (t == null ? null : Math.max(0, t - (cobBot[i] || 0)))) }],
      callout: sube ? callout(`De ${conDato[0]}% a ${conDato[conDato.length - 1]}% validados solos`, `El porcentaje de la etiqueta es la parte de los comprobantes de cada mes que el sistema leyó y confirmó sin intervención.`)
        : callout(`${pct(total(cobBot), total(cob))}% validados solos`, `${num(total(cobBot))} de ${num(total(cob))} comprobantes del período los confirmó el sistema sin intervención.`) });
  } else if (tiene(cob)) {
    graficos.push({ titulo: 'Comprobantes procesados por mes', series: [{ label: 'Comprobantes', color: C.azul, valores: cob }], callout: callout(`${num(total(cob))} comprobantes`, 'Procesados en el período.') });
  }
  if (tiene(noches)) graficos.push({ titulo: 'Noches de habitación ocupadas por mes', series: [{ label: 'Noches de habitación', color: C.azul, valores: noches }], callout: callout(`${num(total(noches))} noches de habitación`, 'Se cuenta una noche por reserva y por día, hasta hoy.') });
  if (tiene(tt) || tiene(tb)) {
    const i = meses.length - 1;
    graficos.push({ titulo: 'Turnos atendidos por mes, según quién dio el turno',
      series: [{ label: 'Bot', color: C.azul, valores: tb }, { label: 'Recepción', color: C.suave, valores: tt.map((t, j) => (t == null ? null : Math.max(0, t - (tb[j] || 0)))) }],
      callout: tt[i] && tb[i] ? callout(`En ${mesLargo(meses[i])}, el bot dio el ${pct(tb[i], tt[i])}% de los turnos`, `${num(tb[i])} de ${num(tt[i])} turnos atendidos ese mes.`) : callout(`${num(total(tb))} turnos dados por el bot`, 'En el período.') });
  }
  if (tiene(conv)) {
    graficos.push({ titulo: 'Conversaciones por mes', porcentaje: tiene(cb) ? conv.map((t, i) => (t ? pct(cb[i] || 0, t) : null)) : null,
      series: tiene(cb) ? [{ label: 'Resueltas por el bot', color: C.azul, valores: cb }, { label: 'Pasaron a una persona', color: C.suave, valores: conv.map((t, i) => (t == null ? null : Math.max(0, t - (cb[i] || 0)))) }] : [{ label: 'Conversaciones', color: C.azul, valores: conv }],
      callout: tiene(cb) ? callout(`${pct(total(cb), total(conv))}% resueltas por el bot`, `${num(total(cb))} de ${num(total(conv))} conversaciones del período, sin pasar a una persona. La etiqueta de cada barra es el porcentaje del mes.`) : callout(`${num(total(conv))} conversaciones`, 'Atendidas en el período.') });
  }
  if (tiene(rec)) {
    graficos.push({ titulo: 'Recordatorios y asistencias confirmadas por mes',
      series: [{ label: 'Confirmaron', color: C.azul, valores: asis }, { label: 'Sin confirmar', color: C.suave, valores: rec.map((r, i) => (r == null ? null : Math.max(0, r - (asis[i] || 0)))) }],
      callout: callout(`${num(total(rec))} recordatorios enviados`, tiene(asis) ? `${num(total(asis))} pacientes confirmaron que iban.` : 'Por WhatsApp, antes de cada turno.') });
  }
  if (tiene(msj)) {
    const i = msj.indexOf(Math.max(...msj.map(v => v || 0)));
    graficos.push({ titulo: 'Mensajes atendidos por el bot, por mes', series: [{ label: 'Mensajes atendidos', color: C.azul, valores: msj }],
      callout: callout(`${num(total(msj))} mensajes atendidos`, `El mes de más movimiento fue ${mesLargo(meses[i])}, con ${num(msj[i])}. Cada mensaje es una consulta que entró y el bot procesó.`) });
  }
  for (const clave of ['ventas', 'leads', 'usuarios', 'visitas']) {
    const v = s(clave);
    if (tiene(v)) graficos.push({ titulo: `${catalogo[clave].label} por mes`, series: [{ label: catalogo[clave].label, color: C.azul, valores: v }], callout: callout(`${num(total(v))} ${catalogo[clave].corto}`, 'En el período.') });
  }
  return { kpis: kpis.slice(0, 8), graficos: graficos.slice(0, 4), parcial };
}

// ── Dibujo ──
function crearDoc(titulo) {
  const doc = new PDFDocument({ size: [W, H], margin: 0, autoFirstPage: false, info: { Title: titulo, Author: 'Consultoría Digital' } });
  for (const p of [400, 500, 600, 700, 800]) doc.registerFont('P' + p, path.join(ASSETS, `poppins-${p}.ttf`));
  return doc;
}

// Achica la letra hasta que el texto entre en la caja. Si ni con la mínima entra, lo corta y lo anota.
function texto(doc, ctx, str, x, y, { width, height, font = 'P400', size = 10, min = 7, color = C.gris, lineGap = 2, align = 'left' }) {
  if (!str) return 0;
  let t = size;
  doc.font(font);
  while (t > min && doc.fontSize(t).heightOfString(str, { width, lineGap }) > height) t -= 0.5;
  doc.fontSize(t);
  const alto = doc.heightOfString(str, { width, lineGap });
  doc.fillColor(color);
  // Si entra, se dibuja sin tope de alto: pdfkit corta antes de tiempo con lineGap negativo.
  if (alto <= height + 0.5) { doc.text(str, x, y, { width, lineGap, align }); return alto; }
  ctx.recortes.push(`${ctx.paginas.at(-1)}: ${str.slice(0, 40)}`);
  doc.text(str, x, y, { width, height, lineGap, align, ellipsis: true });
  return height;
}

function aro(doc) {
  doc.save().circle(W - 92, 70, 175).lineWidth(46).strokeColor(C.aro).stroke().restore();
}

function pill(doc, str, x, y, { fondo = C.lima, color = C.azul, size = 7.5 } = {}) {
  doc.font('P600').fontSize(size);
  const w = doc.widthOfString(str) + 18;
  doc.roundedRect(x, y, w, size + 10, (size + 10) / 2).fill(fondo);
  doc.fillColor(color).text(str, x, y + 5, { width: w, align: 'center', lineBreak: false });
  return w;
}

function pagina(doc, oscuro) {
  doc.addPage({ size: [W, H], margin: 0 });
  doc.rect(0, 0, W, H).fill(oscuro ? C.azul : C.blanco);
}

function encabezado(doc, ctx, eyebrow, titulo, bajada) {
  doc.rect(M, 54, 22, 2.5).fill(C.lima);
  doc.font('P700').fontSize(8).fillColor(C.azul).text(eyebrow.toUpperCase(), M + 32, 50, { characterSpacing: 1.4, lineBreak: false });
  const alto = texto(doc, ctx, titulo, M, 66, { width: W - 2 * M, height: 34, font: 'P700', size: 25, min: 17, color: C.azul, lineGap: 0 });
  let y = 66 + alto + 6;
  if (bajada) y += texto(doc, ctx, bajada, M, y, { width: 760, height: 32, size: 11, min: 9, color: C.gris, lineGap: 2 }) + 4;
  return y + 16;
}

function pie(doc, ctx, izquierda) {
  doc.font('P400').fontSize(7.5).fillColor('#8a99a4').text(izquierda || `${ctx.nombre} · Resumen ejecutivo`, M, H - 34, { width: 560, lineBreak: false, ellipsis: true });
  doc.image(path.join(ASSETS, 'cd-logotipo.png'), W - M - 128, H - 35, { width: 128 });
}

function tarjeta(doc, x, y, w, h, oscura) {
  if (oscura) doc.roundedRect(x, y, w, h, 10).fill(C.azul);
  else doc.roundedRect(x, y, w, h, 10).fillAndStroke(C.fondo, C.linea);
}

function badgeNumero(doc, n, x, y) {
  doc.roundedRect(x, y, 26, 26, 6).fill(C.azul);
  doc.font('P700').fontSize(10).fillColor(C.lima).text(String(n), x, y + 7.5, { width: 26, align: 'center', lineBreak: false });
}

function tilde(doc, x, y) {
  doc.circle(x + 13, y + 13, 13).fill(C.azul);
  doc.save().moveTo(x + 7.5, y + 13.5).lineTo(x + 11.5, y + 17.5).lineTo(x + 19, y + 9).lineWidth(2.4).lineCap('round').lineJoin('round').strokeColor(C.lima).stroke().restore();
}

// Grilla de tarjetas con título y texto. `marca` dibuja el ícono de arriba (número, tilde o nada).
function grillaTarjetas(doc, ctx, items, y0, { marca = 'numero', cols } = {}) {
  const n = items.length;
  cols = cols || (n <= 3 ? n : n === 4 ? 2 : 3);
  const filas = Math.ceil(n / cols);
  const gap = 16, alto = H - 62 - y0;
  // Con una o dos tarjetas no se estiran a todo el ancho: se limitan y se centran.
  const cw = Math.min(cols <= 2 ? 400 : 999, (W - 2 * M - gap * (cols - 1)) / cols);
  const x0 = M + (W - 2 * M - (cw * cols + gap * (cols - 1))) / 2;
  let ch = Math.min(170, (alto - gap * (filas - 1)) / filas);
  if (filas === 1) {
    // Una sola fila: el alto acompaña al texto más largo, entre 130 y 210.
    const cabeza = 16 + (marca === 'raya' ? 12 : 36);
    const necesario = Math.max(...items.map(it => {
      doc.font('P700').fontSize(11.5);
      const ht = Math.min(30, doc.heightOfString(it.titulo || '', { width: cw - 32, lineGap: 1 }));
      doc.font('P400').fontSize(9.5);
      return cabeza + ht + 5 + doc.heightOfString(it.texto || '', { width: cw - 32, lineGap: 2 }) + 18;
    }));
    ch = Math.max(130, Math.min(210, alto, necesario));
  }
  // Con poco contenido, el bloque baja un poco para no dejar toda la página vacía abajo.
  y0 += Math.max(0, (alto - (ch * filas + gap * (filas - 1))) / 3);
  items.forEach((it, i) => {
    const x = x0 + (i % cols) * (cw + gap), y = y0 + Math.floor(i / cols) * (ch + gap);
    tarjeta(doc, x, y, cw, ch, false);
    let yy = y + 16;
    if (marca === 'numero') { badgeNumero(doc, i + 1, x + 16, yy); yy += 36; }
    else if (marca === 'tilde') { tilde(doc, x + 16, yy); yy += 36; }
    else { doc.rect(x + 16, yy, 22, 2.5).fill(C.lima); yy += 12; }
    yy += texto(doc, ctx, it.titulo, x + 16, yy, { width: cw - 32, height: 30, font: 'P700', size: 11.5, min: 9, color: C.azul, lineGap: 1 }) + 5;
    texto(doc, ctx, it.texto, x + 16, yy, { width: cw - 32, height: y + ch - yy - 12, size: 9.5, min: 7.5, color: C.gris, lineGap: 2 });
  });
}

function graficoBarras(doc, ctx, g, meses, hoy, x, y, w, h) {
  const totales = meses.map((_, i) => g.series.reduce((a, s) => a + (s.valores[i] || 0), 0));
  const max = Math.max(1, ...totales);
  const base = y + h - 40, alto = h - 70;
  const slot = w / meses.length, bw = Math.min(64, slot * 0.62);
  const largo = meses.length <= 6;
  doc.moveTo(x, base).lineTo(x + w, base).lineWidth(0.8).strokeColor(C.linea).stroke();
  meses.forEach((mes, i) => {
    const bx = x + slot * i + (slot - bw) / 2;
    let acum = 0;
    g.series.forEach((s, si) => {
      const v = s.valores[i] || 0;
      if (!v) return;
      const bh = (alto * v) / max, by = base - (alto * acum) / max - bh;
      doc.rect(bx, by, bw, Math.max(0.6, bh)).fill(s.color);
      if (si === 0 && g.series.length > 1 && bh > 18 && bw >= 22) doc.font('P600').fontSize(7.5).fillColor(C.blanco).text(num(v), bx, by + bh / 2 - 4, { width: bw, align: 'center', lineBreak: false });
      acum += v;
    });
    if (totales[i]) {
      const etiqueta = g.porcentaje && g.porcentaje[i] != null ? g.porcentaje[i] + '%' : num(totales[i]);
      doc.font('P700').fontSize(meses.length > 8 ? 8 : 10).fillColor(C.tinta).text(etiqueta, bx - 14, base - (alto * totales[i]) / max - 15, { width: bw + 28, align: 'center', lineBreak: false });
    }
    let et = largo ? cap(mesLargo(mes)) : MES_CORTO[Number(mes.slice(5, 7)) - 1] + (mes.slice(5, 7) === '01' ? ' ' + mes.slice(2, 4) : '');
    if (mes === hoy.slice(0, 7)) et = (largo ? cap(MES_CORTO[Number(mes.slice(5, 7)) - 1]) + '.' : et) + ` (al ${Number(hoy.slice(8, 10))})`;
    doc.font('P400').fontSize(largo ? 8.5 : 7.5).fillColor(C.gris).text(et, bx - slot / 2 + bw / 2 - 2, base + 7, { width: slot + 4, align: 'center', lineBreak: false });
  });
  let lx = x;
  for (const s of g.series) {
    doc.rect(lx, base + 28, 8, 8).fill(s.color);
    doc.font('P400').fontSize(8).fillColor(C.gris).text(s.label, lx + 13, base + 27, { lineBreak: false });
    lx += 13 + doc.widthOfString(s.label) + 18;
  }
}

function columnaDerecha(doc, ctx, g, x, y, w) {
  let yy = y;
  if (g.series.length > 1) {
    const sumas = g.series.map(s => total(s.valores));
    const tot = total(sumas) || 1;
    doc.font('P400').fontSize(8.5);
    const lw = Math.min(w - 70 - 50, Math.max(92, ...g.series.map(s => doc.widthOfString(s.label) + 2)));
    g.series.forEach((s, i) => {
      doc.font('P400').fontSize(8.5).fillColor(C.tinta).text(s.label, x, yy, { width: lw, height: 11, lineBreak: false, ellipsis: true });
      const bx = x + lw + 4, bw = w - lw - 4 - 70;
      doc.roundedRect(bx, yy + 1, bw, 9, 3).fill('#e3eaef');
      doc.roundedRect(bx, yy + 1, Math.max(3, (bw * sumas[i]) / tot), 9, 3).fill(s.color === C.suave ? '#9fb7c8' : s.color);
      doc.font('P600').fontSize(8.5).fillColor(C.tinta).text(`${num(sumas[i])} · ${pct(sumas[i], tot)}%`, bx + bw + 6, yy, { width: 64, align: 'right', lineBreak: false });
      yy += 22;
    });
    yy += 8;
  }
  if (g.callout) {
    doc.font('P700').fontSize(12.5);
    const hT = Math.min(48, doc.heightOfString(g.callout.titulo, { width: w - 32 }));
    doc.font('P400').fontSize(9.5);
    const hX = Math.min(110, doc.heightOfString(g.callout.texto, { width: w - 32, lineGap: 2 }));
    const hc = 18 + hT + 8 + hX + 18;
    tarjeta(doc, x, yy, w, hc, false);
    texto(doc, ctx, g.callout.titulo, x + 16, yy + 16, { width: w - 32, height: 48, font: 'P700', size: 12.5, min: 10, color: C.azul, lineGap: 0 });
    texto(doc, ctx, g.callout.texto, x + 16, yy + 18 + hT + 8, { width: w - 32, height: 110, size: 9.5, min: 8, color: C.gris, lineGap: 2 });
  }
}

// ── El documento ──
// contenido: textos cargados a mano (ver validarResumen en analisis.js). Todo es opcional.
function construirResumen({ cliente, desde, hasta, meses, hoy, categorias = {}, notas = [], contenido = {} }) {
  return new Promise((resolve, reject) => {
    const doc = crearDoc(`Resumen ejecutivo · ${cliente.nombre}`);
    const partes = [];
    const ctx = { nombre: cliente.nombre, recortes: [], paginas: [] };
    doc.on('data', b => partes.push(b));
    doc.on('end', () => resolve({ buffer: Buffer.concat(partes), recortes: ctx.recortes, paginas: ctx.paginas }));
    doc.on('error', reject);
    try {
      const c = contenido || {};
      const periodo = periodoTexto(desde, hasta);
      const { kpis, graficos, parcial } = resumenIndicadores(cliente, meses, hoy);
      const fuenteNumeros = (notas.length ? notas.join(' ') + ' ' : '') + `Datos al ${fechaCorta(hoy)}, sin datos personales.` + (parcial ? ` ${cap(mesLargo(hasta))} es parcial.` : '');

      // 1. Portada
      pagina(doc, true); ctx.paginas.push('portada');
      aro(doc);
      doc.image(path.join(ASSETS, 'cd-logotipo-claro.png'), M, 54, { width: 240 });
      pill(doc, 'Resumen ejecutivo', M, 168);
      const titulo = c.portada?.titulo || cliente.nombre;
      const subtitulo = c.portada?.subtitulo || (c.portada?.titulo ? cliente.nombre : categorias[cliente.categoria] || '');
      let y = 196 + texto(doc, ctx, titulo, M, 196, { width: 620, height: 112, font: 'P700', size: 42, min: 26, color: C.blanco, lineGap: -2 }) + 12;
      if (subtitulo) y += texto(doc, ctx, subtitulo, M, y, { width: 620, height: 44, font: 'P500', size: 16, min: 12, color: C.texto2 }) + 18;
      doc.font('P400').fontSize(11).fillColor(C.grisClaro).text(`Lo que se construyó y lo que se logró · ${periodo}`, M, Math.min(y + 4, 430), { width: 700, lineBreak: false });
      doc.font('P400').fontSize(7.5).fillColor(C.grisClaro).text(`Datos al ${fechaCorta(hoy)}`, M, H - 34, { lineBreak: false });
      doc.text('Consultoría Digital', W - M - 200, H - 34, { width: 200, align: 'right', lineBreak: false });

      // 2. En una mirada
      if (kpis.length) {
        pagina(doc, false); ctx.paginas.push('mirada');
        const y0 = encabezado(doc, ctx, 'En una mirada', c.mirada?.titulo || `${cap(periodo)}, en números`, c.mirada?.bajada || '');
        const filas = kpis.length > 4 ? 2 : 1;
        const porFila = filas === 2 ? Math.ceil(kpis.length / 2) : kpis.length;
        const gap = 16, cw = Math.min(280, (W - 2 * M - gap * (porFila - 1)) / porFila), ch = filas === 2 ? 116 : 170;
        const xb = M + (W - 2 * M - (cw * porFila + gap * (porFila - 1))) / 2;
        const yb = y0 + Math.max(0, (H - 62 - y0 - (ch * filas + gap * (filas - 1))) / 3);
        kpis.forEach((kp, i) => {
          const fila = Math.floor(i / porFila), x = xb + (i % porFila) * (cw + gap), yy = yb + fila * (ch + gap);
          const oscura = fila === 0;
          tarjeta(doc, x, yy, cw, ch, oscura);
          texto(doc, ctx, kp.valor, x + 18, yy + 16, { width: cw - 36, height: 40, font: 'P800', size: 30, min: 18, color: oscura ? C.lima : C.azul, lineGap: 0 });
          const hl = texto(doc, ctx, kp.label, x + 18, yy + 60, { width: cw - 36, height: 28, font: 'P600', size: 10.5, min: 8, color: oscura ? C.blanco : C.azul, lineGap: 0 });
          texto(doc, ctx, kp.sub, x + 18, yy + 62 + hl + 4, { width: cw - 36, height: ch - 62 - hl - 14, size: 8, min: 6.5, color: oscura ? C.texto2 : C.gris, lineGap: 1 });
        });
        pie(doc, ctx, 'Fuente: ' + fuenteNumeros);
      }

      // 3. Punto de partida / 4. Qué se entregó / 5. Cómo funciona
      const seccion = (clave, eyebrow, tituloDef, marca, cols) => {
        const s = c[clave];
        if (!s?.items?.length) return;
        pagina(doc, false); ctx.paginas.push(clave);
        const y0 = encabezado(doc, ctx, eyebrow, s.titulo || tituloDef, s.bajada || '');
        grillaTarjetas(doc, ctx, s.items, y0, { marca, cols: cols && cols(s.items.length) });
        pie(doc, ctx);
      };
      seccion('partida', 'El punto de partida', 'El punto de partida', 'numero');
      seccion('entregado', 'Qué se entregó', 'Qué se entregó', 'raya');
      seccion('funciona', 'Cómo funciona', 'Cómo funciona', 'numero', n => n);

      // 6. Resultados: un gráfico por página, con el resumen a la derecha
      for (const g of graficos) {
        pagina(doc, false); ctx.paginas.push('resultados');
        const y0 = encabezado(doc, ctx, 'Resultados', g.titulo, '');
        graficoBarras(doc, ctx, g, meses, hoy, M, y0 + 10, 540, H - 70 - y0 - 10);
        columnaDerecha(doc, ctx, g, M + 540 + 36, y0 + 14, W - 2 * M - 540 - 36);
        pie(doc, ctx, fuenteNumeros);
      }

      // 7. Cronología
      const cr = c.cronologia;
      if (cr?.items?.length) {
        pagina(doc, false); ctx.paginas.push('cronologia');
        const y0 = encabezado(doc, ctx, 'Cronología', cr.titulo || 'Del arranque a hoy', cr.bajada || '');
        const n = cr.items.length, cw = (W - 2 * M) / n, yl = y0 + 12;
        doc.moveTo(M + 9, yl).lineTo(W - M - 10, yl).lineWidth(1.2).strokeColor(C.linea).stroke();
        const yNota = cr.nota ? H - 62 - 58 : H - 62;
        cr.items.forEach((it, i) => {
          const x = M + i * cw;
          doc.circle(x + 9, yl, 8).fillAndStroke(C.lima, C.azul);
          doc.circle(x + 9, yl, 8).lineWidth(2.5).strokeColor(C.azul).stroke();
          let yy = yl + 22;
          yy += texto(doc, ctx, it.fecha, x, yy, { width: cw - 14, height: 14, font: 'P700', size: 9.5, min: 8, color: C.tinta }) + 1;
          yy += texto(doc, ctx, it.titulo, x, yy, { width: cw - 14, height: 28, font: 'P700', size: 9.5, min: 8, color: C.azul, lineGap: 0 }) + 4;
          texto(doc, ctx, it.texto, x, yy, { width: cw - 14, height: yNota - 14 - yy, size: 8.5, min: 7, color: C.gris, lineGap: 1.5 });
        });
        if (cr.nota) {
          tarjeta(doc, M, yNota, W - 2 * M, 48, false);
          const pw = pill(doc, 'Trabajo continuo', M + 16, yNota + 15);
          texto(doc, ctx, cr.nota, M + 16 + pw + 16, yNota + 9, { width: W - 2 * M - pw - 48, height: 32, size: 9.5, min: 7.5, color: C.tinta, lineGap: 1 });
        }
        pie(doc, ctx);
      }

      // 8. Mejoras recientes / 9. Próximos pasos
      seccion('mejoras', 'Mejoras recientes', 'Mejoras recientes', 'tilde');
      seccion('proximos', 'Próximos pasos', 'Próximos pasos', 'raya', n => (n <= 2 ? n : 2));

      // 10. Cierre
      pagina(doc, true); ctx.paginas.push('cierre');
      aro(doc);
      pill(doc, 'Gracias', M, 130);
      y = 158 + texto(doc, ctx, c.cierre?.titulo || 'Seguimos trabajando con ustedes', M, 158, { width: 560, height: 100, font: 'P700', size: 32, min: 22, color: C.blanco, lineGap: -2 }) + 12;
      y += texto(doc, ctx, c.cierre?.texto || 'Quedamos a disposición para definir juntos los próximos pasos.', M, y, { width: 560, height: 80, size: 11.5, min: 9, color: C.texto2, lineGap: 3 }) + 34;
      doc.image(path.join(ASSETS, 'cd-logotipo-claro.png'), M, y, { width: 250 });
      doc.font('P400').fontSize(9.5).fillColor(C.texto2).text('consultoriadigital.io', M, y + 38, { lineBreak: false });
      doc.end();
    } catch (err) { reject(err); }
  });
}

module.exports = { construirResumen, resumenIndicadores, periodoTexto };
