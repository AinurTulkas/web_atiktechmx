// Letras sincronizadas (formato LRC) desde LRCLIB y utilidades para seguirlas.

const BASE = 'https://lrclib.net/api';

/** "[01:23.45] texto" -> [{ t: 83.45, text }] ordenado por tiempo. */
export function parseLrc(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const times = [...raw.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!times.length) continue;
    const body = raw.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of times) {
      const frac = m[3] ? Number('0.' + m[3]) : 0;
      out.push({ t: Number(m[1]) * 60 + Number(m[2]) + frac, text: body });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/** Índice de la última línea cuyo tiempo ya pasó (-1 si aún no empieza). */
export function indexAt(lines, t) {
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Formato compacto para guardar en la base: [[t, texto], ...]. */
export const packLines = (lines) => lines.map((l) => [Math.round(l.t * 100) / 100, l.text]);
export const unpackLines = (packed) => (packed || []).map((p) => ({ t: p[0], text: p[1] }));

const clean = (s) => String(s || '').replace(/\(.*?\)|\[.*?\]/g, '').replace(/\s+/g, ' ').trim();
const shortArtist = (a) => clean(a).split(/ de | y su | y sus | y los | con /i)[0].trim();

export function pickBest(results, durationHint) {
  const withSync = (results || []).filter((r) => r && r.syncedLyrics && !r.instrumental);
  if (!withSync.length) return null;
  if (durationHint) withSync.sort((a, b) => Math.abs((a.duration || 0) - durationHint) - Math.abs((b.duration || 0) - durationHint));
  return withSync[0];
}

async function search(params) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : null;
  try {
    const res = await fetch(BASE + '/search?' + new URLSearchParams(params).toString(), { headers: { Accept: 'application/json' }, signal: ctrl ? ctrl.signal : undefined });
    if (!res.ok) throw new Error('LRCLIB respondió ' + res.status);
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Busca la letra sincronizada. Devuelve { lines, duration, plain } o { lines: null, plain }.
 * Lanza un error si la red o el CORS fallan (la pantalla entonces muestra el video grande).
 */
export async function fetchLyrics({ artist, title, duration }) {
  const t = clean(title);
  const attempts = [
    { track_name: t, artist_name: clean(artist) },
    { track_name: t, artist_name: shortArtist(artist) },
    { q: t + ' ' + shortArtist(artist) },
  ];
  let plain = null;
  let lastError = null;
  for (const p of attempts) {
    let arr;
    try {
      arr = await search(p);
    } catch (e) {
      lastError = e;
      continue;
    }
    const best = pickBest(arr, duration);
    if (best) return { lines: parseLrc(best.syncedLyrics), duration: best.duration || null, plain: best.plainLyrics || null, id: best.id };
    if (!plain && arr && arr[0] && arr[0].plainLyrics) plain = arr[0].plainLyrics;
  }
  if (!plain && lastError) throw lastError;
  return { lines: null, duration: null, plain };
}
