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
        s.el.textContent = line ? line.text || '♪' : '';
        s.el.style.setProperty('--p', '0%');
      }
    }
    // Avance de color dentro de la línea actual
    const cur = this.lines[idx];
    const nxt = this.lines[idx + 1];
    const curEl = this.slots.find((s) => s.k === 0).el;
    if (cur) {
      const end = nxt ? nxt.t : cur.t + 4;
      const dur = Math.max(0.5, Math.min(end - cur.t, 6));
      const p = Math.max(0, Math.min(1, (t - cur.t) / dur));
      curEl.style.setProperty('--p', (p * 100).toFixed(1) + '%');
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
