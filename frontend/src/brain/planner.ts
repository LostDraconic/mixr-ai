/**
 * The AI DJ brain. For a pair of tracks it enumerates musically valid transition windows,
 * instantiates every allowed technique on them, scores each candidate on nine criteria and
 * returns concrete, deterministic execution plans (beat-timed automation + deck events).
 * Nothing here touches audio; the executor turns plans into AudioParam/worklet schedules.
 */
import {
  barMean, barValue, beatToSec, fmtTime, harmonicScore, keyRelation, localBpm, phraseStrength, sectionAt, tempoMatch, tempoScore,
} from './music';
import { judgeExit, playtime, protectedMoments, type Moment } from './moments';
import { TECHNIQUE_LABEL } from './styles';
import type { Analysis, LaneKey, LanePt, Lyrics, PlanEvent, PlannerSettings, ScoreBreakdown, StyleProfile, Technique, TempoMap, Track, TransitionPlan } from './types';
import { findLinks, type WordLink } from './wordplay';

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
  /** transcribed lyrics with word timestamps, when available */
  lyrics?: { out?: Lyrics | null; in?: Lyrics | null };
  /** techniques used for the last few transitions of this set (most recent last), for variety */
  recent?: Technique[];
  /** learned bias per technique from user ratings, -1..1 */
  feedback?: Partial<Record<string, number>>;
  /** Out source time where this song started playing in the set (for play-time judgement) */
  playedFrom?: number;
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
  /** protected moments of Out and In */
  mA: Moment[]; mB: Moment[];
  playedFrom: number;
}

interface Built {
  technique: Technique; variant?: string; name: string; outStart: number; inStart: number; entryBeat: number; pivotBeat: number;
  lengthBeats: number; tempo: TempoMap; lanes: Lanes; events: PlanEvent[]; echoBeats: number; needsStems: ('out' | 'in')[];
  overlap: [number, number]; // beats during which both decks are audible
  notes: string[];
  /** beat at which the transition starts changing Out (effects, loops, overlap); default 0 */
  effectBeat?: number;
  /** deliberately uses Out's own build-up to launch the incoming drop */
  usesBuild?: boolean;
  link?: WordLink;
  exception?: string;
}

/* ------------------------------------------------------------------ windows */

/** Overlap starts for blends: phrase boundaries in the back half, leaving room for the whole blend. */
function blendStarts(p: Pair, bars: number, earliest: number): number[] {
  const { a } = p; const len = (bars * p.B * 60) / p.outBpm;
  const lo = Math.max(earliest, p.playedFrom + 20);
  const c = a.phrases.filter((t) => t >= lo && t + len <= a.duration - 0.25);
  // rank by what leaving there does to the song: the swap (mid-blend) is where Out loses the lead
  const prefer = (t: number) => timingPrelim(p, t + len / 2, t);
  if (!c.length) {
    // no full phrase fits: the last downbeat that does
    const d = a.downbeats.filter((t) => t >= earliest && t + len <= a.duration - 0.25);
    return d.length ? [d[d.length - 1]] : [];
  }
  return c.sort((x, y) => prefer(y) - prefer(x)).slice(0, 4);
}

/** Quick timing estimate for ranking windows: moment respect + play-time satisfaction. */
function timingPrelim(p: Pair, exit: number, effectFrom: number, usesBuild = false): number {
  const j = judgeExit(p.a, p.mA, exit, { effectFrom, usesBuild });
  const pt = playtime(p.a, p.mA, exit, 'adaptive', p.playedFrom);
  return (j.hard ? -2 : 0) - j.cost + 0.6 * j.completion + pt.score;
}

/** Cut points: phrase/section boundaries where something ends, scored by structure and vocals. */
function cutPoints(p: Pair, earliest: number, preBeats: number): number[] {
  const { a } = p; const pre = (preBeats * 60) / p.outBpm;
  const lo = Math.max(earliest + pre, p.playedFrom + 20);
  const cands = new Set<number>();
  for (const t of a.phrases) if (t >= lo && t <= a.duration - 1) cands.add(t);
  for (const s of a.sections) if (s.end >= lo && s.end <= a.duration - 1) cands.add(s.end);
  for (const m of p.mA) if (m.end >= lo && m.end <= a.duration - 1) cands.add(m.end); // right as a moment finishes
  const score = (t: number) => {
    const before = sectionAt(a, t - 0.5);
    let s = phraseStrength(a, t);
    if (before && ['chorus', 'drop'].includes(before.label)) s += 0.2;
    // a vocal phrase still running across the cut reads as clumsy
    s -= 0.6 * barValue(a, a.vocal_curve, t + 0.1) * barValue(a, a.vocal_curve, t - 0.5);
    return s + timingPrelim(p, t, t - pre);
  };
  const list = [...cands].sort((x, y) => score(y) - score(x));
  return list.slice(0, 4);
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
    echoBeats, needsStems: [], overlap: [C, C + 2], effectBeat: C - B,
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
    technique: 'buildDrop', name: 'Build-Up → Drop Switch', outStart, inStart: inPos, entryBeat: C, pivotBeat: C,
    lengthBeats: C + 4 * B, tempo: tempoAtCut(p, C, s), lanes: l, events, echoBeats: 0.75, needsStems: [], overlap: [C, C], effectBeat: C * 0.25,
    notes: [`${buildBars}-bar build with a rising high-pass${s.autoFx ? ', noise riser and reverb throw' : ''}${roll ? ' and a 1 → ½-beat roll' : ''}; the next track's drop hits exactly on the phrase downbeat`],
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
    tempo: tempoAtCut(p, C, s), lanes: l, events, echoBeats: 0.5, needsStems: [], overlap: [C, C], effectBeat: C - (opts.backspin ? 1 : 0.5),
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
  const fmt = (x: number) => (x === 0.5 ? '½' : String(x));
  return {
    technique: 'loopRoll', name: 'Loop Roll Into Drop', outStart, inStart: inPos, entryBeat: C, pivotBeat: C, lengthBeats: C + 2 * B,
    tempo: tempoAtCut(p, C, s), lanes: l, events, echoBeats: 0.5, needsStems: [], overlap: [C, C], effectBeat: Math.max(0, starts[0]),
    notes: [`loop roll ${sizes.map(fmt).join(' → ')} beats with a high-pass sweep, released straight into the next track`],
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

/* ------------------------------------------------------------------ drop, tease, bridge and wordplay techniques */

/** How hard a drop hits: energy and bass jump across it. */
function dropStrength(a: Analysis, t: number): number {
  const bar = (60 / (a.bpm || 120)) * (a.time_signature || 4);
  const e = barMean(a, a.energy_curve, t, t + 4 * bar) - barMean(a, a.energy_curve, t - 4 * bar, t);
  const lo = barMean(a, a.low_curve, t, t + 4 * bar) - barMean(a, a.low_curve, t - 4 * bar, t);
  return clamp((0.5 * e) / 0.3 + (0.5 * lo) / 0.4, 0, 1.5);
}

/** Both drops hit together: Out's build plays alone, then the drops land on the same downbeat with Out's bass removed. */
function buildDoubleDrop(p: Pair, s: PlannerSettings, outDrop: number, inDrop: number): Built {
  const B = p.B; const C = 4 * B; const ride = 8 * B; const L = C + ride + 4 * B; const l: Lanes = {};
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: C - 0.1, v: 0 }, { beat: C, v: 0.5, curve: 'step' }, { beat: C + ride, v: 0.5 }, { beat: L, v: 1, curve: 'ease' }]);
  lane(l, 'out.eqLow', [{ beat: 0, v: 0 }, { beat: C - 0.1, v: 0 }, { beat: C, v: -1, curve: 'step' }]);
  lane(l, 'out.eqMid', [{ beat: 0, v: 0 }, { beat: C, v: 0 }, { beat: C + ride, v: -0.4, curve: 'ease' }]);
  lane(l, 'in.eqHigh', [{ beat: 0, v: -0.3 }, { beat: C, v: -0.3 }, { beat: C + ride, v: 0, curve: 'ease' }]);
  if (s.autoFx) lane(l, 'riser', [{ beat: 0, v: 0 }, { beat: C, v: 0.6 * s.intensity, curve: 'ease' }, { beat: C + 0.05, v: 0, curve: 'step' }]);
  return {
    technique: 'doubleDrop', name: 'Double Drop', outStart: outDrop - (C * 60) / p.outBpm, inStart: inDrop, entryBeat: C, pivotBeat: C, lengthBeats: L,
    tempo: tempoLocked(p, C + ride, L, s.autoTempo), lanes: l,
    events: [{ beat: C, role: 'in', kind: 'play', pos: inDrop }, { beat: L, role: 'out', kind: 'stop' }],
    echoBeats: 0.75, needsStems: [], overlap: [C, L], effectBeat: C,
    notes: [`both drops hit on the same downbeat (${fmtTime(outDrop)} and ${fmtTime(inDrop)}); the outgoing bass is removed so only one kick and bassline drive the floor, then the outgoing track fades after 8 bars`],
  };
}

/** Build tension, pull everything out for one beat (the fake-out), then land the incoming drop. */
function buildFakeOut(p: Pair, s: PlannerSettings, cut: number, inPos: number): Built {
  const B = p.B; const C = 4 * B; const l: Lanes = {}; const outStart = cut - (C * 60) / p.outBpm;
  lane(l, 'out.filter', [{ beat: 0, v: 0 }, { beat: C - 1, v: 0.55, curve: 'ease' }]);
  lane(l, 'out.fader', [{ beat: 0, v: 1 }, { beat: C - 1.02, v: 1 }, { beat: C - 1, v: 0, curve: 'step' }]);
  if (s.autoFx) lane(l, 'riser', [{ beat: 0, v: 0 }, { beat: C - 1.02, v: 0.8 * s.intensity, curve: 'ease' }, { beat: C - 1, v: 0, curve: 'step' }]);
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: C, v: 1, curve: 'step' }]);
  return {
    technique: 'fakeOut', name: 'Fake-Out Drop', outStart, inStart: inPos, entryBeat: C, pivotBeat: C, lengthBeats: C + 2 * B,
    tempo: tempoAtCut(p, C, s), lanes: l,
    events: [{ beat: C - 1, role: 'out', kind: 'stop' }, { beat: C, role: 'in', kind: 'play', pos: inPos }],
    echoBeats: 0.5, needsStems: [], overlap: [C, C], effectBeat: 0,
    notes: ['4-bar high-pass build, then one beat of total silence where the drop is expected, then the incoming drop lands on the downbeat'],
  };
}

/** Tease the incoming hook for 2 bars under the outgoing track, go back, then cut into that hook 8 bars later. */
function buildTease(p: Pair, s: PlannerSettings, cut: number, inHook: number): Built {
  const B = p.B; const T = 2 * B; const C = 8 * B; const l: Lanes = {}; const outStart = cut - (C * 60) / p.outBpm;
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: 0.25, v: 0.38, curve: 'ease' }, { beat: T - 0.5, v: 0.38 }, { beat: T, v: 0, curve: 'ease' }, { beat: C - 0.05, v: 0 }, { beat: C, v: 1, curve: 'step' }]);
  lane(l, 'in.eqLow', [{ beat: 0, v: -1 }, { beat: C - 0.05, v: -1 }, { beat: C, v: 0, curve: 'step' }]);
  lane(l, 'out.echoSend', [{ beat: 0, v: 0 }, { beat: C - 1, v: 0 }, { beat: C - 0.25, v: 0.7, curve: 'ease' }, { beat: C + 0.5, v: 0 }]);
  lane(l, 'out.echoFb', [{ beat: 0, v: 0.45 }, { beat: C, v: 0.55 }]);
  return {
    technique: 'tease', name: 'Tease → Echo Cut', outStart, inStart: inHook, entryBeat: 0, pivotBeat: C, lengthBeats: C + 2 * B,
    tempo: tempoAtCut(p, C, s), lanes: l,
    events: [{ beat: 0, role: 'in', kind: 'play', pos: inHook }, { beat: T, role: 'in', kind: 'stop' }, { beat: C, role: 'in', kind: 'play', pos: inHook }, { beat: C + 0.5, role: 'out', kind: 'stop' }],
    echoBeats: 0.75, needsStems: [], overlap: [0, T], effectBeat: 0,
    notes: [`teases 2 bars of the incoming hook (bass removed, low level), returns to the current song, then echoes out and drops that same hook at ${fmtTime(inHook)} 8 bars later`],
  };
}

/** Very different tempi: loop the outgoing bar while the tempo glides to the new BPM, then drop the incoming track. */
function buildTempoBridge(p: Pair, s: PlannerSettings, cut: number, inPos: number): Built {
  const B = p.B; const R = 4 * B; const C = R + B; const l: Lanes = {}; const outStart = cut - (C * 60) / p.outBpm;
  const src = outPosAt(p, outStart, 0);
  lane(l, 'out.filter', [{ beat: 0, v: 0 }, { beat: B, v: 0 }, { beat: C, v: 0.45, curve: 'ease' }]);
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: C, v: 1, curve: 'step' }]);
  if (s.autoFx) lane(l, 'out.reverbSend', [{ beat: 0, v: 0 }, { beat: C - 1, v: 0 }, { beat: C, v: 0.5, curve: 'ease' }, { beat: C + 0.25, v: 0 }]);
  return {
    technique: 'tempoBridge', name: 'Tempo Bridge', outStart, inStart: inPos, entryBeat: C, pivotBeat: C, lengthBeats: C + 2 * B,
    tempo: { start: p.master, end: p.inBpm, rampFrom: B, rampTo: C }, lanes: l,
    events: [{ beat: B, role: 'out', kind: 'loop', start: src, beats: B }, { beat: C, role: 'out', kind: 'loopOff' }, { beat: C, role: 'out', kind: 'stop' }, { beat: C, role: 'in', kind: 'play', pos: inPos }],
    echoBeats: 0.5, needsStems: [], overlap: [C, C], effectBeat: B,
    notes: [`loops one bar and glides ${p.master.toFixed(1)} → ${p.inBpm.toFixed(1)} BPM over 4 bars under a closing high-pass, so the incoming track starts at its own tempo with no jump`],
  };
}

function floorBeatIndex(arr: number[], t: number): number { let i = -1; for (let k = 0; k < arr.length && arr[k] <= t; k++) i = k; return i; }

/**
 * Wordplay hand-off. A plays up to the end of its hand-off word (optionally echoed); B enters on its last beat
 * before the matching line, so the landing word sits exactly where it does in B's own groove. B's bass waits
 * for the first downbeat after its line starts.
 */
function buildWordplay(p: Pair, s: PlannerSettings, link: WordLink, echo: boolean): Built | null {
  const { a, b } = p; const B = p.B;
  const handoff = link.out[link.out.length - 1];
  const lineStart = link.inn[0];
  const bi = floorBeatIndex(b.beats, lineStart.start - 0.02); if (bi < 0) return null;
  const bBeat = b.beats[bi];
  const leadBeats = ((lineStart.start - bBeat) * p.inBpm) / 60; // B's pickup before its first word, in beats
  // first Out beat where B's line would start after A's hand-off word has ended
  const aj = a.beats.findIndex((t) => t + (leadBeats * 60) / p.outBpm >= handoff.end + 0.06);
  if (aj < 0) return null;
  const cutT = a.beats[aj];
  const gapBeats = ((cutT - handoff.end) * p.outBpm) / 60 + leadBeats;
  if (gapBeats > 2.25) return null; // too long a hole: the ear no longer connects the words
  const C = 2 * B; const outStart = cutT - (C * 60) / p.outBpm;
  const handEndBeat = C - ((cutT - handoff.end) * p.outBpm) / 60;
  const stopBeat = Math.max(C, handEndBeat + 0.15);
  const l: Lanes = {};
  lane(l, 'xfade', [{ beat: 0, v: 0 }, { beat: C, v: 1, curve: 'step' }]);
  // Out's fader carries its last word to the end even if the crossfader already moved
  lane(l, 'out.fader', [{ beat: 0, v: 1 }, { beat: stopBeat - 0.05, v: 1 }, { beat: stopBeat, v: 0, curve: 'ease' }]);
  lane(l, 'out.eqLow', [{ beat: 0, v: 0 }, { beat: C - 0.1, v: 0 }, { beat: C, v: -1, curve: 'step' }]);
  const lineBeat = C + leadBeats;
  const bassBeat = Math.ceil((lineBeat + 0.01) / B) * B;
  lane(l, 'in.eqLow', [{ beat: 0, v: -1 }, { beat: bassBeat - 0.05, v: -1 }, { beat: bassBeat, v: 0, curve: 'step' }]);
  if (echo) {
    const hs = C - ((cutT - handoff.start) * p.outBpm) / 60;
    lane(l, 'out.echoSend', [{ beat: 0, v: 0 }, { beat: Math.max(0, hs - 0.05), v: 0 }, { beat: hs, v: 0.8, curve: 'step' }, { beat: stopBeat, v: 0.8 }, { beat: stopBeat + 0.25, v: 0 }]);
    lane(l, 'out.echoFb', [{ beat: 0, v: 0.5 }, { beat: stopBeat, v: 0.55 }]);
  }
  const say = (ws: { w: string }[]) => ws.map((w) => w.w.trim()).join(' ');
  const kindName = { phrase: 'phrase hand-off', exact: 'matching word', repeat: 'repeated word', theme: 'thematic link', response: 'call and response' }[link.kind];
  return {
    technique: 'wordplay', name: `Wordplay${echo ? ' + Echo' : ''}: “${handoff.w.trim()}” → “${link.landing.w.trim()}”`,
    outStart, inStart: bBeat, entryBeat: C, pivotBeat: C, lengthBeats: C + 2 * B,
    tempo: tempoAtCut(p, C, s), lanes: l,
    events: [{ beat: C, role: 'in', kind: 'play', pos: bBeat }, { beat: stopBeat, role: 'out', kind: 'stop' }],
    echoBeats: 0.5, needsStems: [], overlap: [C, stopBeat], effectBeat: echo ? C - 1 : C,
    link,
    notes: [
      `${kindName}: ${link.text} (transcription confidence ${Math.round(link.confidence * 100)}%)`,
      `A sings “${say(link.out)}” ending at ${fmtTime(handoff.end)}; B's line “${say(link.inn)}” (from ${fmtTime(lineStart.start)}) follows ${gapBeats.toFixed(2)} beats later on B's own groove`,
      `${echo ? 'the hand-off word is echoed; ' : ''}B enters on the beat before its line, bass held back until the next downbeat`,
    ],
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

function score(p: Pair, b: Built, input: PlanInput): { total: number; br: ScoreBreakdown; reasons: string[]; exception?: string } | null {
  const { a, b: bb } = p; const st = input.style; const s = input.settings;
  const overlapping = b.overlap[1] - b.overlap[0] > p.B;
  const reasons: string[] = [];
  const tm = tempoMatch(p.outBpm, bb.bpm ?? 120);
  const tRaw = tempoScore(p.master, p.inBpm, st.maxStretch);
  const tempo = overlapping || p.lockable || b.technique === 'tempoBridge' ? (b.technique === 'tempoBridge' ? 0.8 : tRaw) : 0.75 + 0.25 * tRaw;
  const pct = ((p.inBpm / p.master - 1) * 100);
  reasons.push(`${p.master.toFixed(1)} → ${(bb.bpm ?? 0).toFixed(1)} BPM${tm.mult !== 1 ? ` (${tm.mult === 2 ? 'double' : 'half'}-time)` : ''}: ${b.technique === 'tempoBridge' ? 'tempo glides across a looped bar' : p.lockable && (overlapping || s.autoTempo) ? `phase-locked, ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}% tempo glide` : 'tempo jump on the cut'}`);

  const h = harmonicScore(a.key?.camelot, bb.key?.camelot);
  const harmonic = overlapping ? h : 0.6 + 0.4 * h;
  reasons.push(`${a.key?.camelot ?? '?'} → ${bb.key?.camelot ?? '?'}: ${keyRelation(a.key?.camelot, bb.key?.camelot)}${overlapping ? '' : ' (no overlap, so key matters less)'}`);
  if (b.technique === 'doubleDrop' && h < 0.6) return null; // two drops at once in clashing keys

  const pivotOutT = b.outStart + (b.pivotBeat * 60) / p.outBpm;
  const inPivot = b.inStart + ((b.pivotBeat - b.entryBeat) * 60) / p.inBpm;
  const energy = clamp(1 - Math.abs(a.energy - bb.energy) / 6);
  const want = s.energyDirection;
  const delta = clamp((bb.energy - a.energy) / 3, -1, 1);
  const direction = clamp(1 - Math.abs(delta - want) / 1.5);
  reasons.push(`energy ${a.energy.toFixed(1)} → ${bb.energy.toFixed(1)} (${delta > 0.15 ? 'lifts' : delta < -0.15 ? 'drops' : 'holds'} the floor${want > 0.2 ? '; style wants it rising' : want < -0.2 ? '; style wants it easing' : ''})`);

  // wordplay cuts on a sung line, not a phrase boundary: judge how B's line sits on B's own grid instead
  const phrase = b.link ? 0.7 + 0.3 * Math.max(phraseStrength(bb, b.inStart), bb.downbeats.some((d) => Math.abs(d - b.inStart) < 0.03) ? 1 : 0.5)
    : Math.sqrt(phraseStrength(a, pivotOutT) * Math.max(0.3, phraseStrength(bb, inPivot)));
  reasons.push(`pivot on ${phraseStrength(a, pivotOutT) >= 1 ? 'an 8-bar phrase boundary' : phraseStrength(a, pivotOutT) >= 0.7 ? 'a 4-bar boundary' : 'a downbeat'} at ${fmtTime(pivotOutT)}`);

  /* ---- WHEN: protected moments and play time ---- */
  const exitBeat = b.technique === 'doubleDrop' || overlapping ? Math.max(b.pivotBeat, b.overlap[1] - 4 * p.B) : b.pivotBeat;
  const exitT = b.outStart + (exitBeat * 60) / p.outBpm;
  const effectT = b.outStart + ((b.effectBeat ?? 0) * 60) / p.outBpm;
  const j = judgeExit(a, p.mA, exitT, { effectFrom: effectT, usesBuild: b.usesBuild, words: input.lyrics?.out?.words });
  let exception: string | undefined;
  let timingCost = j.cost;
  // replacing A's own drop with B's (build-to-drop, fake-out) is only worth it if B's drop hits harder
  const aDropAtExit = a.drops.find((d) => Math.abs(d - exitT) < (60 / p.outBpm) * p.B * 1.05);
  if (aDropAtExit != null && ['buildDrop', 'fakeOut', 'loopRoll', 'creative'].includes(b.technique)) {
    const sa = dropStrength(a, aDropAtExit); const sb = bb.drops.some((d) => Math.abs(d - inPivot) < 0.2) ? dropStrength(bb, inPivot) : 0;
    if (sb >= sa * 0.9 && sb > 0.25) { exception = `uses A's build to launch B's drop: B's drop hits ${sb >= sa ? 'harder' : 'about as hard'} (${sb.toFixed(2)} vs ${sa.toFixed(2)})`; timingCost = Math.max(0, timingCost - 0.5); }
    else { timingCost += 0.5; reasons.push(`A's own drop at ${fmtTime(aDropAtExit)} is stronger than what replaces it`); }
  }
  // a strong lyrical hand-off at the end of a sung line may end a chorus early, but only on (about) its last line
  if (b.link && j.hard && b.link.quality >= 0.8 && (j.wordsLeft ?? 99) <= 7) { exception = `deliberate lyrical hand-off at the end of a sung line (${j.notes[0] ?? 'inside a protected section'})`; timingCost *= 0.5; }
  if (j.hard && !exception) return null;
  const timing = clamp(1 - 0.8 * timingCost + 0.3 * j.completion);
  for (const n of j.notes.slice(0, 2)) reasons.push(n);
  if (exception) reasons.push(exception);
  const pt = playtime(a, p.mA, exitT, s.mixLength ?? 'adaptive', p.playedFrom);
  if (pt.score <= 0) return null;
  reasons.push(...pt.notes.slice(0, 2));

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
  } else if (b.technique !== 'wordplay') {
    const cutT = b.outStart + (b.entryBeat * 60) / p.outBpm;
    const across = barValue(a, a.vocal_curve, cutT - 0.3) * barValue(a, a.vocal_curve, cutT + 0.3);
    vocal = 1 - across * s.vocalAvoid * 0.8;
    // with lyrics we know exactly whether a word is being cut
    const words = input.lyrics?.out?.words;
    if (words?.length) {
      const stopEv = b.events.find((e) => e.role === 'out' && (e.kind === 'stop' || e.kind === 'spin'));
      const stopT = b.outStart + (((stopEv?.beat ?? b.entryBeat)) * 60) / p.outBpm;
      const clipped = words.find((w) => w.start < stopT - 0.05 && w.end > stopT + 0.05 && w.p > 0.5);
      if (clipped) { vocal = Math.min(vocal, 0.35); reasons.push(`cuts the word “${clipped.w.trim()}” in half`); }
      else vocal = Math.max(vocal, 0.85);
    } else if (across > 0.3) reasons.push('cuts while a vocal line is still running');
  }

  const genre = genreScore(a.genre, bb.genre, st.genreMix);
  const preference = st.weights[b.technique as keyof StyleProfile['weights']] ?? 0.4;
  let drop = 0;
  if (bb.drops.some((d) => Math.abs(d - inPivot) < 0.1)) { drop = s.dropPriority; reasons.push(`lands on the incoming drop at ${fmtTime(inPivot)}`); }
  // where the next track arrives: on its chorus/drop > at a section start > on a phrase inside a section
  const inSec = bb.sections.find((x) => Math.abs(x.start - inPivot) < 0.15);
  const arrival = b.link ? 0.8 : inSec ? (['chorus', 'drop'].includes(inSec.label) ? 1 : 0.6) : 0.3;
  if (inSec && inSec.label === 'chorus' && !drop) reasons.push(`arrives right on the incoming chorus at ${fmtTime(inPivot)}`);

  // variety across the set: don't keep doing the same thing
  const recent = input.recent ?? [];
  let variety = 0;
  if (recent.length && recent[recent.length - 1] === b.technique) variety += 0.07;
  variety += 0.025 * recent.slice(-4).filter((t) => t === b.technique).length;
  if ((b.technique === 'echoOut' || b.name.includes('Backspin')) && recent.slice(-3).some((t) => t === 'echoOut' || t === 'quickCut')) variety += 0.02;
  if (variety > 0.05) reasons.push(`${TECHNIQUE_LABEL[b.technique]} was used recently, so it is ranked lower for variety`);
  // more effects is not better: penalise stacking
  const fx = (['out.echoSend', 'out.reverbSend', 'riser', 'out.filter', 'in.filter'] as LaneKey[]).filter((k) => b.lanes[k]).length + (b.events.some((e) => e.kind === 'loop') ? 1 : 0) + (b.events.some((e) => e.kind === 'spin') ? 1 : 0);
  const fxPenalty = Math.max(0, fx - 3) * 0.03;
  const learned = clamp(input.feedback?.[b.variant ? `creative:${b.variant}` : b.technique] ?? input.feedback?.[b.technique] ?? 0, -1, 1);
  if (Math.abs(learned) > 0.15) reasons.push(`your ratings ${learned > 0 ? 'favour' : 'disfavour'} ${TECHNIQUE_LABEL[b.technique]}`);
  const wq = b.link ? b.link.quality : undefined;

  const br: ScoreBreakdown = { tempo, harmonic, energy, phrase, vocal, genre, window: pt.score, direction, preference, timing, playtime: pt.score, wordplay: wq };
  const hw = 0.06 + 0.1 * s.harmonic;
  const total = tempo * 0.12 + harmonic * hw + energy * 0.05 + phrase * 0.1 + vocal * 0.11 + genre * 0.04 + pt.score * 0.1 + timing * 0.17
    + direction * 0.06 + preference * 0.14 + drop * 0.06 + arrival * 0.04 + (wq ?? 0) * 0.16 - variety - fxPenalty + 0.06 * learned;
  return { total, br, reasons, exception };
}

/** Human-readable steps derived from what the plan will actually do. */
export function planSteps(plan: TransitionPlan): string[] {
  const bars = (beat: number) => { const b = beat / plan.beatsPerBar; return Number.isInteger(b) ? `bar ${b + 1}` : `bar ${Math.floor(b) + 1} beat ${Math.round((b % 1) * plan.beatsPerBar) + 1}`; };
  const outAt = (beat: number) => fmtTime(plan.outStart + (beat * 60) / plan.outBpm);
  const items: { beat: number; text: string }[] = [];
  for (const e of plan.events) {
    if (e.kind === 'play' && e.role === 'in') items.push({ beat: e.beat, text: `start the next track at ${fmtTime(e.pos)} of it` });
    if (e.kind === 'stop' && e.role === 'in') items.push({ beat: e.beat, text: 'stop the next track again (end of tease)' });
    if (e.kind === 'stop' && e.role === 'out') items.push({ beat: e.beat, text: `stop the current track (${outAt(e.beat)})` });
    if (e.kind === 'loop') items.push({ beat: e.beat, text: `loop ${e.beats === 0.5 ? '½' : e.beats} beat${e.beats === 1 ? '' : 's'} of the current track` });
    if (e.kind === 'loopOff') items.push({ beat: e.beat, text: 'release the loop' });
    if (e.kind === 'spin') items.push({ beat: e.beat, text: `${e.spin} the current record over ${e.beats} beat${e.beats === 1 ? '' : 's'}` });
  }
  const L = plan.lanes;
  const firstAbove = (k: LaneKey, thr: number) => L[k]?.find((p) => p.v > thr);
  const firstBelow = (k: LaneKey, thr: number) => L[k]?.find((p) => p.v < thr);
  const e = firstAbove('out.echoSend', 0.3); if (e) items.push({ beat: e.beat, text: `tempo-synced echo throw on the current track (${plan.echoBeats === 0.75 ? 'dotted ⅛' : plan.echoBeats === 0.5 ? '⅛' : `${plan.echoBeats} beat`})` });
  const r = firstAbove('out.reverbSend', 0.3); if (r) items.push({ beat: r.beat, text: 'reverb throw on the current track' });
  const f = firstAbove('out.filter', 0.2); if (f) items.push({ beat: Math.max(0, (L['out.filter']?.[1]?.beat ?? 0)), text: 'sweep a high-pass filter up on the current track' });
  const ri = firstAbove('riser', 0.1); if (ri) items.push({ beat: L.riser?.[0]?.beat ?? 0, text: 'bring up the noise riser' });
  const ok = firstBelow('out.eqLow', -0.5); if (ok) items.push({ beat: ok.beat, text: 'remove the current track\'s bass' });
  const ik = L['in.eqLow']; if (ik && ik[0]?.v < -0.5) { const back = ik.find((p) => p.v > -0.1); items.push({ beat: ik[0].beat, text: 'next track starts with its bass removed' }); if (back) items.push({ beat: back.beat, text: 'bring in the next track\'s full bass' }); }
  const of = L['out.fader']?.find((p, i, arr) => i > 0 && p.v < 0.1 && arr[i - 1].v > 0.9); if (of) items.push({ beat: of.beat, text: plan.technique === 'fakeOut' ? 'pull everything out for one beat (fake-out)' : 'close the current channel fader' });
  const x = L.xfade ?? [];
  for (let i = 1; i < x.length; i++) {
    if (x[i].curve === 'step' && x[i].v >= 0.99 && x[i - 1].v < 0.99) items.push({ beat: x[i].beat, text: 'cut the crossfader to the next track' });
    else if (x[i].v >= 0.99 && x[i - 1].v < 0.99) items.push({ beat: x[i - 1].beat, text: `fade across to the next track over ${Math.round((x[i].beat - x[i - 1].beat) / plan.beatsPerBar)} bars` });
  }
  return items.sort((a1, b1) => a1.beat - b1.beat).filter((it, i, arr) => arr.findIndex((y) => y.text === it.text) === i).map((it) => `${bars(it.beat)} (${outAt(it.beat)}): ${it.text}`);
}

/* ------------------------------------------------------------------ public API */

let planCounter = 0;

function finalize(p: Pair, b: Built, sc: NonNullable<ReturnType<typeof score>>, input: PlanInput): TransitionPlan {
  const plan: TransitionPlan = {
    id: `plan-${Date.now().toString(36)}-${(planCounter++).toString(36)}`,
    technique: b.technique, variant: b.variant, name: b.name,
    summary: b.notes.join('. '), reasons: [...b.notes, ...sc.reasons],
    score: Math.round(sc.total * 1000) / 10, breakdown: sc.br,
    outId: p.out.id, inId: p.inn.id, outBpm: p.outBpm, inBpm: p.inBpm,
    outStart: b.outStart, inStart: b.inStart, entryBeat: b.entryBeat, pivotBeat: b.pivotBeat, lengthBeats: b.lengthBeats,
    beatsPerBar: p.B, tempo: b.tempo, lanes: b.lanes, events: b.events, echoBeats: b.echoBeats, needsStems: b.needsStems,
    creativity: input.settings.creativity,
    exception: sc.exception,
    link: b.link ? { kind: b.link.kind, outWords: b.link.out, inWords: b.link.inn, confidence: b.link.confidence, text: b.link.text } : undefined,
  };
  plan.steps = planSteps(plan);
  return plan;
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

export const ALL_TECHNIQUES: Technique[] = ['blend', 'bassSwap', 'echoOut', 'buildDrop', 'quickCut', 'mashup', 'loopRoll', 'creative', 'doubleDrop', 'fakeOut', 'tease', 'tempoBridge', 'wordplay'];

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
  const p: Pair = { a, b, out, inn, outBpm, master, inBpm, inMult: tm.mult, lockable, B: a.time_signature || 4, earliest, mA: protectedMoments(a), mB: protectedMoments(b), playedFrom: input.playedFrom ?? 0 };
  const allowed = new Set<Technique>(s.allowed ?? ALL_TECHNIQUES);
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
      for (const imp of impacts.slice(0, 2)) { const x = buildDrop(p, s, bd.drop, imp.t, Math.max(4, Math.min(16, barsLen)), s.intensity > 0.5 && s.autoFx); x.usesBuild = true; add(x); }
    }
    if (!realBuilds.length) for (const c of cuts.slice(0, 2)) add(buildDrop(p, s, c, impacts[0].t, 8, s.intensity > 0.5 && s.autoFx));
  }
  if (allowed.has('creative')) {
    for (let k = 0; k < 3; k++) add(buildCreative(p, s, r, { start: blendStarts(p, 16, earliest)[0] ?? null, cut: cuts[k % Math.max(1, cuts.length)] ?? null, inIntro, inImpact: impacts[0].t, inVocal: vocalPhrase, stems }));
  }

  const dropImpacts = impacts.filter((x) => b.drops.some((d) => Math.abs(d - x.t) < 0.05));
  if (allowed.has('fakeOut') && s.autoFx && dropImpacts.length) for (const c of cuts.slice(0, 2)) add(buildFakeOut(p, s, c, dropImpacts[0].t));
  if (allowed.has('doubleDrop') && lockable && b.drops.length) {
    for (const d of a.drops.filter((x) => x > earliest + (8 * p.B * 60) / outBpm).slice(0, 2)) add(buildDoubleDrop(p, s, d, b.drops[0]));
  }
  if (allowed.has('tease') && lockable) {
    const hook = b.sections.find((x) => (x.label === 'chorus' || x.label === 'drop') && x.start > 4)?.start ?? b.drops[0];
    if (hook != null) for (const c of cuts.slice(0, 2)) add(buildTease(p, s, c, hook));
  }
  if (allowed.has('tempoBridge') && !lockable && tm.delta <= 0.25) for (const c of cuts.slice(0, 2)) for (const imp of impacts.slice(0, 2)) add(buildTempoBridge(p, s, c, imp.t));
  // wordplay: only from real transcribed words
  const wmode = s.wordplay ?? 'creative';
  if (allowed.has('wordplay') && wmode !== 'off' && input.lyrics?.out?.words?.length && input.lyrics?.in?.words?.length) {
    const links = findLinks(input.lyrics.out, input.lyrics.in, wmode, { earliestA: Math.max(earliest + (2 * p.B * 60) / outBpm, p.playedFrom + 20), durA: a.duration, durB: b.duration });
    for (const l of links.slice(0, 8)) { add(buildWordplay(p, s, l, false)); if (s.autoFx) add(buildWordplay(p, s, l, true)); }
  }

  if (!built.length) return [fallbackPlan(out, inn, earliest)];
  const scored = built.flatMap((x) => { const sc = score(p, x, input); return sc ? [finalize(p, x, sc, input)] : []; });
  if (!scored.length) return [fallbackPlan(out, inn, earliest)];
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
