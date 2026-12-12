// Vista de letra sincronizada, compartida por la pantalla grande y el celular.
import { indexAt } from './lyrics.js';

export class LyricsView {
  /**
   * container: elemento donde se dibuja.
   * getTime: () => segundos de la canción (ya con el ajuste aplicado).
   */
  constructor(container, getTime, { before = 1, after = 3 } = {}) {
    this.el = container;
    this.getTime = getTime;
    this.before = before;
    this.after = after;
    this.lines = [];
    this.lastIdx = -2;
    this.timer = null;
    this.el.classList.add('lv');
    this.build();
  }

  build() {
    this.el.innerHTML = '';
    this.slots = [];
    for (let i = -this.before; i <= this.after; i++) {
      const d = document.createElement('div');
      d.className = 'lv-line ' + (i < 0 ? 'lv-prev' : i === 0 ? 'lv-cur' : 'lv-next');
      d.dataset.k = String(i);
      this.el.appendChild(d);
      this.slots.push({ k: i, el: d });
    }
    this.gap = document.createElement('div');
    this.gap.className = 'lv-gap';
    this.el.appendChild(this.gap);
  }

  /** Parte la línea actual en palabras con su fracción de avance (por caracteres). */
  buildWords(el, text) {
    el.textContent = '';
    this.words = [];
    const parts = String(text).split(/(\s+)/).filter((x) => x !== '');
    const total = Math.max(1, parts.join('').length);
    let pos = 0;
    for (const part of parts) {
      if (/^\s+$/.test(part)) {
        el.appendChild(document.createTextNode(part));
        pos += part.length;
        continue;
      }
      const span = document.createElement('span');
      span.className = 'lv-word';
      span.textContent = part;
      el.appendChild(span);
      this.words.push({ el: span, from: pos / total, to: (pos + part.length) / total });
      pos += part.length;
    }
  }

  setLines(lines) {
    this.lines = lines || [];
    this.lastIdx = -2;
    this.render(true);
  }

  start() {
    this.stop();
    this.timer = setInterval(() => this.render(false), 80);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  render(force) {
    const t = this.getTime();
    const idx = indexAt(this.lines, t);
    if (force || idx !== this.lastIdx) {
      this.lastIdx = idx;
      for (const s of this.slots) {
        const line = this.lines[idx + s.k];
        if (s.k === 0) this.buildWords(s.el, line ? line.text || '♪' : '');
        else s.el.textContent = line ? line.text || '♪' : '';
      }
    }
    // Avance de color palabra por palabra dentro de la línea actual.
    // (Un degradado sobre todo el renglón pintaba a la vez la primera y la
    // segunda fila cuando la línea se partía en dos.)
    const cur = this.lines[idx];
    const nxt = this.lines[idx + 1];
    if (cur && this.words) {
      const end = nxt ? nxt.t : cur.t + 4;
      const dur = Math.max(0.5, Math.min(end - cur.t, 6));
      const p = Math.max(0, Math.min(1, (t - cur.t) / dur));
      for (const w of this.words) {
        if (p >= w.to) {
          w.el.className = 'lv-word sung';
          w.el.style.setProperty('--p', '100%');
        } else if (p > w.from) {
          w.el.className = 'lv-word partial';
          w.el.style.setProperty('--p', (((p - w.from) / (w.to - w.from)) * 100).toFixed(1) + '%');
        } else {
          w.el.className = 'lv-word';
          w.el.style.setProperty('--p', '0%');
        }
      }
    }
    // Cuenta regresiva en pausas largas
    const upcoming = idx < 0 ? this.lines[0] : nxt;
    const sinceCur = idx < 0 ? t : t - (cur ? cur.t : 0);
    const gapLong = idx < 0 || (cur && cur.text === '') || (nxt && nxt.t - (cur ? cur.t : 0) > 9 && sinceCur > 4);
    if (upcoming && gapLong) {
      const left = Math.ceil(upcoming.t - t);
      this.gap.textContent = left > 0 && left <= 5 ? 'Entras en ' + left : left > 5 ? '♪ ♪ ♪' : '';
    } else {
      this.gap.textContent = '';
    }
  }
}
