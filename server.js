// Póker entre amigos — servidor con salas
// Cada sala tiene su mesa, sus jugadores y su líder (el que la creó).
// El servidor reparte y guarda el mazo; cada jugador recibe solo sus cartas.
const express = require('express');
const http = require('http');
const path = require('path');
const db = require('./db');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const PAUSA = 9000; // tiempo para ver las cartas antes de la próxima mano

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
  };
}
const SALA_VIEJA = 1000 * 60 * 60 * 18; // se borran salas sin uso por 18 horas
// tu usuario: puede resetear PINs (se ignoran mayúsculas y espacios; se pueden poner varios separados por coma)
const ADMINS = String(process.env.ADMIN_USUARIO || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const LETRAS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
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
const server = http.createServer(app);
const io = new Server(server);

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
    cuentas: {}, log: [], pausa: false, finAt: 0, esperaDesde: 0, lider: null,
    cfg, nivel: 0, nivelProx: 0, nivelDesde: Date.now(), recompras: 0, paso: 0,
    turnoHasta: 0, relojParado: false, colideres: [], solic: { compras: {}, entradas: {} } };
}
// mesas guardadas antes de que existieran las reglas
function completarMesa(s) {
  if (!s.cfg) s.cfg = limpiarReglas({ caja: s.caja || 5000, sb: 100, bb: 200 });
  const d = { nivel: s.bb > s.cfg.bb ? Math.round(Math.log2(s.bb / s.cfg.bb)) : 0, nivelDesde: Date.now(), recompras: 0, paso: 0, turnoHasta: 0, relojParado: false, colideres: [], solic: { compras: {}, entradas: {} } };
  for (const [k, v] of Object.entries(d)) if (s[k] === undefined) s[k] = v;
  if (s.nivelProx === undefined) s.nivelProx = s.nivel;
  return s;
}
const salas = {}; // code -> sala

function crearSala(code, guardado, reglas) {
  let s = guardado && guardado.s ? completarMesa(guardado.s) : nuevaMesa(reglas);
  const guardar = () => guardarSala(code);
  let Q = (guardado && guardado.Q) || { mazo: [], cartas: {}, mano: 0 }; // secreto
  const players = (guardado && guardado.players) || {};                 // pid -> {pid, token, apodo, sentado}
  let liderToken = (guardado && guardado.liderToken) || '';
  let ultimo = (guardado && guardado.ultimo) || Date.now();
  const sockets = {};                                                     // pid -> Set
  let tNext = null, tEmit = null, tTurno = null, turnoKey = '';
  const esLider = pid => pid === s.lider || s.colideres.includes(pid);
  const nivelCiegas = n => ({ sb: s.cfg.sb * 2 ** n, bb: s.cfg.bb * 2 ** n });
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
    if (c.subida === 'tiempo' && Date.now() - s.nivelDesde >= c.cadaMin * 60000) objetivo = s.nivel + 1;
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
    s.asientos.forEach(a => Object.assign(a, { estado: a.fichas > 0 ? 'activo' : 'afuera', apuesta: 0, total: 0, actuo: false, ver: null, ult: '', gano: 0 }));
    const en = a => a.estado !== 'afuera';
    s.boton = nextIdx(sIdx(s.botonId), en); s.botonId = s.asientos[s.boton].id;
    const d = mazo(); Q.cartas = {}; Q.mano = s.mano;
    for (const a of s.asientos) if (en(a)) Q.cartas[a.id] = [d.pop(), d.pop()];
    Q.mazo = d;
    const heads = s.asientos.filter(en).length === 2;
    const sbI = heads ? s.boton : nextIdx(s.boton, en), bbI = nextIdx(sbI, en);
    post(s.asientos[sbI], s.sb, 'Ciega chica'); post(s.asientos[bbI], s.bb, 'Ciega grande');
    s.max = Math.max(s.asientos[sbI].apuesta, s.asientos[bbI].apuesta); s.minR = s.bb;
    s.calle = 'preflop'; s.comunidad = []; s.fase = 'apuestas'; s.resultado = null; s.turno = null;
    log(`Mano #${s.mano} · ciegas ${fmt(s.sb)}/${fmt(s.bb)}`);
    s.paso++; advance(bbI); return true;
  }
  function advance(from) {
    const en = s.asientos.filter(a => a.estado === 'activo' || a.estado === 'allin');
    if (en.length === 1) return ganaSolo(en[0]);
    const act = s.asientos.filter(a => a.estado === 'activo');
    const done = act.length === 0 || (act.length === 1 && act[0].apuesta >= s.max) || act.every(a => a.actuo && a.apuesta === s.max);
    if (!done) { const i = nextIdx(from, a => a.estado === 'activo' && (!a.actuo || a.apuesta < s.max)); s.turno = s.asientos[i].id; return; }
    s.asientos.forEach(a => { a.apuesta = 0; a.actuo = false; if (a.estado === 'activo') a.ult = ''; });
    s.max = 0; s.minR = s.bb; s.turno = null;
    if (s.calle === 'river') return showdown();
    Q.mazo.pop(); // quemar
    if (s.calle === 'preflop') { s.comunidad = [Q.mazo.pop(), Q.mazo.pop(), Q.mazo.pop()]; s.calle = 'flop'; }
    else { s.comunidad = [...s.comunidad, Q.mazo.pop()]; s.calle = s.calle === 'flop' ? 'turn' : 'river'; }
    advance(s.boton);
  }
  function fin() { s.fase = 'fin'; s.turno = null; s.finAt = Date.now(); s.asientos.forEach(a => { a.apuesta = 0; }); }
  function ganaSolo(w) { const p = potOf(); w.fichas += p; w.gano = p; s.resultado = [{ id: w.id, monto: p, mano: '' }]; log(`${nom(w.id)} se lleva ${fmt(p)}`); fin(); }
  function showdown() {
    const con = s.asientos.filter(a => a.estado === 'activo' || a.estado === 'allin'), sc = {};
    con.forEach(a => { a.ver = Q.cartas[a.id]; sc[a.id] = best7([...a.ver, ...s.comunidad]); });
    const n = s.asientos.length, orden = []; for (let k = 1; k <= n; k++) orden.push(s.asientos[(s.boton + k) % n]);
    const lv = [...new Set(con.map(a => a.total))].sort((x, y) => x - y), gan = {};
    let prev = 0, dist = 0, lastW = [];
    for (const L of lv) {
      let p = 0; s.asientos.forEach(a => { p += Math.min(a.total, L) - Math.min(a.total, prev); });
      const el = con.filter(a => a.total >= L); let b = null; el.forEach(a => { if (!b || cmp(sc[a.id], b) > 0) b = sc[a.id]; });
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
    const i = sIdx(id); if (i < 0 || s.fase !== 'apuestas' || s.turno !== id) return false;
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
      s.asientos = s.asientos.filter(a => {
        if (players[a.id] && players[a.id].sentado) return true;
        cta(a.id).guard = a.fichas; log(`${nom(a.id)} se levanta con ${fmt(a.fichas)}`); return false;
      });
      for (const p of Object.values(players)) if (p.sentado && sIdx(p.pid) < 0 && s.asientos.length < s.cfg.maxJug) {
        const c = cta(p.pid); let f = c.guard || 0; c.guard = 0;
        if (f <= 0 && !c.pend) { c.cajas++; f = s.caja; }
        s.asientos.push({ id: p.pid, fichas: f, apuesta: 0, total: 0, estado: 'afuera', actuo: false, ult: '', gano: 0 });
        log(`${nom(p.pid)} se sienta`);
      }
      for (const a of s.asientos) { const c = s.cuentas[a.id]; if (c && c.pend > 0) { a.fichas += c.pend * s.caja; c.cajas += c.pend; s.recompras += c.pend; c.pend = 0; } }
      if (!s.pausa && s.asientos.filter(a => a.fichas > 0).length >= 2) {
        if (s.fase === 'espera' && !s.esperaDesde) s.esperaDesde = Date.now();
        const left = s.fase === 'espera' ? 4000 - (Date.now() - s.esperaDesde) : s.finAt + PAUSA - Date.now();
        if (left <= 0) { s.esperaDesde = 0; startHand(); }
        else { clearTimeout(tNext); tNext = setTimeout(tick, left + 50); }
      }
    }
    reloj();
    s.v++; emitir(); guardar();
  }
  // Cerrar la mesa: cuentas finales, quién le paga a quién, y se guarda en el balance de cada uno
  function cerrarMesa(pid) {
    if (s.fase === 'apuestas') return avisar(pid, 'Esperá que termine la mano para cerrar la mesa.');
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
    s.cierre = { fecha: Date.now(), valor: c.valor, caja: s.caja, eqF: eq.f, eqV: eq.v, unidad: eq.u, filas: filas.sort((a, b) => b.netoF - a.netoF), pagos: eq.v ? pagos : [] };
    clearTimeout(tNext); clearTimeout(tTurno); turnoKey = '';
    s.fase = 'cerrada'; s.turno = null; s.turnoHasta = 0;
    log(`${nom(pid)} cerró la mesa`);
    db.guardarCierre(code, { ...s.cierre, reglas: c }).then(id => { s.cierre.guardado = !!id; s.cierre.id = id; s.v++; emitir(); guardar(); })
      .catch(e => { console.error('No se pudo guardar el cierre', e.message); s.cierre.guardado = false; s.cierre.error = true; s.v++; emitir(); });
    s.v++; emitir(); guardar();
  }

  // reloj de la jugada (si la mesa tiene tiempo)
  function reloj() {
    const key = s.fase === 'apuestas' && s.turno ? `${s.mano}|${s.paso}|${s.turno}` : '';
    if (key === turnoKey) return;
    turnoKey = key; clearTimeout(tTurno); s.relojParado = false; s.turnoHasta = 0;
    if (key && s.cfg.tiempo) {
      s.turnoHasta = Date.now() + s.cfg.tiempo * 1000;
      tTurno = setTimeout(() => vencer(key), s.cfg.tiempo * 1000);
    }
  }
  function vencer(key) {
    if (key !== turnoKey || !s.turno || s.relojParado) return;
    const a = s.asientos[sIdx(s.turno)];
    aplicar(s.turno, a && a.apuesta >= s.max ? 'check' : 'fold', 0, 'tiempo');
    tick();
  }
  function pararReloj(pid) {
    if (!s.cfg.tiempo || !s.turno || s.relojParado || (pid !== s.turno && !esLider(pid))) return;
    clearTimeout(tTurno); s.relojParado = true; s.turnoHasta = 0;
    log(pid === s.turno ? `${nom(pid)} paró el tiempo` : `${nom(pid)} paró el tiempo de ${nom(s.turno)}`);
    s.v++; emitir(); guardar();
  }

  function publico() {
    const jug = {};
    for (const p of Object.values(players)) jug[p.pid] = { apodo: p.apodo, sentado: !!p.sentado, online: online(p.pid), invitado: !p.usuarioId, foto: p.foto || null };
    return { ...s, sala: code, jugadores: jug, ahora: Date.now() };
  }
  const cartasDe = pid => Q.mano === s.mano && Q.cartas[pid] ? { mano: s.mano, cartas: Q.cartas[pid] } : null;
  function emitir() {
    if (tEmit) return;
    tEmit = setTimeout(() => {
      tEmit = null; const est = publico();
      for (const [pid, set] of Object.entries(sockets)) for (const so of set) { so.emit('estado', est); so.emit('cartas', cartasDe(pid)); }
    }, 30);
  }

  return {
    code,
    get ultimo() { return ultimo; },
    get vacia() { return !Object.values(sockets).some(x => x.size); },
    datos: () => ({ s, Q, players, liderToken, ultimo }),
    setLider(tok) { liderToken = tok; },
    entrar(so, tok, user) {
      let p = Object.values(players).find(x => x.token === tok);
      if (!p) { const pid = crypto.randomBytes(6).toString('hex'); p = players[pid] = { pid, token: tok, apodo: '', sentado: false }; }
      if (user) { p.usuarioId = user.id; p.apodo = user.nombre; p.foto = fotoUrl(user); }
      if (!s.lider && tok === liderToken) s.lider = p.pid;
      so.data.pid = p.pid; so.data.sala = code;
      (sockets[p.pid] = sockets[p.pid] || new Set()).add(so);
      so.emit('yo', { pid: p.pid, apodo: p.apodo });
      so.emit('estado', publico()); so.emit('cartas', cartasDe(p.pid));
      if (!turnoKey && s.fase === 'apuestas') reloj(); // mesa recuperada: arranca el reloj de nuevo
      ultimo = Date.now(); emitir(); guardar();
    },
    salir(so) { const pid = so.data.pid; if (sockets[pid]) sockets[pid].delete(so); emitir(); },
    sentarse(pid, apodo) {
      const p = players[pid]; if (!p || s.fase === 'cerrada') return;
      if (!p.usuarioId) { if (!apodo) return; p.apodo = apodo; }
      if (s.cfg.entrada === 'aprobacion' && !p.aprobado && !esLider(pid) && sIdx(pid) < 0 && !(s.cuentas[pid])) {
        s.solic.entradas[pid] = true; log(`${nom(pid)} quiere sentarse`); s.v++; emitir(); guardar(); return;
      }
      p.sentado = true; tick();
    },
    parar(pid) { pararReloj(pid); },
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
    accion(pid, d) { if (aplicar(pid, String(d.tipo), d.monto)) tick(); },
    // Se compra caja con 1.000 fichas o menos, de a una, y entra en la próxima mano.
    recompra(pid) {
      const a = s.asientos[sIdx(pid)]; if (!a || s.fase === 'cerrada') return;
      const c = cta(pid); if (c.pend > 0 || s.solic.compras[pid] || a.fichas > s.cfg.umbral) return;
      if (s.cfg.maxCajas && c.cajas >= s.cfg.maxCajas) return avisar(pid, `En esta mesa se pueden comprar hasta ${s.cfg.maxCajas} cajas.`);
      if (s.cfg.aprobarCompras && !esLider(pid)) { s.solic.compras[pid] = true; log(`${nom(pid)} pide otra caja`); s.v++; emitir(); guardar(); return; }
      c.pend = 1; log(`${nom(pid)} compró otra caja (entra en la próxima mano)`);
      tick();
    },
    lider(pid, d) {
      if (!esLider(pid) || s.fase === 'cerrada') return;
      const jefe = pid === s.lider; // algunas cosas solo las hace el líder principal
      if (d.cmd === 'cerrar' && jefe) return cerrarMesa(pid);
      if (d.cmd === 'forzar') { // pasar por el que se colgó (o al mazo si no puede pasar)
        const t = s.turno, a = t && s.asientos[sIdx(t)];
        if (!a || t === pid) return;
        aplicar(t, d.tipo === 'fold' || a.apuesta < s.max ? 'fold' : 'check', 0, true);
      }
      else if (d.cmd === 'pausa') { s.pausa = !s.pausa; log(s.pausa ? 'El líder pausó la mesa' : 'Se reanuda la mesa'); }
      else if (d.cmd === 'ciegas') { // dir: 1 sube un nivel (el doble), -1 baja
        const base = s.prox ? s.nivelProx : s.nivel, n = Math.max(0, base + (d.dir < 0 ? -1 : 1));
        if (n === s.nivel) { s.prox = null; s.nivelProx = s.nivel; log(`Las ciegas quedan en ${fmt(s.sb)}/${fmt(s.bb)}`); }
        else { s.nivelProx = n; s.prox = nivelCiegas(n); log(`Ciegas ${fmt(s.prox.sb)}/${fmt(s.prox.bb)} desde la próxima mano`); }
      }
      else if (d.cmd === 'parar') pararReloj(pid);
      else if (d.cmd === 'aprobarCompra' || d.cmd === 'rechazarCompra') {
        const id = String(d.pid); if (!s.solic.compras[id]) return;
        delete s.solic.compras[id];
        if (d.cmd === 'aprobarCompra') { cta(id).pend = 1; log(`${nom(pid)} aprobó la caja de ${nom(id)} (entra en la próxima mano)`); }
        else { log(`${nom(pid)} rechazó la caja de ${nom(id)}`); avisar(id, 'El líder rechazó tu pedido de caja.'); }
      }
      else if (d.cmd === 'aprobarEntrada' || d.cmd === 'rechazarEntrada') {
        const id = String(d.pid), p = players[id]; if (!s.solic.entradas[id] || !p) return;
        delete s.solic.entradas[id];
        if (d.cmd === 'aprobarEntrada') { p.aprobado = true; p.sentado = true; log(`${nom(pid)} aceptó a ${nom(id)}`); }
        else { log(`${nom(pid)} no aceptó a ${nom(id)}`); avisar(id, 'El líder no te aceptó en esta mesa.'); }
      }
      else if (d.cmd === 'colider' && jefe) {
        const id = String(d.pid); if (!players[id] || id === s.lider) return;
        if (s.colideres.includes(id)) { s.colideres = s.colideres.filter(x => x !== id); log(`${nom(id)} ya no es co-líder`); }
        else { s.colideres = [...s.colideres, id]; log(`${nom(id)} ahora es co-líder`); }
      }
      else if (d.cmd === 'repartir') { s.pausa = false; if (s.fase !== 'apuestas') { s.finAt = 0; s.esperaDesde = 1; } }
      else if (d.cmd === 'quitarCaja') { // corregir una caja comprada por error
        const id = String(d.pid), c = s.cuentas[id], a = s.asientos[sIdx(id)];
        const libre = !a || s.fase !== 'apuestas' || a.estado === 'afuera' || a.estado === 'fold';
        if (c && c.pend > 0) { c.pend--; log(`${nom(pid)} anuló la caja pedida por ${nom(id)}`); }
        else if (c && c.cajas > 1 && a && libre && a.fichas >= s.caja) { a.fichas -= s.caja; c.cajas--; s.recompras = Math.max(0, s.recompras - 1); log(`${nom(pid)} le sacó una caja a ${nom(id)} (queda en ${c.cajas})`); }
        else if (c && c.cajas > 1 && !a && c.guard >= s.caja) { c.guard -= s.caja; c.cajas--; s.recompras = Math.max(0, s.recompras - 1); log(`${nom(pid)} le sacó una caja a ${nom(id)} (queda en ${c.cajas})`); }
      }
      else if (d.cmd === 'sacar') {
        const p = players[String(d.pid)]; if (p && p.pid !== pid && p.pid !== s.lider) { p.sentado = false; p.aprobado = false; if (s.turno === p.pid) aplicar(p.pid, 'fold', 0, true); log(`${nom(p.pid)} sale de la mesa`); }
      }
      else if (d.cmd === 'pasarMando' && jefe) {
        const p = players[String(d.pid)]; if (p && p.pid !== pid) { s.lider = p.pid; liderToken = p.token; s.colideres = s.colideres.filter(x => x !== p.pid); log(`${nom(p.pid)} ahora es el líder`); }
      }
      else if (d.cmd === 'reset' && jefe) {
        const lider = s.lider, co = s.colideres, viejos = s.asientos.map(a => a.id); s = nuevaMesa(s.cfg); s.lider = lider; s.colideres = co; Q = { mazo: [], cartas: {}, mano: 0 };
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
  for (const [c, sa] of Object.entries(salas)) if (sa.vacia && now - sa.ultimo > SALA_VIEJA) { delete salas[c]; db.borrarMesa(c).catch(() => {}); }
}, 1000 * 60 * 30);

function codigoNuevo() {
  for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += LETRAS[crypto.randomInt(LETRAS.length)]; if (!salas[c]) return c; }
}

/* ---------- conexiones ---------- */
const limpio = (t, n) => String(t || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const codigo = c => limpio(c, 8).toUpperCase().replace(/[^A-Z0-9]/g, '');
const esAdmin = u => !!(u && ADMINS.includes(u.usuario));
const pubCuenta = u => u && { usuario: u.usuario, nombre: u.nombre, admin: esAdmin(u), foto: fotoUrl(u) };
const intentos = {}; // usuario -> {n, hasta}: frena a quien prueba PINs al azar
async function ident(d) {
  const user = await db.usuarioPorSesion(limpio(d && d.sesion, 64)).catch(() => null);
  return { user, tok: user ? 'u' + user.id : limpio(d && d.token, 64) };
}
const ack = f => (typeof f === 'function' ? f : () => {});

io.on('connection', so => {
  const sala = () => salas[so.data.sala];

  /* cuentas */
  so.on('cuenta', async (d, cb) => { const { user } = await ident(d); ack(cb)(pubCuenta(user)); });
  so.on('registrar', async (d, cb) => {
    cb = ack(cb); const nombre = limpio(d && d.usuario, 16), usuario = nombre.toLowerCase(), pin = String(d && d.pin || '');
    if (!/^[a-z0-9_.ñáéíóú]{3,16}$/.test(usuario)) return cb({ error: 'El usuario tiene que tener entre 3 y 16 letras o números, sin espacios.' });
    if (!/^\d{4}$/.test(pin)) return cb({ error: 'El PIN tiene que ser de 4 números.' });
    try {
      const u = await db.crearUsuario(usuario, nombre, pin);
      if (!u) return cb({ error: 'Ese usuario ya existe. Probá con otro.' });
      cb({ sesion: await db.crearSesion(u.id), cuenta: pubCuenta(u) });
    } catch (e) { cb({ error: 'No se pudo crear la cuenta. Probá de nuevo en un rato.' }); }
  });
  so.on('login', async (d, cb) => {
    cb = ack(cb); const usuario = limpio(d && d.usuario, 16).toLowerCase(), pin = String(d && d.pin || '');
    const it = intentos[usuario] || (intentos[usuario] = { n: 0, hasta: 0 });
    if (it.hasta > Date.now()) return cb({ error: 'Muchos intentos. Esperá unos minutos o pedile al admin que te resetee el PIN.' });
    try {
      const u = await db.usuarioPorNombre(usuario);
      if (!u || !db.pinOk(pin, u.pin_hash)) {
        if (++it.n >= 5) { it.n = 0; it.hasta = Date.now() + 10 * 60 * 1000; }
        return cb({ error: 'Usuario o PIN incorrecto.' });
      }
      it.n = 0; cb({ sesion: await db.crearSesion(u.id), cuenta: pubCuenta(u) });
    } catch (e) { cb({ error: 'No se pudo entrar. Probá de nuevo en un rato.' }); }
  });
  so.on('salirCuenta', async d => { try { await db.borrarSesion(limpio(d && d.sesion, 64)); } catch (e) { /* nada */ } });
  so.on('cambiarPin', async (d, cb) => {
    cb = ack(cb); const { user } = await ident(d);
    if (!user) return cb({ error: 'Tenés que entrar a tu cuenta.' });
    if (!db.pinOk(String(d.actual || ''), user.pin_hash)) return cb({ error: 'El PIN actual no es correcto.' });
    if (!/^\d{4}$/.test(String(d.nuevo || ''))) return cb({ error: 'El PIN nuevo tiene que ser de 4 números.' });
    await db.setPin(user.id, String(d.nuevo)); cb({ sesion: await db.crearSesion(user.id) });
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
      const todas = await db.historial(quien.id), h = todas.filter(x => db.esPesos(x.unidad));
      const total = Math.round(h.reduce((t, x) => t + x.neto, 0) * 100) / 100;
      cb({ usuario: quien.usuario, nombre: quien.nombre, foto: fotoUrl(quien), propio: !!(user && user.id === quien.id), total, noches: h.length,
        cajas: h.reduce((t, x) => t + x.cajas, 0), ganadas: h.filter(x => x.neto > 0).length,
        mejor: h.length ? Math.max(...h.map(x => x.neto)) : 0, peor: h.length ? Math.min(...h.map(x => x.neto)) : 0,
        noches_: todas.map(x => ({ fecha: x.fecha, codigo: x.codigo, cajas: x.cajas, neto: x.neto, unidad: x.unidad || 'pesos',
          pagos: (x.pagos || []).filter(p => p.de === x.nombre || p.a === x.nombre).map(p => p.de === x.nombre ? { a: p.a, monto: -p.monto } : { a: p.de, monto: p.monto }) })) });
    } catch (e) { console.error('perfil', e.message); cb({ error: 'No se pudo cargar el balance. Probá de nuevo en un rato.' }); }
  });
  so.on('ranking', async (d, cb) => { try { ack(cb)({ ranking: (await db.ranking()).map(u => ({ usuario: u.usuario, nombre: u.nombre, noches: u.noches, total: u.total, ganadas: u.ganadas, foto: fotoUrl(u) })) }); } catch (e) { ack(cb)({ error: 'No se pudo cargar el ranking.' }); } });

  /* salas */
  so.on('crear', async (d, cb) => {
    const { tok, user } = await ident(d); if ((!user && tok.length < 16) || typeof cb !== 'function') return;
    const c = codigoNuevo(); salas[c] = crearSala(c, null, d && d.reglas); salas[c].setLider(tok); guardarSala(c); cb({ sala: c });
  });
  so.on('hola', async d => {
    const { tok, user } = await ident(d), c = codigo(d && d.sala);
    if (!user && tok.length < 16) return;
    if (!salas[c]) { so.emit('noSala', { sala: c }); return; }
    if (so.data.sala && so.data.sala !== c && salas[so.data.sala]) salas[so.data.sala].salir(so);
    salas[c].entrar(so, tok, user);
  });
  so.on('sentarse', d => { const sa = sala(); if (sa) sa.sentarse(so.data.pid, limpio(d && d.apodo, 18)); });
  so.on('levantarse', () => { const sa = sala(); if (sa) sa.levantarse(so.data.pid); });
  so.on('accion', d => { const sa = sala(); if (sa && d) sa.accion(so.data.pid, d); });
  so.on('recompra', () => { const sa = sala(); if (sa) sa.recompra(so.data.pid); });
  so.on('parar', () => { const sa = sala(); if (sa) sa.parar(so.data.pid); });
  so.on('pagado', d => { const sa = sala(); if (sa && d) sa.pagado(so.data.pid, d.idx); });
  so.on('lider', d => { const sa = sala(); if (sa && d) sa.lider(so.data.pid, d); });
  so.on('disconnect', () => { const sa = sala(); if (sa) sa.salir(so); });
});

(async () => {
  await db.init();
  try { const m = await db.cargarMesas(18); for (const [c, g] of Object.entries(m)) salas[c] = crearSala(c, g); console.log(`Mesas recuperadas: ${Object.keys(m).length}`); }
  catch (e) { console.error('No se pudieron recuperar las mesas', e.message); }
  console.log(ADMINS.length ? `Admin: ${ADMINS.join(', ')}` : 'Admin: ninguno (falta ADMIN_USUARIO en Render)');
  server.listen(PORT, () => console.log(`Mesas abiertas en el puerto ${PORT}`));
})();
