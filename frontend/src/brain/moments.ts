/**
 * Timing intelligence: WHEN to leave a song.
 *
 * From the analysis (sections, repeats, drops, builds, per-bar energy and vocal curves, and word
 * timestamps when lyrics exist) this finds the moments a crowd wants to hear in full: drops,
 * repeated choruses, build-ups heading for a drop, vocal hooks and peak-energy runs. The planner
 * asks two questions for every candidate exit time:
 *   judgeExit  - does leaving here ruin (or skip) a moment, or does it let one finish?
 *   playtime   - has this song had enough of its best parts, given the mix-length preference?
 * Both return evidence strings that end up in the transition explanation.
 */
import { barMean, fmtTime, floorIndex } from './music';
import type { Analysis, MixLength, Section, Word } from './types';

export type MomentKind = 'drop' | 'chorus' | 'build' | 'hook' | 'peak' | 'verse';
export interface Moment { kind: MomentKind; start: number; end: number; weight: number; label: string; }

const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const barLen = (a: Analysis) => (a.bpm ? (60 / a.bpm) * (a.time_signature || 4) : 2);

/** Finer section labels derived from the analysis: pre-chorus, bridge and instrumental passages. */
export function refineSections(a: Analysis): Section[] {
  const s = a.sections.map((x) => ({ ...x }));
  for (let i = 0; i < s.length; i++) {
    const x = s[i]; const next = s[i + 1]; const prev = s[i - 1];
    const vocal = barMean(a, a.vocal_curve, x.start, x.end);
    if (x.label === 'verse' && next && ['chorus', 'drop'].includes(next.label) && x.end - x.start <= 9 * barLen(a) && next.energy > x.energy) x.label = 'prechorus';
    else if (x.label === 'verse' && (x.repeats ?? 1) === 1 && prev && next && x.start > a.duration * 0.55 && s.slice(0, i).some((y) => y.label === 'chorus')) x.label = 'bridge';
    if (['verse', 'breakdown', 'intro', 'outro'].includes(x.label) && a.vocal_curve.length && vocal < 0.22) (x as Section & { instrumental?: boolean }).instrumental = true;
  }
  return s;
}

/** Vocal entrances and endings from the per-bar vocal curve (bar-level; word timestamps refine this). */
export function vocalEdges(a: Analysis): { entrances: number[]; endings: number[] } {
  const v = a.vocal_curve; const d = a.downbeats; const entrances: number[] = []; const endings: number[] = [];
  for (let i = 1; i < Math.min(v.length, d.length); i++) {
    if (v[i - 1] < 0.35 && v[i] >= 0.5) entrances.push(d[i]);
    if (v[i - 1] >= 0.5 && v[i] < 0.35) endings.push(d[i]);
  }
  return { entrances, endings };
}

/** The moments worth protecting, strongest first. */
export function protectedMoments(a: Analysis): Moment[] {
  const out: Moment[] = []; const bar = barLen(a);
  const secs = refineSections(a);
  for (const d of a.drops) {
    const sec = secs.find((x) => d >= x.start - 0.05 && d < x.end);
    const end = Math.min(sec ? sec.end : d + 8 * bar, d + 16 * bar);
    out.push({ kind: 'drop', start: d, end: Math.max(end, d + 4 * bar), weight: 1, label: `drop at ${fmtTime(d)}` });
  }
  for (const b of a.builds) out.push({ kind: 'build', start: b.start, end: b.drop, weight: 0.85, label: `build-up into the drop at ${fmtTime(b.drop)}` });
  for (const x of secs) {
    if (x.label === 'chorus') {
      const reps = x.repeats ?? 1;
      out.push({ kind: 'chorus', start: x.start, end: x.end, weight: clamp(0.65 + 0.12 * (reps - 1), 0.65, 0.95), label: `chorus at ${fmtTime(x.start)}${reps > 1 ? ` (heard ${reps}×, a hook)` : ''}` });
    } else if ((x.repeats ?? 1) >= 3 && barMean(a, a.vocal_curve, x.start, x.end) > 0.5 && x.label !== 'outro' && x.label !== 'intro') {
      out.push({ kind: 'hook', start: x.start, end: x.end, weight: 0.75, label: `repeated vocal hook at ${fmtTime(x.start)}` });
    } else if (x.label === 'verse' && barMean(a, a.vocal_curve, x.start, x.end) > 0.6) {
      out.push({ kind: 'verse', start: x.start, end: x.end, weight: 0.4, label: `vocal verse at ${fmtTime(x.start)}` });
    }
  }
  // peak-energy runs (top 15% of bars, at least 4 bars) not already covered
  const e = a.energy_curve; const d = a.downbeats;
  if (e.length > 8 && d.length) {
    const thr = [...e].sort((x, y) => x - y)[Math.floor(e.length * 0.85)];
    let i = 0;
    while (i < Math.min(e.length, d.length)) {
      if (e[i] < thr) { i++; continue; }
      let j = i; while (j < Math.min(e.length, d.length) && e[j] >= thr * 0.97) j++;
      const st = d[i]; const en = d[Math.min(j, d.length - 1)];
      if (j - i >= 4 && !out.some((m) => st < m.end && en > m.start && m.weight >= 0.65)) out.push({ kind: 'peak', start: st, end: en, weight: 0.6, label: `peak-energy run at ${fmtTime(st)}` });
      i = j;
    }
  }
  return out.sort((x, y) => x.start - y.start);
}

export interface ExitVerdict {
  /** 0 = ruins nothing, 1 = destroys a major moment */
  cost: number;
  /** 0..1 reward for leaving right as a moment completes */
  completion: number;
  /** violates a hard rule (cutting a protected moment early) */
  hard: boolean;
  notes: string[];
  /** transcribed words still to come in the moment that would be interrupted (lyrics only) */
  wordsLeft?: number;
}

/**
 * Judge leaving song A at time `t` (when A stops being the main thing heard).
 * `effectFrom` is when the transition first alters A (filters, loops); moments interrupted there count too.
 * `usesBuild` exempts A's own build when the technique deliberately uses it to introduce the next drop.
 */
export function judgeExit(a: Analysis, moments: Moment[], t: number, opts: { effectFrom?: number; usesBuild?: boolean; lookahead?: number; words?: Word[] } = {}): ExitVerdict {
  const notes: string[] = []; let cost = 0; let completion = 0; let hard = false; let wordsLeft: number | undefined;
  const bar = barLen(a); const look = opts.lookahead ?? 8 * bar;
  const from = Math.min(opts.effectFrom ?? t, t);
  for (const m of moments) {
    const len = Math.max(0.1, m.end - m.start);
    if (opts.usesBuild && (m.kind === 'build' || m.kind === 'drop') && Math.abs((m.kind === 'build' ? m.end : m.start) - t) < bar) continue;
    // interrupted: we leave (or start messing with A) while the moment is playing
    const cutAt = t > m.start + 0.05 && t < m.end - 0.25 * bar ? t : from > m.start + 0.05 && from < m.end - 0.25 * bar ? from : null;
    if (cutAt != null) {
      let done = clamp((cutAt - m.start) / len);
      // with lyrics: once the last line of a chorus/hook has been sung, the rest is its instrumental tail
      const ws = opts.words;
      if (ws?.length && (m.kind === 'chorus' || m.kind === 'hook' || m.kind === 'verse')) {
        const sungBefore = ws.some((w) => w.start >= m.start && w.end <= cutAt + 0.05 && w.p > 0.5);
        const sungAfter = ws.some((w) => w.start > cutAt + 0.05 && w.start < m.end && w.p > 0.5);
        if (sungBefore && !sungAfter) { done = Math.max(done, 0.85); notes.push(`the ${m.label} has sung its last line`); }
      }
      if (done >= 0.9) { completion = Math.max(completion, m.weight * 0.9); notes.push(`leaves on the last beats of the ${m.label}`); continue; }
      const c = m.weight * (1 - done);
      cost += c;
      if (m.weight >= 0.65 && done < 0.5) { hard = true; if (opts.words?.length) wordsLeft = Math.max(wordsLeft ?? 0, opts.words.filter((w) => w.start > cutAt + 0.05 && w.start < m.end && w.p > 0.5).length); }
      notes.push(`would cut the ${m.label} ${done < 0.15 ? 'just as it starts' : `${Math.round(done * 100)}% through`}`);
      continue;
    }
    // skipped: the moment is about to start (A is heading somewhere good) and we leave right before it
    if (m.start >= t - 0.05 && m.start - t < look && m.weight >= 0.65 && m.kind !== 'verse') {
      const near = 1 - (m.start - t) / look;
      cost += m.weight * 0.7 * near;
      notes.push(m.start - t < 4 ? `leaves just before the ${m.label}` : `leaves ${Math.round(m.start - t)}s before the ${m.label}`);
    }
    // completed: we leave within a bar after the moment ends
    if (Math.abs(t - m.end) <= bar * 1.05 && m.weight >= 0.6) {
      completion = Math.max(completion, m.weight);
      notes.push(`lets the ${m.label} finish`);
    }
  }
  return { cost: clamp(cost, 0, 1.5), completion, hard, notes, wordsLeft };
}

export interface PlaytimeVerdict { score: number; notes: string[]; }

const MIN_PLAY = 30; // seconds: never leave a song almost immediately (unless it is very short)

/**
 * How satisfying is it to leave song A at time `t`, given what has been heard?
 * Quick: one hook or drop is enough. Balanced: the main hook twice or most of the song.
 * Full: nearly everything. Adaptive: decides from recognisability, repetition and energy trend.
 */
export function playtime(a: Analysis, moments: Moment[], t: number, mode: MixLength, from = 0): PlaytimeVerdict {
  const notes: string[] = [];
  const big = moments.filter((m) => m.kind === 'drop' || m.kind === 'chorus' || m.kind === 'hook');
  const heard = big.filter((m) => m.end <= t + 0.5 && m.end > from);
  const ahead = big.filter((m) => m.start >= t - 0.5);
  const frac = t / a.duration;
  const played = t - from;
  if (played < Math.min(MIN_PLAY, a.duration * 0.25)) return { score: 0, notes: [`only ${Math.round(played)}s of this song would play`] };

  // repetition: are the moments still ahead just repeats of sections already heard?
  const heardClusters = new Set(a.sections.filter((s) => s.end <= t + 0.5).map((s) => s.cluster));
  const restSecs = a.sections.filter((s) => s.start >= t - 0.5 && s.label !== 'outro');
  const restNew = restSecs.filter((s) => !heardClusters.has(s.cluster)).length;
  const repetitive = restSecs.length > 0 && restNew === 0;
  // energy trend: the next 16 bars compared with the last 16
  const bar = barLen(a);
  const eNext = barMean(a, a.energy_curve, t, t + 16 * bar); const ePrev = barMean(a, a.energy_curve, t - 16 * bar, t);
  const rising = eNext > ePrev * 1.12; const falling = eNext < ePrev * 0.85;
  const recognisable = Math.max(1, ...a.sections.filter((s) => s.label === 'chorus' || s.label === 'drop').map((s) => s.repeats ?? 1));

  let want: { hooks: number; lo: number; hi: number };
  if (mode === 'quick') want = { hooks: 1, lo: 0.3, hi: 0.6 };
  else if (mode === 'full') want = { hooks: Math.max(2, big.length - 1), lo: 0.7, hi: 0.97 };
  else if (mode === 'balanced') want = { hooks: Math.min(2, Math.max(1, big.length)), lo: 0.5, hi: 0.85 };
  else {
    // adaptive: very recognisable songs earn more time; repetitive or fading songs can go sooner
    const hooks = recognisable >= 3 ? Math.min(2, big.length) : 1;
    want = { hooks: Math.max(1, Math.min(hooks, big.length)), lo: recognisable >= 3 ? 0.5 : 0.35, hi: 0.92 };
  }

  let score = 0.35;
  const hooksDone = heard.length;
  if (big.length === 0) score = clamp(0.4 + 0.6 * clamp((frac - 0.35) / 0.4));
  else score = clamp(0.25 + 0.6 * Math.min(1, hooksDone / want.hooks));
  if (hooksDone >= want.hooks) notes.push(`${hooksDone} of the song's ${big.length} big moments heard`);
  else notes.push(`only ${hooksDone} of ${want.hooks} wanted hooks heard so far`);
  // position preference (soft)
  if (frac < want.lo) score *= 0.75 + 0.25 * (frac / want.lo);
  if (frac > want.hi) score *= 0.9;
  if (mode === 'adaptive' || mode === 'balanced') {
    if (repetitive && hooksDone >= 1) { score = Math.min(1, score + 0.15); notes.push('the rest of the song repeats sections already heard'); }
    if (falling && hooksDone >= 1) { score = Math.min(1, score + 0.1); notes.push('energy is falling here'); }
    if (rising && ahead.length) { score *= 0.8; notes.push('energy is still rising'); }
  }
  return { score: clamp(score), notes };
}

/** Bar index helper exposed for tests. */
export const barIndexAt = (a: Analysis, t: number) => floorIndex(a.downbeats, t);
