import { useEffect, useRef, useState } from 'react';
import { WEB } from './api';
import { rt } from './app/runtime';
import { boot } from './app/sync';
import { fmtTime } from './brain/music';
import { BottomTab, useStore } from './state/store';
import { ControllersPanel } from './ui/ControllersPanel';
import { RequestsButton } from './ui/RequestsButton';
import { AIPanel } from './ui/AIPanel';
import { Deck } from './ui/Deck';
import { DownloadsPanel } from './ui/DownloadsPanel';
import { Library } from './ui/Library';
import { Mixer } from './ui/Mixer';
import { SetlistPanel } from './ui/SetlistPanel';
import { TimelineEditor } from './ui/TimelineEditor';
import { TransitionLab } from './ui/TransitionLab';
import { Waveforms } from './ui/Waveforms';
import { useRaf } from './ui/controls';

const TABS: { id: BottomTab; label: string }[] = [
  { id: 'library', label: 'Library' }, { id: 'downloads', label: 'Downloads' },
  { id: 'ai', label: 'AI DJ' }, { id: 'lab', label: 'Transition Lab' },
  { id: 'editor', label: 'Timeline Editor' }, { id: 'setlist', label: 'Setlist' }, { id: 'record', label: 'Record' },
  { id: 'hardware', label: 'Controllers' },
];

function RecordPanel() {
  const rec = useStore((s) => s.rec);
  return (
    <div className="flex h-full flex-col items-start gap-3">
      <p className="max-w-xl text-xs text-ink-300">Records the actual master output after the limiter — every deck, transition, EQ move and effect, exactly as you hear it. For a full set without playing it in real time, use <b>Setlist → Render</b>.</p>
      <div className="flex items-center gap-2">
        {!rec.active ? <button className="btn btn-hot h-10 px-5 text-sm" onClick={() => void rt.start().then(() => rt.recorder.start())}>● Start recording</button>
          : <button className="btn btn-on-hot pulse-hot h-10 px-5 text-sm" onClick={() => rt.recorder.stop()}>■ Stop recording</button>}
        <span className="num text-2xl font-bold">{fmtTime(rec.frames / 44100)}</span>
      </div>
      <div className="flex gap-2">
        <button className="btn" disabled={!rec.hasTake || rec.active} onClick={() => rt.recorder.export('wav')}>Save mix · WAV</button>
        <button className="btn" disabled={!rec.hasTake || rec.active} onClick={() => rt.recorder.export('mp3')}>Save mix · MP3 320</button>
      </div>
    </div>
  );
}

function Header() {
  const backend = useStore((s) => s.backend);
  const err = useStore((s) => s.backendError);
  const ai = useStore((s) => s.ai);
  const rec = useStore((s) => s.rec);
  const perf = useStore((s) => s.fullscreen);
  const ctrl = useStore((s) => s.controller.activeName);
  const lat = useRef<HTMLSpanElement>(null);
  useRaf(() => { if (lat.current && rt.ctx) lat.current.textContent = `${Math.round(((rt.ctx.baseLatency || 0) + (rt.ctx.outputLatency || 0)) * 1000)} ms`; });
  return (
    <div className="flex items-center gap-3 px-1">
      <div className="flex items-center gap-2">
        <img src={`${import.meta.env.BASE_URL}mixr-icon.svg`} alt="" className="h-7 w-7 drop-shadow-[0_0_6px_rgba(166,107,255,.55)]" />
        <span className="bg-gradient-to-r from-deckA via-deckB to-hot bg-clip-text text-xl font-black tracking-tight text-transparent">MIXR AI</span>
        <span className="hidden text-[10px] font-semibold uppercase tracking-[.2em] text-ink-400 lg:inline">Your Music. Your Mix. Your Rules.</span>
      </div>
      <div className="ml-auto flex items-center gap-2 text-[10px]">
        {ai.running && <span className="chip border-deckB text-deckB">AI {ai.mode.toUpperCase()} · {ai.styleId}</span>}
        <button className={`chip ${ctrl ? 'border-mint/60 text-mint' : 'text-ink-400'}`} onClick={() => useStore.getState().set({ tab: 'hardware' })} title="Controllers & sound card">
          {ctrl ? `🎛 ${ctrl}` : '🎛 no controller'}
        </button>
        {!WEB && <RequestsButton />}
        {WEB
          ? <a className="chip border-deckA/60 text-deckA hover:bg-ink-800" href="../#download" target="_top" title="The desktop app adds AI stem separation and song requests from guests' phones">browser version · get the desktop app</a>
          : <span className={`chip ${err ? 'border-hot text-hot' : 'text-ink-300'}`} title={err ?? ''}>{err ? 'backend offline' : backend ? `analysis online${backend.demucs ? ' · demucs' : ' · dsp stems'}` : 'connecting…'}</span>}
        <span className="chip">latency <span ref={lat} className="num">—</span></span>
        <button className={`btn ${rec.active ? 'btn-on-hot pulse-hot' : 'btn-hot'}`} onClick={() => void rt.start().then(() => (rec.active ? rt.recorder.stop() : rt.recorder.start()))}>● REC {rec.active ? fmtTime(rec.frames / 44100) : ''}</button>
        <button className={`btn ${perf ? 'btn-on-b' : ''}`} title="Performance mode: hide the library, enlarge waveforms (F for fullscreen)" onClick={() => useStore.getState().set({ fullscreen: !perf })}>PERFORM</button>
        <button className="btn" onClick={() => { if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen(); }} title="F">⛶</button>
      </div>
    </div>
  );
}

function useKeyboard() {
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input,select,textarea')) return;
      const d = rt.decks; if (!d) return;
      const k = e.key.toLowerCase();
      const map: Record<string, () => void> = {
        q: () => d[0].toggle(), w: () => d[0].cue(), e: () => d[0].sync(),
        p: () => d[1].toggle(), o: () => d[1].cue(), i: () => d[1].sync(),
        z: () => (useStore.getState().decks[0].loopBeats ? d[0].loopOff() : d[0].loop(4)),
        m: () => (useStore.getState().decks[1].loopBeats ? d[1].loopOff() : d[1].loop(4)),
        arrowleft: () => rt.engine.globals.xfade.set(Math.max(0, rt.engine.globals.xfade.current(rt.ctx.currentTime) - 0.05)),
        arrowright: () => rt.engine.globals.xfade.set(Math.min(1, rt.engine.globals.xfade.current(rt.ctx.currentTime) + 0.05)),
        f: () => { if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen(); },
        r: () => (useStore.getState().rec.active ? rt.recorder.stop() : rt.recorder.start()),
        escape: () => { if (useStore.getState().ai.running || useStore.getState().ai.upcoming) rt.director.takeOver(); },
      };
      if ('1234'.includes(k) && k) { d[0].hotCue(Number(k) - 1, e.shiftKey); e.preventDefault(); return; }
      if ('7890'.includes(k) && k) { d[1].hotCue('7890'.indexOf(k), e.shiftKey); e.preventDefault(); return; }
      if (map[k]) { e.preventDefault(); rt.resume(); map[k](); }
    };
    window.addEventListener('keydown', down);
    return () => window.removeEventListener('keydown', down);
  }, []);
}

export default function App() {
  const ready = useStore((s) => s.audioReady);
  const tab = useStore((s) => s.tab);
  const toast = useStore((s) => s.toast);
  const set = useStore((s) => s.set);
  const perf = useStore((s) => s.fullscreen);
  useEffect(() => {
    void boot();
    rt.initMidi();
    // the desktop app allows audio without a click, so skip the start screen there
    if (navigator.userAgent.includes('Electron')) void rt.start().catch(() => undefined);
  }, []);
  useKeyboard();
  const [big, setBig] = useState(false);
  return (
    <div className={`grid h-full w-full grid-cols-[minmax(0,1fr)] gap-2 overflow-y-auto overflow-x-clip bg-[radial-gradient(ellipse_at_top,_#141a2a_0%,_#07080b_60%)] p-2 ${perf ? 'grid-rows-[auto_minmax(200px,1fr)_auto]' : 'grid-rows-[auto_minmax(130px,19vh)_auto_minmax(240px,1fr)]'}`}>
      <Header />
      <div className="min-h-0 min-w-0"><Waveforms /></div>
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-2">
        <Deck deck={0} />
        <Mixer />
        <Deck deck={1} />
      </div>
      {!perf && <div className={`panel flex min-h-0 min-w-0 flex-col overflow-x-clip ${big ? 'fixed inset-x-2 bottom-2 top-[52px] z-30 !bg-ink-950 shadow-panel' : ''}`}>
        <div className="flex min-w-0 border-b border-ink-700 px-2">
          {TABS.filter((t) => !WEB || t.id !== 'downloads').map((t) => <button key={t.id} className={`tab ${tab === t.id ? 'tab-on' : ''}`} onClick={() => set({ tab: t.id })}>{t.label}</button>)}
          <div className="ml-auto min-w-0 truncate self-center text-[9px] text-ink-500">Q/W/E play·cue·sync A — P/O/I B — 1-4 / 7-0 hot cues — ←→ xfader — Esc take over</div>
          <button className="btn my-1 ml-2 !py-0" title={big ? 'Back to the decks (they keep playing)' : 'Give this panel the whole window (the decks keep playing)'} onClick={() => setBig(!big)}>{big ? '⤡ Shrink' : '⤢ Expand'}</button>
        </div>
        <div className="min-h-0 min-w-0 flex-1 overflow-x-clip p-2">
          {tab === 'library' && <Library />}
          {!WEB && tab === 'downloads' && <DownloadsPanel />}
          {tab === 'ai' && <AIPanel />}
          {tab === 'lab' && <TransitionLab />}
          {tab === 'editor' && <TimelineEditor />}
          {tab === 'setlist' && <SetlistPanel />}
          {tab === 'record' && <RecordPanel />}
          {tab === 'hardware' && <ControllersPanel />}
        </div>
      </div>}
      {!ready && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-ink-950/80 backdrop-blur-sm">
          <button className="group flex flex-col items-center gap-3" onClick={() => void rt.start()}>
            <img src={`${import.meta.env.BASE_URL}mixr-icon.svg`} alt="MIXR AI" className="h-32 w-32 drop-shadow-[0_0_24px_rgba(166,107,255,.55)] transition-transform group-hover:scale-105" />
            <div className="bg-gradient-to-r from-deckA via-deckB to-hot bg-clip-text text-3xl font-black text-transparent">MIXR AI</div>
            <div className="text-xs uppercase tracking-[.25em] text-ink-300">Click to start the audio engine</div>
          </button>
        </div>
      )}
      {toast && <div className={`fade-in fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg border px-4 py-2 text-xs shadow-panel ${toast.kind === 'error' ? 'border-hot bg-ink-900 text-hot' : 'border-deckB/60 bg-ink-900 text-ink-100'}`}>{toast.msg}</div>}
    </div>
  );
}
