/**
 * MixEngine builds the whole signal graph on any BaseAudioContext, so the same code runs
 * live (AudioContext) and for previews/exports (OfflineAudioContext).
 *
 *  deck worklet -> trim -> LR4 3-band isolator -> LP -> HP -> [pre-fader send point]
 *      -> fader -> crossfader gain -> master bus -> master gain -> limiter -> recorder -> out
 *  send point -> echo / delay / reverb -> master bus (post-fader, so tails survive a fader cut)
 *
 * Every control has one normalized value; mapping to the real AudioParam lives in PARAMS.
 * Automation uses AudioParam timelines (never UI timers) and is mirrored in JS so that
 * the interface can display the values the audio thread is actually following.
 */
import type { DeckEvent, DeckStatus } from './core/deckCore';

export const SAMPLE_RATE = 44100;
export type DeckId = 0 | 1;

export type StripParam = 'eqLow' | 'eqMid' | 'eqHigh' | 'filter' | 'fader' | 'trim' | 'echoSend' | 'echoFb' | 'delaySend' | 'reverbSend';
export type GlobalParam = 'xfade' | 'master' | 'riser' | 'cueMix' | 'cueVolume';
/** stereo: master only · quad: master on outputs 1-2, headphones on 3-4 · split: headphones left, master right (mono each) · external: headphones go to cueStream for a second device */
export type OutputMode = 'stereo' | 'quad' | 'split' | 'external';

export interface AutoPt { t: number; v: number; curve?: 'lin' | 'step' | 'ease'; }

/* ------- value mappings (exported for tests and the timeline editor) ------- */
export const knobToGain = (v: number): number => (v <= -0.999 ? 0 : v < 0 ? Math.pow(1 + v, 2.2) : 1 + v);
export const faderToGain = (v: number): number => (v <= 0 ? 0 : v * v);
export const filterToLP = (v: number): number => (v < 0 ? 22050 * Math.pow(100 / 22050, -v) : 22050);
export const filterToHP = (v: number): number => (v > 0 ? 10 * Math.pow(9000 / 10, v) : 10);

/** Equal-power crossfader. x in 0..1: 0 = A only, 1 = B only. */
export function xfadeGains(x: number, curve: XfadeCurve = 'power'): [number, number] {
  const c = Math.min(1, Math.max(0, x));
  if (curve === 'linear') return [1 - c, c];
  if (curve === 'cut') return [Math.min(1, (1 - c) * 12), Math.min(1, c * 12)];
  return [Math.cos((c * Math.PI) / 2), Math.sin((c * Math.PI) / 2)];
}
export type XfadeCurve = 'power' | 'linear' | 'cut';

function evalPts(pts: AutoPt[], t: number): number {
  if (t <= pts[0].t) return pts[0].v;
  for (let i = 1; i < pts.length; i++) {
    if (t < pts[i].t) {
      const a = pts[i - 1]; const b = pts[i];
      const x = (t - a.t) / Math.max(1e-6, b.t - a.t);
      if (b.curve === 'step') return a.v;
      const y = b.curve === 'ease' ? x * x * (3 - 2 * x) : x;
      return a.v + (b.v - a.v) * y;
    }
  }
  return pts[pts.length - 1].v;
}
export { evalPts as evaluateAutomation };

/** One control: an AudioParam set driven through a value map, plus its automation mirror. */
class Control {
  value: number;
  pts: AutoPt[] | null = null;
  constructor(private ctx: BaseAudioContext, private targets: { p: AudioParam; map: (v: number) => number }[], initial: number) {
    this.value = initial;
    for (const { p, map } of targets) p.value = map(initial);
  }
  current(now: number): number { return this.pts ? evalPts(this.pts, now) : this.value; }
  set(v: number): void {
    const now = this.ctx.currentTime;
    this.pts = null; this.value = v;
    for (const { p, map } of this.targets) {
      p.cancelScheduledValues(now);
      p.setTargetAtTime(map(v), now, 0.006);
    }
  }
  /** Replace this control's future with an automation curve. Dense sampling keeps nonlinear maps accurate. */
  schedule(pts: AutoPt[]): void {
    if (!pts.length) return;
    const now = this.ctx.currentTime;
    const holdValue = this.current(now); // what the control is doing right now (not the param's intrinsic value)
    let sorted = [...pts].sort((a, b) => a.t - b.t);
    // anything already in the past collapses into the curve's value right now
    if (sorted[0].t < now) {
      const v = evalPts(sorted, now);
      sorted = [{ t: now, v }, ...sorted.filter((p) => p.t > now)];
    }
    this.pts = sorted;
    this.value = sorted[sorted.length - 1].v;
    for (const { p, map } of this.targets) {
      p.cancelScheduledValues(now);
      if (sorted[0].t > now) p.setValueAtTime(map(holdValue), now);
      let prev = sorted[0];
      p.setValueAtTime(map(prev.v), Math.max(now, prev.t));
      for (let i = 1; i < sorted.length; i++) {
        const b = sorted[i];
        const dur = b.t - prev.t;
        if (dur <= 0) { p.setValueAtTime(map(b.v), b.t); prev = b; continue; }
        if (b.curve === 'step') {
          // 4 ms slew instead of a true step: audibly a cut, but with no click
          p.setValueAtTime(map(prev.v), Math.max(prev.t, b.t - 0.004));
          p.linearRampToValueAtTime(map(b.v), b.t);
        } else {
          const steps = Math.max(1, Math.min(600, Math.ceil(dur / 0.02)));
          for (let s = 1; s <= steps; s++) {
            const x = s / steps;
            const y = b.curve === 'ease' ? x * x * (3 - 2 * x) : x;
            p.linearRampToValueAtTime(map(prev.v + (b.v - prev.v) * y), prev.t + dur * x);
          }
        }
        prev = b;
      }
    }
  }
  /** Manual takeover: freeze the control exactly where the automation currently is. */
  hold(): void {
    const now = this.ctx.currentTime;
    const v = this.current(now);
    this.set(v);
  }
}

function makeNoiseBuffer(ctx: BaseAudioContext, seconds: number): AudioBuffer {
  const buf = ctx.createBuffer(2, Math.floor(seconds * ctx.sampleRate), ctx.sampleRate);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2147483648 - 1; };
  for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = rnd(); }
  return buf;
}

/** Synthesized plate-like impulse: exponentially decaying filtered noise with a soft onset. */
function makeReverbIR(ctx: BaseAudioContext, seconds = 2.8): AudioBuffer {
  const n = Math.floor(seconds * ctx.sampleRate);
  const buf = ctx.createBuffer(2, n, ctx.sampleRate);
  let seed = 777;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2147483648 - 1; };
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / n;
      const damp = 0.55 - 0.45 * t; // highs decay faster
      lp += damp * (rnd() - lp);
      d[i] = lp * Math.pow(1 - t, 3.2) * Math.min(1, i / (0.004 * ctx.sampleRate));
    }
  }
  return buf;
}

interface Echo { input: GainNode; delay: DelayNode; fb: GainNode; output: GainNode; }

function makeEcho(ctx: BaseAudioContext, dest: AudioNode, hpHz: number, lpHz: number): Echo {
  const input = ctx.createGain(); const delay = ctx.createDelay(4); const fb = ctx.createGain();
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = hpHz;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = lpHz;
  const output = ctx.createGain();
  input.connect(delay); delay.connect(hp); hp.connect(lp); lp.connect(fb); fb.connect(delay); lp.connect(output); output.connect(dest);
  delay.delayTime.value = 0.375; fb.gain.value = 0.45;
  return { input, delay, fb, output };
}

export class Strip {
  node: AudioWorkletNode;
  controls: Record<StripParam, Control>;
  meter: AnalyserNode;
  echo: Echo;
  delay: Echo;
  status: DeckStatus = { frame: 0, pos: 0, rate: 1, tempo: 1, playing: false, loopStart: 0, loopLen: 0, ended: false };
  onEnded: (() => void) | null = null;
  private pending = new Map<number, () => void>();
  private token = 0;

  /** headphone cue (PFL) send, taken after EQ/filter and before the channel fader */
  pflGain: GainNode;

  constructor(private ctx: BaseAudioContext, xfGain: AudioNode, masterBus: AudioNode, reverbIn: AudioNode, cueBus?: AudioNode) {
    const g = (v = 1) => { const n = ctx.createGain(); n.gain.value = v; return n; };
    const bq = (type: BiquadFilterType, f: number, q = Math.SQRT1_2) => {
      const n = ctx.createBiquadFilter(); n.type = type; n.frequency.value = f; n.Q.value = q; return n;
    };
    this.node = new AudioWorkletNode(ctx, 'mixr-deck', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    this.node.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'status') this.status = m.status;
      else if (m.type === 'ended') this.onEnded?.();
      else if (m.type === 'loaded' || m.type === 'stemLoaded' || m.type === 'pong') { const f = this.pending.get(m.token); this.pending.delete(m.token); f?.(); }
    };

    const trim = g();
    // Linkwitz-Riley 4th-order 3-band isolator: bands sum flat and a kill is a true kill.
    const F1 = 250; const F2 = 2500;
    const gLow = g(); const gMid = g(); const gHigh = g();
    const lp1a = bq('lowpass', F1); const lp1b = bq('lowpass', F1); const ap2 = bq('allpass', F2);
    const hp1a = bq('highpass', F1); const hp1b = bq('highpass', F1);
    const lp2a = bq('lowpass', F2); const lp2b = bq('lowpass', F2);
    const hp2a = bq('highpass', F2); const hp2b = bq('highpass', F2);
    const sum = g();
    trim.connect(lp1a); lp1a.connect(lp1b); lp1b.connect(ap2); ap2.connect(gLow); gLow.connect(sum);
    trim.connect(hp1a); hp1a.connect(hp1b);
    hp1b.connect(lp2a); lp2a.connect(lp2b); lp2b.connect(gMid); gMid.connect(sum);
    hp1b.connect(hp2a); hp2a.connect(hp2b); hp2b.connect(gHigh); gHigh.connect(sum);

    const lp = bq('lowpass', 22050, 0.9); const hp = bq('highpass', 10, 0.9);
    const fader = g();
    this.meter = ctx.createAnalyser(); this.meter.fftSize = 1024; this.meter.smoothingTimeConstant = 0;

    this.node.connect(trim);
    sum.connect(lp); lp.connect(hp); hp.connect(fader); fader.connect(this.meter); fader.connect(xfGain); xfGain.connect(masterBus);

    this.echo = makeEcho(ctx, masterBus, 140, 7000);
    this.delay = makeEcho(ctx, masterBus, 60, 14000);
    this.delay.fb.gain.value = 0.35;
    const echoSend = g(0); const delaySend = g(0); const revSend = g(0);
    hp.connect(echoSend); echoSend.connect(this.echo.input);
    hp.connect(delaySend); delaySend.connect(this.delay.input);
    hp.connect(revSend); revSend.connect(reverbIn);
    this.pflGain = g(0);
    hp.connect(this.pflGain);
    if (cueBus) this.pflGain.connect(cueBus);

    const C = (p: AudioParam, map: (v: number) => number, v: number) => new Control(ctx, [{ p, map }], v);
    this.controls = {
      trim: C(trim.gain, (v) => Math.pow(10, v / 20), 0),
      eqLow: C(gLow.gain, knobToGain, 0), eqMid: C(gMid.gain, knobToGain, 0), eqHigh: C(gHigh.gain, knobToGain, 0),
      filter: new Control(ctx, [{ p: lp.frequency, map: filterToLP }, { p: hp.frequency, map: filterToHP }], 0),
      fader: C(fader.gain, faderToGain, 1),
      echoSend: C(echoSend.gain, (v) => v, 0), echoFb: C(this.echo.fb.gain, (v) => Math.min(0.92, v), 0.45),
      delaySend: C(delaySend.gain, (v) => v, 0), reverbSend: C(revSend.gain, (v) => v, 0),
    };
  }

  /** Transfers ownership of copies so the decoded buffers remain usable on the main thread. */
  load(left: Float32Array, right: Float32Array): Promise<void> {
    const t = ++this.token;
    return new Promise((res) => {
      this.pending.set(t, res);
      const l = left.slice(); const r = right.slice();
      this.node.port.postMessage({ type: 'load', left: l, right: r, token: t }, [l.buffer, r.buffer]);
    });
  }
  loadStem(index: number, left: Float32Array, right: Float32Array): Promise<void> {
    const t = ++this.token;
    return new Promise((res) => {
      this.pending.set(t, res);
      const l = left.slice(); const r = right.slice();
      this.node.port.postMessage({ type: 'stem', index, left: l, right: r, token: t }, [l.buffer, r.buffer]);
    });
  }
  send(msg: Record<string, unknown>): void { this.node.port.postMessage(msg); }
  /** Resolves once the worklet has processed every message sent before this call. */
  sync(): Promise<void> {
    const t = ++this.token;
    return new Promise((res) => { this.pending.set(t, res); this.node.port.postMessage({ type: 'ping', token: t }); });
  }
  event(ev: DeckEvent): void { this.send({ type: 'event', event: ev }); }

  /** Source position at the current context time, extrapolated from the last worklet report. */
  position(now: number, sr: number): number {
    const s = this.status;
    if (!s.playing && s.rate === 0) return s.pos / sr;
    const dt = now - s.frame / sr;
    return Math.max(0, (s.pos + (s.playing ? s.rate : 0) * dt * sr) / sr);
  }
}

export interface EngineOptions { workletBase?: string; xfadeCurve?: XfadeCurve; }

export class MixEngine {
  strips!: [Strip, Strip];
  globals!: Record<GlobalParam, Control>;
  masterMeter!: AnalyserNode;
  masterBus!: GainNode;
  recorder!: AudioWorkletNode;
  limiterGr = 0;
  sr: number;
  private shaperA!: WaveShaperNode;
  private shaperB!: WaveShaperNode;
  private xfSource!: ConstantSourceNode;
  private xgA!: GainNode;
  private xgB!: GainNode;
  private riserFilter!: BiquadFilterNode;
  /** post-limiter master signal (what is recorded) */
  masterOut!: AudioNode;
  /** headphone signal: cue bus blended with master by cueMix, scaled by cueVolume */
  cueOut!: GainNode;
  /** live contexts only: headphone feed for a second output device */
  cueStream: MediaStreamAudioDestinationNode | null = null;
  outputMode: OutputMode = 'stereo';
  private outNodes: AudioNode[] = [];

  constructor(public ctx: BaseAudioContext, private opts: EngineOptions = {}) { this.sr = ctx.sampleRate; }

  async init(): Promise<void> {
    const ctx = this.ctx;
    const base = this.opts.workletBase ?? `${import.meta.env.BASE_URL ?? '/'}worklets`;
    await ctx.audioWorklet.addModule(`${base}/deck.worklet.js`);
    await ctx.audioWorklet.addModule(`${base}/master.worklet.js`);

    this.masterBus = ctx.createGain();
    const master = ctx.createGain();
    const limiter = new AudioWorkletNode(ctx, 'mixr-limiter', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    limiter.port.onmessage = (e) => { this.limiterGr = e.data.gr; };
    this.recorder = new AudioWorkletNode(ctx, 'mixr-recorder', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    this.masterMeter = ctx.createAnalyser(); this.masterMeter.fftSize = 1024; this.masterMeter.smoothingTimeConstant = 0;
    this.masterBus.connect(master); master.connect(limiter); limiter.connect(this.recorder); this.recorder.connect(this.masterMeter);
    this.masterOut = this.recorder;

    // headphone cue: (cue bus x (1-mix) + master x mix) x level
    const cueBus = ctx.createGain();
    const cueDry = ctx.createGain(); const cueMaster = ctx.createGain();
    this.cueOut = ctx.createGain(); this.cueOut.gain.value = 0.8;
    cueBus.connect(cueDry); cueDry.connect(this.cueOut);
    this.recorder.connect(cueMaster); cueMaster.connect(this.cueOut);
    this.cueMeter = ctx.createAnalyser(); this.cueMeter.fftSize = 1024; this.cueOut.connect(this.cueMeter);
    this.cueBusNode = cueBus;
    this.cueMixNodes = [cueDry, cueMaster];

    // reverb bus
    const convolver = ctx.createConvolver(); convolver.buffer = makeReverbIR(ctx);
    const reverbIn = ctx.createGain(); const reverbOut = ctx.createGain(); reverbOut.gain.value = 0.9;
    reverbIn.connect(convolver); convolver.connect(reverbOut); reverbOut.connect(this.masterBus);

    // crossfader: a single audio-rate control signal shaped into both channel gains
    this.xfSource = ctx.createConstantSource(); this.xfSource.offset.value = -1; this.xfSource.start();
    this.xgA = ctx.createGain(); this.xgA.gain.value = 0;
    this.xgB = ctx.createGain(); this.xgB.gain.value = 0;
    this.shaperA = ctx.createWaveShaper(); this.shaperB = ctx.createWaveShaper();
    this.applyCurve(this.opts.xfadeCurve ?? 'power');
    this.xfSource.connect(this.shaperA); this.xfSource.connect(this.shaperB);
    this.shaperA.connect(this.xgA.gain); this.shaperB.connect(this.xgB.gain);

    this.strips = [new Strip(ctx, this.xgA, this.masterBus, reverbIn, cueBus), new Strip(ctx, this.xgB, this.masterBus, reverbIn, cueBus)];

    // riser: looped noise through a sweeping high-pass, used by build-up transitions
    const noise = ctx.createBufferSource(); noise.buffer = makeNoiseBuffer(ctx, 3); noise.loop = true;
    this.riserFilter = ctx.createBiquadFilter(); this.riserFilter.type = 'highpass'; this.riserFilter.Q.value = 3;
    const riserGain = ctx.createGain(); riserGain.gain.value = 0;
    noise.connect(this.riserFilter); this.riserFilter.connect(riserGain); riserGain.connect(this.masterBus); noise.start();

    this.globals = {
      xfade: new Control(ctx, [{ p: this.xfSource.offset, map: (v) => v * 2 - 1 }], 0.5),
      master: new Control(ctx, [{ p: master.gain, map: faderToGain }], 0.8),
      riser: new Control(ctx, [
        { p: riserGain.gain, map: (v) => 0.12 * v * v },
        { p: this.riserFilter.frequency, map: (v) => 300 * Math.pow(30, v) },
      ], 0),
      // 0 = only the cued channels, 1 = only the master (like a mixer's CUE/MASTER knob)
      cueMix: new Control(ctx, [{ p: this.cueMixNodes[0].gain, map: (v) => Math.cos((v * Math.PI) / 2) }, { p: this.cueMixNodes[1].gain, map: (v) => Math.sin((v * Math.PI) / 2) }], 0),
      cueVolume: new Control(ctx, [{ p: this.cueOut.gain, map: faderToGain }], 0.85),
    };
    this.setOutputMode('stereo');
  }

  cueMeter!: AnalyserNode;
  private cueBusNode!: GainNode;
  private cueMixNodes!: [GainNode, GainNode];

  /** Route master and headphones to the hardware. See OutputMode. */
  setOutputMode(mode: OutputMode, availableChannels = this.ctx.destination.maxChannelCount): void {
    const ctx = this.ctx;
    try { this.masterOut.disconnect(ctx.destination); } catch { /* not connected */ }
    for (const n of this.outNodes) {
      try { this.masterOut.disconnect(n); } catch { /* not an input of this node */ }
      try { n.disconnect(); } catch { /* ignore */ }
    }
    if (this.cueStream) { try { this.cueOut.disconnect(this.cueStream); } catch { /* ignore */ } }
    try { this.cueOut.disconnect(); } catch { /* ignore */ }
    this.cueOut.connect(this.cueMeter);
    this.outNodes = [];
    const dest = ctx.destination;
    if (mode === 'quad' && availableChannels >= 4) {
      dest.channelCount = 4; dest.channelCountMode = 'explicit'; dest.channelInterpretation = 'discrete';
      const merger = ctx.createChannelMerger(4);
      const sm = ctx.createChannelSplitter(2); const sc = ctx.createChannelSplitter(2);
      this.masterOut.connect(sm); this.cueOut.connect(sc);
      sm.connect(merger, 0, 0); sm.connect(merger, 1, 1); sc.connect(merger, 0, 2); sc.connect(merger, 1, 3);
      merger.connect(dest);
      this.outNodes = [sm, sc, merger];
      this.outputMode = 'quad';
      return;
    }
    dest.channelCount = 2; dest.channelCountMode = 'explicit'; dest.channelInterpretation = 'speakers';
    if (mode === 'split') {
      // headphones on the left, master on the right: each summed to mono (a classic laptop "split cue")
      const merger = ctx.createChannelMerger(2);
      const mMono = ctx.createGain(); mMono.channelCount = 1; mMono.channelCountMode = 'explicit'; mMono.channelInterpretation = 'speakers';
      const cMono = ctx.createGain(); cMono.channelCount = 1; cMono.channelCountMode = 'explicit'; cMono.channelInterpretation = 'speakers';
      this.cueOut.connect(cMono); this.masterOut.connect(mMono);
      cMono.connect(merger, 0, 0); mMono.connect(merger, 0, 1);
      merger.connect(dest);
      this.outNodes = [mMono, cMono, merger];
      this.outputMode = 'split';
      return;
    }
    this.masterOut.connect(dest);
    if (mode === 'external' && 'createMediaStreamDestination' in ctx) {
      if (!this.cueStream) this.cueStream = (ctx as AudioContext).createMediaStreamDestination();
      this.cueOut.connect(this.cueStream);
      this.outputMode = 'external';
      return;
    }
    this.outputMode = 'stereo';
  }

  setPfl(deck: DeckId, on: boolean): void {
    this.strips[deck].pflGain.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.005);
  }

  /** WaveShaper control-signal mapping means any fader automation inherits the selected curve. */
  applyCurve(curve: XfadeCurve): void {
    const N = 2049;
    const a = new Float32Array(N); const b = new Float32Array(N);
    for (let i = 0; i < N; i++) { const [ga, gb] = xfadeGains(i / (N - 1), curve); a[i] = ga; b[i] = gb; }
    this.shaperA.curve = a; this.shaperB.curve = b;
  }

  /** Reset a channel strip to neutral at a given time (AudioParam automation, no click). */
  neutralize(deck: DeckId, at?: number): void {
    const st = this.strips[deck];
    const now = at ?? this.ctx.currentTime;
    const neutral: Partial<Record<StripParam, number>> = { eqLow: 0, eqMid: 0, eqHigh: 0, filter: 0, fader: 1, echoSend: 0, delaySend: 0, reverbSend: 0, echoFb: 0.45 };
    for (const [k, v] of Object.entries(neutral)) st.controls[k as StripParam].schedule([{ t: now, v: st.controls[k as StripParam].current(now) }, { t: now + 0.02, v: v! }]);
  }

  setEchoTime(deck: DeckId, sec: number): void { this.strips[deck].echo.delay.delayTime.setTargetAtTime(Math.min(3.9, sec), this.ctx.currentTime, 0.01); }
  setEchoTimeAt(deck: DeckId, sec: number, at: number): void { this.strips[deck].echo.delay.delayTime.setValueAtTime(Math.min(3.9, sec), at); }
  setDelayTime(deck: DeckId, sec: number): void { this.strips[deck].delay.delay.delayTime.setTargetAtTime(Math.min(3.9, sec), this.ctx.currentTime, 0.01); }

  /** Peak level of a meter tap, in linear amplitude. */
  peak(an: AnalyserNode): number {
    const buf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(buf);
    let p = 0;
    for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); if (a > p) p = a; }
    return p;
  }
}
