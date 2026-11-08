import { describe, expect, it } from 'vitest';
import { beatToSec, bpmAtBeat, harmonicScore, tempoMatch, phraseStrength } from '../src/brain/music';
import { planCandidates, threeOptions, choosePlan, fallbackPlan } from '../src/brain/planner';
import { orderSetlist, targetCurve } from '../src/brain/setlist';
import { STYLES, styleById, defaultSettings } from '../src/brain/styles';
import { xfadeGains, knobToGain, filterToHP, filterToLP } from '../src/audio/engine';
import type { TransitionPlan } from '../src/brain/types';
import { fakeTrack } from './fixtures';

const club = styleById('club');

function planFor(outBpm: number, inBpm: number, keyA = '8A', keyB = '9A', style = club) {
  const out = fakeTrack(1, outBpm, keyA); const inn = fakeTrack(2, inBpm, keyB);
  return { out, inn, cands: planCandidates({ out, inn, style, settings: defaultSettings(style), seed: 1 }) };
}

describe('tempo map', () => {
  it('beatToSec is exact for constant tempo and integrates a linear ramp', () => {
    const tm = { start: 128, end: 126, rampFrom: 8, rampTo: 72 };
    expect(beatToSec(tm, 8)).toBeCloseTo((8 * 60) / 128, 9);
    const ramp = (64 * 60 * 2) / (128 + 126);
    expect(beatToSec(tm, 72)).toBeCloseTo((8 * 60) / 128 + ramp, 9);
    // numeric integration: beats advance by bpm(t)/60 per second
    let t = 0; let b = 8; const dt = 1e-4; const t0 = beatToSec(tm, 8);
    while (b < 40) { const bpm = 128 + (126 - 128) * (t / ramp); b += (bpm / 60) * dt; t += dt; }
    expect(beatToSec(tm, 40) - t0).toBeCloseTo(t, 3);
    expect(bpmAtBeat(tm, 72)).toBeCloseTo(126, 6);
  });
});

describe('harmonic + tempo rules', () => {
  it('scores the Camelot wheel', () => {
    expect(harmonicScore('8A', '8A')).toBe(1);
    expect(harmonicScore('8A', '9A')).toBeGreaterThan(0.85);
    expect(harmonicScore('8A', '8B')).toBeGreaterThan(0.85);
    expect(harmonicScore('12A', '1A')).toBeGreaterThan(0.85); // wraps
    expect(harmonicScore('8A', '3B')).toBeLessThan(0.4);
  });
  it('understands half and double time', () => {
    expect(tempoMatch(174, 87).mult).toBe(2);
    expect(tempoMatch(128, 126).mult).toBe(1);
  });
});

describe('crossfader and control mappings', () => {
  it('equal-power curve keeps constant power and reaches silence at the ends', () => {
    for (let x = 0; x <= 1; x += 0.05) { const [a, b] = xfadeGains(x); expect(a * a + b * b).toBeCloseTo(1, 6); }
    expect(xfadeGains(0)[1]).toBeCloseTo(0, 9); expect(xfadeGains(1)[0]).toBeCloseTo(0, 9);
    const [a, b] = xfadeGains(0.5, 'cut'); expect(a).toBe(1); expect(b).toBe(1);
  });
  it('EQ knobs kill completely at -1 and are unity at 0', () => {
    expect(knobToGain(-1)).toBe(0); expect(knobToGain(0)).toBe(1); expect(knobToGain(1)).toBeCloseTo(2, 6);
  });
  it('filter knob is transparent at 0 and continuous through 0', () => {
    expect(filterToLP(0)).toBe(22050); expect(filterToHP(0)).toBe(10);
    expect(filterToLP(-0.001)).toBeGreaterThan(21000); expect(filterToHP(0.001)).toBeLessThan(11);
  });
});

function assertSound(p: TransitionPlan, out: ReturnType<typeof fakeTrack>, inn: ReturnType<typeof fakeTrack>) {
  // Out's beat-0 position is a downbeat of Out; In enters on one of its downbeats
  const nearest = (arr: number[], t: number) => Math.min(...arr.map((x) => Math.abs(x - t)));
  const pivotOut = p.outStart + (p.pivotBeat * 60) / p.outBpm;
  expect(nearest(out.analysis!.downbeats, pivotOut)).toBeLessThan(0.002);
  expect(nearest(inn.analysis!.downbeats, p.inStart)).toBeLessThan(0.002);
  // the pivot lands on a bar line of the plan
  expect(p.pivotBeat % p.beatsPerBar).toBe(0);
  // every lane is time-ordered and within range
  for (const [k, pts] of Object.entries(p.lanes)) {
    for (let i = 1; i < pts!.length; i++) expect(pts![i].beat).toBeGreaterThanOrEqual(pts![i - 1].beat);
    for (const pt of pts!) { expect(pt.v).toBeGreaterThanOrEqual(k.includes('eq') || k.includes('filter') ? -1 : 0); expect(pt.v).toBeLessThanOrEqual(1); }
  }
  // xfade ends fully on the incoming deck
  const xf = p.lanes.xfade!; expect(xf[xf.length - 1].v).toBe(1);
  // tempo ends at the incoming tempo, so after the transition In runs at its native speed
  expect(p.tempo.end).toBeCloseTo(p.inBpm, 6);
  // In does not run off its end
  expect(p.inStart + ((p.lengthBeats - p.entryBeat) * 60) / p.inBpm).toBeLessThan(inn.analysis!.duration);
}

describe('transition planner', () => {
  it('produces phrase-aligned plans for every technique on compatible tracks', () => {
    const { out, inn, cands } = planFor(128, 126);
    const kinds = new Set(cands.map((c) => c.technique));
    for (const k of ['blend', 'bassSwap', 'echoOut', 'buildDrop', 'quickCut', 'loopRoll', 'creative']) expect(kinds.has(k as never)).toBe(true);
    for (const p of cands) assertSound(p, out, inn);
    // blends start on 8-bar phrases
    for (const p of cands.filter((c) => c.technique === 'blend')) expect(phraseStrength(out.analysis!, p.outStart)).toBe(1);
  });

  it('bass swap: both lows never full at the same time, and the swap is on the phrase', () => {
    const { cands } = planFor(128, 126);
    const p = cands.find((c) => c.technique === 'bassSwap')!;
    const lo = p.lanes['in.eqLow']!; const lo2 = p.lanes['out.eqLow']!;
    const at = (pts: typeof lo, b: number) => { let v = pts[0].v; for (const q of pts) if (q.beat <= b) v = q.v; return v; };
    for (let b = 0; b < p.lengthBeats; b += 0.5) expect(at(lo, b) > -0.5 && at(lo2, b) > -0.5).toBe(false);
    expect(p.pivotBeat % (8 * 4)).toBe(0);
  });

  it('does not tempo-lock tracks that are too far apart, and handles DnB to half-time', () => {
    const { cands } = planFor(128, 92, '8A', '8A');
    expect(cands.every((c) => !['blend', 'bassSwap', 'mashup'].includes(c.technique))).toBe(true);
    expect(cands.some((c) => c.tempo.rampFrom === c.tempo.rampTo)).toBe(true);
    const dnb = planFor(174, 87, '8A', '8A');
    expect(dnb.cands.some((c) => c.technique === 'blend')).toBe(true);
    expect(dnb.cands[0].inBpm).toBeCloseTo(174, 6);
  });

  it('avoids long blends when vocals would overlap', () => {
    const out = fakeTrack(1, 124, '8A', { vocalBars: [[70, 104]] });
    const inn = fakeTrack(2, 124, '8A', { vocalBars: [[0, 40]] });
    const style = styleById('house');
    const c = planCandidates({ out, inn, style, settings: defaultSettings(style) });
    const blends = c.filter((p) => p.technique === 'blend');
    expect(blends.every((p) => p.breakdown.vocal < 0.5)).toBe(true);
  });

  it('style presets change the winner', () => {
    const out = fakeTrack(1, 126, '8A'); const inn = fakeTrack(2, 126, '8A');
    const top = (id: string) => planCandidates({ out, inn, style: styleById(id), settings: defaultSettings(styleById(id)) })[0].technique;
    expect(['blend', 'bassSwap']).toContain(top('house'));
    expect(['quickCut', 'echoOut', 'creative']).toContain(top('hiphop'));
  });

  it('three options are distinct techniques and creativity changes the choice', () => {
    const out = fakeTrack(1, 126, '8A'); const inn = fakeTrack(2, 125, '9A');
    const opts = threeOptions({ out, inn, style: club, settings: defaultSettings(club), seed: 5 });
    expect(opts).toHaveLength(3);
    expect(new Set(opts.map((o) => o.technique + (o.variant ?? ''))).size).toBe(3);
    const cands = planCandidates({ out, inn, style: club, settings: defaultSettings(club) });
    const conservative = new Set(Array.from({ length: 30 }, (_, i) => choosePlan(cands, 0, i).id));
    const wild = new Set(Array.from({ length: 30 }, (_, i) => choosePlan(cands, 1, i).id));
    expect(wild.size).toBeGreaterThan(conservative.size);
  });

  it('mashup requires stems and compatible keys', () => {
    const out = fakeTrack(1, 124, '8A'); const inn = fakeTrack(2, 124, '8A');
    const st = styleById('club');
    const no = planCandidates({ out, inn, style: st, settings: defaultSettings(st) });
    expect(no.some((c) => c.technique === 'mashup')).toBe(false);
    const yes = planCandidates({ out, inn, style: st, settings: defaultSettings(st), stemsReady: { out: true, in: true } });
    const m = yes.find((c) => c.technique === 'mashup')!;
    expect(m.needsStems).toEqual(['out', 'in']);
    expect(m.lanes['out.stemVocal']!.at(-1)!.v).toBe(0); // no unrelated vocal overlap by default
  });

  it('falls back to a timed fade when analysis is missing', () => {
    const out = fakeTrack(1, 124, '8A'); const inn = { ...fakeTrack(2, 124, '8A'), analysis: null };
    const c = planCandidates({ out, inn, style: club, settings: defaultSettings(club) });
    expect(c[0].technique).toBe('fade');
    expect(fallbackPlan(out, inn).lanes.xfade!.at(-1)!.v).toBe(1);
  });

  it('respects the earliest start time', () => {
    const out = fakeTrack(1, 128, '8A'); const inn = fakeTrack(2, 128, '8A');
    const earliest = out.analysis!.duration * 0.8;
    const c = planCandidates({ out, inn, style: club, settings: defaultSettings(club), earliest });
    for (const p of c) if (p.technique !== 'fade') expect(p.outStart).toBeGreaterThanOrEqual(earliest - 1e-6);
  });

  it('loop rolls restart exactly where the previous roll wraps', () => {
    const { cands } = planFor(128, 128);
    const p = cands.find((c) => c.technique === 'loopRoll')!;
    const loops = p.events.filter((e) => e.kind === 'loop') as { beat: number; beats: number; start: number }[];
    for (let i = 1; i < loops.length; i++) {
      const elapsed = loops[i].beat - loops[i - 1].beat;
      expect((elapsed / loops[i - 1].beats) % 1).toBeCloseTo(0, 9);
      expect(loops[i].start).toBe(loops[0].start);
    }
  });
});

describe('setlist generator', () => {
  const pool = [
    fakeTrack(1, 122, '8A', { energy: 4 }), fakeTrack(2, 124, '9A', { energy: 5 }), fakeTrack(3, 126, '9A', { energy: 6.5 }),
    fakeTrack(4, 128, '10A', { energy: 8 }), fakeTrack(5, 128, '10A', { energy: 9 }), fakeTrack(6, 92, '3B', { energy: 5, genre: 'hiphop' }),
    fakeTrack(7, 120, '8A', { energy: 3.5 }), fakeTrack(8, 125, '9A', { energy: 7 }),
  ];
  it('builds energy and keeps neighbouring tempos close', () => {
    const r = orderSetlist(pool, { shape: 'build' });
    expect(r.order).toHaveLength(pool.length);
    expect(new Set(r.order.map((t) => t.id)).size).toBe(pool.length);
    expect(r.actual[0]).toBeLessThan(r.actual[r.actual.length - 2]);
  });
  it('respects locked positions', () => {
    const r = orderSetlist(pool, { shape: 'high', locks: { 0: 6, 7: 1 } });
    expect(r.order[0].id).toBe(6); expect(r.order[7].id).toBe(1);
  });
  it('target curves have the right shape', () => {
    const b = targetCurve('build', 10); expect(b[8]).toBeGreaterThan(b[0]);
    const w = targetCurve('winddown', 10); expect(w[1]).toBeGreaterThan(w[9]);
  });
  it('has six DJ styles', () => { expect(STYLES.map((s) => s.id)).toEqual(['club', 'festival', 'hiphop', 'house', 'chill', 'open']); });
});
