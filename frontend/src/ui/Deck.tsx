import { useRef } from 'react';
import { api } from '../api';
import { rt } from '../app/runtime';
import { fmtTime, localBpm } from '../brain/music';
import { trackById, useStore } from '../state/store';
import { camelotColor, Fader, useRaf } from './controls';
import { Overview } from './Waveforms';

/** Platter: centre = scratch (vinyl), outer ring = pitch bend. Rotation follows the real deck position. */
function JogWheel({ deck }: { deck: 0 | 1 }) {
  const rot = useRef<SVGGElement>(null);
  const ring = useRef<SVGCircleElement>(null);
  const st = useRef<{ mode: 'scratch' | 'bend'; lastA: number; lastT: number } | null>(null);
  const color = deck === 0 ? '#2fb4ff' : '#a66bff';
  useRaf(() => {
    const d = rt.decks?.[deck]; if (!d) return;
    const pos = d.position();
    const deg = (pos * 0.5555 * 360) % 360; // 33 1/3 rpm
    rot.current?.setAttribute('transform', `rotate(${deg} 80 80)`);
    ring.current?.setAttribute('opacity', d.isPlaying() ? '1' : '0.35');
  });
  const angle = (e: React.PointerEvent) => { const r = (e.currentTarget as Element).getBoundingClientRect(); return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2)); };
  const radius = (e: React.PointerEvent) => { const r = (e.currentTarget as Element).getBoundingClientRect(); return Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2)) / (r.width / 2); };
  return (
    <svg viewBox="0 0 160 160" className="aspect-square w-full max-w-[150px] cursor-grab touch-none active:cursor-grabbing"
      onPointerDown={(e) => {
        (e.currentTarget as Element).setPointerCapture(e.pointerId);
        const d = rt.decks?.[deck]; if (!d?.track) return;
        const mode = radius(e) < 0.72 ? 'scratch' : 'bend';
        st.current = { mode, lastA: angle(e), lastT: performance.now() };
        if (mode === 'scratch') d.scratchBegin();
      }}
      onPointerMove={(e) => {
        const s = st.current; const d = rt.decks?.[deck]; if (!s || !d) return;
        const a = angle(e); let da = a - s.lastA; if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI;
        const now = performance.now(); const dt = Math.max(1, now - s.lastT) / 1000;
        const revPerSec = da / (2 * Math.PI) / dt;
        if (s.mode === 'scratch') d.scratchMove(revPerSec / 0.5555);
        else d.nudge(Math.max(-0.1, Math.min(0.1, revPerSec * 0.04)));
        s.lastA = a; s.lastT = now;
      }}
      onPointerUp={() => { const d = rt.decks?.[deck]; if (st.current?.mode === 'scratch') d?.scratchEnd(); else d?.nudge(0); st.current = null; }}>
      <defs>
        <radialGradient id={`vinyl${deck}`}><stop offset="0" stopColor="#1c2230" /><stop offset=".6" stopColor="#0d1017" /><stop offset="1" stopColor="#151a24" /></radialGradient>
      </defs>
      <circle cx="80" cy="80" r="78" fill="#0a0c11" stroke="#242a38" strokeWidth="2" />
      <circle ref={ring} cx="80" cy="80" r="74" fill="none" stroke={color} strokeWidth="2.5" style={{ filter: `drop-shadow(0 0 6px ${color})` }} />
      <g ref={rot}>
        <circle cx="80" cy="80" r="66" fill={`url(#vinyl${deck})`} />
        {[52, 44, 36].map((r) => <circle key={r} cx="80" cy="80" r={r} fill="none" stroke="#ffffff08" />)}
        <circle cx="80" cy="80" r="22" fill="#11151d" stroke={color} strokeOpacity=".6" />
        <rect x="78.5" y="16" width="3" height="18" rx="1.5" fill={color} />
        <text x="80" y="84" textAnchor="middle" fontSize="11" fontWeight="800" fill={color}>{'AB'[deck]}</text>
      </g>
    </svg>
  );
}

const LOOPS = [0.5, 1, 2, 4, 8];

export function Deck({ deck }: { deck: 0 | 1 }) {
  const ui = useStore((s) => s.decks[deck]);
  const track = useStore((s) => s.tracks.find((t) => t.id === s.decks[deck].trackId));
  const backend = useStore((s) => s.backend);
  const timeRef = useRef<HTMLDivElement>(null); const bpmRef = useRef<HTMLDivElement>(null); const playRef = useRef<HTMLButtonElement>(null); const barRef = useRef<HTMLDivElement>(null);
  const accent = deck === 0 ? 'a' : 'b';
  const d = () => rt.decks?.[deck];
  useRaf(() => {
    const c = d(); if (!c?.audio) return;
    const pos = c.position(); const dur = c.audio.duration;
    if (timeRef.current) timeRef.current.innerHTML = `<span class="text-ink-300">${fmtTime(pos)}</span> <span class="text-white">-${fmtTime(dur - pos)}</span>`;
    const a = c.track?.analysis;
    if (bpmRef.current) bpmRef.current.textContent = a?.bpm ? (localBpm(a, pos) * (c.strip.status.tempo || 1)).toFixed(1) : '---.-';
    if (playRef.current) playRef.current.dataset.on = String(c.isPlaying());
    if (barRef.current && a?.downbeats?.length) {
      // beat-in-bar indicator
      let i = 0; const b = a.beats; let lo = 0; let hi = b.length - 1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m] <= pos) { i = m; lo = m + 1; } else hi = m - 1; }
      const db0 = a.downbeats.findIndex((x) => Math.abs(x - b[0]) < 0.01); const k = (i - Math.max(0, db0) + 4 * 1000) % (a.time_signature || 4);
      [...barRef.current.children].forEach((el, j) => ((el as HTMLElement).style.opacity = j === k ? '1' : '0.18'));
    }
  });
  const a = track?.analysis;
  const keyCol = camelotColor(a?.key?.camelot);
  const separate = async () => {
    if (!track) return;
    try { await api.stems(track.id); } catch (e) { useStore.getState().notify(e instanceof Error ? e.message : String(e), 'error'); return; }
    useStore.getState().notify(backend?.demucs ? 'Separating stems with Demucs (CPU, a few minutes)…' : 'Separating stems (DSP fallback — install Demucs for real AI stems)…');
  };
  return (
    <div className={`panel flex h-full flex-col gap-2 p-2.5 ${deck === 0 ? 'border-deckA/25' : 'border-deckB/25'}`}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => { const id = Number(e.dataTransfer.getData('text/mixr-track')); const t = trackById(id); if (t) void rt.start().then(() => rt.decks[deck].load(t)); }}>
      <div className="flex items-start gap-2">
        <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-lg font-black ${deck === 0 ? 'bg-deckA/15 text-deckA' : 'bg-deckB/15 text-deckB'}`}>{'AB'[deck]}</div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-bold text-white">{ui.loading ? 'Loading…' : track?.title ?? 'No track loaded'}</div>
          <div className="truncate text-[11px] text-ink-300">{track?.artist ?? (ui.error ? <span className="text-hot">{ui.error}</span> : 'Drag a track from the library')}</div>
        </div>
        <div className="text-right">
          <div ref={bpmRef} className="num text-xl font-bold leading-none text-white">---.-</div>
          <div className="num text-[10px] text-ink-300">{(ui.pitch * 100 >= 0 ? '+' : '') + (ui.pitch * 100).toFixed(2)}%</div>
        </div>
        <div className="rounded-md px-1.5 py-1 text-center num text-xs font-bold" style={{ color: keyCol, border: `1px solid ${keyCol}55` }}>{a?.key?.camelot ?? '--'}</div>
      </div>
      <Overview deck={deck} />
      <div className="flex items-center justify-between">
        <div ref={timeRef} className="num text-xs" />
        <div ref={barRef} className="flex gap-1">{[0, 1, 2, 3].map((i) => <span key={i} className={`h-1.5 w-4 rounded-full ${deck === 0 ? 'bg-deckA' : 'bg-deckB'}`} />)}</div>
        <div className="flex gap-1 text-[9px]">
          {a && <span className="chip">E {a.energy.toFixed(1)}</span>}
          {track && track.status !== 'ready' && <span className="chip text-amber">{track.status}</span>}
        </div>
      </div>
      <div className="flex flex-1 gap-2">
        <div className="flex flex-1 flex-col items-center justify-center gap-2">
          <JogWheel deck={deck} />
          <div className="flex gap-1.5">
            <button className="btn h-9 w-14 btn-hot" onClick={() => d()?.cue()} title={`Cue (${deck === 0 ? 'W' : 'O'})`}>CUE</button>
            <button ref={playRef} className={`btn h-9 w-14 data-[on=true]:shadow-glow${accent === 'a' ? 'A' : 'B'} ${deck === 0 ? 'btn-a data-[on=true]:bg-deckA' : 'btn-b data-[on=true]:bg-deckB'} data-[on=true]:text-ink-950`} onClick={() => { void rt.start().then(() => d()?.toggle()); }} title={`Play/Pause (${deck === 0 ? 'Q' : 'P'})`}>▶ ❚❚</button>
            <button className="btn h-9 w-14" onClick={() => d()?.sync()} title={`Beat + bar sync (${deck === 0 ? 'E' : 'I'})`}>SYNC</button>
          </div>
        </div>
        <div className="flex flex-col items-center gap-1">
          <div className="label">Pitch</div>
          <Fader vertical length={128} color={deck === 0 ? '#2fb4ff' : '#a66bff'} center={0.5}
            get={() => 0.5 - useStore.getState().decks[deck].pitch / (2 * useStore.getState().decks[deck].pitchRange)}
            set={(v) => { const r = useStore.getState().decks[deck].pitchRange; d()?.setPitch((0.5 - v) * 2 * r); }} />
          <button className="btn !px-1 !py-0 text-[9px]" onClick={() => useStore.getState().setDeck(deck, { pitchRange: ui.pitchRange === 0.08 ? 0.16 : ui.pitchRange === 0.16 ? 0.5 : 0.08 })}>±{Math.round(ui.pitchRange * 100)}%</button>
          <button className={`btn !px-1 !py-0 text-[9px] ${ui.keyLock ? (deck === 0 ? 'btn-on-a' : 'btn-on-b') : ''}`} onClick={() => d()?.setKeyLock(!ui.keyLock)} title="Key lock: pitch-preserving time stretch">KEY</button>
          <button className={`btn !px-1 !py-0 text-[9px] ${ui.quantize ? (deck === 0 ? 'btn-on-a' : 'btn-on-b') : ''}`} onClick={() => useStore.getState().setDeck(deck, { quantize: !ui.quantize })}>QNT</button>
        </div>
      </div>
      <div className="grid grid-cols-8 gap-1">
        {ui.hotCues.map((c, i) => (
          <button key={i} className="btn h-7 !px-0 text-[10px]" style={c != null ? { background: `hsl(${i * 45} 90% 55%)`, color: '#07080b', borderColor: 'transparent' } : {}}
            onClick={(e) => d()?.hotCue(i, e.shiftKey)} onContextMenu={(e) => { e.preventDefault(); d()?.hotCue(i, true); }} title="Click: set / jump · Shift-click or right-click: delete">{i + 1}</button>
        ))}
      </div>
      <div className="flex items-center gap-1">
        <span className="label w-8">Loop</span>
        {LOOPS.map((b) => (
          <button key={b} className={`btn h-6 flex-1 !px-0 ${ui.loopBeats === b ? 'btn-on-' + accent : ''}`}
            onClick={() => (ui.loopBeats === b ? d()?.loopOff() : d()?.loop(b))}
            onPointerDown={(e) => { if (e.altKey) d()?.rollStart(b); }} onPointerUp={(e) => { if (e.altKey) d()?.rollEnd(); }}
            title="Click: loop · Alt-hold: momentary roll (slip)">{b === 0.5 ? '½' : b}</button>
        ))}
        <button className="btn h-6 !px-1.5" onClick={() => d()?.loopResize(0.5)}>÷2</button>
        <button className="btn h-6 !px-1.5" onClick={() => d()?.loopResize(2)}>×2</button>
      </div>
      <div className="flex items-center gap-1">
        <span className="label w-8">Stem</span>
        {ui.stems === 'ready' ? (['vocals', 'drums', 'bass', 'other'] as const).map((s) => (
          <button key={s} className={`btn h-6 flex-1 !px-0 ${ui.stemMutes[s] ? '' : 'btn-on-' + accent}`} onClick={() => d()?.applyStemMutes({ ...ui.stemMutes, [s]: !ui.stemMutes[s] })} title={`Mute/unmute ${s}`}>{s.slice(0, 3)}</button>
        )) : (
          <button className="btn h-6 flex-1" disabled={!track || track.local || track.stems_status === 'running'} onClick={separate}>
            {track?.stems_status === 'running' ? `Separating ${Math.round((track.stems_progress ?? 0) * 100)}%` : track?.stems_status === 'ready' ? 'Load stems' : 'Separate stems'}
          </button>
        )}
        {track?.stems_status === 'ready' && ui.stems !== 'ready' && <button className="btn h-6" onClick={() => void d()?.loadStems()}>Load</button>}
        <button className="btn h-6 !px-1.5" onClick={() => d()?.backspin()} title="Backspin">⟲</button>
        <button className="btn h-6 !px-1.5" onClick={() => d()?.brake()} title="Brake / power-down">⏻</button>
      </div>
    </div>
  );
}
