import { CONFIG } from './config.js';
import { createBackend, genRoomCode, genKey, sha256hex, ROOM_TTL_MS, isRoomExpired, isScheduledPending, isPaused, touchRoom, markRoomClosed, pruneRoomIfExpired } from './backend.js';
import { DEFAULT_SETTINGS, buildOrder, sortHistory, toList, passPatch, canPass, leaderboard, recentHistory, waitingItems, duelMessage } from './queue.js';
import { loadCatalog } from './catalog.js';
import { fetchLyrics, packLines } from './lyrics.js';
import { LyricsView } from './lyricsview.js';
import { KaraokePlayer, parseYouTubeId, searchKaraoke, searchLink, ERROR_TEXT } from './youtube.js';
import { VoiceEngine, toDb } from './engine.js';
import { starsFor, messageFor, clamp, noteName } from './pitch.js';
import { h, clear, toast, beep, speak, unlockAudio, store, drawQr, guestUrl, starsText, fmtDateTime, fmtTime, fmtCountdown } from './ui.js';

const $ = (id) => document.getElementById(id);

const S = {
  code: null,
  backend: null,
  hostKey: null,
  isHost: false,
  meta: null,
  settings: { ...DEFAULT_SETTINGS },
  people: {},
  queue: {},
  history: {},
  state: { phase: 'idle' },
  readyBy: {},
  resolved: {},
  catalog: null,
  engine: new VoiceEngine(),
  player: null,
  prepared: null,
  pickVideo: false,
  lyricsView: null,
  scoring: false,
  seenReactions: new Set(),
  recent: [],
  lastReactBy: {},
  lastOvation: 0,
  processed: new Set(),
  busy: false,
  syncTimer: null,
  videoBig: false,
  countdownN: 0,
  lastPrune: 0,
  unsubs: [],
};

const rp = (p = '') => 'rooms/' + S.code + (p ? '/' + p : '');
const now = () => S.backend.now();
const phase = () => (S.state && S.state.phase) || 'idle';
const scheduledPending = () => isScheduledPending(S.meta);
const paused = () => isPaused(S.meta);
/** Valor de un input datetime-local a milisegundos (hora local), o null. */
function parseLocalDateTime(v) {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}
/** Milisegundos a valor para un input datetime-local (hora local). */
function toLocalInputValue(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------
async function boot() {
  S.backend = await createBackend(CONFIG);
  if (S.backend.error) toast(S.backend.error, 8000);
  $('modeChip').hidden = false;
  $('modeChip').textContent = S.backend.mode === 'firebase' ? 'En línea' : 'Modo local (pruebas)';
  $('modeChip').className = 'chip ' + (S.backend.mode === 'firebase' ? 'mint' : 'amber');

  try {
    S.catalog = await loadCatalog('data/catalogo.json');
  } catch (e) {
    toast('No se pudo cargar el catálogo: ' + e.message, 8000);
  }

  S.lyricsView = new LyricsView($('lyrics'), () => (S.player && S.prepared ? S.player.time() + (S.prepared.offset || 0) : 0));
  S.player = new KaraokePlayer('ytPlayer', { onState: onPlayerState, onError: onPlayerError });
  S.player.init().catch((e) => toast(e.message));

  wireUi();
  setupEngine();
  requestAnimationFrame(drawLoop);
  setInterval(tick, 500);

  const code = new URLSearchParams(location.search).get('sala');
  if (code) await openRoom(code.toUpperCase());
  else showStart();
}

// Perfil de anfitrión local: nombre + salas creadas en este dispositivo.
function hostName() {
  return String(store.get('hostName', '') || '').trim().slice(0, 24);
}
function hostRooms() {
  let list = store.get('hostRooms', []);
  if (!Array.isArray(list)) list = [];
  list = list.filter((r) => r && r.code && store.get('host.' + r.code, null));
  const last = store.get('lastHostRoom', null);
  if (last && store.get('host.' + last, null) && !list.some((r) => r.code === last)) list.unshift({ code: last, at: Date.now() });
  return list;
}
function rememberHostRoom(code) {
  const list = [{ code, at: Date.now() }, ...hostRooms().filter((r) => r.code !== code)].slice(0, 12);
  store.set('hostRooms', list);
  store.set('lastHostRoom', code);
}
function forgetHostRoom(code) {
  store.set('hostRooms', hostRooms().filter((r) => r.code !== code));
  store.del('host.' + code);
  if (store.get('lastHostRoom', null) === code) store.del('lastHostRoom');
}
async function renderMyRooms() {
  const box = $('myRooms');
  const listEl = clear($('myRoomsList'));
  const rooms = hostRooms();
  if (!rooms.length) { box.hidden = true; return; }
  box.hidden = false;
  for (const r of rooms) {
    const meta = await S.backend.get('rooms/' + r.code + '/meta');
    if (!meta || (await pruneRoomIfExpired(S.backend, r.code, meta))) { forgetHostRoom(r.code); continue; }
    const exp = meta.expiresAt || (meta.closedAt || meta.lastSeenAt || meta.createdAt || 0) + ROOM_TTL_MS;
    const days = Math.max(0, Math.ceil((exp - now()) / 86400000));
    const estado = meta.closedAt ? 'cerrada' : isScheduledPending(meta) ? 'programada para el ' + fmtDateTime(meta.scheduledAt) : isPaused(meta) ? 'en pausa' : 'abierta';
    const label = 'Sala ' + r.code + ' · ' + estado + ' · vence en ' + days + (days === 1 ? ' día' : ' días');
    listEl.append(h('div', { class: 'row my-room-row' },
      h('button', { class: 'btn ghost grow', type: 'button', text: label, onclick: () => openRoom(r.code) }),
      h('button', { class: 'btn ghost', type: 'button', text: 'Eliminar', 'aria-label': 'Eliminar la sala ' + r.code, onclick: () => deleteRoom(r.code) })));
  }
  if (!listEl.children.length) box.hidden = true;
}
function showStart() {
  $('startInfo').textContent = S.backend.mode === 'firebase' ? 'Crea una sala y deja esta pantalla en la tele o la laptop.' : 'Modo local: sirve para probar en un solo navegador, con varias pestañas.';
  $('hostName').value = hostName();
  $('btnResume').hidden = true;
  if (!$('dlgStart').open) $('dlgStart').showModal();
  renderMyRooms();
}

async function createRoom() {
  const scheduledAt = parseLocalDateTime($('schedAt') ? $('schedAt').value : '');
  if (scheduledAt && scheduledAt <= now()) {
    toast('Esa fecha ya pasó. Elige una fecha futura o déjala vacía para abrir de inmediato.', 7000);
    return;
  }
  let code = genRoomCode();
  for (let i = 0; i < 6; i++) {
    const existing = await S.backend.get('rooms/' + code + '/meta');
    if (!existing) break;
    if (await pruneRoomIfExpired(S.backend, code, existing)) break;
    code = genRoomCode();
  }
  const hostKey = genKey() + genKey();
  const hostHash = await sha256hex(hostKey);
  const at = now();
  const name = String($('hostName').value || '').trim().slice(0, 24);
  if (name) store.set('hostName', name);
  await S.backend.set('rooms/' + code + '/meta', { createdAt: at, lastSeenAt: at, scheduledAt: scheduledAt || null, openedAt: scheduledAt ? null : at, pausedAt: null, expiresAt: Math.max(at, scheduledAt || 0) + ROOM_TTL_MS, hostHash, hostName: name || hostName() || null, settings: DEFAULT_SETTINGS });
  store.set('host.' + code, hostKey);
  rememberHostRoom(code);
  history.replaceState(null, '', '?sala=' + code);
  $('dlgStart').close();
  await openRoom(code);
}

async function openRoom(code) {
  const meta = await S.backend.get('rooms/' + code + '/meta');
  if (!meta || (await pruneRoomIfExpired(S.backend, code, meta))) {
    if (store.get('lastHostRoom', null) === code) store.del('lastHostRoom');
    toast(meta ? 'La sala ' + code + ' venció y se eliminó.' : 'La sala ' + code + ' no existe.');
    history.replaceState(null, '', location.pathname);
    showStart();
    return;
  }
  S.hostKey = store.get('host.' + code, null);
  S.isHost = !!S.hostKey && (await sha256hex(S.hostKey)) === meta.hostHash;
  if (meta.closedAt && !S.isHost) {
    toast('La sala ' + code + ' ya se cerró. Solo el anfitrión puede reabrirla.', 7000);
    history.replaceState(null, '', location.pathname);
    showStart();
    return;
  }
  // Reconectar extiende la vida de la sala 7 días; si estaba cerrada, el anfitrión la reabre.
  await touchRoom(S.backend, code, { reopen: !!meta.closedAt });
  if (meta.closedAt) toast('Sala ' + code + ' reabierta. Ya puedes invitar gente con el mismo código.');
  if ($('dlgStart').open) $('dlgStart').close();
  S.code = code;
  if (S.isHost) {
    rememberHostRoom(code);
    const name = hostName();
    if (name && meta.hostName !== name) S.backend.update('rooms/' + code + '/meta', { hostName: name });
  }
  const hn = meta.hostName || (S.isHost ? hostName() : '');
  $('hostChip').hidden = !hn;
  $('hostChip').textContent = hn ? 'Anfitrión: ' + hn : '';
  if (!S.isHost) toast('Estás viendo la sala sin control: fue creada en otro dispositivo.', 7000);

  $('roomChip').hidden = false;
  $('roomChip').textContent = 'Sala ' + code;
  $('roomCode').textContent = code;
  const url = guestUrl(code);
  $('roomUrl').textContent = url.replace(/^https?:\/\//, '');
  drawQr($('qr'), url, 300);
  document.title = 'Karaoke ' + code;

  const sub = (path, fn) => S.unsubs.push(S.backend.on(rp(path), fn));
  sub('meta', (v) => {
    if (!v || v.closedAt) {
      if (S.code) leaveRoomToStart(v ? 'La sala se cerró.' : 'La sala se eliminó.');
      return;
    }
    S.meta = v;
    S.settings = { ...DEFAULT_SETTINGS, ...((v && v.settings) || {}) };
    S.engine.live.setDifficulty(S.settings.difficulty);
    renderAll();
  });
  sub('people', (v) => { S.people = v || {}; renderTop(); });
  sub('queue', (v) => { S.queue = v || {}; renderAll(); });
  sub('history', (v) => { S.history = v || {}; renderAll(); });
  sub('state', (v) => { S.state = v || { phase: 'idle' }; renderAll(); });
  sub('readyBy', (v) => { S.readyBy = v || {}; checkReady(); });
  sub('reactions', onReactions);
  sub('commands', (v) => processCommands(v));
  S.unsubs.push(S.backend.on('resueltas', (v) => { S.resolved = v || {}; }));
  renderAll();
}

// ---------------------------------------------------------------------------
// Orden, estado y render
// ---------------------------------------------------------------------------
function currentItem() {
  const st = S.state;
  if (!st || !st.qid || !S.queue[st.qid]) return null;
  return { id: st.qid, ...S.queue[st.qid] };
}

function order() {
  const hist = sortHistory(S.history);
  const cur = ['waiting', 'starting', 'singing'].includes(phase()) ? currentItem() : null;
  return buildOrder(S.queue, hist, cur, S.settings, now());
}

let renderQueued = false;
function renderAll() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderTop();
    renderStage();
    renderSide();
    renderBar();
  });
}

function renderTop() {
  const online = Object.values(S.people).filter((p) => (p.lastSeen || 0) > now() - 60000).length;
  const total = Object.keys(S.people).length;
  $('peopleChip').hidden = !S.code;
  $('peopleChip').textContent = online + ' conectados de ' + total;
  const mic = S.engine.active;
  $('micChip').textContent = mic ? 'Micrófono listo' : 'Micrófono apagado';
  $('micChip').className = 'chip ' + (mic ? 'mint' : 'coral');
  const chip = $('roomStateChip');
  if (chip) {
    chip.hidden = !S.code || (!scheduledPending() && !paused());
    chip.textContent = scheduledPending() ? 'Programada: ' + fmtDateTime(S.meta.scheduledAt) : paused() ? 'En pausa' : '';
  }
}

function songLine(item) {
  return item.title + (item.artist ? ', ' + item.artist : '');
}

function renderSide() {
  const next = $('nextList');
  clear(next);
  const ord = order().slice(0, 6);
  if (!ord.length) next.append(h('li', null, h('span'), h('span', { class: 't', text: 'Nadie en la cola todavía' })));
  ord.forEach((it, i) => next.append(h('li', null, h('span', { class: 'n', text: i + 1 }), h('span', null, h('b', { text: it.name }), h('span', { class: 't', text: songLine(it) })), h('span'))));
  // Apuntadas que entran a la cola a su hora ("canto después de las…").
  waitingItems(S.queue, now()).slice(0, 3).forEach((it) => next.append(h('li', null, h('span', { class: 'n', text: '◷' }), h('span', null, h('b', { text: it.name }), h('span', { class: 't', text: songLine(it) })), h('span', { class: 's', text: fmtTime(it.notBefore) }))));
  const board = $('boardList');
  clear(board);
  const lb = leaderboard(sortHistory(S.history), 6);
  if (!lb.length) board.append(h('li', null, h('span'), h('span', { class: 't', text: 'Aún no hay calificaciones' })));
  lb.forEach((e, i) => board.append(h('li', null, h('span', { class: 'n', text: i + 1 }), h('span', null, h('b', { text: e.name }), h('span', { class: 't', text: e.title })), h('span', { class: 's', text: e.score }))));
  const recent = $('recentList');
  if (recent) {
    clear(recent);
    const last = recentHistory(sortHistory(S.history), 5);
    if (!last.length) recent.append(h('li', null, h('span'), h('span', { class: 't', text: 'Aún no hay calificaciones' })));
    last.forEach((e) => recent.append(h('li', null,
      h('span', { class: 'n', text: '♪' }),
      h('span', null, h('b', { text: e.name }), h('span', { class: 't', text: e.title + (typeof e.score === 'number' ? ' · ' + starsText(starsFor(e.score)) : ' · sin calificar') })),
      h('span', { class: 's', text: typeof e.score === 'number' ? e.score : '–' }))));
  }
}

function renderBar() {
  const ph = phase();
  const host = S.isHost;
  const hasNext = order().length > 0;
  const betweenSongs = ['idle', 'result'].includes(ph);
  $('btnOpenRoom').hidden = !(host && scheduledPending());
  $('btnPause').hidden = !(host && !scheduledPending() && !paused() && betweenSongs);
  $('btnResumePause').hidden = !(host && paused());
  $('btnNext').hidden = !(host && betweenSongs && hasNext && !scheduledPending() && !paused());
  $('btnStart').hidden = !(host && ph === 'waiting');
  $('btnPass').hidden = !(host && ph === 'waiting');
  $('btnSkip').hidden = !(host && ['waiting', 'starting', 'singing'].includes(ph));
  $('btnFinish').hidden = !(host && ['starting', 'singing'].includes(ph));
  const adj = host && ['waiting', 'starting', 'singing'].includes(ph) && S.prepared && S.prepared.lines;
  $('btnOffMinus').hidden = !adj;
  $('btnOffPlus').hidden = !adj;
  $('btnVideoPick').hidden = !(host && ['waiting', 'singing'].includes(ph));
  $('btnMode').textContent = S.videoBig ? 'Ver letra grande' : 'Ver video grande';
}

function renderStage() {
  const st = S.state;
  const ph = phase();
  const active = ['waiting', 'starting', 'singing'].includes(ph);
  $('who').textContent = active || ph === 'result' ? st.name || '' : '';
  $('what').textContent = active || ph === 'result' ? (st.title || '') + (st.artist ? ', ' + st.artist : '') : '';
  const plainOnly = active && S.prepared && S.prepared.qid === st.qid && !S.prepared.lines && S.prepared.plain;
  $('lyrics').hidden = plainOnly || (ph !== 'singing' && ph !== 'starting');
  $('toneChip').hidden = !(ph === 'singing' && S.scoring);
  $('idleMsg').hidden = active && !plainOnly;
  if (plainOnly) {
    clear($('idleMsg'));
    $('idleMsg').append(h('div', { class: 'plain-lyrics big-screen', text: S.prepared.plain }));
  }

  if (!active && ph !== 'result') {
    const ord = order();
    clear($('idleMsg'));
    if (!S.code) $('idleMsg').append(h('div', { class: 'big display', text: 'Crea una sala para empezar' }));
    else if (scheduledPending()) {
      $('idleMsg').append(
        h('div', { class: 'big display', text: 'Sala programada' }),
        h('p', { text: 'Empieza el ' + fmtDateTime(S.meta.scheduledAt) + ' (' + fmtCountdown(S.meta.scheduledAt, now()) + ').' }),
        h('p', { text: 'Escanea el QR y apunta tus canciones desde ahora: los turnos se van armando.' }),
        ord.length ? h('p', { text: 'Ya van ' + ord.length + (ord.length === 1 ? ' canción en la cola.' : ' canciones en la cola.') }) : null,
        S.isHost ? h('button', { class: 'btn mint big', type: 'button', onclick: () => openRoomNow(), text: 'Abrir ahora' }) : null);
    } else if (paused()) {
      $('idleMsg').append(
        h('div', { class: 'big display', text: 'En pausa' }),
        h('p', { text: ord.length ? 'Sigue ' + ord[0].name + ': ' + songLine(ord[0]) : 'La cola se conserva. Apunta tu canción con el QR.' }),
        S.isHost ? h('button', { class: 'btn mint big', type: 'button', onclick: () => setPaused(false), text: 'Reanudar' }) : null);
    }
    else if (!ord.length) $('idleMsg').append(h('div', { class: 'big display', text: 'Escanea el QR y apunta tu canción' }), h('p', { text: 'Entra con el código ' + S.code }));
    else $('idleMsg').append(h('div', { class: 'big display', text: 'Sigue ' + ord[0].name }), h('p', { text: songLine(ord[0]) }), S.isHost && ph === 'idle' ? h('button', { class: 'btn mint big', type: 'button', onclick: () => callNext(), text: 'Llamar al siguiente' }) : null);
  }

  // Letra sin sincronizar: se muestra el video grande
  const noLines = active && S.prepared && S.prepared.qid === st.qid && S.prepared.status === 'lista' && !S.prepared.lines && !S.prepared.plain;
  setVideoBig(S.videoBigManual || noLines);

  renderOverlay();
}

function setVideoBig(on) {
  S.videoBig = !!on;
  $('host').classList.toggle('video-big', S.videoBig);
  $('btnMode').textContent = S.videoBig ? 'Ver letra grande' : 'Ver video grande';
}

function renderOverlay() {
  const ov = $('overlay');
  const ph = phase();
  const st = S.state;
  const p = S.prepared;
  const needsVideo = S.pickVideo || (['waiting', 'starting'].includes(ph) && p && p.qid === st.qid && p.status === 'lista' && !p.videoId);

  if (needsVideo && S.isHost && ['waiting', 'singing', 'starting'].includes(ph)) {
    clear(ov);
    const input = h('input', { type: 'url', placeholder: 'Pega aquí el enlace del video de karaoke', 'aria-label': 'Enlace de YouTube' });
    const msg = h('p', { class: 'hint', text: '' });
    const cand = p && p.candidates && p.candidates.length > 1 ? h('button', { class: 'btn ghost', type: 'button', onclick: () => nextCandidate(), text: 'Probar otro resultado' }) : null;
    ov.append(
      h('div', { class: 'box' },
        h('p', { class: 'hint', text: ph === 'waiting' ? 'Turno de ' + (st.name || '') : '' }),
        h('h2', { class: 'display', text: 'Falta el video de karaoke' }),
        h('p', { text: p ? p.title + ', ' + p.artist : '' }),
        h('p', { class: 'hint', text: 'Busca una versión de karaoke en YouTube, copia el enlace y pégalo. Se guarda para la próxima vez.' }),
        h('a', { class: 'btn amber', href: searchLink(p ? p.artist : '', p ? p.title : ''), target: '_blank', rel: 'noopener', text: 'Buscar en YouTube' }),
        input,
        h('div', { class: 'row' },
          h('button', { class: 'btn mint', type: 'button', onclick: () => { const ok = applyVideo(input.value); if (!ok) msg.textContent = 'No reconocí ese enlace.'; }, text: 'Usar este video' }),
          cand,
          h('button', { class: 'btn ghost', type: 'button', onclick: () => { S.pickVideo = false; renderOverlay(); }, text: 'Cancelar' })),
        msg));
    ov.hidden = false;
    return;
  }

  if (ph === 'waiting') {
    clear(ov);
    ov.append(
      h('div', { class: 'box' },
        h('p', { class: 'hint', text: 'Es el turno de' }),
        h('div', { class: 'who display', text: st.name }),
        h('p', { text: (st.title || '') + (st.artist ? ', ' + st.artist : '') }),
        h('div', { class: 'ring display', id: 'ring', text: fmtRemaining() }),
        h('p', { class: 'hint', text: p && p.status !== 'lista' ? 'Preparando la canción…' : 'Toca "Estoy listo" en tu celular' }),
        p && p.status === 'lista' && p.lyricsError ? h('p', { class: 'hint', text: 'No pude traer la letra (' + p.lyricsError + '). Se verá el video grande.' }) : null));
    ov.hidden = false;
  } else if (ph === 'starting') {
    clear(ov);
    ov.append(h('div', { class: 'box' }, h('div', { class: 'who display', text: st.name }), h('div', { class: 'big-num display', id: 'cd', text: S.countdownN || '' })));
    ov.hidden = false;
  } else if (ph === 'result') {
    clear(ov);
    const stars = typeof st.score === 'number' ? starsFor(st.score) : null;
    ov.append(
      h('div', { class: 'box' },
        h('div', { class: 'who display', text: st.name }),
        h('p', { class: 'hint', text: st.title || '' }),
        typeof st.score === 'number' ? h('div', { class: 'result-score display', text: st.score }) : h('div', { class: 'big display', text: 'Sin calificación' }),
        stars ? h('div', { class: 'stars', text: starsText(stars) }) : null,
        h('p', { text: st.msg || '' }),
        st.duel ? h('div', { class: 'duel ' + st.duel.tipo, text: st.duel.texto }) : null,
        typeof st.score === 'number' ? h('p', { class: 'hint', text: 'Esta calificación mide tu ejecución, no la melodía exacta.' }) : h('p', { class: 'hint', text: 'El micrófono no estaba activo.' })));
    ov.hidden = false;
  } else {
    ov.hidden = true;
  }
}

function fmtRemaining() {
  const st = S.state;
  if (!st || !st.deadline) return '';
  const s = Math.max(0, Math.ceil((st.deadline - now()) / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// ---------------------------------------------------------------------------
// Turnos
// ---------------------------------------------------------------------------
/** Apertura manual de una sala programada (también sirve para abrir antes de la hora). */
async function openRoomNow() {
  if (!S.isHost || !scheduledPending()) return;
  await S.backend.update(rp('meta'), { openedAt: now(), pausedAt: null });
  toast('Sala abierta. ¡A cantar!');
  renderAll();
}

/** Pausa entre canciones: congela la cola sin perder turnos ni marcador. */
async function setPaused(on) {
  if (!S.isHost) return;
  if (on && !['idle', 'result'].includes(phase())) {
    toast('La pausa es entre canciones: espera a que termine la actual.');
    return;
  }
  await S.backend.update(rp('meta'), { pausedAt: on ? now() : null });
  toast(on ? 'Karaoke en pausa.' : 'Karaoke reanudado.');
  renderAll();
}

async function callNext() {
  if (!S.isHost || S.busy) return;
  if (scheduledPending() || paused()) return;
  if (!['idle', 'result'].includes(phase())) return;
  const next = order()[0];
  if (!next) return;
  S.busy = true;
  try {
    const deadline = now() + S.settings.readySeconds * 1000;
    S.pickVideo = false;
    await S.backend.update(rp(), {
      ['queue/' + next.id + '/status']: 'current',
      readyBy: null,
      lyrics: null,
      sync: null,
      live: null,
      state: { phase: 'waiting', qid: next.id, pid: next.pid, name: next.name, title: next.title, artist: next.artist, deadline },
    });
    unlockAudio();
    beep('turno');
    if (S.settings.narrate) speak('Turno de ' + next.name);
    prepareSong({ id: next.id, ...next });
  } finally {
    S.busy = false;
  }
}

async function prepareSong(item) {
  const res = S.resolved[item.songId] || {};
  const p = {
    qid: item.id,
    songId: item.songId,
    title: item.title,
    artist: item.artist,
    videoId: item.videoId || res.videoId || null,
    offset: typeof res.offset === 'number' ? res.offset : 0,
    lines: null,
    plain: null,
    candidates: [],
    candIdx: 0,
    lyricsError: null,
    status: 'preparando',
  };
  S.prepared = p;
  if (S.lyricsView) S.lyricsView.setLines([]);
  renderAll();

  if (!p.videoId && CONFIG.youtubeApiKey) {
    try {
      p.candidates = await searchKaraoke({ key: CONFIG.youtubeApiKey, artist: p.artist, title: p.title, durationHint: null });
      p.videoId = p.candidates[0] ? p.candidates[0].id : null;
    } catch (e) {
      p.videoError = e.message;
    }
  }
  try {
    const l = await fetchLyrics({ artist: p.artist, title: p.title, duration: p.candidates[p.candIdx] ? p.candidates[p.candIdx].durationSec : null });
    p.lines = l.lines && l.lines.length ? l.lines : null;
    p.plain = l.plain;
  } catch (e) {
    p.lyricsError = e.message || 'sin conexión con el servicio de letras';
  }
  if (S.prepared !== p) return;
  p.status = 'lista';
  if (p.videoId && S.player) S.player.load(p.videoId, false);
  await publishLyrics();
  renderAll();
}

async function publishLyrics() {
  const p = S.prepared;
  if (!p || !S.isHost) return;
  await S.backend.set(rp('lyrics'), { qid: p.qid, lines: p.lines ? packLines(p.lines) : null, plain: p.lines ? null : p.plain || null, videoReady: !!p.videoId, offset: p.offset || 0 });
}

function applyVideo(text) {
  const id = parseYouTubeId(text);
  const p = S.prepared;
  if (!id || !p) return false;
  p.videoId = id;
  S.pickVideo = false;
  publishLyrics();
  if (S.player) S.player.load(id, false);
  if (!p.songId.startsWith('custom-')) S.backend.update('resueltas/' + p.songId, { videoId: id, offset: p.offset || 0, at: now() });
  toast('Video guardado para la próxima vez.');
  renderAll();
  return true;
}

function nextCandidate() {
  const p = S.prepared;
  if (!p || !p.candidates.length) return;
  p.candIdx = (p.candIdx + 1) % p.candidates.length;
  p.videoId = p.candidates[p.candIdx].id;
  if (S.player) S.player.load(p.videoId, false);
  toast('Probando: ' + p.candidates[p.candIdx].title.slice(0, 60));
  S.pickVideo = false;
  renderAll();
}

function checkReady() {
  if (!S.isHost || phase() !== 'waiting') return;
  const qid = S.state.qid;
  if (qid && S.readyBy[qid]) startSong();
}

async function startSong() {
  if (!S.isHost || S.busy || phase() !== 'waiting') return;
  const p = S.prepared;
  if (!p || p.qid !== S.state.qid || p.status !== 'lista') {
    toast('Un momento: se está preparando la canción.');
    return;
  }
  if (!p.videoId) {
    S.pickVideo = true;
    toast('Falta el video de karaoke: pega el enlace de YouTube para empezar.', 7000);
    renderAll();
    return;
  }
  S.busy = true;
  try {
    unlockAudio();
    await S.backend.update(rp('state'), { phase: 'starting', deadline: null });
    for (const n of [3, 2, 1]) {
      S.countdownN = n;
      const cd = $('cd');
      if (cd) cd.textContent = n;
      beep('pronto');
      await sleep(1000);
    }
    S.countdownN = 0;
    if (phase() !== 'starting') return; // se canceló
    S.player.play();
  } finally {
    S.busy = false;
  }
}

async function beginSinging() {
  const p = S.prepared;
  S.scoring = S.engine.active;
  if (S.scoring) S.engine.beginScoring(S.settings.difficulty);
  $('liveScore').textContent = S.scoring ? '0' : '–';
  S.lyricsView.setLines(p && p.lines ? p.lines : []);
  S.lyricsView.start();
  await S.backend.update(rp('state'), { phase: 'singing', startedAt: now() });
  startSyncPublisher();
  renderAll();
}

function startSyncPublisher() {
  stopSyncPublisher();
  publishSync();
  S.syncTimer = setInterval(publishSync, 1500);
}

function stopSyncPublisher() {
  if (S.syncTimer) clearInterval(S.syncTimer);
  S.syncTimer = null;
}

function publishSync() {
  const p = S.prepared;
  if (!S.isHost || !p || !S.player) return;
  S.backend.set(rp('sync'), { qid: p.qid, t: Math.round(S.player.time() * 100) / 100, at: now(), playing: S.player.state() === 1, offset: p.offset || 0 });
}

let lastLive = 0;
function publishLive() {
  if (!S.isHost || !S.scoring) return;
  const sum = S.engine.partial();
  S.backend.set(rp('live'), { qid: S.state.qid, score: sum ? sum.score : null, st: S.engine.state, at: now() });
}

async function finishSong(reason) {
  if (!S.isHost || S.busy) return;
  const st = S.state;
  if (!['starting', 'singing'].includes(phase())) return;
  S.busy = true;
  try {
    stopSyncPublisher();
    S.lyricsView.stop();
    const item = S.queue[st.qid] || {};
    const sum = S.scoring ? S.engine.endScoring() : null;
    S.scoring = false;
    try { S.player.pause(); } catch { /* sin reproductor */ }

    const entry = {
      pid: st.pid,
      name: st.name,
      songId: item.songId || '',
      title: item.title || st.title || '',
      artist: item.artist || st.artist || '',
      at: now(),
      score: sum ? sum.score : null,
      difficulty: S.settings.difficulty,
      modo: sum ? 'mic' : 'sin-calificacion',
      fin: reason || 'fin',
    };
    if (sum) entry.det = { firmeza: Math.round(sum.steadiness * 100), centrado: Math.round(sum.centered * 100), variedad: Math.round(sum.variety * 100), presencia: Math.round(sum.presence * 100) };
    const hid = await S.backend.push(rp('history'), entry);
    const hist = sortHistory({ ...S.history, [hid]: entry });
    const duel = duelMessage(hist, { ...entry, id: hid });
    const p = S.prepared;
    if (p && p.songId && !p.songId.startsWith('custom-') && p.videoId) S.backend.update('resueltas/' + p.songId, { videoId: p.videoId, offset: p.offset || 0, at: now() });

    await S.backend.update(rp(), {
      ['queue/' + st.qid + '/status']: 'done',
      ['queue/' + st.qid + '/score']: entry.score,
      sync: null,
      live: null,
      lyrics: null,
      state: {
        phase: 'result',
        qid: st.qid,
        pid: st.pid,
        name: st.name,
        title: entry.title,
        artist: entry.artist,
        score: entry.score,
        msg: typeof entry.score === 'number' ? messageFor(entry.score) : 'Sin calificación esta vez.',
        duel: duel || null,
        until: now() + S.settings.resultSeconds * 1000,
      },
    });
    $('liveScore').textContent = '–';
    if (typeof entry.score === 'number' && entry.score >= 70) celebrate(false);
    S.prepared = null;
    setVideoBig(false);
    S.videoBigManual = false;
  } finally {
    S.busy = false;
  }
}

async function goIdle() {
  await S.backend.update(rp(), { state: { phase: 'idle' }, readyBy: null });
}

async function passCurrent() {
  if (!S.isHost || S.busy || phase() !== 'waiting') return;
  const st = S.state;
  const item = S.queue[st.qid];
  if (!item) return goIdle();
  if (!canPass({ passes: item.passes }, S.settings)) {
    toast(st.name + ' ya usó sus pases: se salta la canción.');
    return skipCurrent();
  }
  S.busy = true;
  try {
    const patch = passPatch(item, sortHistory(S.history).length, S.settings);
    await S.backend.update(rp(), {
      ['queue/' + st.qid + '/status']: patch.status,
      ['queue/' + st.qid + '/holdSlots']: patch.holdSlots,
      ['queue/' + st.qid + '/passedAt']: patch.passedAt,
      ['queue/' + st.qid + '/passes']: patch.passes,
      state: { phase: 'idle' },
      readyBy: null,
      lyrics: null,
    });
    toast(st.name + ' pasó su turno: se recorre ' + S.settings.passSpots + ' lugares.');
    S.prepared = null;
  } finally {
    S.busy = false;
  }
}

async function skipCurrent() {
  if (!S.isHost) return;
  const st = S.state;
  if (!['waiting', 'starting', 'singing'].includes(phase())) return;
  stopSyncPublisher();
  S.lyricsView.stop();
  if (S.scoring) {
    S.engine.endScoring();
    S.scoring = false;
  }
  try { S.player.pause(); } catch { /* sin reproductor */ }
  await S.backend.update(rp(), { ['queue/' + st.qid + '/status']: 'skipped', state: { phase: 'idle' }, readyBy: null, sync: null, live: null, lyrics: null });
  S.prepared = null;
  setVideoBig(false);
  S.videoBigManual = false;
}

async function removeItem(qid) {
  if (!S.isHost || !qid) return;
  if (S.state.qid === qid && ['waiting', 'starting', 'singing'].includes(phase())) return skipCurrent();
  await S.backend.remove(rp('queue/' + qid));
}

function adjustOffset(delta) {
  const p = S.prepared;
  if (!p) return;
  p.offset = Math.round(((p.offset || 0) + delta) * 10) / 10;
  toast('Letra ' + (p.offset >= 0 ? '+' : '') + p.offset.toFixed(1) + ' s');
  // Un solo ajuste compartido: la laptop y todos los celulares colorean igual,
  // y queda guardado para la próxima vez que se cante esta canción.
  publishSync();
  publishLyrics();
  if (p.songId && !p.songId.startsWith('custom-') && p.videoId) {
    S.backend.update('resueltas/' + p.songId, { videoId: p.videoId, offset: p.offset, at: now() });
  }
}

// ---------------------------------------------------------------------------
// Reproductor
// ---------------------------------------------------------------------------
function onPlayerState(code) {
  const ph = phase();
  if (code === 1) {
    if (ph === 'starting') beginSinging();
    else if (ph === 'singing') {
      S.engine.pauseScoring(false);
      publishSync();
    }
  } else if (code === 2 || code === 3) {
    if (ph === 'singing') {
      S.engine.pauseScoring(true);
      publishSync();
    }
  } else if (code === 0) {
    if (ph === 'singing') finishSong('fin');
  }
}

function onPlayerError(code) {
  toast(ERROR_TEXT[code] || 'YouTube no pudo reproducir el video.', 7000);
  if (S.prepared) S.prepared.videoId = null;
  S.pickVideo = true;
  if (phase() === 'starting') S.backend.update(rp('state'), { phase: 'waiting', deadline: now() + S.settings.readySeconds * 1000 });
  renderAll();
}

// ---------------------------------------------------------------------------
// Comandos desde el celular del anfitrión y pases de los cantantes
// ---------------------------------------------------------------------------
async function processCommands(cmds) {
  if (!S.isHost || !cmds) return;
  for (const [id, c] of Object.entries(cmds)) {
    if (S.processed.has(id)) continue;
    S.processed.add(id);
    S.backend.remove(rp('commands/' + id));
    if (c.type === 'pass') {
      if (phase() === 'waiting' && S.state.qid === c.qid && S.queue[c.qid] && S.queue[c.qid].pid === c.pid) await passCurrent();
      continue;
    }
    if (c.type === 'offset') {
      // Quien canta ajusta la letra desde su celular y se aplica también aquí.
      const delta = Number(c.delta);
      if (['waiting', 'starting', 'singing'].includes(phase()) && S.state.qid === c.qid && S.state.pid === c.pid && Number.isFinite(delta) && delta !== 0) {
        adjustOffset(Math.sign(delta) * Math.min(Math.abs(delta), 0.5));
      }
      continue;
    }
    const sig = await sha256hex(S.hostKey + ':' + id + ':' + c.type + ':' + (c.qid || ''));
    if (sig !== c.sig) continue;
    if (c.type === 'open') await openRoomNow();
    else if (c.type === 'pause') await setPaused(true);
    else if (c.type === 'resume') await setPaused(false);
    else if (c.type === 'next') await callNext();
    else if (c.type === 'start') await startSong();
    else if (c.type === 'skip') await skipCurrent();
    else if (c.type === 'finish') await finishSong('anfitrion');
    else if (c.type === 'remove') await removeItem(c.qid);
    else if (c.type === 'passhost') await passCurrent();
    else if (c.type === 'offset-') adjustOffset(-0.5);
    else if (c.type === 'offset+') adjustOffset(0.5);
  }
}

// ---------------------------------------------------------------------------
// Reacciones y ovación
// ---------------------------------------------------------------------------
function onReactions(map) {
  const t = now();
  for (const [id, r] of Object.entries(map || {})) {
    if (S.seenReactions.has(id)) continue;
    S.seenReactions.add(id);
    if (t - r.at > 8000) continue;
    const last = S.lastReactBy[r.pid] || 0;
    if (r.at - last < 900) continue;
    S.lastReactBy[r.pid] = r.at;
    if (r.pid === S.state.pid && ['waiting', 'starting', 'singing'].includes(phase())) continue;
    spawnFloater(r);
    S.recent.push({ pid: r.pid, at: t });
    checkOvation();
  }
}

function spawnFloater(r) {
  const box = $('floaters');
  if (box.children.length > 14) return;
  const el = h('div', { class: 'floater', style: '--x:' + Math.floor(Math.random() * 48) }, r.kind === 'emoji' ? h('b', { text: r.v }) : null, r.kind === 'emoji' ? r.name : r.v + ' ' + r.name);
  box.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function checkOvation() {
  const t = now();
  S.recent = S.recent.filter((x) => t - x.at < 5000);
  const distinct = new Set(S.recent.map((x) => x.pid)).size;
  const audience = Math.max(1, Object.keys(S.people).length - (['waiting', 'starting', 'singing'].includes(phase()) ? 1 : 0));
  const need = Math.max(2, Math.min(3, audience));
  if (distinct >= need && t - S.lastOvation > 15000) {
    S.lastOvation = t;
    celebrate(true);
  }
}

function celebrate(withText) {
  beep('ovacion');
  if (withText) {
    const o = h('div', { class: 'ovation' }, h('span', { class: 'display', text: '¡OVACIÓN!' }));
    $('stage').appendChild(o);
    setTimeout(() => o.remove(), 2700);
  }
  const box = h('div', { class: 'confetti' });
  const colors = ['#ff5c93', '#46e3a4', '#ffc247', '#f6efe2', '#8f9bff'];
  for (let i = 0; i < 70; i++) box.appendChild(h('i', { style: 'left:' + Math.random() * 100 + '%;background:' + colors[i % colors.length] + ';animation-delay:' + Math.random() * 0.8 + 's' }));
  document.body.appendChild(box);
  setTimeout(() => box.remove(), 4500);
}

// ---------------------------------------------------------------------------
// Reloj de la pantalla
// ---------------------------------------------------------------------------
async function tick() {
  if (!S.code) return;
  const t = now();
  const ph = phase();
  const st = S.state;

  if (ph === 'waiting') {
    const ring = $('ring');
    if (ring) ring.textContent = fmtRemaining();
    if (S.isHost && st.deadline && t > st.deadline + 500 && !S.busy) {
      toast('Se acabó el tiempo de ' + st.name + '.');
      await passCurrent();
    }
  } else if (ph === 'result') {
    if (S.isHost && st.until && t > st.until && !S.busy) {
      await goIdle();
      if (S.settings.autoAdvance && !scheduledPending() && !paused()) setTimeout(callNext, 300);
    }
  } else if (ph === 'idle') {
    if (S.isHost && S.settings.autoAdvance && !S.busy && !scheduledPending() && !paused() && order().length) callNext();
  }
  // Cuenta regresiva de la sala programada y canciones que entran a su hora:
  // se refresca la pantalla una vez por minuto o al cruzar una hora de entrada.
  const waiting = waitingItems(S.queue, t);
  const eligibleKey = order().length + ':' + waiting.length;
  if (eligibleKey !== S._eligibleKey) {
    const first = S._eligibleKey === undefined;
    S._eligibleKey = eligibleKey;
    if (!first) renderAll();
  }
  if ((scheduledPending() || paused()) && ph === 'idle' && t - (S._stateRenderAt || 0) > 30000) {
    S._stateRenderAt = t;
    renderAll();
  }

  if (S.isHost && ph === 'singing' && S.scoring && t - lastLive > 1000) {
    lastLive = t;
    publishLive();
  }
  if (S.isHost && t - S.lastPrune > 15000) {
    S.lastPrune = t;
    pruneReactions();
  }
}

async function pruneReactions() {
  const map = await S.backend.get(rp('reactions'));
  if (!map) return;
  const cutoff = now() - 60000;
  for (const [id, r] of Object.entries(map)) if (r.at < cutoff) S.backend.remove(rp('reactions/' + id));
}

// ---------------------------------------------------------------------------
// Motor de voz y cinta de tono
// ---------------------------------------------------------------------------
function setupEngine() {
  const E = S.engine;
  E.threshold = store.get('thr', 0.015);
  E.channel = store.get('channel', 'auto');
  E.volume = store.get('vol', 0.4);
  E.reverb = store.get('rev', 0.2);
  E.outputId = store.get('out', '');
  E.constraints = { echo: store.get('echo', false), ns: store.get('ns', false), agc: store.get('agc', false) };
  let lastScoreText = 0;
  E.onFrame = (f) => {
    if (S.scoring && f.now - lastScoreText > 500) {
      lastScoreText = f.now;
      const p = E.partial();
      if (p) $('liveScore').textContent = p.score;
    }
    const chip = $('toneChip');
    chip.dataset.s = f.state;
    chip.className = 'chip ' + (f.state === 'green' ? 'mint' : f.state === 'voiced' ? 'amber' : '');
    chip.textContent = f.state === 'green' ? 'En tono' : f.state === 'voiced' ? 'Cantando' : 'Escuchando';
  };
  E.onFeedback = (v) => {
    const w = $('micWarn');
    w.hidden = false;
    w.textContent = 'Posible silbido: bajé el volumen de la voz a ' + Math.round(v * 100) + ' %. Aleja el micrófono de la bocina.';
    $('micVol').value = Math.round(v * 100);
    $('micVolVal').textContent = Math.round(v * 100) + ' %';
  };
  E.onLost = () => {
    $('micStatus').textContent = 'El micrófono se desconectó. Revisa el receptor.';
    $('micStatus').className = 'status warn';
    renderTop();
  };
}

const canvas = $('ribbon');
const g = canvas.getContext('2d');
let cw = 0;
let ch = 0;
let dpr = 1;
let viewCenter = 62;
function resizeCanvas() {
  dpr = window.devicePixelRatio || 1;
  cw = Math.max(10, Math.floor(canvas.clientWidth * dpr));
  ch = Math.max(10, Math.floor(canvas.clientHeight * dpr));
  canvas.width = cw;
  canvas.height = ch;
}
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resizeCanvas).observe(canvas);

function drawLoop(ts) {
  requestAnimationFrame(drawLoop);
  if (!cw) resizeCanvas();
  g.clearRect(0, 0, cw, ch);
  const E = S.engine;
  const now2 = performance.now();
  const recent = E.trail.filter((p) => p.midi != null && now2 - p.t < 2500);
  if (recent.length > 5) {
    const mids = recent.map((p) => p.midi).sort((a, b) => a - b);
    viewCenter += (mids[mids.length >> 1] - viewCenter) * 0.05;
  }
  const span = 14;
  const lo = viewCenter - span / 2;
  const hi = viewCenter + span / 2;
  const yOf = (m) => ch - ((m - lo) / (hi - lo)) * ch;
  for (let m = Math.ceil(lo); m <= Math.floor(hi); m++) {
    g.strokeStyle = 'rgba(174,178,220,0.14)';
    g.lineWidth = dpr;
    g.beginPath();
    g.moveTo(0, yOf(m));
    g.lineTo(cw, yOf(m));
    g.stroke();
  }
  const last = E.trail[E.trail.length - 1];
  if (last && last.midi != null && now2 - last.t < 200) {
    const off = E.live.offset() / 100;
    const center = Math.round(last.midi - off) + off;
    const tol = E.live.cfg.tolCenter / 100;
    g.fillStyle = 'rgba(70,227,164,0.16)';
    g.fillRect(0, yOf(center + tol), cw, yOf(center - tol) - yOf(center + tol));
  }
  const windowMs = 6000;
  const xOf = (t) => cw - ((now2 - t) / windowMs) * cw;
  g.lineWidth = 4 * dpr;
  g.lineCap = 'round';
  for (let i = 1; i < E.trail.length; i++) {
    const a = E.trail[i - 1];
    const b = E.trail[i];
    if (a.midi == null || b.midi == null || b.t - a.t > 120) continue;
    g.strokeStyle = b.st === 'green' ? '#46e3a4' : '#ffc247';
    g.beginPath();
    g.moveTo(xOf(a.t), yOf(a.midi));
    g.lineTo(xOf(b.t), yOf(b.midi));
    g.stroke();
  }
}

// ---------------------------------------------------------------------------
// Diálogos
// ---------------------------------------------------------------------------
const thrFromSlider = (v) => 0.002 * Math.pow(10, (v / 100) * 2);
const sliderFromThr = (t) => clamp(Math.round((Math.log10(t / 0.002) / 2) * 100), 0, 100);

async function refreshMicDevices() {
  const E = S.engine;
  if (!navigator.mediaDevices) return;
  const { inputs, outputs } = await E.listDevices();
  const inSel = $('micInput');
  clear(inSel);
  inputs.forEach((d, i) => inSel.append(h('option', { value: d.deviceId, text: d.label || 'Entrada ' + (i + 1) })));
  if (E.deviceId) inSel.value = E.deviceId;
  const outSel = $('micOut');
  clear(outSel);
  outSel.append(h('option', { value: '', text: 'Predeterminada del sistema' }));
  outputs.forEach((d, i) => outSel.append(h('option', { value: d.deviceId, text: d.label || 'Salida ' + (i + 1) })));
  outSel.value = E.outputId || '';
  outSel.disabled = !E.canChooseOutput;
}

async function activateMic(deviceId) {
  const E = S.engine;
  try {
    const info = await E.start(deviceId || store.get('micId', null));
    store.set('micId', E.deviceId);
    await refreshMicDevices();
    const s = info.settings || {};
    const on = [s.echoCancellation && 'eco', s.noiseSuppression && 'ruido', s.autoGainControl && 'volumen automático'].filter(Boolean);
    $('micStatus').textContent = 'Micrófono activo: ' + (info.label || 'sin nombre') + (s.sampleRate ? ' · ' + s.sampleRate + ' Hz' : '') + (s.channelCount ? ' · ' + s.channelCount + (s.channelCount === 1 ? ' canal' : ' canales') : '') + (info.latencyMs ? ' · retardo de salida ~' + info.latencyMs + ' ms' : '') + (on.length ? '. Procesamiento activo: ' + on.join(', ') + '.' : '. Sin procesamiento del navegador.');
    $('micStatus').className = 'status ok';
    $('btnCalib').disabled = false;
    $('chkAmp').disabled = false;
    $('chkAmp').checked = E.amplify;
    $('micWarn').hidden = !on.length;
    if (on.length) $('micWarn').textContent = 'El navegador está procesando la voz (' + on.join(', ') + '). Para calificar mejor, toca Modo calificación limpia.';
  } catch (e) {
    const reasons = {
      NotAllowedError: 'El navegador bloqueó el micrófono. Permite el acceso en el candado de la barra de direcciones.',
      NotFoundError: 'No encontré ningún micrófono. Revisa el receptor.',
      NotReadableError: 'Otra aplicación está usando el micrófono.',
    };
    $('micStatus').textContent = reasons[e.name] || 'No pude activar el micrófono: ' + (e.message || e.name);
    $('micStatus').className = 'status warn';
  }
  renderTop();
}

async function cleanMic() {
  const E = S.engine;
  E.constraints = { echo: false, ns: false, agc: false };
  ['echo', 'ns', 'agc'].forEach((k) => store.set(k, false));
  $('chkEcho').checked = false;
  $('chkNs').checked = false;
  $('chkAgc').checked = false;
  $('chkAmp').checked = E.amplify;
  if (E.active) await activateMic(E.deviceId);
  else E.applyVoice(false);
}

function openSettings() {
  const s = S.settings;
  const schedInput = $('sSched');
  if (schedInput) {
    schedInput.value = toLocalInputValue(S.meta && S.meta.scheduledAt);
    schedInput.disabled = !scheduledPending() && !!(S.meta && S.meta.openedAt);
    $('sSchedHint').textContent = schedInput.disabled
      ? 'La sala ya está abierta: la fecha programada ya no se cambia.'
      : 'Solo se puede cambiar antes de abrir la sala. Déjala vacía para abrir de inmediato al guardar.';
  }
  $('sDiff').value = s.difficulty;
  $('sMaxCons').value = s.maxConsecutive;
  $('sReady').value = s.readySeconds;
  $('sPassSpots').value = s.passSpots;
  $('sMaxPass').value = s.maxPasses;
  $('sMaxPend').value = s.maxPending;
  $('sExplicit').value = s.explicit;
  $('sAuto').checked = !!s.autoAdvance;
  $('sNarrate').checked = !!s.narrate;
  $('dlgSettings').showModal();
}

async function saveSettings() {
  if (!S.isHost) return;
  const num = (id, min, max, d) => clamp(parseInt($(id).value, 10) || d, min, max);
  const patch = {
    difficulty: $('sDiff').value,
    maxConsecutive: num('sMaxCons', 1, 5, 2),
    readySeconds: num('sReady', 10, 300, 60),
    passSpots: num('sPassSpots', 1, 6, 2),
    maxPasses: num('sMaxPass', 0, 5, 2),
    maxPending: num('sMaxPend', 1, 10, 3),
    explicit: $('sExplicit').value,
    autoAdvance: $('sAuto').checked,
    narrate: $('sNarrate').checked,
  };
  await S.backend.update(rp('meta/settings'), patch);
  const schedInput = $('sSched');
  if (schedInput && !schedInput.disabled) {
    const scheduledAt = parseLocalDateTime(schedInput.value);
    if (scheduledAt && scheduledAt > now()) {
      await S.backend.update(rp('meta'), { scheduledAt, openedAt: null, expiresAt: scheduledAt + ROOM_TTL_MS });
    } else if (!scheduledAt && scheduledPending()) {
      await S.backend.update(rp('meta'), { scheduledAt: null, openedAt: now() });
    }
  }
  $('dlgSettings').close();
  toast('Reglas guardadas.');
}

async function openControl() {
  if (!S.isHost) return toast('Este dispositivo no es el anfitrión de la sala.');
  const url = guestUrl(S.code) + '&host=' + encodeURIComponent(S.hostKey);
  drawQr($('qrControl'), url, 480);
  $('dlgControl').showModal();
}

async function deleteRoom(code) {
  if (!confirm('¿Eliminar la sala ' + code + ' para siempre? Se borran su cola, su historial y su marcador. Esto no se puede deshacer.')) return;
  await S.backend.remove('rooms/' + code);
  forgetHostRoom(code);
  if (S.code === code) leaveRoomToStart('Sala ' + code + ' eliminada.');
  else {
    toast('Sala ' + code + ' eliminada.');
    renderMyRooms();
  }
}

async function closeRoom() {
  if (!S.isHost) return;
  if (!confirm('¿Cerrar la sala ' + S.code + '? Los invitados saldrán. La sala se conserva 7 días por si quieres reanudarla con el mismo código; después se elimina.')) return;
  const code = S.code;
  S.unsubs.forEach((u) => u && u());
  S.unsubs = [];
  await markRoomClosed(S.backend, code);
  leaveRoomToStart('Sala ' + code + ' cerrada. Puedes reanudarla durante 7 días.');
}

/** Sale de la sala y regresa a la pantalla de inicio, sin recargar. */
function leaveRoomToStart(message) {
  S.unsubs.forEach((u) => u && u());
  S.unsubs = [];
  S.code = null;
  S.meta = null;
  S.people = {};
  S.queue = {};
  S.history = {};
  S.state = { phase: 'idle' };
  if ($('dlgSettings').open) $('dlgSettings').close();
  $('roomChip').hidden = true;
  $('hostChip').hidden = true;
  $('peopleChip').hidden = true;
  $('roomCode').textContent = '----';
  $('roomUrl').textContent = '';
  const qr = $('qr');
  qr.getContext('2d').clearRect(0, 0, qr.width, qr.height);
  document.title = 'Karaoke: pantalla';
  history.replaceState(null, '', location.pathname);
  renderAll();
  showStart();
  if (message) toast(message, 7000);
}

function wireUi() {
  $('btnCreate').addEventListener('click', createRoom);
  $('hostName').addEventListener('change', () => {
    const name = String($('hostName').value || '').trim().slice(0, 24);
    if (name) store.set('hostName', name);
  });
  $('btnResume').addEventListener('click', () => {
    const last = store.get('lastHostRoom', null);
    if (last) {
      history.replaceState(null, '', '?sala=' + last);
      $('dlgStart').close();
      openRoom(last);
    }
  });
  $('btnMic').addEventListener('click', async () => {
    $('dlgMic').showModal();
    $('chkEcho').checked = S.engine.constraints.echo;
    $('chkNs').checked = S.engine.constraints.ns;
    $('chkAgc').checked = S.engine.constraints.agc;
    $('micChannel').value = S.engine.channel;
    $('micThr').value = sliderFromThr(S.engine.threshold);
    $('micThrVal').textContent = toDb(S.engine.threshold).toFixed(0) + ' dB';
    $('micVol').value = Math.round(S.engine.volume * 100);
    $('micVolVal').textContent = Math.round(S.engine.volume * 100) + ' %';
    $('micRev').value = Math.round(S.engine.reverb * 100);
    $('micRevVal').textContent = Math.round(S.engine.reverb * 100) + ' %';
    if (S.engine.active) refreshMicDevices();
  });
  $('btnMicClose').addEventListener('click', () => $('dlgMic').close());
  $('btnMicOn').addEventListener('click', () => activateMic());
  $('btnMicClean').addEventListener('click', cleanMic);
  $('micInput').addEventListener('change', (e) => activateMic(e.target.value));
  $('micChannel').addEventListener('change', (e) => { S.engine.setChannel(e.target.value); store.set('channel', e.target.value); });
  $('micThr').addEventListener('input', (e) => {
    S.engine.threshold = thrFromSlider(+e.target.value);
    $('micThrVal').textContent = toDb(S.engine.threshold).toFixed(0) + ' dB';
    store.set('thr', S.engine.threshold);
  });
  $('btnCalib').addEventListener('click', async () => {
    $('btnCalib').disabled = true;
    const t = await S.engine.calibrate();
    store.set('thr', t);
    $('micThr').value = sliderFromThr(t);
    $('micThrVal').textContent = toDb(t).toFixed(0) + ' dB';
    $('btnCalib').disabled = false;
  });
  const reopen = async () => {
    const c = S.engine.constraints;
    store.set('echo', c.echo);
    store.set('ns', c.ns);
    store.set('agc', c.agc);
    if (S.engine.active) await activateMic(S.engine.deviceId);
  };
  $('chkEcho').addEventListener('change', (e) => { S.engine.constraints.echo = e.target.checked; reopen(); });
  $('chkNs').addEventListener('change', (e) => { S.engine.constraints.ns = e.target.checked; reopen(); });
  $('chkAgc').addEventListener('change', (e) => { S.engine.constraints.agc = e.target.checked; reopen(); });
  $('chkAmp').addEventListener('change', async (e) => {
    const E = S.engine;
    E.setAmplify(e.target.checked);
    $('micWarn').hidden = true;
    if (e.target.checked && (E.constraints.echo || E.constraints.ns || E.constraints.agc)) {
      E.constraints = { echo: false, ns: false, agc: false };
      ['echo', 'ns', 'agc'].forEach((k) => store.set(k, false));
      $('chkEcho').checked = false;
      $('chkNs').checked = false;
      $('chkAgc').checked = false;
      if (E.active) await activateMic(E.deviceId);
      toast('Apagué eco, supresión de ruido y volumen automático: recortaban la voz con la música de fondo.', 7000);
    }
  });
  $('micVol').addEventListener('input', (e) => { S.engine.setVolume(+e.target.value / 100); $('micVolVal').textContent = e.target.value + ' %'; store.set('vol', S.engine.volume); });
  $('micRev').addEventListener('input', (e) => { S.engine.setReverb(+e.target.value / 100); $('micRevVal').textContent = e.target.value + ' %'; store.set('rev', S.engine.reverb); });
  $('micOut').addEventListener('change', async (e) => {
    try {
      await S.engine.setOutput(e.target.value);
      store.set('out', e.target.value);
    } catch (err) {
      toast('No pude cambiar la salida: ' + err.message);
    }
  });
  setInterval(() => {
    const c = S.engine.ch;
    $('micLevels').textContent = c ? 'Nivel izquierdo ' + toDb(c.l).toFixed(0) + ' dB, derecho ' + toDb(c.r).toFixed(0) + ' dB. Usando: ' + ({ mix: 'mezcla', left: 'izquierdo', right: 'derecho' }[c.cur]) + '.' : S.engine.active ? 'Este receptor entrega un solo canal.' : '';
  }, 400);

  $('btnSettings').addEventListener('click', openSettings);
  $('btnSettingsOk').addEventListener('click', saveSettings);
  $('btnClose').addEventListener('click', closeRoom);
  $('btnDeleteRoom').addEventListener('click', () => { if (S.isHost && S.code) deleteRoom(S.code); });
  $('btnControl').addEventListener('click', openControl);
  $('btnControlOk').addEventListener('click', () => $('dlgControl').close());
  $('btnFull').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  });

  $('btnOpenRoom').addEventListener('click', () => { unlockAudio(); openRoomNow(); });
  $('btnPause').addEventListener('click', () => setPaused(true));
  $('btnResumePause').addEventListener('click', () => setPaused(false));
  $('btnNext').addEventListener('click', () => { unlockAudio(); callNext(); });
  $('btnStart').addEventListener('click', startSong);
  $('btnPass').addEventListener('click', passCurrent);
  $('btnSkip').addEventListener('click', skipCurrent);
  $('btnFinish').addEventListener('click', () => finishSong('anfitrion'));
  $('btnOffMinus').addEventListener('click', () => adjustOffset(-0.5));
  $('btnOffPlus').addEventListener('click', () => adjustOffset(0.5));
  $('btnVideoPick').addEventListener('click', () => { S.pickVideo = true; renderAll(); });
  $('btnMode').addEventListener('click', () => { S.videoBigManual = !S.videoBig; setVideoBig(S.videoBigManual); });

  document.addEventListener('keydown', (e) => {
    if (/input|textarea|select/i.test(e.target.tagName)) return;
    if (e.key === '[') adjustOffset(-0.5);
    if (e.key === ']') adjustOffset(0.5);
  });
}

window.__karaoke = S; // para depurar desde la consola

boot().catch((e) => {
  console.error(e);
  toast('Error al iniciar: ' + (e.message || e), 9000);
});
