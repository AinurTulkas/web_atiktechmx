// Capa de datos con dos implementaciones de la misma interfaz:
//  - LocalBackend: guarda todo en localStorage y avisa entre pestañas con BroadcastChannel.
//    Sirve para probar sin Firebase (pantalla y "celulares" como pestañas del mismo navegador).
//  - Firebase Realtime Database: para usarlo de verdad con celulares distintos.
//
// Interfaz: now(), get(path), set(path, v), update(path, obj), push(path, v) -> key,
//           remove(path), tx(path, fn), on(path, cb) -> cancelar, connected(cb) -> cancelar.

const FIREBASE_VERSION = '10.12.2';
const KEY_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
const ROOM_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sin I, O, L, 0, 1

export function genKey() {
  const t = Date.now().toString(36);
  let r = '';
  for (let i = 0; i < 6; i++) r += KEY_CHARS[Math.floor(Math.random() * KEY_CHARS.length)];
  return t + r;
}

// Vida de una sala: se conserva 7 días desde el último cierre o reconexión.
// Al reconectar (o al reabrirla el anfitrión) el plazo se extiende otros 7 días.
// Pasado el plazo, la sala se elimina al primer acceso o al reutilizarse su código.
export const ROOM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function roomExpiresAt(meta) {
  if (!meta) return null;
  if (meta.expiresAt) return meta.expiresAt;
  // Una sala programada vive hasta 7 días después de su fecha, no de su creación:
  // se puede crear hoy para el 24 y no vence antes de la fiesta.
  const base = Math.max(meta.closedAt || meta.lastSeenAt || meta.createdAt || 0, meta.scheduledAt || 0);
  return base ? base + ROOM_TTL_MS : null;
}

/** Sala programada que el anfitrión todavía no abre (la apertura es manual). */
export function isScheduledPending(meta) {
  return !!(meta && meta.scheduledAt && !meta.openedAt);
}

/** Sala en pausa entre canciones. */
export function isPaused(meta) {
  return !!(meta && meta.pausedAt);
}

export function isRoomExpired(meta, at) {
  const exp = roomExpiresAt(meta);
  return exp !== null && at >= exp;
}

/** Extiende la vida de la sala 7 días desde ahora; con reopen también la reabre.
 *  Nunca acorta la vida de una sala programada: vence 7 días tras su fecha. */
export async function touchRoom(backend, code, { reopen = false } = {}) {
  const at = backend.now();
  const meta = await backend.get('rooms/' + code + '/meta');
  const expiresAt = Math.max(at + ROOM_TTL_MS, ((meta && meta.scheduledAt) || 0) + ROOM_TTL_MS);
  const patch = { lastSeenAt: at, expiresAt };
  if (reopen) patch.closedAt = null;
  await backend.update('rooms/' + code + '/meta', patch);
  return patch;
}

/** Marca la sala como cerrada sin borrarla: se conserva 7 días para reanudarla. */
export async function markRoomClosed(backend, code) {
  const at = backend.now();
  const meta = await backend.get('rooms/' + code + '/meta');
  const expiresAt = Math.max(at + ROOM_TTL_MS, ((meta && meta.scheduledAt) || 0) + ROOM_TTL_MS);
  const patch = { closedAt: at, expiresAt };
  await backend.update('rooms/' + code + '/meta', patch);
  return patch;
}

/** Si la sala ya venció, la elimina. Devuelve true si la eliminó. */
export async function pruneRoomIfExpired(backend, code, meta) {
  const m = meta === undefined ? await backend.get('rooms/' + code + '/meta') : meta;
  if (!m || !isRoomExpired(m, backend.now())) return false;
  await backend.remove('rooms/' + code);
  return true;
}

export function genRoomCode(len = 4) {
  let s = '';
  for (let i = 0; i < len; i++) s += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
  return s;
}

const split = (p) => String(p).split('/').filter(Boolean);
const join = (a, b) => [a, b].filter((x) => x !== '' && x !== undefined).join('/');
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
}

export class LocalBackend {
  constructor({ storage, channel } = {}) {
    this.mode = 'local';
    this.storage = storage || (typeof localStorage !== 'undefined' ? localStorage : memoryStorage());
    this.dbKey = 'karaoke.local.db';
    this.listeners = new Map();
    this.nextId = 1;
    this.channel = channel || (typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('karaoke-local') : null);
    if (this.channel) this.channel.onmessage = () => this._notify();
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('storage', (e) => {
        if (e.key === this.dbKey) this._notify();
      });
    }
  }

  now() {
    return Date.now();
  }

  _read() {
    try {
      return JSON.parse(this.storage.getItem(this.dbKey)) || {};
    } catch {
      return {};
    }
  }

  _write(tree) {
    this.storage.setItem(this.dbKey, JSON.stringify(tree));
  }

  _getAt(tree, path) {
    let n = tree;
    for (const p of split(path)) {
      if (n === null || typeof n !== 'object') return null;
      n = n[p];
    }
    return n === undefined ? null : n;
  }

  _setAt(tree, path, value) {
    const parts = split(path);
    if (!parts.length) return;
    const chain = [tree];
    let n = tree;
    for (let i = 0; i < parts.length - 1; i++) {
      if (n[parts[i]] === null || typeof n[parts[i]] !== 'object') {
        if (value === null || value === undefined) return; // nada que borrar
        n[parts[i]] = {};
      }
      n = n[parts[i]];
      chain.push(n);
    }
    const last = parts[parts.length - 1];
    if (value === null || value === undefined) {
      delete n[last];
      // Como en Firebase, los nodos vacíos desaparecen.
      for (let i = chain.length - 1; i > 0; i--) {
        if (Object.keys(chain[i]).length === 0) delete chain[i - 1][parts[i - 1]];
        else break;
      }
    } else {
      n[last] = clone(value);
    }
  }

  _commit(tree) {
    this._write(tree);
    this._notify();
    if (this.channel) this.channel.postMessage(1);
  }

  async get(path) {
    return clone(this._getAt(this._read(), path));
  }

  async set(path, value) {
    const tree = this._read();
    this._setAt(tree, path, value);
    this._commit(tree);
  }

  async update(path, obj) {
    const tree = this._read();
    for (const [k, v] of Object.entries(obj)) this._setAt(tree, join(path, k), v);
    this._commit(tree);
  }

  async push(path, value) {
    const key = genKey();
    await this.set(join(path, key), value);
    return key;
  }

  async remove(path) {
    await this.set(path, null);
  }

  async tx(path, fn) {
    const tree = this._read();
    const cur = clone(this._getAt(tree, path));
    const next = fn(cur);
    if (next === undefined) return;
    this._setAt(tree, path, next);
    this._commit(tree);
  }

  on(path, cb) {
    const id = this.nextId++;
    this.listeners.set(id, { path, cb, last: undefined });
    Promise.resolve().then(() => this._fire(id));
    return () => this.listeners.delete(id);
  }

  _fire(id) {
    const l = this.listeners.get(id);
    if (!l) return;
    const v = this._getAt(this._read(), l.path);
    const s = JSON.stringify(v);
    if (s !== l.last) {
      l.last = s;
      l.cb(v === null ? null : JSON.parse(s));
    }
  }

  _notify() {
    for (const id of [...this.listeners.keys()]) this._fire(id);
  }

  connected(cb) {
    Promise.resolve().then(() => cb(true));
    return () => {};
  }
}

async function createFirebaseBackend(cfg) {
  const base = 'https://www.gstatic.com/firebasejs/' + FIREBASE_VERSION;
  const [appMod, dbMod] = await Promise.all([import(base + '/firebase-app.js'), import(base + '/firebase-database.js')]);
  const app = appMod.initializeApp(cfg);
  const database = dbMod.getDatabase(app);
  let offset = 0;
  dbMod.onValue(dbMod.ref(database, '.info/serverTimeOffset'), (s) => {
    offset = s.val() || 0;
  });
  const R = (p) => dbMod.ref(database, p);
  return {
    mode: 'firebase',
    now: () => Date.now() + offset,
    async get(path) {
      const s = await dbMod.get(R(path));
      return s.val();
    },
    set: (path, v) => dbMod.set(R(path), v === undefined ? null : v),
    update: (path, obj) => dbMod.update(R(path), obj),
    async push(path, v) {
      const r = dbMod.push(R(path));
      await dbMod.set(r, v);
      return r.key;
    },
    remove: (path) => dbMod.remove(R(path)),
    tx: (path, fn) =>
      dbMod.runTransaction(R(path), (cur) => {
        const next = fn(cur);
        return next === undefined ? undefined : next;
      }),
    on: (path, cb) => dbMod.onValue(R(path), (s) => cb(s.val())),
    connected: (cb) => dbMod.onValue(R('.info/connected'), (s) => cb(!!s.val())),
  };
}

/** Elige Firebase si hay configuración; si falla o no hay, usa el modo local. */
export async function createBackend(config) {
  const fb = config && config.firebase;
  if (fb && fb.databaseURL) {
    try {
      return await createFirebaseBackend(fb);
    } catch (e) {
      const local = new LocalBackend();
      local.error = 'No se pudo conectar con Firebase (' + (e.message || e) + '). Se usa el modo local.';
      return local;
    }
  }
  return new LocalBackend();
}

export async function sha256hex(text) {
  const data = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
