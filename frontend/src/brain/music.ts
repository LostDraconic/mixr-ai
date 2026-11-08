/** Music-theory and grid helpers shared by the planner, setlist generator and UI. */
import type { Analysis, TempoMap } from './types';

export function parseCamelot(c: string | undefined | null): { n: number; l: 'A' | 'B' } | null {
  if (!c) return null;
  const m = /^(\d{1,2})([AB])$/i.exec(c.trim());
  if (!m) return null;
  return { n: Number(m[1]), l: m[2].toUpperCase() as 'A' | 'B' };
}

/** Harmonic compatibility on the Camelot wheel, 0..1. */
export function harmonicScore(a: string | null | undefined, b: string | null | undefined): number {
  const x = parseCamelot(a); const y = parseCamelot(b);
  if (!x || !y) return 0.55; // unknown: neutral
  const d = Math.min((x.n - y.n + 12) % 12, (y.n - x.n + 12) % 12);
  if (d === 0 && x.l === y.l) return 1;
  if (d === 0) return 0.88; // relative major/minor
  if (d === 1 && x.l === y.l) return 0.9; // adjacent: perfect fifth
  if (d === 2 && x.l === y.l) return 0.62; // energy boost (+2 = whole tone)
  if (d === 1) return 0.55; // diagonal
  if (d === 7 && x.l === y.l) return 0.55; // +1 semitone "energy boost" (7 steps on the wheel)
  if (d === 3) return 0.35;
  return Math.max(0.05, 0.3 - 0.04 * d);
}

export function keyRelation(a?: string | null, b?: string | null): string {
  const s = harmonicScore(a, b);
  if (s >= 1) return 'same key';
  if (s >= 0.88) return 'harmonically adjacent';
  if (s >= 0.6) return 'energy-boost key change';
  if (s >= 0.5) return 'related key';
  return 'key clash';
}

/** Ratio between two tempi allowing half/double time. Returns the factor to apply to b to match a. */
export function tempoMatch(a: number, b: number): { ratio: number; delta: number; mult: number } {
  let best = { ratio: a / b, delta: Math.abs(a / b - 1), mult: 1 };
  for (const mult of [0.5, 2]) {
    const r = a / (b * mult);
    if (Math.abs(r - 1) < best.delta) best = { ratio: r, delta: Math.abs(r - 1), mult };
  }
  return best;
}

export function tempoScore(a: number, b: number, maxStretch: number): number {
  const { delta, mult } = tempoMatch(a, b);
  const penalty = mult === 1 ? 0 : 0.12;
  if (delta <= 0.005) return 1 - penalty;
  if (delta <= maxStretch) return 1 - penalty - 0.5 * (delta / maxStretch);
  return Math.max(0, 0.35 - (delta - maxStretch) * 3);
}

/** Index of the last element <= t. */
export function floorIndex(arr: number[], t: number): number {
  let lo = 0; let hi = arr.length - 1; let ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (arr[mid] <= t + 1e-6) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}

export function nearestIndex(arr: number[], t: number): number {
  const i = floorIndex(arr, t);
  if (i < 0) return 0;
  if (i + 1 < arr.length && Math.abs(arr[i + 1] - t) < Math.abs(arr[i] - t)) return i + 1;
  return i;
}

/** Local tempo around a time: a least-squares fit over nearby beats. Handles tracks without a constant grid. */
export function localBpm(a: Analysis, t: number, spanBeats = 32): number {
  const beats = a.beats;
  if (!a.bpm) return 120;
  if (a.tempo_stable !== false || beats.length < 8) return a.bpm;
  const i = nearestIndex(beats, t);
  const lo = Math.max(0, i - spanBeats / 2); const hi = Math.min(beats.length, lo + spanBeats);
  const xs: number[] = []; const ys: number[] = [];
  for (let k = lo; k < hi; k++) { xs.push(k); ys.push(beats[k]); }
  const n = xs.length; const mx = xs.reduce((s, x) => s + x, 0) / n; const my = ys.reduce((s, y) => s + y, 0) / n;
  let num = 0; let den = 0;
  for (let k = 0; k < n; k++) { num += (xs[k] - mx) * (ys[k] - my); den += (xs[k] - mx) ** 2; }
  const slope = num / (den || 1);
  return slope > 0 ? 60 / slope : a.bpm;
}

/** Value of a per-bar curve at a time. */
export function barValue(a: Analysis, curve: number[] | undefined, t: number): number {
  if (!curve || !curve.length || !a.downbeats.length) return 0;
  const i = Math.max(0, Math.min(curve.length - 1, floorIndex(a.downbeats, t)));
  return curve[i];
}

/** Mean of a per-bar curve between two times. */
export function barMean(a: Analysis, curve: number[] | undefined, t0: number, t1: number): number {
  if (!curve || !curve.length || !a.downbeats.length) return 0;
  const i0 = Math.max(0, floorIndex(a.downbeats, t0)); const i1 = Math.max(i0 + 1, floorIndex(a.downbeats, t1));
  let s = 0; let n = 0;
  for (let i = i0; i < Math.min(i1, curve.length); i++) { s += curve[i]; n++; }
  return n ? s / n : curve[Math.min(i0, curve.length - 1)];
}

export function sectionAt(a: Analysis, t: number) { return a.sections.find((s) => t >= s.start - 1e-3 && t < s.end - 1e-3) ?? null; }

/** True if `t` is a phrase boundary (8-bar), or a 4-bar boundary (weaker). */
export function phraseStrength(a: Analysis, t: number): number {
  if (a.phrases.some((p) => Math.abs(p - t) < 0.03)) return 1;
  if (a.sections.some((s) => Math.abs(s.start - t) < 0.03)) return 0.95;
  const i = nearestIndex(a.downbeats, t);
  if (Math.abs(a.downbeats[i] - t) > 0.03) return 0.2;
  const off = (a.phrase_offset ?? 0);
  return (i - off) % 4 === 0 ? 0.7 : 0.4;
}

/* ---------------- master tempo map: beats <-> seconds ---------------- */

/** Seconds from beat 0 to beat b, for a tempo map with a linear (in time) ramp between rampFrom and rampTo. */
export function beatToSec(tm: TempoMap, b: number): number {
  const s = (bpm: number, beats: number) => (beats * 60) / bpm;
  if (b <= tm.rampFrom) return s(tm.start, b);
  const pre = s(tm.start, tm.rampFrom);
  const rampBeats = tm.rampTo - tm.rampFrom;
  if (rampBeats <= 0) return pre + s(tm.end, b - tm.rampFrom);
  const rampSec = (rampBeats * 60 * 2) / (tm.start + tm.end);
  if (b >= tm.rampTo) return pre + rampSec + s(tm.end, b - tm.rampTo);
  // inside the ramp: beats(t) = (M0 t + (M1-M0) t^2 / (2T)) / 60 -> solve the quadratic for t
  const db = b - tm.rampFrom;
  const M0 = tm.start; const M1 = tm.end; const T = rampSec;
  const A = (M1 - M0) / (2 * T); const B = M0; const C = -60 * db;
  const t = Math.abs(A) < 1e-9 ? -C / B : (-B + Math.sqrt(B * B - 4 * A * C)) / (2 * A);
  return pre + t;
}

export function bpmAtBeat(tm: TempoMap, b: number): number {
  // instant tempo jump: the new tempo applies from the cut beat itself (the incoming track starts there)
  if (tm.rampTo <= tm.rampFrom) return b < tm.rampFrom ? tm.start : tm.end;
  if (b <= tm.rampFrom) return tm.start;
  if (b >= tm.rampTo) return tm.end;
  const t0 = beatToSec(tm, tm.rampFrom); const t1 = beatToSec(tm, tm.rampTo); const t = beatToSec(tm, b);
  return tm.start + (tm.end - tm.start) * ((t - t0) / (t1 - t0));
}

export function fmtTime(sec: number): string {
  if (!isFinite(sec)) return '--:--';
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60); const r = Math.floor(s % 60);
  return `${m}:${r.toString().padStart(2, '0')}`;
}
