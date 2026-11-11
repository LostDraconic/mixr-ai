/** Lyrics cache for the planner: fetches transcriptions, starts them when wanted, notices when they finish. */
import { api, type LyricsState } from '../api';
import type { Lyrics } from '../brain/types';

const cache = new Map<number, LyricsState>();
const inflight = new Set<number>();
let available: boolean | null = null;
let version = 0;
const listeners = new Set<() => void>();

export const lyricsVersion = () => version;
export function onLyricsChange(f: () => void): () => void { listeners.add(f); return () => listeners.delete(f); }
const bump = () => { version++; listeners.forEach((f) => f()); };

export async function lyricsAvailable(): Promise<boolean> {
  if (available == null) available = await api.lyricsStatus().then((s) => s.available).catch(() => false);
  return available;
}

/** Cached words for a track (null if none yet). Triggers a background refresh while a job is running. */
export function lyricsFor(id: number | null | undefined): Lyrics | null {
  if (id == null) return null;
  const s = cache.get(id);
  if (!s || s.status === 'queued' || s.status === 'running') void refresh(id);
  return s?.status === 'ready' ? s.data ?? null : null;
}

export function lyricsState(id: number): LyricsState | undefined { return cache.get(id); }

export async function refresh(id: number): Promise<LyricsState | undefined> {
  if (inflight.has(id)) return cache.get(id);
  inflight.add(id);
  try {
    const prev = cache.get(id)?.status;
    const s = await api.lyrics(id);
    cache.set(id, s);
    if (s.status !== prev) bump();
    if (s.status === 'queued' || s.status === 'running') setTimeout(() => void refresh(id), 3000);
    return s;
  } catch { return cache.get(id); } finally { inflight.delete(id); }
}

/** Start transcription (no-op if already done or not available here). */
export async function ensureLyrics(id: number, force = false): Promise<void> {
  if (!(await lyricsAvailable())) return;
  const cur = cache.get(id) ?? (await refresh(id));
  if (!force && cur && ['ready', 'queued', 'running'].includes(cur.status)) return;
  const s = await api.makeLyrics(id, force).catch(() => undefined);
  if (s) { cache.set(id, s); bump(); setTimeout(() => void refresh(id), 2000); }
}

export async function saveLyrics(id: number, words: Lyrics['words']): Promise<void> {
  const s = await api.putLyrics(id, words); cache.set(id, s); bump();
}
