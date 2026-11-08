/** Plays offline-rendered previews on the live context, bypassing the decks. */
import { renderTransition, Rendered, toAudioBuffer } from '../audio/offline';
import type { Track, TransitionPlan } from '../brain/types';
import { rt } from './runtime';

let current: { src: AudioBufferSourceNode; id: string; started: number } | null = null;
const listeners = new Set<() => void>();
export const onPreviewChange = (f: () => void) => { listeners.add(f); return () => listeners.delete(f); };
const emit = () => listeners.forEach((f) => f());

export function playingPreview(): { id: string; elapsed: number } | null {
  return current ? { id: current.id, elapsed: rt.ctx.currentTime - current.started } : null;
}

export function stopPreview(): void {
  if (current) { try { current.src.stop(); } catch { /* already stopped */ } current = null; emit(); }
}

export async function playRendered(id: string, r: Rendered, offset = 0): Promise<void> {
  await rt.start();
  stopPreview();
  const src = rt.ctx.createBufferSource();
  src.buffer = toAudioBuffer(rt.ctx, r);
  const g = rt.ctx.createGain(); g.gain.value = 0.95;
  src.connect(g); g.connect(rt.ctx.destination);
  src.onended = () => { if (current?.src === src) { current = null; emit(); } };
  src.start(rt.ctx.currentTime + 0.03, offset);
  current = { src, id, started: rt.ctx.currentTime + 0.03 - offset };
  emit();
}

const renders = new Map<string, Promise<Rendered>>();
export function renderPlan(plan: TransitionPlan, out: Track, inn: Track, force = false): Promise<Rendered> {
  const key = plan.id;
  if (force) renders.delete(key);
  let p = renders.get(key);
  if (!p) { p = rt.start().then(() => renderTransition(plan, out, inn)); renders.set(key, p); p.catch(() => renders.delete(key)); }
  return p;
}
