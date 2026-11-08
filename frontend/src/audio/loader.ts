/** Decoding, caching and waveform-overview computation for tracks and stems. */
import type { Track } from '../brain/types';

export interface Decoded {
  left: Float32Array; right: Float32Array; duration: number; sampleRate: number;
  /** waveform overview: per 512-frame bin, peak of low / mid / high bands */
  wave: { low: Float32Array; mid: Float32Array; high: Float32Array; binFrames: number };
}

const cache = new Map<string, Promise<Decoded>>();
const order: string[] = [];
const MAX = 6;
let decodeCtx: BaseAudioContext | null = null;

export function setDecodeContext(ctx: BaseAudioContext): void { decodeCtx = ctx; }

const localFiles = new Map<number, File>();
export function registerLocalFile(id: number, f: File): void { localFiles.set(id, f); }

export function computeWave(left: Float32Array, right: Float32Array, sr: number, binFrames = 512): Decoded['wave'] {
  const n = Math.ceil(left.length / binFrames);
  const low = new Float32Array(n); const mid = new Float32Array(n); const high = new Float32Array(n);
  // one-pole crossovers (~200 Hz, ~2.5 kHz) are plenty for colouring a waveform
  const a1 = Math.exp((-2 * Math.PI * 200) / sr); const a2 = Math.exp((-2 * Math.PI * 2500) / sr);
  let lp1 = 0; let lp2 = 0;
  for (let b = 0; b < n; b++) {
    let pl = 0; let pm = 0; let ph = 0;
    const end = Math.min(left.length, (b + 1) * binFrames);
    for (let i = b * binFrames; i < end; i++) {
      const x = 0.5 * (left[i] + right[i]);
      lp1 = (1 - a1) * x + a1 * lp1;
      lp2 = (1 - a2) * x + a2 * lp2;
      const lo = Math.abs(lp1); const md = Math.abs(lp2 - lp1); const hi = Math.abs(x - lp2);
      if (lo > pl) pl = lo; if (md > pm) pm = md; if (hi > ph) ph = hi;
    }
    low[b] = pl; mid[b] = pm; high[b] = ph;
  }
  return { low, mid, high, binFrames };
}

async function decodeUrl(url: string, file?: File): Promise<Decoded> {
  if (!decodeCtx) throw new Error('audio not initialised');
  const data = file ? await file.arrayBuffer() : await fetch(url).then((r) => { if (!r.ok) throw new Error(`fetch ${url}: ${r.status}`); return r.arrayBuffer(); });
  return decodeData(data);
}

async function decodeData(data: ArrayBuffer): Promise<Decoded> {
  if (!decodeCtx) throw new Error('audio not initialised');
  const buf = await decodeCtx.decodeAudioData(data);
  const left = buf.getChannelData(0).slice();
  const right = (buf.numberOfChannels > 1 ? buf.getChannelData(1) : buf.getChannelData(0)).slice();
  return { left, right, duration: buf.duration, sampleRate: buf.sampleRate, wave: computeWave(left, right, buf.sampleRate) };
}

function cached(key: string, make: () => Promise<Decoded>): Promise<Decoded> {
  let p = cache.get(key);
  if (!p) {
    p = make();
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  const i = order.indexOf(key); if (i >= 0) order.splice(i, 1);
  order.push(key);
  while (order.length > MAX) { const k = order.shift()!; cache.delete(k); }
  return p;
}

export function loadTrackAudio(t: Track): Promise<Decoded> {
  if (import.meta.env.VITE_WEB && !localFiles.has(t.id)) return cached(`t${t.id}`, () => import('../web/localApi').then((m) => m.webAudioData(t.id)).then(decodeData));
  return cached(`t${t.id}`, () => decodeUrl(`/api/tracks/${t.id}/audio`, localFiles.get(t.id)));
}

export const STEM_NAMES = ['vocals', 'drums', 'bass', 'other'] as const;
export function loadStem(t: Track, name: (typeof STEM_NAMES)[number]): Promise<Decoded> {
  return cached(`s${t.id}${name}`, () => decodeUrl(`/api/tracks/${t.id}/stems/${name}`));
}
export function peekDecoded(id: number): Promise<Decoded> | undefined { return cache.get(`t${id}`); }
