/**
 * Technical checks on a RENDERED transition (the real processed audio, not the plan):
 * clipping, loudness jumps, unintended silence, beat alignment of the incoming track and bass stacking.
 * These catch mechanical faults. They cannot tell whether a transition sounds musically good; that is what
 * listener ratings are for.
 */
import type { TransitionPlan } from '../brain/types';
import type { Rendered } from './offline';

export interface QualityCheck { id: 'clipping' | 'loudness' | 'silence' | 'beats' | 'bass'; ok: boolean; value: number; detail: string; }
export interface QualityReport { ok: boolean; checks: QualityCheck[]; }

const db = (x: number) => 20 * Math.log10(Math.max(1e-9, x));

function mono(r: Rendered): Float32Array { const m = new Float32Array(r.left.length); for (let i = 0; i < m.length; i++) m[i] = 0.5 * (r.left[i] + r.right[i]); return m; }

function rms(x: Float32Array, i0: number, i1: number): number {
  i0 = Math.max(0, Math.floor(i0)); i1 = Math.min(x.length, Math.floor(i1)); if (i1 <= i0) return 0;
  let s = 0; for (let i = i0; i < i1; i++) s += x[i] * x[i]; return Math.sqrt(s / (i1 - i0));
}

/** Two cascaded one-pole low-passes (~150 Hz): the kick and bass region. */
function lowBand(x: Float32Array, sr: number, fc = 150): Float32Array {
  const a = Math.exp((-2 * Math.PI * fc) / sr); const y = new Float32Array(x.length); let s1 = 0; let s2 = 0;
  for (let i = 0; i < x.length; i++) { s1 = (1 - a) * x[i] + a * s1; s2 = (1 - a) * s1 + a * s2; y[i] = s2; }
  return y;
}

export function assessRender(r: Rendered, plan: TransitionPlan): QualityReport {
  const sr = r.sampleRate; const x = mono(r);
  const mk = (l: string) => r.markers.find((m) => m.label === l)?.t ?? 0;
  const tStart = mk('start'); const tEntry = mk('entry'); const tEnd = mk('end'); const tPivot = mk('pivot');
  const checks: QualityCheck[] = [];

  // clipping: samples at full scale
  let clipped = 0; let peak = 0;
  for (let i = 0; i < r.left.length; i++) { const p = Math.max(Math.abs(r.left[i]), Math.abs(r.right[i])); if (p > peak) peak = p; if (p >= 0.999) clipped++; }
  checks.push({ id: 'clipping', ok: clipped === 0, value: clipped, detail: clipped ? `${clipped} clipped samples (peak ${db(peak).toFixed(1)} dBFS)` : `peak ${db(peak).toFixed(1)} dBFS, no clipping` });

  // loudness: 3 s before the transition vs 3 s after it
  const before = db(rms(x, (tStart - 3) * sr, tStart * sr)); const after = db(rms(x, (tEnd + 0.2) * sr, (tEnd + 3.2) * sr));
  const jump = after - before;
  checks.push({ id: 'loudness', ok: Math.abs(jump) <= 6, value: jump, detail: `${jump >= 0 ? '+' : ''}${jump.toFixed(1)} dB from before to after the transition` });

  // silence: 200 ms windows below -45 dBFS between the start and 2 s after the end (a fake-out's one-beat gap is intended)
  const allowed = plan.technique === 'fakeOut' ? (60 / plan.outBpm) + 0.1 : 0;
  const win = Math.round(0.2 * sr); let longest = 0; let run = 0; let where = 0;
  for (let i = Math.floor(tStart * sr); i + win < Math.min(x.length, (tEnd + 2) * sr); i += win) {
    if (db(rms(x, i, i + win)) < -45) { run += 0.2; if (run > longest) { longest = run; where = i / sr; } } else run = 0;
  }
  checks.push({ id: 'silence', ok: longest <= allowed + 0.21, value: longest, detail: longest > 0.21 ? `${longest.toFixed(1)} s of near-silence at ${(where - tStart).toFixed(1)} s${allowed ? ' (fake-out gap is intended)' : ''}` : 'no unintended silence' });

  // beats: low-band onsets after the entry vs the incoming beat grid
  const lo = lowBand(x, sr); const hop = Math.round(sr / 200); const env: number[] = [];
  for (let i = 0; i + hop < lo.length; i += hop) env.push(rms(lo, i, i + hop));
  const flux = env.map((v, i) => Math.max(0, v - (env[i - 1] ?? v)));
  const beat = 60 / plan.tempo.end; const offs: number[] = [];
  for (let k = 1; k <= 8; k++) {
    const tb = tEntry + k * beat; const c = Math.round(tb * 200); let best = -1; let bi = c;
    for (let j = c - 12; j <= c + 12; j++) if (flux[j] > best) { best = flux[j]; bi = j; }
    const thr = Math.max(...flux.slice(Math.max(0, c - 100), c + 100)) * 0.3;
    if (best > thr && best > 1e-5) offs.push(Math.abs(bi / 200 - tb) * 1000);
  }
  const med = offs.length ? offs.sort((a1, b1) => a1 - b1)[Math.floor(offs.length / 2)] : NaN;
  checks.push({ id: 'beats', ok: !offs.length || med <= 30, value: med, detail: offs.length >= 3 ? `incoming kicks land ${med.toFixed(0)} ms from the planned beat grid (median of ${offs.length})` : 'too few kicks after the entry to measure' });

  // bass stacking: low-band level while both tracks play vs. each side alone
  const ov = plan.lanes['out.eqLow'] || plan.lanes['in.eqLow'] ? null : 1;
  const loBefore = rms(lo, (tStart - 2) * sr, tStart * sr); const loAfter = rms(lo, (tEnd + 0.5) * sr, (tEnd + 2.5) * sr);
  const loMid = rms(lo, Math.min(tPivot, tEnd) * sr - sr, Math.min(tPivot, tEnd) * sr + sr);
  const stack = db(loMid) - db(Math.max(loBefore, loAfter));
  checks.push({ id: 'bass', ok: stack <= 3, value: stack, detail: `${stack >= 0 ? '+' : ''}${stack.toFixed(1)} dB low end around the pivot vs either track alone${ov ? '' : ' (EQ swap in the plan)'}` });

  return { ok: checks.every((c) => c.ok), checks };
}
