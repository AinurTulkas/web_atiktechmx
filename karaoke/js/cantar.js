import { CONFIG } from './config.js';
import { createBackend, genKey, sha256hex, touchRoom, pruneRoomIfExpired, isScheduledPending, isPaused } from './backend.js';
import { DEFAULT_SETTINGS, buildOrder, sortHistory, toList, leaderboard, recentHistory, waitingItems, effectiveAt, firstPositionOfPerson, pendingCount, songTonight, normName } from './queue.js';
import { loadCatalog, searchCatalog, explicitLabel } from './catalog.js';
import { unpackLines } from './lyrics.js';
import { LyricsView } from './lyricsview.js';
import { parseYouTubeId } from './youtube.js';
import { starsFor } from './pitch.js';
import { h, clear, toast, beep, vibrate, unlockAudio, store, starsText, drawQr, guestUrl, fmtDateTime, fmtTime, fmtCountdown } from './ui.js';

const $ = (id) => document.getElementById(id);

const S = {
  code: null,
  backend: null,
  catalog: null,
  me: null,
  meta: null,
  settings: { ...DEFAULT_SETTINGS },
  people: {},
  queue: {},
  history: {},
  state: { phase: 'idle' },
  tab: 'buscar',
  query: '',
  genre: '',
  hostKey: null,
  isHost: false,
  lyrics: null,
  sync: null,
  live: null,
  lyricSubs: [],
  alerted: new Set(),
  lastReact: 0,
  installEvent: null,
  unsubs: [],
  suggested: null,
};

const rp = (p = '') => 'rooms/' + S.code + (p ? '/' + p : '');
const now = () => S.backend.now();
const phase = () => (S.state && S.state.phase) || 'idle';
const myTurn = () => !!S.me && S.state.pid === S.me.pid && ['waiting', 'starting', 'singing'].includes(phase());
const scheduledPending = () => isScheduledPending(S.meta);
const paused = () => isPaused(S.meta);
/** Mi hora de entrada a la cola ("canto después de las…"), si sigue en el futuro. */
function myNotBefore() {
  const person = S.me && S.people[S.me.pid];
  const t = person && person.notBefore;
  return t && t > now() ? t : null;
}

const views = {};
let lyricsView = null;

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------
async function boot() {
  S.backend = await createBackend(CONFIG);
  if (S.backend.error) toast(S.backend.error, 7000);
  else if (S.backend.mode === 'local') toast('Modo local de pruebas: solo funciona entre pestañas de este navegador.', 6000);
  try {
    S.catalog = await loadCatalog('data/catalogo.json');
  } catch (e) {
    toast('No se pudo cargar el catálogo: ' + e.message, 8000);
  }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    S.installEvent = e;
    if (views.lista) updateLista();
  });
  document.addEventListener('pointerdown', unlockAudio, { once: true });

  const params = new URLSearchParams(location.search);
  S.hostKey = params.get('host');
  const code = (params.get('sala') || store.get('lastRoom', '') || '').toUpperCase();
  if (code) await enterRoom(code);
  else showCodeScreen();
}

function showCodeScreen(message) {
  const main = clear($('main'));
  $('tabs').hidden = true;
  $('reactFab').hidden = true;
  const input = h('input', { type: 'text', class: 'code-input', maxlength: '6', placeholder: 'ABCD', autocapitalize: 'characters', autocomplete: 'off', 'aria-label': 'Código de la sala' });
  const go = () => {
    const c = input.value.trim().toUpperCase();
    if (c) enterRoom(c);
  };
  input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
  main.append(
    h('div', { class: 'card' },
      h('h2', { text: 'Entra a la sala' }),
      message ? h('p', { class: 'status warn', text: message }) : null,
      h('p', { class: 'hint', text: 'Escribe el código que ves en la pantalla o escanea el QR.' }),
      input,
      h('button', { class: 'btn big block', type: 'button', onclick: go, text: 'Entrar' })));
}

async function enterRoom(code) {
  const meta = await S.backend.get('rooms/' + code + '/meta');
  if (!meta || (await pruneRoomIfExpired(S.backend, code, meta))) {
    store.del('lastRoom');
    return showCodeScreen(meta ? 'La sala ' + code + ' venció y se eliminó.' : 'La sala ' + code + ' no existe o ya se cerró.');
  }
  S.isHost = false;
  if (S.hostKey) {
    const hash = await sha256hex(S.hostKey);
    S.isHost = hash === meta.hostHash;
    if (!S.isHost) toast('La clave de anfitrión no es válida.');
  }
  if (meta.closedAt && !S.isHost) {
    store.del('lastRoom');
    return showCodeScreen('La sala ' + code + ' ya se cerró. Solo el anfitrión puede reabrirla.');
  }
  // Reconectar extiende la vida de la sala 7 días; si estaba cerrada, el anfitrión la reabre.
  await touchRoom(S.backend, code, { reopen: !!meta.closedAt });
  if (meta.closedAt) toast('Sala ' + code + ' reabierta.');
  S.code = code;
  store.set('lastRoom', code);
  history.replaceState(null, '', '?sala=' + code + (S.hostKey ? '&host=' + encodeURIComponent(S.hostKey) : ''));
  $('roomTag').hidden = false;
  $('roomTag').textContent = 'Sala ' + code;
  $('btnInvite').hidden = false;

  const sub = (path, fn) => S.unsubs.push(S.backend.on(rp(path), fn));
  sub('meta', (v) => {
    if (!v || v.closedAt) {
      S.unsubs.forEach((u) => u && u());
      S.unsubs = [];
      S.code = null;
      S.meta = null;
      $('roomTag').hidden = true;
      $('btnInvite').hidden = true;
      store.del('lastRoom');
      toast('La sala se cerró.');
      return showCodeScreen('La sala se cerró. Solo el anfitrión puede reabrirla.');
    }
    S.meta = v;
    S.settings = { ...DEFAULT_SETTINGS, ...(v.settings || {}) };
    $('roomTag').textContent = 'Sala ' + S.code + (v.hostName ? ' · Anfitrión: ' + v.hostName : '');
    refreshAll();
  });
  let peopleSig = '';
  sub('people', (v) => {
    S.people = v || {};
    checkIdentity();
    const sig = Object.entries(S.people).map(([id, p]) => id + ':' + p.name).join('|');
    if (sig !== peopleSig) {
      peopleSig = sig;
      refreshAll();
    }
  });
  sub('queue', (v) => { S.queue = v || {}; refreshAll(); });
  sub('history', (v) => { S.history = v || {}; refreshAll(); });
  sub('state', (v) => { S.state = v || { phase: 'idle' }; onStateChange(); refreshAll(); });

  // Siempre se confirma el nombre al entrar, aunque ya haya identidad guardada
  // en este celular: así nadie entra con el nombre de otra persona.
  const saved = store.get('me.' + code, null);
  showJoin(saved && saved.name ? saved.name : store.get('lastName', ''));
}

// ---------------------------------------------------------------------------
// Identidad: nombre + sala
// ---------------------------------------------------------------------------
function showJoin(prefill = '') {
  const main = clear($('main'));
  $('tabs').hidden = true;
  $('reactFab').hidden = true;
  const input = h('input', { type: 'text', maxlength: '20', placeholder: 'Tu nombre', autocomplete: 'given-name', 'aria-label': 'Tu nombre', value: prefill });
  const box = h('div', { class: 'card' });
  const go = () => tryJoin(input.value, box, input);
  input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
  box.append(
    h('h2', { text: '¿Cómo te llamas?' }),
    h('p', { class: 'hint', text: prefill ? 'Confirma tu nombre para entrar a esta sala. Si regresas con el mismo nombre, recuperas tu lugar.' : 'Así te anunciamos cuando sea tu turno. Si regresas con el mismo nombre, recuperas tu lugar.' }),
    input,
    h('button', { class: 'btn big block', type: 'button', onclick: go, text: 'Entrar al karaoke' }));
  main.append(box);
  setTimeout(() => input.focus(), 50);
}

async function tryJoin(raw, box, input) {
  const name = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 20);
  if (!name) return toast('Escribe tu nombre.');
  const people = (await S.backend.get(rp('people'))) || {};
  const saved = store.get('me.' + S.code, null);
  if (saved && people[saved.pid] && normName(people[saved.pid].name) === normName(name)) {
    return adopt(saved.pid, people[saved.pid].name);
  }
  const same = Object.entries(people).find(([, p]) => normName(p.name) === normName(name));
  if (same) {
    clear(box);
    box.append(
      h('h2', { text: 'Ya hay un ' + same[1].name + ' en la sala' }),
      h('p', { class: 'hint', text: '¿Eres tú volviendo a entrar, o es otra persona?' }),
      h('button', { class: 'btn block mint', type: 'button', onclick: () => adopt(same[0], same[1].name), text: 'Soy yo, recuperar mi lugar' }),
      h('button', { class: 'btn block ghost', type: 'button', onclick: () => createPerson(uniqueName(name, people)), text: 'Soy otra persona: usar "' + uniqueName(name, people) + '"' }),
      h('button', { class: 'btn block ghost', type: 'button', onclick: () => showJoin(name), text: 'Cambiar el nombre' }));
    return;
  }
  createPerson(name);
}

function uniqueName(name, people) {
  let n = 2;
  const taken = new Set(Object.values(people).map((p) => normName(p.name)));
  while (taken.has(normName(name + ' ' + n))) n++;
  return name + ' ' + n;
}

async function createPerson(name) {
  const pid = genKey();
  await S.backend.set(rp('people/' + pid), { name, joinedAt: now(), lastSeen: now() });
  S.me = { pid, name };
  store.set('me.' + S.code, S.me);
  store.set('lastName', name);
  startApp();
}

function adopt(pid, name) {
  S.me = { pid, name };
  store.set('me.' + S.code, S.me);
  store.set('lastName', name);
  S.backend.update(rp('people/' + pid), { lastSeen: now() });
  startApp();
}

function checkIdentity() {
  // Si borraron a la persona de la sala (sala reiniciada), pedimos el nombre otra vez.
  if (S.me && Object.keys(S.people).length && !S.people[S.me.pid] && views.buscar) {
    S.me = null;
    store.del('me.' + S.code);
    Object.keys(views).forEach((k) => delete views[k]);
    showJoin();
  }
}

// ---------------------------------------------------------------------------
// Interfaz principal
// ---------------------------------------------------------------------------
function startApp() {
  $('meTag').hidden = false;
  $('meTag').textContent = S.me.name;
  buildViews();
  buildTabs();
  setTab(myTurn() ? 'letra' : S.tab);
  buildReactions();
  $('btnInvite').addEventListener('click', () => {
    if (!S.code) return;
    const url = guestUrl(S.code);
    drawQr($('qrInvite'), url, 520);
    $('inviteCode').textContent = S.code;
    $('inviteUrl').textContent = url.replace(/^https?:\/\//, '');
    $('dlgInvite').showModal();
  });
  $('btnInviteClose').addEventListener('click', () => $('dlgInvite').close());
  // Refresco suave: cuenta regresiva, pausa y canciones que entran a su hora.
  setInterval(() => { if (S.me && views.buscar) refreshAll(); }, 15000);
  setInterval(() => S.backend.update(rp('people/' + S.me.pid), { lastSeen: now() }), 20000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) S.backend.update(rp('people/' + S.me.pid), { lastSeen: now() });
  });
  refreshAll();
}

const TABS = [['buscar', 'Buscar'], ['lista', 'Mi lista'], ['cola', 'Cola'], ['marcador', 'Marcador'], ['letra', 'Letra']];

function buildTabs() {
  const nav = clear($('tabs'));
  const tabs = S.isHost ? [...TABS, ['control', 'Control']] : TABS;
  nav.className = 'tabs' + (tabs.length > 4 ? ' five' : '');
  nav.style.gridTemplateColumns = 'repeat(' + tabs.length + ', 1fr)';
  tabs.forEach(([id, label]) => nav.append(h('button', { type: 'button', role: 'tab', id: 'tab-' + id, 'aria-selected': 'false', onclick: () => setTab(id), text: label })));
  nav.hidden = false;
}

function setTab(id) {
  S.tab = id;
  letraSig = '';
  for (const [k, v] of Object.entries(views)) v.hidden = k !== id;
  document.querySelectorAll('#tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.id === 'tab-' + id)));
  updateLyricSubs();
  refreshAll();
  window.scrollTo({ top: 0 });
}

function buildViews() {
  const main = clear($('main'));
  main.append(h('div', { id: 'bannerBox' }));
  for (const [id] of [...TABS, ['control']]) {
    if (id === 'control' && !S.isHost) continue;
    views[id] = h('section', { id: 'view-' + id, class: 'view', hidden: true });
    main.append(views[id]);
  }
  buildBuscar();
  buildLetra();
}

function refreshAll() {
  if (!S.me || !views.buscar) return;
  evaluateAlerts();
  renderBanner();
  updateBuscar();
  updateLista();
  updateCola();
  updateMarcador();
  updateLetra();
  if (S.isHost) updateControl();
  $('reactFab').hidden = myTurn();
  if (myTurn()) $('reactSheet').hidden = true;
}

// ---------------------------------------------------------------------------
// Orden y avisos
// ---------------------------------------------------------------------------
function order() {
  const hist = sortHistory(S.history);
  const cur = ['waiting', 'starting', 'singing'].includes(phase()) && S.state.qid && S.queue[S.state.qid] ? { id: S.state.qid, ...S.queue[S.state.qid] } : null;
  return buildOrder(S.queue, hist, cur, S.settings, now());
}

function notify(title, body) {
  try {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready.then((r) => r.showNotification(title, { body, icon: 'icons/icon-192.png', tag: 'karaoke-turno' })).catch(() => {});
    } else new Notification(title, { body });
  } catch {
    /* sin notificaciones */
  }
}

function evaluateAlerts() {
  if (!S.me) return;
  if (myTurn() && phase() === 'waiting') {
    const key = 'turn:' + S.state.qid;
    if (!S.alerted.has(key)) {
      S.alerted.add(key);
      beep('turno');
      vibrate([300, 150, 300, 150, 600]);
      notify('¡Es tu turno!', S.state.title || '');
      setTab('letra');
    }
    return;
  }
  const pos = firstPositionOfPerson(order(), S.me.pid);
  if (pos !== null && pos <= 2) {
    const item = order()[pos - 1];
    const key = 'soon:' + item.id;
    if (!S.alerted.has(key)) {
      S.alerted.add(key);
      beep('pronto');
      vibrate([200, 100, 200]);
      notify(pos === 1 ? '¡Eres el siguiente!' : 'Ya casi te toca', item.title);
    }
  }
}

function onStateChange() {
  if (myTurn() && S.tab !== 'letra') setTab('letra');
  updateLyricSubs();
}

function renderBanner() {
  const box = clear($('bannerBox'));
  if (!S.me) return;
  const ph = phase();
  if (ph === 'result' && S.state.pid === S.me.pid && S.tab !== 'letra') {
    box.append(h('div', { class: 'banner turn' }, h('h2', { text: 'Tu calificación: ' + (typeof S.state.score === 'number' ? S.state.score : 'sin calificar') }), h('button', { class: 'btn ghost', type: 'button', onclick: () => setTab('letra'), text: 'Ver el resultado' })));
    return;
  }
  if (myTurn()) {
    if (S.tab !== 'letra') box.append(h('div', { class: 'banner turn' }, h('h2', { text: ph === 'singing' ? 'Estás cantando' : '¡Es tu turno!' }), h('button', { class: 'btn', type: 'button', onclick: () => setTab('letra'), text: 'Ir a mi turno' })));
    return;
  }
  if (scheduledPending()) {
    box.append(h('div', { class: 'banner info' },
      h('h2', { text: 'Sala programada' }),
      h('p', { text: 'Empieza el ' + fmtDateTime(S.meta.scheduledAt) + ' (' + fmtCountdown(S.meta.scheduledAt, now()) + '). Apunta tus canciones desde ahora: los turnos se van armando y el anfitrión abre la sala.' })));
    return;
  }
  if (paused()) {
    box.append(h('div', { class: 'banner info' },
      h('h2', { text: 'En pausa' }),
      h('p', { text: 'La cola y tu lugar se conservan. En cuanto el anfitrión reanude, sigue el karaoke.' })));
    return;
  }
  const ord = order();
  const pos = firstPositionOfPerson(ord, S.me.pid);
  if (pos !== null && pos <= 2) {
    box.append(h('div', { class: 'banner soon' }, h('h2', { text: pos === 1 ? '¡Eres el siguiente!' : 'Ya casi te toca' }), h('p', { text: ord[pos - 1].title + (pos === 1 ? '. Ve preparándote.' : '. Vas después del siguiente.') })));
  }
}

// ---------------------------------------------------------------------------
// Buscar y apuntar
// ---------------------------------------------------------------------------
function notBeforeCard() {
  const card = h('div', { class: 'card notbefore-card', id: 'notBeforeCard' });
  const current = myNotBefore();
  card.append(h('h2', { text: '¿A qué hora empiezas a cantar?' }));
  if (current) {
    card.append(
      h('p', { class: 'hint', text: 'Tus canciones entran a la cola el ' + fmtDateTime(current) + ', en el lugar que les toque, sin brincar a nadie.' }),
      h('button', { class: 'btn ghost block', type: 'button', text: 'Quitar la hora: entro desde ya', onclick: () => setMyNotBefore(null) }));
  } else {
    const input = h('input', { type: 'time', 'aria-label': 'Hora desde la que cantas' });
    card.append(
      h('p', { class: 'hint', text: 'Opcional. Si llegas tarde, di por ejemplo 9:30 p. m.: tus canciones se suman a la cola a esa hora y se les asigna turno, sin brincarse a los demás.' }),
      h('div', { class: 'row' }, input,
        h('button', { class: 'btn', type: 'button', text: 'Guardar hora', onclick: () => {
          const t = timeToTimestamp(input.value);
          if (!t) return toast('Elige una hora.');
          setMyNotBefore(t);
        } })));
  }
  return card;
}

/** "21:30" a fecha/hora: el día de la sala programada (o hoy); si ya pasó, mañana. */
function timeToTimestamp(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value || '');
  if (!m) return null;
  const reference = Math.max(now(), (S.meta && S.meta.scheduledAt) || 0);
  const d = new Date(reference);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (d.getTime() <= reference) d.setDate(d.getDate() + 1);
  return d.getTime();
}

async function setMyNotBefore(t) {
  await S.backend.update(rp('people/' + S.me.pid), { notBefore: t || null });
  // La hora también aplica a las canciones que ya apunté y siguen en cola.
  const mine = toList(S.queue).filter((i) => i.pid === S.me.pid && i.status === 'queued');
  for (const it of mine) await S.backend.update(rp('queue/' + it.id), { notBefore: t || null });
  toast(t ? 'Listo: entras a la cola el ' + fmtDateTime(t) + '.' : 'Listo: tus canciones entran a la cola desde ya.');
  refreshAll();
}

function buildBuscar() {
  const v = views.buscar;
  const input = h('input', { type: 'search', id: 'q', placeholder: 'Busca una canción o un artista', autocomplete: 'off', 'aria-label': 'Buscar canción' });
  input.addEventListener('input', () => { S.query = input.value; updateBuscar(); });
  v.append(
    h('div', { id: 'notBeforeBox' }),
    input,
    h('div', { class: 'chips', id: 'genreChips' }),
    h('div', { class: 'songs', id: 'results' }),
    customForm());
}

function updateBuscar() {
  const nbBox = $('notBeforeBox');
  if (nbBox) { clear(nbBox); nbBox.append(notBeforeCard()); }
  if (!S.catalog) return;
  const chips = clear($('genreChips'));
  const mk = (label, val) => h('button', { type: 'button', 'aria-pressed': String(S.genre === val), onclick: () => { S.genre = val; updateBuscar(); }, text: label });
  chips.append(mk('Todas', ''), ...S.catalog.generos.map((g) => mk(g, g)));

  const box = clear($('results'));
  const policy = S.settings.explicit;
  let list;
  if (!S.query.trim() && !S.genre) {
    if (!S.suggested) {
      const pool = searchCatalog(S.catalog.songs, '', { policy, limit: 1000 });
      S.suggested = [...pool].sort(() => Math.random() - 0.5).slice(0, 12).map((s) => s.id);
    }
    list = S.suggested.map((id) => S.catalog.byId[id]).filter(Boolean);
    box.append(h('p', { class: 'hint', text: 'Sugeridas. Escribe para buscar entre ' + S.catalog.songs.length + ' canciones.' }));
  } else {
    list = searchCatalog(S.catalog.songs, S.query, { genre: S.genre, policy, limit: 50 });
    if (!list.length) box.append(h('p', { class: 'hint', text: 'No encontré esa canción. Puedes agregarla con un enlace de YouTube.' }));
  }
  const mine = new Set(toList(S.queue).filter((i) => i.pid === S.me.pid && i.status === 'queued').map((i) => i.songId));
  const hist = sortHistory(S.history);
  for (const s of list) {
    const t = songTonight(S.queue, hist, s.id, S.me.pid);
    const tags = [];
    if (mine.has(s.id)) tags.push(h('span', { class: 'chip mint', text: 'En tu lista' }));
    if (s.x) tags.push(h('span', { class: 'chip coral', text: explicitLabel(s) }));
    if (t.cantada) tags.push(h('span', { class: 'chip amber', text: t.cantada.name + ' sacó ' + t.cantada.score + ': ¡a superarlo!' }));
    else if (t.enCola.length) tags.push(h('span', { class: 'chip amber', text: 'En cola: ' + t.enCola.join(', ') }));
    box.append(
      h('div', { class: 'song' + (mine.has(s.id) ? ' mine' : '') },
        h('div', { class: 'song-main' }, h('div', { class: 't', text: s.t }), h('div', { class: 'a', text: s.a + (s.c ? ' con ' + s.c : '') }), tags.length ? h('div', { class: 'tags' }, tags) : null),
        h('button', { class: 'btn small', type: 'button', disabled: mine.has(s.id), onclick: () => addSong(s), text: mine.has(s.id) ? 'Listo' : 'Apuntar' })));
  }

}

function customForm() {
  const wrap = h('details', { class: 'card' }, h('summary', { text: 'Agregar por enlace de YouTube' }));
  const link = h('input', { type: 'url', placeholder: 'Enlace del video de karaoke' });
  const title = h('input', { type: 'text', placeholder: 'Nombre de la canción', maxlength: '60' });
  const artist = h('input', { type: 'text', placeholder: 'Artista (opcional)', maxlength: '60' });
  wrap.append(
    h('div', { class: 'field', style: 'margin-top:10px' }, link, title, artist,
      h('button', { class: 'btn block', type: 'button', text: 'Apuntar esta canción', onclick: () => {
        const id = parseYouTubeId(link.value);
        if (!id) return toast('No reconocí ese enlace de YouTube.');
        if (!title.value.trim()) return toast('Escribe el nombre de la canción.');
        addSong({ id: 'custom-' + genKey(), t: title.value.trim(), a: artist.value.trim() || 'Sin artista', x: 0 }, id);
      } })));
  return wrap;
}

async function addSong(song, videoId) {
  if (pendingCount(S.queue, S.me.pid) >= S.settings.maxPending) return toast('Ya tienes ' + S.settings.maxPending + ' canciones pendientes. Espera a cantar una.');
  const dup = toList(S.queue).some((i) => i.pid === S.me.pid && i.status === 'queued' && i.songId === song.id);
  if (dup) return toast('Esa canción ya está en tu lista.');
  const item = { pid: S.me.pid, name: S.me.name, songId: song.id, title: song.t, artist: song.a, x: song.x || 0, addedAt: now(), status: 'queued', passes: 0 };
  const notBefore = myNotBefore();
  if (notBefore) item.notBefore = notBefore;
  if (videoId) item.videoId = videoId;
  await S.backend.push(rp('queue'), item);
  toast('Apuntada: ' + song.t);
  if (notBefore) {
    setTimeout(() => toast('Entra a la cola el ' + fmtDateTime(notBefore) + ', en el lugar que le toque.'), 600);
  } else if (scheduledPending()) {
    setTimeout(() => toast('La sala abre el ' + fmtDateTime(S.meta.scheduledAt) + '; tu turno ya quedó armado.'), 600);
  } else {
    const pos = firstPositionOfPerson(order(), S.me.pid);
    if (pos) setTimeout(() => toast('Tu primer turno va en el lugar ' + pos + '.'), 600);
  }
}

// ---------------------------------------------------------------------------
// Mi lista, cola y marcador
// ---------------------------------------------------------------------------
function updateLista() {
  const v = clear(views.lista);
  const ord = order();
  const mine = toList(S.queue).filter((i) => i.pid === S.me.pid && i.status === 'queued').sort((a, b) => a.addedAt - b.addedAt);
  v.append(h('h2', { text: 'Mi lista' }));
  if (!mine.length) v.append(h('p', { class: 'hint', text: 'Todavía no apuntas ninguna canción. Ve a Buscar.' }));
  const songs = h('div', { class: 'songs' });
  for (const it of mine) {
    const pos = ord.findIndex((x) => x.id === it.id) + 1;
    songs.append(h('div', { class: 'song mine' },
      h('div', { class: 'song-main' }, h('div', { class: 't', text: it.title }), h('div', { class: 'a', text: it.artist }),
        (it.holdSlots || effectiveAt(it) > now()) ? h('div', { class: 'tags' },
          it.holdSlots ? h('span', { class: 'chip amber', text: 'Pasaste tu turno' }) : null,
          effectiveAt(it) > now() ? h('span', { class: 'chip amber', text: 'Entra a la cola el ' + fmtDateTime(it.notBefore) }) : null) : null),
      h('div', { class: 'row' }, h('span', { class: 'pos display', text: pos || '–', title: 'Lugar en la cola' }), h('button', { class: 'btn ghost small', type: 'button', onclick: () => S.backend.remove(rp('queue/' + it.id)), text: 'Quitar' }))));
  }
  v.append(songs);

  const done = sortHistory(S.history).filter((x) => x.pid === S.me.pid).reverse();
  if (done.length) {
    v.append(h('h2', { text: 'Lo que ya cantaste' }));
    const d = h('div', { class: 'songs' });
    done.forEach((x) => d.append(h('div', { class: 'song' }, h('div', { class: 'song-main' }, h('div', { class: 't', text: x.title }), h('div', { class: 'a', text: x.artist })), h('span', { class: 'pos display', text: typeof x.score === 'number' ? x.score : '–' }))));
    v.append(d);
  }

  v.append(installCard());
}

function installCard() {
  const standalone = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const card = h('div', { class: 'card install' }, h('h2', { text: 'Tenla a la mano' }));
  if (standalone) {
    card.append(h('p', { class: 'hint', text: 'Ya tienes la app instalada.' }));
  } else {
    card.append(h('p', { class: 'hint', text: 'Instalarla es opcional: puedes cantar sin hacerlo. Con ella instalada, el celular te avisa mejor cuando se acerca tu turno.' }));
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
    if (S.installEvent) card.append(h('button', { class: 'btn block', type: 'button', text: 'Instalar la app', onclick: async () => { S.installEvent.prompt(); await S.installEvent.userChoice; S.installEvent = null; updateLista(); } }));
    else if (ios) card.append(h('ol', null, h('li', { text: 'Abre esta página en Safari.' }), h('li', { text: 'Toca el botón Compartir (el cuadro con la flecha).' }), h('li', { text: 'Elige "Agregar a pantalla de inicio" y luego "Agregar".' })));
    else card.append(h('p', { class: 'hint', text: 'En Chrome: menú de tres puntos, "Instalar app" o "Agregar a la pantalla de inicio".' }));
  }
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    card.append(h('button', { class: 'btn ghost block', type: 'button', text: 'Activar avisos de turno', onclick: async () => { await Notification.requestPermission(); updateLista(); } }));
  }
  card.append(h('p', { class: 'hint', text: 'Los avisos funcionan mientras esta página siga abierta. La pantalla grande también dice tu nombre.' }));
  return card;
}

function updateCola() {
  const v = clear(views.cola);
  v.append(h('h2', { text: 'Cola de cantantes' }));
  const ph = phase();
  if (['waiting', 'starting', 'singing'].includes(ph)) {
    v.append(h('div', { class: 'banner info' }, h('p', { class: 'hint', text: ph === 'singing' ? 'Cantando ahora' : 'Turno de' }), h('h2', { text: S.state.name }), h('p', { text: S.state.title })));
  }
  if (scheduledPending()) v.append(h('p', { class: 'hint', text: 'Sala programada para el ' + fmtDateTime(S.meta.scheduledAt) + '. Los turnos ya se están armando.' }));
  if (paused()) v.append(h('p', { class: 'hint', text: 'En pausa: la cola se conserva tal cual.' }));
  const ord = order();
  if (!ord.length) v.append(h('p', { class: 'hint', text: 'No hay nadie esperando.' }));
  const songs = h('div', { class: 'songs' });
  ord.slice(0, 20).forEach((it, i) => songs.append(h('div', { class: 'song' + (it.pid === S.me.pid ? ' mine' : '') }, h('div', { class: 'song-main' }, h('div', { class: 't', text: it.name }), h('div', { class: 'a', text: it.title + ', ' + it.artist })), h('span', { class: 'pos display', text: i + 1 }))));
  v.append(songs);
  const waiting = waitingItems(S.queue, now());
  if (waiting.length) {
    v.append(h('h2', { text: 'Entran a la cola a su hora' }));
    const w = h('div', { class: 'songs' });
    waiting.slice(0, 20).forEach((it) => w.append(h('div', { class: 'song' + (it.pid === S.me.pid ? ' mine' : '') }, h('div', { class: 'song-main' }, h('div', { class: 't', text: it.name }), h('div', { class: 'a', text: it.title + ', ' + it.artist })), h('span', { class: 'chip amber', text: fmtTime(it.notBefore) }))));
    v.append(w);
    v.append(h('p', { class: 'hint', text: 'A esa hora se suman a la cola y se les asigna turno, sin brincarse a nadie.' }));
  }
  v.append(h('p', { class: 'hint', text: 'Nadie canta más de ' + S.settings.maxConsecutive + ' seguidas si hay alguien esperando.' }));
}

function updateMarcador() {
  const v = clear(views.marcador);
  const hist = sortHistory(S.history);
  v.append(h('h2', { text: 'Últimas calificaciones' }));
  const last = recentHistory(hist, 5);
  if (!last.length) v.append(h('p', { class: 'hint', text: 'Aún no hay calificaciones.' }));
  const recent = h('div', { class: 'songs' });
  last.forEach((e) => recent.append(h('div', { class: 'song' + (e.pid === S.me.pid ? ' mine' : '') },
    h('div', { class: 'song-main' }, h('div', { class: 't', text: e.name }), h('div', { class: 'a', text: e.title + (e.artist ? ', ' + e.artist : '') + (typeof e.score === 'number' ? ' · ' + starsText(starsFor(e.score)) : ' · sin calificar') })),
    h('span', { class: 'pos display', text: typeof e.score === 'number' ? e.score : '–' }))));
  v.append(recent);
  v.append(h('h2', { text: 'Marcador de la noche' }));
  const lb = leaderboard(hist, 10);
  if (!lb.length) v.append(h('p', { class: 'hint', text: 'Aún no hay calificaciones.' }));
  const songs = h('div', { class: 'songs' });
  lb.forEach((e, i) => songs.append(h('div', { class: 'song' + (e.pid === S.me.pid ? ' mine' : '') }, h('div', { class: 'song-main' }, h('div', { class: 't', text: i + 1 + '. ' + e.name }), h('div', { class: 'a', text: e.title + ', ' + e.artist })), h('span', { class: 'pos display', text: e.score }))));
  v.append(songs);

  // Duelos: canciones cantadas por varias personas
  const bySong = new Map();
  for (const x of hist) if (typeof x.score === 'number') (bySong.get(x.songId) || bySong.set(x.songId, []).get(x.songId)).push(x);
  const duels = [...bySong.values()].map((arr) => {
    const best = new Map();
    arr.forEach((x) => { if (!best.has(x.pid) || x.score > best.get(x.pid).score) best.set(x.pid, x); });
    return [...best.values()].sort((a, b) => b.score - a.score);
  }).filter((a) => a.length >= 2);
  if (duels.length) {
    v.append(h('h2', { text: 'Duelos' }));
    const d = h('div', { class: 'songs' });
    duels.slice(-6).reverse().forEach((a) => d.append(h('div', { class: 'song' }, h('div', { class: 'song-main' }, h('div', { class: 't', text: a[0].title }), h('div', { class: 'a', text: a.map((x) => x.name + ' ' + x.score).join('  ·  ') })), h('span', { class: 'chip mint', text: 'Gana ' + a[0].name }))));
    v.append(d);
  }
}

// ---------------------------------------------------------------------------
// Letra en el celular, sincronizada con la laptop
// ---------------------------------------------------------------------------
function needLyrics() {
  return !!S.me && (S.tab === 'letra' || myTurn());
}

function updateLyricSubs() {
  const need = needLyrics();
  if (need && !S.lyricSubs.length) {
    S.lyricSubs.push(S.backend.on(rp('lyrics'), (v) => { S.lyrics = v; applyLyrics(); updateLetra(); }));
    S.lyricSubs.push(S.backend.on(rp('sync'), (v) => { S.sync = v; showSharedOffset(); }));
    S.lyricSubs.push(S.backend.on(rp('live'), (v) => { S.live = v; updateLive(); }));
  } else if (!need && S.lyricSubs.length) {
    S.lyricSubs.forEach((u) => u && u());
    S.lyricSubs = [];
    if (lyricsView) lyricsView.stop();
  }
}

function lyricTime() {
  const s = S.sync;
  if (!s || !S.lyrics || S.lyrics.qid !== s.qid) return 0;
  const base = s.playing ? s.t + (now() - s.at) / 1000 : s.t;
  // Un solo ajuste para todos: el que publica la pantalla grande. Si en el
  // celular se adelanta o atrasa la letra, cambia también en la laptop.
  return base + (s.offset || 0);
}

function buildLetra() {
  const v = views.letra;
  v.append(
    h('div', { id: 'letraHead' }),
    h('div', { id: 'letraAction' }),
    h('div', { class: 'phone-lyrics', id: 'phoneLyrics', hidden: true }),
    h('div', { id: 'letraLive' }),
    h('div', { class: 'sync-tools', id: 'syncTools', hidden: true },
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => adjustSharedOffset(-0.1), text: 'Letra −0.1 s' }),
      h('span', { class: 'hint', id: 'adjVal' }),
      h('button', { class: 'btn ghost small', type: 'button', onclick: () => adjustSharedOffset(0.1), text: 'Letra +0.1 s' })),
    h('div', { id: 'letraNote' }));
  lyricsView = new LyricsView($('phoneLyrics'), lyricTime, { before: 0, after: 2 });
}

/** Ajuste de letra vigente: el compartido que publica la pantalla grande. */
function sharedOffset() {
  if (S.sync && S.sync.qid === S.state.qid && typeof S.sync.offset === 'number') return S.sync.offset;
  if (S.lyrics && S.lyrics.qid === S.state.qid && typeof S.lyrics.offset === 'number') return S.lyrics.offset;
  return 0;
}

function showSharedOffset() {
  const el = $('adjVal');
  if (!el) return;
  const v = sharedOffset();
  el.textContent = 'Ajuste ' + (v >= 0 ? '+' : '') + v.toFixed(1) + ' s (en la laptop también)';
}

/**
 * Adelanta o atrasa el coloreado de la letra para TODOS: se manda el ajuste a
 * la pantalla grande, que lo aplica, lo publica a los celulares y lo guarda
 * para la próxima vez que se cante esta canción.
 */
async function adjustSharedOffset(delta) {
  if (!myTurn()) {
    toast('El ajuste de la letra lo hace quien está cantando, y se aplica también en la laptop.');
    return;
  }
  const id = genKey();
  await S.backend.set(rp('commands/' + id), { type: 'offset', delta, qid: S.state.qid, pid: S.me.pid, at: now() });
  toast(delta > 0 ? 'Letra adelantada 0.1 s en el celular y en la laptop.' : 'Letra atrasada 0.1 s en el celular y en la laptop.');
}

function applyLyrics() {
  if (!lyricsView) return;
  if (S.lyrics && S.lyrics.lines) {
    lyricsView.setLines(unpackLines(S.lyrics.lines));
    lyricsView.start();
  } else {
    lyricsView.setLines([]);
    lyricsView.stop();
  }
}

async function sendReady() {
  if (!myTurn() || phase() !== 'waiting') return;
  unlockAudio();
  await S.backend.set(rp('readyBy/' + S.state.qid), true);
  toast('¡Listo! Ya sale la música.');
}

async function sendPass() {
  if (!myTurn() || phase() !== 'waiting') return;
  const id = genKey();
  await S.backend.set(rp('commands/' + id), { type: 'pass', qid: S.state.qid, pid: S.me.pid, at: now() });
  toast('Pasaste tu turno: te recorres ' + S.settings.passSpots + ' lugares.');
}

let readyTick = null;
let letraSig = '';
function updateLetra() {
  if (!views.letra || views.letra.hidden) return;
  const ph = phase();
  const sig = JSON.stringify([ph, scheduledPending(), paused(), S.state.qid, S.state.pid, S.state.score, S.state.deadline, S.me && S.me.pid, !!(S.lyrics && S.lyrics.qid === S.state.qid), !!(S.lyrics && S.lyrics.lines), !!(S.lyrics && S.lyrics.plain), S.lyrics && S.lyrics.videoReady, S.settings.passSpots, sharedOffset()]);
  if (sig === letraSig) return;
  letraSig = sig;
  const head = clear($('letraHead'));
  const act = clear($('letraAction'));
  const note = clear($('letraNote'));
  const live = clear($('letraLive'));
  const mine = myTurn();
  const lyr = $('phoneLyrics');
  const syncT = $('syncTools');
  showSharedOffset();

  if (ph === 'result' && S.state.pid === S.me.pid) {
    lyr.hidden = true;
    syncT.hidden = true;
    const st = S.state;
    const stars = typeof st.score === 'number' ? starsFor(st.score) : null;
    head.append(h('div', { class: 'banner turn' },
      h('p', { text: st.title }),
      typeof st.score === 'number' ? h('div', { class: 'me-score display', text: st.score }) : h('h2', { text: 'Sin calificación' }),
      stars ? h('div', { class: 'stars', text: starsText(stars) }) : null,
      h('p', { text: st.msg || '' }),
      st.duel ? h('p', { text: st.duel.texto }) : null));
    return;
  }

  if (!['waiting', 'starting', 'singing'].includes(ph)) {
    lyr.hidden = true;
    syncT.hidden = true;
    const idleTitle = scheduledPending() ? 'Sala programada' : paused() ? 'En pausa' : 'Nadie está cantando ahora';
    const idleText = scheduledPending()
      ? 'Empieza el ' + fmtDateTime(S.meta.scheduledAt) + '. Apunta tus canciones en Buscar; aquí verás la letra cuando empiece.'
      : paused()
        ? 'La cola se conserva. Aquí verás la letra en cuanto el anfitrión reanude.'
        : 'Aquí verás la letra cuando alguien cante. Si te toca a ti, aparece solita.';
    head.append(h('div', { class: 'banner info' }, h('h2', { text: idleTitle }), h('p', { class: 'hint', text: idleText })));
    return;
  }

  head.append(h('div', { class: 'banner info' }, h('p', { class: 'hint', text: ph === 'singing' ? 'Cantando ahora' : 'Turno de' }), h('h2', { text: S.state.name }), h('p', { text: S.state.title })));

  if (mine && ph === 'waiting') {
    const left = Math.max(0, Math.ceil(((S.state.deadline || 0) - now()) / 1000));
    act.append(h('div', { class: 'banner turn' },
      h('h2', { text: '¡Es tu turno!' }),
      h('div', { class: 'count display', id: 'readyCount', text: Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') }),
      h('button', { class: 'btn big block', type: 'button', onclick: sendReady, text: 'Estoy listo' }),
      h('button', { class: 'btn ghost block', type: 'button', onclick: sendPass, text: 'Pasar mi turno' }),
      h('p', { class: 'hint', text: 'Si pasas, te recorres ' + S.settings.passSpots + ' lugares sin perder tu canción.' })));
    if (!readyTick) readyTick = setInterval(() => {
      const el = $('readyCount');
      if (!el) return;
      const l = Math.max(0, Math.ceil(((S.state.deadline || 0) - now()) / 1000));
      el.textContent = Math.floor(l / 60) + ':' + String(l % 60).padStart(2, '0');
    }, 500);
  } else if (mine && ph === 'starting') {
    act.append(h('div', { class: 'banner turn' }, h('h2', { text: '¡Prepárate!' }), h('p', { text: 'La música empieza en unos segundos.' })));
  }

  const hasLyrics = S.lyrics && S.lyrics.qid === S.state.qid && S.lyrics.lines;
  lyr.hidden = !(hasLyrics && (ph === 'singing' || ph === 'starting' || (ph === 'waiting' && !mine)));
  syncT.hidden = lyr.hidden;
  if (hasLyrics && lyricsView && !lyricsView.timer) applyLyrics();
  if (S.lyrics && S.lyrics.qid === S.state.qid && S.lyrics.videoReady === false && ph === 'waiting') {
    note.append(h('p', { class: 'status warn', text: 'Falta el video de karaoke: el anfitrión debe pegar el enlace de YouTube en la pantalla grande para poder empezar.' }));
  }
  if (S.lyrics && S.lyrics.qid === S.state.qid && !S.lyrics.lines) {
    if (S.lyrics.plain) {
      note.append(h('p', { class: 'status warn', text: 'Esta canción no tiene letra sincronizada; aquí está la letra completa para seguirla.' }));
      note.append(h('div', { class: 'plain-lyrics', text: S.lyrics.plain }));
    } else {
      note.append(h('p', { class: 'status warn', text: 'Esta canción no tiene letra sincronizada. Sigue la letra en la pantalla grande.' }));
    }
  }
  else if (!S.lyrics || S.lyrics.qid !== S.state.qid) note.append(h('p', { class: 'hint', text: 'Preparando la letra…' }));
  if (mine && ph === 'singing') updateLive();
}

function updateLive() {
  const box = $('letraLive');
  if (!box || !myTurn() || phase() !== 'singing') return;
  clear(box);
  const l = S.live;
  if (!l || l.qid !== S.state.qid || typeof l.score !== 'number') return;
  box.append(h('div', { class: 'live-bar' }, h('span', { class: 'hint', text: l.st === 'green' ? 'En tono' : l.st === 'voiced' ? 'Cantando' : 'Escuchando' }), h('span', { class: 'n display', text: l.score }), h('span', { class: 'hint', text: 'puntaje parcial' })));
}

// ---------------------------------------------------------------------------
// Reacciones
// ---------------------------------------------------------------------------
const EMOJIS = ['👏', '🔥', '❤️', '🤩', '🎉', '😂'];
const TEXTS = ['¡Bravo!', '¡Wooow!', '¡Qué voz!', '¡Otra!', '¡Eso es!', '¡Estrella!', '¡Rockstar!', '¡Qué nivel!'];

function buildReactions() {
  const fab = $('reactFab');
  const sheet = $('reactSheet');
  const bar = h('div', { class: 'cool' }, h('i', { id: 'coolFill' }));
  const send = (kind, v) => {
    const t = Date.now();
    if (t - S.lastReact < 1000) return;
    S.lastReact = t;
    S.backend.push(rp('reactions'), { pid: S.me.pid, name: S.me.name, kind, v, at: now() });
    vibrate(15);
    const f = $('coolFill');
    f.style.transition = 'none';
    f.style.width = '100%';
    requestAnimationFrame(() => requestAnimationFrame(() => { f.style.transition = 'width 1s linear'; f.style.width = '0'; }));
    sheet.querySelectorAll('button[data-r]').forEach((b) => { b.disabled = true; });
    setTimeout(() => sheet.querySelectorAll('button[data-r]').forEach((b) => { b.disabled = false; }), 1000);
  };
  clear(sheet);
  sheet.append(
    h('div', { class: 'row' }, h('b', { text: 'Reacciona' }), h('span', { class: 'grow' }), h('button', { class: 'btn ghost small', type: 'button', onclick: () => { sheet.hidden = true; }, text: 'Cerrar' })),
    h('div', { class: 'react-grid' }, EMOJIS.map((e) => h('button', { type: 'button', 'data-r': '1', onclick: () => send('emoji', e), text: e }))),
    h('div', { class: 'react-grid texts' }, TEXTS.map((t) => h('button', { type: 'button', 'data-r': '1', onclick: () => send('text', t), text: t }))),
    bar,
    h('p', { class: 'hint', text: 'Una reacción por segundo. Si muchos aplauden a la vez, hay ovación.' }));
  fab.onclick = () => { sheet.hidden = !sheet.hidden; };
}

// ---------------------------------------------------------------------------
// Control del anfitrión desde el celular
// ---------------------------------------------------------------------------
async function sendCommand(type, qid) {
  const id = genKey();
  const sig = await sha256hex(S.hostKey + ':' + id + ':' + type + ':' + (qid || ''));
  await S.backend.set(rp('commands/' + id), { type, qid: qid || null, sig, at: now() });
}

function updateControl() {
  if (!views.control) return;
  const v = clear(views.control);
  const ph = phase();
  v.append(h('h2', { text: 'Control del anfitrión' }), h('p', { class: 'hint', text: 'Estado: ' + ({ idle: 'esperando', waiting: 'esperando a ' + (S.state.name || ''), starting: 'arrancando', singing: 'cantando ' + (S.state.name || ''), result: 'mostrando el resultado' }[ph] || ph) }));
  const row = (label, type, cls = '', show = true) => (show ? h('button', { class: 'btn block ' + cls, type: 'button', onclick: () => sendCommand(type, S.state.qid), text: label }) : null);
  v.append(
    h('div', { class: 'songs' },
      row('Abrir ahora', 'open', 'mint', scheduledPending()),
      row('Pausar entre canciones', 'pause', 'amber', !scheduledPending() && !paused() && ['idle', 'result'].includes(ph)),
      row('Reanudar', 'resume', 'mint', paused()),
      row('Llamar al siguiente', 'next', 'mint', ['idle', 'result'].includes(ph) && !scheduledPending() && !paused()),
      row('Empezar ya', 'start', 'mint', ph === 'waiting'),
      row('Pasar su turno', 'passhost', 'amber', ph === 'waiting'),
      row('Saltar', 'skip', 'ghost', ['waiting', 'starting', 'singing'].includes(ph)),
      row('Terminar canción', 'finish', 'ghost', ['starting', 'singing'].includes(ph)),
      h('div', { class: 'row' }, row('Atrasar letra 0.5 s', 'offset-', 'ghost small'), row('Adelantar letra 0.5 s', 'offset+', 'ghost small'))));
  v.append(h('h2', { text: 'Cola' }));
  const q = h('div', { class: 'songs' });
  order().forEach((it, i) => q.append(h('div', { class: 'song' }, h('div', { class: 'song-main' }, h('div', { class: 't', text: i + 1 + '. ' + it.name }), h('div', { class: 'a', text: it.title })), h('button', { class: 'btn ghost small', type: 'button', onclick: () => sendCommand('remove', it.id), text: 'Quitar' }))));
  v.append(q);
}

window.__karaokeCliente = S; // para depurar desde la consola

boot().catch((e) => {
  console.error(e);
  toast('Error al iniciar: ' + (e.message || e), 9000);
});
