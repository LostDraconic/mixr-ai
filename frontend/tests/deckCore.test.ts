import { describe, it, expect } from 'vitest';
import { DeckCore } from '../src/audio/core/deckCore';
import { LimiterCore } from '../src/audio/core/limiterCore';

const SR = 44100;
function sine(freq: number, sec: number, amp = 0.5): Float32Array {
  const a = new Float32Array(Math.floor(sec * SR));
  for (let i = 0; i < a.length; i++) a[i] = amp * Math.sin((2 * Math.PI * freq * i) / SR);
  return a;
}
/** Click train: 5 ms decaying bursts at a known BPM (a stand-in for a kick). */
function clicks(bpm: number, sec: number): Float32Array {
  const a = new Float32Array(Math.floor(sec * SR));
  const period = (60 / bpm) * SR;
  for (let b = 0; b * period < a.length; b++) {
    const s = Math.round(b * period);
    for (let i = 0; i < 220 && s + i < a.length; i++) a[s + i] = Math.exp(-i / 60) * Math.sin(i * 0.3);
  }
  return a;
}
function run(core: DeckCore, frames: number, start = 0): [Float32Array, Float32Array] {
  const L = new Float32Array(frames); const R = new Float32Array(frames);
  const blockL = new Float32Array(128); const blockR = new Float32Array(128);
  for (let f = 0; f < frames; f += 128) {
    core.render(blockL, blockR, start + f);
    L.set(blockL.subarray(0, Math.min(128, frames - f)), f);
    R.set(blockR.subarray(0, Math.min(128, frames - f)), f);
  }
  return [L, R];
}
function pitchByZeroCross(x: Float32Array): number {
  let n = 0; let first = -1; let last = -1;
  for (let i = 1; i < x.length; i++) if (x[i - 1] <= 0 && x[i] > 0) { if (first < 0) first = i; last = i; n++; }
  return ((n - 1) * SR) / (last - first);
}
function maxJump(x: Float32Array, from = 0): number {
  let m = 0;
  for (let i = from + 1; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1]));
  return m;
}

describe('DeckCore playback', () => {
  it('is sample-accurate: play scheduled mid-block starts on that exact frame', () => {
    const c = new DeckCore(); const s = new Float32Array(SR).fill(0.5); c.load(s, s);
    c.schedule({ type: 'play', frame: 1000, pos: 0 });
    const [L] = run(c, 2000);
    for (let i = 0; i < 1000; i++) expect(L[i]).toBe(0);
    expect(L[1001]).toBeGreaterThan(0);
  });

  it('is bit-transparent at ratio 1 with key-lock on after the fade-in', () => {
    const c = new DeckCore(); const s = sine(1000, 2); c.load(s, s);
    c.schedule({ type: 'play', frame: 0, pos: 0 });
    const [L] = run(c, 44100);
    let maxErr = 0;
    for (let i = 2048; i < 44100; i++) maxErr = Math.max(maxErr, Math.abs(L[i] - s[i]));
    expect(maxErr).toBeLessThan(1e-3);
  });

  it('position advances exactly tempo x frames with no drift over a minute', () => {
    const c = new DeckCore(); const s = sine(200, 120); c.load(s, s);
    c.schedule({ type: 'play', frame: 0, pos: 0, tempo: 1.0317 });
    const frames = 128 * 20672; // an exact number of render quanta (~60 s)
    run(c, frames);
    expect(Math.abs(c.pos - 1.0317 * frames)).toBeLessThan(1);
  });

  it('two decks on a shared tempo ramp stay phase locked in beats', () => {
    const a = new DeckCore(); const b = new DeckCore();
    const s = sine(100, 100); a.load(s, s); b.load(s, s);
    const bpmA = 128; const bpmB = 124; const frames = SR * 30;
    a.schedule({ type: 'play', frame: 0, pos: 0, tempo: 1 });
    b.schedule({ type: 'play', frame: 0, pos: 0, tempo: bpmA / bpmB });
    a.schedule({ type: 'tempo', frame: 0, ratio: bpmB / bpmA, rampFrames: frames });
    b.schedule({ type: 'tempo', frame: 0, ratio: 1, rampFrames: frames });
    run(a, frames); run(b, frames);
    const beatsA = (a.pos / SR) * (bpmA / 60); const beatsB = (b.pos / SR) * (bpmB / 60);
    expect(Math.abs(beatsA - beatsB)).toBeLessThan(0.0005); // < 0.25 ms at these tempi
  });

  it('WSOLA preserves pitch while stretching; vinyl mode shifts it', () => {
    for (const [lock, ratio, expected] of [[true, 1.08, 440], [true, 0.92, 440], [false, 1.08, 475.2]] as const) {
      const c = new DeckCore(); const s = sine(440, 5); c.load(s, s); c.setKeyLock(lock);
      c.schedule({ type: 'play', frame: 0, pos: 0, tempo: ratio });
      const [L] = run(c, SR * 3);
      const measured = pitchByZeroCross(L.subarray(4096));
      expect(Math.abs(measured - expected)).toBeLessThan(expected * 0.012);
    }
  });

  it('WSOLA keeps beats on the grid while stretching', () => {
    const c = new DeckCore(); const s = clicks(120, 20); c.load(s, s);
    const ratio = 1.05;
    c.schedule({ type: 'play', frame: 0, pos: 0, tempo: ratio });
    const [L] = run(c, SR * 12);
    const period = ((60 / 120) * SR) / ratio;
    let worst = 0;
    for (let b = 2; b < 20; b++) {
      const expected = Math.round(b * period);
      let peak = 0; let peakAt = 0;
      for (let i = expected - 800; i < expected + 800; i++) if (Math.abs(L[i]) > peak) { peak = Math.abs(L[i]); peakAt = i; }
      worst = Math.max(worst, Math.abs(peakAt - expected));
      expect(peak).toBeGreaterThan(0.2);
    }
    expect(worst / SR).toBeLessThan(0.007); // within 7 ms of the ideal grid
    // and no systematic lag: the average offset stays near zero
  });

  it('WSOLA has no systematic lag when slowing down or speeding up', () => {
    for (const ratio of [0.95, 0.984, 1.03, 1.06]) {
      const c = new DeckCore(); const s = clicks(124, 40); c.load(s, s);
      c.schedule({ type: 'play', frame: 0, pos: 0, tempo: ratio });
      const [L] = run(c, SR * 25);
      const period = ((60 / 124) * SR) / ratio;
      let sum = 0; let n = 0;
      for (let b = 4; b < 40; b++) {
        const expected = Math.round(b * period); if (expected + 800 > L.length) break;
        let peak = 0; let at = 0;
        for (let i = expected - 600; i < expected + 600; i++) if (Math.abs(L[i]) > peak) { peak = Math.abs(L[i]); at = i; }
        sum += at - expected; n++;
      }
      expect(Math.abs(sum / n / SR)).toBeLessThan(0.004);
    }
  });

  it('loops wrap at the precise length and do not click', () => {
    const c = new DeckCore(); const s = sine(330, 10); c.load(s, s);
    const start = SR; const len = Math.round(SR * 0.234);
    c.schedule({ type: 'play', frame: 0, pos: start });
    c.schedule({ type: 'loopOn', frame: 2000, start, length: len, jump: true });
    const [L] = run(c, SR * 2);
    expect(c.pos).toBeGreaterThanOrEqual(start);
    expect(c.pos).toBeLessThan(start + len);
    expect(maxJump(L, 512)).toBeLessThan(0.2); // the sine's own slope is ~0.023; a click would be near 1
  });

  it('backspin moves the position backwards then stops', () => {
    const c = new DeckCore(); const s = sine(330, 10); c.load(s, s);
    c.schedule({ type: 'play', frame: 0, pos: SR * 4 });
    c.schedule({ type: 'spin', frame: SR, durFrames: SR, kind: 'backspin', stopAfter: true });
    run(c, SR * 3);
    expect(c.pos).toBeLessThan(SR * 5);
    expect(c.playing).toBe(false);
  });

  it('stem gains replace the main mix (vocals only)', () => {
    const c = new DeckCore();
    const main = sine(440, 2); const v = sine(880, 2, 0.3); const inst = new Float32Array(main.length);
    c.load(main, main); c.loadStem(1, v, v); c.loadStem(2, inst, inst); c.loadStem(3, inst, inst); c.loadStem(4, inst, inst);
    c.schedule({ type: 'stems', frame: 0, gains: [0, 1, 0, 0, 0], rampFrames: 64 });
    c.schedule({ type: 'play', frame: 0, pos: 0 });
    const [L] = run(c, SR);
    expect(Math.abs(pitchByZeroCross(L.subarray(4096)) - 880)).toBeLessThan(10);
  });

  it('reports the end of the track', () => {
    const c = new DeckCore(); const s = sine(330, 0.5); c.load(s, s);
    c.schedule({ type: 'play', frame: 0, pos: 0 });
    run(c, SR);
    expect(c.ended).toBe(true);
  });
});

describe('LimiterCore (clipping protection)', () => {
  it('never exceeds the ceiling, and adds no gain change below it', () => {
    const lim = new LimiterCore(SR, -0.5);
    const hot = sine(180, 2, 3.5);
    const outL = new Float32Array(hot.length); const outR = new Float32Array(hot.length);
    lim.process(hot, hot, outL, outR);
    const ceiling = Math.pow(10, -0.5 / 20);
    let peak = 0; for (const x of outL) peak = Math.max(peak, Math.abs(x));
    expect(peak).toBeLessThanOrEqual(ceiling + 1e-5);
    expect(peak).toBeGreaterThan(ceiling * 0.8);

    const lim2 = new LimiterCore(SR, -0.5);
    const quiet = sine(180, 1, 0.3);
    const o2 = new Float32Array(quiet.length); const o3 = new Float32Array(quiet.length);
    lim2.process(quiet, quiet, o2, o3);
    for (let i = lim2.latencyFrames + 10; i < quiet.length; i++) expect(Math.abs(o2[i] - quiet[i - lim2.latencyFrames])).toBeLessThan(1e-5);
  });

  it('catches a single-sample spike', () => {
    const lim = new LimiterCore(SR, -1);
    const x = new Float32Array(SR); x[5000] = 8; x[5001] = -9;
    const l = new Float32Array(SR); const r = new Float32Array(SR);
    lim.process(x, x, l, r);
    let peak = 0; for (const s of l) peak = Math.max(peak, Math.abs(s));
    expect(peak).toBeLessThanOrEqual(Math.pow(10, -1 / 20) + 1e-5);
  });
});
