// Guardado permanente: cuentas, sesiones y mesas en juego.
// Con DATABASE_URL (Neon) usa Postgres; sin eso, un archivo local (se borra si el servidor se reinicia).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const URL = process.env.DATABASE_URL || '';
let pool = null;

/* ---------- archivo local (para probar o mientras no hay Neon) ---------- */
const ARCHIVO = path.join(__dirname, 'datos.json');
// grupos de la página: públicos, sin dueño, con fichas que no valen plata
// grupos públicos (los "De Pokerhood" y los que cualquiera podía encontrar): apagados. Para prenderlos: GRUPOS_PUBLICOS=1 en Render.
// Apagados no se borra nada: todos los grupos pasan a funcionar como privados y los de la página no se muestran
const PUBLICOS = process.env.GRUPOS_PUBLICOS === '1';
const OFICIALES = !PUBLICOS ? [] : [
  { codigo: 'PHINIC', nombre: 'Pokerhood · Principiantes', color: 'verde', descripcion: 'Para aprender jugando, sin apuro.',
    reglas: { caja: 5000, sb: 50, bb: 100, subida: 'manual', umbral: 1000, maxCajas: 0, tiempo: 60, maxJug: 9, entrada: 'libre' } },
  { codigo: 'PHRAPI', nombre: 'Pokerhood · Mesas rápidas', color: 'azul', descripcion: 'Partidas cortas: 30 segundos por jugada.',
    reglas: { caja: 3000, sb: 100, bb: 200, subida: 'tiempo', cadaMin: 10, umbral: 500, maxCajas: 0, tiempo: 30, maxJug: 9, entrada: 'libre' } },
  { codigo: 'PHLARG', nombre: 'Pokerhood · Noche larga', color: 'bordo', descripcion: 'Partidas largas, para quedarse hasta tarde.',
    reglas: { caja: 10000, sb: 50, bb: 100, subida: 'tiempo', cadaMin: 45, umbral: 2000, maxCajas: 3, tiempo: 0, maxJug: 9, entrada: 'libre' } },
  { codigo: 'PHTORN', nombre: 'Pokerhood · Torneos', color: 'negro', descripcion: 'Arrancan todos iguales y juegan hasta que queda uno.',
    reglas: { caja: 5000, sb: 100, bb: 200, subida: 'tiempo', cadaMin: 20, umbral: 1000, maxCajas: 0, tiempo: 30, maxJug: 9, entrada: 'libre' } },
];
let mem = { usuarios: [], sesiones: {}, mesas: {}, cierres: [], grupos: [], miembros: [], solicitudes: [], resets: [], sig: 1, sigG: 1 };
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
      alter table resultados alter column neto type numeric(14,2);
      -- grupos de amigos: cada uno con su valor de ficha, su ranking y su historial
      create table if not exists grupos (
        id serial primary key,
        nombre text not null,
        codigo text unique not null,
        creador int references usuarios(id) on delete set null,
        eqf numeric(14,2) not null default 1,
        eqv numeric(14,2) not null default 1,
        unidad text not null default 'pesos',
        reglas jsonb,
        creado timestamptz default now()
      );
      create table if not exists grupo_miembros (
        grupo_id int references grupos(id) on delete cascade,
        usuario_id int references usuarios(id) on delete cascade,
        rol text not null default 'miembro',
        unido timestamptz default now(),
        primary key (grupo_id, usuario_id)
      );
      create index if not exists miembros_usuario on grupo_miembros(usuario_id);
      -- pedidos para entrar a un grupo privado: el creador (o un admin) los acepta
      create table if not exists ajustes (clave text primary key, valor text not null);
      create table if not exists grupo_solicitudes (
        grupo_id int references grupos(id) on delete cascade,
        usuario_id int references usuarios(id) on delete cascade,
        creado timestamptz default now(),
        primary key (grupo_id, usuario_id)
      );
      create index if not exists solicitudes_usuario on grupo_solicitudes(usuario_id);
      alter table cierres add column if not exists grupo_id int references grupos(id) on delete set null;
      -- modo abierto: fichas de juego (sin valor), rating y login con Google
      alter table usuarios add column if not exists fichas bigint not null default 10000;
      alter table usuarios add column if not exists recarga timestamptz;
      alter table usuarios add column if not exists rating int not null default 1000;
      alter table usuarios add column if not exists manos int not null default 0;
      alter table usuarios add column if not exists email text;
      alter table usuarios add column if not exists google_sub text unique;
      create table if not exists claves_reset (
        hash text primary key,
        usuario_id int references usuarios(id) on delete cascade,
        vence timestamptz not null
      );
      -- grupos públicos (aparecen en el buscador) o privados (solo con invitación)
      alter table grupos add column if not exists publico boolean not null default false;
      alter table grupos add column if not exists descripcion text;
      alter table grupos add column if not exists color text;
      alter table grupos add column if not exists foto_v int not null default 0;
      alter table grupos add column if not exists oficial boolean not null default false;
      alter table grupo_miembros add column if not exists titulo text;
      -- la foto del grupo va aparte: así las listas de grupos no la arrastran
      -- torneos programados: la gente se anota antes y el día que toca se arranca la mesa
      create table if not exists torneos_prog (
        id serial primary key,
        grupo_id int not null references grupos(id) on delete cascade,
        creador int,
        cuando bigint not null,
        reglas jsonb not null,
        anotados jsonb not null default '[]',
        sala text,
        estado text not null default 'abierto',
        creado bigint
      );
      create table if not exists grupo_fotos (
        grupo_id int primary key references grupos(id) on delete cascade,
        data text not null
      );
      -- rangos: el creador pasa a ser el dueño del grupo
      update grupo_miembros m set rol='dueno' from grupos g where g.id=m.grupo_id and g.creador=m.usuario_id and m.rol='admin'
        and not exists (select 1 from grupo_miembros x where x.grupo_id=m.grupo_id and x.rol='dueno');
      -- online: se arranca con 20.000 fichas de juego
      alter table usuarios alter column fichas set default 20000;
      update usuarios set fichas = 20000 where manos = 0 and fichas = 10000;`);
    try { await pool.query('create unique index if not exists usuarios_email on usuarios (lower(email)) where email is not null'); } catch (e) { console.error('índice de mails:', e.message); }
    for (const o of OFICIALES) await pool.query(`insert into grupos (nombre, codigo, creador, eqf, eqv, unidad, publico, oficial, descripcion, color, reglas)
      values ($1,$2,null,1,0,'fichas',true,true,$3,$4,$5) on conflict (codigo) do update set descripcion=excluded.descripcion where grupos.oficial`, [o.nombre, o.codigo, o.descripcion, o.color, o.reglas]);
    console.log('Base de datos: Postgres');
  } else {
    try { mem = { ...mem, ...JSON.parse(fs.readFileSync(ARCHIVO, 'utf8')) }; } catch (e) { /* vacío */ }
    for (const o of OFICIALES) if (!mem.grupos.some(g => g.codigo === o.codigo))
      mem.grupos.push({ id: mem.sigG++, nombre: o.nombre, codigo: o.codigo, creador: null, eqF: 1, eqV: 0, unidad: 'fichas', reglas: o.reglas, publico: true, oficial: true, descripcion: o.descripcion, color: o.color, creado: Date.now() });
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
const fila = r => r && { id: r.id, usuario: r.usuario, nombre: r.nombre, pin_hash: r.pin_hash, avatar_v: r.avatar_v || 0,
  email: r.email || null, fichas: Number(r.fichas ?? 20000), recarga: r.recarga ? new Date(r.recarga).getTime() : 0, rating: r.rating ?? 1000, manos: r.manos || 0, google: !!r.google_sub };
async function crearUsuario(usuario, nombre, pin, email = null) {
  const h = hashPin(pin);
  if (pool) {
    const r = await pool.query('insert into usuarios (usuario, nombre, pin_hash, email) values ($1,$2,$3,$4) on conflict do nothing returning *', [usuario, nombre, h, email]);
    return fila(r.rows[0]) || null;
  }
  if (mem.usuarios.some(u => u.usuario === usuario || (email && u.email && u.email.toLowerCase() === email))) return null;
  const u = { id: mem.sig++, usuario, nombre, pin_hash: h, email }; mem.usuarios.push(u); persistir(); return u;
}
async function usuarioPorEmail(email) {
  if (!email) return null;
  if (pool) return fila((await pool.query('select * from usuarios where lower(email)=lower($1)', [email])).rows[0]) || null;
  return mem.usuarios.find(u => u.email && u.email.toLowerCase() === email.toLowerCase()) || null;
}
async function setEmail(id, email) { // devuelve false si ya lo usa otra cuenta
  if (pool) { try { await pool.query('update usuarios set email=$2 where id=$1', [id, email]); return true; } catch (e) { if (e.code === '23505') return false; throw e; } }
  if (mem.usuarios.some(u => u.id !== id && u.email && u.email.toLowerCase() === email)) return false;
  const u = mem.usuarios.find(x => x.id === id); if (u) { u.email = email; persistir(); } return true;
}
/* ---------- "me olvidé la contraseña": link de un solo uso que vence en 1 hora ---------- */
const hashTok = t => crypto.createHash('sha256').update(String(t)).digest('hex');
async function crearReset(uid) {
  const t = crypto.randomBytes(32).toString('base64url'), h = hashTok(t), vence = new Date(Date.now() + 60 * 60 * 1000);
  if (pool) { await pool.query('delete from claves_reset where usuario_id=$1 or vence < now()', [uid]); await pool.query('insert into claves_reset (hash, usuario_id, vence) values ($1,$2,$3)', [h, uid, vence]); }
  else { mem.resets = mem.resets.filter(r => r.uid !== uid && r.vence > Date.now()); mem.resets.push({ h, uid, vence: vence.getTime() }); persistir(); }
  return t;
}
async function usarReset(t, gastar) { // devuelve el id del usuario si el link sirve; con gastar=true lo borra
  if (!t || String(t).length < 20) return null; const h = hashTok(t);
  if (pool) {
    const r = (await pool.query('select usuario_id from claves_reset where hash=$1 and vence > now()', [h])).rows[0]; if (!r) return null;
    if (gastar) await pool.query('delete from claves_reset where usuario_id=$1', [r.usuario_id]); return r.usuario_id;
  }
  const r = mem.resets.find(x => x.h === h && x.vence > Date.now()); if (!r) return null;
  if (gastar) { mem.resets = mem.resets.filter(x => x.uid !== r.uid); persistir(); } return r.uid;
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
// borra la cuenta y lo que cuelga de ella (sesiones, grupos, foto, mail). En las partidas ya jugadas queda solo el nombre que se usó
async function borrarUsuario(id) {
  if (pool) { await pool.query('update grupos set creador=null where creador=$1', [id]); await pool.query('delete from usuarios where id=$1', [id]); return; }
  mem.usuarios = mem.usuarios.filter(u => u.id !== id); mem.miembros = mem.miembros.filter(m => m.usuario_id !== id);
  if (mem.solicitudes) mem.solicitudes = mem.solicitudes.filter(x => x.usuario_id !== id);
  for (const [t, uid] of Object.entries(mem.sesiones)) if (uid === id) delete mem.sesiones[t];
  persistir();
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
    // las que se guardaron para otro día aguantan 30 días
    const r = await pool.query(`select codigo, datos from mesas where actualizado > now() - ($1 || ' hours')::interval
      or (coalesce((datos->'s'->>'guardada')::bigint, 0) > 0 and actualizado > now() - interval '30 days')`, [String(horas)]);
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
      const r = await c.query('insert into cierres (codigo, datos, grupo_id) values ($1,$2,$3) returning id', [codigo, cierre, cierre.grupoId || null]);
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


/* ---------- grupos ---------- */
const LETRAS_G = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const codigoGrupo = () => { let c = ''; for (let i = 0; i < 6; i++) c += LETRAS_G[crypto.randomInt(LETRAS_G.length)]; return c; };
const filaG = g => g && { id: g.id, nombre: g.nombre, codigo: g.codigo, creador: g.creador, eqF: Number(g.eqf ?? g.eqF), eqV: Number(g.eqv ?? g.eqV), unidad: g.unidad, reglas: g.reglas || null, publico: PUBLICOS && !!g.publico,
  descripcion: g.descripcion || '', color: g.color || 'verde', oficial: !!g.oficial, fotoV: g.foto_v ?? g.fotoV ?? 0 };
async function crearGrupo(nombre, uid, eq, publico = false) {
  for (let i = 0; i < 5; i++) {
    const codigo = codigoGrupo();
    if (pool) {
      const r = await pool.query('insert into grupos (nombre, codigo, creador, eqf, eqv, unidad, publico) values ($1,$2,$3,$4,$5,$6,$7) on conflict (codigo) do nothing returning *', [nombre, codigo, uid, eq.f, eq.v, eq.u, !!publico]);
      if (!r.rows[0]) continue;
      await pool.query("insert into grupo_miembros (grupo_id, usuario_id, rol) values ($1,$2,'dueno')", [r.rows[0].id, uid]);
      return filaG(r.rows[0]);
    }
    if (mem.grupos.some(g => g.codigo === codigo)) continue;
    const g = { id: mem.sigG++, nombre, codigo, creador: uid, eqF: eq.f, eqV: eq.v, unidad: eq.u, reglas: null, publico: !!publico, creado: Date.now() };
    mem.grupos.push(g); mem.miembros.push({ grupo_id: g.id, usuario_id: uid, rol: 'dueno', unido: Date.now() }); persistir(); return filaG(g);
  }
  throw new Error('sin código');
}
async function grupoPor(campo, valor, todos = false) { // campo: 'id' | 'codigo' · todos: también los de la página cuando están apagados (para terminar una mesa empezada)
  const g = filaG(pool ? (await pool.query(`select * from grupos where ${campo === 'id' ? 'id' : 'codigo'}=$1`, [valor])).rows[0] : mem.grupos.find(x => x[campo] === valor));
  return g && (PUBLICOS || todos || !g.oficial) ? g : null;
}
async function misGrupos(uid) {
  if (pool) return (await pool.query(`select g.*, m.rol, (select count(*)::int from grupo_miembros x where x.grupo_id=g.id) as miembros
    from grupos g join grupo_miembros m on m.grupo_id=g.id where m.usuario_id=$1 order by m.unido`, [uid])).rows.map(g => ({ ...filaG(g), rol: g.rol, miembros: g.miembros }));
  return mem.miembros.filter(m => m.usuario_id === uid).map(m => { const g = mem.grupos.find(x => x.id === m.grupo_id); return g && { ...filaG(g), rol: m.rol, miembros: mem.miembros.filter(x => x.grupo_id === g.id).length }; }).filter(Boolean);
}
async function miembros(gid) {
  const orden = { dueno: 0, admin: 1, miembro: 2 };
  if (pool) return (await pool.query(`select u.id, u.usuario, u.nombre, u.avatar_v, m.rol, m.titulo from grupo_miembros m join usuarios u on u.id=m.usuario_id where m.grupo_id=$1
    order by case m.rol when 'dueno' then 0 when 'admin' then 1 else 2 end, m.unido`, [gid])).rows;
  return mem.miembros.filter(m => m.grupo_id === gid).map(m => { const u = mem.usuarios.find(x => x.id === m.usuario_id); return u && { id: u.id, usuario: u.usuario, nombre: u.nombre, avatar_v: u.avatar && u.avatar_v || 0, rol: m.rol, titulo: m.titulo || null }; })
    .filter(Boolean).sort((a, b) => (orden[a.rol] ?? 2) - (orden[b.rol] ?? 2));
}
async function rolEn(gid, uid) {
  if (!gid || !uid) return null;
  if (pool) return (await pool.query('select rol from grupo_miembros where grupo_id=$1 and usuario_id=$2', [gid, uid])).rows[0]?.rol || null;
  return mem.miembros.find(m => m.grupo_id === gid && m.usuario_id === uid)?.rol || null;
}
async function unirseGrupo(gid, uid) {
  if (pool) { await pool.query('insert into grupo_miembros (grupo_id, usuario_id) values ($1,$2) on conflict do nothing', [gid, uid]); await pool.query('delete from grupo_solicitudes where grupo_id=$1 and usuario_id=$2', [gid, uid]); return; }
  if (!mem.miembros.some(m => m.grupo_id === gid && m.usuario_id === uid)) { mem.miembros.push({ grupo_id: gid, usuario_id: uid, rol: 'miembro', unido: Date.now() }); persistir(); }
}
async function pedirGrupo(gid, uid) {
  if (pool) { await pool.query('insert into grupo_solicitudes (grupo_id, usuario_id) values ($1,$2) on conflict do nothing', [gid, uid]); return; }
  if (!mem.solicitudes.some(x => x.grupo_id === gid && x.usuario_id === uid)) { mem.solicitudes.push({ grupo_id: gid, usuario_id: uid, creado: Date.now() }); persistir(); }
}
async function borrarSolicitud(gid, uid) {
  if (pool) { await pool.query('delete from grupo_solicitudes where grupo_id=$1 and usuario_id=$2', [gid, uid]); return; }
  mem.solicitudes = mem.solicitudes.filter(x => !(x.grupo_id === gid && x.usuario_id === uid)); persistir();
}
async function solicitudesDe(gid) {
  if (pool) return (await pool.query(`select u.id, u.usuario, u.nombre, u.avatar_v, s.creado from grupo_solicitudes s join usuarios u on u.id=s.usuario_id where s.grupo_id=$1 order by s.creado`, [gid])).rows;
  return mem.solicitudes.filter(x => x.grupo_id === gid).map(x => { const u = mem.usuarios.find(y => y.id === x.usuario_id); return u && { id: u.id, usuario: u.usuario, nombre: u.nombre, avatar_v: u.avatar && u.avatar_v || 0, creado: x.creado }; }).filter(Boolean);
}
async function misSolicitudes(uid) {
  if (pool) return (await pool.query('select grupo_id from grupo_solicitudes where usuario_id=$1', [uid])).rows.map(r => r.grupo_id);
  return mem.solicitudes.filter(x => x.usuario_id === uid).map(x => x.grupo_id);
}
// cuántos pedidos esperan en cada grupo donde el usuario es admin
async function pedidosPendientes(uid) {
  if (pool) return (await pool.query(`select s.grupo_id, count(*)::int n from grupo_solicitudes s join grupo_miembros m on m.grupo_id=s.grupo_id and m.usuario_id=$1 and m.rol in ('admin','dueno') group by s.grupo_id`, [uid])).rows;
  const adm = new Set(mem.miembros.filter(m => m.usuario_id === uid && (m.rol === 'admin' || m.rol === 'dueno')).map(m => m.grupo_id)), c = {};
  mem.solicitudes.forEach(x => { if (adm.has(x.grupo_id)) c[x.grupo_id] = (c[x.grupo_id] || 0) + 1; });
  return Object.entries(c).map(([g, n]) => ({ grupo_id: +g, n }));
}
async function salirGrupo(gid, uid) {
  if (pool) { await pool.query('delete from grupo_miembros where grupo_id=$1 and usuario_id=$2', [gid, uid]); return; }
  mem.miembros = mem.miembros.filter(m => !(m.grupo_id === gid && m.usuario_id === uid)); persistir();
}
async function setRol(gid, uid, rol) {
  if (pool) { await pool.query('update grupo_miembros set rol=$3 where grupo_id=$1 and usuario_id=$2', [gid, uid, rol]); return; }
  const m = mem.miembros.find(x => x.grupo_id === gid && x.usuario_id === uid); if (m) { m.rol = rol; persistir(); }
}
async function setFotoGrupo(gid, data) { // devuelve la versión nueva (0 = sin foto)
  if (pool) {
    if (data) await pool.query('insert into grupo_fotos (grupo_id, data) values ($1,$2) on conflict (grupo_id) do update set data=$2', [gid, data]);
    else await pool.query('delete from grupo_fotos where grupo_id=$1', [gid]);
    return (await pool.query(`update grupos set foto_v=${data ? 'foto_v+1' : '0'} where id=$1 returning foto_v`, [gid])).rows[0]?.foto_v || 0;
  }
  const g = mem.grupos.find(x => x.id === gid); if (!g) return 0;
  g.foto = data || null; g.foto_v = data ? (g.foto_v || 0) + 1 : 0; persistir(); return g.foto_v;
}
async function fotoGrupo(gid) {
  if (pool) { const r = (await pool.query('select f.data, g.foto_v from grupo_fotos f join grupos g on g.id=f.grupo_id where f.grupo_id=$1', [gid])).rows[0]; return r ? { data: r.data, v: r.foto_v } : null; }
  const g = mem.grupos.find(x => x.id === gid); return g && g.foto ? { data: g.foto, v: g.foto_v } : null;
}
async function setTitulo(gid, uid, titulo) {
  if (pool) { await pool.query('update grupo_miembros set titulo=$3 where grupo_id=$1 and usuario_id=$2', [gid, uid, titulo || null]); return; }
  const m = mem.miembros.find(x => x.grupo_id === gid && x.usuario_id === uid); if (m) { m.titulo = titulo || null; persistir(); }
}
/* ---------- torneos programados ---------- */
const filaT = t => t && { id: t.id, grupoId: t.grupo_id, creador: t.creador, cuando: Number(t.cuando), reglas: t.reglas, anotados: t.anotados || [], sala: t.sala || null, estado: t.estado };
async function crearTorneoProg(gid, uid, cuando, reglas) {
  if (pool) return filaT((await pool.query('insert into torneos_prog (grupo_id, creador, cuando, reglas, anotados, creado) values ($1,$2,$3,$4,$5,$6) returning *', [gid, uid, cuando, reglas, JSON.stringify([uid]), Date.now()])).rows[0]);
  mem.torneos = mem.torneos || []; mem.sigT = (mem.sigT || 0) + 1;
  const t = { id: mem.sigT, grupo_id: gid, creador: uid, cuando, reglas, anotados: [uid], sala: null, estado: 'abierto', creado: Date.now() };
  mem.torneos.push(t); persistir(); return filaT(t);
}
async function torneosGrupo(gid) {
  if (pool) return (await pool.query("select * from torneos_prog where grupo_id=$1 and estado in ('abierto','jugando') order by cuando", [gid])).rows.map(filaT);
  return (mem.torneos || []).filter(t => t.grupo_id === gid && ['abierto', 'jugando'].includes(t.estado)).sort((a, b) => a.cuando - b.cuando).map(filaT);
}
async function torneoProg(id) {
  if (pool) return filaT((await pool.query('select * from torneos_prog where id=$1', [id])).rows[0]);
  return filaT((mem.torneos || []).find(t => t.id === id));
}
async function anotarTorneo(id, uid, si) { // devuelve la lista nueva
  if (pool) {
    const q = si ? "update torneos_prog set anotados = case when anotados @> $2::jsonb then anotados else anotados || $2::jsonb end where id=$1 returning anotados"
                 : "update torneos_prog set anotados = coalesce((select jsonb_agg(x) from jsonb_array_elements(anotados) x where x <> $2::jsonb->0), '[]'::jsonb) where id=$1 returning anotados";
    return ((await pool.query(q, [id, JSON.stringify([uid])])).rows[0] || {}).anotados || [];
  }
  const t = (mem.torneos || []).find(x => x.id === id); if (!t) return [];
  t.anotados = si ? [...new Set([...t.anotados, uid])] : t.anotados.filter(x => x !== uid); persistir(); return t.anotados;
}
async function setTorneoProg(id, c) { // c: {estado?, sala?}
  if (pool) { await pool.query('update torneos_prog set estado=coalesce($2,estado), sala=coalesce($3,sala) where id=$1', [id, c.estado || null, c.sala || null]); return; }
  const t = (mem.torneos || []).find(x => x.id === id); if (t) { if (c.estado) t.estado = c.estado; if (c.sala) t.sala = c.sala; persistir(); }
}
async function editarGrupo(gid, c) { // c: {nombre?, eq?, reglas?, codigo?}
  if (pool) {
    if (c.nombre) await pool.query('update grupos set nombre=$2 where id=$1', [gid, c.nombre]);
    if (c.eq) await pool.query('update grupos set eqf=$2, eqv=$3, unidad=$4 where id=$1', [gid, c.eq.f, c.eq.v, c.eq.u]);
    if (c.reglas) await pool.query('update grupos set reglas=$2 where id=$1', [gid, c.reglas]);
    if (c.codigo) await pool.query('update grupos set codigo=$2 where id=$1', [gid, c.codigo]);
    if (c.publico !== undefined && c.publico !== null) await pool.query('update grupos set publico=$2 where id=$1', [gid, !!c.publico]);
    if (c.descripcion !== undefined && c.descripcion !== null) await pool.query('update grupos set descripcion=$2 where id=$1', [gid, c.descripcion]);
    if (c.color) await pool.query('update grupos set color=$2 where id=$1', [gid, c.color]);
    return;
  }
  const g = mem.grupos.find(x => x.id === gid); if (!g) return;
  if (c.descripcion !== undefined && c.descripcion !== null) g.descripcion = c.descripcion; if (c.color) g.color = c.color;
  if (c.nombre) g.nombre = c.nombre; if (c.eq) { g.eqF = c.eq.f; g.eqV = c.eq.v; g.unidad = c.eq.u; } if (c.reglas) g.reglas = c.reglas; if (c.codigo) g.codigo = c.codigo; if (c.publico !== undefined && c.publico !== null) g.publico = !!c.publico; persistir();
}
// buscador de grupos públicos: los que tienen más gente, primero
async function buscarGrupos(q, n = 40) {
  const t = String(q || '').trim().toLowerCase().replace(/[%_\\]/g, '');
  if (!PUBLICOS && t.length < 3) return []; // sin grupos públicos solo se busca por nombre
  if (pool) return (await pool.query(`select g.*, (select count(*)::int from grupo_miembros m where m.grupo_id=g.id) as miembros
    from grupos g where ((g.publico and $1 = '') or ($1 <> '' and lower(g.nombre) like '%' || $1 || '%')) and ($3 or not g.oficial) order by g.oficial desc, case when g.oficial then g.id end, miembros desc, g.creado desc limit $2`, [t, n, PUBLICOS])).rows.map(g => ({ ...filaG(g), miembros: g.miembros }));
  return mem.grupos.filter(g => (PUBLICOS || !g.oficial) && (t ? g.nombre.toLowerCase().includes(t) : g.publico))
    .map(g => ({ ...filaG(g), miembros: mem.miembros.filter(m => m.grupo_id === g.id).length })).sort((a, b) => (b.oficial - a.oficial) || (a.oficial ? a.id - b.id : b.miembros - a.miembros)).slice(0, n);
}
// tareas cada tanto: el primero que la toma la hace, aunque haya dos servidores prendidos a la vez. Devuelve el valor anterior, o false si no toca
async function tomarTurno(clave, cadaMs) {
  const ya = Date.now();
  if (!pool) { mem.ajustes = mem.ajustes || {}; const v = mem.ajustes[clave] || '0'; if (ya - Number(v) < cadaMs) return false; mem.ajustes[clave] = String(ya); persistir(); return v; }
  await pool.query("insert into ajustes (clave, valor) values ($1,'0') on conflict do nothing", [clave]);
  const v = (await pool.query('select valor from ajustes where clave=$1', [clave])).rows[0].valor; if (ya - Number(v) < cadaMs) return false;
  return (await pool.query('update ajustes set valor=$2 where clave=$1 and valor=$3', [clave, String(ya), v])).rowCount ? v : false;
}
async function fijarAjuste(clave, valor) { if (pool) await pool.query('update ajustes set valor=$2 where clave=$1', [clave, valor]); else { mem.ajustes[clave] = valor; persistir(); } }
async function resumenPagina() {
  if (!pool) return { cuentas: mem.usuarios.length, grupos: mem.grupos.filter(g => !g.oficial).length, partidas: mem.cierres.length, mes: 0 };
  return (await pool.query(`select (select count(*)::int from usuarios) as cuentas, (select count(*)::int from grupos where not oficial) as grupos,
    (select count(*)::int from cierres) as partidas, (select count(*)::int from cierres where cerrada > now() - interval '30 days') as mes`)).rows[0];
}
async function borrarGrupo(gid) {
  if (pool) { await pool.query('delete from grupos where id=$1', [gid]); return; }
  mem.grupos = mem.grupos.filter(g => g.id !== gid); mem.miembros = mem.miembros.filter(m => m.grupo_id !== gid); persistir();
}
// ranking del grupo: suma lo de las noches del grupo jugadas en su unidad actual
async function rankingGrupo(gid, unidad) {
  if (pool) return (await pool.query(`select u.id, u.avatar_v, u.usuario, u.nombre, count(r.id)::int as noches, coalesce(sum(r.neto),0)::float8 as total,
      (count(*) filter (where r.neto > 0))::int as ganadas
      from resultados r join cierres c on c.id=r.cierre_id join usuarios u on u.id=r.usuario_id
      where c.grupo_id=$1 and lower(coalesce(r.unidad,'pesos'))=lower($2) group by u.id order by total desc, noches desc`, [gid, unidad])).rows;
  const t = {};
  for (const c of mem.cierres) if (c.datos.grupoId === gid && String(c.datos.unidad || 'pesos').toLowerCase() === String(unidad).toLowerCase()) for (const f of c.datos.filas) if (f.usuarioId) {
    const u = mem.usuarios.find(x => x.id === f.usuarioId); if (!u) continue;
    const e = t[u.id] || (t[u.id] = { id: u.id, avatar_v: u.avatar && u.avatar_v || 0, usuario: u.usuario, nombre: u.nombre, noches: 0, total: 0, ganadas: 0 });
    e.noches++; e.total += f.neto; if (f.neto > 0) e.ganadas++;
  }
  return Object.values(t).sort((a, b) => b.total - a.total || b.noches - a.noches);
}
async function nochesGrupo(gid, n = 20) {
  if (pool) return (await pool.query(`select id, codigo, cerrada, datos from cierres where grupo_id=$1 order by cerrada desc limit $2`, [gid, n])).rows
    .map(c => ({ id: c.id, codigo: c.codigo, fecha: new Date(c.cerrada).getTime(), datos: c.datos }));
  return mem.cierres.filter(c => c.datos.grupoId === gid).slice(-n).reverse().map(c => ({ id: c.id, codigo: c.codigo, fecha: new Date(c.cerrada).getTime(), datos: c.datos }));
}

/* ---------- modo abierto: fichas de juego (no valen nada) y rating ---------- */
// suma o resta fichas del saldo; nunca deja el saldo en negativo. Devuelve el saldo nuevo o null si no alcanza.
async function moverFichas(uid, delta) {
  delta = Math.round(delta);
  if (pool) { const r = await pool.query('update usuarios set fichas=fichas+$2 where id=$1 and fichas+$2 >= 0 returning fichas', [uid, delta]); return r.rows[0] ? Number(r.rows[0].fichas) : null; }
  const u = mem.usuarios.find(x => x.id === uid); if (!u) return null;
  const f = (u.fichas ?? 20000) + delta; if (f < 0) return null; u.fichas = f; persistir(); return f;
}
// recarga gratis: si te quedan menos de 2.000, cada 12 horas volvés a 10.000
const RECARGA = { hasta: 10000, menosDe: 2000, cadaMs: 12 * 3600 * 1000 };
async function recargar(uid) {
  if (pool) {
    const r = await pool.query(`update usuarios set fichas=$2, recarga=now() where id=$1 and fichas < $3 and (recarga is null or recarga < now() - ($4 || ' milliseconds')::interval) returning fichas`,
      [uid, RECARGA.hasta, RECARGA.menosDe, String(RECARGA.cadaMs)]);
    return r.rows[0] ? Number(r.rows[0].fichas) : null;
  }
  const u = mem.usuarios.find(x => x.id === uid); if (!u) return null;
  if ((u.fichas ?? 20000) >= RECARGA.menosDe || (u.recarga && Date.now() - u.recarga < RECARGA.cadaMs)) return null;
  u.fichas = RECARGA.hasta; u.recarga = Date.now(); persistir(); return u.fichas;
}
async function saldo(uid) {
  if (pool) { const r = (await pool.query('select fichas, recarga from usuarios where id=$1', [uid])).rows[0]; return r ? { fichas: Number(r.fichas), recarga: r.recarga ? new Date(r.recarga).getTime() : 0 } : null; }
  const u = mem.usuarios.find(x => x.id === uid); return u ? { fichas: u.fichas ?? 20000, recarga: u.recarga || 0 } : null;
}
async function sumarRating(uid, delta) {
  if (pool) { await pool.query('update usuarios set rating=greatest(100, rating+$2), manos=manos+1 where id=$1', [uid, Math.round(delta)]); return; }
  const u = mem.usuarios.find(x => x.id === uid); if (u) { u.rating = Math.max(100, (u.rating ?? 1000) + Math.round(delta)); u.manos = (u.manos || 0) + 1; persistir(); }
}
async function rankingAbierto(n = 50) {
  if (pool) return (await pool.query('select id, usuario, nombre, avatar_v, rating, manos, fichas from usuarios where manos > 0 order by rating desc, manos desc limit $1', [n])).rows.map(r => ({ ...r, fichas: Number(r.fichas) }));
  return mem.usuarios.filter(u => u.manos).sort((a, b) => (b.rating ?? 1000) - (a.rating ?? 1000)).slice(0, n)
    .map(u => ({ id: u.id, usuario: u.usuario, nombre: u.nombre, avatar_v: u.avatar && u.avatar_v || 0, rating: u.rating ?? 1000, manos: u.manos, fichas: u.fichas ?? 20000 }));
}

/* ---------- login con Google (solo si está configurado) ---------- */
async function usuarioGoogle(sub, email, nombre) {
  if (pool) {
    const ya = (await pool.query('select * from usuarios where google_sub=$1', [sub])).rows[0]; if (ya) return fila(ya);
  } else { const ya = mem.usuarios.find(u => u.google_sub === sub); if (ya) return ya; }
  const mismo = await usuarioPorEmail(email);
  if (mismo) {
    if (pool) return fila((await pool.query('update usuarios set google_sub=$2 where id=$1 returning *', [mismo.id, sub])).rows[0]);
    const u = mem.usuarios.find(x => x.id === mismo.id); u.google_sub = sub; persistir(); return u;
  }
  const base = String(email || nombre || 'jugador').split('@')[0].toLowerCase().replace(/[^a-z0-9_.]/g, '').slice(0, 12) || 'jugador';
  for (let i = 0; i < 20; i++) {
    const usuario = i ? (base + crypto.randomInt(10, 9999)).slice(0, 16) : base.padEnd(3, '0');
    const h = hashPin(crypto.randomBytes(16).toString('hex')); // contraseña al azar: entra solo con Google
    if (pool) {
      const r = await pool.query('insert into usuarios (usuario, nombre, pin_hash, email, google_sub) values ($1,$2,$3,$4,$5) on conflict do nothing returning *', [usuario, String(nombre || usuario).slice(0, 16), h, email, sub]);
      if (r.rows[0]) return fila(r.rows[0]);
    } else if (!mem.usuarios.some(u => u.usuario === usuario)) {
      const u = { id: mem.sig++, usuario, nombre: String(nombre || usuario).slice(0, 16), pin_hash: h, email, google_sub: sub }; mem.usuarios.push(u); persistir(); return u;
    }
  }
  return null;
}
async function setNombre(id, usuario, nombre) {
  if (pool) { await pool.query('update usuarios set usuario=$2, nombre=$3 where id=$1', [id, usuario, nombre]); return; }
  if (mem.usuarios.some(u => u.usuario === usuario && u.id !== id)) throw new Error('repetido');
  const u = mem.usuarios.find(x => x.id === id); if (u) { u.usuario = usuario; u.nombre = nombre; persistir(); }
}
async function existeGoogle(sub, email) {
  if (email && await usuarioPorEmail(email)) return true;
  if (pool) return !!(await pool.query('select 1 from usuarios where google_sub=$1', [sub])).rows[0];
  return mem.usuarios.some(u => u.google_sub === sub);
}

async function actualizarCierre(id, datos) {
  if (pool) { await pool.query('update cierres set datos=$1 where id=$2', [datos, id]); return; }
  const c = mem.cierres.find(x => x.id === id); if (c) { c.datos = datos; persistir(); }
}

module.exports = { PUBLICOS, tomarTurno, fijarAjuste, resumenPagina, crearTorneoProg, torneosGrupo, torneoProg, anotarTorneo, setTorneoProg, setFotoGrupo, fotoGrupo, setTitulo, usuarioPorEmail, setEmail, crearReset, usarReset, esPesos, crearGrupo, buscarGrupos, pedirGrupo, borrarSolicitud, solicitudesDe, misSolicitudes, pedidosPendientes, grupoPor, misGrupos, miembros, rolEn, unirseGrupo, salirGrupo, setRol, editarGrupo, borrarGrupo, rankingGrupo, nochesGrupo, moverFichas, recargar, saldo, RECARGA, sumarRating, rankingAbierto, usuarioGoogle, existeGoogle, setNombre, setEmail, setFoto, fotoDe, actualizarCierre, historial, ranking, guardarCierre, init, pinOk, crearUsuario, usuarioPorNombre, listarUsuarios, setPin, crearSesion, usuarioPorSesion, borrarSesion, borrarUsuario, guardarMesas, borrarMesa, cargarMesas, get usaPostgres() { return !!pool; } };
