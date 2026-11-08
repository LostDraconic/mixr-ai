import { useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { planSet } from '../app/setPlan';
import { download, mp3Encoder, wavEncoder } from '../audio/exporters';
import { renderSet } from '../audio/offline';
import { SAMPLE_RATE } from '../audio/engine';
import { fmtTime, harmonicScore } from '../brain/music';
import { EnergyShape, orderSetlist, SHAPES } from '../brain/setlist';
import { styleById, TECHNIQUE_LABEL } from '../brain/styles';
import type { Track } from '../brain/types';
import { useStore } from '../state/store';
import { camelotColor } from './controls';

function EnergyChart({ target, actual }: { target: number[]; actual: number[] }) {
  const W = 520; const H = 120; const n = target.length;
  if (n < 2) return null;
  const x = (i: number) => 20 + (i / (n - 1)) * (W - 30); const y = (v: number) => H - 14 - ((v - 1) / 9) * (H - 24);
  const path = (a: number[]) => a.map((v, i) => `${i ? 'L' : 'M'} ${x(i)} ${y(v)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full">
      <defs><linearGradient id="eg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor="#a66bff" stopOpacity=".5" /><stop offset="1" stopColor="#a66bff" stopOpacity="0" /></linearGradient></defs>
      {[2, 4, 6, 8, 10].map((v) => <g key={v}><line x1={20} x2={W - 10} y1={y(v)} y2={y(v)} stroke="#1a1f2b" /><text x={2} y={y(v) + 3} fontSize="8" fill="#55607a">{v}</text></g>)}
      <path d={`${path(actual)} L ${x(n - 1)} ${H - 14} L ${x(0)} ${H - 14} Z`} fill="url(#eg)" />
      <path d={path(target)} fill="none" stroke="#ffb648" strokeDasharray="4 3" strokeWidth="1.5" />
      <path d={path(actual)} fill="none" stroke="#a66bff" strokeWidth="2.5" style={{ filter: 'drop-shadow(0 0 4px #a66bff)' }} />
      {actual.map((v, i) => <circle key={i} cx={x(i)} cy={y(v)} r="3" fill="#e6eaf3" />)}
      <text x={W - 150} y={12} fontSize="9" fill="#ffb648">- - target</text><text x={W - 90} y={12} fontSize="9" fill="#a66bff">— actual energy</text>
    </svg>
  );
}

export function SetlistPanel() {
  const tracks = useStore((s) => s.tracks);
  const playlists = useStore((s) => s.playlists);
  const ai = useStore((s) => s.ai);
  const [source, setSource] = useState<string>('all');
  const [shape, setShape] = useState<EnergyShape>('build');
  const [locks, setLocks] = useState<Record<number, number>>({});
  const [result, setResult] = useState<ReturnType<typeof orderSetlist> | null>(null);
  const [render, setRender] = useState<{ f: number; label: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const pool = useMemo<Track[]>(() => {
    const ok = (t?: Track) => !!t && !!t.analysis?.bpm;
    if (source === 'all') return tracks.filter(ok);
    if (source === 'queue') return ai.queue.map((id) => tracks.find((t) => t.id === id)).filter(ok) as Track[];
    const p = playlists.find((x) => String(x.id) === source);
    return (p?.track_ids ?? []).map((id) => tracks.find((t) => t.id === id)).filter(ok) as Track[];
  }, [source, tracks, playlists, ai.queue]);

  const generate = () => { setResult(orderSetlist(pool, { shape, locks, harmonicWeight: 0.5 + ai.settings.harmonic, seed: Date.now() & 0xffff })); };
  const order = result?.order ?? pool;
  const toggleLock = (pos: number, id: number) => setLocks((l) => { const n = { ...l }; if (n[pos] === id) delete n[pos]; else n[pos] = id; return n; });

  const exportMix = async (kind: 'wav' | 'mp3') => {
    if (order.length < 2) return;
    const steps = planSet(order, styleById(ai.styleId), ai.settings);
    const enc = kind === 'wav' ? wavEncoder(SAMPLE_RATE, 16) : mp3Encoder(SAMPLE_RATE, 320);
    abort.current = new AbortController();
    try {
      setRender({ f: 0, label: 'Planning' });
      await renderSet(steps, (l, r) => enc.push(l, r), (f, label) => setRender({ f, label }), abort.current.signal);
      download(enc.finish(), `MIXR-set-${new Date().toISOString().slice(0, 10)}.${kind}`);
      useStore.getState().notify(`Rendered ${fmtTime(enc.frames / SAMPLE_RATE)} mix — peak ${(20 * Math.log10(enc.peak + 1e-9)).toFixed(1)} dBFS`);
    } catch (e) { if ((e as Error).name !== 'AbortError') useStore.getState().notify(`Render failed: ${e}`, 'error'); }
    setRender(null);
  };

  return (
    <div className="grid h-full grid-cols-[260px_1fr] gap-3 overflow-hidden">
      <div className="flex flex-col gap-2">
        <label className="flex flex-col gap-1"><span className="label">Tracks</span>
          <select className="input" value={source} onChange={(e) => { setSource(e.target.value); setResult(null); setLocks({}); }}>
            <option value="all">Whole library ({tracks.filter((t) => t.analysis?.bpm).length})</option><option value="queue">AI queue ({ai.queue.length})</option>
            {playlists.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.track_ids.length})</option>)}
          </select></label>
        <div className="label">Energy journey</div>
        {SHAPES.map((s) => <button key={s.id} className={`btn justify-start ${shape === s.id ? 'btn-on-b' : ''}`} onClick={() => setShape(s.id)}>{s.label}</button>)}
        <button className="btn btn-on-b mt-1 h-9" disabled={pool.length < 2} onClick={generate}>✦ Generate setlist</button>
        <button className="btn" disabled={!result} onClick={() => { useStore.getState().setAi({ queue: order.map((t) => t.id) }); useStore.getState().notify('Setlist sent to the AI DJ queue'); }}>Send to AI DJ queue</button>
        <button className="btn" disabled={!result} onClick={async () => { const n = prompt('Save set as', 'My set'); if (n) { await api.saveDoc('set', n, { order: order.map((t) => t.id), shape, locks }); await api.newPlaylist(n, order.map((t) => t.id)); useStore.getState().notify('Set saved (also as a playlist)'); } }}>Save set</button>
        <div className="label mt-2">Offline mix render</div>
        <p className="text-[10px] text-ink-400">Plans every transition with the current AI style and renders the whole set through the audio engine faster than real time.</p>
        {render ? (
          <div className="flex flex-col gap-1"><div className="text-[10px] text-amber">{render.label}</div><div className="h-1.5 rounded bg-ink-700"><div className="h-full rounded bg-deckB" style={{ width: `${render.f * 100}%` }} /></div><button className="btn btn-hot" onClick={() => abort.current?.abort()}>Cancel</button></div>
        ) : (
          <div className="flex gap-1"><button className="btn flex-1" disabled={order.length < 2} onClick={() => void exportMix('wav')}>Render WAV</button><button className="btn flex-1" disabled={order.length < 2} onClick={() => void exportMix('mp3')}>Render MP3</button></div>
        )}
      </div>
      <div className="flex min-h-0 flex-col gap-2">
        {result && <div className="panel p-2"><EnergyChart target={result.target} actual={result.actual} /></div>}
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-ink-700">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-ink-850"><tr><th className="label w-8 px-2 text-left">#</th><th className="label px-2 text-left">Track</th><th className="label w-16 text-left">BPM</th><th className="label w-12 text-left">Key</th><th className="label w-14 text-left">Energy</th><th className="label w-32 text-left">Into next</th><th className="label w-12">Lock</th></tr></thead>
            <tbody>
              {order.map((t, i) => {
                const n = order[i + 1]; const a = t.analysis!; const b = n?.analysis;
                const h = b ? harmonicScore(a.key?.camelot, b.key?.camelot) : 1;
                const dBpm = b?.bpm && a.bpm ? ((b.bpm - a.bpm) / a.bpm) * 100 : 0;
                return (
                  <tr key={t.id} className="border-b border-ink-800">
                    <td className="num px-2 text-ink-400">{i + 1}</td>
                    <td className="truncate px-2 font-semibold">{t.title}</td>
                    <td className="num">{a.bpm?.toFixed(1)}</td>
                    <td className="num font-bold" style={{ color: camelotColor(a.key?.camelot) }}>{a.key?.camelot}</td>
                    <td className="num">{a.energy.toFixed(1)}</td>
                    <td className="text-[10px]">{n ? <><span className={h >= 0.85 ? 'text-mint' : h >= 0.55 ? 'text-amber' : 'text-hot'}>♪ {(h * 100).toFixed(0)}</span> <span className={Math.abs(dBpm) < 6 ? 'text-mint' : 'text-amber'}>{dBpm >= 0 ? '+' : ''}{dBpm.toFixed(1)}%</span></> : <span className="text-ink-500">closer</span>}</td>
                    <td className="text-center"><button className={`btn !px-1.5 !py-0 ${locks[i] === t.id ? 'btn-on-b' : ''}`} onClick={() => toggleLock(i, t.id)} title="Lock this track to this position">{locks[i] === t.id ? '🔒' : '·'}</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {!result && <div className="text-[10px] text-ink-500">Generate to optimise the order. Lock tracks to positions (e.g. your opener and closer) and regenerate — locked positions never move. Techniques used: {Object.values(TECHNIQUE_LABEL).slice(0, 4).join(', ')}…</div>}
      </div>
    </div>
  );
}
