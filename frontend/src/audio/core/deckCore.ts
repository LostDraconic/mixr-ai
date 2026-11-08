/**
 * DeckCore — the sample-accurate playback engine that runs inside an AudioWorklet.
 * It has no Web Audio dependency, so the exact same code is unit-tested in Node,
 * run live in the deck worklet and run in OfflineAudioContext renders.
 *
 * Two read paths:
 *   - WSOLA (key-lock on): pitch-preserving time stretch. Bit-transparent at ratio 1.
 *   - Vinyl (key-lock off, scratching, spins): cubic-interpolated resampling.
 *
 * `pos` always advances by exactly `rate` source frames per output frame, so the
 * musical position never drifts regardless of which read path produces the audio.
 * All positions below are in source frames (doubles); all event times are context frames.
 */

export const GRAIN = 2048;
export const HOP = GRAIN / 2;
// +/- source frames for the WSOLA similarity search. Small on purpose: rhythm accuracy beats the
// last bit of smoothness for DJ use (grains never stray more than ~5.8 ms from the beat grid).
const SEARCH = 256;
const DECIM = 4;
const FADE = 256; // click-free jump crossfade
const PLAY_FADE = 64;

export type DeckEvent =
  | { type: 'play'; frame: number; pos?: number; tempo?: number }
  | { type: 'stop'; frame: number }
  | { type: 'seek'; frame: number; pos: number }
  | { type: 'loopOn'; frame: number; start: number; length: number; jump?: boolean }
  | { type: 'loopOff'; frame: number }
  | { type: 'tempo'; frame: number; ratio: number; rampFrames?: number }
  /** Vinyl-physics rate envelope. kind: 'backspin' goes backwards fast then settles, 'brake' decays to 0. */
  | { type: 'spin'; frame: number; durFrames: number; kind: 'backspin' | 'brake'; stopAfter: boolean }
  /** gains = [main, vocals, drums, bass, other] */
  | { type: 'stems'; frame: number; gains: number[]; rampFrames: number };

export interface DeckStatus {
  frame: number; pos: number; rate: number; tempo: number; playing: boolean;
  loopStart: number; loopLen: number; ended: boolean;
}

interface Voice { src: number; phase: number; fade: number; rate: number; windowed: boolean; }

const hann = new Float32Array(GRAIN);
for (let i = 0; i < GRAIN; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / GRAIN);

export class DeckCore {
  private layers: (Float32Array[] | null)[] = [null, null, null, null, null];
  private mono: Float32Array | null = null;
  length = 0;

  pos = 0;
  playing = false;
  ended = false;
  tempo = 1;
  keyLock = true;
  loopStart = 0;
  loopLen = 0;

  private events: DeckEvent[] = [];
  private tempoInc = 0;
  private tempoLeft = 0;
  private rate = 1;
  private spinLeft = 0;
  private spinTotal = 0;
  private spinKind: 'backspin' | 'brake' = 'brake';
  private spinStop = false;
  private spinFrom = 1;
  private scratching = false;
  private scratchTarget = 0;
  private scratchRate = 0;
  private nudge = 0;
  private level = 0; // play/stop gate
  private levelTarget = 0;
  private pendingStop = false;
  private attack = 1; // 0..1 ramp after a jump
  private voices: Voice[] = [];
  private grainIn = 0;
  private lastSrc = -1;
  private wasWsola = false;
  private gains = [1, 0, 0, 0, 0];
  private gainTarget = [1, 0, 0, 0, 0];
  private gainInc = [0, 0, 0, 0, 0];
  private gainLeft = 0;
  private sl = 0;
  private sr = 0;

  /** Load a stereo buffer. Positions and pending events are reset. */
  load(left: Float32Array, right: Float32Array): void {
    this.layers = [[left, right], null, null, null, null];
    this.length = left.length;
    const m = new Float32Array(Math.ceil(left.length / DECIM));
    for (let i = 0; i < m.length; i++) {
      const j = i * DECIM;
      m[i] = 0.5 * (left[j] + right[j]);
    }
    this.mono = m;
    this.reset();
  }

  /** Attach separated stems; index 1=vocals 2=drums 3=bass 4=other. */
  loadStem(index: number, left: Float32Array, right: Float32Array): void {
    this.layers[index] = [left, right];
  }

  unload(): void {
    this.layers = [null, null, null, null, null];
    this.mono = null;
    this.length = 0;
    this.reset();
  }

  private reset(): void {
    this.pos = 0; this.playing = false; this.ended = false; this.tempo = 1; this.rate = 1;
    this.tempoLeft = 0; this.loopLen = 0; this.events = []; this.voices = []; this.grainIn = 0;
    this.lastSrc = -1; this.level = 0; this.levelTarget = 0; this.pendingStop = false; this.spinLeft = 0;
    this.scratching = false; this.gains = [1, 0, 0, 0, 0]; this.gainTarget = [1, 0, 0, 0, 0]; this.gainLeft = 0;
    this.attack = 1;
  }

  /** Queue an event at an absolute context frame. Past-due events fire at the next render. */
  schedule(ev: DeckEvent): void {
    let i = this.events.length;
    while (i > 0 && this.events[i - 1].frame > ev.frame) i--;
    this.events.splice(i, 0, ev);
  }

  clearEvents(): void { this.events = []; }

  /** Manual-override: drop anything scheduled and stop spinning/ramping where we are. */
  cancelAutomation(): void {
    this.events = [];
    this.tempoLeft = 0;
    this.spinLeft = 0;
  }

  setKeyLock(on: boolean): void { this.keyLock = on; }
  setTempoLive(ratio: number): void { this.tempoInc = (ratio - this.tempo) / 512; this.tempoLeft = 512; }
  setNudge(amount: number): void { this.nudge = amount; }
  scratchBegin(): void { if (!this.scratching) { this.scratching = true; this.scratchRate = this.playing ? this.rate : 0; this.scratchTarget = 0; this.levelTarget = 1; } }
  scratchMove(rate: number): void { this.scratchTarget = rate; }
  scratchEnd(): void {
    this.scratching = false;
    if (!this.playing) this.levelTarget = 0;
    this.pendingStop = false;
  }

  render(outL: Float32Array, outR: Float32Array, startFrame: number): void {
    const n = outL.length;
    let off = 0;
    while (off < n) {
      const nowFrame = startFrame + off;
      while (this.events.length && this.events[0].frame <= nowFrame) this.apply(this.events.shift()!);
      let count = n - off;
      if (this.events.length) count = Math.min(count, this.events[0].frame - nowFrame);
      this.renderSegment(outL, outR, off, count);
      off += count;
    }
  }

  status(frame: number): DeckStatus {
    return {
      frame, pos: this.pos, rate: this.scratching ? this.scratchRate : this.rate, tempo: this.tempo, playing: this.playing,
      loopStart: this.loopStart, loopLen: this.loopLen, ended: this.ended,
    };
  }

  private apply(ev: DeckEvent): void {
    switch (ev.type) {
      case 'play':
        if (ev.tempo !== undefined) { this.tempo = ev.tempo; this.tempoLeft = 0; }
        if (ev.pos !== undefined) {
          if (this.level > 0.001 && this.playing) this.jump(ev.pos);
          else { this.pos = ev.pos; this.restartGrains(); }
        } else if (!this.playing) this.restartGrains();
        this.playing = true; this.ended = false; this.pendingStop = false; this.levelTarget = 1; this.spinLeft = 0;
        break;
      case 'stop':
        this.playing = false; this.levelTarget = this.scratching ? 1 : 0; this.pendingStop = false; this.spinLeft = 0;
        break;
      case 'seek':
        if (this.playing || this.level > 0.001) this.jump(ev.pos); else { this.pos = ev.pos; this.restartGrains(); }
        break;
      case 'loopOn':
        this.loopStart = ev.start; this.loopLen = ev.length;
        if (ev.jump) this.jump(ev.start);
        break;
      case 'loopOff':
        this.loopLen = 0;
        break;
      case 'tempo':
        if (ev.rampFrames && ev.rampFrames > 0) { this.tempoLeft = ev.rampFrames; this.tempoInc = (ev.ratio - this.tempo) / ev.rampFrames; }
        else { this.tempo = ev.ratio; this.tempoLeft = 0; }
        break;
      case 'spin':
        this.spinLeft = ev.durFrames; this.spinTotal = ev.durFrames; this.spinKind = ev.kind;
        this.spinStop = ev.stopAfter; this.spinFrom = this.rate;
        this.loopLen = 0;
        break;
      case 'stems':
        for (let i = 0; i < 5; i++) {
          this.gainTarget[i] = this.layers[i] || i === 0 ? ev.gains[i] : 0;
          this.gainInc[i] = (this.gainTarget[i] - this.gains[i]) / Math.max(1, ev.rampFrames);
        }
        this.gainLeft = Math.max(1, ev.rampFrames);
        break;
    }
  }

  /** Click-free position jump: existing audio fades as the new position fades in. */
  private jump(to: number): void {
    for (const v of this.voices) if (v.fade < 0) v.fade = FADE;
    if (!this.wasWsola) this.voices.push({ src: this.pos, phase: 0, fade: FADE, rate: this.rate, windowed: false });
    this.pos = to;
    this.attack = 0;
    this.restartGrains();
  }

  /** Begin a grain at the Hann peak so it perfectly reconstructs with the next normal grain. */
  private restartGrains(): void {
    this.voices = this.voices.filter((v) => v.fade >= 0);
    this.voices.push({ src: Math.round(this.pos), phase: HOP, fade: -1, rate: 1, windowed: true });
    this.lastSrc = Math.round(this.pos);
    this.grainIn = HOP;
  }

  /** WSOLA: pick the grain start near the nominal position that best continues the previous grain. */
  private spawnGrain(): void {
    // A grain plays its source at unit rate. Anchor its CENTRE (the Hann peak, HOP samples in) to where
    // the musical position will be at that moment, so stretched audio is centred on the beat grid.
    const nominal = this.pos + (this.rate - 1) * HOP;
    const cont = this.lastSrc + HOP;
    let best: number;
    if (this.lastSrc < 0 || !this.mono) best = Math.round(nominal);
    else if (Math.abs(cont - nominal) < 1.5) best = cont;
    else best = this.searchBest(cont, nominal);
    this.voices.push({ src: best, phase: 0, fade: -1, rate: 1, windowed: true });
    this.lastSrc = best;
    this.grainIn = HOP;
  }

  private searchBest(cont: number, nominal: number): number {
    const m = this.mono!;
    const refStart = Math.floor(cont / DECIM);
    const len = Math.floor(HOP / DECIM);
    const center = Math.floor(nominal / DECIM);
    const lags = Math.floor(SEARCH / DECIM);
    if (refStart < 0 || refStart + len >= m.length) return Math.round(nominal);
    let bestScore = -Infinity;
    let bestLag = 0;
    // never let the drift grow: candidates must be at least as close to the grid as the natural continuation
    const contLag = Math.round((cont - nominal) / DECIM);
    const lo = contLag < 0 ? Math.max(-lags, contLag) : -lags;
    const hi = contLag > 0 ? Math.min(lags, contLag) : lags;
    for (let lag = lo; lag <= hi; lag++) {
      const c = center + lag;
      if (c < 0 || c + len >= m.length) continue;
      let xy = 0;
      let yy = 1e-9;
      for (let i = 0; i < len; i++) {
        const y = m[c + i];
        xy += m[refStart + i] * y;
        yy += y * y;
      }
      // normalised correlation with a mild preference for staying close to the beat grid
      // the second term breaks ties in silence/sparse audio in favour of the grid position
      const d = Math.abs(lag) / lags;
      const score = (xy / Math.sqrt(yy)) * (1 - 0.4 * d) - 0.02 * d;
      if (score > bestScore) { bestScore = score; bestLag = lag; }
    }
    return Math.max(0, center * DECIM + bestLag * DECIM);
  }

  /** Sum all active layers at an integer frame into sl/sr. */
  private read(i: number): void {
    if (i < 0 || i >= this.length) { this.sl = 0; this.sr = 0; return; }
    const g = this.gains;
    let l = 0; let r = 0;
    for (let k = 0; k < 5; k++) {
      const gk = g[k];
      if (gk === 0) continue;
      const lay = this.layers[k];
      if (!lay) continue;
      l += lay[0][i] * gk;
      r += lay[1][i] * gk;
    }
    this.sl = l; this.sr = r;
  }

  /** Catmull-Rom cubic interpolation for variable-rate (vinyl) playback. */
  private readCubic(p: number): void {
    const i = Math.floor(p);
    const t = p - i;
    this.read(i - 1); const al = this.sl; const ar = this.sr;
    this.read(i); const bl = this.sl; const br = this.sr;
    this.read(i + 1); const cl = this.sl; const cr = this.sr;
    this.read(i + 2); const dl = this.sl; const dr = this.sr;
    this.sl = bl + 0.5 * t * (cl - al + t * (2 * al - 5 * bl + 4 * cl - dl + t * (3 * (bl - cl) + dl - al)));
    this.sr = br + 0.5 * t * (cr - ar + t * (2 * ar - 5 * br + 4 * cr - dr + t * (3 * (br - cr) + dr - ar)));
  }

  private spinRate(): number {
    const x = 1 - this.spinLeft / this.spinTotal;
    if (this.spinKind === 'brake') return this.spinFrom * (1 - x) * (1 - x);
    // backspin: hand throws the platter backwards in ~8% of the time, then it coasts to rest
    if (x < 0.08) return this.spinFrom + (-5 - this.spinFrom) * (x / 0.08);
    const y = (x - 0.08) / 0.92;
    return -5 * (1 - y) * (1 - y);
  }

  private renderSegment(outL: Float32Array, outR: Float32Array, off: number, n: number): void {
    const hasAudio = this.length > 0;
    for (let i = off; i < off + n; i++) {
      // gate
      if (this.level < this.levelTarget) this.level = Math.min(this.levelTarget, this.level + 1 / PLAY_FADE);
      else if (this.level > this.levelTarget) this.level = Math.max(this.levelTarget, this.level - 1 / PLAY_FADE);

      if (!hasAudio || (this.level === 0 && !this.playing && !this.scratching)) {
        outL[i] = 0; outR[i] = 0;
        if (this.voices.length) this.voices = [];
        this.wasWsola = false;
        continue;
      }

      if (this.gainLeft > 0) {
        for (let k = 0; k < 5; k++) this.gains[k] += this.gainInc[k];
        if (--this.gainLeft === 0) for (let k = 0; k < 5; k++) this.gains[k] = this.gainTarget[k];
      }

      if (this.tempoLeft > 0) {
        this.tempo += this.tempoInc;
        this.tempoLeft--;
      }

      const spinning = this.spinLeft > 0;
      let rate: number;
      if (this.scratching) {
        this.scratchRate += (this.scratchTarget - this.scratchRate) * 0.012;
        rate = this.scratchRate;
      } else if (spinning) {
        rate = this.spinRate();
        if (--this.spinLeft === 0 && this.spinStop) { this.playing = false; this.levelTarget = 0; }
      } else if (this.playing) {
        rate = this.tempo * (1 + this.nudge);
      } else {
        rate = 0;
      }
      this.rate = rate;

      const useWsola = this.keyLock && !this.scratching && !spinning && this.playing;
      if (useWsola !== this.wasWsola) {
        // switching read paths: crossfade without moving the musical position
        if (useWsola) { const p = this.pos; this.jump(p); }
        else {
          for (const v of this.voices) if (v.fade < 0) v.fade = FADE;
          this.attack = 0;
        }
        this.wasWsola = useWsola;
      }

      let l = 0; let r = 0;

      if (useWsola) {
        if (this.grainIn <= 0) this.spawnGrain();
        this.grainIn--;
      } else if (rate !== 0 || this.level > 0) {
        this.readCubic(this.pos);
        l = this.sl; r = this.sr;
      }

      // grains and fading-out tails
      let voiceSumL = 0; let voiceSumR = 0; let attackL = 0; let attackR = 0;
      for (let v = this.voices.length - 1; v >= 0; v--) {
        const vo = this.voices[v];
        let g = 1;
        if (vo.windowed) {
          if (vo.phase >= GRAIN) { this.voices.splice(v, 1); continue; }
          g = hann[vo.phase++];
        }
        if (vo.rate === 1 && vo.windowed) { this.read(vo.src++); } else { this.readCubic(vo.src); vo.src += vo.rate; }
        if (vo.fade >= 0) {
          g *= vo.fade / FADE;
          vo.fade--;
          if (vo.fade < 0) { this.voices.splice(v, 1); continue; }
          voiceSumL += this.sl * g; voiceSumR += this.sr * g;
        } else {
          attackL += this.sl * g; attackR += this.sr * g;
        }
      }
      if (this.attack < 1) this.attack = Math.min(1, this.attack + 1 / FADE);
      l = (l + attackL) * this.attack + voiceSumL;
      r = (r + attackR) * this.attack + voiceSumR;

      outL[i] = l * this.level;
      outR[i] = r * this.level;

      // advance the musical position
      this.pos += rate;
      if (this.loopLen > 0 && rate > 0 && this.pos >= this.loopStart + this.loopLen) {
        this.jump(this.pos - this.loopLen);
      }
      if (this.pos < 0) { this.pos = 0; if (this.scratchTarget < 0) this.scratchTarget = 0; }
      if (this.pos >= this.length && this.playing) {
        this.pos = this.length; this.playing = false; this.ended = true; this.levelTarget = 0; this.voices = [];
      }
    }
  }
}
