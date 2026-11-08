/**
 * ControllerEngine: turns raw MIDI bytes into MIXR actions using a Profile, and MIXR state back into
 * LED messages. No Web MIDI or audio dependencies, so it is unit-tested with a fake host.
 */
import { Action, actionKey, Binding, bindingKey, DeckIdx, Encoding, Led, MsgType, Profile } from './types';

/** What the engine can do to the app. The real implementation lives in midi/host.ts. */
export interface ControllerHost {
  playToggle(d: DeckIdx): void;
  cueDown(d: DeckIdx): void;
  cueUp(d: DeckIdx): void;
  sync(d: DeckIdx): void;
  keylockToggle(d: DeckIdx): void;
  load(d: DeckIdx): void;
  backspin(d: DeckIdx): void;
  brake(d: DeckIdx): void;
  hotcue(d: DeckIdx, n: number, clear: boolean): void;
  beatloop(d: DeckIdx, beats: number): void;
  rollStart(d: DeckIdx, beats: number): void;
  rollEnd(d: DeckIdx): void;
  loopExit(d: DeckIdx): void;
  loopResize(d: DeckIdx, f: number): void;
  pflToggle(d: DeckIdx): void;
  scratchBegin(d: DeckIdx): void;
  scratchMove(d: DeckIdx, rate: number): void;
  scratchEnd(d: DeckIdx): void;
  nudge(d: DeckIdx, amount: number): void;
  seekBy(d: DeckIdx, seconds: number): void;
  isPlaying(d: DeckIdx): boolean;
  /** tempo change as a fraction (-0.08..0.08); returns the current one for soft takeover */
  setPitch(d: DeckIdx, frac: number): void;
  getPitch(d: DeckIdx): number;
  pitchRange(d: DeckIdx): number;
  /** normalized mixer controls: knobs -1..1, faders 0..1 */
  setControl(d: DeckIdx | null, action: Action, value: number): void;
  browse(delta: number): void;
  aiToggle(): void;
  aiTakeover(): void;
  /** LED state for an action */
  ledState(action: Action, d: DeckIdx | null, param?: number): boolean;
  quantizeToggle(d: DeckIdx): void;
  loopIn(d: DeckIdx): void;
  loopOut(d: DeckIdx): void;
  stutter(d: DeckIdx): void;
  startPlay(d: DeckIdx): void;
  beatjump(d: DeckIdx, beats: number): void;
  fxToggle(d: DeckIdx, fx: 'echo' | 'delay' | 'reverb'): void;
  /** meters 0..1: master L/R and per deck */
  levels(): { master: [number, number]; deck: [number, number] };
  /** beat-matching state when both decks play: tempo difference A-B (BPM) and phase A-B (beats, -0.5..0.5) */
  beatmatch(): { tempo: number; phase: number } | null;
}

export interface MidiEvent { type: MsgType; channel: number; number: number; value: number; raw: number[] }

export function decode(bytes: ArrayLike<number>): MidiEvent | null {
  if (bytes.length < 3) return null;
  const status = bytes[0] & 0xf0; const channel = bytes[0] & 0x0f;
  if (status === 0x90) return { type: 'note', channel, number: bytes[1], value: bytes[2], raw: [...Array.from(bytes)] };
  if (status === 0x80) return { type: 'note', channel, number: bytes[1], value: 0, raw: [...Array.from(bytes)] };
  if (status === 0xb0) return { type: 'cc', channel, number: bytes[1], value: bytes[2], raw: [...Array.from(bytes)] };
  return null;
}

/** Relative encoders come in three flavours; detect from the first values seen. */
export function relDelta(v: number, enc: Encoding): number {
  switch (enc) {
    case 'offset64': return v - 64;
    case 'twos': return v >= 64 ? v - 128 : v;
    case 'signbit': return v >= 64 ? -(v - 64) : v;
    default: return v >= 64 ? v - 128 : v;
  }
}
export function guessEncoding(values: number[]): Encoding | null {
  if (values.length < 2) return null;
  const nearMid = values.filter((v) => v >= 40 && v <= 88).length;
  const nearEdge = values.filter((v) => v <= 24 || v >= 104).length;
  if (nearMid >= values.length * 0.8) return 'offset64';
  if (nearEdge >= values.length * 0.8) return 'twos';
  return null;
}

const RPM_REV_PER_SEC = (33 + 1 / 3) / 60;

export interface LearnResult { binding: Binding; label: string }

export class ControllerEngine {
  profile: Profile;
  private map = new Map<string, Binding>();
  private shift = false;
  private hi = new Map<string, number>(); // 14-bit MSB store
  private encGuess = new Map<string, number[]>();
  private encFixed = new Map<string, Encoding>();
  private touched: [boolean, boolean] = [false, false];
  private scratching: [boolean, boolean] = [false, false];
  private jogTicks: [{ t: number; d: number }[], { t: number; d: number }[]] = [[], []];
  private bendUntil: [number, number] = [0, 0];
  private pitchArmed: [boolean, boolean] = [false, false];
  private lastLed = new Map<string, number>();
  private learnTarget: { action: Action; deck: DeckIdx | null; param?: number } | null = null;
  private learnSeen: { ev: MidiEvent; t: number }[] = [];
  onLearn: ((r: LearnResult) => void) | null = null;
  onEvent: ((ev: MidiEvent, b: Binding | null) => void) | null = null;
  jogSensitivity = 1;
  /** per-deck vinyl (scratch) mode; the controller's VINYL buttons toggle it */
  vinyl: [boolean, boolean] = [true, true];
  get vinylMode(): boolean { return this.vinyl[0] && this.vinyl[1]; }
  set vinylMode(v: boolean) { this.vinyl = [v, v]; }
  private scratchMul: [number, number] = [1, 1];
  private lastVu = new Map<string, number>();

  constructor(private host: ControllerHost, profile: Profile) {
    this.profile = profile;
    this.setProfile(profile);
  }

  setProfile(p: Profile): void {
    this.profile = p;
    this.map.clear();
    for (const b of p.bindings) this.map.set(bindingKey(b), b);
    this.lastLed.clear();
    this.pitchArmed = [false, false];
  }

  startLearn(target: { action: Action; deck: DeckIdx | null; param?: number }): void { this.learnTarget = target; this.learnSeen = []; }
  cancelLearn(): void { this.learnTarget = null; this.learnSeen = []; }
  get learning() { return this.learnTarget; }

  /** Entry point for every incoming MIDI message. `now` in milliseconds. */
  handle(bytes: ArrayLike<number>, now: number): void {
    const ev = decode(bytes);
    if (!ev) return;
    if (this.learnTarget) { this.learn(ev, now); return; }
    const b = this.map.get(bindingKey(ev)) ?? null;
    this.onEvent?.(ev, b);
    if (!b) return;
    this.apply(b, ev, now);
  }

  /** Called ~60x/s: lets a still hand on the platter stop the record and bends decay. */
  tick(now: number): void {
    for (const d of [0, 1] as DeckIdx[]) {
      if (this.scratching[d]) {
        const recent = this.jogTicks[d].filter((x) => now - x.t < 40);
        this.jogTicks[d] = recent;
        if (!recent.length) this.host.scratchMove(d, 0);
      }
      if (this.bendUntil[d] && now > this.bendUntil[d]) { this.host.nudge(d, 0); this.bendUntil[d] = 0; }
    }
  }

  private learn(ev: MidiEvent, now: number): void {
    const t = this.learnTarget!;
    // wait for a definite gesture: a note-on, or a few CC values from the same control
    if (ev.type === 'note' && ev.value === 0) return;
    this.learnSeen.push({ ev, t: now });
    const same = this.learnSeen.filter((x) => x.ev.type === ev.type && x.ev.channel === ev.channel && x.ev.number === ev.number);
    const continuous = ['jogScratch', 'jogBend', 'pitch', 'fader', 'trim', 'eqHigh', 'eqMid', 'eqLow', 'filter', 'echoSend', 'reverbSend', 'crossfader', 'master', 'cueMix', 'cueVolume', 'browse'].includes(t.action);
    // continuous controls never come from notes: e.g. grabbing a jog wheel fires its touch note first
    if (continuous && ev.type === 'note') return;
    if (continuous && ev.type === 'cc' && same.length < 4) return;
    let mode: Binding['mode'] = 'button';
    let encoding: Encoding | undefined;
    if (ev.type === 'cc') {
      const vals = same.map((x) => x.ev.value);
      const enc = guessEncoding(vals);
      const relativeAction = ['jogScratch', 'jogBend', 'browse'].includes(t.action);
      // an endless encoder hovers around 64 or 0/127; a fader sweeps through values
      const spread = Math.max(...vals) - Math.min(...vals);
      if (relativeAction || (enc && spread < 12 && !['fader', 'crossfader', 'pitch'].includes(t.action))) { mode = 'relative'; encoding = enc ?? 'auto'; }
      else mode = continuous ? 'absolute' : 'button';
      // Pioneer-style 14-bit: MSB on n, LSB on n+32 seen interleaved
      if (mode === 'absolute' && this.learnSeen.some((x) => x.ev.type === 'cc' && x.ev.channel === ev.channel && x.ev.number === ev.number + 32)) mode = 'msb';
    }
    const binding: Binding = { type: ev.type, channel: ev.channel, number: ev.number, action: t.action, deck: t.deck, param: t.param, mode, encoding, learned: true };
    if (mode === 'msb') binding.pair = ev.number + 32;
    this.learnTarget = null; this.learnSeen = [];
    this.onLearn?.({ binding, label: `${ev.type === 'note' ? 'Note' : 'CC'} ${ev.number} ch ${ev.channel + 1}` });
  }

  private encodingFor(b: Binding, v: number): Encoding {
    if (b.encoding && b.encoding !== 'auto') return b.encoding;
    const k = bindingKey(b);
    const fixed = this.encFixed.get(k);
    if (fixed) return fixed;
    if (this.profile.jogEncoding !== 'auto' && b.action.startsWith('jog')) return this.profile.jogEncoding;
    const seen = [...(this.encGuess.get(k) ?? []), v].slice(-6);
    this.encGuess.set(k, seen);
    const g = guessEncoding(seen);
    if (g && seen.length >= 3) { this.encFixed.set(k, g); return g; }
    return v >= 40 && v <= 88 ? 'offset64' : 'twos';
  }

  private apply(b: Binding, ev: MidiEvent, now: number): void {
    const h = this.host;
    const d = (b.deck ?? 0) as DeckIdx;
    const pressed = ev.value > 0;
    let v01 = ev.value / 127;

    if (b.mode === 'msb') { this.hi.set(`${b.channel}:${b.number}`, ev.value); v01 = ev.value / 127; if (b.pair !== undefined) return; }
    if (b.mode === 'lsb') {
      const msbNum = b.pair ?? b.number - 32;
      const msb = this.hi.get(`${b.channel}:${msbNum}`) ?? 0;
      v01 = ((msb << 7) | ev.value) / 16383;
    }
    if (b.invert) v01 = 1 - v01;

    switch (b.action) {
      // ---------------- buttons
      case 'shift': this.shift = pressed; return;
      case 'play': if (pressed) h.playToggle(d); return;
      case 'cue': if (pressed) h.cueDown(d); else h.cueUp(d); return;
      case 'sync': if (pressed) h.sync(d); return;
      case 'keylock': if (pressed) h.keylockToggle(d); return;
      case 'load': if (pressed) h.load(d); return;
      case 'backspin': if (pressed) h.backspin(d); return;
      case 'brake': if (pressed) h.brake(d); return;
      case 'pfl': if (pressed) h.pflToggle(d); return;
      case 'hotcue': if (pressed) h.hotcue(d, (b.param ?? 1) - 1, this.shift); return;
      case 'hotcueClear': if (pressed) h.hotcue(d, (b.param ?? 1) - 1, true); return;
      case 'beatloop': if (pressed) h.beatloop(d, b.param ?? 4); return;
      case 'roll': if (pressed) h.rollStart(d, b.param ?? 1); else h.rollEnd(d); return;
      case 'loopExit': if (pressed) h.loopExit(d); return;
      case 'loopHalve': if (pressed) h.loopResize(d, 0.5); return;
      case 'loopDouble': if (pressed) h.loopResize(d, 2); return;
      case 'aiToggle': if (pressed) h.aiToggle(); return;
      case 'aiTakeover': if (pressed) h.aiTakeover(); return;
      case 'vinyl': if (pressed) this.vinyl[d] = !this.vinyl[d]; return;
      case 'quantize': if (pressed) h.quantizeToggle(d); return;
      case 'loopIn': if (pressed) h.loopIn(d); return;
      case 'loopOut': if (pressed) h.loopOut(d); return;
      case 'stutter': if (pressed) h.stutter(d); return;
      case 'startPlay': if (pressed) h.startPlay(d); return;
      case 'beatjump': if (pressed) h.beatjump(d, b.param ?? 4); return;
      case 'fxEcho': if (pressed) h.fxToggle(d, 'echo'); return;
      case 'fxDelay': if (pressed) h.fxToggle(d, 'delay'); return;
      case 'fxReverb': if (pressed) h.fxToggle(d, 'reverb'); return;

      // ---------------- jog wheels
      case 'jogTouch':
      case 'jogTouchShift':
        this.touched[d] = pressed;
        // like DJ software: the top scratches in vinyl mode or when the deck is stopped; otherwise it bends
        if (pressed && (b.action === 'jogTouchShift' || this.vinyl[d] || !h.isPlaying(d))) {
          this.scratching[d] = true; this.jogTicks[d] = []; this.scratchMul[d] = b.action === 'jogTouchShift' ? 8 : 1; h.scratchBegin(d);
        }
        if (!pressed && this.scratching[d]) { this.scratching[d] = false; h.scratchEnd(d); }
        return;
      case 'jogScratch':
      case 'jogBend': {
        if (b.mode !== 'relative') return;
        let delta = relDelta(ev.value, this.encodingFor(b, ev.value));
        if (b.invert) delta = -delta;
        if (b.action === 'jogScratch' && this.scratching[d]) {
          // platter speed -> playback rate: ticks over a short window, relative to 33 1/3 rpm
          this.jogTicks[d].push({ t: now, d: delta });
          this.jogTicks[d] = this.jogTicks[d].filter((x) => now - x.t < 40);
          const span = Math.max(8, now - this.jogTicks[d][0].t + 8) / 1000;
          const ticks = this.jogTicks[d].reduce((s, x) => s + x.d, 0);
          const revPerSec = ticks / this.profile.jogTicksPerRev / span;
          h.scratchMove(d, (revPerSec / RPM_REV_PER_SEC) * this.jogSensitivity * this.scratchMul[d]);
          return;
        }
        if (!h.isPlaying(d)) { h.seekBy(d, delta * 0.012 * this.jogSensitivity * (this.shift ? 8 : 1)); return; }
        // pitch bend: temporary speed change while the wheel moves
        h.nudge(d, Math.max(-0.12, Math.min(0.12, delta * 0.01 * this.jogSensitivity)));
        this.bendUntil[d] = now + 70;
        return;
      }

      // ---------------- continuous
      case 'pitch': {
        const range = h.pitchRange(d);
        const target = (v01 - 0.5) * 2 * range * this.profile.pitchDir;
        // soft takeover: ignore the fader until it passes the software value, so tempo never jumps
        if (!this.pitchArmed[d]) {
          if (Math.abs(target - h.getPitch(d)) > range * 0.04) return;
          this.pitchArmed[d] = true;
        }
        h.setPitch(d, target);
        return;
      }
      case 'browse': {
        const delta = b.mode === 'relative' ? relDelta(ev.value, this.encodingFor(b, ev.value)) : (pressed ? 1 : 0);
        if (delta) h.browse(Math.sign(delta) * Math.min(4, Math.abs(delta)));
        return;
      }
      case 'fader': case 'crossfader': case 'master': case 'cueMix': case 'cueVolume': case 'echoSend': case 'reverbSend':
        h.setControl(b.deck, b.action, v01); return;
      case 'trim': case 'eqHigh': case 'eqMid': case 'eqLow': case 'filter':
        // bipolar knob; snap a centre detent that is a step or two off
        { let k = v01 * 2 - 1; if (Math.abs(k) < 0.02) k = 0; h.setControl(b.deck, b.action, k); }
        return;
    }
  }

  /** VU meter messages (only values that changed). */
  vuMessages(): number[][] {
    const vu = this.profile.vu; if (!vu) return [];
    const lv = this.host.levels();
    const out: number[][] = [];
    const push = ([status, cc]: [number, number], v: number) => {
      const val = Math.round(Math.max(0, Math.min(1, v)) * vu.max);
      const k = `${status}:${cc}`;
      if (this.lastVu.get(k) === val) return;
      this.lastVu.set(k, val); out.push([status, cc, val]);
    };
    vu.master?.forEach((a, i) => push(a, lv.master[i] ?? lv.master[0]));
    vu.deck?.forEach((a, i) => push(a, lv.deck[i]));
    return out;
  }

  /** LED messages to send now (only the ones that changed). */
  ledMessages(): number[][] {
    const out: number[][] = [];
    const leds: Led[] = [...this.profile.leds];
    // beat-matching guide: arrows tell each deck to slow down/speed up and to push back/ahead
    const bm = this.profile.beatmatch;
    if (bm) {
      const s = this.host.beatmatch();
      const tempo = s && Math.abs(s.tempo) >= 0.1 ? Math.sign(s.tempo) : 0; // A faster: +1
      const phase = s && Math.abs(s.phase) >= 0.02 ? Math.sign(s.phase) : 0; // A ahead: +1
      const want: [number, number, number][] = [];
      const [a, b] = bm.deck;
      want.push([a.status, a.slower, tempo > 0 ? 127 : 0], [a.status, a.faster, tempo < 0 ? 127 : 0], [b.status, b.slower, tempo < 0 ? 127 : 0], [b.status, b.faster, tempo > 0 ? 127 : 0]);
      want.push([a.status, a.back, phase > 0 ? 127 : 0], [a.status, a.ahead, phase < 0 ? 127 : 0], [b.status, b.back, phase < 0 ? 127 : 0], [b.status, b.ahead, phase > 0 ? 127 : 0]);
      for (const [st, n, v] of want) {
        const k = `bm:${st}:${n}`;
        if (this.lastLed.get(k) !== v) { this.lastLed.set(k, v); out.push([st, n, v]); }
      }
    }
    {
      // echo LEDs to a button's own address: for every button on "echo" controllers, and always for
      // buttons learned on this controller (their LED lives where the button is)
      const explicit = new Set(leds.map(actionKey));
      const explicitAddr = new Set(leds.map((l) => `${l.channel}:${l.number}`));
      for (const b of this.profile.bindings) {
        if (b.type !== 'note' || b.mode !== 'button') continue;
        if (!this.profile.ledEcho && !b.learned) continue;
        if (b.learned ? explicitAddr.has(`${b.channel}:${b.number}`) : explicit.has(actionKey(b))) continue;
        if (!['play', 'cue', 'sync', 'pfl', 'hotcue', 'beatloop', 'keylock', 'loopExit', 'loopIn', 'vinyl', 'quantize', 'fxEcho', 'fxDelay', 'fxReverb', 'roll'].includes(b.action)) continue;
        leds.push({ action: b.action, deck: b.deck, param: b.param, type: 'note', channel: b.channel, number: b.number, on: 127, off: 0 });
      }
    }
    // several functions can share one physical LED (pad modes): it is lit if any of them is on
    const want = new Map<string, { l: Led; val: number; lit: boolean }>();
    for (const l of leds) {
      const on = l.action === 'vinyl' ? this.vinyl[(l.deck ?? 0) as DeckIdx] : this.host.ledState(l.action, l.deck, l.param);
      const key = `${l.type}:${l.channel}:${l.number}`;
      const prev = want.get(key);
      if (!prev || (on && !prev.lit)) want.set(key, { l, val: on ? l.on : l.off, lit: on });
    }
    for (const [key, { l, val }] of want) {
      if (this.lastLed.get(key) === val) continue;
      this.lastLed.set(key, val);
      out.push([(l.type === 'note' ? 0x90 : 0xb0) | l.channel, l.number, val]);
    }
    return out;
  }
}
