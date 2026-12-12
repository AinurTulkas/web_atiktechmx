// YouTube: enlaces, reproductor incrustado y búsqueda opcional (YouTube Data API v3).

export function parseYouTubeId(input) {
  const s = String(input || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.hostname === 'youtu.be') return u.pathname.slice(1, 12) || null;
    if (u.hostname.endsWith('youtube.com')) {
      const v = u.searchParams.get('v');
      if (v) return v;
      const m = u.pathname.match(/^\/(embed|shorts|live)\/([\w-]{11})/);
      if (m) return m[2];
    }
  } catch {
    /* no era una URL */
  }
  return null;
}

export function searchLink(artist, title) {
  return 'https://www.youtube.com/results?search_query=' + encodeURIComponent(artist + ' ' + title + ' karaoke');
}

let apiPromise = null;
export function loadYouTubeApi() {
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve, reject) => {
    if (window.YT && window.YT.Player) return resolve();
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (prev) prev();
      resolve();
    };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => {
      apiPromise = null;
      reject(new Error('No se pudo cargar YouTube'));
    };
    document.head.appendChild(s);
  });
  return apiPromise;
}

export const ERROR_TEXT = {
  2: 'El enlace del video no es válido.',
  5: 'El video no se puede reproducir en este navegador.',
  100: 'El video no existe o es privado.',
  101: 'El dueño del video no permite reproducirlo fuera de YouTube.',
  150: 'El dueño del video no permite reproducirlo fuera de YouTube.',
};

export class KaraokePlayer {
  constructor(elementId, { onState, onError, onReady } = {}) {
    this.elementId = elementId;
    this.handlers = { onState, onError, onReady };
    this.player = null;
    this.ready = false;
    this.pending = null;
  }

  async init() {
    await loadYouTubeApi();
    await new Promise((resolve) => {
      this.player = new window.YT.Player(this.elementId, {
        width: '100%',
        height: '100%',
        playerVars: { playsinline: 1, rel: 0, modestbranding: 1 },
        events: {
          onReady: () => {
            this.ready = true;
            if (this.pending) this.load(this.pending.id, this.pending.autoplay);
            this.pending = null;
            if (this.handlers.onReady) this.handlers.onReady();
            resolve();
          },
          onStateChange: (e) => this.handlers.onState && this.handlers.onState(e.data),
          onError: (e) => this.handlers.onError && this.handlers.onError(e.data),
        },
      });
    });
  }

  load(videoId, autoplay = false) {
    if (!this.ready) {
      this.pending = { id: videoId, autoplay };
      return;
    }
    if (autoplay) this.player.loadVideoById(videoId);
    else this.player.cueVideoById(videoId);
  }

  play() { if (this.ready) this.player.playVideo(); }
  pause() { if (this.ready) this.player.pauseVideo(); }
  stop() { if (this.ready) this.player.stopVideo(); }
  time() { return this.ready && this.player.getCurrentTime ? this.player.getCurrentTime() : 0; }
  duration() { return this.ready && this.player.getDuration ? this.player.getDuration() : 0; }
  state() { return this.ready && this.player.getPlayerState ? this.player.getPlayerState() : -1; }
}

const isoToSeconds = (iso) => {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(iso || '');
  return m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0;
};

/**
 * Busca videos de karaoke (requiere llave de la API). Devuelve candidatos ordenados.
 * Costo: 1 búsqueda (cupo diario limitado) + 1 consulta barata de detalles.
 */
export async function searchKaraoke({ key, artist, title, durationHint }) {
  const q = artist + ' ' + title + ' karaoke';
  const base = 'https://www.googleapis.com/youtube/v3';
  const r1 = await fetch(base + '/search?' + new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', videoSyndicated: 'true', maxResults: '6', q, key }));
  const j1 = await r1.json();
  if (!r1.ok) throw new Error((j1.error && j1.error.message) || 'YouTube respondió ' + r1.status);
  const items = j1.items || [];
  if (!items.length) return [];
  const ids = items.map((i) => i.id.videoId).join(',');
  const r2 = await fetch(base + '/videos?' + new URLSearchParams({ part: 'contentDetails,status', id: ids, key }));
  const j2 = await r2.json();
  const det = Object.fromEntries((j2.items || []).map((v) => [v.id, v]));
  const songTitle = title;
  const out = items
    .map((i) => {
      const d = det[i.id.videoId];
      const dur = d ? isoToSeconds(d.contentDetails.duration) : 0;
      const title = i.snippet.title || '';
      let score = 0;
      if (/karaoke|instrumental|pista|sin voz/i.test(title)) score += 3;
      const norm = (x) => x.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const tw = norm(songTitle).split(/[^a-z0-9]+/).filter((w) => w.length > 2);
      const vw = new Set(norm(i.snippet.title || '').split(/[^a-z0-9]+/));
      if (tw.length) score += (tw.filter((w) => vw.has(w)).length / tw.length) * 6 - 3;
      if (/\b(live|en vivo|reaction|cover|tutorial)\b/i.test(title)) score -= 2;
      if (durationHint && dur) score -= Math.min(5, Math.abs(dur - durationHint) / 8);
      return { id: i.id.videoId, title, channel: i.snippet.channelTitle, durationSec: dur, embeddable: d ? d.status.embeddable !== false : true, score };
    })
    .filter((c) => c.embeddable)
    .sort((a, b) => b.score - a.score);
  return out;
}
