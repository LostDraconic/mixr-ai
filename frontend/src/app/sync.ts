/** Keeps the store in sync with the backend library (polls while analysis/stems jobs are running). */
import { api } from '../api';
import type { Track } from '../brain/types';
import { useStore } from '../state/store';
import { rt } from './runtime';

let timer: number | null = null;

export async function refreshLibrary(): Promise<void> {
  try {
    const [tracks, playlists] = await Promise.all([api.tracks(), api.playlists()]);
    const st = useStore.getState();
    const local = st.tracks.filter((t) => t.local);
    st.set({ tracks: [...tracks.map(normalize), ...local], playlists, backendError: null });
    // keep the deck controllers' track objects fresh (analysis corrections, stems)
    for (const d of rt.decks ?? []) if (d.track) { const fresh = tracks.find((t) => t.id === d.track!.id); if (fresh) d.track = normalize(fresh); }
    schedule(tracks.some((t) => t.status === 'pending' || t.status === 'analyzing' || t.stems_status === 'running'));
  } catch (e) {
    useStore.getState().set({ backendError: String(e) });
    schedule(true, 4000);
  }
}

function normalize(t: Track): Track {
  return { ...t, cues: (t.cues ?? []).map((c) => (c == null || c < 0 ? (null as unknown as number) : c)) };
}

function schedule(active: boolean, ms = 1000): void {
  if (timer) window.clearTimeout(timer);
  timer = window.setTimeout(() => void refreshLibrary(), active ? ms : 8000);
}

export async function boot(): Promise<void> {
  try { useStore.getState().set({ backend: await api.health() }); } catch (e) { useStore.getState().set({ backendError: String(e) }); }
  await refreshLibrary();
}
