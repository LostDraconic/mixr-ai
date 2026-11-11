import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { refreshLibrary } from '../app/sync';
import { rt } from '../app/runtime';
import { fmtTime, harmonicScore, tempoScore } from '../brain/music';
import type { Track } from '../brain/types';
import { useStore } from '../state/store';
import { camelotColor } from './controls';
import { LyricsEditor } from './LyricsEditor';

type SortKey = 'added' | 'title' | 'bpm' | 'key' | 'energy' | 'compat' | 'duration';

export function compatibility(a: Track | undefined, b: Track): number {
  const A = a?.analysis; const B = b.analysis;
  if (!A?.bpm || !B?.bpm) return 0;
  return Math.round(100 * (0.45 * tempoScore(A.bpm, B.bpm, 0.08) + 0.4 * harmonicScore(A.key?.camelot, B.key?.camelot) + 0.15 * (1 - Math.abs(A.energy - B.energy) / 9)));
}

function FixModal({ track, onClose }: { track: Track; onClose: () => void }) {
  const a = track.analysis!;
  const [bpm, setBpm] = useState(String(a.bpm ?? ''));
  const [key, setKey] = useState(a.key?.camelot ?? '');
  const [shift, setShift] = useState(0);
  const save = async () => {
    try {
      await api.correct(track.id, { bpm: Number(bpm) !== a.bpm ? Number(bpm) : undefined, key: key !== a.key?.camelot ? key : undefined, downbeat_shift: shift || undefined });
      await refreshLibrary(); onClose(); useStore.getState().notify('Analysis corrected');
    } catch (e) { useStore.getState().notify(String(e), 'error'); }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div className="panel fade-in w-[360px] p-4" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 text-sm font-bold">Fix analysis — {track.title}</div>
        <div className="grid grid-cols-2 gap-3">
          <label className="flex flex-col gap-1"><span className="label">BPM</span><input className="input num" value={bpm} onChange={(e) => setBpm(e.target.value)} /></label>
          <label className="flex flex-col gap-1"><span className="label">Key (Camelot or name)</span><input className="input num" value={key} onChange={(e) => setKey(e.target.value)} /></label>
        </div>
        <div className="mt-3 flex items-center gap-2">
          <span className="label">Downbeat</span>
          <button className="btn" onClick={() => setShift(shift - 1)}>◀ beat</button>
          <span className="num w-8 text-center text-xs">{shift > 0 ? '+' : ''}{shift}</span>
          <button className="btn" onClick={() => setShift(shift + 1)}>beat ▶</button>
        </div>
        <div className="mt-2 flex gap-2">
          <button className="btn" onClick={() => setBpm(String((Number(bpm) * 2).toFixed(2)))}>×2</button>
          <button className="btn" onClick={() => setBpm(String((Number(bpm) / 2).toFixed(2)))}>÷2</button>
          <button className="btn" onClick={() => void api.reanalyze(track.id).then(refreshLibrary)}>Re-analyze</button>
        </div>
        <p className="mt-2 text-[10px] text-ink-400">Corrections rebuild a constant beat grid and are kept when the track is re-analyzed.</p>
        <div className="mt-4 flex justify-end gap-2"><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-on-b" onClick={save}>Save</button></div>
      </div>
    </div>
  );
}

export function Library() {
  const tracks = useStore((s) => s.tracks);
  const playlists = useStore((s) => s.playlists);
  const decks = useStore((s) => s.decks);
  const queue = useStore((s) => s.ai.queue);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<SortKey>('added');
  const [desc, setDesc] = useState(true);
  const [bpmMin, setBpmMin] = useState(''); const [bpmMax, setBpmMax] = useState('');
  const [keyMode, setKeyMode] = useState<'all' | 'A' | 'B'>('all');
  const [energyMin, setEnergyMin] = useState(0);
  const [genre, setGenre] = useState('');
  const [pl, setPl] = useState<number | null>(null);
  const [compatDeck, setCompatDeck] = useState<0 | 1>(0);
  const [fix, setFix] = useState<Track | null>(null);
  const [lyr, setLyr] = useState<Track | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const ref = tracks.find((t) => t.id === decks[compatDeck].trackId);
  const genres = useMemo(() => [...new Set(tracks.map((t) => t.genre).filter(Boolean))] as string[], [tracks]);

  const rows = useMemo(() => {
    let r = tracks;
    if (pl != null) { const p = playlists.find((x) => x.id === pl); const ids = p?.track_ids ?? []; r = ids.map((id) => tracks.find((t) => t.id === id)).filter(Boolean) as Track[]; }
    const s = q.trim().toLowerCase();
    if (s) r = r.filter((t) => `${t.title} ${t.artist ?? ''} ${t.genre ?? ''} ${t.analysis?.key?.camelot ?? ''}`.toLowerCase().includes(s));
    if (bpmMin) r = r.filter((t) => (t.analysis?.bpm ?? 0) >= Number(bpmMin));
    if (bpmMax) r = r.filter((t) => (t.analysis?.bpm ?? 999) <= Number(bpmMax));
    if (energyMin) r = r.filter((t) => (t.analysis?.energy ?? 0) >= energyMin);
    if (genre) r = r.filter((t) => t.genre === genre);
    if (keyMode !== 'all') {
      const k = tracks.find((t) => t.id === decks[keyMode === 'A' ? 0 : 1].trackId)?.analysis?.key?.camelot;
      if (k) r = r.filter((t) => harmonicScore(k, t.analysis?.key?.camelot) >= 0.85);
    }
    if (pl == null || sort !== 'added') {
      const val = (t: Track): number | string => {
        switch (sort) {
          case 'title': return t.title.toLowerCase();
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
  }, [tracks, playlists, pl, q, sort, desc, bpmMin, bpmMax, energyMin, genre, keyMode, decks, ref]);

  // the controller's browse knob walks this list; LOAD buttons load the highlighted track
  const selected = useStore((s) => s.lib.selected);
  useEffect(() => {
    const order = rows.map((t) => t.id);
    const cur = useStore.getState().lib;
    if (cur.order.join(',') !== order.join(',')) useStore.getState().set({ lib: { order, selected: cur.selected } });
  }, [rows]);
  useEffect(() => { if (selected != null) document.getElementById(`trk-${selected}`)?.scrollIntoView({ block: 'nearest' }); }, [selected]);

  const upload = async (files: File[]) => {
    const audio = files.filter((f) => /\.(mp3|wav|flac|ogg|oga|m4a|aac|aif|aiff|opus)$/i.test(f.name));
    if (!audio.length) return;
    setBusy(`Uploading ${audio.length} file${audio.length > 1 ? 's' : ''}…`);
    try {
      const res = await api.upload(audio);
      const dup = res.filter((r) => r.duplicate).length;
      useStore.getState().notify(`Added ${res.length - dup} track(s)${dup ? `, ${dup} already in library (cached analysis reused)` : ''}`);
      await refreshLibrary();
    } catch (e) { useStore.getState().notify(`Upload failed: ${e}`, 'error'); }
    setBusy('');
  };

  const head = (k: SortKey, label: string, cls = '') => (
    <th className={`cursor-pointer px-2 py-1.5 text-left label hover:text-ink-100 ${cls}`} onClick={() => { if (sort === k) setDesc(!desc); else { setSort(k); setDesc(k !== 'title' && k !== 'key'); } }}>
      {label}{sort === k ? (desc ? ' ▾' : ' ▴') : ''}
    </th>
  );

  return (
    <div className={`flex h-full gap-2 ${dragOver ? 'ring-2 ring-deckB/60 rounded-xl' : ''}`}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragOver(true); } }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragOver(false); void upload([...e.dataTransfer.files]); } }}>
      <div className="flex w-44 shrink-0 flex-col gap-1 overflow-y-auto">
        <button className={`rounded px-2 py-1 text-left text-xs ${pl == null ? 'bg-ink-700 text-white' : 'text-ink-300 hover:bg-ink-800'}`} onClick={() => setPl(null)}>All tracks <span className="text-ink-400">({tracks.length})</span></button>
        {playlists.map((p) => (
          <div key={p.id} className={`group flex items-center rounded ${pl === p.id ? 'bg-ink-700 text-white' : 'text-ink-300 hover:bg-ink-800'}`}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { const id = Number(e.dataTransfer.getData('text/mixr-track')); if (id && !p.track_ids.includes(id)) void api.putPlaylist(p.id, { track_ids: [...p.track_ids, id] }).then(refreshLibrary); }}>
            <button className="flex-1 truncate px-2 py-1 text-left text-xs" onClick={() => setPl(p.id)}>{p.name} <span className="text-ink-400">({p.track_ids.length})</span></button>
            <button className="hidden px-1 text-ink-400 hover:text-hot group-hover:block" onClick={() => { if (confirm(`Delete playlist "${p.name}"? Tracks stay in the library.`)) void api.delPlaylist(p.id).then(refreshLibrary); }}>×</button>
          </div>
        ))}
        <button className="btn mt-1" onClick={async () => { const n = prompt('Playlist name'); if (n) { await api.newPlaylist(n); await refreshLibrary(); } }}>＋ Playlist</button>
        <button className="btn" disabled={!queue.length} onClick={async () => { const n = prompt('Save AI queue as playlist', 'AI set'); if (n) { await api.newPlaylist(n, queue); await refreshLibrary(); } }}>Save queue</button>
        <div className="mt-auto flex flex-col gap-1 pt-2">
          <button className="btn btn-on-b" onClick={() => fileRef.current?.click()}>Upload music</button>
          <button className="btn" onClick={async () => { setBusy('Synthesizing 8 demo tracks…'); try { await api.demo(); await refreshLibrary(); } catch (e) { useStore.getState().notify(String(e), 'error'); } setBusy(''); }}>Add demo tracks</button>
          <input ref={fileRef} type="file" multiple accept="audio/*,.flac,.m4a,.aiff" className="hidden" onChange={(e) => { void upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
          <input className="input w-48" placeholder="Search title, artist, genre, key…" value={q} onChange={(e) => setQ(e.target.value)} />
          <input className="input w-14 num" placeholder="BPM≥" value={bpmMin} onChange={(e) => setBpmMin(e.target.value)} />
          <input className="input w-14 num" placeholder="BPM≤" value={bpmMax} onChange={(e) => setBpmMax(e.target.value)} />
          <select className="input" value={keyMode} onChange={(e) => setKeyMode(e.target.value as 'all')}><option value="all">Any key</option><option value="A">Fits deck A key</option><option value="B">Fits deck B key</option></select>
          <select className="input" value={energyMin} onChange={(e) => setEnergyMin(Number(e.target.value))}><option value={0}>Any energy</option>{[3, 5, 6, 7, 8].map((x) => <option key={x} value={x}>Energy ≥ {x}</option>)}</select>
          <select className="input" value={genre} onChange={(e) => setGenre(e.target.value)}><option value="">All genres</option>{genres.map((g) => <option key={g}>{g}</option>)}</select>
          <div className="ml-auto flex items-center gap-1"><span className="label">Compat vs</span>
            <button className={`btn !py-0 ${compatDeck === 0 ? 'btn-on-a' : ''}`} onClick={() => setCompatDeck(0)}>A</button>
            <button className={`btn !py-0 ${compatDeck === 1 ? 'btn-on-b' : ''}`} onClick={() => setCompatDeck(1)}>B</button>
          </div>
          {busy && <span className="text-[11px] text-amber">{busy}</span>}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-ink-700">
          {!rows.length && (
            <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-sm text-ink-300">
              <div className="text-lg font-bold text-white">Your crate is empty</div>
              <div>Drop MP3 / WAV / FLAC files here, use <b>Upload music</b>, or try <b>Add demo tracks</b>.</div>
            </div>
          )}
          {!!rows.length && (
            <table className="w-full text-xs">
              <thead className="sticky top-0 z-10 bg-ink-850">
                <tr>{head('title', 'Track')}{head('bpm', 'BPM', 'w-16')}{head('key', 'Key', 'w-12')}{head('energy', 'Energy', 'w-24')}<th className="label w-20 px-2 text-left">Genre</th>{head('duration', 'Time', 'w-12')}{head('compat', 'AI match', 'w-20')}<th className="label w-28 px-2 text-left">Status</th><th className="w-44" /></tr>
              </thead>
              <tbody>
                {rows.map((t) => {
                  const a = t.analysis; const comp = compatibility(ref, t);
                  const inQueue = queue.includes(t.id);
                  return (
                    <tr key={t.id} id={`trk-${t.id}`} draggable onDragStart={(e) => { e.dataTransfer.setData('text/mixr-track', String(t.id)); e.dataTransfer.effectAllowed = 'copy'; }}
                      onClick={() => useStore.getState().set({ lib: { order: useStore.getState().lib.order, selected: t.id } })}
                      onDoubleClick={() => void rt.start().then(() => rt.decks[decks[0].trackId ? 1 : 0].load(t))}
                      className={`cursor-grab border-b border-ink-800 hover:bg-ink-800/70 ${selected === t.id ? 'bg-deckB/15 outline outline-1 outline-deckB/50' : ''}`}>
                      <td className="max-w-0 px-2 py-1"><div className="truncate font-semibold text-ink-100">{t.title}</div><div className="truncate text-[10px] text-ink-400">{t.artist ?? '—'}</div></td>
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
                          {pl != null && <button className="btn !px-1.5 !py-0" title="Remove from playlist" onClick={() => { const p = playlists.find((x) => x.id === pl)!; void api.putPlaylist(p.id, { track_ids: p.track_ids.filter((x) => x !== t.id) }).then(refreshLibrary); }}>−</button>}
                          <button className="btn !px-1.5 !py-0" disabled={!a} title="Fix BPM / key / beat grid" onClick={() => setFix(t)}>✎</button>
                          <button className="btn !px-1.5 !py-0" title="Lyrics (for wordplay): transcribe, view and correct" onClick={() => setLyr(t)}>♪</button>
                          <button className="btn !px-1.5 !py-0" title="Delete from library" onClick={() => { if (confirm(`Delete "${t.title}" and its analysis from the MIXR library? (Your original file is not touched.)`)) void api.del(t.id).then(refreshLibrary); }}>🗑</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
      {fix && <FixModal track={fix} onClose={() => setFix(null)} />}
      {lyr && <LyricsEditor track={lyr} onClose={() => setLyr(null)} />}
    </div>
  );
}
