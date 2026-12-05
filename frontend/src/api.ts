import type { Analysis, Lyrics, Track } from './brain/types';

export interface LyricsState { status: 'none' | 'queued' | 'running' | 'ready' | 'failed' | 'unavailable'; progress: number; error?: string | null; data?: Lyrics | null }
import { webApi } from './web/localApi';

export interface SongRequest {
  id: number; created: number; guest: string | null; text: string; note: string | null;
  track_id: number | null; match_id: number | null; status: 'new' | 'seen' | 'queued' | 'played' | 'declined';
  track?: { id: number; title: string; artist: string | null } | null;
}
export interface RequestsState {
  requests: SongRequest[]; accepting: boolean; event: string;
  share: { running: boolean; port?: number; urls: string[] };
}

interface SpotifyImportItem {
  title: string;
  artist: string;
  status: 'library' | 'downloaded' | 'skipped' | 'repeated';
  reason?: string;
  track_id?: number;
  source_url?: string;
  license_url?: string;
}

export interface SpotifyImportState {
  spotify_configured: boolean;
  job: {
    status: 'authorizing' | 'running' | 'complete' | 'failed';
    spotify_url: string;
    authorize_url?: string | null;
    name?: string;
    total: number;
    items: SpotifyImportItem[];
    truncated?: boolean;
    public?: boolean;
    playlist_id?: number | null;
    warning?: string;
    error?: string;
  } | null;
}

const SPOTIFY_PLAYLIST = '/api/playlists/spotify';
const SPOTIFY_DOWNLOAD = '/api/downloads/spotify';

async function spotifyImportRequest(path: string, init?: RequestInit): Promise<SpotifyImportState> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.detail || 'Couldn’t reach the Spotify importer.');
  }
  return response.json();
}

async function j<T>(r: Response): Promise<T> {
  if (!r.ok) throw new Error(`${r.status} ${await r.text().catch(() => '')}`);
  return r.json() as Promise<T>;
}

/** true in the website build (npm run build:web): no backend, everything runs in the browser */
export const WEB = !!import.meta.env.VITE_WEB;

const serverApi = {
  health: () => fetch('/api/health').then((r) => j<{ ok: boolean; demucs: boolean; ffmpeg: boolean; web?: boolean }>(r)),
  tracks: () => fetch('/api/tracks').then((r) => j<Track[]>(r)),
  track: (id: number) => fetch(`/api/tracks/${id}`).then((r) => j<Track>(r)),
  upload: (files: File[], playlistId?: number | null) => { const fd = new FormData(); files.forEach((f) => fd.append('files', f, f.name)); return fetch(`/api/tracks${playlistId ? `?playlist_id=${playlistId}` : ''}`, { method: 'POST', body: fd }).then((r) => j<(Track & { duplicate?: boolean; error?: string })[]>(r)); },
  demo: () => fetch('/api/demo', { method: 'POST' }).then((r) => j<Track[]>(r)),
  del: (id: number) => fetch(`/api/tracks/${id}`, { method: 'DELETE' }).then((r) => j(r)),
  patch: (id: number, body: Partial<Track>) => fetch(`/api/tracks/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => j<Track>(r)),
  reanalyze: (id: number) => fetch(`/api/tracks/${id}/analyze?force=true`, { method: 'POST' }).then((r) => j(r)),
  correct: (id: number, body: { bpm?: number; offset?: number; downbeat_shift?: number; time_signature?: number; key?: string }) =>
    fetch(`/api/tracks/${id}/analysis`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => j<Track & { analysis: Analysis }>(r)),
  stems: (id: number, prefer = 'auto') => fetch(`/api/tracks/${id}/stems?prefer=${prefer}`, { method: 'POST' }).then((r) => j<{ status: string }>(r)),
  playlists: () => fetch('/api/playlists').then((r) => j<{ id: number; name: string; track_ids: number[]; folder?: string | null }[]>(r)),
  spotifyImport: () => spotifyImportRequest(SPOTIFY_PLAYLIST),
  startSpotifyImport: (body: { url: string; spotify_sign_in?: boolean; spotify_client_id?: string }) =>
    spotifyImportRequest(SPOTIFY_PLAYLIST, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  clearSpotifyImport: () => spotifyImportRequest(SPOTIFY_PLAYLIST, { method: 'DELETE' }),
  spotifyDownload: () => spotifyImportRequest(SPOTIFY_DOWNLOAD),
  startSpotifyDownload: (url: string) =>
    spotifyImportRequest(SPOTIFY_DOWNLOAD, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) }),
  newPlaylist: (name: string, track_ids: number[] = []) => fetch('/api/playlists', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, track_ids }) }).then((r) => j<{ id: number }>(r)),
  putPlaylist: (id: number, body: { name?: string; track_ids?: number[]; add?: number[]; remove?: number[] }) => fetch(`/api/playlists/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => j(r)),
  delPlaylist: (id: number) => fetch(`/api/playlists/${id}`, { method: 'DELETE' }).then((r) => j(r)),
  requests: () => fetch('/api/requests').then((r) => j<RequestsState>(r)),
  requestSettings: (body: { accepting?: boolean; event?: string }) => fetch('/api/requests/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => j<Omit<RequestsState, 'requests'>>(r)),
  requestStatus: (id: number, status: SongRequest['status']) => fetch(`/api/requests/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status }) }).then((r) => j(r)),
  requestsSeen: () => fetch('/api/requests/seen', { method: 'POST' }).then((r) => j(r)),
  requestDelete: (id: number) => fetch(`/api/requests/${id}`, { method: 'DELETE' }).then((r) => j(r)),
  requestsClear: (doneOnly = true) => fetch(`/api/requests?done_only=${doneOnly}`, { method: 'DELETE' }).then((r) => j(r)),
  docs: <T>(kind: string) => fetch(`/api/docs/${kind}`).then((r) => j<{ id: number; name: string; data: T; created: number }[]>(r)),
  saveDoc: (kind: string, name: string, data: unknown) => fetch(`/api/docs/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, data }) }).then((r) => j<{ id: number }>(r)),
  delDoc: (kind: string, id: number) => fetch(`/api/docs/${kind}/${id}`, { method: 'DELETE' }).then((r) => j(r)),
  libraryFolder: () => fetch('/api/library/folder').then((r) => j<{ path: string }>(r)),
  libraryOpen: () => fetch('/api/library/open', { method: 'POST' }).then((r) => j<{ ok: boolean; path: string }>(r)),
  libraryScan: () => fetch('/api/library/scan', { method: 'POST' }).then((r) => j<{ added: number; removed: number; renamed: number; pending: number }>(r)),
  reveal: (id: number) => fetch(`/api/tracks/${id}/reveal`, { method: 'POST' }).then((r) => j<{ ok: boolean }>(r)),
  lyricsStatus: () => fetch('/api/lyrics/status').then((r) => j<{ available: boolean; model: string }>(r)),
  lyrics: (id: number) => fetch(`/api/tracks/${id}/lyrics`).then((r) => j<LyricsState>(r)),
  makeLyrics: (id: number, force = false) => fetch(`/api/tracks/${id}/lyrics?force=${force}`, { method: 'POST' }).then((r) => j<LyricsState>(r)),
  putLyrics: (id: number, words: Lyrics['words']) => fetch(`/api/tracks/${id}/lyrics`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ words }) }).then((r) => j<LyricsState>(r)),
};

export const api: typeof serverApi = WEB ? (webApi as unknown as typeof serverApi) : serverApi;
