// Catálogo: carga, búsqueda sin acentos y filtros.
import { explicitAllowed } from './queue.js';

export function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function loadCatalog(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error('No se pudo cargar el catálogo (' + res.status + ')');
  const data = await res.json();
  const songs = data.canciones.map((s) => ({ ...s, _n: norm(s.t + ' ' + s.a + ' ' + (s.c || '')), _t: norm(s.t) }));
  return { generos: data.generos, songs, byId: Object.fromEntries(songs.map((s) => [s.id, s])) };
}

/** Todas las palabras de la búsqueda deben aparecer; primero las que empiezan con el título. */
export function searchCatalog(songs, query, { genre = '', policy = 'etiqueta', limit = 60 } = {}) {
  const tokens = norm(query).split(' ').filter(Boolean);
  let list = songs.filter((s) => explicitAllowed(s, policy) && (!genre || s.g === genre));
  if (tokens.length) {
    list = list.filter((s) => tokens.every((t) => s._n.includes(t)));
    const q = tokens.join(' ');
    list.sort((a, b) => Number(b._t.startsWith(q)) - Number(a._t.startsWith(q)) || a._t.localeCompare(b._t));
  }
  return list.slice(0, limit);
}

export function explicitLabel(song) {
  if (!song || !song.x) return '';
  return song.x >= 2 ? 'Explícita' : 'Puede ser explícita';
}
