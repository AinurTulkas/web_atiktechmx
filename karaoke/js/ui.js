// Utilidades de interfaz compartidas.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Crea elementos sin usar innerHTML (los nombres de las personas nunca se interpretan como HTML). */
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

export function toast(msg, ms = 3500) {
  let box = document.getElementById('toasts');
  if (!box) {
    box = h('div', { id: 'toasts', 'aria-live': 'polite' });
    document.body.appendChild(box);
  }
  const t = h('div', { class: 'toast', text: msg });
  box.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

// ---- Sonidos y voz
let actx = null;
export function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!actx && AC) actx = new AC();
    if (actx && actx.state === 'suspended') actx.resume();
  } catch {
    /* sin audio */
  }
}

function tone(freq, start, dur, vol = 0.18) {
  if (!actx) return;
  const o = actx.createOscillator();
  const g = actx.createGain();
  o.type = 'sine';
  o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, actx.currentTime + start);
  g.gain.exponentialRampToValueAtTime(vol, actx.currentTime + start + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, actx.currentTime + start + dur);
  o.connect(g);
  g.connect(actx.destination);
  o.start(actx.currentTime + start);
  o.stop(actx.currentTime + start + dur + 0.05);
}

export function beep(kind) {
  unlockAudio();
  if (kind === 'turno') [[660, 0], [880, 0.18], [1175, 0.36]].forEach(([f, s]) => tone(f, s, 0.22));
  else if (kind === 'pronto') [[523, 0], [659, 0.16]].forEach(([f, s]) => tone(f, s, 0.2));
  else if (kind === 'ovacion') [[523, 0], [659, 0.12], [784, 0.24], [1047, 0.36], [1319, 0.52]].forEach(([f, s]) => tone(f, s, 0.3, 0.22));
  else tone(740, 0, 0.12);
}

export function vibrate(pattern) {
  try {
    if (navigator.vibrate) navigator.vibrate(pattern);
  } catch {
    /* sin vibración */
  }
}

export function speak(text) {
  try {
    if (!('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    const voices = speechSynthesis.getVoices();
    const v = voices.find((x) => /es[-_]MX/i.test(x.lang)) || voices.find((x) => /^es/i.test(x.lang));
    if (v) u.voice = v;
    u.lang = (v && v.lang) || 'es-MX';
    u.rate = 0.95;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  } catch {
    /* sin voz */
  }
}

// ---- Formato
export const starsText = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
export const fmtClock = (sec) => {
  const s = Math.max(0, Math.round(sec));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};

/** "24 de diciembre, 8:00 p. m." en la zona horaria del dispositivo. */
export function fmtDateTime(ms) {
  if (!ms) return '';
  try {
    return new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString('es-MX');
  }
}

/** "9:30 p. m." en la zona horaria del dispositivo. */
export function fmtTime(ms) {
  if (!ms) return '';
  try {
    return new Intl.DateTimeFormat('es-MX', { hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleTimeString('es-MX');
  }
}

/** Cuenta regresiva corta: "en 9 días", "en 3 h 20 min", "en 45 min", "ahora". */
export function fmtCountdown(ms, from = Date.now()) {
  const diff = ms - from;
  if (diff <= 0) return 'ahora';
  const min = Math.ceil(diff / 60000);
  if (min < 60) return 'en ' + min + ' min';
  const h = Math.floor(min / 60);
  if (h < 48) return 'en ' + h + ' h' + (min % 60 ? ' ' + (min % 60) + ' min' : '');
  const d = Math.floor(h / 24);
  return 'en ' + d + (d === 1 ? ' día' : ' días');
}

export const basePath = () => new URL('./', window.location.href).href;
export const guestUrl = (code) => basePath() + 'cantar.html?sala=' + encodeURIComponent(code);
export const screenUrl = (code) => basePath() + 'pantalla.html?sala=' + encodeURIComponent(code);

export const store = {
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
      /* sin almacenamiento */
    }
  },
  del(k) {
    try {
      localStorage.removeItem('karaoke.' + k);
    } catch {
      /* sin almacenamiento */
    }
  },
};

export function drawQr(canvas, text, size = 220) {
  if (typeof window.qrcode !== 'function') return false;
  const qr = window.qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const margin = 2;
  const cell = Math.max(2, Math.floor(size / (n + margin * 2)));
  const px = (n + margin * 2) * cell;
  canvas.width = px;
  canvas.height = px;
  const g = canvas.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, px, px);
  g.fillStyle = '#161a3a';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) g.fillRect((c + margin) * cell, (r + margin) * cell, cell, cell);
  return true;
}
