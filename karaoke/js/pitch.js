// Motor de tono y calificación. Sin dependencias, funciona en navegador y en Node.
// Detección de tono: algoritmo YIN (de Cheveigné & Kawahara, 2002).

const NOTE_NAMES = ['Do', 'Do#', 'Re', 'Re#', 'Mi', 'Fa', 'Fa#', 'Sol', 'Sol#', 'La', 'La#', 'Si'];

export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
export const freqToMidi = (f) => 69 + 12 * Math.log2(f / 440);
export const midiToFreq = (m) => 440 * Math.pow(2, (m - 69) / 12);

export function noteName(midiRounded) {
  const n = ((midiRounded % 12) + 12) % 12;
  const oct = Math.floor(midiRounded / 12) - 1;
  return NOTE_NAMES[n] + oct;
}

// Lleva centésimas al rango (-50, 50].
export function wrapCents(c) {
  return ((((c + 50) % 100) + 100) % 100) - 50;
}

export function rms(buf) {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / buf.length);
}

const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * Crea un detector YIN para una frecuencia de muestreo dada.
 * detect(buf) devuelve { freq, clarity } o null si no hay tono claro.
 * El buffer debe medir 2048 muestras (≤ 48 kHz) o 4096 (> 48 kHz).
 */
export function createYin(sampleRate, opts = {}) {
  const minFreq = opts.minFreq ?? 70;
  const maxFreq = opts.maxFreq ?? 1000;
  const threshold = opts.threshold ?? 0.15;
  const tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
  const tauMaxWanted = Math.ceil(sampleRate / minFreq);
  const diff = new Float32Array(tauMaxWanted + 2);
  const cmnd = new Float32Array(tauMaxWanted + 2);

  return function detect(buf) {
    const W = buf.length >> 1;
    const tauMax = Math.min(tauMaxWanted, buf.length - W - 1);

    for (let tau = 1; tau <= tauMax; tau++) {
      let sum = 0;
      for (let j = 0; j < W; j++) {
        const d = buf[j] - buf[j + tau];
        sum += d * d;
      }
      diff[tau] = sum;
    }

    cmnd[0] = 1;
    let running = 0;
    for (let tau = 1; tau <= tauMax; tau++) {
      running += diff[tau];
      cmnd[tau] = running === 0 ? 1 : (diff[tau] * tau) / running;
    }

    let tauEst = -1;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (cmnd[tau] < threshold) {
        while (tau + 1 <= tauMax && cmnd[tau + 1] < cmnd[tau]) tau++;
        tauEst = tau;
        break;
      }
    }
    if (tauEst === -1) {
      let minVal = Infinity;
      let minTau = -1;
      for (let tau = tauMin; tau <= tauMax; tau++) {
        if (cmnd[tau] < minVal) {
          minVal = cmnd[tau];
          minTau = tau;
        }
      }
      if (minTau === -1 || minVal > 0.3) return null;
      tauEst = minTau;
    }

    let better = tauEst;
    if (tauEst > 1 && tauEst < tauMax) {
      const s0 = cmnd[tauEst - 1];
      const s1 = cmnd[tauEst];
      const s2 = cmnd[tauEst + 1];
      const a = s0 + s2 - 2 * s1;
      if (a > 0) better = tauEst - (s2 - s0) / (2 * a);
    }

    return { freq: sampleRate / better, clarity: clamp(1 - cmnd[tauEst], 0, 1) };
  };
}

// ---------------------------------------------------------------------------
// Calificación de "ejecución": no compara contra una melodía de referencia,
// mide si realmente cantas (presencia), si sostienes notas firmes (firmeza),
// si caen centradas en notas reales (centrado) y si usas varias notas (variedad).
// ---------------------------------------------------------------------------

export const DIFFICULTIES = {
  fiesta: { label: 'Fiesta', tolStable: 60, tolCenter: 45, curve: 0.55 },
  normal: { label: 'Normal', tolStable: 40, tolCenter: 32, curve: 0.8 },
  pro: { label: 'Pro', tolStable: 25, tolCenter: 20, curve: 1.0 },
};

export class PerformanceTracker {
  constructor(difficulty = 'fiesta') {
    this.setDifficulty(difficulty);
    this.reset();
  }

  setDifficulty(key) {
    this.cfg = DIFFICULTIES[key] || DIFFICULTIES.fiesta;
  }

  reset() {
    this.elapsed = 0;
    this.voicedTime = 0;
    this.segments = [];
    this.cur = null;
    this.gap = 0;
    this.noteTime = new Map();
    this.recent = [];
    this.greenRun = 0;
    this.bestRun = 0;
    this.greenTime = 0;
    this.offS = 0;
    this.offC = 0;
  }

  /** Desfase promedio (en centésimas) de quien canta respecto a las notas del piano. */
  offset() {
    if (this.offS === 0 && this.offC === 0) return 0;
    return (Math.atan2(this.offS, this.offC) * 100) / (2 * Math.PI);
  }

  /**
   * Procesa un cuadro de análisis.
   * frame = { voiced: boolean, midi: number | null }
   * Devuelve 'silence' | 'voiced' | 'green'.
   */
  push(dt, frame) {
    this.elapsed += dt;
    let state = 'silence';

    if (frame.voiced && Number.isFinite(frame.midi)) {
      const m = frame.midi;
      this.voicedTime += dt;
      const rounded = Math.round(m);
      this.noteTime.set(rounded, (this.noteTime.get(rounded) || 0) + dt);

      if (this.cur && this.gap <= 0.12 && Math.abs(m - this.cur.last) <= 0.8) {
        this.cur.vals.push(m);
        this.cur.dur += dt;
        this.cur.last = m;
      } else {
        this._close();
        this.cur = { vals: [m], dur: dt, last: m };
      }
      this.gap = 0;

      this.recent.push(m);
      if (this.recent.length > 5) this.recent.shift();
      state = this._isGreen() ? 'green' : 'voiced';
    } else {
      this.gap += dt;
      if (this.gap > 0.12) {
        this._close();
        this.cur = null;
        this.recent.length = 0;
      }
    }

    if (state === 'green') {
      this.greenRun += dt;
      this.greenTime += dt;
      if (this.greenRun > this.bestRun) this.bestRun = this.greenRun;
    } else {
      this.greenRun = 0;
    }
    return state;
  }

  _segFrom(c) {
    if (!c || c.dur < 0.12 || c.vals.length < 3) return null;
    const mean = avg(c.vals);
    const std = Math.sqrt(avg(c.vals.map((v) => (v - mean) ** 2))) * 100;
    return { dur: c.dur, mean: median(c.vals), std };
  }

  _close() {
    const seg = this._segFrom(this.cur);
    if (!seg) return;
    this.segments.push(seg);
    if (seg.std <= this.cfg.tolStable) {
      const cents = (seg.mean - Math.round(seg.mean)) * 100;
      const ang = (cents / 100) * 2 * Math.PI;
      this.offS += Math.sin(ang) * seg.dur;
      this.offC += Math.cos(ang) * seg.dur;
    }
  }

  _isGreen() {
    if (this.recent.length < 4) return false;
    const mean = avg(this.recent);
    const std = Math.sqrt(avg(this.recent.map((v) => (v - mean) ** 2))) * 100;
    if (std > this.cfg.tolStable) return false;
    const cents = (mean - Math.round(mean)) * 100;
    return Math.abs(wrapCents(cents - this.offset())) <= this.cfg.tolCenter;
  }

  /** Resumen no destructivo: se puede llamar en pleno canto para mostrar un puntaje parcial. */
  summary() {
    const segs = [...this.segments];
    let offS = this.offS;
    let offC = this.offC;
    const open = this._segFrom(this.cur);
    if (open) {
      segs.push(open);
      if (open.std <= this.cfg.tolStable) {
        const cents = (open.mean - Math.round(open.mean)) * 100;
        const ang = (cents / 100) * 2 * Math.PI;
        offS += Math.sin(ang) * open.dur;
        offC += Math.cos(ang) * open.dur;
      }
    }
    const offset = offS === 0 && offC === 0 ? 0 : (Math.atan2(offS, offC) * 100) / (2 * Math.PI);

    const elapsed = Math.max(this.elapsed, 0.001);
    const presence = clamp(this.voicedTime / (elapsed * 0.5), 0, 1);

    let stableTime = 0;
    let centeredTime = 0;
    for (const s of segs) {
      if (s.std <= this.cfg.tolStable) {
        stableTime += s.dur;
        const cents = (s.mean - Math.round(s.mean)) * 100;
        if (Math.abs(wrapCents(cents - offset)) <= this.cfg.tolCenter) centeredTime += s.dur;
      }
    }
    const steadiness = this.voicedTime > 0 ? clamp(stableTime / this.voicedTime, 0, 1) : 0;
    const centered = stableTime > 0 ? clamp(centeredTime / stableTime, 0, 1) : 0;
    const distinct = [...this.noteTime.values()].filter((t) => t >= 0.25).length;
    const variety = clamp((distinct - 1) / 4, 0, 1);

    // Tiempo cantando con notas firmes, frente a lo que se espera que cante una persona (50 % del tiempo: hay partes instrumentales).
    const stableCoverage = clamp(stableTime / (elapsed * 0.5), 0, 1);
    // Cantar solo una nota o hablar no debe puntuar alto: la variedad y el centrado modulan.
    const raw = stableCoverage * (0.2 + 0.8 * variety) * (0.8 + 0.2 * centered);
    const score = Math.round(100 * Math.pow(raw, this.cfg.curve));

    const pct = (arr, p) => (arr.length ? [...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor(arr.length * p))] : null);
    const stds = segs.map((x) => x.std);
    const durs = segs.map((x) => x.dur);
    const r1 = (x) => (x === null ? null : Math.round(x * 100) / 100);

    return {
      score: clamp(score, 0, 100),
      segmentos: {
        total: segs.length,
        firmes: segs.filter((x) => x.std <= this.cfg.tolStable).length,
        desvEstandarCentesimasP25: r1(pct(stds, 0.25)),
        desvEstandarCentesimasMediana: r1(pct(stds, 0.5)),
        desvEstandarCentesimasP75: r1(pct(stds, 0.75)),
        duracionMedianaSeg: r1(pct(durs, 0.5)),
      },
      raw,
      stableCoverage,
      presence,
      steadiness,
      centered,
      variety,
      distinctNotes: distinct,
      voicedSeconds: this.voicedTime,
      elapsedSeconds: this.elapsed,
      bestGreenRunSeconds: this.bestRun,
      greenSeconds: this.greenTime,
      offsetCents: offset,
      difficulty: this.cfg.label,
    };
  }
}

export function starsFor(score) {
  if (score < 35) return 1;
  if (score < 55) return 2;
  if (score < 72) return 3;
  if (score < 86) return 4;
  return 5;
}

export function messageFor(score) {
  if (score < 35) return 'Buen intento. La voz se calienta cantando: otra más.';
  if (score < 55) return 'Ya se siente el ritmo. Sostén un poco más cada nota.';
  if (score < 72) return 'Muy bien. Se nota que le echaste ganas.';
  if (score < 86) return 'Cantas con mucha firmeza. Eso ya es de escenario.';
  return 'Qué nivel. Esa nota se quedó clavada.';
}
