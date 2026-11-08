/**
 * In-browser music analysis for the web version (no Python backend). A TypeScript port of the
 * backend pipeline (backend/mixr/analysis.py): tempo + beat grid, downbeats, key, loudness, energy,
 * bar-level structure (novelty segmentation, drops, builds) and a vocal-activity estimate.
 * Input: stereo audio already resampled to 22050 Hz.
 */
import type { Analysis, Section } from '../brain/types';

export const SR = 22050;
const NFFT = 2048;
const HOP = 512;
const FPS = SR / HOP;

export const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
export const CAM_MAJ: Record<string, string> = { C: '8B', 'C#': '3B', D: '10B', 'D#': '5B', E: '12B', F: '7B', 'F#': '2B', G: '9B', 'G#': '4B', A: '11B', 'A#': '6B', B: '1B' };
export const CAM_MIN: Record<string, string> = { C: '5A', 'C#': '12A', D: '7A', 'D#': '2A', E: '9A', F: '4A', 'F#': '11A', G: '6A', 'G#': '1A', A: '8A', 'A#': '3A', B: '10A' };

const clip = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const r3 = (x: number) => Math.round(x * 1000) / 1000;
const r4 = (x: number) => Math.round(x * 10000) / 10000;
const mean = (a: ArrayLike<number>, s = 0, e = a.length) => { let t = 0; for (let i = s; i < e; i++) t += a[i]; return e > s ? t / (e - s) : 0; };
function pct(a: ArrayLike<number>, p: number): number {
  const s = Array.from(a).sort((x, y) => x - y);
  if (!s.length) return 0;
  const k = (s.length - 1) * p / 100; const f = Math.floor(k); const c = Math.min(s.length - 1, f + 1);
  return s[f] + (s[c] - s[f]) * (k - f);
}
function movAvg(a: Float64Array, size: number): Float64Array {
  const out = new Float64Array(a.length); const h = Math.floor(size / 2);
  const cs = new Float64Array(a.length + 1); for (let i = 0; i < a.length; i++) cs[i + 1] = cs[i] + a[i];
  for (let i = 0; i < a.length; i++) { const s = Math.max(0, i - h); const e = Math.min(a.length, i + h + 1); out[i] = (cs[e] - cs[s]) / (e - s); }
  return out;
}

// ------------------------------------------------------------------ FFT (radix-2, in place)
const N2 = NFFT;
const rev = new Uint32Array(N2);
{ const bits = Math.log2(N2); for (let i = 0; i < N2; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; } }
const cosT = new Float64Array(N2 / 2); const sinT = new Float64Array(N2 / 2);
for (let i = 0; i < N2 / 2; i++) { cosT[i] = Math.cos((2 * Math.PI * i) / N2); sinT[i] = -Math.sin((2 * Math.PI * i) / N2); }
const hann = new Float64Array(N2); for (let i = 0; i < N2; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N2);

function fftMag(x: Float32Array, start: number, re: Float64Array, im: Float64Array, mag: Float64Array): void {
  for (let i = 0; i < N2; i++) { const j = start + i - N2 / 2; re[rev[i]] = j >= 0 && j < x.length ? x[j] * hann[i] : 0; im[rev[i]] = 0; }
  for (let size = 2; size <= N2; size <<= 1) {
    const half = size >> 1; const step = N2 / size;
    for (let s = 0; s < N2; s += size) {
      for (let k = 0; k < half; k++) {
        const c = cosT[k * step]; const sn = sinT[k * step];
        const a = s + k; const b = a + half;
        const tr = re[b] * c - im[b] * sn; const ti = re[b] * sn + im[b] * c;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
  for (let k = 0; k <= N2 / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
}

// ------------------------------------------------------------------ loudness (BS.1770)
function biquad(x: Float32Array, b: number[], a: number[]): Float32Array {
  const y = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = b[0] * x[i] + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; }
  return y;
}
function kWeight(x: Float32Array, sr: number): Float32Array {
  let f0 = 1681.974450955533, Q = 0.7071752369554196; const G = 3.999843853973347;
  let K = Math.tan(Math.PI * f0 / sr); const Vh = 10 ** (G / 20); const Vb = Vh ** 0.4996667741545416;
  let a0 = 1 + K / Q + K * K;
  const y = biquad(x, [(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0], [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0]);
  f0 = 38.13547087602444; Q = 0.5003270373238773; K = Math.tan(Math.PI * f0 / sr); a0 = 1 + K / Q + K * K;
  return biquad(y, [1, -2, 1], [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0]);
}
function loudness(L: Float32Array, R: Float32Array, sr: number): number {
  const wl = kWeight(L, sr); const wr = kWeight(R, sr);
  const size = Math.floor(0.4 * sr); const step = Math.floor(0.1 * sr);
  if (wl.length < size) return -70;
  const cs = new Float64Array(wl.length + 1); for (let i = 0; i < wl.length; i++) cs[i + 1] = cs[i] + wl[i] * wl[i] + wr[i] * wr[i];
  const blocks: number[] = []; for (let s = 0; s + size <= wl.length; s += step) blocks.push((cs[s + size] - cs[s]) / size);
  const lk = (p: number) => -0.691 + 10 * Math.log10(p + 1e-12);
  const absG = blocks.filter((b) => lk(b) > -70); if (!absG.length) return -70;
  const rel = lk(mean(absG)) - 10;
  const fin = absG.filter((b) => lk(b) > rel);
  return fin.length ? lk(mean(fin)) : -70;
}

// ------------------------------------------------------------------ main
export function analyze(L: Float32Array, R: Float32Array, progress: (f: number, stage: string) => void = () => undefined, peakDb = 0): Analysis & { sample_rate: number } {
  const n = L.length; const duration = n / SR;
  const mid = new Float32Array(n); const side = new Float32Array(n);
  for (let i = 0; i < n; i++) { mid[i] = 0.5 * (L[i] + R[i]); side[i] = 0.5 * (L[i] - R[i]); }
  progress(0.08, 'Measuring loudness');
  const lufs = loudness(L, R, SR);
  const base = { version: 3, duration: r3(duration), sample_rate: SR, loudness_lufs: Math.round(lufs * 100) / 100, peak_db: Math.round(peakDb * 100) / 100, gain_db: Math.round(clip(-11 - lufs, -12, 8) * 100) / 100, stages_failed: [] as string[] };
  const empty = { ...base, bpm: null, beats: [], downbeats: [], phrases: [], time_signature: 4, key: null, energy: 5, energy_curve: [], vocal_curve: [], sections: [], drops: [], builds: [], intro_end: 0, outro_start: duration, genre: 'unknown' };
  if (duration < 8) return empty as Analysis & { sample_rate: number };

  // ---- STFT features (one pass)
  progress(0.15, 'Computing spectrum');
  const T = Math.ceil(n / HOP);
  const nb = NFFT / 2 + 1; const binHz = SR / NFFT;
  const NM = 48; // log-spaced bands 30 Hz .. 8 kHz
  const bandOf = new Int16Array(nb).fill(-1);
  for (let k = 1; k < nb; k++) { const f = k * binHz; if (f >= 30 && f < 8000) bandOf[k] = Math.min(NM - 1, Math.floor((Math.log(f / 30) / Math.log(8000 / 30)) * NM)); }
  const pcOf = new Int8Array(nb).fill(-1);
  for (let k = 1; k < nb; k++) { const f = k * binHz; if (f >= 60 && f <= 2100) pcOf[k] = ((Math.round(12 * Math.log2(f / 440) + 69) % 12) + 12) % 12; }
  const vLo = Math.ceil(500 / binHz); const vHi = Math.floor(3500 / binHz); const VB = vHi - vLo;
  const db = new Float32Array(T * NM); const chroma = new Float32Array(T * 12);
  const lowE = new Float64Array(T); const midE = new Float64Array(T); const highE = new Float64Array(T); const cent = new Float64Array(T);
  const vMid = new Float32Array(T * VB); const vSide = new Float64Array(T);
  const re = new Float64Array(NFFT); const im = new Float64Array(NFFT); const mag = new Float64Array(nb); const magS = new Float64Array(nb);
  const prev1 = new Float64Array(nb); const prev2 = new Float64Array(nb);
  const keyC = new Array(12).fill(0); const kMaxKey = Math.floor(1000 / binHz);
  const band = new Float64Array(NM);
  for (let t = 0; t < T; t++) {
    fftMag(mid, t * HOP, re, im, mag);
    fftMag(side, t * HOP, re, im, magS);
    band.fill(0); let lo = 0, md = 0, hi = 0, cw = 0, ct = 0;
    for (let k = 1; k < nb; k++) {
      const p = mag[k] * mag[k]; const f = k * binHz;
      if (bandOf[k] >= 0) band[bandOf[k]] += p;
      // tonal energy only: spectral peaks that are sustained over 3 frames (drums are neither)
      if (pcOf[k] >= 0) chroma[t * 12 + pcOf[k]] += mag[k] * mag[k];
      if (pcOf[k] >= 0 && k < kMaxKey && mag[k] > mag[k - 1] && mag[k] >= mag[k + 1]) { const s = Math.min(mag[k], prev1[k], prev2[k]); keyC[pcOf[k]] += s; }
      if (f < 150) lo += p; else if (f < 2500) md += p; else hi += p;
      cw += f * mag[k]; ct += mag[k];
    }
    for (let b = 0; b < NM; b++) db[t * NM + b] = 10 * Math.log10(band[b] + 1e-10);
    lowE[t] = lo; midE[t] = md; highE[t] = hi; cent[t] = ct > 0 ? cw / ct : 0;
    let s = 0; for (let k = vLo; k < vHi; k++) { vMid[t * VB + k - vLo] = mag[k]; s += magS[k]; } vSide[t] = s;
    for (let k = 0; k < nb; k++) { const m = Math.max(mag[k - 1] ?? 0, mag[k], mag[k + 1] ?? 0); prev2[k] = prev1[k]; prev1[k] = m; }
    if ((t & 511) === 0) progress(0.15 + 0.35 * (t / T), 'Computing spectrum');
  }
  // power_to_db(ref=max) with an 80 dB floor, like librosa
  let dbMax = -Infinity; for (let i = 0; i < db.length; i++) if (db[i] > dbMax) dbMax = db[i];
  for (let i = 0; i < db.length; i++) db[i] = Math.max(db[i] - dbMax, -80);

  // ---- onset envelope
  progress(0.52, 'Tracking beats');
  const env0 = new Float64Array(T);
  for (let t = 1; t < T; t++) { let s = 0; for (let b = 0; b < NM; b++) { const w = 1.6 - 0.8 * (b / (NM - 1)); s += w * Math.max(0, db[t * NM + b] - db[(t - 1) * NM + b]); } env0[t] = s / NM; }
  const envAvg = movAvg(env0, 43);
  const env = new Float64Array(T); let emax = 1e-9;
  for (let t = 0; t < T; t++) { env[t] = Math.max(0, env0[t] - envAvg[t]); if (env[t] > emax) emax = env[t]; }
  for (let t = 0; t < T; t++) env[t] /= emax;

  // ---- tempo: autocorrelation with a log-normal prior around 120 BPM
  const acAt = (lag: number) => { const l0 = Math.floor(lag); const fr = lag - l0; let s0 = 0, s1 = 0; for (let t = l0 + 1; t < T; t++) { s0 += env[t] * env[t - l0]; s1 += env[t] * env[t - l0 - 1]; } return (s0 * (1 - fr) + s1 * fr) / T; };
  let bestBpm = 120; let bestS = -Infinity; const scores: [number, number][] = [];
  for (let bpm = 60; bpm <= 200; bpm += 0.5) {
    const lag = (60 / bpm) * FPS;
    const s = (acAt(lag) + 0.5 * acAt(lag * 2) + 0.25 * acAt(lag * 4)) * Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    scores.push([bpm, s]); if (s > bestS) { bestS = s; bestBpm = bpm; }
  }
  while (bestBpm < 70) bestBpm *= 2; while (bestBpm > 180) bestBpm /= 2;
  const sorted = scores.map((x) => x[1]).sort((a, b) => b - a);
  const conf = clip(sorted[0] > 0 ? 1 - (sorted[Math.min(20, sorted.length - 1)] / sorted[0]) : 0);

  // fine onset envelope (hop 64) for sub-frame tempo + phase
  const FH = 64; const FFR = 256; const FT = Math.floor((n - FFR) / FH); const ffps = SR / FH;
  // energy-rise envelope at ~3 ms (frame centred on i*FH), as backend fine_onset_env
  const sq = new Float64Array(n + 1); for (let i = 0; i < n; i++) sq[i + 1] = sq[i] + mid[i] * mid[i];
  const fenv = new Float64Array(Math.max(1, FT)); let prev = 0;
  for (let i = 0; i < FT; i++) { const c = i * FH; const a = Math.max(0, c - FFR / 2); const b = Math.min(n, c + FFR / 2); const v = Math.log(sq[b] - sq[a] + 1e-7); fenv[i] = i ? Math.max(0, v - prev) : 0; prev = v; }
  const fold = (bpm: number, bins: number) => {
    const P = (60 / bpm) * ffps; const h = new Float64Array(bins);
    for (let i = 0; i < FT; i++) { if (fenv[i] <= 0) continue; h[Math.floor(((i % P) / P) * bins) % bins] += fenv[i]; }
    return h;
  };
  const peakiness = (h: Float64Array) => { let mx = 0, sum = 0; for (let i = 0; i < h.length; i++) { const v = h[i] + 0.5 * (h[(i + 1) % h.length] + h[(i - 1 + h.length) % h.length]); if (v > mx) mx = v; sum += h[i]; } return sum > 0 ? mx / sum : 0; };
  let bpm = bestBpm; let bestP = -1;
  for (let c = bestBpm - 2; c <= bestBpm + 2; c += 0.02) { const p = peakiness(fold(c, 64)); if (p > bestP) { bestP = p; bpm = c; } }
  if (Math.abs(bpm - Math.round(bpm)) < 0.06) bpm = Math.round(bpm);
  const period = 60 / bpm;
  // grid phase: histogram of squared rises over the beat period (backend grid_phase)
  const PB = Math.max(32, Math.floor(period * ffps)); const ph = new Float64Array(PB);
  for (let i = 0; i < FT; i++) { if (fenv[i] > 0) ph[Math.floor((((i / ffps) / period) % 1) * PB) % PB] += fenv[i] * fenv[i]; }
  let pb = 0; let pv = -1;
  for (let i = 0; i < PB; i++) { const v = ph[i] + 0.5 * (ph[(i + 1) % PB] + ph[(i + PB - 1) % PB]) + 0.25 * (ph[(i + 2) % PB] + ph[(i + PB - 2) % PB]); if (v > pv) { pv = v; pb = i; } }
  let t0 = ((pb + 0.5) / PB) * period;
  // the sharpest rise can be a 16th-note hat (MP3 smears kick attacks): of the four 16th positions,
  // take the one where the low band (kick/bass) rises most
  const lowRise = new Float64Array(T); for (let t = 1; t < T; t++) lowRise[t] = Math.max(0, Math.log1p(lowE[t]) - Math.log1p(lowE[t - 1]));
  const kickScore = (ph0: number) => { let s = 0; for (let t = ph0; t < duration; t += period) { const f = Math.round(t * FPS); let m = 0; for (let k = f - 1; k <= f + 1; k++) if (k > 0 && k < T) m = Math.max(m, lowRise[k]); s += m; } return s; };
  { let best = -1; let bt = t0; for (let q = 0; q < 4; q++) { const c = (t0 + (q * period) / 4) % period; const s = kickScore(c) * (q === 0 ? 1.05 : 1); if (s > best) { best = s; bt = c; } } t0 = bt; }
  while (t0 - period >= 0) t0 -= period;
  const beats: number[] = []; for (let t = t0; t < duration - 0.05; t += period) beats.push(t);

  // ---- key (Krumhansl-Kessler)
  progress(0.62, 'Detecting key');
  const ce = keyC;
  const corr = (a: number[], b: number[]) => { const ma = mean(a), mb = mean(b); let x = 0, ya = 0, yb = 0; for (let i = 0; i < 12; i++) { x += (a[i] - ma) * (b[i] - mb); ya += (a[i] - ma) ** 2; yb += (b[i] - mb) ** 2; } return x / Math.sqrt(ya * yb + 1e-12); };
  const roll = (p: number[], i: number) => p.map((_, k) => p[(k - i + 12) % 12]);
  const ks: [string, number, number][] = [];
  for (let i = 0; i < 12; i++) { ks.push(['major', i, corr(roll(KK_MAJOR, i), ce)]); ks.push(['minor', i, corr(roll(KK_MINOR, i), ce)]); }
  ks.sort((a, b) => b[2] - a[2]);
  const note = NOTES[ks[0][1]]; const mode = ks[0][0] as 'major' | 'minor';
  const key = { name: `${note} ${mode}`, note, mode, camelot: (mode === 'major' ? CAM_MAJ : CAM_MIN)[note], confidence: r3(clip((ks[0][2] - ks[1][2]) * 4 + ks[0][2] * 0.5)) };

  // ---- downbeats: the beat phase where bass and harmony change most
  progress(0.68, 'Finding downbeats');
  const frameAt = (t: number) => Math.min(T - 1, Math.max(0, Math.round(t * FPS)));
  const lowFlux = new Float64Array(T); for (let t = 1; t < T; t++) lowFlux[t] = Math.max(0, Math.log1p(lowE[t]) - Math.log1p(lowE[t - 1]));
  const chromaVec = (a: number, b: number) => { const v = new Array(12).fill(0); for (let t = a; t < b; t++) for (let c = 0; c < 12; c++) v[c] += chroma[t * 12 + c]; const s = Math.hypot(...v) + 1e-9; return v.map((x) => x / s); };
  let first = 0; let fbest = -Infinity;
  const lfAll = mean(lowFlux) + 1e-9;
  for (let off = 0; off < 4; off++) {
    let s = 0; let m = 0;
    for (let i = off; i < beats.length; i += 4) {
      const f = frameAt(beats[i]); let lf = 0; for (let k = Math.max(1, f - 2); k <= Math.min(T - 1, f + 2); k++) lf = Math.max(lf, lowFlux[k]);
      let ch = 0; if (i >= 4 && i + 4 < beats.length) { const a = chromaVec(frameAt(beats[i - 4]), f); const b = chromaVec(f, frameAt(beats[i + 4])); ch = 1 - a.reduce((x, v, k) => x + v * b[k], 0); }
      s += lf / lfAll + 3 * ch; m++;
    }
    if (m && s / m > fbest) { fbest = s / m; first = off; }
  }
  const downbeats = beats.filter((_, i) => i >= first && (i - first) % 4 === 0);

  // ---- structure (bar resolution)
  progress(0.76, 'Analyzing structure');
  const struct = structure(downbeats, duration, { lowE, midE, highE, env0, db, chroma, NM, T });
  const phrases = downbeats.filter((_, i) => i >= struct.phrase_offset && (i - struct.phrase_offset) % 8 === 0);

  // ---- energy rating 1-10
  const dens = mean(Array.from(env, (v) => (v > 0.25 ? 1 : 0)));
  const centroid = mean(cent);
  const energy = Math.round((1 + 9 * (0.35 * clip((lufs + 24) / 18) + 0.2 * clip((centroid - 800) / 3200) + 0.3 * clip(dens / 0.35) + 0.15 * clip((bpm - 70) / 80))) * 10) / 10;

  // ---- vocals: melodic, centre-panned energy in the voice band
  progress(0.88, 'Detecting vocals');
  const win = Math.max(3, Math.floor(1.6 * FPS));
  const score = new Float64Array(T);
  const floorAvg = new Float64Array(VB); // running per-bin mean over the window
  const cs = new Float64Array((T + 1) * VB);
  for (let t = 0; t < T; t++) for (let k = 0; k < VB; k++) cs[(t + 1) * VB + k] = cs[t * VB + k] + vMid[t * VB + k];
  for (let t = 0; t < T; t++) {
    const a = Math.max(0, t - (win >> 1)); const b = Math.min(T, t + (win >> 1) + 1);
    let resid = 0, tot = 0;
    for (let k = 0; k < VB; k++) { floorAvg[k] = (cs[b * VB + k] - cs[a * VB + k]) / (b - a); const m = vMid[t * VB + k]; resid += Math.max(0, m - floorAvg[k] * 1.25); tot += m; }
    const centre = tot / (tot + vSide[t] + 1e-9);
    score[t] = (resid / (tot + vSide[t] + 1e-9)) * clip((centre - 0.5) * 2.5);
  }
  const sm = movAvg(score, Math.floor(FPS * 0.5));
  const edges = [...downbeats, duration];
  const rawV = downbeats.map((_, i) => mean(sm, frameAt(edges[i]), Math.max(frameAt(edges[i]) + 1, frameAt(edges[i + 1]))));
  const vocal_curve = rawV.map((v) => r3(clip((v - 0.1) / 0.18)));

  // ---- genre (no tags in the browser)
  const c90 = mean(cent, 0, Math.min(T, Math.floor(90 * FPS)));
  const genre = bpm >= 160 ? 'dnb' : bpm < 105 && energy < 4.5 ? 'chill' : bpm < 105 ? 'hiphop' : bpm >= 118 && bpm <= 132 ? (c90 < 3200 ? 'house' : 'edm') : 'pop';

  progress(1, 'Done');
  return {
    ...base, bpm: Math.round(bpm * 1000) / 1000, bpm_confidence: r3(conf), tempo_stable: true,
    beats: beats.map(r4), downbeats: downbeats.map(r4), phrases: phrases.map(r4), time_signature: 4,
    key, energy, vocal_curve, vocal_source: 'estimate', genre,
    sections: struct.sections, intro_end: struct.intro_end, outro_start: struct.outro_start, drops: struct.drops, builds: struct.builds,
    phrase_offset: struct.phrase_offset, energy_curve: struct.energy_curve, low_curve: struct.low_curve,
  };
}

interface Feat { lowE: Float64Array; midE: Float64Array; highE: Float64Array; env0: Float64Array; db: Float32Array; chroma: Float32Array; NM: number; T: number }

function structure(bars: number[], duration: number, F: Feat) {
  const n = bars.length;
  if (n < 8) {
    return { sections: [{ start: 0, end: duration, label: 'verse', energy: 0.5, cluster: 0 }] as Section[], intro_end: 0, outro_start: duration, drops: [] as number[], builds: [] as { start: number; end: number; drop: number }[], phrase_offset: 0, energy_curve: new Array(n).fill(0.5), low_curve: new Array(n).fill(0.5) };
  }
  const edges = [...bars, duration];
  const fr = edges.map((t) => Math.min(F.T, Math.max(0, Math.round(t * FPS))));
  const agg = (a: ArrayLike<number>, stride = 1, off = 0) => { const out = new Float64Array(n); for (let i = 0; i < n; i++) { const f0 = fr[i]; const f1 = Math.max(f0 + 1, fr[i + 1]); let s = 0, c = 0; for (let t = f0; t < f1 && t < F.T; t++) { s += a[t * stride + off]; c++; } out[i] = c ? s / c : 0; } return out; };
  const low = agg(F.lowE); const mid = agg(F.midE); const high = agg(F.highE); const density = agg(F.env0);
  const total = low.map((v, i) => v + mid[i] + high[i]);
  const norm = (a: Float64Array) => { const md = pct(a, 50) + 1e-9; const den = Math.log1p(pct(a, 95) / md) + 1e-9; return a.map((v) => clip(Math.log1p(v / md) / den, 0, 1.2) / 1.2); };
  const nT = norm(total), nD = norm(density), nH = norm(high);
  const energy = nT.map((v, i) => 0.55 * v + 0.25 * nD[i] + 0.2 * nH[i]);
  const lowN = norm(low);

  // feature matrix: 12 timbre bands (grouped log bands), chroma, 3 band energies
  const feats: number[][] = [];
  const grp = F.NM / 12;
  const tb: Float64Array[] = []; for (let g = 0; g < 12; g++) { const acc = new Float64Array(n); for (let b = g * grp; b < (g + 1) * grp; b++) { const a = agg(F.db, F.NM, b); for (let i = 0; i < n; i++) acc[i] += a[i] / grp; } tb.push(acc); }
  const ch: Float64Array[] = []; for (let c = 0; c < 12; c++) ch.push(agg(F.chroma, 12, c));
  const cols = [...tb, ...ch].map((a) => { const m = mean(a); const sd = Math.sqrt(mean(Array.from(a, (v) => (v - m) ** 2))) + 1e-9; return Array.from(a, (v) => v / sd); });
  for (const a of [low, mid, high]) cols.push(Array.from(a, (v) => Math.log1p(v) * 2));
  for (let i = 0; i < n; i++) feats.push(cols.map((c) => c[i]));
  const D = feats[0].length;
  for (let d = 0; d < D; d++) { let m = 0; for (let i = 0; i < n; i++) m += feats[i][d]; m /= n; for (let i = 0; i < n; i++) feats[i][d] -= m; }
  const Fn = feats.map((v) => { const s = Math.hypot(...v) + 1e-9; return v.map((x) => x / s); });
  const dot = (a: number[], b: number[]) => a.reduce((s, x, k) => s + x * b[k], 0);
  const L = Math.min(8, Math.floor(n / 4) || 1);
  const g = (k: number) => Math.exp(-0.5 * ((k - (2 * L - 1) / 2) / (L * 0.5)) ** 2);
  let novelty = new Float64Array(n);
  for (let i = L; i < n - L; i++) {
    let s = 0;
    for (let a = 0; a < 2 * L; a++) for (let b = 0; b < 2 * L; b++) { const sign = (a < L) === (b < L) ? 1 : -1; s += dot(Fn[i - L + a], Fn[i - L + b]) * g(a) * g(b) * sign; }
    novelty[i] = Math.max(0, s);
  }
  const nmax = Math.max(...novelty) + 1e-9; novelty = novelty.map((v) => v / nmax);
  const eSm = energy.map((_, i) => (energy[i] + (energy[i + 1] ?? energy[i])) / 2);
  const step = eSm.map((v, i) => (i ? Math.abs(v - eSm[i - 1]) : 0)); const smax = Math.max(...step) + 1e-9;
  novelty = novelty.map((v, i) => Math.max(v, (step[i] / smax) * 0.8));

  // drops
  const jump = new Float64Array(n); const e55 = pct(energy, 55);
  for (let i = 4; i < n - 2; i++) {
    const before = mean(lowN, i - 4, i); const after = mean(lowN, i, Math.min(n, i + 4));
    const eA = mean(energy, i, Math.min(n, i + 4)); const eB = mean(energy, i - 4, i);
    if (after - before > 0.28 && eA > Math.max(0.5, e55) && eA - eB > 0.06) jump[i] = after - before + (eA - eB);
  }
  const dropBars: number[] = [];
  for (let i = 0; i < n;) {
    if (jump[i] > 0) {
      let j = i; while (j + 1 < n && j + 1 - i < 8 && jump[j + 1] > 0) j++;
      let target = 0; for (let b = i; b < Math.min(n, j + 4); b++) target = Math.max(target, lowN[b]);
      let k = i; for (let b = Math.max(0, i - 2); b <= j; b++) if (lowN[b] > 0.7 * target) { k = b; break; }
      if (!dropBars.length || k - dropBars[dropBars.length - 1] >= 8) dropBars.push(k);
      i = j + 8;
    } else i++;
  }
  const drops = dropBars.map((k) => bars[k]);

  const phraseScores = Array.from({ length: 8 }, (_, p) => { let s = 0; for (let i = p; i < n; i += 8) s += novelty[i]; return s; });
  const phrase_offset = phraseScores.indexOf(Math.max(...phraseScores));
  const thresh = Math.max(0.18, pct(novelty, 75));
  const snapped = new Set<number>();
  for (let i = 2; i < n - 2; i++) {
    let mx = 0; for (let k = Math.max(0, i - 3); k < Math.min(n, i + 4); k++) mx = Math.max(mx, novelty[k]);
    if (novelty[i] >= thresh && novelty[i] === mx) { const q = phrase_offset + Math.round((i - phrase_offset) / 4) * 4; snapped.add(Math.abs(q - i) <= 1 && q > 0 && q < n ? q : i); }
  }
  const bounds = [...new Set([0, ...snapped, ...dropBars, n])].sort((a, b) => a - b);
  const merged = [bounds[0]];
  for (const b of bounds.slice(1)) {
    if (dropBars.includes(b) && b - merged[merged.length - 1] < 4 && merged.length > 1) { merged[merged.length - 1] = b; continue; }
    if (b - merged[merged.length - 1] < 4 && b !== n) continue;
    merged.push(b);
  }
  if (merged[merged.length - 1] !== n) merged.push(n);
  if (merged.length >= 3 && merged[merged.length - 1] - merged[merged.length - 2] < 4) merged.splice(merged.length - 2, 1);

  const segs = merged.slice(0, -1).map((a, i) => [a, merged[i + 1]] as [number, number]);
  const sf = segs.map(([a, b]) => { const v = new Array(D).fill(0); for (let i = a; i < b; i++) for (let d = 0; d < D; d++) v[d] += Fn[i][d]; const s = Math.hypot(...v) + 1e-9; return v.map((x) => x / s); });
  const clusters = new Array(segs.length).fill(-1); let c = 0;
  for (let i = 0; i < segs.length; i++) { if (clusters[i] >= 0) continue; clusters[i] = c; for (let j = i + 1; j < segs.length; j++) if (clusters[j] < 0 && dot(sf[i], sf[j]) > 0.82) clusters[j] = c; c++; }
  const segE = segs.map(([a, b]) => mean(energy, a, b)); const segLow = segs.map(([a, b]) => mean(lowN, a, b));
  const counts = new Array(c).fill(0); clusters.forEach((k) => counts[k]++);
  const hiE = pct(segE, 70); const medE = pct(segE, 50); const medLow = pct(segLow, 50);

  const builds: { start: number; end: number; drop: number }[] = [];
  for (const d of drops) {
    const i = bars.findIndex((b) => b >= d - 1e-6); let j = i;
    while (j > Math.max(0, i - 16) && lowN[j - 1] < 0.5 * Math.max(lowN[i], 0.01) + 0.25) j--;
    if (i - j >= 2) builds.push({ start: r3(bars[j]), end: r3(d), drop: r3(d) });
  }
  const labels = segs.map(([a], k) => {
    const e = segE[k]; const s = bars[a];
    if (k === 0 && e < medE * 1.05) return 'intro';
    if (k === segs.length - 1 && (e < medE * 1.05 || segLow[k] < medLow)) return 'outro';
    if (drops.some((d) => Math.abs(d - s) < 0.01)) return 'drop';
    if (builds.some((bd) => Math.abs(bd.start - s) < 1e-3 || (bd.start <= s && s < bd.end))) return 'build';
    if (e >= hiE) return 'chorus';
    if (e < medE * 0.75 && k > 0 && k < segs.length - 1) return 'breakdown';
    return 'verse';
  });
  const sections: Section[] = segs.map(([a, b], k) => ({ start: r3(bars[a]), end: r3(edges[b]), label: labels[k], energy: r3(segE[k]), cluster: clusters[k], repeats: counts[clusters[k]] }));
  return {
    sections, intro_end: r3(labels[0] === 'intro' ? edges[segs[0][1]] : bars[0]), outro_start: r3(labels[labels.length - 1] === 'outro' ? bars[segs[segs.length - 1][0]] : duration),
    drops: drops.map(r3), builds, phrase_offset, energy_curve: Array.from(energy, r3), low_curve: Array.from(lowN, r3),
  };
}
