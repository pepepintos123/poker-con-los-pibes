// Póker entre amigos — servidor con salas
// Cada sala tiene su mesa, sus jugadores y su líder (el que la creó).
// El servidor reparte y guarda el mazo; cada jugador recibe solo sus cartas.
const express = require('express');
const http = require('http');
const path = require('path');
// Mudanza: la copia vieja del servidor (con MUDADO_A) no juega ni toca la base:
// solo manda cada link a la dirección nueva, con la misma ruta, así los links viejos de WhatsApp siguen andando.
if (process.env.MUDADO_A) {
  const destino = process.env.MUDADO_A.trim().replace(/\/+$/, '');
  const app = express();
  app.get('/salud', (q, r) => r.send('ok'));
  app.use((q, r) => r.redirect(301, destino + q.originalUrl));
  http.createServer(app).listen(process.env.PORT || 3000, () => console.log('Mudado a ' + destino));
  return;
}
const db = require('./db');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const CORRIDA_MS = Number(process.env.CORRIDA_MS) || 15000; // si el que da las cartas no toca, salen solas
const AUSENTE_MS = Number(process.env.AUSENTE_MS) || 60000; // si le toca a alguien sin conexión, se lo espera esto y se sigue sin él
const LIDER_MS = Number(process.env.LIDER_MS) || 90000; // si el líder se desconecta, a este rato otro maneja la mesa hasta que vuelva
const PAUSA = Number(process.env.PAUSA_MS) || 9000; // tiempo para ver las cartas antes de la próxima mano

/* ---------- reglas de la mesa (se eligen al crearla) ---------- */
const REGLAS = {
  caja: 5000,          // fichas por caja
  valor: 5000,         // cuánto vale una caja en la unidad del grupo (se calcula con la equivalencia)
  eqF: 1, eqV: 1, unidad: 'pesos', // equivalencia: eqF fichas = eqV [unidad]; eqV 0 = las fichas no valen nada
  sb: 100, bb: 200,    // ciegas iniciales
  subida: 'manual',    // 'manual' | 'tiempo' | 'cajas'
  cadaMin: 30,         // con 'tiempo': suben cada tantos minutos
  cadaCajas: 4,        // con 'cajas': suben cada tantas recompras en la mesa
  umbral: 1000,        // se puede comprar caja con esta cantidad de fichas o menos
  maxCajas: 0,         // máximo de cajas por jugador (0 = sin límite)
  aprobarCompras: false,
  entrada: 'libre',    // 'libre' | 'aprobacion'
  maxJug: 9,
  tiempo: 0,           // segundos por jugada (0 = sin tiempo)
};
const num = (v, min, max, def) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
// la unidad la escribe el grupo: texto corto, sin símbolos raros
const limpiarUnidad = u => String(u ?? '').replace(/[<>&"'`\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 18);
const dec2 = (v, min, max, def) => { const n = Math.round(Number(v) * 100) / 100; return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def; };
// equivalencia de una mesa (las mesas viejas solo tenían "valor por caja", en pesos)
function equiv(cfg) {
  const c = cfg || {}, caja = c.caja || REGLAS.caja;
  if (c.eqF) return { f: c.eqF, v: c.eqV || 0, u: c.unidad || 'pesos' };
  return { f: caja, v: c.valor ?? REGLAS.valor, u: 'pesos' };
}
function limpiarReglas(r = {}) {
  const c = num(r.caja, 500, 1000000, REGLAS.caja), bb = num(r.bb, 2, c, REGLAS.bb);
  const viejo = r.eqF === undefined && r.valor !== undefined; // pedido con el formato de antes
  const eqF = viejo ? c : num(r.eqF, 1, 100000000, REGLAS.eqF);
  const eqV = viejo ? num(r.valor, 0, 100000000, REGLAS.valor) : dec2(r.eqV, 0, 100000000, REGLAS.eqV);
  const unidad = viejo ? 'pesos' : (limpiarUnidad(r.unidad) || 'pesos');
  return {
    caja: c, eqF, eqV, unidad, valor: Math.round(c * eqV / eqF * 100) / 100,
    sb: num(r.sb, 1, bb - 1, Math.floor(bb / 2)), bb,
    subida: ['manual', 'tiempo', 'cajas'].includes(r.subida) ? r.subida : 'manual',
    cadaMin: num(r.cadaMin, 5, 240, REGLAS.cadaMin), cadaCajas: num(r.cadaCajas, 1, 50, REGLAS.cadaCajas),
    umbral: num(r.umbral, 0, c, Math.min(REGLAS.umbral, c)), maxCajas: num(r.maxCajas, 0, 100, 0),
    aprobarCompras: !!r.aprobarCompras, entrada: r.entrada === 'aprobacion' ? 'aprobacion' : 'libre',
    maxJug: num(r.maxJug, 2, 9, 9), tiempo: [0, 30, 60].includes(+r.tiempo) ? +r.tiempo : 0,
    ...(r.modo === 'torneo' ? reglasTorneo(r, c) : {}),
  };
}
/* ---------- torneos ---------- */
// entrada con fichas iniciales, recompras y add-on hasta cierto nivel, ciegas que suben por reloj y premios por puesto
function limpiarPremios(p) {
  let L = (Array.isArray(p) ? p : String(p || '').split(/[\/,;\s-]+/)).map(Number).filter(x => Number.isFinite(x) && x > 0).slice(0, 9);
  if (!L.length) L = [65, 35];
  const t = L.reduce((a, b) => a + b, 0);
  L = L.map(x => Math.round(x / t * 1000) / 10).sort((a, b) => b - a);
  L[0] = Math.round((L[0] + 100 - L.reduce((a, b) => a + b, 0)) * 10) / 10; // que sume 100 justo
  return L;
}
// niveles armados a mano: ciega chica, grande, ante y minutos de cada uno
function limpiarNiveles(L) {
  if (!Array.isArray(L)) return [];
  return L.slice(0, 40).map(l => {
    const bb = Math.floor(+(l && l.bb)); if (!(bb >= 2 && bb <= 1e8)) return null;
    const sb0 = Math.floor(+l.sb), sb = sb0 >= 1 && sb0 < bb ? sb0 : Math.max(1, Math.floor(bb / 2));
    const ante = Math.max(0, Math.min(bb * 2, Math.floor(+l.ante) || 0)), min = Math.max(1, Math.min(240, Math.round(+l.min) || 15));
    return { sb, bb, ante, min };
  }).filter(Boolean);
}
function reglasTorneo(r, caja) {
  const precio = dec2(r.precio, 0, 100000000, 0);
  const niveles = r.estructura === 'personal' ? limpiarNiveles(r.niveles) : [];
  const personal = niveles.length > 0;
  return {
    modo: 'torneo', subida: 'tiempo', cadaMin: personal ? niveles[0].min : num(r.cadaMin, 3, 120, 15), estructura: personal ? 'personal' : r.estructura === 'rapida' ? 'rapida' : 'normal',
    ...(personal ? { niveles, sb: niveles[0].sb, bb: niveles[0].bb } : {}),
    anteDesde: num(r.anteDesde, 0, 40, 0), precio,
    maxRecompras: num(r.maxRecompras, 0, 99, 1), hastaNivel: num(r.hastaNivel, 1, 40, 4),
    // cuándo se puede recomprar: apenas te quedás sin fichas, con pocas fichas, o en cualquier momento
    recompraCuando: ['sinFichas', 'umbral', 'cualquiera'].includes(r.recompraCuando) ? r.recompraCuando : (+r.umbral > 0 && +r.umbral < 1e8 ? 'umbral' : +r.umbral >= 1e8 ? 'cualquiera' : 'sinFichas'),
    umbral: r.recompraCuando === 'cualquiera' || (!r.recompraCuando && +r.umbral >= 1e8) ? 1e9 : r.recompraCuando === 'sinFichas' ? 0 : num(r.umbral, 0, caja, r.recompraCuando === 'umbral' ? Math.round(caja / 2) : 0),
    // varias mesas: cuántos por mesa, de cuántos es la mesa final y el máximo de anotados
    porMesa: num(r.porMesa ?? r.maxJug, 2, 9, 9), mesaFinal: num(r.mesaFinal ?? r.porMesa ?? r.maxJug, 2, 9, num(r.porMesa ?? r.maxJug, 2, 9, 9)),
    maxTotal: num(r.maxTotal ?? r.porMesa ?? r.maxJug, 2, 200, num(r.porMesa ?? r.maxJug, 2, 9, 9)), maxJug: num(r.porMesa ?? r.maxJug, 2, 9, 9),
    fichasRecompra: num(r.fichasRecompra, 100, 1000000, caja), precioRecompra: dec2(r.precioRecompra ?? precio, 0, 100000000, precio),
    addon: !!r.addon, fichasAddon: num(r.fichasAddon, 100, 1000000, caja), precioAddon: dec2(r.precioAddon ?? precio, 0, 100000000, precio),
    lugar: r.lugar === 'elegir' ? 'elegir' : 'azar', vistaArriba: !!r.vistaArriba, // dónde se sienta cada uno; si los eliminados ven las cartas
    premios: limpiarPremios(r.premios), maxCajas: 0, aprobarCompras: false,
  };
}
// estructura normal: la típica de torneo (100/200, 150/300, 200/400, 300/600…); rápida: se duplican
const MULT = [1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 600, 800, 1000];
function ciegasNivel(cfg, n) {
  if (cfg.modo === 'torneo' && cfg.estructura === 'personal' && cfg.niveles && cfg.niveles.length) { const l = cfg.niveles[Math.min(n, cfg.niveles.length - 1)]; return { sb: l.sb, bb: l.bb, ante: l.ante }; }
  const m = cfg.modo === 'torneo' && cfg.estructura !== 'rapida' ? (n < MULT.length ? MULT[n] : MULT[MULT.length - 1] * 2 ** (n - MULT.length + 1)) : 2 ** n;
  const bb = Math.round(cfg.bb * m), sb = Math.max(1, Math.min(bb - 1, Math.round(cfg.sb * m)));
  return { sb, bb, ante: cfg.modo === 'torneo' && cfg.anteDesde && n + 1 >= cfg.anteDesde ? bb : 0 };
}
const SALA_VIEJA = 1000 * 60 * 60 * 18; // se borran salas sin uso por 18 horas
const GUARDADA_VIEJA = 1000 * 60 * 60 * 24 * 30; // las guardadas para otro día, a los 30 días
// el modo online (mesas con gente de la página y fichas de juego) está apagado. Para prenderlo: ONLINE=1 en Render
const ONLINE = process.env.ONLINE === '1';
const ABIERTA_VIEJA = 1000 * 60 * 20;     // las mesas abiertas vacías, a los 20 minutos
// mesas abiertas: fichas de juego sin valor, por nivel de ciegas
const NIVELES = [ // se elige solo por el valor de la ciega
  { id: 'chicas', sb: 5, bb: 10 }, { id: 'n10', sb: 10, bb: 20 }, { id: 'medias', sb: 25, bb: 50 }, { id: 'n50', sb: 50, bb: 100 },
  { id: 'grandes', sb: 100, bb: 200 }, { id: 'n250', sb: 250, bb: 500 }, { id: 'altas', sb: 500, bb: 1000 }, { id: 'n1000', sb: 1000, bb: 2000 },
].map(n => ({ ...n, nombre: `${n.sb.toLocaleString('es-AR')}/${n.bb.toLocaleString('es-AR')}` }));
const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID || '';
// el mail de la página: contacto y remitente, salvo que en Render digan otra cosa
const MAIL_PAGINA = 'pokerhood.contacto@proton.me';
// a dónde escribe la gente si necesita ayuda: un mail o un link (https://...). CONTACTO vacío en Render = no se muestra
const CONTACTO = (() => { const c = String(process.env.CONTACTO ?? MAIL_PAGINA).trim(); return /^https:\/\/\S+$/.test(c) ? c : /^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(c) ? 'mailto:' + c : ''; })();
// tu usuario: puede resetear PINs (se ignoran mayúsculas y espacios; se pueden poner varios separados por coma)
const ADMINS = String(process.env.ADMIN_USUARIO || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const LETRAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const app = express();
// la página, con el título y la imagen que muestra WhatsApp al pegar un link (con el nombre del grupo si es una invitación)
const fs = require('fs');
const escH = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
app.use(require('compression')());
let paginaHtml = '';
const pagina = () => { if (!paginaHtml || process.env.MAILS_PRUEBA) paginaHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8'); return paginaHtml; };
app.get(['/', '/index.html'], async (req, res) => {
  let titulo = 'Pokerhood · póker con tus amigos', desc = 'Cada uno desde su celu. La página reparte, lleva las fichas y al final dice quién le paga a quién.';
  try {
    const cg = codigo(req.query.g), cs = codigo(req.query.sala), sa = cs && (salas[cs] || salas[aliasSala[cs]]);
    if (sa && sa.info.fase !== 'cerrada' && sa.info.cfg.grupoNombre) { titulo = `${sa.info.lider ? sa.info.lider + ' te espera' : 'Te esperan'} en ${sa.info.cfg.modo === 'torneo' ? 'un torneo' : 'una mesa'} de póker`; desc = `Grupo ${sa.info.cfg.grupoNombre}. Tocá para entrar y sentarte.`; }
    else if (cg) { const g = await db.grupoPor('codigo', cg); if (g) { titulo = `Te invitaron a ${g.nombre}`; desc = 'Grupo de póker en Pokerhood. Tocá para sumarte y jugar desde tu celu.'; } }
  } catch (e) { /* queda el texto de siempre */ }
  const base = URL_PUBLICA;
  res.set('Cache-Control', 'no-cache').type('html').send(pagina()
    .replace(/<meta property="og:title"[^>]*>/, `<meta property="og:title" content="${escH(titulo)}">`)
    .replace(/<meta property="og:description"[^>]*>/, `<meta property="og:description" content="${escH(desc)}">`)
    .replace(/<meta property="og:image"[^>]*>/, `<meta property="og:image" content="${escH(base)}/tarjeta.jpg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:type" content="website"><meta property="og:url" content="${escH(base)}/"><meta name="twitter:card" content="summary_large_image">`));
});
app.get('/robots.txt', (_, r) => r.type('text/plain').send('User-agent: *\nAllow: /\n'));
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (r, f) => { if (/\.(webp|woff2)$/.test(f)) r.set('Cache-Control', 'public, max-age=2592000'); } }));
app.get('/salud', (_, r) => r.send('ok'));
// fotos de perfil: se sirven aparte para no mandarlas en cada jugada
const cacheFotos = new Map();
app.get('/foto/:id', async (req, res) => {
  const id = Number(req.params.id); if (!Number.isInteger(id)) return res.sendStatus(404);
  try {
    let f = cacheFotos.get(id);
    if (!f || String(f.v) !== String(req.query.v || f.v)) {
      const r = await db.fotoDe(id); if (!r) return res.sendStatus(404);
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(r.data); if (!m) return res.sendStatus(404);
      f = { v: r.v, tipo: m[1], buf: Buffer.from(m[2], 'base64') }; cacheFotos.set(id, f);
    }
    res.set('Content-Type', f.tipo).set('Cache-Control', 'public, max-age=31536000, immutable').send(f.buf);
  } catch (e) { res.sendStatus(500); }
});
const fotoUrl = u => (u && u.avatar_v ? `/foto/${u.id}?v=${u.avatar_v}` : null);
const cacheFotosG = new Map();
app.get('/gfoto/:id', async (req, res) => {
  const id = Number(req.params.id); if (!Number.isInteger(id)) return res.sendStatus(404);
  try {
    let f = cacheFotosG.get(id);
    if (!f || String(f.v) !== String(req.query.v || f.v)) {
      const r = await db.fotoGrupo(id); if (!r) return res.sendStatus(404);
      const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(r.data); if (!m) return res.sendStatus(404);
      f = { v: r.v, tipo: m[1], buf: Buffer.from(m[2], 'base64') }; cacheFotosG.set(id, f);
    }
    res.set('Content-Type', f.tipo).set('Cache-Control', 'public, max-age=31536000, immutable').send(f.buf);
  } catch (e) { res.sendStatus(500); }
});
const fotoG = g => (g && g.fotoV ? `/gfoto/${g.id}?v=${g.fotoV}` : null);
// rangos del grupo: dueño (el creador, puede todo), admin (maneja el grupo) y miembro
const RANGO = { dueno: 2, admin: 1, miembro: 0 };
const esAdmG = rol => rol === 'admin' || rol === 'dueno';
const COLORES = ['verde', 'azul', 'bordo', 'negro'];
const server = http.createServer(app);
// las jugadas viajan comprimidas: gasta mucho menos datos en el celu y del tráfico que incluye Render
const io = new Server(server, { perMessageDeflate: { threshold: 1024, serverNoContextTakeover: true, clientNoContextTakeover: true, concurrencyLimit: 4, zlibDeflateOptions: { level: 4, memLevel: 7 } } });

/* ---------- evaluación de manos ---------- */
const RANKS = '23456789TJQKA';
const NOMBRES = ['Carta alta', 'Par', 'Doble par', 'Trío', 'Escalera', 'Color', 'Full', 'Póker', 'Escalera de color'];
function eval5(cs) {
  const r = cs.map(c => RANKS.indexOf(c[0])).sort((a, b) => b - a);
  const fl = cs.every(c => c[1] === cs[0][1]);
  const u = [...new Set(r)]; let st = -1;
  if (u.length === 5) { if (u[0] - u[4] === 4) st = u[0]; else if (u[0] === 12 && u[1] === 3) st = 3; }
  const cnt = {}; r.forEach(x => cnt[x] = (cnt[x] || 0) + 1);
  const g = Object.entries(cnt).map(([k, v]) => [+k, v]).sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const gr = g.map(x => x[0]);
  if (st >= 0 && fl) return [8, st];
  if (g[0][1] === 4) return [7, ...gr];
  if (g[0][1] === 3 && g[1][1] === 2) return [6, ...gr];
  if (fl) return [5, ...r];
  if (st >= 0) return [4, st];
  if (g[0][1] === 3) return [3, ...gr];
  if (g[0][1] === 2 && g[1][1] === 2) return [2, ...gr];
  if (g[0][1] === 2) return [1, ...gr];
  return [0, ...r];
}
const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] ?? -1) - (b[i] ?? -1); if (d) return d; } return 0; };
function best7(cs) { let b = null; for (let x = 0; x < cs.length; x++) for (let y = x + 1; y < cs.length; y++) { const e = eval5(cs.filter((_, i) => i !== x && i !== y)); if (!b || cmp(e, b) > 0) b = e; } return b; }
function mazo() {
  const d = []; for (const r of RANKS) for (const s of 'shdc') d.push(r + s);
  for (let i = d.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [d[i], d[j]] = [d[j], d[i]]; }
  return d;
}
const fmt = n => Math.round(Number(n) || 0).toLocaleString('es-AR');

/* ---------- quién le paga a quién, con la menor cantidad de transferencias ---------- */
function pagosMinimos(filas) {
  const deben = filas.filter(f => f.neto < 0).map(f => ({ id: f.id, nombre: f.nombre, m: -f.neto })).sort((a, b) => b.m - a.m);
  const cobran = filas.filter(f => f.neto > 0).map(f => ({ id: f.id, nombre: f.nombre, m: f.neto })).sort((a, b) => b.m - a.m);
  // cada pago guarda quién paga y quién cobra, para que ellos puedan marcarlo como pagado
  const pagos = []; let i = 0, j = 0;
  while (i < deben.length && j < cobran.length) {
    const m = Math.min(deben[i].m, cobran[j].m);
    if (m > 0) pagos.push({ de: deben[i].nombre, a: cobran[j].nombre, deId: deben[i].id, aId: cobran[j].id, monto: m, pagado: false });
    deben[i].m -= m; cobran[j].m -= m;
    if (!deben[i].m) i++; if (!cobran[j].m) j++;
  }
  return pagos;
}

/* ---------- una sala ---------- */
function nuevaMesa(reglas) {
  const cfg = limpiarReglas(reglas);
  return { v: 0, fase: 'espera', mano: 0, sb: cfg.sb, bb: cfg.bb, prox: null, caja: cfg.caja, boton: -1, botonId: null,
    asientos: [], comunidad: [], calle: '', turno: null, max: 0, minR: cfg.bb, resultado: null,
    cuentas: {}, log: [], pausa: false, iniciada: false, finAt: 0, esperaDesde: 0, lider: null,
    cfg, nivel: 0, nivelProx: 0, nivelDesde: Date.now(), recompras: 0, paso: 0,
    turnoHasta: 0, relojParado: false, colideres: [], solic: { compras: {}, entradas: {} }, reloj: { desde: 0, pausado: 0, pausaDesde: 0 } };
}
// mesas guardadas antes de que existieran las reglas
function completarMesa(s) {
  if (!s.cfg) s.cfg = limpiarReglas({ caja: s.caja || 5000, sb: 100, bb: 200 });
  const d = { nivel: s.bb > s.cfg.bb ? Math.round(Math.log2(s.bb / s.cfg.bb)) : 0, nivelDesde: Date.now(), recompras: 0, paso: 0, turnoHasta: 0, relojParado: false, colideres: [], solic: { compras: {}, entradas: {} } };
  for (const [k, v] of Object.entries(d)) if (s[k] === undefined) s[k] = v;
  if (s.nivelProx === undefined) s.nivelProx = s.nivel;
  if (!s.reloj) s.reloj = { desde: 0, pausado: 0, pausaDesde: 0 };
  return s;
}
const salas = {}; // code -> sala

/* ---------- torneos de varias mesas ----------
   Cada torneo tiene una mesa principal (su código es el del torneo). Las demás mesas comparten con ella
   las cuentas de los jugadores y el reloj de las ciegas. Al terminar cada mano, la mesa que quedó libre
   mira si hay que juntar mesas o pasar a alguien a la mesa con menos gente. */
const torneos = {};   // torneoId -> sala principal
const aliasSala = {}; // código de una mesa que se juntó con otra -> torneoId
const mesasT = id => { const m = torneos[id]; return m && m.st.mtt ? m.st.mtt.mesas.map(c => salas[c]).filter(Boolean) : []; };
function crearSala(code, guardado, reglas, extra) {
  let s = guardado && guardado.s ? completarMesa(guardado.s) : nuevaMesa(reglas);
  if (extra) s.cfg = { ...s.cfg, ...extra };
  const guardar = () => guardarSala(code);
  let Q = (guardado && guardado.Q) || { mazo: [], cartas: {}, mano: 0 }; // secreto
  const players = (guardado && guardado.players) || {};                 // pid -> {pid, token, apodo, sentado}
  let liderToken = (guardado && guardado.liderToken) || '';
  let ultimo = (guardado && guardado.ultimo) || Date.now();
  const sockets = {};                                                     // pid -> Set
  const ausentes = {};                                                    // pid -> timer (no se guarda)
  let tNext = null, tEmit = null, tTurno = null, tLider = null, turnoKey = '', tCorrida = null;
  const esLider = pid => pid === s.lider || s.colideres.includes(pid);
  const arrancada = () => s.cfg.abierta || s.iniciada !== false; // mesas de antes (sin el dato) siguen como venían
  const nivelCiegas = n => { const x = ciegasNivel(s.cfg, n); return { sb: x.sb, bb: x.bb }; };
  const torneo = () => s.cfg.modo === 'torneo';
  const multi = () => torneo() && !!s.cfg.torneoId && !!torneos[s.cfg.torneoId];
  const T = () => (multi() ? torneos[s.cfg.torneoId].st.mtt : null);
  const misMesas = () => (multi() ? mesasT(s.cfg.torneoId) : []);
  const vivosT = () => Object.values(s.cuentas).filter(x => x.entradas && !x.eliminado).length; // las cuentas son las de todo el torneo
  const capMesa = () => { const n = vivosT(); return n <= s.cfg.mesaFinal ? Math.max(s.cfg.mesaFinal, s.cfg.porMesa) : s.cfg.porMesa; };
  const cuentaMesa = sa => sa.st.asientos.filter(a => !(s.cuentas[a.id] || {}).eliminado).length + ((T() && T().cola[sa.code]) || []).length;
  function dondeEsta(pid) { for (const sa of misMesas()) if (sa.st.asientos.some(a => a.id === pid) || ((T().cola[sa.code]) || []).some(x => x.pid === pid)) return sa; return null; }
  function avisarMudar(pid, dest) { for (const so of sockets[pid] || []) so.emit('mudar', { sala: dest.code, mesa: dest.st.cfg.mesaNum || 1 }); }
  // pasar a un jugador (con sus fichas) a otra mesa del torneo: entra ahí en la próxima mano
  function mover(a, dest) {
    const p = players[a.id], i = s.asientos.indexOf(a); if (i < 0 || !p) return;
    s.asientos.splice(i, 1); p.sentado = false; p.movido = dest.code;
    log(`${nom(a.id)} se cambia a la mesa ${dest.st.cfg.mesaNum || ''}`);
    dest.recibir({ pid: p.pid, token: p.token, apodo: p.apodo, usuarioId: p.usuarioId, foto: p.foto, miembro: p.miembro, aprobado: true }, a.fichas);
    avisarMudar(a.id, dest);
  }
  function balancear() { // devuelve true si esta mesa se cerró para juntarse con otras
    const t = T(), mesas = misMesas(); if (!t || mesas.length < 2 || !arrancada()) return false;
    const N = vivosT(), objetivo = N <= s.cfg.mesaFinal ? 1 : Math.ceil(N / s.cfg.porMesa), cap = capMesa();
    const otras = mesas.filter(m => m.code !== code), yo = s.asientos.filter(a => !(s.cuentas[a.id] || {}).eliminado);
    if (mesas.length > objetivo && code !== s.cfg.torneoId) {
      const noPrincipales = otras.filter(m => m.code !== s.cfg.torneoId).map(cuentaMesa);
      if (!noPrincipales.length || yo.length <= Math.min(...noPrincipales)) { // se cierra esta mesa y su gente va a las otras
        for (const a of yo.slice()) {
          const dest = otras.filter(m => cuentaMesa(m) < cap).sort((x, y) => cuentaMesa(x) - cuentaMesa(y))[0] || otras[0];
          mover(a, dest);
        }
        t.mesas = t.mesas.filter(c => c !== code); aliasSala[code] = s.cfg.torneoId;
        const principal = salas[s.cfg.torneoId];
        for (const pid of Object.keys(sockets)) if (principal) { const d = dondeEsta(pid) || principal; avisarMudar(pid, d); }
        log(`La mesa ${s.cfg.mesaNum || ''} se juntó con las otras`); s.fase = 'cerrada'; s.cierre = null; s.v++; emitir();
        torneos[s.cfg.torneoId].tocar(); if (t.mesas.length === 1) { const f = salas[t.mesas[0]]; if (f) f.avisoTodos('¡Mesa final!'); }
        setTimeout(() => { delete salas[code]; db.borrarMesa(code).catch(() => {}); }, 4000);
        return true;
      }
    }
    if (mesas.length > objetivo) { // una mesa con uno solo no reparte y no se revisa sola: la despertamos para que se junte
      for (const m of otras) if (cuentaMesa(m) < 2 && m.st.fase !== 'apuestas' && m.st.fase !== 'cerrada') setTimeout(() => m.tickExt(), 0);
      return false;
    }
    if (mesas.length <= objetivo) { // balancear: si esta mesa tiene 2 o más que la más chica, pasa a uno
      const chica = otras.slice().sort((x, y) => cuentaMesa(x) - cuentaMesa(y))[0];
      if (chica && yo.length - cuentaMesa(chica) >= 2) {
        const nb = s.botonId, a = yo.filter(x => x.id !== nb && x.fichas > 0).slice(-1)[0] || yo[yo.length - 1];
        if (a) mover(a, chica);
      }
    }
    return false;
  }
  function recibirCola() {
    const t = T(); if (!t || !t.cola[code] || !t.cola[code].length) return;
    for (const x of t.cola[code]) if (sIdx(x.pid) < 0) s.asientos.push({ id: x.pid, fichas: x.fichas, apuesta: 0, total: 0, estado: 'afuera', actuo: false, ult: '', gano: 0 });
    t.cola[code] = []; torneos[s.cfg.torneoId].tocar();
  }
  // antes de empezar: cada anotado tiene una mesita y un lugar (elegido o al azar); se muestran las mesas posibles
  const mesasPosibles = () => Math.max(1, Math.ceil(s.cfg.maxTotal / s.cfg.porMesa));
  function syncPre() {
    if (!multi() || arrancada() || !s.mtt) return null;
    const pre = s.mtt.pre || (s.mtt.pre = {}), P = s.cfg.porMesa, ids = new Set(s.asientos.map(a => a.id));
    for (const id of Object.keys(pre)) if (!ids.has(id)) delete pre[id];
    const k0 = () => Math.min(mesasPosibles(), Math.max(1, Math.ceil((ids.size + 1) / P), ...Object.values(pre).map(x => x.m + 1)));
    for (const id of ids) if (!pre[id]) {
      const k = k0(), ocup = Array.from({ length: k }, (_, m) => Object.values(pre).filter(x => x.m === m).map(x => x.i));
      const lib = ocup.map((o, m) => ({ m, n: o.length })).filter(x => x.n < P).sort((a, b) => a.n - b.n || Math.random() - 0.5)[0];
      if (!lib) continue;
      const libres = Array.from({ length: P }, (_, i) => i).filter(i => !ocup[lib.m].includes(i));
      pre[id] = { m: lib.m, i: libres[Math.floor(Math.random() * libres.length)] };
    }
    return { pre, k: k0() };
  }
  function elegirLugar(pid, l) { // cada uno elige mesita y lugar (si el torneo lo deja)
    if (!multi() || arrancada() || s.cfg.lugar !== 'elegir' || !l) return false;
    const m = Math.floor(+l.m), i = Math.floor(+l.i), info = syncPre() || { pre: s.mtt.pre || (s.mtt.pre = {}), k: 1 };
    if (!(m >= 0 && m < Math.max(info.k, 1) && m < mesasPosibles() && i >= 0 && i < s.cfg.porMesa)) return false;
    if (Object.entries(info.pre).some(([id, x]) => id !== pid && x.m === m && x.i === i)) { avisar(pid, 'Ese lugar ya lo agarró otro.'); return true; }
    info.pre[pid] = { m, i }; return true;
  }
  function gruposPre(ids, k) { // arma k mesas respetando lo elegido, y las empareja (no difieren en más de uno)
    const pre = (s.mtt && s.mtt.pre) || {}, porM = new Map();
    for (const id of ids) { const m = pre[id] ? pre[id].m : -1; if (!porM.has(m)) porM.set(m, []); porM.get(m).push(id); }
    for (const L of porM.values()) L.sort((a, b) => ((pre[a] || {}).i ?? 99) - ((pre[b] || {}).i ?? 99));
    const orden = [...porM.entries()].filter(([m]) => m >= 0).sort((a, b) => b[1].length - a[1].length || a[0] - b[0]);
    const grupos = orden.slice(0, k).map(([, L]) => [...L]), pool = [...(porM.get(-1) || []), ...orden.slice(k).flatMap(([, L]) => L)];
    while (grupos.length < k) grupos.push([]);
    const tope = Math.ceil(ids.length / k), mezclar = L => L.sort(() => Math.random() - 0.5);
    for (const g of grupos) while (g.length > tope) pool.push(g.splice(Math.floor(Math.random() * g.length), 1)[0]);
    for (const id of mezclar(pool)) grupos.sort((a, b) => a.length - b.length)[0].push(id);
    for (;;) { grupos.sort((a, b) => a.length - b.length); const a = grupos[0], b = grupos[grupos.length - 1]; if (b.length - a.length <= 1) break; a.push(b.splice(Math.floor(Math.random() * b.length), 1)[0]); }
    return grupos.sort((a, b) => b.length - a.length);
  }
  function repartirMesas() { // al empezar: se arman las mesas (como se sentaron en las mesitas), parejas en cantidad
    syncPre();
    const t = T(), ids = s.asientos.map(a => a.id), k = Math.ceil(ids.length / s.cfg.porMesa), grupos = gruposPre(ids, k);
    const ord = new Map(grupos[0].map((id, i) => [id, i])); s.asientos.sort((a, b) => (ord.get(a.id) ?? 99) - (ord.get(b.id) ?? 99));
    s.cfg.mesaNum = 1;
    for (let g = 1; g < k; g++) {
      const nc = codigoNuevo(); salas[nc] = crearSala(nc, null, s.cfg, { mesaNum: g + 1, torneoId: s.cfg.torneoId, grupoId: s.cfg.grupoId, grupoNombre: s.cfg.grupoNombre, grupoColor: s.cfg.grupoColor }); const ns = salas[nc];
      ns.vincular(liderToken); t.mesas.push(nc);
      for (const id of grupos[g]) { const a = s.asientos.find(z => z.id === id); if (a) mover(a, ns); }
    }
    log(`Se armaron ${k} mesas de hasta ${s.cfg.porMesa}`);
  }
  function finTorneoTodos() { // el cierre se calcula una vez con todas las mesas y lo ven todas
    const cierre = cerrarTorneo();
    for (const sa of misMesas()) sa.cerrarCon(cierre);
  }
  // reloj del torneo: cuenta el tiempo jugado sin las pausas
  const jugado = () => { const r = s.reloj; if (!r || !r.desde) return 0; const now = r.pausaDesde || Date.now(); return Math.max(0, now - r.desde - r.pausado); };
  const minNivel = n => (s.cfg.estructura === 'personal' && s.cfg.niveles && s.cfg.niveles.length ? s.cfg.niveles[Math.min(n, s.cfg.niveles.length - 1)].min : s.cfg.cadaMin);
  const durNivel = (n = 0) => minNivel(n) * 60000;
  const finNivel = n => { let t = 0; for (let i = 0; i <= n; i++) t += durNivel(i); return t; }; // cuándo termina el nivel n, contando desde que arrancó el reloj
  const nivelPorReloj = () => { const j = jugado(); let n = 0, t = durNivel(0); while (j >= t && n < 200) { n++; t += durNivel(n); } return n; };
  const nivelAct = () => (torneo() && s.reloj.desde ? Math.max(s.nivel, nivelPorReloj()) : s.nivel);
  const periodoAbierto = () => nivelAct() + 1 <= s.cfg.hastaNivel; // recompras, add-on y entrada tardía
  const puedeRecomprar = id => { const c = s.cuentas[id]; return !!c && !c.eliminado && periodoAbierto() && (c.recompras || 0) < s.cfg.maxRecompras; };
  // guardar para otro día: no se reparte, no corre el tiempo de nadie y el reloj del torneo se para; las fichas quedan como están
  function congelar(motivo) {
    if (s.fase === 'cerrada' || s.guardada) return;
    s.guardada = Date.now(); s.pausa = true; pausarReloj(true);
    clearTimeout(tTurno); clearTimeout(tNext); s.relojParado = true; s.turnoHasta = 0; turnoKey = 'congelada';
    log(motivo);
  }
  function descongelar(pid) {
    if (!s.guardada) return;
    s.guardada = 0; s.pausa = false; pausarReloj(false); s.relojParado = false; turnoKey = '';
    log(`${nom(pid)} retomó ${torneo() ? 'el torneo' : 'la mesa'}`); reloj();
  }
  function arrancarReloj() { if (torneo() && !s.reloj.desde) { Object.assign(s.reloj, { desde: Date.now(), pausado: 0, pausaDesde: s.pausa ? Date.now() : 0 }); s.nivelDesde = Date.now(); } }
  function pausarReloj(on) {
    const r = s.reloj; if (!torneo() || !r.desde) return;
    if (on && !r.pausaDesde) r.pausaDesde = Date.now();
    if (!on && r.pausaDesde) { r.pausado += Date.now() - r.pausaDesde; r.pausaDesde = 0; }
  }
  const avisar = (pid, texto) => { for (const so of sockets[pid] || []) so.emit('aviso', texto); };

  const online = pid => !!(sockets[pid] && sockets[pid].size);
  const nom = pid => (players[pid] && players[pid].apodo) || 'Alguien';
  const sIdx = id => s.asientos.findIndex(a => a.id === id);
  const nextIdx = (from, pred) => { const n = s.asientos.length; for (let k = 1; k <= n; k++) { const i = ((from + k) % n + n) % n; if (pred(s.asientos[i], i)) return i; } return -1; };
  const log = t => { s.log = [...s.log, t].slice(-40); };
  const potOf = () => s.asientos.reduce((t, a) => t + (a.total || 0), 0);
  const cta = id => s.cuentas[id] || (s.cuentas[id] = { cajas: 0, guard: 0, pend: 0 });

  function post(a, x, t) { const p = Math.min(x, a.fichas); a.fichas -= p; a.apuesta += p; a.total += p; if (a.fichas === 0) a.estado = 'allin'; a.ult = t; }
  function subirAuto() { // subida automática de ciegas, se aplica al arrancar cada mano
    const c = s.cfg; let objetivo = s.nivel;
    if (torneo()) objetivo = nivelAct();
    else if (c.subida === 'tiempo' && Date.now() - s.nivelDesde >= c.cadaMin * 60000) objetivo = s.nivel + 1;
    if (c.subida === 'cajas') objetivo = Math.max(s.nivel, Math.floor(s.recompras / c.cadaCajas));
    if (objetivo > s.nivel && (!s.prox || s.nivelProx < objetivo)) { s.nivelProx = objetivo; s.prox = nivelCiegas(objetivo); }
  }
  function startHand() {
    subirAuto();
    if (s.prox) {
      s.sb = s.prox.sb; s.bb = s.prox.bb; s.prox = null;
      if (s.nivelProx !== s.nivel) { s.nivel = s.nivelProx; s.nivelDesde = Date.now(); log(`Suben las ciegas: ${fmt(s.sb)}/${fmt(s.bb)}`); }
    }
    if (s.asientos.filter(a => a.fichas > 0).length < 2) return false;
    s.mano++;
    s.asientos.forEach(a => { a.inicio = a.fichas; });
    s.asientos.forEach(a => Object.assign(a, { estado: a.fichas > 0 ? 'activo' : 'afuera', apuesta: 0, total: 0, ante: 0, actuo: false, ver: null, ult: '', gano: 0 }));
    s.vuelto = null;
    const en = a => a.estado !== 'afuera';
    s.boton = nextIdx(sIdx(s.botonId), en); s.botonId = s.asientos[s.boton].id;
    const d = mazo(); Q.cartas = {}; Q.mano = s.mano;
    for (const a of s.asientos) if (en(a)) Q.cartas[a.id] = [d.pop(), d.pop()];
    Q.mazo = d;
    const heads = s.asientos.filter(en).length === 2;
    const sbI = heads ? s.boton : nextIdx(s.boton, en), bbI = nextIdx(sbI, en);
    post(s.asientos[sbI], s.sb, 'Ciega chica'); post(s.asientos[bbI], s.bb, 'Ciega grande');
    const ante = torneo() ? ciegasNivel(s.cfg, s.nivel).ante : 0;
    if (ante) { const a = s.asientos[bbI], p = Math.min(ante, a.fichas); a.fichas -= p; a.total += p; a.ante = p; if (a.fichas === 0) a.estado = 'allin'; a.ult = 'Ciega grande + ante'; }
    s.max = Math.max(s.asientos[sbI].apuesta, s.asientos[bbI].apuesta); s.minR = s.bb;
    s.calle = 'preflop'; s.comunidad = []; s.fase = 'apuestas'; s.corrida = null; s.resultado = null; s.turno = null;
    log(`Mano #${s.mano} · ciegas ${fmt(s.sb)}/${fmt(s.bb)}${ante ? ` · ante ${fmt(ante)}` : ''}`);
    s.paso++; advance(bbI); return true;
  }
  // lo que apostaste de más y nadie igualó vuelve a tus fichas: no es algo que hayas ganado
  function devolverSobrante() {
    const o = [...s.asientos].sort((x, y) => y.apuesta - x.apuesta), a = o[0], de = a ? a.apuesta - (o[1] ? o[1].apuesta : 0) : 0;
    if (!(de > 0) || (a.estado !== 'activo' && a.estado !== 'allin')) return;
    a.fichas += de; a.apuesta -= de; a.total -= de;
    if (/^All-in/.test(a.ult)) a.ult = 'All-in ' + fmt(a.apuesta);
    s.vuelto = { id: a.id, monto: de };
    log(`A ${nom(a.id)} le vuelven ${fmt(de)} que nadie igualó`);
  }
  function advance(from) {
    const en = s.asientos.filter(a => a.estado === 'activo' || a.estado === 'allin');
    if (en.length === 1) { devolverSobrante(); return ganaSolo(en[0]); }
    const act = s.asientos.filter(a => a.estado === 'activo');
    const done = act.length === 0 || (act.length === 1 && act[0].apuesta >= s.max) || act.every(a => a.actuo && a.apuesta === s.max);
    if (!done) { const i = nextIdx(from, a => a.estado === 'activo' && (!a.actuo || a.apuesta < s.max)); s.turno = s.asientos[i].id; return; }
    devolverSobrante();
    s.asientos.forEach(a => { a.apuesta = 0; a.actuo = false; if (a.estado === 'activo') a.ult = ''; });
    s.max = 0; s.minR = s.bb; s.turno = null;
    if (s.calle === 'river') return showdown();
    // all-in: ya nadie puede apostar. Se dan vuelta las cartas y uno de los que siguen da el flop, el turn y el river
    if (en.length >= 2 && act.length <= 1) {
      en.forEach(a => { a.ver = Q.cartas[a.id]; });
      const n = s.asientos.length, orden = []; for (let k = 1; k <= n; k++) orden.push(s.asientos[(s.boton + k) % n]);
      let q = null; for (const a of orden) if (en.includes(a) && (!q || a.fichas + a.total > q.fichas + q.total)) q = a; // más fichas; si empatan, el más cerca de la ciega chica
      s.corrida = { quien: q.id, hasta: Date.now() + CORRIDA_MS };
      log(`All-in. ${nom(q.id)} da las cartas`);
      prepCalle();
      return armarCorrida();
    }
    darCalle();
    advance(s.boton);
  }
  function darCalle() {
    Q.mazo.pop(); // quemar
    if (s.calle === 'preflop') { s.comunidad = [Q.mazo.pop(), Q.mazo.pop(), Q.mazo.pop()]; s.calle = 'flop'; }
    else { s.comunidad = [...s.comunidad, Q.mazo.pop()]; s.calle = s.calle === 'flop' ? 'turn' : 'river'; }
  }
  // la próxima calle queda boca abajo en la mesa: el que da la va orejeando carta por carta
  function prepCalle() {
    Q.mazo.pop(); // quemar
    const n = s.calle === 'preflop' ? 3 : 1;
    s.corrida.prox = Array.from({ length: n }, () => Q.mazo.pop());
    s.corrida.vistas = Array(n).fill(false);
  }
  function armarCorrida() {
    clearTimeout(tCorrida); tCorrida = null;
    if (!s.corrida || s.fase !== 'apuestas') return;
    tCorrida = setTimeout(() => darCarta(null), Math.max(500, s.corrida.hasta - Date.now()));
  }
  // pid null = se acabó el tiempo; i undefined = todas las de esta calle
  function revelar(pid, i) {
    const c = s.corrida; if (!c || s.fase !== 'apuestas' || !c.prox) return;
    if (pid !== null && pid !== c.quien && !esLider(pid)) return;
    if (i === undefined || i === null) c.vistas = c.vistas.map(() => true);
    else { i = Number(i); if (!(i >= 0 && i < c.vistas.length) || c.vistas[i]) return; c.vistas[i] = true; }
    if (c.vistas.every(Boolean)) {
      s.comunidad = [...s.comunidad, ...c.prox];
      s.calle = s.calle === 'preflop' ? 'flop' : s.calle === 'flop' ? 'turn' : 'river';
      log(`${pid === null ? 'Salen solas' : nom(pid) + ' da'}: ${s.calle === 'flop' ? 'el flop' : 'el ' + s.calle}`);
      if (s.calle === 'river') { s.corrida = null; clearTimeout(tCorrida); tCorrida = null; showdown(); }
      else { prepCalle(); c.hasta = Date.now() + CORRIDA_MS; armarCorrida(); }
    } else { c.hasta = Date.now() + CORRIDA_MS; armarCorrida(); }
    tick();
  }
  const darCarta = pid => revelar(pid);
  // lo que va levantando el que orejea se ve en vivo en los demás teléfonos (no se guarda)
  function orejaMov(pid, d) {
    const c = s.corrida; if (!c || s.fase !== 'apuestas' || !d || pid !== c.quien) return;
    const m = { mano: s.mano, i: Number(d.i) || 0, x: Math.max(0, Math.min(160, Number(d.x) || 0)) };
    for (const [q, set] of Object.entries(sockets)) if (q !== pid) for (const so of set) so.emit('oreja', m);
  }
  function fin() {
    s.fase = 'fin'; s.turno = null; s.finAt = Date.now(); s.corrida = null; clearTimeout(tCorrida); tCorrida = null;
    // historial: las últimas manos, con lo que puso y ganó cada uno (las cartas solo si se mostraron)
    const jug = s.asientos.filter(a => a.estado !== 'afuera').map(a => ({ id: a.id, nombre: nom(a.id), ver: a.ver || null, puso: a.total || 0, gano: a.gano || 0, fold: a.estado === 'fold' }));
    s.manos = [...(s.manos || []), { mano: s.mano, sb: s.sb, bb: s.bb, board: [...s.comunidad], jug, res: (s.resultado || []).map(r => ({ id: r.id, nombre: nom(r.id), monto: r.monto, mano: r.mano })) }].slice(-15);
    // mesas abiertas: el rating sube o baja según las ciegas grandes ganadas o perdidas (máx. 15 por mano)
    if (s.cfg.abierta) for (const j of jug) {
      const uid = players[j.id] && players[j.id].usuarioId; if (!uid || (!j.puso && !j.gano)) continue;
      const d = Math.max(-15, Math.min(15, Math.round((j.gano - j.puso) / s.bb)));
      db.sumarRating(uid, d).catch(() => {});
    }
    s.asientos.forEach(a => { a.apuesta = 0; });
  }
  function ganaSolo(w) { const p = potOf(); w.fichas += p; w.gano = p; s.resultado = [{ id: w.id, monto: p, mano: '' }]; log(`${nom(w.id)} se lleva ${fmt(p)}`); fin(); }
  function showdown() {
    const con = s.asientos.filter(a => a.estado === 'activo' || a.estado === 'allin'), sc = {};
    con.forEach(a => { a.ver = Q.cartas[a.id]; sc[a.id] = best7([...a.ver, ...s.comunidad]); });
    const n = s.asientos.length, orden = []; for (let k = 1; k <= n; k++) orden.push(s.asientos[(s.boton + k) % n]);
    // el ante es de la mesa: va al pozo principal, no cuenta como apuesta del que lo puso
    const ap = a => a.total - (a.ante || 0), antes = s.asientos.reduce((t, a) => t + (a.ante || 0), 0);
    const lv = [...new Set(con.map(ap))].sort((x, y) => x - y), gan = {};
    let prev = 0, dist = 0, lastW = [];
    for (const L of lv) {
      let p = L === lv[0] ? antes : 0; s.asientos.forEach(a => { p += Math.min(ap(a), L) - Math.min(ap(a), prev); });
      const el = con.filter(a => ap(a) >= L); let b = null; el.forEach(a => { if (!b || cmp(sc[a.id], b) > 0) b = sc[a.id]; });
      const w = orden.filter(a => el.includes(a) && cmp(sc[a.id], b) === 0); lastW = w;
      const q = Math.floor(p / w.length); let r = p - q * w.length;
      w.forEach(a => { const x = q + (r > 0 ? 1 : 0); if (r > 0) r--; gan[a.id] = (gan[a.id] || 0) + x; });
      dist += p; prev = L;
    }
    const rest = potOf() - dist; if (rest > 0 && lastW[0]) gan[lastW[0].id] = (gan[lastW[0].id] || 0) + rest;
    s.resultado = Object.entries(gan).map(([id, m]) => { const a = s.asientos[sIdx(id)]; a.fichas += m; a.gano = m; return { id, monto: m, mano: NOMBRES[sc[id][0]] }; });
    s.resultado.forEach(r => log(`${nom(r.id)} gana ${fmt(r.monto)} con ${r.mano}`));
    fin();
  }
  function aplicar(id, tipo, monto, porLider) {
    const i = sIdx(id); if (i < 0 || s.fase !== 'apuestas' || s.turno !== id || s.guardada) return false;
    const a = s.asientos[i], toCall = s.max - a.apuesta;
    const put = x => { x = Math.max(0, Math.min(x, a.fichas)); a.fichas -= x; a.apuesta += x; a.total += x; if (a.fichas === 0) a.estado = 'allin'; };
    const pagar = () => { if (toCall <= 0) { a.ult = 'Pasa'; return; } put(toCall); a.ult = a.estado === 'allin' ? 'All-in ' + fmt(a.apuesta) : 'Paga ' + fmt(a.apuesta); };
    if (tipo === 'allin') { monto = a.apuesta + a.fichas; tipo = monto > s.max ? 'raise' : 'call'; }
    if (tipo === 'fold') { a.estado = 'fold'; a.ult = 'Se fue al mazo'; }
    else if (tipo === 'check') { if (toCall > 0) return false; a.ult = 'Pasa'; }
    else if (tipo === 'call') pagar();
    else if (tipo === 'raise') {
      const tope = a.apuesta + a.fichas;
      const t = Math.min(Math.max(Math.floor(+monto || 0), s.max + s.minR), tope);
      if (t <= s.max) pagar();
      else {
        const inc = t - s.max, apuesta = s.max === 0; put(t - a.apuesta); if (inc >= s.minR) s.minR = inc; s.max = t;
        s.asientos.forEach(o => { if (o !== a && o.estado === 'activo') o.actuo = false; });
        a.ult = (a.estado === 'allin' ? 'All-in ' : apuesta ? 'Apuesta ' : 'Sube a ') + fmt(t);
      }
    } else return false;
    if (porLider === 'tiempo') a.ult += ' (se le acabó el tiempo)';
    else if (porLider) a.ult += ' (lo tocó el líder)';
    a.actuo = true; s.paso++; log(`${nom(id)}: ${a.ult}`); advance(i); return true;
  }

  // sentar, recomprar y arrancar la próxima mano
  function tick() {
    ultimo = Date.now();
    if (s.fase === 'cerrada') { s.v++; emitir(); guardar(); return; }
    if (s.fase !== 'apuestas') {
      if (s.cfg.abierta) for (const a of s.asientos) if (a.fichas <= 0 && players[a.id] && players[a.id].sentado) {
        players[a.id].sentado = false; avisar(a.id, 'Te quedaste sin fichas en esta mesa. Podés volver a sentarte con fichas de tu saldo.');
      }
      if (multi()) recibirCola();
      if (torneo()) { const fin = eliminar(); if (fin) return; }
      s.asientos = s.asientos.filter(a => {
        if (players[a.id] && players[a.id].sentado) return true;
        if (torneo()) { // en el torneo tus fichas siguen en la mesa aunque te levantes (te pasan solo); antes de empezar, te borrás
          if (arrancada()) return true;
          delete s.cuentas[a.id]; log(`${nom(a.id)} se baja del torneo`); return false;
        }
        cta(a.id).guard = a.fichas; log(`${nom(a.id)} se levanta con ${fmt(a.fichas)}`);
        if (s.cfg.abierta) devolver(a.id);
        return false;
      });
      for (const p of Object.values(players)) if (p.sentado && sIdx(p.pid) < 0 && (s.asientos.length < (multi() && !arrancada() ? s.cfg.maxTotal : s.cfg.maxJug) || (multi() && arrancada()))) {
        if (multi() && ((T().cola[code]) || []).some(x => x.pid === p.pid)) continue;
        const c = cta(p.pid); let f = c.guard || 0; c.guard = 0;
        if (multi() && arrancada() && !c.eliminado && !c.entradas) { // entrada tardía en un torneo de varias mesas
          if (!periodoAbierto()) { p.sentado = false; avisar(p.pid, 'La inscripción del torneo ya cerró.'); continue; }
          if (Object.values(s.cuentas).filter(x => x.entradas).length >= s.cfg.maxTotal) { p.sentado = false; avisar(p.pid, 'El torneo ya está lleno.'); continue; }
          const dest = misMesas().filter(m => cuentaMesa(m) < capMesa()).sort((x, y) => cuentaMesa(x) - cuentaMesa(y))[0];
          if (!dest) { p.sentado = false; avisar(p.pid, 'No hay lugar en ninguna mesa.'); continue; }
          Object.assign(c, { entradas: 1, cajas: 1, recompras: 0, addon: 0, pagado: s.cfg.precio, nombre: nom(p.pid), uid: p.usuarioId || null });
          if (dest.code !== code) { p.sentado = false; p.movido = dest.code; log(`${nom(p.pid)} entra al torneo (mesa ${dest.st.cfg.mesaNum})`);
            dest.recibir({ pid: p.pid, token: p.token, apodo: p.apodo, usuarioId: p.usuarioId, foto: p.foto, miembro: p.miembro, aprobado: true }, s.cfg.caja); avisarMudar(p.pid, dest); continue; }
          s.asientos.push({ id: p.pid, fichas: s.cfg.caja, apuesta: 0, total: 0, estado: 'afuera', actuo: false, ult: '', gano: 0 });
          log(`${nom(p.pid)} entra al torneo (entrada tardía)`); continue;
        }
        if (multi() && arrancada() && s.asientos.length >= s.cfg.maxJug) { p.sentado = false; continue; }
        if (torneo()) {
          if (c.eliminado) { p.sentado = false; avisar(p.pid, `Ya quedaste afuera de este torneo (puesto ${c.puesto}).`); continue; }
          if (arrancada() && !periodoAbierto()) { p.sentado = false; avisar(p.pid, 'La inscripción del torneo ya cerró.'); continue; }
          if (c.entradas && multi()) { p.sentado = false; continue; } // ya está jugando en otra mesa del torneo
          Object.assign(c, { entradas: 1, cajas: 1, recompras: 0, addon: 0, pagado: s.cfg.precio, nombre: nom(p.pid), uid: p.usuarioId || null });
          s.asientos.push({ id: p.pid, fichas: s.cfg.caja, apuesta: 0, total: 0, estado: 'afuera', actuo: false, ult: '', gano: 0 });
          log(`${nom(p.pid)} entra al torneo${arrancada() ? ' (entrada tardía)' : ''}`); continue;
        }
        if (f <= 0 && !c.pend) { // se sienta por primera vez, o vuelve sin fichas y compra otra caja (con las mismas reglas que una compra)
          if (s.cfg.abierta) { p.sentado = false; continue; }
          if (c.cajas > 0 && s.cfg.maxCajas && c.cajas >= s.cfg.maxCajas) { p.sentado = false; avisar(p.pid, 'En esta mesa ya no podés comprar más fichas.'); continue; }
          if (c.cajas > 0 && s.cfg.aprobarCompras && !esLider(p.pid)) { p.sentado = false; s.solic.compras[p.pid] = true; log(`${nom(p.pid)} pide otra caja para volver`); avisar(p.pid, 'Le pedimos permiso al que maneja la mesa para que compres más fichas.'); continue; }
          c.cajas++; f = s.caja;
        }
        s.asientos.push({ id: p.pid, fichas: f, apuesta: 0, total: 0, estado: 'afuera', actuo: false, ult: '', gano: 0 });
        log(`${nom(p.pid)} se sienta`);
      }
      if (torneo()) for (const a of s.asientos) { const c = s.cuentas[a.id]; if (!c) continue;
        if (c.pendR) { a.fichas += s.cfg.fichasRecompra; c.recompras = (c.recompras || 0) + 1; c.cajas++; c.pagado = Math.round((c.pagado + s.cfg.precioRecompra) * 100) / 100; c.pendR = 0; c.retiro = false; s.recompras++; }
        if (c.pendA) { a.fichas += s.cfg.fichasAddon; c.addon = 1; c.retiro = false; c.pagado = Math.round((c.pagado + s.cfg.precioAddon) * 100) / 100; c.pendA = 0; }
      }
      for (const a of s.asientos) { const c = s.cuentas[a.id]; if (c && c.pend > 0) { a.fichas += c.pend * s.caja; c.cajas += c.pend; s.recompras += c.pend; c.pend = 0; } }
      if (multi() && balancear()) return;
      if (s.cierraLuego && s.fase === 'fin') { // era la última mano: un ratito para ver cómo terminó y se cierra
        const left = s.finAt + Math.min(PAUSA, 6000) - Date.now();
        if (left <= 0) { s.cierraLuego = false; return cerrarMesa(s.lider); }
        clearTimeout(tNext); tNext = setTimeout(tick, left + 50);
      }
      else if (!s.pausa && arrancada() && s.asientos.filter(a => a.fichas > 0).length >= 2) {
        if (s.fase === 'espera' && !s.esperaDesde) s.esperaDesde = Date.now();
        const left = s.fase === 'espera' ? 4000 - (Date.now() - s.esperaDesde) : s.finAt + PAUSA - Date.now();
        if (left <= 0) { s.esperaDesde = 0; startHand(); }
        else { clearTimeout(tNext); tNext = setTimeout(tick, left + 50); }
      }
    }
    reloj();
    s.v++; emitir(); guardar();
  }
  // torneo: el que se queda sin fichas y no puede (o no quiere) recomprar queda afuera con su puesto
  function eliminar() {
    if (!arrancada()) return false;
    const vivos = s.asientos.filter(a => !(s.cuentas[a.id] || {}).eliminado);
    const caen = vivos.filter(a => { const c = s.cuentas[a.id] || {}; return a.fichas <= 0 && !c.pendR && !c.pendA && (c.retiro || !puedeRecomprar(a.id)); })
      .sort((x, y) => (x.inicio || 0) - (y.inicio || 0)); // el que tenía menos al empezar la mano queda más abajo
    const base = multi() ? vivosT() : vivos.length;
    caen.forEach((a, k) => {
      const c = cta(a.id); c.eliminado = true; c.puesto = base - k;
      log(`${nom(a.id)} queda afuera en el puesto ${c.puesto}`); avisar(a.id, `Quedaste afuera del torneo en el puesto ${c.puesto}.`);
      if (players[a.id]) players[a.id].sentado = false;
    });
    if (caen.length) s.asientos = s.asientos.filter(a => !caen.includes(a));
    if (multi()) { if (vivosT() === 1 && Object.values(s.cuentas).filter(x => x.entradas).length >= 2) { finTorneoTodos(); return true; } return false; }
    const quedan = s.asientos.filter(a => !(s.cuentas[a.id] || {}).eliminado);
    if (quedan.length === 1 && Object.values(s.cuentas).filter(x => x.entradas).length >= 2 && quedan[0].fichas > 0) { cerrarMesa(null); return true; }
    return false;
  }
  function cerrarTorneo() {
    const c = s.cfg, ids = Object.keys(s.cuentas).filter(id => s.cuentas[id].entradas);
    const fichasDe = id => { const x = s.cuentas[id]; let f = 0;
      for (const sa of (multi() ? misMesas() : [null])) { const st = sa ? sa.st : s, a = st.asientos.find(z => z.id === id); if (a) f += a.fichas + (st.fase === 'apuestas' ? a.total : 0); const q = sa && T().cola[sa.code]; if (q) for (const e of q) if (e.pid === id) f += e.fichas; }
      return f + (x.pendR ? c.fichasRecompra : 0) + (x.pendA ? c.fichasAddon : 0); };
    for (const id of ids) { const x = s.cuentas[id]; // si se termina antes: lo que no se jugó se cobra igual (se pidió)
      if (x.pendR) { x.recompras = (x.recompras || 0) + 1; x.cajas++; x.pagado += c.precioRecompra; }
      if (x.pendA) { x.addon = 1; x.pagado += c.precioAddon; } }
    const vivos = ids.filter(id => !s.cuentas[id].eliminado).sort((a, b) => fichasDe(b) - fichasDe(a));
    vivos.forEach((id, k) => { s.cuentas[id].puesto = k + 1; });
    const pozoC = Math.round(ids.reduce((t, id) => t + s.cuentas[id].pagado * 100, 0));
    let pr = c.premios.slice(0, ids.length); const tp = pr.reduce((a, b) => a + b, 0) || 1; pr = pr.map(x => x / tp);
    const premioC = pr.map(x => Math.floor(pozoC * x)); if (premioC.length) premioC[0] += pozoC - premioC.reduce((a, b) => a + b, 0);
    const filas = ids.map(id => { const x = s.cuentas[id], premio = premioC[x.puesto - 1] || 0, pag = Math.round(x.pagado * 100);
      return { id, usuarioId: (players[id] && players[id].usuarioId) || x.uid || null, nombre: players[id] ? nom(id) : (x.nombre || 'Jugador'), puesto: x.puesto, fichas: x.eliminado ? 0 : fichasDe(id),
        cajas: x.cajas || 1, recompras: x.recompras || 0, addon: x.addon || 0, pagado: pag / 100, premio: premio / 100, cent: premio - pag }; }).sort((a, b) => a.puesto - b.puesto);
    const pagos = pagosMinimos(filas.map(f => ({ ...f, neto: f.cent }))).map(p => ({ ...p, monto: p.monto / 100, fichas: 0 }));
    for (const f of filas) { f.neto = f.cent / 100; delete f.cent; }
    const u = equiv(c).u, conValor = pozoC > 0;
    return { torneo: true, fecha: Date.now(), grupoId: c.grupoId || null, grupoNombre: c.grupoNombre || null, caja: c.caja, eqF: 1, eqV: conValor ? 1 : 0, unidad: u,
      pozo: pozoC / 100, premios: c.premios, niveles: nivelAct() + 1, filas, pagos: conValor ? pagos : [] };
  }
  // Cerrar la mesa: cuentas finales, quién le paga a quién, y se guarda en el balance de cada uno
  function cerrarMesa(pid) {
    if (s.fase === 'apuestas') return avisar(pid, 'Esperá que termine la mano para cerrar la mesa.');
    if (multi()) { if (misMesas().some(sa => sa.st.fase === 'apuestas')) return avisar(pid, 'Esperá que terminen las manos en todas las mesas.'); finTorneoTodos(); return; }
    if (torneo()) { s.cierre = cerrarTorneo(); return cerrado(pid); }
    const c = s.cfg, filas = [], eq = equiv(c);
    for (const [id, x] of Object.entries(s.cuentas)) {
      const a = s.asientos[sIdx(id)], fichas = (a ? a.fichas : 0) + (x.guard || 0) + (x.pend || 0) * s.caja, cajas = (x.cajas || 0) + (x.pend || 0);
      if (!cajas) continue;
      const netoF = fichas - cajas * s.caja;
      // la cuenta se hace en centavos de la unidad para que no queden decimales sueltos
      filas.push({ id, usuarioId: (players[id] && players[id].usuarioId) || null, nombre: nom(id), cajas, fichas, netoF, cent: Math.round(netoF * eq.v / eq.f * 100) });
    }
    // el redondeo puede dejar unos centavos sueltos: se los queda (o los pone) el que más ganó
    const sobra = filas.reduce((t, f) => t + f.cent, 0);
    if (sobra && filas.length) filas.reduce((m, f) => (f.cent > m.cent ? f : m)).cent -= sobra;
    const pagos = pagosMinimos(filas.map(f => ({ ...f, neto: f.cent }))).map(p => ({ ...p, monto: p.monto / 100, fichas: Math.round(p.monto / 100 * eq.f / (eq.v || 1)) }));
    for (const f of filas) { f.neto = f.cent / 100; delete f.cent; }
    s.cierre = { fecha: Date.now(), grupoId: c.grupoId || null, grupoNombre: c.grupoNombre || null, valor: c.valor, caja: s.caja, eqF: eq.f, eqV: eq.v, unidad: eq.u, filas: filas.sort((a, b) => b.netoF - a.netoF), pagos: eq.v ? pagos : [] };
    return cerrado(pid);
  }
  function cerrado(pid) {
    const c = s.cfg;
    clearTimeout(tNext); clearTimeout(tTurno); turnoKey = ''; pausarReloj(true);
    s.fase = 'cerrada'; s.turno = null; s.turnoHasta = 0;
    log(pid ? `${nom(pid)} ${torneo() ? 'terminó el torneo' : 'cerró la mesa'}` : `Terminó el torneo: ganó ${s.cierre.filas[0] ? s.cierre.filas[0].nombre : ''}`);
    if (!multi() || code === s.cfg.torneoId) db.guardarCierre(code, { ...s.cierre, reglas: c }).then(id => { s.cierre.guardado = !!id; s.cierre.id = id; s.v++; emitir(); guardar(); })
      .catch(e => { console.error('No se pudo guardar el cierre', e.message); s.cierre.guardado = false; s.cierre.error = true; s.v++; emitir(); });
    s.v++; emitir(); guardar();
  }

  // reloj de la jugada (si la mesa tiene tiempo)
  function reloj() {
    if (s.guardada) return;
    const key = s.fase === 'apuestas' && s.turno ? `${s.mano}|${s.paso}|${s.turno}` : '';
    if (key === turnoKey) return;
    turnoKey = key; clearTimeout(tTurno); s.relojParado = false; s.turnoHasta = 0;
    if (key && torneo() && players[s.turno] && players[s.turno].sentado === false) { tTurno = setTimeout(() => vencer(key), 1500); return; } // se levantó: pasa o tira solo
    if (key && s.cfg.tiempo) {
      s.turnoHasta = Date.now() + s.cfg.tiempo * 1000;
      tTurno = setTimeout(() => vencer(key), s.cfg.tiempo * 1000);
    } else if (key) esperarAusente();
  }
  // sin tiempo por jugada: si al que le toca se le cortó, se lo espera un minuto y se sigue sin él
  function esperarAusente() {
    const key = turnoKey; if (!key || s.cfg.tiempo || !s.turno || online(s.turno) || !s.asientos.some(a => online(a.id))) return;
    clearTimeout(tTurno); tTurno = setTimeout(() => { if (key === turnoKey && s.turno && !online(s.turno)) vencer(key); }, AUSENTE_MS);
  }
  function vigilarLider() { // si el líder se fue, maneja otro hasta que vuelva: así siempre alguien puede cerrar la mesa
    clearTimeout(tLider); if (s.cfg.abierta || s.fase === 'cerrada' || !s.lider || online(s.lider)) return;
    tLider = setTimeout(() => {
      if (online(s.lider) || s.fase === 'cerrada') return;
      const nuevo = [...s.colideres, ...s.asientos.map(a => a.id)].find(id => id !== s.lider && online(id)); if (!nuevo) return;
      s.titular = s.titular || s.lider; const antes = s.lider; s.lider = nuevo;
      log(`${nom(antes)} se desconectó: maneja la mesa ${nom(nuevo)} hasta que vuelva`); avisar(nuevo, `${nom(antes)} se desconectó. Mientras tanto, la mesa la manejás vos.`);
      s.v++; emitir(); guardar();
    }, LIDER_MS);
  }
  function vencer(key) {
    if (key !== turnoKey || !s.turno || s.relojParado) return;
    const a = s.asientos[sIdx(s.turno)], pj = players[s.turno];
    if (pj && pj.sentado && !online(s.turno) && !s.cfg.abierta) { pj.sentado = false; pj.ausente = true; log(`${nom(s.turno)} se quedó sin conexión: sigue cuando vuelva`); } // le guardamos las fichas
    aplicar(s.turno, a && a.apuesta >= s.max ? 'check' : 'fold', 0, 'tiempo');
    tick();
  }
  function pararReloj(pid) {
    if (!s.cfg.tiempo || !s.turno || s.relojParado || (pid !== s.turno && !esLider(pid))) return;
    clearTimeout(tTurno); s.relojParado = true; s.turnoHasta = 0;
    log(pid === s.turno ? `${nom(pid)} paró el tiempo` : `${nom(pid)} paró el tiempo de ${nom(s.turno)}`);
    s.v++; emitir(); guardar();
  }

  // mesas abiertas: lo que te llevás de la mesa vuelve a tu saldo de fichas de juego
  function devolver(pid) {
    const c = cta(pid), x = c.guard || 0, uid = players[pid] && players[pid].usuarioId; if (x <= 0 || !uid) return;
    c.guard = 0;
    db.moverFichas(uid, x).then(f => { for (const so of sockets[pid] || []) so.emit('saldo', { fichas: f }); }).catch(e => console.error('No se pudieron devolver fichas', e.message));
  }
  function publico() {
    const jug = {};
    for (const p of Object.values(players)) jug[p.pid] = { apodo: p.apodo, sentado: !!p.sentado, online: online(p.pid), invitado: !p.usuarioId, foto: p.foto || null };
    let tor = null; const pre = torneo() ? syncPre() : null;
    if (torneo()) {
      const cs = Object.values(s.cuentas).filter(x => x.entradas);
      tor = { iniciado: !!s.reloj.desde, jugado: jugado(), dur: durNivel(nivelAct()), finNivel: finNivel(nivelAct()), nivelReloj: nivelAct(), abierta: periodoAbierto(),
        niveles: Array.from({ length: 30 }, (_, n) => ciegasNivel(s.cfg, n)), ante: ciegasNivel(s.cfg, s.nivel).ante,
        entradas: cs.length, recompras: cs.reduce((t, x) => t + (x.recompras || 0), 0), addons: cs.reduce((t, x) => t + (x.addon || 0), 0),
        pozo: Math.round(cs.reduce((t, x) => t + x.pagado * 100, 0)) / 100, quedan: multi() && arrancada() ? vivosT() : s.asientos.length,
        mesas: multi() ? misMesas().map(m => ({ sala: m.code, num: m.st.cfg.mesaNum || 1, n: cuentaMesa(m) })).sort((a, b) => a.num - b.num) : [],
        mesaNum: s.cfg.mesaNum || 1, anotados: !arrancada() ? s.asientos.map(a => ({ id: a.id, nombre: nom(a.id), foto: players[a.id] && players[a.id].foto, m: pre && pre.pre[a.id] ? pre.pre[a.id].m : 0, i: pre && pre.pre[a.id] ? pre.pre[a.id].i : -1 })) : null,
        mesitas: pre ? pre.k : 0,
        afuera: Object.entries(s.cuentas).filter(([, x]) => x.eliminado).map(([id, x]) => ({ id, nombre: players[id] ? nom(id) : (x.nombre || 'Jugador'), puesto: x.puesto })).sort((a, b) => a.puesto - b.puesto) };
    }
    return { ...s, sala: code, jugadores: jug, ahora: Date.now(), tor };
  }
  const cartasDe = pid => {
    if (torneo() && s.cfg.vistaArriba && s.cuentas[pid] && s.cuentas[pid].eliminado && Q.mano === s.mano && s.fase !== 'cerrada') return { mano: s.mano, cartas: null, todas: Q.cartas }; // vista de arriba
    return Q.mano === s.mano && Q.cartas[pid] ? { mano: s.mano, cartas: Q.cartas[pid] } : null;
  };
  function emitir() {
    if (tEmit) return;
    tEmit = setTimeout(() => {
      // el historial de manos es lo más pesado: se manda solo cuando cambió
      tEmit = null; const est = publico(), clave = code + JSON.stringify(s.manos || []), { manos, ...liviano } = est;
      for (const [pid, set] of Object.entries(sockets)) for (const so of set) { so.emit('estado', so.data.manosK === clave ? liviano : est); so.data.manosK = clave; so.emit('cartas', cartasDe(pid)); }
    }, 30);
  }

  // mesa abierta recuperada después de un reinicio: el que no vuelve en 90 segundos se levanta y recupera sus fichas
  if (guardado && s.cfg.abierta) for (const p of Object.values(players)) if (p.sentado) {
    ausentes[p.pid] = setTimeout(() => { if (!online(p.pid) && p.sentado) { p.sentado = false; if (s.turno === p.pid) aplicar(p.pid, 'fold', 0, 'tiempo'); tick(); } }, 90000);
  }
  if (s.corrida) { if (!s.corrida.prox) prepCalle(); armarCorrida(); } // después de reiniciar el servidor
  return {
    code,
    get ultimo() { return ultimo; },
    get vacia() { return !Object.values(sockets).some(x => x.size); },
    datos: () => ({ s, Q, players, liderToken, ultimo }),
    setLider(tok) { liderToken = tok; },
    get st() { return s; },
    iniciarMtt() { s.cfg.torneoId = code; s.cfg.mesaNum = 1; s.mtt = { mesas: [code], cola: {} }; torneos[code] = this; guardar(); },
    vincular(tok) { // una mesa del torneo usa las cuentas y el reloj de la principal
      const m = torneos[s.cfg.torneoId]; if (!m || m.code === code) return;
      s.cuentas = m.st.cuentas; s.reloj = m.st.reloj; if (tok) liderToken = tok;
    },
    arrancar() { s.iniciada = true; s.pausa = false; s.esperaDesde = 1; tick(); },
    recibir(p, fichas) {
      const t = T(); if (!t) return; players[p.pid] = { ...(players[p.pid] || {}), ...p, sentado: true }; delete players[p.pid].movido;
      (t.cola[code] = t.cola[code] || []).push({ pid: p.pid, fichas }); torneos[s.cfg.torneoId].tocar(); tick();
    },
    tocar() { guardar(); },
    tickExt() { tick(); },
    avisoTodos(txt) { log(txt); for (const pid of Object.keys(sockets)) avisar(pid, txt); emitir(); },
    cerrarCon(cierre) { if (s.fase === 'cerrada') return; s.cierre = cierre; cerrado(null); },
    ctrl(cmd, pid) { // pausa, guardar y retomar se aplican en todas las mesas del torneo
      if (cmd === 'guardar') congelar(`${nom(pid)} guardó el torneo para otro día`);
      else if (cmd === 'retomar') descongelar(pid);
      else if (cmd === 'pausaOn') { s.pausa = true; pausarReloj(true); log('El líder paró el reloj del torneo'); }
      else if (cmd === 'pausaOff') { s.pausa = false; pausarReloj(false); log('Se reanuda el torneo'); }
      tick();
    },
    renombrar(uid, nombre) { let cambio = false; for (const p of Object.values(players)) if (p.usuarioId === uid) { p.apodo = nombre; cambio = true; } if (cambio) emitir(); },
    get info() { return { cfg: s.cfg, fase: s.fase, sentados: Object.values(players).filter(p => p.sentado).length, conectados: Object.values(players).filter(p => p.sentado && online(p.pid)).length, jugadores: s.asientos.map(a => nom(a.id)), guardada: s.guardada || 0, lider: s.lider && players[s.lider] ? players[s.lider].apodo : '' }; },
    devolverTodo() { // antes de borrar una mesa abierta: cada uno recupera sus fichas
      for (const a of s.asientos) cta(a.id).guard = (cta(a.id).guard || 0) + a.fichas + (s.fase === 'apuestas' ? a.total : 0);
      s.asientos = []; for (const pid of Object.keys(s.cuentas)) devolver(pid);
    },
    entrar(so, tok, user, extra = {}) {
      let p = Object.values(players).find(x => x.token === tok);
      if (!p) { const pid = crypto.randomBytes(6).toString('hex'); p = players[pid] = { pid, token: tok, apodo: '', sentado: false }; }
      if (user) { p.usuarioId = user.id; p.apodo = user.nombre; p.foto = fotoUrl(user); }
      p.miembro = !!extra.miembro; clearTimeout(ausentes[p.pid]); p.comprando = false;
      const vuelve = p.ausente && s.fase !== 'cerrada'; if (p.ausente) { p.ausente = false; if (vuelve) p.sentado = true; }
      if (multi() && arrancada() && sIdx(p.pid) < 0) { const d = dondeEsta(p.pid); if (d && d.code !== code) setTimeout(() => avisarMudar(p.pid, d), 300); }
      if (!s.lider && tok === liderToken) s.lider = p.pid;
      so.data.pid = p.pid; so.data.sala = code;
      (sockets[p.pid] = sockets[p.pid] || new Set()).add(so);
      so.emit('yo', { pid: p.pid, apodo: p.apodo, miembro: p.miembro, nuevo: !!extra.nuevo, gCod: extra.gCod || null, gPub: !!extra.gPub });
      so.data.manosK = code + JSON.stringify(s.manos || []);
      so.emit('estado', publico()); so.emit('cartas', cartasDe(p.pid));
      if (!turnoKey && s.fase === 'apuestas') reloj(); // mesa recuperada: arranca el reloj de nuevo
      if (s.titular === p.pid && s.fase !== 'cerrada') { s.lider = p.pid; s.titular = null; log(`Volvió ${nom(p.pid)} y maneja la mesa de nuevo`); s.v++; }
      if (s.turno === p.pid && !s.cfg.tiempo && s.fase === 'apuestas') clearTimeout(tTurno);
      vigilarLider(); if (vuelve) tick();
      ultimo = Date.now(); emitir(); guardar();
    },
    salir(so) {
      const pid = so.data.pid; if (sockets[pid]) sockets[pid].delete(so);
      if (torneo() && s.reloj.desde && !s.guardada && s.fase !== 'cerrada' && !Object.values(sockets).some(x => x.size) && !misMesas().some(m => m.code !== code && !m.vacia)) { congelar('Se fueron todos: el torneo quedó guardado y el reloj se paró solo'); guardar(); }
      emitir(); vigilarLider(); if (s.turno === pid && s.fase === 'apuestas') esperarAusente();
      // mesas abiertas: si te desconectás y no volvés en 90 segundos, te levantamos y tus fichas vuelven a tu saldo
      const p = players[pid];
      if (s.cfg.abierta && p && p.sentado && !online(pid)) { clearTimeout(ausentes[pid]); ausentes[pid] = setTimeout(() => { if (!online(pid) && p.sentado) { p.sentado = false; if (s.turno === pid) aplicar(pid, 'fold', 0, 'tiempo'); tick(); } }, 90000); }
    },
    sentarse(pid, apodo, lugar) {
      const p = players[pid]; if (!p || s.fase === 'cerrada') return;
      if (lugar && p.sentado && sIdx(pid) >= 0) { if (elegirLugar(pid, lugar)) { s.v++; emitir(); guardar(); } return; } // ya anotado: se cambia de lugar
      if (s.cfg.grupoId && !p.miembro) return avisar(pid, `Esta mesa es del grupo ${s.cfg.grupoNombre || ''}. Pedile a alguien del grupo el link para sumarte.`);
      if (s.cfg.abierta) { // te sentás con fichas de tu saldo (entre 40 y 100 ciegas grandes)
        if (!p.usuarioId) return avisar(pid, 'Entrá a tu cuenta para jugar en las mesas abiertas.');
        if (p.sentado || sIdx(pid) >= 0 || p.comprando) return;
        if (Object.values(players).filter(x => x.sentado).length >= s.cfg.maxJug) return avisar(pid, 'La mesa está llena. Probá con otra.');
        const c = cta(pid); if (c.guard > 0) { p.sentado = true; return tick(); }
        p.comprando = true;
        (async () => {
          try {
            const sal = await db.saldo(p.usuarioId), quiero = Math.min(100 * s.cfg.bb, sal ? sal.fichas : 0);
            if (quiero < 40 * s.cfg.bb) return avisar(pid, `Para esta mesa necesitás al menos ${fmt(40 * s.cfg.bb)} fichas en tu saldo.`);
            const f = await db.moverFichas(p.usuarioId, -quiero); if (f === null) return avisar(pid, 'No te alcanzan las fichas.');
            c.guard = quiero; p.sentado = true; for (const so of sockets[pid] || []) so.emit('saldo', { fichas: f }); tick();
          } catch (e) { avisar(pid, 'No se pudo sentar. Probá de nuevo.'); } finally { p.comprando = false; }
        })();
        return;
      }
      if (!p.usuarioId) { if (!apodo) return; p.apodo = apodo; }
      if (s.cfg.entrada === 'aprobacion' && !p.aprobado && !esLider(pid) && sIdx(pid) < 0 && !(s.cuentas[pid])) {
        s.solic.entradas[pid] = true; log(`${nom(pid)} quiere sentarse`); s.v++; emitir(); guardar(); return;
      }
      if (lugar) elegirLugar(pid, lugar);
      p.sentado = true; tick();
    },
    parar(pid) { pararReloj(pid); },
    darCarta(pid) { darCarta(pid); },
    empezar(pid) { // la primera mano la arranca el líder (o cualquiera sentado si el líder no está)
      if (arrancada() || s.fase === 'cerrada') return;
      const p = players[pid]; if (!esLider(pid) && !(p && p.sentado && !online(s.lider))) return;
      if (s.asientos.filter(a => a.fichas > 0).length < 2) return avisar(pid, 'Tiene que haber al menos dos personas sentadas para empezar.');
      if (multi() && s.asientos.length > s.cfg.porMesa) repartirMesas();
      s.iniciada = true; s.pausa = false; s.esperaDesde = 1; arrancarReloj(); log(`${nom(pid)} arrancó ${torneo() ? 'el torneo' : 'la partida'}`); tick();
      for (const sa of misMesas()) if (sa.code !== code) sa.arrancar();
    },
    revelar(pid, i) { revelar(pid, i); },
    orejaMov(pid, d) { orejaMov(pid, d); },
    actualizarFoto(uid, url) { let hay = false; for (const p of Object.values(players)) if (p.usuarioId === uid) { p.foto = url; hay = true; } if (hay) { s.v++; emitir(); guardar(); } },
    // el que paga, el que cobra o el líder marcan un pago como hecho (o lo desmarcan)
    pagado(pid, idx) {
      const pg = s.fase === 'cerrada' && s.cierre && s.cierre.pagos && s.cierre.pagos[Number(idx)];
      if (!pg || (pid !== pg.deId && pid !== pg.aId && !esLider(pid))) return;
      pg.pagado = !pg.pagado; log(`${nom(pid)} marcó ${pg.pagado ? 'pagado' : 'sin pagar'}: ${pg.de} → ${pg.a}`);
      if (s.cierre.id) db.actualizarCierre(s.cierre.id, { ...s.cierre, reglas: s.cfg }).catch(() => {});
      s.v++; emitir(); guardar();
    },
    levantarse(pid) { const p = players[pid]; if (!p) return; p.sentado = false; delete s.solic.entradas[pid]; tick(); },
    addon(pid) { // torneo: una vez por jugador, durante el período de recompras
      const a = s.asientos[sIdx(pid)], c = s.cuentas[pid]; if (!torneo() || !a || !c || !s.cfg.addon || c.addon || c.pendA || c.eliminado) return;
      if (!arrancada()) return avisar(pid, 'El add-on se compra cuando ya arrancó el torneo.');
      if (!periodoAbierto()) return avisar(pid, 'Ya terminó el período de add-on.');
      c.pendA = 1; log(`${nom(pid)} compró el add-on (entra en la próxima mano)`); tick();
    },
    retirarse(pid) { const c = s.cuentas[pid], a = s.asientos[sIdx(pid)]; if (!torneo() || !c || !a || a.fichas > 0 || c.pendR || c.pendA || (s.fase === 'apuestas' && a.estado === 'allin')) return; c.retiro = true; tick(); },
    accion(pid, d) { if (aplicar(pid, String(d.tipo), d.monto)) tick(); },
    // Se compra caja con 1.000 fichas o menos, de a una, y entra en la próxima mano.
    recompra(pid) {
      const a = s.asientos[sIdx(pid)]; if (!a || s.fase === 'cerrada' || s.cfg.abierta) return;
      if (s.fase === 'apuestas' && a.estado === 'allin') return avisar(pid, 'Esperá que termine la mano: todavía podés ganar.');
      if (torneo()) {
        const c = s.cuentas[pid]; if (!c || c.pendR || c.eliminado || a.fichas > s.cfg.umbral) return;
        if (!arrancada()) return;
        if (!puedeRecomprar(pid)) return avisar(pid, s.cfg.maxRecompras ? 'Ya no se puede recomprar en este torneo.' : 'Este torneo no tiene recompras.');
        c.pendR = 1; log(`${nom(pid)} recompró (entra en la próxima mano)`); return tick();
      }
      const c = cta(pid); if (c.pend > 0 || s.solic.compras[pid] || a.fichas > s.cfg.umbral) return;
      if (s.cfg.maxCajas && c.cajas >= s.cfg.maxCajas) return avisar(pid, `En esta mesa se pueden comprar hasta ${s.cfg.maxCajas} cajas.`);
      if (s.cfg.aprobarCompras && !esLider(pid)) { s.solic.compras[pid] = true; log(`${nom(pid)} pide otra caja`); s.v++; emitir(); guardar(); return; }
      c.pend = 1; log(`${nom(pid)} compró otra caja (entra en la próxima mano)`);
      tick();
    },
    lider(pid, d) {
      if (!esLider(pid) || s.fase === 'cerrada') return;
      const jefe = pid === s.lider; // algunas cosas solo las hace el líder principal
      if (d.cmd === 'cerrar' && jefe && s.fase === 'apuestas' && !multi()) { // en medio de una mano: queda como la última
        s.cierraLuego = !s.cierraLuego; const txt = s.cierraLuego ? 'Última mano: cuando termine, se hacen las cuentas' : 'Se sigue jugando: ya no es la última mano';
        log(txt); for (const id of Object.keys(sockets)) avisar(id, txt); s.v++; emitir(); guardar(); return;
      }
      if (d.cmd === 'cerrar' && jefe) return cerrarMesa(pid);
      if (d.cmd === 'forzar') { // pasar por el que se colgó (o al mazo si no puede pasar)
        const t = s.turno, a = t && s.asientos[sIdx(t)];
        if (!a || t === pid) return;
        aplicar(t, d.tipo === 'fold' || a.apuesta < s.max ? 'fold' : 'check', 0, true);
      }
      else if (multi() && ['guardar', 'retomar', 'pausa'].includes(d.cmd)) {
        const c2 = d.cmd === 'pausa' ? (s.guardada ? 'retomar' : s.pausa ? 'pausaOff' : 'pausaOn') : d.cmd;
        for (const sa of misMesas()) if (sa.code !== code) sa.ctrl(c2, pid);
        if (c2 === 'guardar') congelar(`${nom(pid)} guardó el torneo para otro día`); else if (c2 === 'retomar') descongelar(pid);
        else if (c2 === 'pausaOn') { s.pausa = true; pausarReloj(true); log('El líder paró el reloj del torneo'); } else { s.pausa = false; pausarReloj(false); log('Se reanuda el torneo'); }
      }
      else if (d.cmd === 'guardar') congelar(`${nom(pid)} guardó ${torneo() ? 'el torneo' : 'la mesa'} para otro día`);
      else if (d.cmd === 'retomar') descongelar(pid);
      else if (d.cmd === 'pausa' && s.guardada) descongelar(pid);
      else if (d.cmd === 'pausa') { s.pausa = !s.pausa; pausarReloj(s.pausa); log(s.pausa ? (torneo() ? 'El líder paró el reloj del torneo' : 'El líder pausó la mesa') : 'Se reanuda la mesa'); }
      else if (d.cmd === 'ciegas' && !torneo()) { // dir: 1 sube un nivel (el doble), -1 baja
        const base = s.prox ? s.nivelProx : s.nivel, n = Math.max(0, base + (d.dir < 0 ? -1 : 1));
        if (n === s.nivel) { s.prox = null; s.nivelProx = s.nivel; log(`Las ciegas quedan en ${fmt(s.sb)}/${fmt(s.bb)}`); }
        else { s.nivelProx = n; s.prox = nivelCiegas(n); log(`Ciegas ${fmt(s.prox.sb)}/${fmt(s.prox.bb)} desde la próxima mano`); }
      }
      else if (d.cmd === 'parar') pararReloj(pid);
      else if (d.cmd === 'aprobarCompra' || d.cmd === 'rechazarCompra') {
        const id = String(d.pid); if (!s.solic.compras[id]) return;
        delete s.solic.compras[id];
        if (d.cmd === 'aprobarCompra') { cta(id).pend = 1; if (sIdx(id) < 0 && players[id]) players[id].sentado = true; log(`${nom(pid)} aprobó la caja de ${nom(id)} (entra en la próxima mano)`); }
        else { log(`${nom(pid)} rechazó la caja de ${nom(id)}`); avisar(id, 'El que maneja la mesa no aprobó la compra.'); }
      }
      else if (d.cmd === 'aprobarEntrada' || d.cmd === 'rechazarEntrada') {
        const id = String(d.pid), p = players[id]; if (!s.solic.entradas[id] || !p) return;
        delete s.solic.entradas[id];
        if (d.cmd === 'aprobarEntrada') { p.aprobado = true; p.sentado = true; log(`${nom(pid)} aceptó a ${nom(id)}`); }
        else { log(`${nom(pid)} no aceptó a ${nom(id)}`); avisar(id, 'El que maneja la mesa no te aceptó.'); }
      }
      else if (d.cmd === 'colider' && jefe) {
        const id = String(d.pid); if (!players[id] || id === s.lider) return;
        if (s.colideres.includes(id)) { s.colideres = s.colideres.filter(x => x !== id); log(`${nom(id)} ya no es co-líder`); }
        else { s.colideres = [...s.colideres, id]; log(`${nom(id)} ahora es co-líder`); }
      }
      else if (d.cmd === 'repartir') { if (s.guardada) descongelar(pid); s.pausa = false; pausarReloj(false); s.iniciada = true; arrancarReloj(); if (s.fase !== 'apuestas') { s.finAt = 0; s.esperaDesde = 1; } }
      else if (d.cmd === 'quitarCaja') { // corregir una caja comprada por error
        const id = String(d.pid), c = s.cuentas[id], a = s.asientos[sIdx(id)];
        const libre = !a || s.fase !== 'apuestas' || a.estado === 'afuera' || a.estado === 'fold';
        if (c && c.pend > 0) { c.pend--; log(`${nom(pid)} anuló la caja pedida por ${nom(id)}`); }
        else if (c && c.cajas > 1 && a && libre && a.fichas >= s.caja) { a.fichas -= s.caja; c.cajas--; s.recompras = Math.max(0, s.recompras - 1); log(`${nom(pid)} le sacó una caja a ${nom(id)} (queda en ${c.cajas})`); }
        else if (c && c.cajas > 1 && !a && c.guard >= s.caja) { c.guard -= s.caja; c.cajas--; s.recompras = Math.max(0, s.recompras - 1); log(`${nom(pid)} le sacó una caja a ${nom(id)} (queda en ${c.cajas})`); }
      }
      else if (d.cmd === 'sacar') {
        const p = players[String(d.pid)], a = p && s.asientos[sIdx(p.pid)];
        if (torneo() && p && a && a.fichas <= 0 && s.cuentas[p.pid]) { s.cuentas[p.pid].retiro = true; s.cuentas[p.pid].pendR = 0; }
        if (p && p.pid !== pid && p.pid !== s.lider) { p.sentado = false; p.aprobado = false; if (s.turno === p.pid) aplicar(p.pid, 'fold', 0, true); log(`${nom(p.pid)} sale de la mesa`); }
      }
      else if (d.cmd === 'pasarMando' && jefe) {
        const p = players[String(d.pid)]; if (p && p.pid !== pid) { s.lider = p.pid; s.titular = null; liderToken = p.token; s.colideres = s.colideres.filter(x => x !== p.pid); log(`${nom(p.pid)} ahora es el líder`); }
      }
      else if (d.cmd === 'reset' && jefe && !multi()) {
        const lider = s.lider, co = s.colideres, viejos = s.asientos.map(a => a.id), cfg0 = s.cfg; s = nuevaMesa(s.cfg); s.cfg = { ...s.cfg, grupoId: cfg0.grupoId, grupoNombre: cfg0.grupoNombre, grupoColor: cfg0.grupoColor }; s.lider = lider; s.colideres = co; Q = { mazo: [], cartas: {}, mano: 0 };
        viejos.forEach(id => { if (players[id]) players[id].sentado = true; }); log('Mesa reiniciada');
      }
      tick();
    },
  };
}

/* ---------- guardado (en la base, para recuperar mesas si el servidor se reinicia) ---------- */
const sucias = new Set(); let tSave = null;
function guardarSala(code) {
  sucias.add(code); clearTimeout(tSave);
  tSave = setTimeout(async () => {
    const out = {}; for (const c of sucias) if (salas[c]) out[c] = salas[c].datos(); sucias.clear();
    try { await db.guardarMesas(out); } catch (e) { console.error('No se pudo guardar la mesa', e.message); }
  }, 800);
}
setInterval(() => { // limpiar salas abandonadas
  const now = Date.now();
  for (const [c, sa] of Object.entries(salas)) if (sa.vacia && now - sa.ultimo > (sa.info.cfg.abierta ? ABIERTA_VIEJA : sa.info.guardada ? GUARDADA_VIEJA : SALA_VIEJA)) {
    if (sa.info.cfg.abierta) sa.devolverTodo();
    delete salas[c]; setTimeout(() => db.borrarMesa(c).catch(() => {}), 3000);
  }
}, 1000 * 60 * 30);

function codigoNuevo() {
  for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += LETRAS[crypto.randomInt(LETRAS.length)]; if (!salas[c]) return c; }
}

/* ---------- conexiones ---------- */
const limpio = (t, n) => String(t || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const codigo = c => limpio(c, 8).toUpperCase().replace(/[^A-Z0-9]/g, '');
const esAdmin = u => !!(u && ADMINS.includes(u.usuario));
const pubCuenta = u => u && { usuario: u.usuario, nombre: u.nombre, admin: esAdmin(u), foto: fotoUrl(u), email: u.email || null, google: !!u.google };
/* mails (recuperar contraseña): Brevo por su API web, porque Render gratis bloquea SMTP */
const { mailClave, mailMensual } = require('./mails');
const URL_PUBLICA = (process.env.URL_PUBLICA || 'https://pokerhood.onrender.com').replace(/\/$/, '');
const mailOk = m => typeof m === 'string' && m.length <= 120 && /^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(m);
const MAIL_FROM = process.env.MAIL_FROM || MAIL_PAGINA; // tiene que estar verificado en Brevo como remitente
const mailsConfigurados = () => !!process.env.BREVO_API_KEY;
// si Brevo rechaza un mail, se guarda por qué (en una palabra) para decirlo en pantalla en vez de prometer algo que no va a llegar
let falloMail = null; // {cod, t}
const motivoBrevo = (st, txt) => /activat|suspend|disabled/i.test(txt) ? 'ACTIVAR' : /\bip\b/i.test(txt) ? 'IP' : st === 401 ? 'CLAVE' : /sender/i.test(txt) ? 'REMITENTE' : st === 403 ? 'PERMISO' : st === 402 || st === 429 ? 'TOPE' : 'OTRO-' + st;
async function mandarMail(para, asunto, html, texto) {
  if (!mailsConfigurados()) { console.log(`[mail sin configurar] para ${para}: ${asunto}\n${texto}`); return true; }
  const r = await fetch(process.env.BREVO_URL || 'https://api.brevo.com/v3/smtp/email', { method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { 'api-key': process.env.BREVO_API_KEY.trim(), 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ sender: { name: 'Pokerhood', email: MAIL_FROM }, to: [{ email: para }], subject: asunto, htmlContent: html, textContent: texto }) })
    .catch(e => ({ ok: false, status: 0, text: async () => e.message }));
  const cuerpo = await r.text().catch(() => '');
  if (!r.ok) { falloMail = { cod: motivoBrevo(r.status, cuerpo), t: Date.now() }; console.error('brevo', r.status, falloMail.cod, cuerpo.slice(0, 300)); return false; }
  falloMail = null; console.log('brevo: mail aceptado'); return true;
}
// una vez por mes la página se manda un mail a sí misma: Brevo da de baja las claves que pasan 90 días sin uso,
// y así también se nota si los mails dejaron de andar
async function avisoMensual() {
  if (!mailsConfigurados()) return;
  try {
    const previo = await db.tomarTurno('mail_mensual', Number(process.env.MENSUAL_MS) || 30 * 24 * 60 * 60 * 1000); if (previo === false) return;
    const para = CONTACTO.startsWith('mailto:') ? CONTACTO.slice(7) : MAIL_FROM, m = mailMensual({ base: URL_PUBLICA, n: await db.resumenPagina() });
    if (!(await mandarMail(para, m.asunto, m.html, m.texto))) await db.fijarAjuste('mail_mensual', previo); // no salió: se prueba de nuevo más tarde
  } catch (e) { console.error('aviso mensual', e.message); }
}
const pidioReset = {}; // mail -> última vez que pidió el link (frena el spam)
const intentos = {}; // usuario -> {n, hasta}: frena a quien prueba PINs al azar
async function ident(d) {
  const user = await db.usuarioPorSesion(limpio(d && d.sesion, 64)).catch(() => null);
  return { user, tok: user ? 'u' + user.id : limpio(d && d.token, 64) };
}
const ack = f => (typeof f === 'function' ? f : () => {});
const usuarioDe = n => { const u = String(n).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16); return u.length >= 3 ? u : (u + 'jugador').slice(0, 10); };
const claveOk = c => /^\d{4}$/.test(c) || (c.length >= 6 && c.length <= 64);
const nivelDe = id => NIVELES.find(n => n.id === id);
// mesas de un grupo que siguen abiertas
// mesa vieja: hace rato que no hay nadie conectado y nadie la cerró. Va aparte, para que nadie se siente ahí por error
const MESA_VIEJA = Number(process.env.VIEJA_MS) || 15 * 60000, mesaVieja = sa => !sa.info.guardada && !sa.info.conectados && Date.now() - sa.ultimo > MESA_VIEJA;
const enJuego = gid => mesasDeGrupo(gid).filter(m => !m.vieja && !m.guardada);
const mesasDeGrupo = gid => Object.values(salas).filter(sa => sa.info.cfg.grupoId === gid && sa.info.fase !== 'cerrada')
  .sort((a, b) => b.info.conectados - a.info.conectados || b.ultimo - a.ultimo).map(sa => ({ vieja: mesaVieja(sa), sala: sa.code, jugadores: sa.info.jugadores, torneo: sa.info.cfg.modo === 'torneo', lider: sa.info.lider, jugando: sa.info.fase === 'apuestas' || sa.info.fase === 'fin', guardada: sa.info.guardada || 0, mesaNum: sa.info.cfg.torneoId && sa.info.cfg.torneoId !== sa.code ? sa.info.cfg.mesaNum : 0 }));
async function datosGrupo(g, user) {
  const [ms, rk, ns] = await Promise.all([db.miembros(g.id), db.rankingGrupo(g.id, g.unidad), db.nochesGrupo(g.id, 15)]);
  return { grupo: { id: g.id, nombre: g.nombre, codigo: g.codigo, eqF: g.eqF, eqV: g.eqV, unidad: g.unidad, reglas: g.reglas, publico: g.publico, descripcion: g.descripcion, color: g.color, foto: fotoG(g), oficial: g.oficial },
    rol: ms.find(m => m.id === user.id)?.rol || null,
    miembros: ms.map(m => ({ id: m.id, usuario: m.usuario, nombre: m.nombre, rol: m.rol, titulo: m.titulo || null, foto: fotoUrl(m) })),
    ranking: rk.map(u => ({ usuario: u.usuario, nombre: u.nombre, noches: u.noches, total: u.total, ganadas: u.ganadas, foto: fotoUrl(u) })),
    noches: ns.map(n => ({ fecha: n.fecha, codigo: n.codigo, unidad: n.datos.unidad || 'pesos', eqF: n.datos.eqF, eqV: n.datos.eqV,
      filas: (n.datos.filas || []).map(f => ({ nombre: f.nombre, neto: f.neto, netoF: f.netoF })),
      pagos: (n.datos.pagos || []).map(x => ({ de: x.de, a: x.a, monto: x.monto, pagado: !!x.pagado })) })),
    mesas: mesasDeGrupo(g.id), torneos: await torneosDeGrupo(g, ms, user) };
}
async function torneosDeGrupo(g, ms, user) {
  const rol = ms.find(m => m.id === user.id)?.rol, porId = new Map(ms.map(m => [m.id, m])), out = [];
  for (const t of await db.torneosGrupo(g.id)) {
    if (t.estado === 'jugando') { const sa = t.sala && salas[t.sala]; if (!sa || sa.info.fase === 'cerrada') { db.setTorneoProg(t.id, { estado: 'jugado' }).catch(() => {}); continue; } }
    else if (t.cuando < Date.now() - 1000 * 60 * 60 * 24 * 2) continue; // se pasó hace dos días y nadie lo arrancó
    out.push({ id: t.id, cuando: t.cuando, reglas: t.reglas, sala: t.estado === 'jugando' ? t.sala : null, creador: porId.get(t.creador)?.nombre || '',
      anotados: t.anotados.map(id => porId.get(id)).filter(Boolean).map(m => ({ id: m.id, nombre: m.nombre, foto: fotoUrl(m) })),
      anotado: t.anotados.includes(user.id), maneja: t.creador === user.id || esAdmG(rol) });
  }
  return out;
}
const eqLimpia = d => ({ f: Math.max(1, Math.min(1e8, Math.round(Number(d && d.eqF) || 1))), v: Math.max(0, Math.min(1e8, Math.round((Number(d && d.eqV) || 0) * 100) / 100)), u: limpiarUnidad(d && d.unidad) || 'pesos' });

io.on('connection', so => {
  const sala = () => salas[so.data.sala];

  /* cuentas */
  so.on('cuenta', async (d, cb) => { const { user } = await ident(d); ack(cb)(pubCuenta(user)); });
  so.on('registrar', async (d, cb) => {
    cb = ack(cb); const solo = !!(d && d.nombre !== undefined), nombre = limpio(solo ? d.nombre : d && d.usuario, 16).replace(/\s+/g, ' '), pin = String(d && d.pin || ''), email = limpio(d && d.email, 120).toLowerCase();
    let usuario = solo ? usuarioDe(nombre) : nombre.toLowerCase(); // con "nombre" el usuario se arma solo (Marta Gómez -> martagomez)
    if (solo && nombre.length < 2) return cb({ error: 'Poné tu nombre (2 letras o más).', campo: 'nombre' });
    if (!mailOk(email)) return cb({ error: 'Ese mail no parece estar bien escrito. Fijate que tenga @ y termine en .com o similar.', campo: 'mail' });
    if (!/^[a-z0-9_.ñáéíóú]{3,16}$/.test(usuario)) return cb({ error: 'El usuario tiene que tener entre 3 y 16 letras o números, sin espacios.' });
    if (!claveOk(pin)) return cb({ error: 'La contraseña tiene que tener 6 letras o números, o más.', campo: 'pin' });
    if (!(d && d.mayor)) return cb({ error: 'Para crear una cuenta tenés que ser mayor de 18 y aceptar los términos.' });
    try {
      if (await db.usuarioPorEmail(email)) return cb({ error: 'Ya hay una cuenta con ese mail. Tocá "Iniciar sesión" arriba para entrar.', campo: 'mail' });
      let u = await db.crearUsuario(usuario, nombre, pin, email);
      for (let i = 0; !u && solo && i < 12; i++) { usuario = usuarioDe(nombre).slice(0, 12) + crypto.randomInt(10, 9999); u = await db.crearUsuario(usuario, nombre, pin, email); }
      if (!u) return cb({ error: 'Ese usuario ya existe. Probá con otro.' });
      cb({ sesion: await db.crearSesion(u.id), cuenta: pubCuenta(u) });
    } catch (e) { cb({ error: 'No se pudo crear la cuenta. Probá de nuevo en un rato.' }); }
  });
  so.on('login', async (d, cb) => {
    cb = ack(cb); const quien = limpio(d && d.usuario, 120).toLowerCase(), porMail = quien.includes('@'), usuario = porMail ? quien : quien.slice(0, 16), pin = String(d && d.pin || '');
    const it = intentos[usuario] || (intentos[usuario] = { n: 0, hasta: 0 });
    if (it.hasta > Date.now()) return cb({ error: 'Muchos intentos. Esperá unos minutos o tocá "¿Te olvidaste la contraseña?".' });
    try {
      const u = porMail ? await db.usuarioPorEmail(usuario) : await db.usuarioPorNombre(usuario);
      if (!u || !db.pinOk(pin, u.pin_hash)) {
        if (++it.n >= 5) { it.n = 0; it.hasta = Date.now() + 10 * 60 * 1000; }
        return cb({ error: porMail ? 'El mail o la contraseña no coinciden. Fijate si están bien escritos.' : 'El usuario o la contraseña no coinciden. También podés entrar con tu mail.' });
      }
      it.n = 0; cb({ sesion: await db.crearSesion(u.id), cuenta: pubCuenta(u) });
    } catch (e) { cb({ error: 'No se pudo entrar. Probá de nuevo en un rato.' }); }
  });
  // "me olvidé la contraseña": siempre la misma respuesta, así nadie averigua qué mails tienen cuenta
  so.on('olvideClave', async (d, cb) => {
    cb = ack(cb); const email = limpio(d && d.email, 120).toLowerCase();
    if (!mailOk(email)) return cb({ error: 'Poné el mail con el que creaste la cuenta.' });
    if (!mailsConfigurados() && process.env.DATABASE_URL && !process.env.MAILS_PRUEBA) return cb({ error: CONTACTO ? 'Por ahora no podemos mandarte el mail. Escribinos y te ayudamos a entrar.' : 'Todavía no está activado el envío de mails. Pedile a quien administra la página que te resetee la contraseña.' });
    const noSale = () => ({ error: `No pudimos mandar el mail. Escribinos y te ayudamos a entrar. (Código: ${falloMail.cod})` });
    const ahora = Date.now(); if (pidioReset[email] > ahora - 2 * 60 * 1000) return cb({ ok: true });
    pidioReset[email] = ahora;
    try {
      const u = await db.usuarioPorEmail(email);
      if (u) {
        const link = `${URL_PUBLICA}/?clave=${await db.crearReset(u.id)}`;
        const m = mailClave({ base: URL_PUBLICA, nombre: u.nombre, usuario: u.usuario, link, contacto: CONTACTO.startsWith('mailto:') ? CONTACTO.slice(7) : '' });
        await mandarMail(email, m.asunto, m.html, m.texto);
      }
      // mientras los mails no salgan se le dice lo mismo a cualquiera, tenga cuenta o no
      if (falloMail && Date.now() - falloMail.t < 10 * 60 * 1000) { delete pidioReset[email]; return cb(noSale()); }
      cb({ ok: true });
    } catch (e) { console.error('olvide', e.message); cb({ error: 'No se pudo mandar el mail. Probá de nuevo en un rato.' }); }
  });
  so.on('verReset', async (d, cb) => { cb = ack(cb); try { cb({ ok: !!(await db.usarReset(limpio(d && d.token, 80), false)) }); } catch (e) { cb({ ok: false }); } });
  so.on('nuevaClave', async (d, cb) => {
    cb = ack(cb); const pin = String(d && d.pin || '');
    if (!claveOk(pin)) return cb({ error: 'La contraseña tiene que tener al menos 6 caracteres.' });
    try {
      const uid = await db.usarReset(limpio(d && d.token, 80), true);
      if (!uid) return cb({ error: 'Ese link ya se usó o venció. Pedí uno nuevo.' });
      await db.setPin(uid, pin); // también cierra las sesiones abiertas en otros celus
      const u = (await db.listarUsuarios()).find(x => x.id === uid), full = u && await db.usuarioPorNombre(u.usuario);
      cb({ sesion: await db.crearSesion(uid), cuenta: pubCuenta(full) });
    } catch (e) { console.error('nuevaClave', e.message); cb({ error: 'No se pudo cambiar. Probá de nuevo.' }); }
  });
  so.on('ponerEmail', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    const email = limpio(d && d.email, 120).toLowerCase(); if (!mailOk(email)) return cb({ error: 'Ese mail no parece válido.' });
    try { if (!(await db.setEmail(user.id, email))) return cb({ error: 'Ese mail ya lo usa otra cuenta.' }); cb({ ok: true, email }); }
    catch (e) { cb({ error: 'No se pudo guardar el mail.' }); }
  });
  so.on('salirCuenta', async d => { try { await db.borrarSesion(limpio(d && d.sesion, 64)); } catch (e) { /* nada */ } });
  so.on('cambiarPin', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d);
    if (!user) return cb({ error: 'Tenés que entrar a tu cuenta.' });
    if (!db.pinOk(String(d.actual || ''), user.pin_hash)) return cb({ error: 'La contraseña actual no es correcta.' });
    if (!claveOk(String(d.nuevo || ''))) return cb({ error: 'La nueva tiene que tener al menos 6 caracteres (o un PIN de 4 números).' });
    await db.setPin(user.id, String(d.nuevo)); cb({ sesion: await db.crearSesion(user.id) });
  });
  // borrar la cuenta: la puede borrar cada uno, sin pedirle a nadie
  so.on('borrarCuenta', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    if (!user.google && !db.pinOk(String(d.pin || ''), user.pin_hash)) return cb({ error: 'Esa no es tu contraseña.' });
    if (Object.values(salas).some(x => x.st.fase !== 'cerrada' && Object.values(x.datos().players).some(p => p.usuarioId === user.id && p.sentado))) return cb({ error: 'Estás sentado en una mesa. Levantate o terminala, y después borrá la cuenta.' });
    try {
      for (const g of await db.misGrupos(user.id)) {
        if (g.oficial) continue;
        const ms = (await db.miembros(g.id)).filter(m => m.id !== user.id);
        if (!ms.length) { await db.borrarGrupo(g.id); continue; }
        if (g.rol === 'dueno') await db.setRol(g.id, (ms.find(m => m.rol === 'admin') || ms[0]).id, 'dueno'); // el grupo sigue, con otro dueño
        for (const t of await db.torneosGrupo(g.id)) if ((t.anotados || []).includes(user.id)) await db.anotarTorneo(t.id, user.id, false);
      }
      await db.borrarUsuario(user.id); cb({ ok: true });
    } catch (e) { console.error('borrarCuenta', e.message); cb({ error: 'No se pudo borrar la cuenta. Probá de nuevo.' }); }
  });
  // foto de perfil: la achica el celular (256 px) antes de mandarla
  so.on('subirFoto', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d);
    if (!user) return cb({ error: 'Entrá a tu cuenta para poner una foto.' });
    const data = d && d.data === null ? null : String(d && d.data || '');
    if (data !== null && (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 300000)) return cb({ error: 'Esa foto no sirve. Probá con otra.' });
    try {
      const v = await db.setFoto(user.id, data); cacheFotos.delete(user.id);
      const url = data ? `/foto/${user.id}?v=${v}` : null;
      for (const sa of Object.values(salas)) sa.actualizarFoto(user.id, url);
      cb({ foto: url });
    } catch (e) { cb({ error: 'No se pudo guardar la foto. Probá de nuevo.' }); }
  });
  so.on('adminUsuarios', async (d, cb) => { const { user } = await ident(d); if (!esAdmin(user)) return ack(cb)({ error: 'No sos admin.' }); ack(cb)({ usuarios: await db.listarUsuarios() }); });
  so.on('adminResetPin', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!esAdmin(user)) return cb({ error: 'No sos admin.' });
    const pin = String(crypto.randomInt(10000)).padStart(4, '0');
    await db.setPin(Number(d.id), pin); cb({ pin });
  });

  /* perfil y ranking */
  so.on('perfil', async (d, cb) => {
    cb = ack(cb);
    try {
      const { user } = await ident(d), quien = d && d.usuario ? await db.usuarioPorNombre(limpio(d.usuario, 16).toLowerCase()) : user;
      if (!quien) return cb({ error: user ? 'No encontré ese usuario.' : 'Entrá a tu cuenta para ver tu balance.' });
      if (!user || user.id !== quien.id) { // el balance de otro lo ven solo los que comparten un grupo con él
        const mios = user ? new Set((await db.misGrupos(user.id)).filter(g => !g.oficial).map(g => g.id)) : new Set();
        if (!esAdmin(user) && !(await db.misGrupos(quien.id)).some(g => mios.has(g.id))) return cb({ error: 'Este perfil lo pueden ver solo los que comparten un grupo con esa persona.' });
      }
      const todas = await db.historial(quien.id), h = todas.filter(x => db.esPesos(x.unidad));
      const total = Math.round(h.reduce((t, x) => t + x.neto, 0) * 100) / 100;
      cb({ usuario: quien.usuario, nombre: quien.nombre, foto: fotoUrl(quien), propio: !!(user && user.id === quien.id), total, noches: h.length,
        cajas: h.reduce((t, x) => t + x.cajas, 0), ganadas: h.filter(x => x.neto > 0).length,
        mejor: h.length ? Math.max(...h.map(x => x.neto)) : 0, peor: h.length ? Math.min(...h.map(x => x.neto)) : 0,
        noches_: todas.map(x => ({ fecha: x.fecha, codigo: x.codigo, cajas: x.cajas, neto: x.neto, unidad: x.unidad || 'pesos',
          pagos: (x.pagos || []).filter(p => p.de === x.nombre || p.a === x.nombre).map(p => p.de === x.nombre ? { a: p.a, monto: -p.monto, pagado: !!p.pagado } : { a: p.de, monto: p.monto, pagado: !!p.pagado }) })) });
    } catch (e) { console.error('perfil', e.message); cb({ error: 'No se pudo cargar el balance. Probá de nuevo en un rato.' }); }
  });
  so.on('ranking', (d, cb) => { ack(cb)({ ranking: [] }); }); // los rankings son solo de cada grupo

  /* salas */
  so.on('crear', async (d, cb) => {
    const { tok, user } = await ident(d); if ((!user && tok.length < 16) || typeof cb !== 'function') return;
    let reglas = { ...(d && d.reglas || {}) }, extra = null;
    if (!(d && d.grupoId)) return cb({ error: 'Las mesas se arman desde un grupo. Creá uno o sumate a uno en "Grupos".' });
    {
      const g = user && await db.grupoPor('id', Number(d.grupoId));
      if (!g || !(await db.rolEn(g.id, user.id))) return cb({ error: 'No sos parte de ese grupo.' });
      reglas = { ...reglas, eqF: g.eqF, eqV: g.eqV, unidad: g.unidad };
      extra = { grupoId: g.id, grupoNombre: g.nombre, grupoColor: g.color };
      if (reglas.modo !== 'torneo' && !g.oficial) db.editarGrupo(g.id, { reglas: limpiarReglas(reglas) }).catch(() => {}); // "como siempre" del grupo
    }
    const c = codigoNuevo(); salas[c] = crearSala(c, null, reglas, extra); salas[c].setLider(tok); if (salas[c].st.cfg.modo === 'torneo') salas[c].iniciarMtt(); guardarSala(c); cb({ sala: c });
  });
  /* torneos programados */
  const crearMesaGrupo = (g, reglas, tok) => {
    reglas = { ...reglas, eqF: g.eqF, eqV: g.eqV, unidad: g.unidad };
    const c = codigoNuevo(); salas[c] = crearSala(c, null, reglas, { grupoId: g.id, grupoNombre: g.nombre, grupoColor: g.color }); salas[c].setLider(tok); if (salas[c].st.cfg.modo === 'torneo') salas[c].iniciarMtt(); guardarSala(c); return c;
  };
  async function torneoYRol(d, user) {
    const t = await db.torneoProg(Number(d && d.id)); if (!t) return {};
    const g = await db.grupoPor('id', t.grupoId), rol = g && await db.rolEn(g.id, user.id); return { t, g, rol };
  }
  so.on('torneoProg', async (d, cb) => { cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    const g = await db.grupoPor('id', Number(d && d.grupoId)); if (!g || !(await db.rolEn(g.id, user.id))) return cb({ error: 'No sos parte de ese grupo.' });
    const cuando = Math.round(Number(d && d.cuando));
    if (!(cuando > Date.now() - 1000 * 60 * 30) || cuando > Date.now() + 1000 * 60 * 60 * 24 * 180) return cb({ error: 'Elegí una fecha y hora que todavía no pasó.' });
    const reglas = limpiarReglas({ ...(d && d.reglas || {}), modo: 'torneo', eqF: g.eqF, eqV: g.eqV, unidad: g.unidad });
    try { const t = await db.crearTorneoProg(g.id, user.id, cuando, reglas); cb({ id: t.id }); } catch (e) { cb({ error: 'No se pudo publicar el torneo. Probá de nuevo.' }); }
  });
  so.on('torneoAnotar', async (d, cb) => { cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    const { t, g, rol } = await torneoYRol(d, user); if (!t || !rol) return cb({ error: 'No sos parte de ese grupo.' });
    if (t.estado !== 'abierto') return cb({ error: 'Ese torneo ya arrancó: entrá a la mesa.' });
    const tope = t.reglas.maxTotal || t.reglas.maxJug;
    if (d.si && t.anotados.length >= tope && !t.anotados.includes(user.id)) return cb({ error: `Ya se anotaron ${tope}, que es el máximo del torneo.` });
    try { await db.anotarTorneo(t.id, user.id, !!d.si); cb(await datosGrupo(g, user)); } catch (e) { cb({ error: 'No se pudo. Probá de nuevo.' }); }
  });
  so.on('torneoArrancar', async (d, cb) => { cb = ack(cb); const { tok, user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    const { t, g, rol } = await torneoYRol(d, user); if (!t || !rol) return cb({ error: 'No sos parte de ese grupo.' });
    if (t.estado === 'jugando' && t.sala && salas[t.sala]) return cb({ sala: t.sala });
    if (t.estado !== 'abierto') return cb({ error: 'Ese torneo ya no está.' });
    if (t.creador !== user.id && !esAdmG(rol)) return cb({ error: 'Lo arranca el que lo armó o un admin del grupo.' });
    const c = crearMesaGrupo(g, t.reglas, tok); await db.setTorneoProg(t.id, { estado: 'jugando', sala: c }).catch(() => {}); cb({ sala: c });
  });
  so.on('torneoCancelar', async (d, cb) => { cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    const { t, g, rol } = await torneoYRol(d, user); if (!t || !rol) return cb({ error: 'No sos parte de ese grupo.' });
    if (t.creador !== user.id && !esAdmG(rol)) return cb({ error: 'Lo cancela el que lo armó o un admin del grupo.' });
    await db.setTorneoProg(t.id, { estado: 'cancelado' }).catch(() => {}); cb(await datosGrupo(g, user));
  });
  /* grupos */
  so.on('grupos', async (d, cb) => { cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ grupos: [] });
    try { const pend = new Map((await db.pedidosPendientes(user.id)).map(x => [x.grupo_id, x.n]));
      cb({ grupos: (await db.misGrupos(user.id)).filter(g => db.PUBLICOS || !g.oficial).map(g => ({ id: g.id, pedidos: pend.get(g.id) || 0, nombre: g.nombre, oficial: g.oficial, rol: g.rol, foto: fotoG(g), color: g.color, miembros: g.miembros, publico: g.publico, eqF: g.eqF, eqV: g.eqV, unidad: g.unidad, mesas: enJuego(g.id).length, abiertas: enJuego(g.id).map(m => m.sala) })) }); }
    catch (e) { cb({ error: 'No se pudieron cargar los grupos.' }); } });
  so.on('crearGrupo', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta para crear un grupo.' });
    const nombre = limpio(d && d.nombre, 30); if (nombre.length < 2) return cb({ error: 'Ponele un nombre al grupo.' });
    try { const g = await db.crearGrupo(nombre, user.id, eqLimpia(d), !!(d && d.publico) && db.PUBLICOS); cb({ id: g.id }); } catch (e) { cb({ error: 'No se pudo crear el grupo. Probá de nuevo.' }); }
  });
  so.on('grupo', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    try { const g = await db.grupoPor('id', Number(d && d.id)); const rol = g && await db.rolEn(g.id, user.id); if (!rol) return cb({ error: 'No sos parte de ese grupo.' });
      const r = await datosGrupo(g, user);
      if (esAdmG(rol)) r.pedidos = (await db.solicitudesDe(g.id)).map(u => ({ id: u.id, usuario: u.usuario, nombre: u.nombre, foto: fotoUrl(u) }));
      cb(r); }
    catch (e) { console.error('grupo', e.message); cb({ error: 'No se pudo cargar el grupo.' }); }
  });
  so.on('verSala', (d, cb) => { // antes de entrar: si la mesa del link sigue abierta y de quién es
    const c = codigo(d && d.sala), sa = salas[c] || salas[aliasSala[c]]; if (!sa || sa.info.fase === 'cerrada') return ack(cb)({ existe: false });
    const i = sa.info; ack(cb)({ existe: true, torneo: i.cfg.modo === 'torneo', grupo: i.cfg.grupoNombre || '', lider: i.lider, jugadores: i.sentados });
  });
  so.on('verGrupo', async (d, cb) => { // vista previa de la invitación, antes de unirse
    cb = ack(cb); try { const g = await db.grupoPor('codigo', codigo(d && d.codigo)); if (!g) return cb({ error: 'Esa invitación no existe o ya cambió. Pedí el link de nuevo.' });
      const { user } = await ident(d); const ms = await db.miembros(g.id), du = ms.find(m => m.rol === 'dueno'); cb({ nombre: g.nombre, foto: fotoG(g), oficial: g.oficial, dueno: du ? du.nombre : '', mesas: enJuego(g.id).length, miembros: ms.length, eqF: g.eqF, eqV: g.eqV, unidad: g.unidad, id: g.id, soyMiembro: !!(user && await db.rolEn(g.id, user.id)) }); }
    catch (e) { cb({ error: 'No se pudo abrir la invitación.' }); } });
  so.on('buscarGrupos', async (d, cb) => {
    cb = ack(cb); try {
      const { user } = await ident(d), mios = user ? new Set((await db.misGrupos(user.id)).map(g => g.id)) : new Set();
      if (!user && !db.PUBLICOS) return cb({ grupos: [] });
      const pedidos = user ? new Set(await db.misSolicitudes(user.id)) : new Set();
      cb({ grupos: (await db.buscarGrupos(limpio(d && d.q, 30))).map(g => ({ id: g.id, nombre: g.nombre, oficial: g.oficial, foto: fotoG(g), descripcion: g.publico ? g.descripcion : '', miembros: g.miembros, publico: !!g.publico, pedido: pedidos.has(g.id),
        eqF: g.eqF, eqV: g.eqV, unidad: g.unidad, soyMiembro: mios.has(g.id), mesas: g.publico ? enJuego(g.id).length : 0 })) });
    } catch (e) { console.error('buscarGrupos', e.message); cb({ error: 'No se pudo buscar.' }); }
  });
  so.on('unirsePublico', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta para sumarte a un grupo.' });
    try { const g = await db.grupoPor('id', Number(d && d.id)); if (!g || !g.publico) return cb({ error: 'Ese grupo es privado: se entra solo con invitación.' }); await db.unirseGrupo(g.id, user.id); cb({ id: g.id }); }
    catch (e) { cb({ error: 'No se pudo sumar al grupo.' }); }
  });
  so.on('pedirGrupo', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta para pedir entrar.' });
    try { const g = await db.grupoPor('id', Number(d && d.id)); if (!g) return cb({ error: 'Ese grupo ya no existe.' });
      if (await db.rolEn(g.id, user.id)) return cb({ id: g.id, yaEstas: true });
      if (d && d.cancelar) { await db.borrarSolicitud(g.id, user.id); return cb({ ok: true }); }
      await db.pedirGrupo(g.id, user.id); cb({ ok: true }); }
    catch (e) { cb({ error: 'No se pudo mandar el pedido.' }); }
  });
  so.on('solicitud', async (d, cb) => { // el admin acepta o rechaza un pedido
    cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    try { const gid = Number(d && d.grupo), uid = Number(d && d.usuario);
      if (!esAdmG(await db.rolEn(gid, user.id))) return cb({ error: 'Solo el que creó el grupo (o un admin) acepta pedidos.' });
      if (d.aceptar) await db.unirseGrupo(gid, uid);
      await db.borrarSolicitud(gid, uid); cb({ ok: true }); }
    catch (e) { cb({ error: 'No se pudo responder el pedido.' }); }
  });
  so.on('unirseGrupo', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta (o creá una) para sumarte al grupo.' });
    try { const g = await db.grupoPor('codigo', codigo(d && d.codigo)); if (!g) return cb({ error: 'Esa invitación no existe o ya cambió.' }); await db.unirseGrupo(g.id, user.id); cb({ id: g.id }); }
    catch (e) { cb({ error: 'No se pudo sumar al grupo.' }); }
  });
  so.on('grupoAdmin', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!user || !d) return cb({ error: 'Entrá a tu cuenta.' });
    try {
      const g = await db.grupoPor('id', Number(d.id)), rol = g && await db.rolEn(g.id, user.id);
      if (!g || !rol) return cb({ error: 'No sos parte de ese grupo.' });
      if (d.cmd === 'salir') {
        const ms = await db.miembros(g.id);
        if (g.oficial) { await db.salirGrupo(g.id, user.id); return cb({ ok: true }); } // los de la página no se borran ni tienen dueño
        if (ms.length === 1) { await db.borrarGrupo(g.id); return cb({ ok: true, borrado: true }); }
        if (rol === 'dueno') { // el grupo no se queda sin dueño: pasa al admin más antiguo, o al miembro más antiguo
          const sig = ms.find(m => m.id !== user.id && m.rol === 'admin') || ms.find(m => m.id !== user.id);
          await db.setRol(g.id, sig.id, 'dueno');
        } else if (rol === 'admin' && !ms.some(m => m.id !== user.id && esAdmG(m.rol))) return cb({ error: 'Sos el único admin. Antes de irte, hacé admin a alguien más.' });
        await db.salirGrupo(g.id, user.id); return cb({ ok: true });
      }
      if (!esAdmG(rol)) return cb({ error: 'Eso lo puede hacer solo un admin del grupo.' });
      const uid = Number(d.uid), suyo = uid ? await db.rolEn(g.id, uid) : null;
      // a alguien de tu mismo rango o más alto no lo podés tocar (el dueño puede todo)
      const puedoTocar = suyo && uid !== user.id && (rol === 'dueno' || RANGO[suyo] < RANGO[rol]);
      if (d.cmd === 'rol') {
        if (!puedoTocar && !(rol === 'admin' && suyo === 'miembro')) return cb({ error: 'No podés cambiarle el rango a esa persona.' });
        if (d.rol === 'dueno') { // pasar el grupo: solo el dueño, y él queda como admin
          if (rol !== 'dueno') return cb({ error: 'Solo el dueño puede pasar el grupo.' });
          await db.setRol(g.id, uid, 'dueno'); await db.setRol(g.id, user.id, 'admin');
        } else await db.setRol(g.id, uid, d.rol === 'admin' ? 'admin' : 'miembro');
      }
      else if (d.cmd === 'sacar') { if (!puedoTocar) return cb({ error: 'No podés sacar a esa persona del grupo.' }); await db.salirGrupo(g.id, uid); }
      else if (d.cmd === 'titulo') {
        if (!suyo || (uid !== user.id && !puedoTocar && !(rol === 'admin' && suyo === 'miembro'))) return cb({ error: 'No podés ponerle título a esa persona.' });
        await db.setTitulo(g.id, uid, limpio(d.titulo, 24) || null);
      }
      else if (d.cmd === 'foto') {
        const data = d.data === null ? null : String(d.data || '');
        if (data !== null && (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data) || data.length > 300000)) return cb({ error: 'Esa foto no sirve. Probá con otra.' });
        await db.setFotoGrupo(g.id, data); cacheFotosG.delete(g.id);
      }
      else if (d.cmd === 'editar') { const nombre = limpio(d.nombre, 30); await db.editarGrupo(g.id, { nombre: nombre.length >= 2 ? nombre : null, eq: d.eqF !== undefined ? eqLimpia(d) : null, publico: db.PUBLICOS && typeof d.publico === 'boolean' ? d.publico : null,
        descripcion: typeof d.descripcion === 'string' ? limpio(d.descripcion, 140) : null, color: COLORES.includes(d.color) ? d.color : null }); }
      else if (d.cmd === 'codigo') { for (let i = 0; i < 5; i++) { let c = ''; for (let k = 0; k < 6; k++) c += LETRAS[crypto.randomInt(LETRAS.length)]; if (!(await db.grupoPor('codigo', c))) { await db.editarGrupo(g.id, { codigo: c }); break; } } }
      cb(await datosGrupo(await db.grupoPor('id', g.id), user));
    } catch (e) { console.error('grupoAdmin', e.message); cb({ error: 'No se pudo hacer el cambio.' }); }
  });
  /* modo abierto: fichas de juego, sin valor */
  // cambiar cómo te ven y tu usuario (el usuario no se puede repetir)
  so.on('cambiarNombre', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    const nombre = limpio(d && d.nombre, 16), usuario = limpio(d && d.usuario, 16).toLowerCase();
    if (nombre.length < 2) return cb({ error: 'El nombre tiene que tener al menos 2 letras.' });
    if (!/^[a-z0-9_.ñáéíóú]{3,16}$/.test(usuario)) return cb({ error: 'El usuario tiene que tener entre 3 y 16 letras o números, sin espacios.' });
    if (usuario !== user.usuario) { const otro = await db.usuarioPorNombre(usuario); if (otro && otro.id !== user.id) return cb({ error: 'Ese usuario ya está tomado. Probá con otro.' }); }
    try {
      await db.setNombre(user.id, usuario, nombre);
      for (const sa of Object.values(salas)) sa.renombrar && sa.renombrar(user.id, nombre);
      cb({ cuenta: pubCuenta({ ...user, usuario, nombre }) });
    } catch (e) { cb({ error: 'Ese usuario ya está tomado. Probá con otro.' }); }
  });
  so.on('config', (d, cb) => ack(cb)({ online: ONLINE, publicos: db.PUBLICOS, google: GOOGLE_ID || null, contacto: CONTACTO, mails: mailsConfigurados() || !!process.env.MAILS_PRUEBA, niveles: NIVELES, recarga: db.RECARGA }));
  so.on('saldo', async (d, cb) => { cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    const sal = await db.saldo(user.id); cb({ ...sal, rating: user.rating ?? 1000, manos: user.manos || 0 }); });
  so.on('recargar', async (d, cb) => { cb = ack(cb); const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta.' });
    cb({ error: 'Muy pronto vas a poder conseguir más fichas mirando un anuncio.' }); }); // la recarga gratis queda apagada
  so.on('lobby', (d, cb) => {
    if (!ONLINE) return ack(cb)({ niveles: [] });
    ack(cb)({ niveles: NIVELES.map(n => {
      const ms = Object.values(salas).filter(sa => sa.info.cfg.abierta === n.id && sa.info.fase !== 'cerrada');
      return { ...n, mesas: ms.length, jugando: ms.reduce((t, sa) => t + sa.info.sentados, 0), minimo: 40 * n.bb, maximo: 100 * n.bb };
    }) });
  });
  so.on('jugarAbierta', async (d, cb) => {
    cb = ack(cb); if (!ONLINE) return cb({ error: 'Las mesas online no están disponibles por ahora.' });
    const { user } = await ident(d); if (!user) return cb({ error: 'Entrá a tu cuenta para jugar en las mesas abiertas.' });
    const n = nivelDe(d && d.nivel); if (!n) return cb({ error: 'Ese nivel no existe.' });
    const sal = await db.saldo(user.id); if (!sal || sal.fichas < 40 * n.bb) return cb({ error: `Para este nivel necesitás al menos ${fmt(40 * n.bb)} fichas.` });
    // la mesa con más gente que todavía tenga lugar; si no hay, una nueva
    const libres = Object.values(salas).filter(sa => sa.info.cfg.abierta === n.id && sa.info.fase !== 'cerrada' && sa.info.sentados < sa.info.cfg.maxJug).sort((a, b) => b.info.conectados - a.info.conectados);
    if (libres[0]) return cb({ sala: libres[0].code });
    const c = codigoNuevo();
    salas[c] = crearSala(c, null, { caja: 100 * n.bb, sb: n.sb, bb: n.bb, maxJug: 6, tiempo: 30, eqF: 1, eqV: 0, unidad: 'fichas', umbral: 0, subida: 'manual', entrada: 'libre' }, { abierta: n.id, nivelNombre: n.nombre });
    guardarSala(c); cb({ sala: c });
  });
  so.on('rankingAbierto', (d, cb) => { ack(cb)({ ranking: [] }); }); // los rankings son solo de cada grupo
  /* login con Google: solo si está configurado GOOGLE_CLIENT_ID */
  so.on('google', async (d, cb) => {
    cb = ack(cb); if (!GOOGLE_ID) return cb({ error: 'El login con Google no está configurado.' });
    try {
      let t;
      if (d && d.access_token) { // botón propio: Google nos da un permiso; verificamos que sea para esta página y pedimos los datos
        const tok = encodeURIComponent(String(d.access_token));
        const ri = await fetch('https://oauth2.googleapis.com/tokeninfo?access_token=' + tok), info = await ri.json();
        if (!ri.ok || (info.aud !== GOOGLE_ID && info.azp !== GOOGLE_ID) || !(Number(info.expires_in) > 0)) return cb({ error: 'No se pudo verificar tu cuenta de Google.' });
        const ru = await fetch('https://openidconnect.googleapis.com/v1/userinfo', { headers: { Authorization: 'Bearer ' + String(d.access_token) } });
        t = await ru.json();
        if (!ru.ok || !t.sub || t.sub !== info.sub || String(t.email_verified) !== 'true') return cb({ error: 'No se pudo verificar tu cuenta de Google.' });
      } else {
        const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(d && d.credential || '')));
        t = await r.json();
        if (!r.ok || t.aud !== GOOGLE_ID || !t.sub || String(t.email_verified) !== 'true' || Number(t.exp) * 1000 < Date.now()) return cb({ error: 'No se pudo verificar tu cuenta de Google.' });
      }
      // cuenta nueva: solo desde "Crear cuenta", con lo de mayor de 18 tildado
      if (!(d && d.mayor) && !(await db.existeGoogle(t.sub, t.email))) return cb({ error: 'No tenés cuenta todavía. Andá a "Crear cuenta", tildá que sos mayor de 18 y tocá de nuevo "Continuar con Google".' });
      const nuevo = !(await db.existeGoogle(t.sub, t.email));
      const u = await db.usuarioGoogle(t.sub, t.email, t.given_name || t.name);
      if (!u) return cb({ error: 'No se pudo crear tu cuenta.' });
      cb({ sesion: await db.crearSesion(u.id), cuenta: pubCuenta(u), nuevo });
    } catch (e) { console.error('google', e.message); cb({ error: 'No se pudo entrar con Google. Probá de nuevo.' }); }
  });
  so.on('hola', async d => {
    const { tok, user } = await ident(d), c = codigo(d && d.sala);
    if (!user && tok.length < 16) return;
    if (!salas[c] && aliasSala[c] && salas[aliasSala[c]]) { so.emit('mudar', { sala: aliasSala[c] }); return; }
    if (!salas[c]) { so.emit('noSala', { sala: c }); return; }
    if (so.data.sala && so.data.sala !== c && salas[so.data.sala]) salas[so.data.sala].salir(so);
    const gid = salas[c].info.cfg.grupoId, g = gid ? await db.grupoPor('id', gid, true).catch(() => null) : null;
    let miembro = !!(g && user && await db.rolEn(gid, user.id).catch(() => null)), nuevo = false;
    if (g && user && !miembro && d.g && codigo(d.g) === g.codigo && (db.PUBLICOS || !g.oficial)) { try { await db.unirseGrupo(gid, user.id); miembro = nuevo = true; } catch (e) { /* sigue como mirón */ } } // el link de la mesa trae la invitación al grupo
    if (!salas[c]) { so.emit('noSala', { sala: c }); return; }
    salas[c].entrar(so, tok, user, { miembro, nuevo, gCod: miembro ? g.codigo : null, gPub: !!(g && g.publico) });
  });
  so.on('sentarse', d => { const sa = sala(); if (sa) sa.sentarse(so.data.pid, limpio(d && d.apodo, 18), d && d.lugar && typeof d.lugar === 'object' ? { m: d.lugar.m, i: d.lugar.i } : null); });
  so.on('levantarse', () => { const sa = sala(); if (sa) sa.levantarse(so.data.pid); });
  so.on('accion', d => { const sa = sala(); if (sa && d) sa.accion(so.data.pid, d); });
  so.on('recompra', () => { const sa = sala(); if (sa) sa.recompra(so.data.pid); });
  so.on('addon', () => { const sa = sala(); if (sa) sa.addon(so.data.pid); });
  so.on('retirarse', () => { const sa = sala(); if (sa) sa.retirarse(so.data.pid); });
  so.on('parar', () => { const sa = sala(); if (sa) sa.parar(so.data.pid); });
  so.on('darCarta', () => { const sa = sala(); if (sa) sa.darCarta(so.data.pid); });
  so.on('empezar', () => { const sa = sala(); if (sa) sa.empezar(so.data.pid); });
  so.on('revelar', d => { const sa = sala(); if (sa && d) sa.revelar(so.data.pid, d.i); });
  so.on('orejaMov', d => { const sa = sala(); if (sa) sa.orejaMov(so.data.pid, d); });
  so.on('pagado', d => { const sa = sala(); if (sa && d) sa.pagado(so.data.pid, d.idx); });
  so.on('lider', d => { const sa = sala(); if (sa && d) sa.lider(so.data.pid, d); });
  so.on('disconnect', () => { const sa = sala(); if (sa) sa.salir(so); });
});

(async () => {
  await db.init();
  try { const m = await db.cargarMesas(18); for (const [c, g] of Object.entries(m)) salas[c] = crearSala(c, g);
    // con el online apagado, las mesas que quedaron se cierran y cada uno recupera sus fichas
    if (!ONLINE) for (const [c, sa] of Object.entries(salas)) if (sa.st.cfg.abierta) { sa.devolverTodo(); delete salas[c]; db.borrarMesa(c).catch(() => {}); }
    for (const [c, sa] of Object.entries(salas)) if (sa.st.mtt && sa.st.cfg.torneoId === c) torneos[c] = sa;
    for (const sa of Object.values(salas)) if (sa.st.cfg.torneoId && !sa.st.mtt) sa.vincular();
    for (const m of Object.values(torneos)) m.st.mtt.mesas = m.st.mtt.mesas.filter(c => salas[c]);
    console.log(`Mesas recuperadas: ${Object.keys(m).length}`); }
  catch (e) { console.error('No se pudieron recuperar las mesas', e.message); }
  console.log(ADMINS.length ? `Admin: ${ADMINS.join(', ')}` : 'Admin: ninguno (falta ADMIN_USUARIO en Render)');
  server.listen(PORT, () => console.log(`Mesas abiertas en el puerto ${PORT}`));
  setTimeout(avisoMensual, Number(process.env.MENSUAL_MS) ? 1000 : 60000); setInterval(avisoMensual, 6 * 60 * 60 * 1000);
})();
