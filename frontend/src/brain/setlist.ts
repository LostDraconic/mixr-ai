/**
 * Setlist ordering: simulated annealing over track order, minimising transition cost (tempo,
 * harmony, genre) plus deviation from a target energy curve. Locked positions never move.
 */
import { harmonicScore, tempoMatch } from './music';
import type { Track } from './types';

export type EnergyShape = 'build' | 'high' | 'winddown' | 'peaks' | 'chill';
export const SHAPES: { id: EnergyShape; label: string }[] = [
  { id: 'build', label: 'Build energy gradually' }, { id: 'high', label: 'Keep energy high' },
  { id: 'winddown', label: 'Start strong, wind down' }, { id: 'peaks', label: 'Multiple peaks' }, { id: 'chill', label: 'Chill atmosphere' },
];

/** Target energy (1-10) at each position, scaled to the energy range of the actual tracks. */
export function targetCurve(shape: EnergyShape, n: number, lo = 3, hi = 9): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = n <= 1 ? 0.5 : i / (n - 1);
    let y: number;
    switch (shape) {
      case 'build': y = 0.15 + 0.85 * Math.pow(x, 1.1) - (x > 0.92 ? (x - 0.92) * 3 : 0); break; // gentle close
      case 'high': y = x < 0.1 ? 0.7 + x * 2.5 : 0.9 + 0.08 * Math.sin(x * 12); break;
      case 'winddown': y = x < 0.15 ? 0.85 + x : 1 - 0.8 * ((x - 0.15) / 0.85); break;
      case 'peaks': y = 0.45 + 0.45 * Math.pow(Math.sin(Math.PI * x * 2.5), 2) * (0.7 + 0.3 * x); break;
      case 'chill': y = 0.3 + 0.12 * Math.sin(x * Math.PI); break;
    }
    out.push(lo + (hi - lo) * Math.max(0, Math.min(1, y)));
  }
  return out;
}

export function pairCost(a: Track, b: Track, harmonicWeight = 1): number {
  const A = a.analysis; const B = b.analysis;
  if (!A?.bpm || !B?.bpm) return 1.5;
  const { delta, mult } = tempoMatch(A.bpm, B.bpm);
  const tempo = Math.min(2, delta / 0.06) + (mult !== 1 ? 0.25 : 0);
  const harm = (1 - harmonicScore(A.key?.camelot, B.key?.camelot)) * 1.5 * harmonicWeight;
  const genre = A.genre && B.genre && A.genre !== B.genre ? 0.35 : 0;
  return tempo + harm + genre;
}

export interface SetlistResult { order: Track[]; cost: number; target: number[]; actual: number[]; }

export function orderSetlist(tracks: Track[], opts: { shape: EnergyShape; locks?: Record<number, number>; harmonicWeight?: number; energyWeight?: number; seed?: number; iterations?: number }): SetlistResult {
  const n = tracks.length;
  if (n <= 1) return { order: [...tracks], cost: 0, target: targetCurve(opts.shape, n), actual: tracks.map((t) => t.analysis?.energy ?? 5) };
  const energies = tracks.map((t) => t.analysis?.energy ?? 5);
  const lo = Math.min(...energies); const hi = Math.max(...energies);
  const target = targetCurve(opts.shape, n, lo, Math.max(lo + 0.5, hi));
  const ew = opts.energyWeight ?? 0.6; const hw = opts.harmonicWeight ?? 1;
  const locks = opts.locks ?? {}; // position -> track id
  const idIndex = new Map(tracks.map((t, i) => [t.id, i]));
  const lockedPos = new Set<number>(); const lockedIdx = new Set<number>();
  const order: number[] = new Array(n).fill(-1);
  for (const [pos, id] of Object.entries(locks)) {
    const p = Number(pos); const i = idIndex.get(id);
    if (i === undefined || p < 0 || p >= n) continue;
    order[p] = i; lockedPos.add(p); lockedIdx.add(i);
  }
  // greedy fill: each free slot takes the free track that best fits its neighbour and energy target
  const free = tracks.map((_, i) => i).filter((i) => !lockedIdx.has(i));
  for (let p = 0; p < n; p++) {
    if (order[p] >= 0) continue;
    let best = -1; let bc = Infinity;
    for (const i of free) {
      const c = (p > 0 && order[p - 1] >= 0 ? pairCost(tracks[order[p - 1]], tracks[i], hw) : 0) + ew * Math.abs(energies[i] - target[p]) / 2;
      if (c < bc) { bc = c; best = i; }
    }
    order[p] = best; free.splice(free.indexOf(best), 1);
  }
  const cost = (o: number[]) => {
    let c = 0;
    for (let p = 0; p < n; p++) {
      c += ew * Math.abs(energies[o[p]] - target[p]) / 2;
      if (p > 0) c += pairCost(tracks[o[p - 1]], tracks[o[p]], hw);
    }
    // a strong opener and a natural closer
    c += 0.3 * Math.max(0, 5 - (tracks[o[0]].analysis?.bpm ? 5 : 0));
    return c;
  };
  let seed = (opts.seed ?? 42) >>> 0;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const movable = [...Array(n).keys()].filter((p) => !lockedPos.has(p));
  let cur = [...order]; let curC = cost(cur); let best = [...cur]; let bestC = curC;
  const iters = opts.iterations ?? Math.min(60000, 1500 * n);
  for (let k = 0; k < iters && movable.length > 1; k++) {
    const T = 2 * Math.pow(0.002, k / iters);
    const a = movable[Math.floor(rnd() * movable.length)]; const b = movable[Math.floor(rnd() * movable.length)];
    if (a === b) continue;
    const next = [...cur];
    if (rnd() < 0.5) { [next[a], next[b]] = [next[b], next[a]]; }
    else {
      // move one track to another free slot, shifting the free tracks between
      const [lo2, hi2] = a < b ? [a, b] : [b, a];
      const span = movable.filter((p) => p >= lo2 && p <= hi2);
      const vals = span.map((p) => next[p]);
      if (a < b) vals.push(vals.shift()!); else vals.unshift(vals.pop()!);
      span.forEach((p, i) => { next[p] = vals[i]; });
    }
    const nc = cost(next);
    if (nc < curC || rnd() < Math.exp((curC - nc) / T)) { cur = next; curC = nc; if (nc < bestC) { best = [...next]; bestC = nc; } }
  }
  return { order: best.map((i) => tracks[i]), cost: bestC, target, actual: best.map((i) => energies[i]) };
}
