/**
 * The AI DJ brain. For a pair of tracks it enumerates musically valid transition windows,
 * instantiates every allowed technique on them, scores each candidate on nine criteria and
 * returns concrete, deterministic execution plans (beat-timed automation + deck events).
 * Nothing here touches audio; the executor turns plans into AudioParam/worklet schedules.
 */
import {
  barMean, barValue, beatToSec, fmtTime, harmonicScore, keyRelation, localBpm, phraseStrength, sectionAt, tempoMatch, tempoScore,
} from './music';
import { TECHNIQUE_LABEL } from './styles';
import type { Analysis, LaneKey, LanePt, PlanEvent, PlannerSettings, ScoreBreakdown, StyleProfile, Technique, TempoMap, Track, TransitionPlan } from './types';

export interface PlanInput {
  out: Track; inn: Track;
  /** current tempo ratio of the outgoing deck (1 = native) */
  outRatio?: number;
  /** earliest Out source time at which the transition may begin */
  earliest?: number;
  style: StyleProfile;
  settings: PlannerSettings;
  stemsReady?: { out: boolean; in: boolean };
  seed?: number;
}

type Lanes = Partial<Record<LaneKey, LanePt[]>>;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));

interface Pair {
  a: Analysis; b: Analysis; out: Track; inn: Track;
  outBpm: number;  // native local tempo of Out around the window
  master: number;  // Out's current playing tempo
  inBpm: number;   // In's effective tempo (half/double time folded)
  inMult: number;
  lockable: boolean;
  B: number;
  earliest: number;
}

interface Built {
  technique: Technique; variant?: string; name: string; outStart: number; inStart: number; entryBeat: number; pivotBeat: number;
  lengthBeats: number; tempo: TempoMap; lanes: Lanes; events: PlanEvent[]; echoBeats: number; needsStems: ('out' | 'in')[];
  overlap: [number, number]; // beats during which both decks are audible
  notes: string[];
}

/* ------------------------------------------------------------------ windows */

/** Overlap starts for blends: phrase boundaries in the back half, leaving room for the whole blend. */
function blendStarts(p: Pair, bars: number, earliest: number): number[] {
  const { a } = p; const len = (bars * p.B * 60) / p.outBpm;
  const lo = Math.max(earliest, a.duration * 0.42);
  const c = a.phrases.filter((t) => t >= lo && t + len <= a.duration - 0.25);
  const prefer = (t: number) => -Math.abs(t - Math.max(lo, a.outro_start - (a.outro_start > a.duration - len ? len : 0)));
  if (!c.length) {
    // no full phrase fits: the last downbeat that does
    const d = a.downbeats.filter((t) => t >= earliest && t + len <= a.duration - 0.25);
    return d.length ? [d[d.length - 1]] : [];
  }
  return c.sort((x, y) => prefer(y) - prefer(x)).slice(0, 3);
}

/** Cut points: phrase/section boundaries where something ends, scored by structure and vocals. */
function cutPoints(p: Pair, earliest: number, preBeats: number): number[] {
  const { a } = p; const pre = (preBeats * 60) / p.outBpm;
  const lo = Math.max(earliest + pre, a.duration * 0.45);
  const cands = new Set<number>();
  for (const t of a.phrases) if (t >= lo && t <= a.duration - 1) cands.add(t);
  for (const s of a.sections) if (s.end >= lo && s.end <= a.duration - 1) cands.add(s.end);
  const score = (t: number) => {
    const before = sectionAt(a, t - 0.5);
    let s = phraseStrength(a, t);
    if (before && ['chorus', 'drop'].includes(before.label)) s += 0.4;
    if (t >= a.outro_start - 0.1) s += 0.3;
    // a vocal phrase still running across the cut reads as clumsy
    s -= 0.6 * barValue(a, a.vocal_curve, t + 0.1) * barValue(a, a.vocal_curve, t - 0.5);
    return s;
  };
  const list = [...cands].sort((x, y) => score(y) - score(x));
  return list.slice(0, 3);
}

/** Where In should enter for an overlapping blend: the start of a phrase inside its intro. */
function inIntroEntry(b: Analysis): number {
  const first = b.phrases.find((t) => t < Math.max(b.intro_end, 8)) ?? b.downbeats[0] ?? 0;
  return first;
}

function inImpactEntries(b: Analysis, dropPriority: number): { t: number; why: string }[] {
  const out: { t: number; why: string }[] = [];
  if (b.drops.length && dropPriority > 0.2) out.push({ t: b.drops[0], why: `lands on the incoming drop at ${fmtTime(b.drops[0])}` });
  const chorus = b.sections.find((s) => s.label === 'chorus' && s.start > 4);
  if (chorus) out.push({ t: chorus.start, why: `enters on the incoming chorus at ${fmtTime(chorus.start)}` });
  const afterIntro = b.phrases.find((t) => t >= b.intro_end - 0.05 && t > 1);
  if (afterIntro) out.push({ t: afterIntro, why: `enters after the intro at ${fmtTime(afterIntro)}` });
  out.push({ t: inIntroEntry(b), why: 'enters from the top of the intro' });
  return out;
}

/* ------------------------------------------------------------------ builders */

const lane = (l: Lanes, k: LaneKey, pts: LanePt[]) => { l[k] = pts; };

function tempoLocked(p: Pair, from: number, to: number, auto: boolean): TempoMap {
  if (!auto) return { start: p.master, end: p.master, rampFrom: to, rampTo: to };
  return { start: p.master, end: p.inBpm, rampFrom: from, rampTo: to };
}

function tempoAtCut(p: Pair, cut: number, settings: PlannerSettings): TempoMap {
  // close tempi: In joins phase-locked and glides back to its own tempo over 8 bars
  if (p.lockable && settings.autoTempo) return { start: p.master, end: p.inBpm, rampFrom: cut, rampTo: cut + 8 * p.B };
  return { start: p.master, end: p.inBpm, rampFrom: cut, rampTo: cut };
}

const outPosAt = (p: Pair, outStart: number, beat: number) => outStart + (beat * 60) / p.outBpm;

function buildBlend(p: Pair, s: PlannerSettings, start: number, bars: number, inEntry: number, swapStyle: 'gradual' | 'swap'): Built {
  const B = p.B; const L = bars * B; const swap = Math.round(bars / 2) * B;
  const l: Lanes = {};
  if (swapStyle === 'gradual') {
    lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: swap, v: 0.5, curve: 'ease' }, { beat: L, v: 1, curve: 'ease' }]);
    if (s.autoEq) {
      lane(l, 'in.eqLow', [{ beat: 0, v: -1 }, { beat: swap - 1, v: -1 }, { beat: swap, v: 0, curve: 'ease' }]);
      lane(l, 'out.eqLow', [{ beat: 0, v: 0 }, { beat: swap - 1, v: 0 }, { beat: swap, v: -1, curve: 'ease' }]);
      lane(l, 'in.eqHigh', [{ beat: 0, v: -0.5 }, { beat: swap, v: 0, curve: 'ease' }]);
      lane(l, 'out.eqHigh', [{ beat: 0, v: 0 }, { beat: swap, v: 0 }, { beat: L, v: -0.6 }]);
      lane(l, 'out.eqMid', [{ beat: 0, v: 0 }, { beat: swap, v: 0 }, { beat: L, v: -0.5 }]);
    }
  } else {
    const t = swap - 0.25;
    lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: 2 * B, v: 0.5, curve: 'ease' }, { beat: swap, v: 0.5 }, { beat: L, v: 1, curve: 'ease' }]);
    lane(l, 'in.eqLow', [{ beat: 0, v: -1 }, { beat: t, v: -1 }, { beat: swap, v: 0, curve: 'step' }]);
    lane(l, 'out.eqLow', [{ beat: 0, v: 0 }, { beat: t, v: 0 }, { beat: swap, v: -1, curve: 'step' }]);
    lane(l, 'in.eqMid', [{ beat: 0, v: -0.8 }, { beat: swap * 0.75, v: 0, curve: 'ease' }]);
    lane(l, 'in.eqHigh', [{ beat: 0, v: -0.6 }, { beat: swap * 0.5, v: 0, curve: 'ease' }]);
    lane(l, 'out.eqMid', [{ beat: 0, v: 0 }, { beat: swap, v: 0 }, { beat: L, v: -0.6 }]);
    lane(l, 'out.eqHigh', [{ beat: 0, v: 0 }, { beat: swap, v: 0 }, { beat: L, v: -0.7 }]);
  }
  return {
    technique: swapStyle === 'gradual' ? 'blend' : 'bassSwap',
    name: swapStyle === 'gradual' ? 'Smooth Harmonic Blend' : `Bass Swap on the ${bars / 2}-bar phrase`,
    outStart: start, inStart: inEntry, entryBeat: 0, pivotBeat: swap, lengthBeats: L,
    tempo: tempoLocked(p, 0, L, s.autoTempo),
    lanes: l,
    events: [{ beat: 0, role: 'in', kind: 'play', pos: inEntry }, { beat: L, role: 'out', kind: 'stop' }],
    echoBeats: 0.75, needsStems: [], overlap: [0, L],
    notes: swapStyle === 'gradual'
      ? [`${bars}-bar blend; lows swap gradually around bar ${bars / 2} so the kicks and basslines never stack`]
      : [`incoming lows killed, mids and highs brought in first; bass swapped in one beat on bar ${bars / 2}`],
  };
}

function buildEcho(p: Pair, s: PlannerSettings, cut: number, inPos: number, echoBeats: number): Built {
  const B = p.B; const pre = 2 * B; const C = pre; const l: Lanes = {};
  lane(l, 'out.echoSend', [{ beat: 0, v: 0 }, { beat: C - B, v: 0 }, { beat: C, v: 0.85, curve: 'ease' }, { beat: C + 1, v: 0.85 }, { beat: C + 1.5, v: 0 }]);
  lane(l, 'out.echoFb', [{ beat: 0, v: 0.45 }, { beat: C - B, v: 0.45 }, { beat: C, v: 0.62 }, { beat: C + 3 * B, v: 0.5 }]);
  lane(l, 'out.filter', [{ beat: 0, v: 0 }, { beat: C - B, v: 0 }, { beat: C, v: 0.22, curve: 'ease' }]);
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: C, v: 1, curve: 'step' }]);
  return {
    technique: 'echoOut', name: 'Echo Out Into Drop', outStart: cut - (pre * 60) / p.outBpm, inStart: inPos, entryBeat: C, pivotBeat: C,
    lengthBeats: C + 3 * B, tempo: tempoAtCut(p, C, s), lanes: l,
    events: [{ beat: C, role: 'in', kind: 'play', pos: inPos }, { beat: C + 1.5, role: 'out', kind: 'stop' }],
    echoBeats, needsStems: [], overlap: [C, C + 2],
    notes: [`${echoBeats === 0.75 ? 'dotted-eighth' : 'eighth-note'} echo, tempo-synced to ${p.master.toFixed(1)} BPM, captures the last beat; dry signal cut on the downbeat`],
  };
}

function buildDrop(p: Pair, s: PlannerSettings, cut: number, inPos: number, buildBars: number, roll: boolean): Built {
  const B = p.B; const C = buildBars * B; const l: Lanes = {}; const outStart = cut - (C * 60) / p.outBpm;
  lane(l, 'out.filter', [{ beat: 0, v: 0 }, { beat: C * 0.25, v: 0 }, { beat: C, v: 0.6, curve: 'ease' }]);
  if (s.autoFx) {
    lane(l, 'riser', [{ beat: 0, v: 0 }, { beat: C, v: s.intensity, curve: 'ease' }, { beat: C + 0.05, v: 0, curve: 'step' }]);
    lane(l, 'out.reverbSend', [{ beat: 0, v: 0 }, { beat: C - B, v: 0 }, { beat: C, v: 0.7, curve: 'ease' }, { beat: C + 0.25, v: 0 }]);
  }
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: C, v: 1, curve: 'step' }]);
  const events: PlanEvent[] = [{ beat: C, role: 'in', kind: 'play', pos: inPos }, { beat: C + 0.25, role: 'out', kind: 'stop' }];
  if (roll) {
    const src = outPosAt(p, outStart, C - 4);
    events.push({ beat: C - 4, role: 'out', kind: 'loop', start: src, beats: 1 }, { beat: C - 2, role: 'out', kind: 'loop', start: src, beats: 0.5 }, { beat: C, role: 'out', kind: 'loopOff' });
  }
  return {
    technique: 'buildDrop', name: 'Build-Up â†’ Drop Switch', outStart, inStart: inPos, entryBeat: C, pivotBeat: C,
    lengthBeats: C + 4 * B, tempo: tempoAtCut(p, C, s), lanes: l, events, echoBeats: 0.75, needsStems: [], overlap: [C, C],
    notes: [`${buildBars}-bar build with a rising high-pass${s.autoFx ? ', noise riser and reverb throw' : ''}${roll ? ' and a 1 â†’ Â½-beat roll' : ''}; the next track's drop hits exactly on the phrase downbeat`],
  };
}

function buildCut(p: Pair, s: PlannerSettings, cut: number, inPos: number, opts: { backspin: boolean; echo: boolean }): Built {
  const B = p.B; const C = B; const l: Lanes = {};
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: C, v: 1, curve: 'step' }]);
  const events: PlanEvent[] = [{ beat: C, role: 'in', kind: 'play', pos: inPos }];
  if (opts.backspin) {
    events.push({ beat: C - 1, role: 'out', kind: 'spin', spin: 'backspin', beats: 1 });
    lane(l, 'out.fader', [{ beat: 0, v: 1 }, { beat: C - 0.4, v: 1 }, { beat: C, v: 0, curve: 'ease' }]);
  } else events.push({ beat: C + (opts.echo ? 0.5 : 0), role: 'out', kind: 'stop' });
  if (opts.echo && !opts.backspin) {
    lane(l, 'out.echoSend', [{ beat: 0, v: 0 }, { beat: C - 0.5, v: 0 }, { beat: C, v: 0.75, curve: 'step' }, { beat: C + 0.5, v: 0 }]);
    lane(l, 'out.echoFb', [{ beat: 0, v: 0.45 }, { beat: C, v: 0.5 }]);
  }
  return {
    technique: 'quickCut', name: opts.backspin ? 'Backspin Cut' : opts.echo ? 'Quick Cut + Echo' : 'Hip-Hop Quick Cut',
    outStart: cut - (C * 60) / p.outBpm, inStart: inPos, entryBeat: C, pivotBeat: C, lengthBeats: C + B,
    tempo: tempoAtCut(p, C, s), lanes: l, events, echoBeats: 0.5, needsStems: [], overlap: [C, C],
    notes: [opts.backspin ? 'one-beat backspin on the outgoing record, then a clean cut on the downbeat' : 'hard cut on the phrase downbeat, at the end of a vocal line'],
  };
}

function buildRoll(p: Pair, s: PlannerSettings, cut: number, inPos: number, sizes: number[]): Built {
  const B = p.B;
  // A 4-beat roll plays once; shorter rolls play twice. Each segment is a whole number of loop cycles,
  // so every new roll begins exactly when the previous one wraps back to the same source point.
  const durs = sizes.map((sz) => (sz >= 4 ? sz : sz * 2));
  const total = durs.reduce((x, y) => x + y, 0);
  const C = Math.ceil(total / B) * B;
  const l: Lanes = {}; const outStart = cut - (C * 60) / p.outBpm;
  const src = outPosAt(p, outStart, C - total);
  const starts: number[] = [];
  let acc = C - total;
  for (const d of durs) { starts.push(acc); acc += d; }
  const events: PlanEvent[] = [];
  sizes.forEach((sz, i) => events.push({ beat: starts[i], role: 'out', kind: 'loop', start: src, beats: sz }));
  events.push({ beat: C, role: 'out', kind: 'loopOff' }, { beat: C, role: 'out', kind: 'stop' }, { beat: C, role: 'in', kind: 'play', pos: inPos });
  lane(l, 'out.filter', [{ beat: 0, v: 0 }, { beat: Math.max(0, starts[0]), v: 0 }, { beat: C, v: 0.5, curve: 'ease' }]);
  if (s.autoFx) lane(l, 'riser', [{ beat: Math.max(0, starts[0]), v: 0 }, { beat: C, v: 0.7 * s.intensity, curve: 'ease' }, { beat: C + 0.05, v: 0, curve: 'step' }]);
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: C, v: 1, curve: 'step' }]);
  const fmt = (x: number) => (x === 0.5 ? 'Â½' : String(x));
  return {
    technique: 'loopRoll', name: 'Loop Roll Into Drop', outStart, inStart: inPos, entryBeat: C, pivotBeat: C, lengthBeats: C + 2 * B,
    tempo: tempoAtCut(p, C, s), lanes: l, events, echoBeats: 0.5, needsStems: [], overlap: [C, C],
    notes: [`loop roll ${sizes.map(fmt).join(' â†’ ')} beats with a high-pass sweep, released straight into the next track`],
  };
}

function buildMashup(p: Pair, s: PlannerSettings, start: number, inVocalPhrase: number, bars: number): Built {
  const B = p.B; const L = bars * B; const h = (bars / 2) * B; const l: Lanes = {};
  lane(l, 'in.stemVocal', [{ beat: 0, v: 1 }, { beat: L, v: 1 }]);
  lane(l, 'in.stemInst', [{ beat: 0, v: 0 }, { beat: h - 0.25, v: 0 }, { beat: h, v: 1, curve: 'step' }, { beat: L, v: 1 }]);
  lane(l, 'out.stemVocal', s.creativeOverlap ? [{ beat: 0, v: 1 }, { beat: L, v: 1 }] : [{ beat: 0, v: 1 }, { beat: B, v: 0, curve: 'ease' }, { beat: L, v: 0 }]);
  lane(l, 'out.stemInst', [{ beat: 0, v: 1 }, { beat: L, v: 1 }]);
  lane(l, 'out.eqLow', [{ beat: 0, v: 0 }, { beat: h - 0.25, v: 0 }, { beat: h, v: -1, curve: 'step' }]);
  lane(l, 'in.eqLow', [{ beat: 0, v: -1 }, { beat: h - 0.25, v: -1 }, { beat: h, v: 0, curve: 'step' }]);
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: B, v: 0.5, curve: 'ease' }, { beat: h + 2 * B, v: 0.5 }, { beat: L, v: 1, curve: 'ease' }]);
  return {
    technique: 'mashup', name: 'Acapella Mashup', outStart: start, inStart: inVocalPhrase, entryBeat: 0, pivotBeat: h, lengthBeats: L,
    tempo: tempoLocked(p, 0, L, s.autoTempo), lanes: l,
    events: [{ beat: 0, role: 'in', kind: 'play', pos: inVocalPhrase }, { beat: L, role: 'out', kind: 'stop' }],
    echoBeats: 0.75, needsStems: ['out', 'in'], overlap: [0, L],
    notes: [`incoming acapella over the outgoing instrumental for ${bars / 2} bars${s.creativeOverlap ? ' (creative overlap: both vocals)' : ', outgoing vocal muted'}, then the instrumentals swap on the phrase`],
  };
}

/* ------------------------------------------------------------------ creative combinations */

function addEchoTail(b: Built, atBeat: number): void {
  b.lanes['out.echoSend'] = [{ beat: 0, v: 0 }, { beat: atBeat - 1, v: 0 }, { beat: atBeat - 0.25, v: 0.7, curve: 'ease' }, { beat: atBeat + 0.5, v: 0 }];
  b.lanes['out.echoFb'] = [{ beat: 0, v: 0.45 }, { beat: atBeat, v: 0.6 }];
}

function buildCreative(p: Pair, s: PlannerSettings, r: () => number, ctx: { start: number | null; cut: number | null; inIntro: number; inImpact: number; inVocal: number; stems: boolean }): Built | null {
  const variants: { id: string; ok: boolean; make: () => Built }[] = [
    { id: 'Echo + Bass Swap', ok: ctx.start !== null && p.lockable, make: () => { const b = buildBlend(p, s, ctx.start!, 16, ctx.inIntro, 'swap'); addEchoTail(b, b.lengthBeats); b.events = b.events.map((e) => (e.kind === 'stop' ? { ...e, beat: b.lengthBeats + 0.5 } : e)); b.notes.push('the outgoing track exits on an echo tail instead of a fade'); return b; } },
    { id: 'Filter Sweep + Drop', ok: ctx.cut !== null && p.lockable, make: () => {
      const b = buildDrop(p, s, ctx.cut!, ctx.inImpact, 8, false);
      const C = b.entryBeat; const pre = 4 * p.B;
      b.entryBeat = C - pre; b.inStart = ctx.inImpact - (pre * 60) / p.inBpm;
      b.events = b.events.map((e) => (e.role === 'in' && e.kind === 'play' ? { ...e, beat: C - pre, pos: b.inStart } : e));
      b.tempo = tempoLocked(p, C, C + 8 * p.B, s.autoTempo);
      b.lanes['in.filter'] = [{ beat: C - pre, v: -0.85 }, { beat: C - 0.25, v: -0.25, curve: 'ease' }, { beat: C, v: 0, curve: 'step' }];
      b.lanes['in.eqLow'] = [{ beat: 0, v: -1 }, { beat: C - 0.1, v: -1 }, { beat: C, v: 0, curve: 'step' }];
      b.lanes.xfade = [{ beat: 0, v: 0 }, { beat: C - pre, v: 0.35, curve: 'ease' }, { beat: C - 0.1, v: 0.45 }, { beat: C, v: 1, curve: 'step' }];
      b.overlap = [C - pre, C];
      b.notes = ['the incoming track rises under a closing low-pass while the outgoing build high-passes away, then both filters snap open on the drop'];
      return b;
    } },
    { id: 'Loop Roll + Hard Cut', ok: ctx.cut !== null, make: () => { const b = buildRoll(p, s, ctx.cut!, ctx.inImpact, [2, 1, 0.5]); b.notes.push('rolls tighten to half-beat stutters, then a hard cut'); return b; } },
    { id: 'Vocal Isolation + Instrumental Blend', ok: ctx.start !== null && ctx.stems && p.lockable, make: () => buildMashup(p, s, ctx.start!, ctx.inVocal, 8) },
    { id: 'Backspin + Drop', ok: ctx.cut !== null, make: () => { const b = buildCut(p, s, ctx.cut!, ctx.inImpact, { backspin: true, echo: false }); b.notes = ['backspin on the last beat of the phrase, straight into the incoming drop']; return b; } },
    { id: 'Reverb Tail + Tempo Jump', ok: ctx.cut !== null, make: () => {
      const b = buildCut(p, s, ctx.cut!, ctx.inImpact, { backspin: false, echo: false });
      const C = b.entryBeat;
      b.lanes['out.reverbSend'] = [{ beat: 0, v: 0 }, { beat: C - 1, v: 0 }, { beat: C, v: 0.9, curve: 'ease' }, { beat: C + 0.25, v: 0 }];
      b.lanes['out.filter'] = [{ beat: 0, v: 0 }, { beat: C - 1, v: 0 }, { beat: C, v: 0.3, curve: 'ease' }];
      const gap = p.B; // one bar of reverb wash
      b.entryBeat = C + gap; b.pivotBeat = C + gap;
      b.events = b.events.map((e) => (e.role === 'in' && e.kind === 'play' ? { ...e, beat: C + gap } : e));
      b.lanes.xfade = [{ beat: 0, v: 0 }, { beat: C + gap, v: 1, curve: 'step' }];
      b.lanes['out.fader'] = [{ beat: 0, v: 1 }, { beat: C, v: 0, curve: 'step' }];
      b.tempo = { start: p.master, end: p.inBpm, rampFrom: C + gap, rampTo: C + gap };
      b.lengthBeats = C + gap + p.B;
      b.notes = ['the outgoing track is thrown into a reverb wash; after one bar of tail the next track drops at its own tempo'];
      return b;
    } },
  ];
  const ok = variants.filter((v) => v.ok);
  if (!ok.length) return null;
  const v = ok[Math.floor(r() * ok.length)];
  const b = v.make();
  return { ...b, technique: 'creative', variant: v.id, name: `Creative: ${v.id}` };
}

/* ------------------------------------------------------------------ scoring */

function genreScore(a?: string | null, b?: string | null, tolerance = 0.4): number {
  if (!a || !b) return 0.7;
  if (a === b) return 1;
  const families = [['house', 'techno', 'edm'], ['hiphop', 'rnb', 'trap'], ['chill', 'pop'], ['rock', 'pop']];
  if (families.some((f) => f.includes(a) && f.includes(b))) return 0.8;
  return 0.35 + 0.6 * tolerance;
}

function score(p: Pair, b: Built, input: PlanInput): { total: number; br: ScoreBreakdown; reasons: string[] } {
  const { a, b: bb } = p; const st = input.style; const s = input.settings;
  const overlapping = b.overlap[1] - b.overlap[0] > p.B;
  const reasons: string[] = [];
  const tm = tempoMatch(p.outBpm, bb.bpm ?? 120);
  const tRaw = tempoScore(p.master, p.inBpm, st.maxStretch);
  const tempo = overlapping || p.lockable ? tRaw : 0.75 + 0.25 * tRaw;
  const pct = ((p.inBpm / p.master - 1) * 100);
  reasons.push(`${p.master.toFixed(1)} â†’ ${(bb.bpm ?? 0).toFixed(1)} BPM${tm.mult !== 1 ? ` (${tm.mult === 2 ? 'double' : 'half'}-time)` : ''}: ${p.lockable && (overlapping || s.autoTempo) ? `phase-locked, ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}% tempo glide` : 'tempo jump on the cut'}`);

  const h = harmonicScore(a.key?.camelot, bb.key?.camelot);
  const harmonic = overlapping ? h : 0.6 + 0.4 * h;
  reasons.push(`${a.key?.camelot ?? '?'} â†’ ${bb.key?.camelot ?? '?'}: ${keyRelation(a.key?.camelot, bb.key?.camelot)}${overlapping ? '' : ' (no overlap, so key matters less)'}`);

  const pivotOutT = b.outStart + (b.pivotBeat * 60) / p.outBpm;
  const eOut = barMean(a, a.energy_curve, pivotOutT - 16, pivotOutT) || a.energy / 10;
  const inPivot = b.inStart + ((b.pivotBeat - b.entryBeat) * 60) / p.inBpm;
  const eIn = barMean(bb, bb.energy_curve, inPivot, inPivot + 16) || bb.energy / 10;
  const energy = clamp(1 - Math.abs(a.energy - bb.energy) / 6);
  const want = s.energyDirection;
  const delta = clamp((bb.energy - a.energy) / 3, -1, 1);
  const direction = clamp(1 - Math.abs(delta - want) / 1.5);
  reasons.push(`energy ${a.energy.toFixed(1)} â†’ ${bb.energy.toFixed(1)} (${delta > 0.15 ? 'lifts' : delta < -0.15 ? 'drops' : 'holds'} the floor${want > 0.2 ? '; style wants it rising' : want < -0.2 ? '; style wants it easing' : ''})`);

  const phrase = Math.sqrt(phraseStrength(a, pivotOutT) * Math.max(0.3, phraseStrength(bb, inPivot)));
  reasons.push(`pivot on ${phraseStrength(a, pivotOutT) >= 1 ? 'an 8-bar phrase boundary' : phraseStrength(a, pivotOutT) >= 0.7 ? 'a 4-bar boundary' : 'a downbeat'} at ${fmtTime(pivotOutT)}`);

  let vocal = 1;
  if (overlapping) {
    let worst = 0;
    for (let k = b.overlap[0]; k < b.overlap[1]; k += p.B) {
      const to = b.outStart + (k * 60) / p.outBpm;
      const ti = b.inStart + ((k - b.entryBeat) * 60) / p.inBpm;
      let vo = barValue(a, a.vocal_curve, to); const vi = barValue(bb, bb.vocal_curve, ti);
      if (b.needsStems.length) vo = s.creativeOverlap ? vo : 0;
      worst = Math.max(worst, vo * vi);
    }
    vocal = 1 - worst * s.vocalAvoid;
    reasons.push(worst > 0.3 ? `vocal overlap risk ${(worst * 100).toFixed(0)}%` : 'no clashing vocals during the overlap');
  } else {
    const cutT = b.outStart + (b.entryBeat * 60) / p.outBpm;
    const across = barValue(a, a.vocal_curve, cutT - 0.3) * barValue(a, a.vocal_curve, cutT + 0.3);
    vocal = 1 - across * s.vocalAvoid * 0.8;
    if (across > 0.3) reasons.push('cuts while a vocal line is still running');
  }

  const genre = genreScore(a.genre, bb.genre, st.genreMix);
  const posFrac = pivotOutT / a.duration;
  const window = clamp(0.4 + 0.6 * clamp((posFrac - 0.45) / 0.4)) * (pivotOutT >= a.outro_start - 1 ? 1 : 0.85);
  const preference = st.weights[b.technique as keyof StyleProfile['weights']] ?? 0.4;
  let drop = 0;
  if (bb.drops.some((d) => Math.abs(d - inPivot) < 0.1)) { drop = s.dropPriority; reasons.push(`lands on the incoming drop at ${fmtTime(inPivot)}`); }

  const br: ScoreBreakdown = { tempo, harmonic, energy, phrase, vocal, genre, window, direction, preference };
  const hw = 0.08 + 0.12 * s.harmonic;
  const total = tempo * 0.15 + harmonic * hw + energy * 0.06 + phrase * 0.12 + vocal * 0.12 + genre * 0.05 + window * 0.1 + direction * 0.08 + preference * 0.2 + drop * 0.08;
  void eOut; void eIn;
  return { total, br, reasons };
}

/* ------------------------------------------------------------------ public API */

let planCounter = 0;

function finalize(p: Pair, b: Built, sc: ReturnType<typeof score>, input: PlanInput): TransitionPlan {
  return {
    id: `plan-${Date.now().toString(36)}-${(planCounter++).toString(36)}`,
    technique: b.technique, variant: b.variant, name: b.name,
    summary: b.notes.join('. '), reasons: [...b.notes, ...sc.reasons],
    score: Math.round(sc.total * 1000) / 10, breakdown: sc.br,
    outId: p.out.id, inId: p.inn.id, outBpm: p.outBpm, inBpm: p.inBpm,
    outStart: b.outStart, inStart: b.inStart, entryBeat: b.entryBeat, pivotBeat: b.pivotBeat, lengthBeats: b.lengthBeats,
    beatsPerBar: p.B, tempo: b.tempo, lanes: b.lanes, events: b.events, echoBeats: b.echoBeats, needsStems: b.needsStems,
    creativity: input.settings.creativity,
  };
}

function valid(p: Pair, b: Built): boolean {
  if (b.outStart < 0 || b.inStart < 0 || b.outStart < p.earliest - 1e-3) return false;
  const outEnd = b.outStart + (b.lengthBeats * 60) / p.outBpm;
  const outStopBeat = b.events.find((e) => e.role === 'out' && (e.kind === 'stop' || e.kind === 'spin'))?.beat ?? b.lengthBeats;
  if (b.outStart + (outStopBeat * 60) / p.outBpm > p.a.duration + 0.05) return false;
  const inEnd = b.inStart + ((b.lengthBeats - b.entryBeat) * 60) / p.inBpm;
  void outEnd;
  return inEnd < p.b.duration - 2;
}

/** Time-based crossfade used when either track has no usable beat grid. */
export function fallbackPlan(out: Track, inn: Track, earliest = 0): TransitionPlan {
  const a = out.analysis; const dur = a?.duration ?? out.duration ?? 180;
  const start = Math.max(earliest, dur - 14);
  const bpm = 120; const L = 16; // 8 seconds at a virtual 120 BPM
  return {
    id: `plan-fallback-${(planCounter++).toString(36)}`, technique: 'fade', name: 'Fallback Crossfade',
    summary: 'Beat analysis unavailable: an equal-power 8-second crossfade with gentle EQ.',
    reasons: ['no reliable beat grid for one of the tracks, so no beat-locked technique is safe'], score: 0,
    breakdown: { tempo: 0, harmonic: 0, energy: 0, phrase: 0, vocal: 0, genre: 0, window: 0, direction: 0, preference: 0 },
    outId: out.id, inId: inn.id, outBpm: bpm, inBpm: bpm, outStart: start, inStart: inn.analysis?.downbeats?.[0] ?? 0, entryBeat: 0, pivotBeat: L / 2,
    lengthBeats: L, beatsPerBar: 4, tempo: { start: bpm, end: bpm, rampFrom: L, rampTo: L },
    lanes: {
      xfade: [{ beat: 0, v: 0 }, { beat: L, v: 1, curve: 'ease' }],
      'in.eqLow': [{ beat: 0, v: -0.7 }, { beat: L * 0.6, v: 0, curve: 'ease' }],
      'out.eqLow': [{ beat: L * 0.4, v: 0 }, { beat: L, v: -0.8, curve: 'ease' }],
    },
    events: [{ beat: 0, role: 'in', kind: 'play', pos: inn.analysis?.downbeats?.[0] ?? 0 }, { beat: L, role: 'out', kind: 'stop' }],
    echoBeats: 0.75, needsStems: [], creativity: 0,
  };
}

function usable(t: Track): t is Track & { analysis: Analysis } {
  const a = t.analysis;
  return !!a && !!a.bpm && a.beats.length > 16 && a.downbeats.length > 8;
}

/** All scored candidates, best first. */
export function planCandidates(input: PlanInput): TransitionPlan[] {
  const { out, inn, settings: s, style } = input;
  if (!usable(out) || !usable(inn)) return [fallbackPlan(out, inn, input.earliest)];
  const a = out.analysis; const b = inn.analysis;
  const r = rng((input.seed ?? 1) * 7919 + out.id * 31 + inn.id);
  const earliest = input.earliest ?? 0;
  const outRatio = input.outRatio ?? 1;
  const outBpm = localBpm(a, Math.max(earliest, a.duration * 0.7));
  const master = outBpm * outRatio;
  const tm = tempoMatch(master, b.bpm!);
  const inBpm = b.bpm! * tm.mult;
  const lockable = tm.delta <= style.maxStretch + 0.005;
  const p: Pair = { a, b, out, inn, outBpm, master, inBpm, inMult: tm.mult, lockable, B: a.time_signature || 4, earliest };
  const allowed = new Set<Technique>(s.allowed ?? ['blend', 'bassSwap', 'echoOut', 'buildDrop', 'quickCut', 'mashup', 'loopRoll', 'creative']);
  const stems = !!(input.stemsReady?.out && input.stemsReady?.in);
  const bars = s.durationBars ?? style.bars;
  const built: Built[] = [];

  const add = (x: Built | null) => { if (x && valid(p, x)) built.push(x); };
  const inIntro = inIntroEntry(b);
  const impacts = inImpactEntries(b, s.dropPriority);
  const vocalPhrase = (() => {
    let best = b.phrases[0] ?? 0; let bv = -1;
    for (const t of b.phrases) { const v = barMean(b, b.vocal_curve, t, t + 16); if (v > bv && t < b.duration * 0.7) { bv = v; best = t; } }
    return best;
  })();

  if (lockable) {
    for (const nb of [bars, Math.max(8, bars / 2)]) {
      for (const st of blendStarts(p, nb, earliest)) {
        if (allowed.has('blend')) add(buildBlend(p, s, st, nb, inIntro, 'gradual'));
        if (allowed.has('bassSwap') && s.autoEq) add(buildBlend(p, s, st, Math.max(8, nb), inIntro, 'swap'));
      }
    }
    if (allowed.has('mashup') && stems && harmonicScore(a.key?.camelot, b.key?.camelot) >= 0.85) {
      for (const st of blendStarts(p, 16, earliest).slice(0, 2)) add(buildMashup(p, s, st, vocalPhrase, 16));
    }
  }
  const cuts = cutPoints(p, earliest, 2 * p.B);
  for (const c of cuts) {
    for (const imp of impacts.slice(0, 3)) {
      if (allowed.has('echoOut') && s.autoFx) add(buildEcho(p, s, c, imp.t, style.id === 'hiphop' ? 0.5 : 0.75));
      if (allowed.has('quickCut')) add(buildCut(p, s, c, imp.t, { backspin: s.intensity > 0.65 && style.id !== 'house' && r() < 0.5, echo: s.autoFx && r() < 0.5 }));
      if (allowed.has('loopRoll') && s.autoFx) add(buildRoll(p, s, c, imp.t, s.intensity > 0.6 ? [4, 2, 1, 0.5] : [2, 1, 0.5]));
    }
  }
  // build-ups: prefer Out's real builds; otherwise use the 8 bars before a cut point as a synthetic build
  if (allowed.has('buildDrop')) {
    const realBuilds = a.builds.filter((x) => x.drop > Math.max(earliest + 4, a.duration * 0.4));
    for (const bd of realBuilds) {
      const barsLen = Math.round(((bd.end - bd.start) * outBpm) / 60 / p.B);
      for (const imp of impacts.slice(0, 2)) add(buildDrop(p, s, bd.drop, imp.t, Math.max(4, Math.min(16, barsLen)), s.intensity > 0.5 && s.autoFx));
    }
    if (!realBuilds.length) for (const c of cuts.slice(0, 2)) add(buildDrop(p, s, c, impacts[0].t, 8, s.intensity > 0.5 && s.autoFx));
  }
  if (allowed.has('creative')) {
    for (let k = 0; k < 3; k++) add(buildCreative(p, s, r, { start: blendStarts(p, 16, earliest)[0] ?? null, cut: cuts[k % Math.max(1, cuts.length)] ?? null, inIntro, inImpact: impacts[0].t, inVocal: vocalPhrase, stems }));
  }

  if (!built.length) return [fallbackPlan(out, inn, earliest)];
  const scored = built.map((x) => { const sc = score(p, x, input); return finalize(p, x, sc, input); });
  scored.sort((x, y) => y.score - x.score);
  return scored;
}

/** Choose one plan. Creativity flattens the distribution so lower-ranked but interesting ideas get picked. */
export function choosePlan(cands: TransitionPlan[], creativity: number, seed = Date.now()): TransitionPlan {
  if (cands.length <= 1) return cands[0];
  const r = rng(seed);
  const temp = 0.6 + creativity * 6; // in score points
  const top = cands.slice(0, 12);
  const w = top.map((c) => Math.exp((c.score - top[0].score) / temp));
  const sum = w.reduce((a, b) => a + b, 0);
  let x = r() * sum;
  for (let i = 0; i < top.length; i++) { x -= w[i]; if (x <= 0) return top[i]; }
  return top[0];
}

/** Three distinct alternatives for the Transition Lab (different techniques where possible). */
export function threeOptions(input: PlanInput): TransitionPlan[] {
  const cands = planCandidates(input);
  const picked: TransitionPlan[] = [];
  const seen = new Set<string>();
  const r = rng(input.seed ?? 3);
  const pool = [...cands];
  // creativity reshuffles the ranking a little so regenerating gives new ideas
  if (input.settings.creativity > 0) pool.sort((x, y) => (y.score + r() * input.settings.creativity * 12) - (x.score + r() * input.settings.creativity * 12));
  for (const c of pool) {
    const key = c.technique === 'creative' ? `creative:${c.variant}` : c.technique;
    if (seen.has(key)) continue;
    seen.add(key); picked.push(c);
    if (picked.length === 3) break;
  }
  for (const c of pool) { if (picked.length >= 3) break; if (!picked.includes(c)) picked.push(c); }
  return picked;
}

export function planDurationSec(plan: TransitionPlan): number { return beatToSec(plan.tempo, plan.lengthBeats); }
export { TECHNIQUE_LABEL };
