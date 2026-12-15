// Lógica de la cola de turnos, marcador y duelos. Funciones puras: todos los
// dispositivos calculan el mismo orden a partir de los mismos datos.

export const DEFAULT_SETTINGS = {
  maxConsecutive: 2, // máximo de canciones seguidas por persona (si nadie más espera, puede seguir)
  readySeconds: 60, // tiempo para decir "estoy listo"
  passSpots: 2, // lugares que se recorre quien pasa su turno
  maxPasses: 2, // pases permitidos por canción
  maxPending: 3, // canciones pendientes por persona
  difficulty: 'fiesta',
  explicit: 'etiqueta', // 'todo' | 'etiqueta' | 'ocultar-si' | 'ocultar-todo'
  autoAdvance: true, // pasar solo al siguiente cantante
  narrate: true, // anunciar el nombre en voz alta
  resultSeconds: 9, // tiempo que se muestra el resultado
};

export const byTime = (a, b) => (a.at ?? a.addedAt ?? 0) - (b.at ?? b.addedAt ?? 0);

/** Objeto { id: {...} } a arreglo [{ id, ... }]. */
export function toList(map) {
  return Object.entries(map || {}).map(([id, v]) => ({ id, ...v }));
}

export function sortHistory(historyMap) {
  return toList(historyMap).sort(byTime);
}

/**
 * Hora en que una canción entra de verdad a la cola. Si la persona dijo
 * "canto después de las 9:30" (notBefore), entra a esa hora: se forma detrás
 * de quienes ya esperaban y delante de quienes se apunten después, sin
 * brincarse a nadie ni cantar a la hora exacta.
 */
export function effectiveAt(item) {
  return Math.max(item.addedAt || 0, item.notBefore || 0);
}

/** Canciones en cola que ya pueden cantarse a la hora `nowMs`. */
export function queuedItems(queueMap, nowMs = Date.now()) {
  return toList(queueMap)
    .filter((i) => i.status === 'queued' && effectiveAt(i) <= nowMs)
    .sort((a, b) => effectiveAt(a) - effectiveAt(b) || (a.addedAt || 0) - (b.addedAt || 0));
}

/** Canciones apuntadas que todavía esperan su hora ("canto después de las…"). */
export function waitingItems(queueMap, nowMs = Date.now()) {
  return toList(queueMap)
    .filter((i) => i.status === 'queued' && (i.notBefore || 0) > nowMs)
    .sort((a, b) => effectiveAt(a) - effectiveAt(b) || (a.addedAt || 0) - (b.addedAt || 0));
}

/**
 * Orden de los turnos pendientes.
 * - historial: arreglo ordenado de interpretaciones ya hechas.
 * - actual: elemento que está cantando o esperando (o null).
 * Regla: nadie canta más de `maxConsecutive` seguidas si hay otra persona esperando.
 * Un "pase" retiene el elemento `holdSlots` turnos contados desde `passedAt`.
 */
export function buildOrder(queueMap, historial, actual, settings, nowMs = Date.now()) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const seq = historial.map((h) => h.pid);
  if (actual) seq.push(actual.pid);
  let lastPid = seq.length ? seq[seq.length - 1] : null;
  let run = 0;
  for (let i = seq.length - 1; i >= 0 && seq[i] === lastPid; i--) run++;

  let pool = queuedItems(queueMap, nowMs);
  const histLen = historial.length + (actual ? 1 : 0);
  const order = [];
  let picks = 0;

  while (pool.length) {
    const held = (it) => (it.holdSlots || 0) - (histLen + picks - (it.passedAt || 0)) > 0;
    let cand = pool.filter((it) => !held(it));
    if (!cand.length) cand = pool;

    let pick = null;
    if (lastPid !== null && run >= s.maxConsecutive) {
      pick = cand.find((it) => it.pid !== lastPid) || pool.find((it) => it.pid !== lastPid) || cand[0];
    } else {
      pick = cand[0];
    }
    order.push(pick);
    pool = pool.filter((x) => x !== pick);
    picks++;
    if (pick.pid === lastPid) run++;
    else {
      lastPid = pick.pid;
      run = 1;
    }
  }
  return order;
}

export function positionOf(order, qid) {
  const i = order.findIndex((x) => x.id === qid);
  return i < 0 ? null : i + 1;
}

export function firstPositionOfPerson(order, pid) {
  const i = order.findIndex((x) => x.pid === pid);
  return i < 0 ? null : i + 1;
}

export function pendingCount(queueMap, pid) {
  return toList(queueMap).filter((i) => i.pid === pid && i.status === 'queued').length;
}

/** Cambios para pasar un turno: el elemento vuelve a la cola y se recorre `passSpots` lugares. */
export function passPatch(item, historyLength, settings) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  return {
    status: 'queued',
    holdSlots: s.passSpots,
    passedAt: historyLength,
    passes: (item.passes || 0) + 1,
  };
}

export function canPass(item, settings) {
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  return (item.passes || 0) < s.maxPasses;
}

export function explicitAllowed(song, policy) {
  const x = song && song.x ? song.x : 0;
  if (policy === 'ocultar-todo') return x === 0;
  if (policy === 'ocultar-si') return x < 2;
  return true;
}

/** Marcador: la mejor interpretación de cada persona (solo las que tuvieron calificación). */
export function leaderboard(historial, limit = 10) {
  const best = new Map();
  for (const h of historial) {
    if (typeof h.score !== 'number') continue;
    const cur = best.get(h.pid);
    if (!cur || h.score > cur.score) best.set(h.pid, h);
  }
  return [...best.values()].sort((a, b) => b.score - a.score || (a.at || 0) - (b.at || 0)).slice(0, limit);
}

/**
 * Historial visible: las últimas interpretaciones, de la más reciente a la
 * más antigua. Incluye las que no tuvieron calificación (score null), a
 * diferencia del marcador, que solo guarda la mejor de cada persona.
 */
export function recentHistory(historial, limit = 5) {
  return [...historial].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, limit);
}

/** Mejores puntajes por canción (para los duelos). */
export function bestForSong(historial, songId) {
  return historial
    .filter((h) => h.songId === songId && typeof h.score === 'number')
    .sort((a, b) => b.score - a.score);
}

/**
 * Mensaje de duelo para una interpretación recién terminada, comparada con las
 * de otras personas en la misma canción. Devuelve null si no hay con quién comparar.
 */
export function duelMessage(historial, entry) {
  if (!entry || typeof entry.score !== 'number') return null;
  const others = historial
    .filter((h) => h.songId === entry.songId && h.pid !== entry.pid && typeof h.score === 'number' && (h.at || 0) <= (entry.at || Infinity))
    .sort((a, b) => b.score - a.score);
  if (!others.length) return null;
  const top = others[0];
  if (entry.score > top.score) return { tipo: 'gana', texto: 'Superaste a ' + top.name + ' en esta canción (' + top.score + ').', rival: top.name, rivalScore: top.score };
  if (entry.score === top.score) return { tipo: 'empate', texto: 'Empataste con ' + top.name + ' en esta canción (' + top.score + ').', rival: top.name, rivalScore: top.score };
  return { tipo: 'pierde', texto: top.name + ' sigue arriba en esta canción con ' + top.score + '.', rival: top.name, rivalScore: top.score };
}

/** ¿Hay alguien más con la misma canción en la cola o ya cantada hoy? */
export function songTonight(queueMap, historial, songId, pid) {
  const inQueue = toList(queueMap).filter((i) => i.songId === songId && i.status === 'queued' && i.pid !== pid);
  const sung = bestForSong(historial, songId).filter((h) => h.pid !== pid);
  return { enCola: inQueue.map((i) => i.name), cantada: sung.length ? { name: sung[0].name, score: sung[0].score } : null };
}

export function normName(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
