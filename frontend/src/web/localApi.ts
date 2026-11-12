/**
 * The web version's "backend": the same API surface as api.ts, implemented in the browser.
 * The library lives in IndexedDB on the visitor's device; songs are analysed in a Web Worker and
 * never leave the computer. Demo tracks stream from the website with pre-computed analysis.
 */
import type { Analysis, Track } from '../brain/types';
import type { RequestsState, SongRequest } from '../api';
import { CAM_MAJ, CAM_MIN, NOTES, SR } from './analyze';

type Rec = Track & { src?: string };
interface Playlist { id: number; name: string; track_ids: number[] }
interface Doc { id: number; kind: string; name: string; data: unknown; created: number }

// ------------------------------------------------------------------ IndexedDB
let dbP: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  return (dbP ??= new Promise((res, rej) => {
    const r = indexedDB.open('mixr-web', 1);
    r.onupgradeneeded = () => { for (const s of ['tracks', 'audio', 'playlists', 'docs']) r.result.createObjectStore(s, { keyPath: s === 'audio' ? undefined : 'id' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
}
async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  return new Promise((res, rej) => { const q = fn(d.transaction(store, mode).objectStore(store)); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
}
const all = <T>(s: string) => tx<T[]>(s, 'readonly', (o) => o.getAll() as IDBRequest<T[]>);
const get = <T>(s: string, k: number) => tx<T | undefined>(s, 'readonly', (o) => o.get(k) as IDBRequest<T | undefined>);
const put = (s: string, v: unknown, k?: number) => tx(s, 'readwrite', (o) => (k === undefined ? o.put(v) : o.put(v, k)));
const del = (s: string, k: number) => tx(s, 'readwrite', (o) => o.delete(k));
async function nextId(s: string): Promise<number> { const keys = await tx<IDBValidKey[]>(s, 'readonly', (o) => o.getAllKeys()); return keys.reduce<number>((m, k) => Math.max(m, Number(k)), 0) + 1; }

// in-memory mirror of track records so progress polling is cheap
let mem: Map<number, Rec> | null = null;
async function tracksMap(): Promise<Map<number, Rec>> {
  if (!mem) { mem = new Map((await all<Rec>('tracks')).map((t) => [t.id, t])); for (const t of mem.values()) if (t.status === 'pending' || t.status === 'analyzing') enqueue(t.id); }
  return mem;
}
async function save(t: Rec, persist = true): Promise<void> { (await tracksMap()).set(t.id, t); if (persist) await put('tracks', t); }
const pub = (t: Rec): Track => { const { src: _src, ...rest } = t; return rest; };

// ------------------------------------------------------------------ audio
export async function webAudioData(id: number): Promise<ArrayBuffer> {
  const t = (await tracksMap()).get(id);
  if (t?.src) { const r = await fetch(t.src); if (!r.ok) throw new Error(`fetch ${t.src}: ${r.status}`); return r.arrayBuffer(); }
  const blob = await get<Blob>('audio', id);
  if (!blob) throw new Error('audio missing from this browser');
  return blob.arrayBuffer();
}

// ------------------------------------------------------------------ analysis queue (one at a time, in a worker)
const queue: number[] = [];
let running = false;
let worker: Worker | null = null;
function enqueue(id: number): void { if (!queue.includes(id)) queue.push(id); void pump(); }
async function pump(): Promise<void> {
  if (running) return;
  const id = queue.shift(); if (id === undefined) return;
  running = true;
  const map = await tracksMap(); const t = map.get(id);
  try {
    if (!t) return;
    await save({ ...t, status: 'analyzing', progress: 0.02, stage: 'Decoding audio' }, false);
    const data = await webAudioData(id);
    const buf = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(data);
    let peak = 0; for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i += 4) { const v = Math.abs(d[i]); if (v > peak) peak = v; } }
    const off = new OfflineAudioContext(2, Math.max(1, Math.ceil(buf.duration * SR)), SR);
    const s = off.createBufferSource(); s.buffer = buf; s.connect(off.destination); s.start();
    const rs = await off.startRendering();
    const L = rs.getChannelData(0).slice(); const R = (rs.numberOfChannels > 1 ? rs.getChannelData(1) : rs.getChannelData(0)).slice();
    worker ??= new Worker(new URL('./analyze.worker.ts', import.meta.url), { type: 'module' });
    const a = await new Promise<Analysis>((res, rej) => {
      worker!.onmessage = (e) => {
        const m = e.data; if (m.id !== id) return;
        if (m.error) rej(new Error(m.error));
        else if (m.done) res(m.done);
        else { const cur = map.get(id); if (cur) map.set(id, { ...cur, progress: 0.1 + 0.9 * m.progress, stage: m.stage }); }
      };
      worker!.postMessage({ id, L, R, peakDb: 20 * Math.log10(peak + 1e-9) }, [L.buffer, R.buffer]);
    });
    const cur = map.get(id) ?? t;
    await save({ ...cur, status: a.bpm ? 'ready' : 'partial', progress: 1, stage: 'Done', analysis: a, duration: a.duration, genre: cur.genre ?? a.genre ?? null });
  } catch (e) {
    const cur = map.get(id); if (cur) await save({ ...cur, status: 'failed', progress: 0, stage: null, error: String(e) });
  } finally { running = false; void pump(); }
}

function titleFrom(name: string): { title: string; artist: string | null } {
  const base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const m = base.match(/^(.+?)\s+-\s+(.+)$/);
  return m ? { artist: m[1].trim(), title: m[2].trim() } : { title: base, artist: null };
}
function newRec(id: number, filename: string, extra: Partial<Rec> = {}): Rec {
  return { id, ...titleFrom(filename), album: null, genre: null, duration: null, filename, status: 'pending', progress: 0, stage: 'Queued', error: null, analysis: null, stems_status: 'none', stems_kind: null, stems_progress: 0, rating: 0, cues: [], added: Date.now() / 1000, ...extra };
}

function regrid(a: Analysis, b: { bpm?: number; offset?: number; downbeat_shift?: number; time_signature?: number }): Analysis {
  const bpm = Number(b.bpm || a.bpm || 120); const meter = Number(b.time_signature || a.time_signature || 4);
  const period = 60 / bpm; let start = b.offset != null ? Number(b.offset) : (a.downbeats[0] ?? a.beats[0] ?? 0);
  if (b.downbeat_shift) start += b.downbeat_shift * period;
  while (start - period * meter >= 0) start -= period * meter;
  const beats: number[] = []; for (let t = start; t <= a.duration; t += period) beats.push(Math.round(t * 1e4) / 1e4);
  const downbeats = beats.filter((_, i) => i % meter === 0);
  const off = a.phrase_offset ?? 0;
  return { ...a, bpm: Math.round(bpm * 1000) / 1000, beats, downbeats, time_signature: meter, phrases: downbeats.filter((_, i) => i >= off && (i - off) % 8 === 0), tempo_stable: true, user_corrected: true };
}

const noRequests: RequestsState = { requests: [], accepting: false, event: '', share: { running: false, urls: [] } };

export const webApi = {
  health: async () => ({ ok: true, demucs: false, ffmpeg: false, web: true }),
  tracks: async () => [...(await tracksMap()).values()].sort((a, b) => a.id - b.id).map(pub),
  track: async (id: number) => { const t = (await tracksMap()).get(id); if (!t) throw new Error('404'); return pub(t); },
  upload: async (files: File[], _playlistId?: number | null) => {
    const out: (Track & { duplicate?: boolean })[] = [];
    const map = await tracksMap();
    for (const f of files) {
      const dup = [...map.values()].find((t) => !t.src && t.filename === f.name && t.added && (t as Rec & { size?: number }).size === f.size);
      if (dup) { out.push({ ...pub(dup), duplicate: true }); continue; }
      const id = await nextId('tracks');
      await put('audio', f, id);
      const t = { ...newRec(id, f.name), size: f.size } as Rec;
      await save(t); out.push(pub(t)); enqueue(id);
    }
    return out;
  },
  demo: async () => {
    const list = await fetch('demo/index.json').then((r) => r.json()) as { file: string; title: string; artist: string; genre: string; duration: number; analysis: Analysis }[];
    const map = await tracksMap(); const out: Track[] = [];
    for (const d of list) {
      if ([...map.values()].some((t) => t.src === `demo/${d.file}`)) continue;
      const t = newRec(await nextId('tracks'), d.file, { title: d.title, artist: d.artist, genre: d.genre, duration: d.duration, analysis: d.analysis, status: 'ready', progress: 1, stage: 'Done', src: `demo/${d.file}` });
      await save(t); out.push(pub(t));
    }
    return out;
  },
  del: async (id: number) => { (await tracksMap()).delete(id); await del('tracks', id); await del('audio', id); return { ok: true }; },
  patch: async (id: number, body: Partial<Track>) => { const t = (await tracksMap()).get(id); if (!t) throw new Error('404'); const n = { ...t, ...body, id }; await save(n); return pub(n); },
  reanalyze: async (id: number) => { const t = (await tracksMap()).get(id); if (t && !t.src) { await save({ ...t, status: 'pending', progress: 0, stage: 'Queued' }); enqueue(id); } return { ok: true }; },
  correct: async (id: number, body: { bpm?: number; offset?: number; downbeat_shift?: number; time_signature?: number; key?: string }) => {
    const t = (await tracksMap()).get(id); if (!t?.analysis) throw new Error('track has no analysis yet');
    let a = t.analysis;
    if (['bpm', 'offset', 'downbeat_shift', 'time_signature'].some((k) => k in body)) a = regrid(a, body);
    if (body.key) {
      const k = body.key.trim().toUpperCase();
      let note: string | undefined; let mode: 'major' | 'minor' = 'major';
      const hit = Object.entries(CAM_MAJ).find(([, v]) => v === k) ?? Object.entries(CAM_MIN).find(([, v]) => v === k);
      if (hit) { note = hit[0]; mode = CAM_MAJ[hit[0]] === k ? 'major' : 'minor'; } else {
        const m = body.key.trim().match(/^([A-Ga-g][#b]?)\s*(m|min|minor|maj|major)?$/i);
        if (m) { note = m[1][0].toUpperCase() + m[1].slice(1); mode = m[2] && /^m(in(or)?)?$/i.test(m[2]) ? 'minor' : 'major'; }
      }
      if (!note || !NOTES.includes(note)) throw new Error('unknown key');
      a = { ...a, key: { name: `${note} ${mode}`, note, mode, camelot: (mode === 'major' ? CAM_MAJ : CAM_MIN)[note], confidence: 1 }, user_corrected: true };
    }
    const n = { ...t, analysis: a }; await save(n); return pub(n) as Track & { analysis: Analysis };
  },
  stems: async (_id: number, _prefer = 'auto'): Promise<{ status: string }> => { throw new Error('Stem separation needs the desktop app (download it from the website).'); },
  playlists: async () => (await all<Playlist>('playlists')).sort((a, b) => a.id - b.id),
  newPlaylist: async (name: string, track_ids: number[] = []) => { const id = await nextId('playlists'); await put('playlists', { id, name, track_ids }); return { id }; },
  putPlaylist: async (id: number, body: { name?: string; track_ids?: number[]; add?: number[]; remove?: number[] }) => {
    const p = await get<Playlist>('playlists', id); if (!p) return { ok: true };
    const { add, remove, ...rest } = body;
    let ids = rest.track_ids ?? p.track_ids;
    if (remove?.length) ids = ids.filter((t) => !remove.includes(t));
    if (add?.length) ids = [...ids, ...add.filter((t) => !ids.includes(t))];
    await put('playlists', { ...p, ...rest, track_ids: ids }); return { ok: true };
  },
  delPlaylist: async (id: number) => { await del('playlists', id); return { ok: true }; },
  requests: async () => noRequests,
  requestSettings: async (_b: { accepting?: boolean; event?: string }) => { const { requests: _r, ...rest } = noRequests; return rest; },
  requestStatus: async (_id: number, _s: SongRequest['status']) => ({ ok: true }),
  requestsSeen: async () => ({ ok: true }),
  requestDelete: async (_id: number) => ({ ok: true }),
  requestsClear: async (_d = true) => ({ ok: true }),
  docs: async <T>(kind: string) => (await all<Doc>('docs')).filter((d) => d.kind === kind).sort((a, b) => b.created - a.created) as { id: number; name: string; data: T; created: number }[],
  saveDoc: async (kind: string, name: string, data: unknown) => { const id = await nextId('docs'); await put('docs', { id, kind, name, data, created: Date.now() / 1000 }); return { id }; },
  delDoc: async (_kind: string, id: number) => { await del('docs', id); return { ok: true }; },
  // the browser version keeps songs inside the browser: there is no folder to open
  libraryFolder: async () => ({ path: '' }),
  libraryOpen: async (): Promise<never> => { throw new Error('Opening the music folder needs the desktop app.'); },
  libraryScan: async () => ({ added: 0, removed: 0, renamed: 0, pending: 0 }),
  reveal: async (_id: number): Promise<never> => { throw new Error('Needs the desktop app.'); },
  // lyrics transcription runs a local Whisper model in the desktop app; the browser version has none
  lyricsStatus: async () => ({ available: false, model: 'desktop app only' }),
  lyrics: async (_id: number) => ({ status: 'unavailable' as const, progress: 0 }),
  makeLyrics: async (_id: number, _force = false): Promise<never> => { throw new Error('Lyrics transcription (wordplay) needs the desktop app.'); },
  putLyrics: async (_id: number, _w: unknown): Promise<never> => { throw new Error('Lyrics need the desktop app.'); },
};
