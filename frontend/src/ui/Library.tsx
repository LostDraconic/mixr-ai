import { useEffect, useMemo, useRef, useState } from 'react';
import { api, WEB } from '../api';
import { refreshLibrary } from '../app/sync';
import { rt } from '../app/runtime';
import { fmtTime, harmonicScore, tempoScore } from '../brain/music';
import type { Track } from '../brain/types';
import { useStore } from '../state/store';
import { camelotColor } from './controls';
import { LyricsEditor } from './LyricsEditor';
import { SpotifyImport } from './SpotifyImport';

type SortKey = 'added' | 'title' | 'artist' | 'bpm' | 'key' | 'energy' | 'compat' | 'duration';
type GroupKey = 'none' | 'artist' | 'bpm' | 'key' | 'letter';
type View = { kind: 'all' } | { kind: 'recent' } | { kind: 'attention' } | { kind: 'artist'; name: string } | { kind: 'playlist'; id: number };

export function compatibility(a: Track | undefined, b: Track): number {
  const A = a?.analysis; const B = b.analysis;
  if (!A?.bpm || !B?.bpm) return 0;
  return Math.round(100 * (0.45 * tempoScore(A.bpm, B.bpm, 0.08) + 0.4 * harmonicScore(A.key?.camelot, B.key?.camelot) + 0.15 * (1 - Math.abs(A.energy - B.energy) / 9)));
}

const UNKNOWN = 'Unknown artist';

/**
 * The artist to file a song under. Uses the file's artist tag; for untagged "X - Y" names, the side that is a
 * known artist elsewhere in the library. Never guesses beyond that (fix it with ✎).
 */
function artistsOf(tracks: Track[]): Map<number, string> {
  const known = new Set<string>();
  for (const t of tracks) if (t.artist && t.artist !== 'MIXR Demo') for (const a of t.artist.split(/\s*(?:,|\/|&| feat\.? | ft\.? | x )\s*/i)) if (a.trim()) known.add(a.trim().toLowerCase());
  const out = new Map<number, string>();
  for (const t of tracks) {
    if (t.artist) { out.set(t.id, t.artist.split(/\s*[,/]\s*/)[0].trim() || t.artist); continue; }
    const parts = t.title.split(/\s+[-–—]\s+/);
    if (parts.length === 2) {
      const [l, r] = parts.map((x) => x.trim());
      if (known.has(l.toLowerCase())) { out.set(t.id, l); continue; }
      if (known.has(r.toLowerCase())) { out.set(t.id, r); continue; }
    }
    out.set(t.id, UNKNOWN);
  }
  return out;
}

const BPM_CHIPS: { label: string; lo: number; hi: number }[] = [
  { label: '< 90', lo: 0, hi: 90 }, { label: '90–105', lo: 90, hi: 105 }, { label: '105–120', lo: 105, hi: 120 },
  { label: '120–130', lo: 120, hi: 130 }, { label: '130–150', lo: 130, hi: 150 }, { label: '150+', lo: 150, hi: 999 },
];

function FixModal({ track, onClose }: { track: Track; onClose: () => void }) {
  const a = track.analysis;
  const [title, setTitle] = useState(track.title);
  const [artist, setArtist] = useState(track.artist ?? '');
  const [bpm, setBpm] = useState(String(a?.bpm ?? ''));
  const [key, setKey] = useState(a?.key?.camelot ?? '');
  const [shift, setShift] = useState(0);
  const save = async () => {
    try {
      if (title !== track.title || artist !== (track.artist ?? '')) await api.patch(track.id, { title: title.trim() || track.title, artist: artist.trim() || null });
      if (a && (Number(bpm) !== a.bpm || key !== a.key?.camelot || shift)) await api.correct(track.id, { bpm: Number(bpm) !== a.bpm ? Number(bpm) : undefined, key: key !== a.key?.camelot ? key : undefined, downbeat_shift: shift || undefined });
      await refreshLibrary(); onClose(); useStore.getState().notify('Saved');
    } catch (e) { useStore.getState().notify(String(e), 'error'); }
  };
  const swap = () => { const parts = title.split(/\s+[-–—]\s+/); if (parts.length === 2) { setArtist(parts[0]); setTitle(parts[1]); } };
  const swapR = () => { const parts = title.split(/\s+[-–—]\s+/); if (parts.length === 2) { setTitle(parts[0]); setArtist(parts[1]); } };
  const hasDash = /\s[-–—]\s/.test(title);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div className="panel fade-in w-[420px] p-4" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 text-sm font-bold">Edit song — {track.title}</div>
        <div className="grid grid-cols-2 gap-3">
          <label className="col-span-2 flex flex-col gap-1"><span className="label">Title</span><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></label>
          <label className="col-span-2 flex flex-col gap-1"><span className="label">Artist</span><input className="input" value={artist} placeholder="Unknown artist" onChange={(e) => setArtist(e.target.value)} /></label>
          {hasDash && !artist && (
            <div className="col-span-2 flex flex-wrap items-center gap-1 text-[10px] text-ink-400">Title looks like two parts:
              <button className="btn !py-0" onClick={swap}>“Artist - Title”</button><button className="btn !py-0" onClick={swapR}>“Title - Artist”</button></div>
          )}
          {a && <>
            <label className="flex flex-col gap-1"><span className="label">BPM</span><input className="input num" value={bpm} onChange={(e) => setBpm(e.target.value)} /></label>
            <label className="flex flex-col gap-1"><span className="label">Key (Camelot or name)</span><input className="input num" value={key} onChange={(e) => setKey(e.target.value)} /></label>
          </>}
        </div>
        {a && <>
          <div className="mt-3 flex items-center gap-2">
            <span className="label">Downbeat</span>
            <button className="btn" onClick={() => setShift(shift - 1)}>◀ beat</button>
            <span className="num w-8 text-center text-xs">{shift > 0 ? '+' : ''}{shift}</span>
            <button className="btn" onClick={() => setShift(shift + 1)}>beat ▶</button>
            <button className="btn" onClick={() => setBpm(String((Number(bpm) * 2).toFixed(2)))}>×2</button>
            <button className="btn" onClick={() => setBpm(String((Number(bpm) / 2).toFixed(2)))}>÷2</button>
          </div>
          <div className="mt-2 flex gap-2"><button className="btn" onClick={() => void api.reanalyze(track.id).then(refreshLibrary)}>Re-analyze</button></div>
          <p className="mt-2 text-[10px] text-ink-400">BPM/key corrections rebuild a constant beat grid and are kept when the track is re-analyzed.</p>
        </>}
        <div className="mt-4 flex justify-end gap-2"><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-on-b" onClick={save}>Save</button></div>
      </div>
    </div>
  );
}

/** Song ids carried by a drag: every selected song when the dragged one is selected, else just that one. */
function dragIds(e: React.DragEvent): number[] {
  try { const many = JSON.parse(e.dataTransfer.getData('text/mixr-tracks') || '[]'); if (Array.isArray(many) && many.length) return many.map(Number); } catch { /* single */ }
  const one = Number(e.dataTransfer.getData('text/mixr-track'));
  return one ? [one] : [];
}

export function Library() {
  const tracks = useStore((s) => s.tracks);
  const playlists = useStore((s) => s.playlists);
  const decks = useStore((s) => s.decks);
  const queue = useStore((s) => s.ai.queue);
  const [view, setView] = useState<View>({ kind: 'all' });
  const [q, setQ] = useState('');
  const [artistQ, setArtistQ] = useState('');
  const [sort, setSort] = useState<SortKey>('added');
  const [desc, setDesc] = useState(true);
  const [group, setGroup] = useState<GroupKey>('none');
  const [bpmChip, setBpmChip] = useState<number | null>(null);
  const [keyMode, setKeyMode] = useState<'all' | 'A' | 'B'>('all');
  const [energyMin, setEnergyMin] = useState(0);
  const [genre, setGenre] = useState('');
  const [compatDeck, setCompatDeck] = useState<0 | 1>(0);
  const [fix, setFix] = useState<Track | null>(null);
  const [lyr, setLyr] = useState<Track | null>(null);
  const [spotifyImport, setSpotifyImport] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState('');
  const [folder, setFolder] = useState('');
  const [picked, setPicked] = useState<number[]>([]);          // multi-selection (Ctrl / Shift click)
  const [menuFor, setMenuFor] = useState<number[] | null>(null); // "add to playlist" menu for these songs
  const [dropOn, setDropOn] = useState<string>('');               // highlighted drop target
  const [dragRow, setDragRow] = useState<number | null>(null);   // reordering inside a playlist
  useEffect(() => { setPicked([]); }, [view]);                   // a selection belongs to the list it was made in
  const fileRef = useRef<HTMLInputElement>(null);
  const ref = tracks.find((t) => t.id === decks[compatDeck].trackId);
  const genres = useMemo(() => [...new Set(tracks.map((t) => t.genre).filter(Boolean))].sort() as string[], [tracks]);
  const artistOf = useMemo(() => artistsOf(tracks), [tracks]);
  const artists = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of tracks) { const a = artistOf.get(t.id) ?? UNKNOWN; m.set(a, (m.get(a) ?? 0) + 1); }
    return [...m.entries()].sort((x, y) => (x[0] === UNKNOWN ? 1 : y[0] === UNKNOWN ? -1 : x[0].localeCompare(y[0], undefined, { sensitivity: 'base' })));
  }, [tracks, artistOf]);
  useEffect(() => { if (!WEB) void api.libraryFolder().then((r) => setFolder(r.path)).catch(() => undefined); }, []);

  const attention = (t: Track) => t.status !== 'ready';
  const rows = useMemo(() => {
    let r = tracks;
    if (view.kind === 'playlist') { const p = playlists.find((x) => x.id === view.id); r = (p?.track_ids ?? []).map((id) => tracks.find((t) => t.id === id)).filter(Boolean) as Track[]; }
    if (view.kind === 'recent') { const cut = Math.max(...tracks.map((t) => t.added ?? 0)) - 7 * 86400; r = r.filter((t) => (t.added ?? 0) >= cut); }
    if (view.kind === 'attention') r = r.filter(attention);
    if (view.kind === 'artist') r = r.filter((t) => artistOf.get(t.id) === view.name);
    const s = q.trim().toLowerCase();
    if (s) { const words = s.split(/\s+/); r = r.filter((t) => { const hay = `${t.title} ${t.artist ?? ''} ${artistOf.get(t.id) ?? ''} ${t.album ?? ''} ${t.genre ?? ''} ${t.analysis?.key?.camelot ?? ''} ${t.filename}`.toLowerCase(); return words.every((w) => hay.includes(w)); }); }
    if (bpmChip != null) { const c = BPM_CHIPS[bpmChip]; r = r.filter((t) => (t.analysis?.bpm ?? -1) >= c.lo && (t.analysis?.bpm ?? -1) < c.hi); }
    if (energyMin) r = r.filter((t) => (t.analysis?.energy ?? 0) >= energyMin);
    if (genre) r = r.filter((t) => t.genre === genre);
    if (keyMode !== 'all') {
      const k = tracks.find((t) => t.id === decks[keyMode === 'A' ? 0 : 1].trackId)?.analysis?.key?.camelot;
      if (k) r = r.filter((t) => harmonicScore(k, t.analysis?.key?.camelot) >= 0.85);
    }
    if (view.kind !== 'playlist' || sort !== 'added') {
      const val = (t: Track): number | string => {
        switch (sort) {
          case 'title': return t.title.toLowerCase();
          case 'artist': return `${(artistOf.get(t.id) ?? '~').toLowerCase()} ${t.title.toLowerCase()}`;
          case 'bpm': return t.analysis?.bpm ?? 0;
          case 'key': { const c = t.analysis?.key?.camelot ?? '99Z'; return parseInt(c, 10) * 2 + (c.endsWith('B') ? 1 : 0); }
          case 'energy': return t.analysis?.energy ?? 0;
          case 'compat': return compatibility(ref, t);
          case 'duration': return t.duration ?? 0;
          default: return t.added ?? t.id;
        }
      };
      r = [...r].sort((x, y) => { const a = val(x); const b = val(y); const c = a < b ? -1 : a > b ? 1 : 0; return desc ? -c : c; });
    }
    return r;
  }, [tracks, playlists, view, q, sort, desc, bpmChip, energyMin, genre, keyMode, decks, ref, artistOf]);

  // grouped view: section headers inside the table
  const groupOf = (t: Track): string => {
    switch (group) {
      case 'artist': return artistOf.get(t.id) ?? UNKNOWN;
      case 'bpm': { const b = t.analysis?.bpm; if (!b) return 'No BPM yet'; const c = BPM_CHIPS.find((x) => b >= x.lo && b < x.hi); return `${c?.label ?? ''} BPM`; }
      case 'key': return t.analysis?.key?.camelot ? `Key ${t.analysis.key.camelot}` : 'No key yet';
      case 'letter': { const ch = t.title.trim()[0]?.toUpperCase() ?? '#'; return /[A-Z]/.test(ch) ? ch : '#'; }
      default: return '';
    }
  };
  const grouped = useMemo(() => {
    if (group === 'none') return [{ name: '', items: rows }];
    const m = new Map<string, Track[]>();
    for (const t of rows) { const g = groupOf(t); if (!m.has(g)) m.set(g, []); m.get(g)!.push(t); }
    const keys = [...m.keys()];
    if (group === 'artist' || group === 'letter') keys.sort((a, b) => (a === UNKNOWN || a === '#' ? 1 : b === UNKNOWN || b === '#' ? -1 : a.localeCompare(b)));
    if (group === 'bpm') keys.sort((a, b) => (parseInt(a.replace(/\D.*/, ''), 10) || 999) - (parseInt(b.replace(/\D.*/, ''), 10) || 999));
    if (group === 'key') keys.sort((a, b) => (parseInt(a.slice(4), 10) || 99) - (parseInt(b.slice(4), 10) || 99) || a.localeCompare(b));
    return keys.map((k) => ({ name: k, items: m.get(k)! }));
  }, [rows, group, artistOf]); // eslint-disable-line react-hooks/exhaustive-deps

  // the controller's browse knob walks this list; LOAD buttons load the highlighted track
  const selected = useStore((s) => s.lib.selected);
  useEffect(() => {
    const order = grouped.flatMap((g) => g.items.map((t) => t.id));
    const cur = useStore.getState().lib;
    if (cur.order.join(',') !== order.join(',')) useStore.getState().set({ lib: { order, selected: cur.selected } });
  }, [grouped]);
  useEffect(() => { if (selected != null) document.getElementById(`trk-${selected}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [selected]);

  const upload = async (files: File[]) => {
    const audio = files.filter((f) => /\.(mp3|wav|flac|ogg|oga|m4a|aac|aif|aiff|opus)$/i.test(f.name));
    if (!audio.length) return;
    setBusy(`Adding ${audio.length} song${audio.length > 1 ? 's' : ''}…`);
    try {
      const res = await api.upload(audio, view.kind === 'playlist' ? view.id : null);
      const dup = res.filter((r) => r.duplicate).length;
      const into = view.kind === 'playlist' ? ` to “${playlists.find((p) => p.id === view.id)?.name}”` : '';
      useStore.getState().notify(`Added ${res.length - dup} song(s)${into}${dup ? `, ${dup} already in your library${into ? ' (added to the playlist)' : ''}` : ''}`);
      await refreshLibrary();
    } catch (e) { useStore.getState().notify(`Adding songs failed: ${e}`, 'error'); }
    setBusy('');
  };
  const addTo = async (pid: number, ids: number[]) => {
    const p = playlists.find((x) => x.id === pid); if (!p || !ids.length) return;
    const add = ids.filter((id) => !p.track_ids.includes(id));
    if (!add.length) { useStore.getState().notify(`Already in “${p.name}”`); return; }
    setBusy(`Adding to ${p.name}…`);
    try { await api.putPlaylist(pid, { add }); await refreshLibrary(); useStore.getState().notify(`Added ${add.length} song${add.length > 1 ? 's' : ''} to “${p.name}”`); }
    catch (e) { useStore.getState().notify(String(e), 'error'); }
    setBusy('');
  };
  const newPl = async (ids: number[]) => {
    const n = prompt(ids.length ? `New playlist with ${ids.length} song${ids.length > 1 ? 's' : ''} — name:` : 'Playlist name'); if (!n) return;
    try { const r = await api.newPlaylist(n, ids); await refreshLibrary(); setView({ kind: 'playlist', id: r.id }); }
    catch (e) { useStore.getState().notify(String(e), 'error'); }
  };
  const renamePl = async (pid: number, old: string) => {
    const n = prompt('Rename playlist', old); if (!n || n === old) return;
    try { await api.putPlaylist(pid, { name: n }); await refreshLibrary(); } catch (e) { useStore.getState().notify(String(e), 'error'); }
  };
  const removeFromPl = async (ids: number[]) => {
    if (view.kind !== 'playlist') return;
    const p = playlists.find((x) => x.id === view.id); if (!p) return;
    await api.putPlaylist(p.id, { remove: ids }); await refreshLibrary(); setPicked([]);
  };
  const openFolder = async () => { try { await api.libraryOpen(); } catch (e) { useStore.getState().notify(String(e), 'error'); } };
  const rescan = async () => {
    setBusy('Checking the music folder…');
    try { const r = await api.libraryScan(); await refreshLibrary(); useStore.getState().notify(`Music folder: ${r.added} added, ${r.removed} removed${r.renamed ? `, ${r.renamed} renamed` : ''}${r.pending ? `, ${r.pending} still copying` : ''}`); }
    catch (e) { useStore.getState().notify(String(e), 'error'); }
    setBusy('');
  };

  const totalSec = rows.reduce((s, t) => s + (t.analysis?.duration ?? t.duration ?? 0), 0);
  const bpms = rows.map((t) => t.analysis?.bpm).filter(Boolean) as number[];
  const fmtLong = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : `${Math.round(s / 60)} min`);
  const viewName = view.kind === 'all' ? 'All songs' : view.kind === 'recent' ? 'Recently added' : view.kind === 'attention' ? 'Needs attention' : view.kind === 'artist' ? view.name : playlists.find((p) => p.id === view.id)?.name ?? 'Playlist';
  const same = (v: View) => JSON.stringify(v) === JSON.stringify(view);
  const navBtn = (v: View, label: string, count: number) => (
    <button className={`flex items-center gap-2 rounded px-2 py-1 text-left text-xs ${same(v) ? 'bg-ink-700 text-white' : 'text-ink-300 hover:bg-ink-800'}`} onClick={() => setView(v)}>
      <span className="flex-1 truncate">{label}</span><span className="num text-[10px] text-ink-400">{count}</span>
    </button>
  );
  const sortHead = (k: SortKey, label: string, cls = '') => (
    <th className={`cursor-pointer px-2 py-1.5 text-left label hover:text-ink-100 ${cls}`} onClick={() => { if (sort === k) setDesc(!desc); else { setSort(k); setDesc(!['title', 'artist', 'key'].includes(k)); } }}>
      {label}{sort === k ? (desc ? ' ▾' : ' ▴') : ''}
    </th>
  );
  const recentCount = useMemo(() => { const cut = Math.max(0, ...tracks.map((t) => t.added ?? 0)) - 7 * 86400; return tracks.filter((t) => (t.added ?? 0) >= cut).length; }, [tracks]);
  const shownArtists = artists.filter(([a]) => !artistQ || a.toLowerCase().includes(artistQ.toLowerCase()));

  const row = (t: Track) => {
    const a = t.analysis; const comp = compatibility(ref, t);
    const inQueue = queue.includes(t.id);
    const art = artistOf.get(t.id);
    return (
      <tr key={t.id} id={`trk-${t.id}`} draggable
        onDragStart={(e) => {
          const ids = picked.includes(t.id) ? picked : [t.id];
          e.dataTransfer.setData('text/mixr-track', String(t.id)); e.dataTransfer.setData('text/mixr-tracks', JSON.stringify(ids)); e.dataTransfer.effectAllowed = 'copyMove';
          if (view.kind === 'playlist') setDragRow(t.id);
        }}
        onDragEnd={() => { setDragRow(null); setDropOn(''); }}
        onDragOver={(e) => { if (view.kind === 'playlist' && dragRow != null && dragRow !== t.id) { e.preventDefault(); setDropOn(`row-${t.id}`); } }}
        onDrop={(e) => {
          if (view.kind !== 'playlist' || dragRow == null) return;
          e.preventDefault(); e.stopPropagation();
          const p = playlists.find((x) => x.id === view.id); if (!p) return;
          const moving = picked.includes(dragRow) ? picked : [dragRow];
          const rest = p.track_ids.filter((x) => !moving.includes(x));
          const at = rest.indexOf(t.id);
          rest.splice(at < 0 ? rest.length : at, 0, ...moving.filter((x) => p.track_ids.includes(x)));
          setDragRow(null); setDropOn('');
          void api.putPlaylist(p.id, { track_ids: rest }).then(refreshLibrary);
        }}
        onClick={(e) => {
          if (e.ctrlKey || e.metaKey) setPicked((x) => (x.includes(t.id) ? x.filter((y) => y !== t.id) : [...x, t.id]));
          else if (e.shiftKey && selected != null) { const order = grouped.flatMap((g) => g.items.map((x) => x.id)); const a = order.indexOf(selected); const b = order.indexOf(t.id); setPicked(order.slice(Math.min(a, b), Math.max(a, b) + 1)); }
          else setPicked([]);
          useStore.getState().set({ lib: { order: useStore.getState().lib.order, selected: t.id } });
        }}
        onDoubleClick={() => void rt.start().then(() => rt.decks[decks[0].trackId ? 1 : 0].load(t))}
        title={t.filename}
        className={`cursor-grab border-b border-ink-800 hover:bg-ink-800/70 ${picked.includes(t.id) ? 'bg-deckB/25' : selected === t.id ? 'bg-deckB/15 outline outline-1 outline-deckB/50' : ''} ${dropOn === `row-${t.id}` ? 'border-t-2 border-t-deckB' : ''}`}>
        <td className="max-w-0 px-2 py-1">
          <div className="truncate font-semibold text-ink-100">{t.title}</div>
          <div className="truncate text-[10px] text-ink-400">
            {art && art !== UNKNOWN
              ? <button className="hover:text-white hover:underline" onClick={(e) => { e.stopPropagation(); setView({ kind: 'artist', name: art }); }}>{t.artist ?? art}</button>
              : <span className="italic">Unknown artist</span>}
            {t.album ? <span> · {t.album}</span> : null}
          </div>
          {t.source_url && t.license_url && (
            <div className="truncate text-[10px] text-ink-400" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
              <a className="underline hover:text-white" href={t.source_url} target="_blank" rel="noreferrer">Jamendo</a>
              {' · '}<a className="underline hover:text-white" href={t.license_url} target="_blank" rel="noreferrer">License</a>
            </div>
          )}
        </td>
        <td className="num px-2">{a?.bpm ? a.bpm.toFixed(1) : '—'}{a?.tempo_stable === false && <span className="ml-1 text-amber" title="variable tempo">~</span>}</td>
        <td className="num px-2 font-bold" style={{ color: camelotColor(a?.key?.camelot) }}>{a?.key?.camelot ?? '—'}</td>
        <td className="px-2"><div className="flex items-center gap-1"><div className="h-1.5 w-12 rounded bg-ink-700"><div className="h-full rounded bg-gradient-to-r from-deckA to-hot" style={{ width: `${((a?.energy ?? 0) / 10) * 100}%` }} /></div><span className="num text-[10px] text-ink-300">{a?.energy?.toFixed(1) ?? ''}</span></div></td>
        <td className="truncate px-2 text-ink-300">{t.genre ?? '—'}</td>
        <td className="num px-2 text-ink-300">{fmtTime(a?.duration ?? t.duration ?? NaN)}</td>
        <td className="px-2">{ref && a ? <span className={`num font-bold ${comp >= 80 ? 'text-mint' : comp >= 60 ? 'text-amber' : 'text-ink-400'}`}>{comp}%</span> : <span className="text-ink-500">—</span>}</td>
        <td className="px-2">
          {t.status === 'ready' ? <span className="text-mint">●</span> : t.status === 'failed' ? <span className="text-hot" title={t.error ?? ''}>failed</span> : t.status === 'partial' ? <span className="text-amber" title={t.error ?? ''}>partial</span> :
            <div title={t.stage ?? ''}><div className="text-[9px] text-ink-300">{t.stage ?? 'queued'}</div><div className="h-1 w-20 rounded bg-ink-700"><div className="h-full rounded bg-deckB transition-all" style={{ width: `${t.progress * 100}%` }} /></div></div>}
          {t.stems_status === 'ready' && <span className="ml-1 chip !px-1 !py-0" title={t.stems_kind === 'demucs' ? 'Demucs stems' : 'Approximate DSP stems'}>{t.stems_kind === 'demucs' ? 'STEMS' : 'stems~'}</span>}
        </td>
        <td className="px-1 text-right">
          <div className="flex justify-end gap-0.5">
            <button className="btn btn-a !px-1.5 !py-0" onClick={() => void rt.start().then(() => rt.decks[0].load(t))}>A</button>
            <button className="btn btn-b !px-1.5 !py-0" onClick={() => void rt.start().then(() => rt.decks[1].load(t))}>B</button>
            <button className={`btn !px-1.5 !py-0 ${inQueue ? 'btn-on-b' : ''}`} title="Add to / remove from AI DJ queue" onClick={() => useStore.getState().setAi({ queue: inQueue ? queue.filter((x) => x !== t.id) : [...queue, t.id] })}>AI</button>
            {view.kind === 'playlist' && <button className="btn !px-1.5 !py-0" title="Remove from this playlist (the song stays in your library)" onClick={() => void removeFromPl(picked.includes(t.id) ? picked : [t.id])}>−</button>}
            <button className="btn !px-1.5 !py-0" title="Add to a playlist" onClick={(e) => { e.stopPropagation(); setMenuFor(picked.includes(t.id) ? picked : [t.id]); }}>＋</button>
            <button className="btn !px-1.5 !py-0" title="Edit title / artist, fix BPM / key / beat grid" onClick={() => setFix(t)}>✎</button>
            <button className="btn !px-1.5 !py-0" title="Lyrics (for wordplay): transcribe, view and correct" onClick={() => setLyr(t)}>♪</button>
            {!WEB && <button className="btn !px-1.5 !py-0" title="Show this song's file on disk" onClick={() => void api.reveal(t.id).catch((e) => useStore.getState().notify(String(e), 'error'))}>📂</button>}
            <button className="btn !px-1.5 !py-0" title="Remove song from the library" onClick={() => {
              const message = WEB ? `Remove "${t.title}" from this browser's library?`
                : `Delete "${t.title}"?\n\nThe song leaves MIXR and its file moves to the Trash or Recycle Bin.`;
              if (confirm(message)) void api.del(t.id).then(refreshLibrary).catch((e) => useStore.getState().notify(String(e), 'error'));
            }}>🗑</button>
          </div>
        </td>
      </tr>
    );
  };

  return (
    <div className={`flex h-full gap-2 ${dragOver ? 'rounded-xl ring-2 ring-deckB/60' : ''}`}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver(true); } }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragOver(false); void upload([...e.dataTransfer.files]); } }}>
      {/* ---- sidebar ---- */}
      <div className="flex w-52 shrink-0 flex-col gap-1 overflow-hidden">
        {!WEB && (
          <div className="flex flex-col gap-1 rounded-lg border border-ink-700 p-1.5">
            <button className="btn btn-on-b" onClick={openFolder} title={folder}>📂 Open music folder</button>
            <div className="flex gap-1">
              <button className="btn flex-1" onClick={() => fileRef.current?.click()}>＋ Add songs</button>
              <button className="btn" title="Check the music folder for songs you added or deleted" onClick={rescan}>⟳</button>
            </div>
            <div className="truncate text-[9px] text-ink-400" title={folder}>{folder ? `${folder} · add or delete songs there; MIXR follows within seconds` : ''}</div>
          </div>
        )}
        {WEB && <button className="btn btn-on-b" onClick={() => fileRef.current?.click()}>＋ Add songs</button>}
        <input ref={fileRef} type="file" multiple accept="audio/*,.flac,.m4a,.aiff" className="hidden" onChange={(e) => { void upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
        <div className="label mt-1 px-1">Library</div>
        {navBtn({ kind: 'all' }, 'All songs', tracks.length)}
        {navBtn({ kind: 'recent' }, 'Recently added', recentCount)}
        {tracks.some(attention) && navBtn({ kind: 'attention' }, 'Needs attention', tracks.filter(attention).length)}
        <div className="label mt-1 flex items-center px-1"><span className="flex-1">Playlists</span>
          <button className="px-1 text-ink-300 hover:text-white" title="New playlist" onClick={() => void newPl(picked)}>＋</button></div>
        {!WEB && <button className="btn w-full" onClick={() => setSpotifyImport(true)}>Import Spotify playlist</button>}
        <div className="max-h-44 shrink-0 overflow-y-auto">
          {playlists.map((p) => (
            <div key={p.id} className={`group flex items-center rounded ${dropOn === `pl-${p.id}` ? 'bg-deckB/30 text-white ring-1 ring-deckB' : same({ kind: 'playlist', id: p.id }) ? 'bg-ink-700 text-white' : 'text-ink-300 hover:bg-ink-800'}`}
              onDragOver={(e) => { e.preventDefault(); setDropOn(`pl-${p.id}`); }}
              onDragLeave={() => setDropOn('')}
              onDrop={(e) => { e.preventDefault(); setDropOn(''); setDragRow(null); void addTo(p.id, dragIds(e)); }}>
              <button className="flex-1 truncate px-2 py-1 text-left text-xs" title={p.folder ? `Folder: ${folder}\\${p.folder.replace(/\//g, '\\')}` : ''} onClick={() => setView({ kind: 'playlist', id: p.id })} onDoubleClick={() => void renamePl(p.id, p.name)}>
                {p.folder ? '📁 ' : ''}{p.name} <span className="text-ink-400">({p.track_ids.length})</span></button>
              <button className="hidden px-1 text-ink-400 hover:text-white group-hover:block" title="Rename" onClick={() => void renamePl(p.id, p.name)}>✎</button>
              <button className="hidden px-1 text-ink-400 hover:text-hot group-hover:block" title="Delete playlist" onClick={() => { if (confirm(p.folder ? `Delete the playlist "${p.name}"?\n\nIts folder is removed. Songs that are only in this playlist move to the top of your music folder, so nothing leaves your library.` : `Delete playlist "${p.name}"? Songs stay in the library.`)) void api.delPlaylist(p.id).then(refreshLibrary).then(() => { if (same({ kind: 'playlist', id: p.id })) setView({ kind: 'all' }); }); }}>×</button>
            </div>
          ))}
          <div className={`mt-0.5 rounded border border-dashed px-2 py-1 text-center text-[10px] ${dropOn === 'new' ? 'border-deckB bg-deckB/20 text-white' : 'border-ink-600 text-ink-500'}`}
            onDragOver={(e) => { e.preventDefault(); setDropOn('new'); }} onDragLeave={() => setDropOn('')}
            onDrop={(e) => { e.preventDefault(); setDropOn(''); void newPl(dragIds(e)); }}>drop songs here for a new playlist</div>
          <button className="btn mt-1 w-full !py-0" disabled={!queue.length} onClick={async () => { const n = prompt('Save AI queue as playlist', 'AI set'); if (n) { await api.newPlaylist(n, queue); await refreshLibrary(); } }}>Save AI queue as playlist</button>
        </div>
        <div className="label mt-1 px-1">Artists ({artists.length})</div>
        <input className="input !py-0.5 text-[11px]" placeholder="Find artist…" value={artistQ} onChange={(e) => setArtistQ(e.target.value)} />
        <div className="min-h-0 flex-1 overflow-y-auto">
          {shownArtists.map(([a, n]) => navBtn({ kind: 'artist', name: a }, a, n))}
        </div>
        {!WEB && <div className="px-1 text-[9px] leading-tight text-ink-500">Playlists are folders in your music folder: make, fill or delete them here or on disk.</div>}
        <button className="btn mt-1" onClick={async () => { setBusy('Synthesizing 8 demo tracks…'); try { await api.demo(); await refreshLibrary(); } catch (e) { useStore.getState().notify(String(e), 'error'); } setBusy(''); }}>Add demo tracks</button>
      </div>

      {/* ---- songs ---- */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="mb-1 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <div className="text-sm font-bold text-white">{viewName}</div>
          <div className="text-[11px] text-ink-400">
            {rows.length} song{rows.length === 1 ? '' : 's'} · {fmtLong(totalSec)}{bpms.length ? ` · ${Math.round(Math.min(...bpms))}–${Math.round(Math.max(...bpms))} BPM` : ''}
            {view.kind === 'all' && ` · ${artists.filter(([a]) => a !== UNKNOWN).length} artists`}
          </div>
          {busy && <span className="text-[11px] text-amber">{busy}</span>}
        </div>
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
          <input className="input w-56" placeholder="Search songs, artists, albums, keys…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="flex gap-0.5">{BPM_CHIPS.map((c, i) => <button key={c.label} className={`chip !py-0 ${bpmChip === i ? 'border-deckB text-white' : ''}`} onClick={() => setBpmChip(bpmChip === i ? null : i)}>{c.label}</button>)}</div>
          <select className="input" value={keyMode} onChange={(e) => setKeyMode(e.target.value as 'all')}><option value="all">Any key</option><option value="A">Fits deck A key</option><option value="B">Fits deck B key</option></select>
          <select className="input" value={energyMin} onChange={(e) => setEnergyMin(Number(e.target.value))}><option value={0}>Any energy</option>{[3, 5, 6, 7, 8].map((x) => <option key={x} value={x}>Energy ≥ {x}</option>)}</select>
          {genres.length > 1 && <select className="input" value={genre} onChange={(e) => setGenre(e.target.value)}><option value="">All genres</option>{genres.map((g) => <option key={g}>{g}</option>)}</select>}
          <select className="input" value={group} onChange={(e) => setGroup(e.target.value as GroupKey)} title="Group the list">
            <option value="none">No grouping</option><option value="artist">Group by artist</option><option value="letter">Group A–Z</option><option value="bpm">Group by BPM</option><option value="key">Group by key</option>
          </select>
          {(q || bpmChip != null || keyMode !== 'all' || energyMin || genre) && <button className="btn !py-0" onClick={() => { setQ(''); setBpmChip(null); setKeyMode('all'); setEnergyMin(0); setGenre(''); }}>Clear filters</button>}
          <div className="ml-auto flex items-center gap-1"><span className="label">Match vs</span>
            <button className={`btn !py-0 ${compatDeck === 0 ? 'btn-on-a' : ''}`} onClick={() => setCompatDeck(0)}>A</button>
            <button className={`btn !py-0 ${compatDeck === 1 ? 'btn-on-b' : ''}`} onClick={() => setCompatDeck(1)}>B</button>
          </div>
        </div>
        {picked.length > 1 && (
          <div className="mb-1 flex items-center gap-1.5 rounded-md border border-deckB/50 bg-deckB/10 px-2 py-1 text-[11px]">
            <b className="text-white">{picked.length} selected</b>
            <button className="btn !py-0" onClick={() => setMenuFor(picked)}>＋ Add to playlist</button>
            <button className="btn !py-0" onClick={() => void newPl(picked)}>New playlist from these</button>
            {view.kind === 'playlist' && <button className="btn !py-0" onClick={() => void removeFromPl(picked)}>− Remove from this playlist</button>}
            <button className="btn !py-0" onClick={() => useStore.getState().setAi({ queue: [...queue, ...picked.filter((x) => !queue.includes(x))] })}>Queue for AI DJ</button>
            <span className="flex-1" /><span className="text-ink-400">Drag them onto a playlist, or</span>
            <button className="btn !py-0" onClick={() => setPicked([])}>Clear</button>
          </div>
        )}
        {view.kind === 'playlist' && picked.length <= 1 && <div className="mb-1 text-[10px] text-ink-500">Drag songs up or down to reorder · Ctrl/Shift-click to select several{playlists.find((p) => p.id === view.id)?.folder ? ' · songs you add here go into this folder' : ''}</div>}
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-ink-700">
          {!rows.length && (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-sm text-ink-300">
              {tracks.length ? <><div className="text-lg font-bold text-white">No songs match</div><div>Try another search or clear the filters.</div></>
                : <><div className="text-lg font-bold text-white">Your crate is empty</div>
                  <div>{WEB ? 'Drop MP3 / WAV / FLAC files here or use ＋ Add songs.' : <>Click <b>📂 Open music folder</b> and copy songs into it, drop files here, or use <b>＋ Add songs</b>.</>}</div></>}
            </div>
          )}
          {!!rows.length && (
            <table className="w-full text-xs">
              <thead className="sticky top-0 z-10 bg-ink-850">
                <tr>{sortHead('title', 'Song')}{sortHead('bpm', 'BPM', 'w-16')}{sortHead('key', 'Key', 'w-12')}{sortHead('energy', 'Energy', 'w-24')}<th className="label w-20 px-2 text-left">Genre</th>{sortHead('duration', 'Time', 'w-12')}{sortHead('compat', 'AI match', 'w-20')}<th className="label w-28 px-2 text-left">Status</th>
                  <th className="w-52 px-2 text-right"><select className="input !py-0 text-[10px]" value={sort} onChange={(e) => { const k = e.target.value as SortKey; setSort(k); setDesc(!['title', 'artist', 'key'].includes(k)); }}>
                    <option value="added">Newest first</option><option value="title">Title A–Z</option><option value="artist">Artist A–Z</option><option value="bpm">BPM</option><option value="key">Key</option><option value="energy">Energy</option><option value="duration">Length</option><option value="compat">AI match</option>
                  </select></th></tr>
              </thead>
              <tbody>
                {grouped.map((g) => [
                  g.name ? <tr key={`g-${g.name}`} className="bg-ink-900/90"><td colSpan={9} className="px-2 pb-0.5 pt-2 text-[11px] font-bold text-deckB">{g.name} <span className="font-normal text-ink-400">· {g.items.length}</span></td></tr> : null,
                  ...g.items.map(row),
                ])}
              </tbody>
            </table>
          )}
        </div>
      </div>
      {menuFor && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setMenuFor(null)}>
          <div className="panel fade-in w-72 p-3" onClick={(e) => e.stopPropagation()}>
            <div className="mb-2 text-sm font-bold">Add {menuFor.length > 1 ? `${menuFor.length} songs` : `“${tracks.find((t) => t.id === menuFor[0])?.title}”`} to…</div>
            <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto">
              {playlists.map((p) => {
                const all = menuFor.every((id) => p.track_ids.includes(id));
                return <button key={p.id} disabled={all} className="flex items-center rounded px-2 py-1 text-left text-xs hover:bg-ink-700 disabled:opacity-40" onClick={() => { void addTo(p.id, menuFor); setMenuFor(null); }}>
                  <span className="flex-1 truncate">{p.folder ? '📁 ' : ''}{p.name}</span><span className="text-[10px] text-ink-400">{all ? 'already in' : p.track_ids.length}</span></button>;
              })}
              {!playlists.length && <div className="px-2 text-[11px] text-ink-400">No playlists yet.</div>}
            </div>
            <div className="mt-2 flex justify-between gap-2"><button className="btn btn-on-b" onClick={() => { const ids = menuFor; setMenuFor(null); void newPl(ids); }}>＋ New playlist</button><button className="btn" onClick={() => setMenuFor(null)}>Cancel</button></div>
          </div>
        </div>
      )}
      {fix && <FixModal track={fix} onClose={() => setFix(null)} />}
      {lyr && <LyricsEditor track={lyr} onClose={() => setLyr(null)} />}
      {spotifyImport && <SpotifyImport onClose={() => setSpotifyImport(false)} onView={(id) => {
        setView({ kind: 'playlist', id });
        setSort('added'); setGroup('none'); setQ(''); setBpmChip(null); setKeyMode('all'); setEnergyMin(0); setGenre('');
        setSpotifyImport(false);
      }} />}
    </div>
  );
}
