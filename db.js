// Guardado permanente: cuentas, sesiones y mesas en juego.
// Con DATABASE_URL (Neon) usa Postgres; sin eso, un archivo local (se borra si el servidor se reinicia).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const URL = process.env.DATABASE_URL || '';
let pool = null;

/* ---------- archivo local (para probar o mientras no hay Neon) ---------- */
const ARCHIVO = path.join(__dirname, 'datos.json');
let mem = { usuarios: [], sesiones: {}, mesas: {}, cierres: [], sig: 1 };
let tArch = null;
const persistir = () => { clearTimeout(tArch); tArch = setTimeout(() => fs.writeFile(ARCHIVO, JSON.stringify(mem), () => {}), 300); };

async function init() {
  if (URL) {
    const { Pool } = require('pg');
    const local = /localhost|127\.0\.0\.1/.test(URL);
    pool = new Pool({ connectionString: URL, ssl: local ? false : { rejectUnauthorized: false }, max: 5 });
    await pool.query(`
      create table if not exists usuarios (
        id serial primary key,
        usuario text unique not null,
        nombre text not null,
        pin_hash text not null,
        creado timestamptz default now()
      );
      create table if not exists sesiones (
        token text primary key,
        usuario_id int references usuarios(id) on delete cascade,
        creado timestamptz default now()
      );
      create table if not exists mesas (
        codigo text primary key,
        datos jsonb not null,
        actualizado timestamptz default now()
      );
      create table if not exists cierres (
        id serial primary key,
        codigo text not null,
        cerrada timestamptz default now(),
        datos jsonb not null
      );
      create table if not exists resultados (
        id serial primary key,
        cierre_id int references cierres(id) on delete cascade,
        usuario_id int references usuarios(id) on delete set null,
        nombre text not null,
        cajas int not null,
        neto int not null,
        cerrada timestamptz default now()
      );
      create index if not exists resultados_usuario on resultados(usuario_id);
      alter table usuarios add column if not exists avatar text;
      alter table usuarios add column if not exists avatar_v int default 0;
      alter table resultados add column if not exists unidad text default 'pesos';
      alter table resultados alter column neto type numeric(14,2);`);
    console.log('Base de datos: Postgres');
  } else {
    try { mem = { ...mem, ...JSON.parse(fs.readFileSync(ARCHIVO, 'utf8')) }; } catch (e) { /* vacío */ }
    console.log('Base de datos: archivo local (configurá DATABASE_URL para que no se borre)');
  }
}

/* ---------- PIN ---------- */
function hashPin(pin) {
  const sal = crypto.randomBytes(16).toString('hex');
  return sal + ':' + crypto.scryptSync(String(pin), sal, 32).toString('hex');
}
function pinOk(pin, guardado) {
  const [sal, h] = String(guardado).split(':');
  if (!sal || !h) return false;
  const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(String(pin), sal, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------- usuarios ---------- */
const fila = r => r && { id: r.id, usuario: r.usuario, nombre: r.nombre, pin_hash: r.pin_hash, avatar_v: r.avatar_v || 0 };
async function crearUsuario(usuario, nombre, pin) {
  const h = hashPin(pin);
  if (pool) {
    const r = await pool.query('insert into usuarios (usuario, nombre, pin_hash) values ($1,$2,$3) on conflict (usuario) do nothing returning *', [usuario, nombre, h]);
    return fila(r.rows[0]) || null;
  }
  if (mem.usuarios.some(u => u.usuario === usuario)) return null;
  const u = { id: mem.sig++, usuario, nombre, pin_hash: h }; mem.usuarios.push(u); persistir(); return u;
}
async function usuarioPorNombre(usuario) {
  if (pool) return fila((await pool.query('select * from usuarios where usuario=$1', [usuario])).rows[0]) || null;
  return mem.usuarios.find(u => u.usuario === usuario) || null;
}
async function listarUsuarios() {
  if (pool) return (await pool.query('select id, usuario, nombre, avatar_v from usuarios order by usuario')).rows;
  return mem.usuarios.map(({ id, usuario, nombre }) => ({ id, usuario, nombre })).sort((a, b) => a.usuario.localeCompare(b.usuario));
}
async function setPin(id, pin) {
  const h = hashPin(pin);
  if (pool) { await pool.query('update usuarios set pin_hash=$1 where id=$2', [h, id]); await pool.query('delete from sesiones where usuario_id=$1', [id]); return; }
  const u = mem.usuarios.find(x => x.id === id); if (u) u.pin_hash = h;
  for (const [t, uid] of Object.entries(mem.sesiones)) if (uid === id) delete mem.sesiones[t];
  persistir();
}

/* ---------- foto de perfil (una imagen chica por usuario) ---------- */
async function setFoto(id, data) { // data: data URL o null para borrarla; devuelve la versión nueva
  if (pool) return (await pool.query('update usuarios set avatar=$1, avatar_v=coalesce(avatar_v,0)+1 where id=$2 returning avatar_v', [data, id])).rows[0]?.avatar_v || 0;
  const u = mem.usuarios.find(x => x.id === id); if (!u) return 0;
  u.avatar = data; u.avatar_v = (u.avatar_v || 0) + 1; persistir(); return u.avatar_v;
}
async function fotoDe(id) {
  if (pool) { const r = (await pool.query('select avatar, avatar_v from usuarios where id=$1', [id])).rows[0]; return r && r.avatar ? { data: r.avatar, v: r.avatar_v } : null; }
  const u = mem.usuarios.find(x => x.id === id); return u && u.avatar ? { data: u.avatar, v: u.avatar_v } : null;
}

/* ---------- sesiones (el celu queda logueado) ---------- */
async function crearSesion(usuarioId) {
  const t = crypto.randomBytes(24).toString('hex');
  if (pool) await pool.query('insert into sesiones (token, usuario_id) values ($1,$2)', [t, usuarioId]);
  else { mem.sesiones[t] = usuarioId; persistir(); }
  return t;
}
async function usuarioPorSesion(t) {
  if (!t || t.length < 20) return null;
  if (pool) return fila((await pool.query('select u.* from sesiones s join usuarios u on u.id=s.usuario_id where s.token=$1', [t])).rows[0]) || null;
  const id = mem.sesiones[t]; return mem.usuarios.find(u => u.id === id) || null;
}
async function borrarSesion(t) {
  if (pool) await pool.query('delete from sesiones where token=$1', [t]);
  else { delete mem.sesiones[t]; persistir(); }
}

/* ---------- mesas en juego (para recuperarlas si el servidor se reinicia) ---------- */
async function guardarMesas(mesas) { // { codigo: datos }
  if (pool) {
    for (const [c, d] of Object.entries(mesas))
      await pool.query('insert into mesas (codigo, datos, actualizado) values ($1,$2,now()) on conflict (codigo) do update set datos=excluded.datos, actualizado=now()', [c, d]);
    return;
  }
  Object.assign(mem.mesas, mesas); persistir();
}
async function borrarMesa(c) {
  if (pool) await pool.query('delete from mesas where codigo=$1', [c]);
  else { delete mem.mesas[c]; persistir(); }
}
async function cargarMesas(horas) {
  if (pool) {
    const r = await pool.query(`select codigo, datos from mesas where actualizado > now() - ($1 || ' hours')::interval`, [String(horas)]);
    return Object.fromEntries(r.rows.map(x => [x.codigo, x.datos]));
  }
  return { ...mem.mesas };
}

/* ---------- noches cerradas: quedan para siempre en el balance de cada uno ---------- */
async function guardarCierre(codigo, cierre) { // cierre.filas: [{usuarioId, nombre, cajas, neto}]
  if (pool) {
    const c = await pool.connect();
    try {
      await c.query('begin');
      const r = await c.query('insert into cierres (codigo, datos) values ($1,$2) returning id', [codigo, cierre]);
      for (const f of cierre.filas)
        await c.query('insert into resultados (cierre_id, usuario_id, nombre, cajas, neto, unidad) values ($1,$2,$3,$4,$5,$6)', [r.rows[0].id, f.usuarioId || null, f.nombre, f.cajas, f.neto, cierre.unidad || 'pesos']);
      await c.query('commit'); return r.rows[0].id;
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  }
  const id = mem.cierres.length + 1; mem.cierres.push({ id, codigo, cerrada: new Date().toISOString(), datos: cierre }); persistir(); return id;
}

/* ---------- perfil y ranking ---------- */
// Historial de un usuario, de la noche más vieja a la más nueva, con lo que pagó o cobró cada noche
async function historial(usuarioId) {
  if (pool) {
    const r = await pool.query(`select r.neto, r.unidad, r.cajas, r.nombre, c.codigo, c.cerrada, c.datos->'pagos' as pagos
      from resultados r join cierres c on c.id = r.cierre_id where r.usuario_id = $1 order by c.cerrada asc limit 500`, [usuarioId]);
    return r.rows.map(x => ({ neto: Number(x.neto), unidad: x.unidad || 'pesos', cajas: x.cajas, nombre: x.nombre, codigo: x.codigo, fecha: new Date(x.cerrada).getTime(), pagos: x.pagos || [] }));
  }
  const out = [];
  for (const c of mem.cierres) for (const f of c.datos.filas) if (f.usuarioId === usuarioId)
    out.push({ neto: f.neto, unidad: c.datos.unidad || 'pesos', cajas: f.cajas, nombre: f.nombre, codigo: c.codigo, fecha: new Date(c.cerrada).getTime(), pagos: c.datos.pagos || [] });
  return out;
}
const esPesos = u => ['pesos', 'peso', '$', 'ars'].includes(String(u || 'pesos').trim().toLowerCase());
async function ranking() {
  if (pool) {
    // el ranking suma plata: solo cuentan las noches que se jugaron en pesos
    const r = await pool.query(`select u.id, u.avatar_v, u.usuario, u.nombre, count(r.id)::int as noches, coalesce(sum(r.neto),0)::float8 as total,
      (count(*) filter (where r.neto > 0))::int as ganadas
      from usuarios u join resultados r on r.usuario_id = u.id
      where lower(trim(coalesce(r.unidad,'pesos'))) in ('pesos','peso','$','ars') group by u.id order by total desc, noches desc`);
    return r.rows;
  }
  const t = {};
  for (const c of mem.cierres) if (esPesos(c.datos.unidad)) for (const f of c.datos.filas) if (f.usuarioId) {
    const u = mem.usuarios.find(x => x.id === f.usuarioId); if (!u) continue;
    const e = t[u.id] || (t[u.id] = { id: u.id, avatar_v: u.avatar && u.avatar_v || 0, usuario: u.usuario, nombre: u.nombre, noches: 0, total: 0, ganadas: 0 });
    e.noches++; e.total += f.neto; if (f.neto > 0) e.ganadas++;
  }
  return Object.values(t).sort((a, b) => b.total - a.total || b.noches - a.noches);
}

async function actualizarCierre(id, datos) {
  if (pool) { await pool.query('update cierres set datos=$1 where id=$2', [datos, id]); return; }
  const c = mem.cierres.find(x => x.id === id); if (c) { c.datos = datos; persistir(); }
}

module.exports = { esPesos, setFoto, fotoDe, actualizarCierre, historial, ranking, guardarCierre, init, pinOk, crearUsuario, usuarioPorNombre, listarUsuarios, setPin, crearSesion, usuarioPorSesion, borrarSesion, guardarMesas, borrarMesa, cargarMesas, get usaPostgres() { return !!pool; } };
