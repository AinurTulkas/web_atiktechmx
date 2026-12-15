// Motor de voz: micrófono, análisis de tono, calificación y voz amplificada.
import { createYin, freqToMidi, rms, clamp, PerformanceTracker } from './pitch.js';

const toDb = (x) => (x > 1e-6 ? 20 * Math.log10(x) : -120);
export { toDb };

export class VoiceEngine {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.tap = null;
    this.ch = null;
    this.analyser = null;
    this.buf = null;
    this.yin = null;
    this.voice = null;
    this.timer = null;
    this.interval = 25;
    this.last = 0;
    this.threshold = 0.015;
    this.channel = 'auto';
    this.amplify = false;
    this.volume = 0.4;
    this.reverb = 0.2;
    this.outputId = '';
    this.constraints = { echo: false, ns: false, agc: false };
    this.live = new PerformanceTracker('fiesta');
    this.perf = new PerformanceTracker('fiesta');
    this.scoring = false;
    this.paused = false;
    this.trail = [];
    this.med = [];
    this.lastRms = 0;
    this.loud = 0;
    this.chTick = 0;
    this.state = 'silence';
    this.onFrame = null;
    this.onFeedback = null;
    this.onLost = null;
  }

  get active() {
    return !!this.analyser;
  }

  ensureContext() {
    if (this.ctx) return this.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC({ latencyHint: 'interactive' });
    if (this.outputId && this.ctx.setSinkId) this.ctx.setSinkId(this.outputId).catch(() => {});
    return this.ctx;
  }

  async listDevices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    return { inputs: all.filter((d) => d.kind === 'audioinput'), outputs: all.filter((d) => d.kind === 'audiooutput') };
  }

  async start(deviceId) {
    this.ensureContext();
    await this.ctx.resume();
    this.stopInput();
    const audio = {
      echoCancellation: this.constraints.echo, noiseSuppression: this.constraints.ns, autoGainControl: this.constraints.agc, voiceIsolation: false,
      googEchoCancellation: this.constraints.echo, googNoiseSuppression: this.constraints.ns, googAutoGainControl: this.constraints.agc,
      googHighpassFilter: false, googTypingNoiseDetection: false, latency: { ideal: 0 },
    };
    if (deviceId) audio.deviceId = { exact: deviceId };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio });
    } catch (e) {
      if (deviceId && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
        delete audio.deviceId;
        stream = await navigator.mediaDevices.getUserMedia({ audio });
      } else throw e;
    }
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings ? track.getSettings() : {};
    this.deviceId = settings.deviceId || deviceId || null;
    this.label = track.label || '';
    this.settings = settings;
    track.onended = () => {
      this.stopInput();
      if (this.onLost) this.onLost();
    };
    this.source = this.ctx.createMediaStreamSource(stream);
    this.buildTap(settings.channelCount);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = this.ctx.sampleRate > 50000 ? 4096 : 2048;
    this.analyser.smoothingTimeConstant = 0;
    this.buf = new Float32Array(this.analyser.fftSize);
    this.yin = createYin(this.ctx.sampleRate);
    this.interval = this.ctx.sampleRate > 50000 ? 40 : 25;
    this.tap.connect(this.analyser);
    this.buildVoice();
    this.startLoop();
    const latencyMs = Math.round(((this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0)) * 1000);
    return { label: this.label, settings, latencyMs, contextRate: this.ctx.sampleRate };
  }

  stopInput() {
    this.stopLoop();
    if (this.source) {
      try { this.source.disconnect(); } catch { /* ya desconectado */ }
    }
    this.teardownVoice();
    this.teardownChannels();
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.source = null;
    this.tap = null;
    this.analyser = null;
  }

  stop() {
    this.stopInput();
  }

  // ---- Canales (los receptores de dos micrófonos entregan izquierdo y derecho)
  teardownChannels() {
    if (!this.ch) return;
    Object.values(this.ch).forEach((n) => {
      if (n && typeof n.disconnect === 'function') {
        try { n.disconnect(); } catch { /* ya desconectado */ }
      }
    });
    this.ch = null;
  }

  buildTap(channelCount) {
    this.teardownChannels();
    const ctx = this.ctx;
    if (!channelCount || channelCount < 2) {
      this.tap = this.source;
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
    this.source.connect(splitter);
    splitter.connect(gL, 0);
    splitter.connect(gR, 1);
    splitter.connect(aL, 0);
    splitter.connect(aR, 1);
    gL.connect(mono);
    gR.connect(mono);
    this.ch = { splitter, gL, gR, mono, aL, aR, bufL: new Float32Array(1024), bufR: new Float32Array(1024), cur: 'mix', pending: null, pendingN: 0, l: 0, r: 0 };
    this.tap = mono;
    this.setChannel(this.channel);
  }

  setChannel(mode) {
    this.channel = mode;
    if (!this.ch) return;
    const use = mode === 'auto' ? 'mix' : mode;
    this.applyChannel(use);
  }

  applyChannel(use) {
    const g = { mix: [1, 1], left: [1, 0], right: [0, 1] }[use] || [1, 1];
    const t = this.ctx ? this.ctx.currentTime : 0;
    for (const [node, v] of [[this.ch.gL, g[0]], [this.ch.gR, g[1]]]) {
      if (node.gain.setTargetAtTime) node.gain.setTargetAtTime(v, t, 0.04);
      else node.gain.value = v;
    }
    this.ch.cur = use;
  }

  updateChannels() {
    const c = this.ch;
    if (!c) return;
    c.aL.getFloatTimeDomainData(c.bufL);
    c.aR.getFloatTimeDomainData(c.bufR);
    c.l = rms(c.bufL);
    c.r = rms(c.bufR);
    if (this.channel !== 'auto') return;
    const min = Math.max(0.004, this.threshold * 0.5);
    let target = c.cur;
    if (c.l > min || c.r > min) target = c.l > c.r * 2 ? 'left' : c.r > c.l * 2 ? 'right' : 'mix';
    if (target !== c.cur) {
      c.pendingN = c.pending === target ? c.pendingN + 1 : 1;
      c.pending = target;
      if (c.pendingN >= 8) {
        this.applyChannel(target);
        c.pending = null;
        c.pendingN = 0;
      }
    } else {
      c.pending = null;
      c.pendingN = 0;
    }
  }

  // ---- Voz amplificada
  buildVoice() {
    this.teardownVoice();
    const ctx = this.ctx;
    const dry = ctx.createGain();
    const wet = ctx.createGain();
    const conv = ctx.createConvolver();
    const len = Math.floor(ctx.sampleRate * 1.6);
    const ir = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = ir.getChannelData(c);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.4);
    }
    conv.buffer = ir;
    const master = ctx.createGain();
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -6;
    comp.knee.value = 0;
    comp.ratio.value = 20;
    comp.attack.value = 0.002;
    comp.release.value = 0.1;
    this.tap.connect(dry);
    dry.connect(master);
    this.tap.connect(conv);
    conv.connect(wet);
    wet.connect(master);
    master.connect(comp);
    comp.connect(ctx.destination);
    this.voice = { dry, wet, conv, master, comp };
    this.applyVoice();
  }

  teardownVoice() {
    if (!this.voice) return;
    Object.values(this.voice).forEach((n) => {
      try { n.disconnect(); } catch { /* ya desconectado */ }
    });
    this.voice = null;
  }

  applyVoice(force) {
    if (!this.voice) return;
    const on = force === undefined ? this.amplify : force;
    this.voice.master.gain.setTargetAtTime(on ? this.volume * this.volume * 1.5 : 0, this.ctx.currentTime, 0.03);
    this.voice.dry.gain.value = 1;
    this.voice.wet.gain.value = this.reverb * 0.25;
  }

  setAmplify(on) { this.amplify = on; this.applyVoice(); }
  setVolume(v) { this.volume = v; this.applyVoice(); }
  setReverb(v) { this.reverb = v; this.applyVoice(); }

  async setOutput(id) {
    this.outputId = id || '';
    if (this.ctx && this.ctx.setSinkId) await this.ctx.setSinkId(this.outputId);
  }

  get canChooseOutput() {
    return !!(this.ctx && typeof this.ctx.setSinkId === 'function') || (typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype);
  }

  async calibrate(ms = 2000) {
    if (!this.analyser) return this.threshold;
    const vals = [];
    const t0 = performance.now();
    while (performance.now() - t0 < ms) {
      this.analyser.getFloatTimeDomainData(this.buf);
      vals.push(rms(this.buf));
      await new Promise((r) => setTimeout(r, 40));
    }
    vals.sort((a, b) => a - b);
    const p90 = vals[Math.floor(vals.length * 0.9)] || 0.003;
    this.threshold = clamp(p90 * 2.2, 0.004, 0.2);
    return this.threshold;
  }

  // ---- Calificación
  beginScoring(difficulty) {
    this.perf.setDifficulty(difficulty);
    this.live.setDifficulty(difficulty);
    this.perf.reset();
    this.stats = { frames: 0, above: 0, pitched: 0, rejected: 0 };
    this.scoring = true;
    this.paused = false;
  }

  pauseScoring(p) { this.paused = !!p; }

  partial() { return this.scoring ? this.perf.summary() : null; }

  endScoring() {
    if (!this.scoring) return null;
    this.scoring = false;
    const sum = this.perf.summary();
    sum.deteccion = { ...this.stats };
    return sum;
  }

  // ---- Bucle de análisis
  startLoop() {
    this.stopLoop();
    this.last = performance.now();
    this.timer = setInterval(() => this.tick(), this.interval);
  }

  stopLoop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  tick() {
    if (!this.analyser) return;
    const now = performance.now();
    const dt = clamp((now - this.last) / 1000, 0.005, 0.2);
    this.last = now;
    this.analyser.getFloatTimeDomainData(this.buf);
    const level = rms(this.buf);
    this.lastRms = level;

    let midi = null;
    let hz = null;
    let voiced = false;
    const counting = this.scoring && !this.paused;
    if (counting) this.stats.frames++;
    if (level >= this.threshold) {
      if (counting) this.stats.above++;
      const r = this.yin(this.buf);
      if (r && r.clarity >= 0.75) {
        midi = freqToMidi(r.freq);
        hz = r.freq;
        voiced = true;
        if (counting) this.stats.pitched++;
      } else if (counting) this.stats.rejected++;
    }
    const frame = { voiced, midi };
    const st = this.live.push(dt, frame);
    if (counting) this.perf.push(dt, frame);
    if (this.live.elapsed > 45 && !this.scoring) this.live.reset();
    this.state = st;

    let shown = null;
    if (voiced) {
      this.med.push(midi);
      if (this.med.length > 3) this.med.shift();
      shown = [...this.med].sort((a, b) => a - b)[this.med.length >> 1];
    } else this.med.length = 0;
    this.trail.push({ t: now, midi: shown, st });
    while (this.trail.length && now - this.trail[0].t > 6000) this.trail.shift();

    if (this.ch && now - this.chTick > 200) {
      this.chTick = now;
      this.updateChannels();
    }

    // Protección contra silbidos
    if (this.amplify) {
      this.loud = level > 0.55 ? this.loud + dt : Math.max(0, this.loud - dt);
      if (this.loud > 0.7) {
        this.loud = 0;
        this.volume = Math.max(0.05, this.volume * 0.8);
        this.applyVoice();
        if (this.onFeedback) this.onFeedback(this.volume);
      }
    } else this.loud = 0;

    if (this.onFrame) this.onFrame({ now, dt, level, voiced, midi: shown, hz, state: st });
  }
}
