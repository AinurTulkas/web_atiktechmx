import {
  createYin,
  freqToMidi,
  noteName,
  rms,
  clamp,
  PerformanceTracker,
  DIFFICULTIES,
  starsFor,
  messageFor,
} from './pitch.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem('karaoke.' + k);
      return v === null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem('karaoke.' + k, JSON.stringify(v));
    } catch {
      /* sin almacenamiento: no pasa nada */
    }
  },
};

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------
const S = {
  ctx: null,
  stream: null,
  source: null,
  analyser: null,
  buf: null,
  yin: null,
  interval: 25,
  inputId: store.get('inputId', null),
  echo: store.get('echo', false),
  ns: store.get('ns', false),
  agc: store.get('agc', false),
  threshold: store.get('threshold', 0.015),
  difficulty: store.get('difficulty', 'fiesta'),
  amplify: false, // siempre arranca apagada, por seguridad
  volume: store.get('volume', 0.4),
  reverb: store.get('reverb', 0.25),
  outputId: store.get('outputId', ''),
  voice: null,
  devices: [],
  live: new PerformanceTracker(store.get('difficulty', 'fiesta')),
  perf: new PerformanceTracker(store.get('difficulty', 'fiesta')),
  session: { active: false, paused: false, mode: null, time: 0, limit: 20, armedVideo: false },
  lastRms: 0,
  meter: 0,
  trail: [],
  med: [],
  viewCenter: 62,
  loud: 0,
  lastPartial: 0,
  lastSummary: null,
  latencies: [],
  detectResult: null,
  workletReady: false,
  player: null,
  playerReady: false,
  videoId: null,
  channel: store.get('channel', 'auto'),
  ch: null,
  tap: null,
  chTick: 0,
  stats: null,
  errors: [],
  latencyMsg: '',
};

function pushError(msg) {
  S.errors.push(new Date().toISOString().slice(11, 19) + ' ' + msg);
  if (S.errors.length > 10) S.errors.shift();
}
window.addEventListener('error', (e) => pushError(e.message || 'error'));
window.addEventListener('unhandledrejection', (e) => pushError(String((e.reason && e.reason.message) || e.reason)));

// ---------------------------------------------------------------------------
// Utilidades de interfaz
// ---------------------------------------------------------------------------
const toDb = (x) => (x > 1e-6 ? 20 * Math.log10(x) : -120);
const thrFromSlider = (v) => 0.002 * Math.pow(10, (v / 100) * 2); // 0.002 a 0.2
const sliderFromThr = (t) => clamp(Math.round((Math.log10(t / 0.002) / 2) * 100), 0, 100);

function setStatus(el, text, kind) {
  el.textContent = text;
  el.className = 'status' + (kind ? ' ' + kind : '');
}

function compatibilityCheck() {
  const msgs = [];
  if (!window.isSecureContext) msgs.push('Abre esta página con https o desde localhost; si no, el navegador bloquea el micrófono.');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) msgs.push('Este navegador no permite usar el micrófono.');
  if (!/Chrome|Edg\//.test(navigator.userAgent)) msgs.push('Para esta prueba usa Chrome o Edge en la laptop: son los que permiten elegir la salida de audio.');
  const note = $('browserNote');
  if (msgs.length) {
    note.textContent = msgs.join(' ');
    note.hidden = false;
  }
}

// ---------------------------------------------------------------------------
// Audio: contexto, entrada y cadena de voz amplificada
// ---------------------------------------------------------------------------
function ensureContext() {
  if (S.ctx) return S.ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  S.ctx = new AC({ latencyHint: 'interactive' });
  if (S.outputId && S.ctx.setSinkId) S.ctx.setSinkId(S.outputId).catch(() => {});
  return S.ctx;
}

function stopInput() {
  if (S.source) {
    try { S.source.disconnect(); } catch { /* ya desconectado */ }
  }
  teardownVoice();
  teardownChannels();
  S.tap = null;
  if (S.stream) S.stream.getTracks().forEach((t) => t.stop());
  S.stream = null;
  S.source = null;
  S.analyser = null;
}

async function openInput(deviceId) {
  ensureContext();
  await S.ctx.resume();
  stopInput();

  const audio = {
    echoCancellation: S.echo,
    noiseSuppression: S.ns,
    autoGainControl: S.agc,
  };
  if (deviceId) audio.deviceId = { exact: deviceId };

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio });
  } catch (e) {
    if (deviceId && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
      delete audio.deviceId; // el dispositivo guardado ya no está
      stream = await navigator.mediaDevices.getUserMedia({ audio });
    } else {
      throw e;
    }
  }

  S.stream = stream;
  const track = stream.getAudioTracks()[0];
  const settings = track.getSettings ? track.getSettings() : {};
  S.inputId = settings.deviceId || deviceId || null;
  track.onended = () => {
    setStatus($('micStatus'), 'El micrófono se desconectó. Revisa el receptor y vuelve a activarlo.', 'warn');
    stopInput();
    refreshUi();
  };

  S.source = S.ctx.createMediaStreamSource(stream);
  buildTap(settings.channelCount);
  S.analyser = S.ctx.createAnalyser();
  S.analyser.fftSize = S.ctx.sampleRate > 50000 ? 4096 : 2048;
  S.analyser.smoothingTimeConstant = 0;
  S.buf = new Float32Array(S.analyser.fftSize);
  S.yin = createYin(S.ctx.sampleRate);
  S.interval = S.ctx.sampleRate > 50000 ? 40 : 25;
  S.tap.connect(S.analyser);
  buildVoiceChain();

  await refreshDevices();
  if (S.inputId) $('inputSelect').value = S.inputId;
  store.set('inputId', S.inputId);
  updateTrackInfo(track);
  setStatus($('micStatus'), 'Micrófono activo: ' + (track.label || 'sin nombre'), 'ok');
  refreshUi();
}

function updateTrackInfo(track) {
  const s = track.getSettings ? track.getSettings() : {};
  const parts = [];
  if (S.ctx) parts.push(Math.round(S.ctx.sampleRate / 100) / 10 + ' kHz');
  if (s.channelCount) parts.push(s.channelCount + (s.channelCount === 1 ? ' canal' : ' canales'));
  parts.push('eco ' + (s.echoCancellation ? 'sí' : 'no'));
  parts.push('ruido ' + (s.noiseSuppression ? 'sí' : 'no'));
  parts.push('volumen auto ' + (s.autoGainControl ? 'sí' : 'no'));
  $('trackInfo').textContent = 'Ajustes reales de la entrada: ' + parts.join(', ') + '.';
}

// Receptores de dos micrófonos entregan dos canales (izquierdo y derecho).
// El modo automático usa el canal que lleva la voz y descarta el del micrófono sin usar.
function teardownChannels() {
  if (!S.ch) return;
  Object.values(S.ch).forEach((n) => {
    if (n && typeof n.disconnect === 'function') {
      try { n.disconnect(); } catch { /* ya desconectado */ }
    }
  });
  S.ch = null;
}

function buildTap(channelCount) {
  teardownChannels();
  const ctx = S.ctx;
  if (!channelCount || channelCount < 2) {
    S.tap = S.source;
    return;
  }
  const splitter = ctx.createChannelSplitter(2);
  const gL = ctx.createGain();
  const gR = ctx.createGain();
  const mono = ctx.createGain();
  mono.channelCount = 1;
  mono.channelCountMode = 'explicit';
  mono.channelInterpretation = 'speakers';
  const aL = ctx.createAnalyser();
  const aR = ctx.createAnalyser();
  aL.fftSize = 1024;
  aR.fftSize = 1024;
  S.source.connect(splitter);
  splitter.connect(gL, 0);
  splitter.connect(gR, 1);
  splitter.connect(aL, 0);
  splitter.connect(aR, 1);
  gL.connect(mono);
  gR.connect(mono);
  S.ch = { splitter, gL, gR, mono, aL, aR, bufL: new Float32Array(1024), bufR: new Float32Array(1024), cur: 'mix', pending: null, pendingN: 0, l: 0, r: 0 };
  S.tap = mono;
  setChannelMode(S.channel === 'auto' ? 'mix' : S.channel);
}

function setChannelMode(mode) {
  if (!S.ch) return;
  const g = { mix: [0.5, 0.5], left: [1, 0], right: [0, 1] }[mode] || [0.5, 0.5];
  S.ch.gL.gain.value = g[0];
  S.ch.gR.gain.value = g[1];
  S.ch.cur = mode;
}

function updateChannels() {
  const c = S.ch;
  const el = $('chLevels');
  if (!S.analyser) {
    el.textContent = '';
    return;
  }
  if (!c) {
    el.textContent = 'Este receptor entrega un solo canal.';
    return;
  }
  c.aL.getFloatTimeDomainData(c.bufL);
  c.aR.getFloatTimeDomainData(c.bufR);
  c.l = rms(c.bufL);
  c.r = rms(c.bufR);
  const names = { mix: 'mezcla', left: 'izquierdo', right: 'derecho' };
  el.textContent = 'Nivel izquierdo ' + toDb(c.l).toFixed(0) + ' dB, derecho ' + toDb(c.r).toFixed(0) + ' dB. Usando: ' + names[c.cur] + '.';
  if (S.channel !== 'auto') return;
  const min = Math.max(0.004, S.threshold * 0.5);
  let target = c.cur;
  if (c.l > min || c.r > min) {
    if (c.l > c.r * 2) target = 'left';
    else if (c.r > c.l * 2) target = 'right';
    else target = 'mix';
  }
  if (target !== c.cur) {
    c.pendingN = c.pending === target ? c.pendingN + 1 : 1;
    c.pending = target;
    if (c.pendingN >= 3) {
      setChannelMode(target);
      c.pending = null;
      c.pendingN = 0;
    }
  } else {
    c.pending = null;
    c.pendingN = 0;
  }
}

async function refreshDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  S.devices = await navigator.mediaDevices.enumerateDevices();
  const inSel = $('inputSelect');
  const outSel = $('outputSelect');
  const ins = S.devices.filter((d) => d.kind === 'audioinput');
  const outs = S.devices.filter((d) => d.kind === 'audiooutput');

  inSel.innerHTML = '';
  ins.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || 'Entrada ' + (i + 1);
    inSel.appendChild(o);
  });
  if (S.inputId) inSel.value = S.inputId;

  outSel.innerHTML = '<option value="">Predeterminada del sistema</option>';
  outs.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || 'Salida ' + (i + 1);
    outSel.appendChild(o);
  });
  outSel.value = S.outputId || '';

  const canSink = S.ctx && typeof S.ctx.setSinkId === 'function';
  outSel.disabled = !canSink;
  if (!canSink) $('outputNote').textContent = 'Este navegador no permite elegir la salida: usa la salida predeterminada del sistema.';
}

function makeImpulse(ctx, seconds, decay) {
  const len = Math.floor(ctx.sampleRate * seconds);
  const b = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) {
    const d = b.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return b;
}

function buildVoiceChain() {
  teardownVoice();
  const ctx = S.ctx;
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const conv = ctx.createConvolver();
  conv.buffer = makeImpulse(ctx, 1.6, 2.4);
  const master = ctx.createGain();
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -20;
  comp.knee.value = 12;
  comp.ratio.value = 8;
  comp.attack.value = 0.003;
  comp.release.value = 0.2;

  S.tap.connect(dry);
  dry.connect(master);
  S.tap.connect(conv);
  conv.connect(wet);
  wet.connect(master);
  master.connect(comp);
  comp.connect(ctx.destination);

  S.voice = { dry, wet, conv, master, comp };
  applyVoice();
}

function teardownVoice() {
  if (!S.voice) return;
  Object.values(S.voice).forEach((n) => {
    try { n.disconnect(); } catch { /* ya desconectado */ }
  });
  S.voice = null;
}

function applyVoice(force) {
  if (!S.voice) return;
  const on = force === undefined ? S.amplify : force;
  S.voice.master.gain.setTargetAtTime(on ? S.volume * S.volume * 1.5 : 0, S.ctx.currentTime, 0.03);
  S.voice.dry.gain.value = 1;
  S.voice.wet.gain.value = S.reverb * 0.8;
}

function guardFeedback(level, dt) {
  if (!S.amplify) {
    S.loud = 0;
    return;
  }
  S.loud = level > 0.35 ? S.loud + dt : Math.max(0, S.loud - dt);
  if (S.loud > 0.4) {
    S.loud = 0;
    S.volume = Math.max(0.05, S.volume * 0.65);
    $('volRange').value = Math.round(S.volume * 100);
    $('volValue').textContent = Math.round(S.volume * 100) + ' %';
    store.set('volume', S.volume);
    applyVoice();
    const m = $('feedbackMsg');
    m.hidden = false;
    m.textContent = 'Posible silbido: bajé el volumen de la voz. Aleja el micrófono de la bocina o activa la cancelación de eco.';
  }
}

// ---------------------------------------------------------------------------
// Detección automática del micrófono por actividad
// ---------------------------------------------------------------------------
async function autoDetect() {
  const btn = $('btnAutoDetect');
  const list = $('detectList');
  btn.disabled = true;
  list.innerHTML = '';
  const wasAmplifying = S.amplify;
  try {
    await refreshDevices();
    let inputs = S.devices.filter((d) => d.kind === 'audioinput');
    const real = inputs.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications');
    if (real.length) inputs = real;

    stopInput(); // liberamos la entrada actual para probar todas
    setStatus($('micStatus'), 'Habla ahora por el micrófono que quieres usar (4 segundos)…', 'warn');

    const probes = [];
    for (const d of inputs) {
      const row = document.createElement('div');
      row.className = 'detect-row';
      row.innerHTML = '<span class="name"></span><div class="track"><div class="fill"></div></div>';
      row.querySelector('.name').textContent = d.label || 'Entrada sin nombre';
      list.appendChild(row);
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { deviceId: { exact: d.deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        });
        const src = S.ctx.createMediaStreamSource(stream);
        const an = S.ctx.createAnalyser();
        an.fftSize = 1024;
        src.connect(an);
        probes.push({ d, stream, src, an, buf: new Float32Array(1024), peak: 0, row });
      } catch {
        row.querySelector('.name').textContent += ' (no disponible)';
      }
    }

    const t0 = performance.now();
    while (performance.now() - t0 < 4000) {
      for (const p of probes) {
        p.an.getFloatTimeDomainData(p.buf);
        const r = rms(p.buf);
        p.peak = Math.max(p.peak, r);
        p.row.querySelector('.fill').style.width = clamp(((toDb(p.peak) + 70) / 70) * 100, 0, 100) + '%';
      }
      await sleep(50);
    }
    probes.forEach((p) => {
      try { p.src.disconnect(); } catch { /* ya desconectado */ }
      p.stream.getTracks().forEach((t) => t.stop());
    });

    const sorted = [...probes].sort((a, b) => b.peak - a.peak);
    const best = sorted[0];
    S.detectResult = probes.map((p) => ({ etiqueta: p.d.label, pico: +p.peak.toFixed(4) }));
    if (best && best.peak > 0.01 && (!sorted[1] || best.peak > sorted[1].peak * 1.8)) {
      best.row.dataset.best = 'true';
      S.inputId = best.d.deviceId;
      setStatus($('micStatus'), 'Detecté: ' + (best.d.label || 'entrada sin nombre'), 'ok');
    } else if (best && best.peak > 0.01) {
      setStatus($('micStatus'), 'Varias entradas captaron sonido parecido. Elige una a mano en la lista.', 'warn');
    } else {
      setStatus($('micStatus'), 'No detecté voz en ninguna entrada. Revisa que el micrófono esté encendido y vuelve a intentar.', 'warn');
    }
  } catch (e) {
    setStatus($('micStatus'), 'No pude probar las entradas: ' + (e.message || e.name), 'warn');
  } finally {
    try {
      await openInput(S.inputId);
      if (wasAmplifying) {
        S.amplify = true;
        applyVoice();
      }
    } catch (e) {
      setStatus($('micStatus'), 'No pude reabrir el micrófono: ' + (e.message || e.name), 'warn');
    }
    btn.disabled = false;
    refreshUi();
  }
}

async function calibrate() {
  if (!S.analyser) return;
  const btn = $('btnCalibrate');
  btn.disabled = true;
  const vals = [];
  const t0 = performance.now();
  while (performance.now() - t0 < 2000) {
    S.analyser.getFloatTimeDomainData(S.buf);
    vals.push(rms(S.buf));
    await sleep(40);
  }
  vals.sort((a, b) => a - b);
  const p90 = vals[Math.floor(vals.length * 0.9)] || 0.003;
  S.threshold = clamp(p90 * 2.2, 0.004, 0.2);
  store.set('threshold', S.threshold);
  $('thrRange').value = sliderFromThr(S.threshold);
  $('thrValue').textContent = toDb(S.threshold).toFixed(0) + ' dB';
  btn.disabled = false;
}

// ---------------------------------------------------------------------------
// Análisis en vivo
// ---------------------------------------------------------------------------
function analyze(now, elapsedMs) {
  const dt = clamp(elapsedMs / 1000, 0.005, 0.2);
  S.analyser.getFloatTimeDomainData(S.buf);
  const level = rms(S.buf);
  S.lastRms = level;

  let midi = null;
  let hz = null;
  let voiced = false;
  const counting = S.session.active && !S.session.paused && S.stats;
  if (counting) S.stats.frames++;
  if (level >= S.threshold) {
    if (counting) S.stats.above++;
    const r = S.yin(S.buf);
    if (r && counting && S.stats.clar.length < 3000) S.stats.clar.push(r.clarity);
    if (r && r.clarity >= 0.75) {
      midi = freqToMidi(r.freq);
      hz = r.freq;
      voiced = true;
      if (counting) {
        S.stats.pitched++;
        S.stats.levelSum += level;
      }
    } else if (counting) {
      S.stats.rejected++;
    }
  }

  const frame = { voiced, midi };
  const st = S.live.push(dt, frame);
  if (S.session.active && !S.session.paused) {
    S.perf.push(dt, frame);
    S.session.time += dt;
    if (S.session.mode === 'quick' && S.session.time >= S.session.limit) finishSession();
  }
  if (!S.session.active && S.live.elapsed > 45) S.live.reset();

  // Suavizado solo para dibujar
  let shown = null;
  if (voiced) {
    S.med.push(midi);
    if (S.med.length > 3) S.med.shift();
    shown = [...S.med].sort((a, b) => a - b)[S.med.length >> 1];
  } else {
    S.med.length = 0;
  }
  S.trail.push({ t: now, midi: shown, st });
  while (S.trail.length && now - S.trail[0].t > 6000) S.trail.shift();

  updateReadout(voiced, shown, hz, st);
  guardFeedback(level, dt);
}

function updateReadout(voiced, midi, hz, st) {
  const nameEl = $('noteName');
  const chip = $('stateChip');
  nameEl.dataset.state = st;
  chip.dataset.state = st;
  if (voiced && midi != null) {
    const n = Math.round(midi);
    const cents = (midi - n) * 100;
    nameEl.textContent = noteName(n);
    $('noteDetail').textContent = hz.toFixed(0) + ' Hz, ' + (cents >= 0 ? '+' : '') + cents.toFixed(0) + ' cents';
    chip.textContent = st === 'green' ? 'En tono' : 'Cantando';
  } else {
    nameEl.textContent = '–';
    $('noteDetail').textContent = 'Canta o habla cerca del micrófono';
    chip.textContent = 'Escuchando';
  }
}

// ---------------------------------------------------------------------------
// Dibujo de la línea de voz
// ---------------------------------------------------------------------------
const canvas = $('ribbon');
const g = canvas.getContext('2d');
let cw = 0;
let ch = 0;
let dpr = 1;
const css = getComputedStyle(document.documentElement);
const COLOR = {
  mint: css.getPropertyValue('--mint').trim() || '#46e3a4',
  amber: css.getPropertyValue('--amber').trim() || '#ffc247',
  muted: css.getPropertyValue('--muted').trim() || '#aeb2dc',
};

function resizeCanvas() {
  dpr = window.devicePixelRatio || 1;
  cw = Math.max(10, Math.floor(canvas.clientWidth * dpr));
  ch = Math.max(10, Math.floor(canvas.clientHeight * dpr));
  canvas.width = cw;
  canvas.height = ch;
}
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resizeCanvas).observe(canvas);

function draw(now) {
  if (!cw) resizeCanvas();
  g.clearRect(0, 0, cw, ch);

  const span = 18;
  const recent = S.trail.filter((p) => p.midi != null && now - p.t < 2500);
  if (recent.length > 5) {
    const mids = recent.map((p) => p.midi).sort((a, b) => a - b);
    S.viewCenter += (mids[mids.length >> 1] - S.viewCenter) * 0.05;
  }
  const lo = S.viewCenter - span / 2;
  const hi = S.viewCenter + span / 2;
  const yOf = (m) => ch - ((m - lo) / (hi - lo)) * ch;

  // Rejilla de semitonos
  g.font = 12 * dpr + 'px "DM Sans", system-ui, sans-serif';
  g.textBaseline = 'middle';
  for (let m = Math.ceil(lo); m <= Math.floor(hi); m++) {
    const y = yOf(m);
    const isC = ((m % 12) + 12) % 12 === 0;
    g.strokeStyle = isC ? 'rgba(174,178,220,0.38)' : 'rgba(174,178,220,0.14)';
    g.lineWidth = (isC ? 1.5 : 1) * dpr;
    g.beginPath();
    g.moveTo(0, y);
    g.lineTo(cw, y);
    g.stroke();
    const label = noteName(m);
    if (!label.includes('#')) {
      g.fillStyle = isC ? COLOR.muted : 'rgba(174,178,220,0.55)';
      g.fillText(label, 8 * dpr, y - 8 * dpr);
    }
  }

  // Banda verde de la nota más cercana (ajustada al desfase de quien canta)
  const last = S.trail[S.trail.length - 1];
  if (last && last.midi != null && now - last.t < 200) {
    const off = S.live.offset() / 100;
    const center = Math.round(last.midi - off) + off;
    const tol = S.live.cfg.tolCenter / 100;
    g.fillStyle = 'rgba(70,227,164,0.16)';
    g.fillRect(0, yOf(center + tol), cw, yOf(center - tol) - yOf(center + tol));
  }

  // Línea de voz: verde si estás firme, ámbar si cantas sin sostener
  const windowMs = 6000;
  const xOf = (t) => cw - ((now - t) / windowMs) * cw;
  g.lineWidth = 5 * dpr;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (let i = 1; i < S.trail.length; i++) {
    const a = S.trail[i - 1];
    const b = S.trail[i];
    if (a.midi == null || b.midi == null || b.t - a.t > 120) continue;
    g.strokeStyle = b.st === 'green' ? COLOR.mint : COLOR.amber;
    g.beginPath();
    g.moveTo(xOf(a.t), yOf(a.midi));
    g.lineTo(xOf(b.t), yOf(b.midi));
    g.stroke();
  }
  if (last && last.midi != null && now - last.t < 150) {
    g.fillStyle = last.st === 'green' ? COLOR.mint : COLOR.amber;
    g.beginPath();
    g.arc(xOf(last.t), yOf(last.midi), 8 * dpr, 0, Math.PI * 2);
    g.fill();
  }
}

function updateMeter() {
  S.meter = Math.max(S.lastRms, S.meter * 0.92);
  const db = toDb(S.meter);
  $('meterFill').style.width = clamp(((db + 70) / 70) * 100, 0, 100) + '%';
  $('meterDb').textContent = S.analyser ? db.toFixed(0) + ' dB' : '–';
  $('meterThr').style.left = clamp(((toDb(S.threshold) + 70) / 70) * 100, 0, 100) + '%';
}

let lastAnalysis = 0;
function loop(ts) {
  if (S.analyser && ts - lastAnalysis >= S.interval) {
    analyze(ts, lastAnalysis ? ts - lastAnalysis : S.interval);
    lastAnalysis = ts;
  } else if (!S.analyser) {
    lastAnalysis = 0;
    S.lastRms = 0;
  }
  if (S.session.active && ts - S.lastPartial > 500) {
    S.lastPartial = ts;
    $('liveScore').textContent = S.perf.summary().score + '';
  }
  if (S.analyser && ts - S.chTick > 200) {
    S.chTick = ts;
    updateChannels();
  }
  updateMeter();
  draw(ts);
  requestAnimationFrame(loop);
}

// ---------------------------------------------------------------------------
// Sesión de calificación
// ---------------------------------------------------------------------------
function refreshUi() {
  const mic = !!S.analyser;
  $('btnAutoDetect').disabled = !S.ctx;
  $('inputSelect').disabled = !S.ctx;
  $('btnCalibrate').disabled = !mic;
  $('chkAmplify').disabled = !mic;
  $('btnLatency').disabled = !S.ctx;
  $('btnQuick').disabled = !mic || S.session.active;
  $('btnVideo').disabled = !mic || S.session.active || !S.playerReady;
  $('btnFinish').disabled = !S.session.active;
  if (!mic) {
    $('stateChip').textContent = 'Sin micrófono';
    $('stateChip').dataset.state = 'idle';
    $('noteName').textContent = '–';
    $('noteDetail').textContent = 'Activa el micrófono para empezar';
  }
}

async function runCountdown() {
  const el = $('countdown');
  el.dataset.on = 'true';
  for (const n of [3, 2, 1]) {
    el.textContent = n;
    await sleep(1000);
  }
  el.dataset.on = 'false';
}

function beginSession(mode, limit) {
  S.perf.setDifficulty(S.difficulty);
  S.perf.reset();
  S.stats = { frames: 0, above: 0, pitched: 0, rejected: 0, levelSum: 0, clar: [] };
  Object.assign(S.session, { active: true, paused: false, mode, time: 0, limit: limit || 0, armedVideo: false });
  $('result').dataset.on = 'false';
  $('liveScore').textContent = '0';
  refreshUi();
}

async function startQuick() {
  if (!S.analyser || S.session.active) return;
  $('btnQuick').disabled = true;
  $('btnVideo').disabled = true;
  await runCountdown();
  beginSession('quick', 20);
}

async function startVideo() {
  if (!S.analyser || S.session.active || !S.playerReady) return;
  $('btnQuick').disabled = true;
  $('btnVideo').disabled = true;
  await runCountdown();
  S.session.armedVideo = true;
  S.player.playVideo(); // la sesión empieza cuando YouTube informa que está reproduciendo
}

function statsSummary() {
  const s = S.stats;
  if (!s || !s.frames) return null;
  const clar = [...s.clar].sort((a, b) => a - b);
  return {
    cuadros: s.frames,
    sobreUmbralPct: Math.round((100 * s.above) / s.frames),
    conTonoClaroPct: Math.round((100 * s.pitched) / s.frames),
    rechazadosPorClaridadPct: s.above ? Math.round((100 * s.rejected) / s.above) : null,
    claridadMediana: clar.length ? +clar[clar.length >> 1].toFixed(2) : null,
    nivelMedioConTonoDb: s.pitched ? Math.round(toDb(s.levelSum / s.pitched)) : null,
  };
}

function computeWarnings() {
  const w = [];
  const track = S.stream ? S.stream.getAudioTracks()[0] : null;
  const st = track && track.getSettings ? track.getSettings() : {};
  const on = [];
  if (st.echoCancellation) on.push('cancelación de eco');
  if (st.noiseSuppression) on.push('supresión de ruido');
  if (st.autoGainControl) on.push('volumen automático');
  if (on.length) w.push('El navegador tiene activado: ' + on.join(', ') + '. Eso recorta las notas sostenidas y baja la calificación. Toca "Modo calificación limpia".');
  if (S.amplify) w.push('La voz amplificada estaba activa: el micrófono puede escuchar su propio sonido. Apágala para calificar.');
  if (S.threshold < 0.006) w.push('El umbral de voz es muy bajo (' + toDb(S.threshold).toFixed(0) + ' dB): el ruido de fondo y la música pueden contarse como canto. Vuelve a calibrar.');
  const d = statsSummary();
  if (d && d.rechazadosPorClaridadPct !== null && d.rechazadosPorClaridadPct > 25) w.push('Muchos cuadros no tuvieron un tono claro (' + d.rechazadosPorClaridadPct + ' %). Puede haber música de fondo o ruido en el micrófono.');
  return w;
}

function finishSession() {
  if (!S.session.active) return;
  S.session.active = false;
  const sum = S.perf.summary();
  const adv = computeWarnings();
  S.lastSummary = { ...sum, modo: S.session.mode, fecha: new Date().toISOString(), deteccion: statsSummary(), advertencias: adv };
  if (S.session.mode === 'video' && S.player) {
    try { S.player.pauseVideo(); } catch { /* sin reproductor */ }
  }
  renderResult(sum, S.session.mode, adv);
  refreshUi();
}

function renderResult(sum, mode, adv) {
  const pct = (x) => Math.round(x * 100);
  $('resultScore').textContent = sum.score;
  const stars = starsFor(sum.score);
  $('resultStars').textContent = '★'.repeat(stars) + '☆'.repeat(5 - stars);
  $('resultStars').setAttribute('aria-label', stars + ' de 5 estrellas');
  $('resultMsg').textContent = messageFor(sum.score);
  $('resultMode').textContent = (mode === 'video' ? 'Con video' : 'Prueba de 20 segundos') + ', dificultad ' + sum.difficulty;
  const set = (id, v) => {
    $('bar' + id).style.width = pct(v) + '%';
    $('val' + id).textContent = pct(v) + ' %';
  };
  set('Steady', sum.steadiness);
  set('Centered', sum.centered);
  set('Variety', sum.variety);
  set('Presence', sum.presence);
  const off = sum.offsetCents;
  $('resultFoot').textContent =
    'Cantaste ' + sum.voicedSeconds.toFixed(1) + ' s de ' + sum.elapsedSeconds.toFixed(0) + ' s. ' +
    'Mejor racha en verde: ' + sum.bestGreenRunSeconds.toFixed(1) + ' s. ' +
    'Tu afinación general está ' + (off >= 0 ? '+' : '') + off.toFixed(0) + ' cents respecto al piano; ya lo compensé.';
  const warn = $('resultWarn');
  if (adv && adv.length) {
    warn.textContent = 'Ojo con esta prueba: ' + adv.join(' ');
    warn.hidden = false;
  } else {
    warn.hidden = true;
  }
  $('result').dataset.on = 'true';
}

// ---------------------------------------------------------------------------
// Video de YouTube
// ---------------------------------------------------------------------------
function parseYouTubeId(input) {
  const s = (input || '').trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.hostname === 'youtu.be') return u.pathname.slice(1, 12);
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

function loadYouTubeApi() {
  return new Promise((resolve, reject) => {
    if (window.YT && window.YT.Player) return resolve();
    window.onYouTubeIframeAPIReady = () => resolve();
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => reject(new Error('No se pudo cargar YouTube'));
    document.head.appendChild(s);
  });
}

async function loadVideo() {
  const id = parseYouTubeId($('videoUrl').value);
  const msg = $('videoMsg');
  msg.className = 'hint';
  if (!id) {
    msg.textContent = 'No reconocí ese enlace. Pega la dirección completa del video.';
    msg.classList.add('msg-err');
    return;
  }
  try {
    await loadYouTubeApi();
  } catch (e) {
    msg.textContent = e.message + '. Revisa tu conexión.';
    msg.classList.add('msg-err');
    return;
  }
  S.videoId = id;
  if (S.player) {
    S.player.cueVideoById(id);
    msg.textContent = 'Video cargado.';
    return;
  }
  S.player = new window.YT.Player('ytPlayer', {
    width: '100%',
    height: '100%',
    videoId: id,
    playerVars: { playsinline: 1, rel: 0 },
    events: {
      onReady: () => {
        S.playerReady = true;
        msg.textContent = 'Video listo. Toca Cantar con el video.';
        refreshUi();
      },
      onStateChange: onPlayerState,
      onError: (e) => {
        const reasons = {
          2: 'El enlace no es válido.',
          5: 'El video no se puede reproducir en este navegador.',
          100: 'El video no existe o es privado.',
          101: 'El dueño del video no permite reproducirlo fuera de YouTube. Prueba con otra versión de karaoke.',
          150: 'El dueño del video no permite reproducirlo fuera de YouTube. Prueba con otra versión de karaoke.',
        };
        msg.textContent = reasons[e.data] || 'YouTube no pudo reproducir el video.';
        msg.className = 'hint msg-err';
        S.playerReady = false;
        refreshUi();
      },
    },
  });
}

function onPlayerState(e) {
  const Y = window.YT.PlayerState;
  if (e.data === Y.PLAYING) {
    if (S.session.armedVideo && !S.session.active) beginSession('video', 0);
    else if (S.session.active && S.session.mode === 'video') S.session.paused = false;
  } else if (e.data === Y.PAUSED || e.data === Y.BUFFERING) {
    if (S.session.active && S.session.mode === 'video') S.session.paused = true;
  } else if (e.data === Y.ENDED) {
    if (S.session.active && S.session.mode === 'video') finishSession();
  }
}

// ---------------------------------------------------------------------------
// Medidor de retraso (ráfaga de ruido por la salida, escuchada por el micrófono)
// ---------------------------------------------------------------------------
const WORKLET_SRC = [
  'class Onset extends AudioWorkletProcessor {',
  '  constructor() {',
  '    super();',
  '    this.armed = false;',
  '    this.thr = 0.05;',
  '    this.port.onmessage = (e) => {',
  "      if (e.data.type === 'arm') { this.armed = true; this.thr = e.data.thr; }",
  "      if (e.data.type === 'disarm') { this.armed = false; }",
  '    };',
  '  }',
  '  process(inputs) {',
  '    const ch = inputs[0] && inputs[0][0];',
  '    if (ch && this.armed) {',
  '      let s = 0;',
  '      for (let i = 0; i < ch.length; i++) s += ch[i] * ch[i];',
  '      const r = Math.sqrt(s / ch.length);',
  '      if (r > this.thr) {',
  '        this.armed = false;',
  "        this.port.postMessage({ type: 'onset', t: currentTime, r: r });",
  '      }',
  '    }',
  '    return true;',
  '  }',
  '}',
  "registerProcessor('onset-detector', Onset);",
].join('\n');

async function ensureWorklet() {
  if (S.workletReady) return;
  const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
  try {
    await S.ctx.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  S.workletReady = true;
}

function playBurst(when) {
  const len = Math.floor(S.ctx.sampleRate * 0.02);
  const b = S.ctx.createBuffer(1, len, S.ctx.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * 0.85 * (1 - i / len);
  const src = S.ctx.createBufferSource();
  src.buffer = b;
  src.connect(S.ctx.destination);
  src.start(when);
}

function setLatency(text, kind) {
  S.latencyMsg = text;
  setStatus($('latencyOut'), text, kind);
}

async function measureLatency() {
  const out = $('latencyOut');
  const btn = $('btnLatency');
  btn.disabled = true;
  ensureContext();
  await S.ctx.resume();
  setLatency('Midiendo. No hables y no muevas el micrófono.', 'warn');

  const wasAmplifying = S.amplify;
  if (S.voice) applyVoice(false);
  let stream = null;
  let src = null;
  let node = null;
  let mute = null;
  try {
    if (!S.ctx.audioWorklet) throw new Error('Este navegador no soporta AudioWorklet.');
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    if (S.inputId) audio.deviceId = { exact: S.inputId };
    stream = await navigator.mediaDevices.getUserMedia({ audio });
    src = S.ctx.createMediaStreamSource(stream);
    await ensureWorklet();
    node = new AudioWorkletNode(S.ctx, 'onset-detector', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    mute = S.ctx.createGain();
    mute.gain.value = 0;
    src.connect(node);
    node.connect(mute);
    mute.connect(S.ctx.destination);

    // Piso de ruido
    const an = S.ctx.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    const b = new Float32Array(1024);
    let floor = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < 600) {
      an.getFloatTimeDomainData(b);
      floor = Math.max(floor, rms(b));
      await sleep(30);
    }
    src.disconnect(an);
    const thr = Math.max(0.03, floor * 6);

    const results = [];
    let waiting = null;
    node.port.onmessage = (e) => {
      if (e.data.type === 'onset' && waiting) waiting(e.data);
    };
    for (let i = 0; i < 6; i++) {
      const onset = new Promise((res) => {
        waiting = res;
        setTimeout(() => res(null), 1500);
      });
      node.port.postMessage({ type: 'arm', thr });
      const tStart = S.ctx.currentTime + 0.25;
      playBurst(tStart);
      const hit = await onset;
      waiting = null;
      node.port.postMessage({ type: 'disarm' });
      if (hit) results.push((hit.t - tStart) * 1000);
      await sleep(450);
    }

    S.latencies = results.map((x) => Math.round(x));
    if (results.length < 3) {
      setLatency('No detecté el pitido. Sube el volumen de la bocina o acerca el micrófono, y vuelve a intentar.', 'warn');
    } else {
      const sorted = [...results].sort((x, y) => x - y);
      const med = sorted[sorted.length >> 1];
      let verdict;
      if (med < 40) verdict = 'Excelente: se siente inmediata.';
      else if (med < 100) verdict = 'Bueno: casi no se nota.';
      else if (med < 200) verdict = 'Se nota como eco. Para amplificar, mejor salida por cable o HDMI.';
      else verdict = 'Demasiado alto para amplificar la voz. Usa salida por cable o HDMI.';
      const base = S.ctx.baseLatency ? Math.round(S.ctx.baseLatency * 1000) : null;
      const outL = S.ctx.outputLatency ? Math.round(S.ctx.outputLatency * 1000) : null;
      setLatency(
        'Retraso de la voz: ' + Math.round(med) + ' ms (entre ' + Math.round(sorted[0]) + ' y ' + Math.round(sorted[sorted.length - 1]) + ' ms, ' + results.length + ' de 6 mediciones). ' +
          verdict + (base !== null ? ' Latencia base del navegador: ' + base + ' ms' + (outL !== null ? ', de salida: ' + outL + ' ms.' : '.') : ''),
        med < 100 ? 'ok' : 'warn'
      );
    }
  } catch (e) {
    setLatency('No pude medir: ' + (e.message || e.name), 'warn');
  } finally {
    try { if (src) src.disconnect(); } catch { /* ya desconectado */ }
    try { if (node) node.disconnect(); } catch { /* ya desconectado */ }
    try { if (mute) mute.disconnect(); } catch { /* ya desconectado */ }
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (S.voice) applyVoice(wasAmplifying);
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Diagnóstico
// ---------------------------------------------------------------------------
function buildReport() {
  const track = S.stream ? S.stream.getAudioTracks()[0] : null;
  return {
    fecha: new Date().toISOString(),
    navegador: navigator.userAgent,
    contextoSeguro: window.isSecureContext,
    audio: {
      sampleRate: S.ctx ? S.ctx.sampleRate : null,
      latenciaBaseMs: S.ctx && S.ctx.baseLatency ? Math.round(S.ctx.baseLatency * 1000) : null,
      latenciaSalidaMs: S.ctx && S.ctx.outputLatency ? Math.round(S.ctx.outputLatency * 1000) : null,
      permiteElegirSalida: typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype,
    },
    entrada: track ? { etiqueta: track.label, ajustes: track.getSettings ? track.getSettings() : null } : null,
    dispositivos: S.devices.map((d) => ({ tipo: d.kind, etiqueta: d.label, id: d.deviceId.slice(0, 8) })),
    deteccionAutomatica: S.detectResult,
    umbralVoz: +S.threshold.toFixed(4),
    nivelActual: +S.lastRms.toFixed(4),
    dificultad: S.difficulty,
    amplificacion: { activa: S.amplify, volumen: +S.volume.toFixed(2), reverb: +S.reverb.toFixed(2), salida: S.outputId || 'predeterminada' },
    latenciasMs: S.latencies,
    ultimaPrueba: S.lastSummary,
    video: S.videoId,
    canal: S.ch
      ? { modo: S.channel, usando: S.ch.cur, nivelIzquierdoDb: Math.round(toDb(S.ch.l)), nivelDerechoDb: Math.round(toDb(S.ch.r)) }
      : { modo: S.channel, usando: 'un solo canal' },
    estadoMedidorRetraso: S.latencyMsg || 'no se ha medido',
    errores: S.errors,
    version: 'prototipo 0.2.1',
  };
}

async function copyReport() {
  const text = JSON.stringify(buildReport(), null, 2);
  const area = $('reportOut');
  area.value = text;
  area.select();
  try {
    await navigator.clipboard.writeText(text);
    $('btnReport').textContent = 'Copiado';
  } catch {
    $('btnReport').textContent = 'Selecciona el texto y cópialo';
  }
  setTimeout(() => ($('btnReport').textContent = 'Generar y copiar'), 2500);
}

// ---------------------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------------------
async function cleanMode() {
  S.echo = false;
  S.ns = false;
  S.agc = false;
  S.amplify = false;
  store.set('echo', false);
  store.set('ns', false);
  store.set('agc', false);
  $('chkEcho').checked = false;
  $('chkNs').checked = false;
  $('chkAgc').checked = false;
  $('chkAmplify').checked = false;
  $('feedbackMsg').hidden = true;
  if (S.analyser) {
    try {
      await openInput(S.inputId);
    } catch (e) {
      setStatus($('micStatus'), 'No pude reabrir el micrófono: ' + (e.message || e.name), 'warn');
      return;
    }
  }
  applyVoice(false);
  setStatus($('micStatus'), 'Modo limpio: sin eco, sin supresión de ruido, sin volumen automático y sin voz amplificada.', 'ok');
}

async function activate() {
  const btn = $('btnActivate');
  btn.disabled = true;
  try {
    await openInput(S.inputId);
    btn.textContent = 'Reiniciar micrófono';
  } catch (e) {
    const reasons = {
      NotAllowedError: 'El navegador bloqueó el micrófono. Permite el acceso en el candado de la barra de direcciones y vuelve a intentar.',
      NotFoundError: 'No encontré ningún micrófono. Revisa que el receptor esté conectado y los micrófonos encendidos.',
      NotReadableError: 'Otra aplicación está usando el micrófono. Ciérrala y vuelve a intentar.',
    };
    setStatus($('micStatus'), reasons[e.name] || 'No pude activar el micrófono: ' + (e.message || e.name), 'warn');
  }
  btn.disabled = false;
}

function init() {
  compatibilityCheck();

  // Dificultad
  document.querySelectorAll('input[name="difficulty"]').forEach((r) => {
    r.checked = r.value === S.difficulty;
    r.addEventListener('change', () => {
      if (!DIFFICULTIES[r.value]) return;
      S.difficulty = r.value;
      store.set('difficulty', r.value);
      S.live.setDifficulty(r.value);
    });
  });

  // Procesamiento
  $('chkEcho').checked = S.echo;
  $('chkNs').checked = S.ns;
  $('chkAgc').checked = S.agc;
  const reopen = async () => {
    store.set('echo', S.echo);
    store.set('ns', S.ns);
    store.set('agc', S.agc);
    if (S.analyser) await openInput(S.inputId).catch((e) => setStatus($('micStatus'), 'No pude reabrir: ' + e.message, 'warn'));
  };
  $('chkEcho').addEventListener('change', (e) => { S.echo = e.target.checked; reopen(); });
  $('chkNs').addEventListener('change', (e) => { S.ns = e.target.checked; reopen(); });
  $('chkAgc').addEventListener('change', (e) => { S.agc = e.target.checked; reopen(); });

  // Canal del receptor
  $('channelSelect').value = S.channel;
  $('channelSelect').addEventListener('change', (e) => {
    S.channel = e.target.value;
    store.set('channel', S.channel);
    setChannelMode(S.channel === 'auto' ? 'mix' : S.channel);
  });

  // Umbral
  $('thrRange').value = sliderFromThr(S.threshold);
  $('thrValue').textContent = toDb(S.threshold).toFixed(0) + ' dB';
  $('thrRange').addEventListener('input', (e) => {
    S.threshold = thrFromSlider(+e.target.value);
    $('thrValue').textContent = toDb(S.threshold).toFixed(0) + ' dB';
    store.set('threshold', S.threshold);
  });

  // Voz amplificada
  $('volRange').value = Math.round(S.volume * 100);
  $('volValue').textContent = Math.round(S.volume * 100) + ' %';
  $('revRange').value = Math.round(S.reverb * 100);
  $('revValue').textContent = Math.round(S.reverb * 100) + ' %';
  $('chkAmplify').addEventListener('change', (e) => {
    S.amplify = e.target.checked;
    $('feedbackMsg').hidden = true;
    applyVoice();
  });
  $('volRange').addEventListener('input', (e) => {
    S.volume = +e.target.value / 100;
    $('volValue').textContent = e.target.value + ' %';
    store.set('volume', S.volume);
    applyVoice();
  });
  $('revRange').addEventListener('input', (e) => {
    S.reverb = +e.target.value / 100;
    $('revValue').textContent = e.target.value + ' %';
    store.set('reverb', S.reverb);
    applyVoice();
  });
  $('outputSelect').addEventListener('change', async (e) => {
    S.outputId = e.target.value;
    store.set('outputId', S.outputId);
    if (S.ctx && S.ctx.setSinkId) {
      try {
        await S.ctx.setSinkId(S.outputId || '');
      } catch (err) {
        $('outputNote').textContent = 'No pude cambiar la salida: ' + err.message;
      }
    }
  });

  // Botones
  $('btnActivate').addEventListener('click', activate);
  $('btnClean').addEventListener('click', cleanMode);
  $('btnAutoDetect').addEventListener('click', autoDetect);
  $('btnCalibrate').addEventListener('click', calibrate);
  $('inputSelect').addEventListener('change', async (e) => {
    try {
      await openInput(e.target.value);
    } catch (err) {
      setStatus($('micStatus'), 'No pude abrir esa entrada: ' + (err.message || err.name), 'warn');
    }
  });
  $('btnQuick').addEventListener('click', startQuick);
  $('btnVideo').addEventListener('click', startVideo);
  $('btnFinish').addEventListener('click', finishSession);
  $('btnLoadVideo').addEventListener('click', loadVideo);
  $('videoUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadVideo(); });
  $('btnLatency').addEventListener('click', measureLatency);
  $('btnReport').addEventListener('click', copyReport);

  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => { if (S.ctx) refreshDevices(); });
  }

  refreshUi();
  requestAnimationFrame(loop);
}

init();
