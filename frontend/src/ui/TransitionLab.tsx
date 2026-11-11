import { useEffect, useState } from 'react';
import { api } from '../api';
import { feedbackBias } from '../app/feedback';
import { ensureLyrics, lyricsAvailable, lyricsFor, lyricsState, onLyricsChange } from '../app/lyrics';
import { assessRender, type QualityReport } from '../audio/quality';
import { onPreviewChange, playingPreview, playRendered, renderPlan, stopPreview } from '../app/preview';
import { rt } from '../app/runtime';
import { download, wavEncoder } from '../audio/exporters';
import type { Rendered } from '../audio/offline';
import { planCandidates, threeOptions } from '../brain/planner';
import { styleById } from '../brain/styles';
import type { Technique, TransitionPlan } from '../brain/types';
import { trackById, useStore } from '../state/store';
import { PlanCard, RateButtons } from './AIPanel';
import { Slider } from './controls';

interface Preset { technique: Technique; variant?: string; bars: number; styleId: string; creativity: number; intensity: number }

function useRerender() { const [, f] = useState(0); useEffect(() => { const off = onPreviewChange(() => f((x) => x + 1)); return () => { off(); }; }, []); }

export function PreviewButton({ plan, onRendered }: { plan: TransitionPlan; onRendered?: (r: Rendered) => void }) {
  useRerender();
  const [state, setState] = useState<'idle' | 'rendering' | 'ready' | 'error'>('idle');
  const [rendered, setRendered] = useState<Rendered | null>(null);
  const [quality, setQuality] = useState<QualityReport | null>(null);
  const playing = playingPreview()?.id === plan.id;
  const go = async () => {
    if (playing) { stopPreview(); return; }
    const out = trackById(plan.outId); const inn = trackById(plan.inId); if (!out || !inn) return;
    setState('rendering');
    try { const r = await renderPlan(plan, out, inn); setRendered(r); setQuality(assessRender(r, plan)); onRendered?.(r); setState('ready'); await playRendered(plan.id, r); }
    catch (e) { setState('error'); useStore.getState().notify(`Preview failed: ${e}`, 'error'); }
  };
  return (
    <>
      <button className={`btn ${playing ? 'btn-on-hot' : 'btn-on-b'}`} onClick={go} disabled={state === 'rendering'}>{state === 'rendering' ? 'Rendering…' : playing ? '■ Stop' : '▶ Preview'}</button>
      {rendered && <button className="btn" onClick={() => { const e = wavEncoder(rendered.sampleRate); e.push(rendered.left, rendered.right); download(e.finish(), `MIXR-${plan.name.replace(/[^\w]+/g, '_')}.wav`); }}>WAV</button>}
      {rendered && <RateButtons plan={plan} />}
      {quality && (
        <div className="basis-full text-[10px]">
          {quality.checks.map((c) => <div key={c.id} className={c.ok ? 'text-ink-400' : 'text-amber'}>{c.ok ? '✓' : '⚠'} {c.detail}</div>)}
        </div>
      )}
    </>
  );
}

export function TransitionLab() {
  const tracks = useStore((s) => s.tracks.filter((t) => t.analysis));
  const decks = useStore((s) => s.decks);
  const ai = useStore((s) => s.ai);
  const [aId, setA] = useState<number | null>(decks[0].trackId);
  const [bId, setB] = useState<number | null>(decks[1].trackId);
  const [creativity, setCreativity] = useState(ai.settings.creativity);
  const [opts, setOpts] = useState<TransitionPlan[]>([]);
  const [seed, setSeed] = useState(1);
  const [presets, setPresets] = useState<{ id: number; name: string; data: Preset }[]>([]);
  useEffect(() => { setA((x) => x ?? decks[0].trackId); setB((x) => x ?? decks[1].trackId); }, [decks]);
  useEffect(() => { api.docs<Preset>('preset').then(setPresets).catch(() => undefined); }, []);
  const A = trackById(aId); const B = trackById(bId);
  const stems = { out: A?.stems_status === 'ready', in: B?.stems_status === 'ready' };

  const [, bumpL] = useState(0);
  useEffect(() => onLyricsChange(() => bumpL((x) => x + 1)), []);
  const [canLyrics, setCanLyrics] = useState(false);
  useEffect(() => { void lyricsAvailable().then(setCanLyrics); }, []);
  const lyr = { out: lyricsFor(A?.id), in: lyricsFor(B?.id) };
  const generate = (s = seed, preset?: Preset) => {
    if (!A || !B) return;
    stopPreview();
    const style = styleById(preset?.styleId ?? ai.styleId);
    const settings = { ...ai.settings, creativity: preset?.creativity ?? creativity, ...(preset ? { intensity: preset.intensity, durationBars: preset.bars, allowed: [preset.technique] } : {}) };
    const res = preset
      ? planCandidates({ out: A, inn: B, style, settings, seed: s, stemsReady: stems, lyrics: lyr, feedback: feedbackBias() }).filter((p) => !preset.variant || p.variant === preset.variant).slice(0, 3)
      : threeOptions({ out: A, inn: B, style, settings, seed: s, stemsReady: stems, lyrics: lyr, feedback: feedbackBias() });
    setOpts(res);
    if (!res.length) useStore.getState().notify('No valid transition for that preset on these tracks', 'error');
  };
  const savePreset = async (p: TransitionPlan) => {
    const name = prompt('Preset name', p.name); if (!name) return;
    await api.saveDoc('preset', name, { technique: p.technique, variant: p.variant, bars: Math.round(p.lengthBeats / p.beatsPerBar), styleId: ai.styleId, creativity: p.creativity, intensity: ai.settings.intensity } satisfies Preset);
    setPresets(await api.docs<Preset>('preset'));
  };
  const perform = async (p: TransitionPlan) => {
    await rt.start();
    // put Out on deck A and In on deck B, then execute on the live engine
    const out = trackById(p.outId)!; const inn = trackById(p.inId)!;
    if (rt.decks[0].track?.id !== out.id) await rt.decks[0].load(out);
    if (rt.decks[1].track?.id !== inn.id) await rt.decks[1].load(inn);
    await rt.director.perform(p, 0);
    useStore.getState().notify('Performing on the live decks — watch the mixer');
  };
  const pick = (v: string, set: (n: number | null) => void) => set(v ? Number(v) : null);
  return (
    <div className="flex h-full gap-3 overflow-hidden">
      <div className="flex w-64 shrink-0 flex-col gap-2">
        <label className="flex flex-col gap-1"><span className="label text-deckA">Song A (outgoing)</span>
          <select className="input" value={aId ?? ''} onChange={(e) => pick(e.target.value, setA)}><option value="">—</option>{tracks.map((t) => <option key={t.id} value={t.id}>{t.title} · {t.analysis?.bpm?.toFixed(0)} {t.analysis?.key?.camelot}</option>)}</select></label>
        <label className="flex flex-col gap-1"><span className="label text-deckB">Song B (incoming)</span>
          <select className="input" value={bId ?? ''} onChange={(e) => pick(e.target.value, setB)}><option value="">—</option>{tracks.map((t) => <option key={t.id} value={t.id}>{t.title} · {t.analysis?.bpm?.toFixed(0)} {t.analysis?.key?.camelot}</option>)}</select></label>
        <Slider label="Creativity" value={creativity} onChange={setCreativity} />
        <button className="btn btn-on-b h-10 text-sm" disabled={!A || !B || A.id === B.id} onClick={() => generate()}>✦ GENERATE AI TRANSITION</button>
        <div className="flex gap-1">
          <button className="btn flex-1" disabled={!opts.length} onClick={() => { const s = seed + 1; setSeed(s); setCreativity((c) => Math.max(0, c - 0.25)); generate(s); }}>Safer</button>
          <button className="btn flex-1" disabled={!opts.length} onClick={() => { const s = seed + 1; setSeed(s); generate(s); }}>Regenerate</button>
          <button className="btn flex-1" disabled={!opts.length} onClick={() => { const s = seed + 1; setSeed(s); setCreativity((c) => Math.min(1, c + 0.25)); generate(s); }}>Wilder</button>
        </div>
        {canLyrics && A && B && (
          <div className="rounded border border-ink-700 p-1.5 text-[10px] text-ink-300">
            <div className="label mb-0.5">Lyrics for wordplay</div>
            {[A, B].map((t) => { const st = lyricsState(t.id); return (
              <div key={t.id} className="flex items-center gap-1"><span className="flex-1 truncate">{t.title}</span>
                <span>{st?.status === 'ready' ? `${st.data?.words.length ?? 0} words` : st?.status === 'running' || st?.status === 'queued' ? `transcribing ${Math.round((st.progress ?? 0) * 100)}%` : st?.status === 'failed' ? 'failed' : 'none'}</span>
                {st?.status !== 'ready' && st?.status !== 'running' && st?.status !== 'queued' && <button className="btn !px-1 !py-0" onClick={() => void ensureLyrics(t.id)}>Transcribe</button>}
              </div>); })}
            {lyr.out && lyr.in ? <div className="text-ink-400">Wordplay can use both songs' lyrics.</div> : <div className="text-ink-400">Both songs need lyrics for wordplay (runs on this computer).</div>}
          </div>
        )}
        {(A?.stems_status !== 'ready' || B?.stems_status !== 'ready') && <p className="text-[10px] text-ink-400">Separate stems on both songs (deck → Separate stems) to unlock acapella mashups.</p>}
        <div className="label mt-2">Saved presets</div>
        <div className="flex-1 overflow-y-auto">
          {presets.map((p) => (
            <div key={p.id} className="group flex items-center gap-1 border-b border-ink-800 py-0.5 text-[11px]">
              <button className="flex-1 truncate text-left hover:text-white" onClick={() => generate(seed, p.data)} title="Apply preset to Song A → Song B">{p.name}</button>
              <button className="hidden text-ink-400 hover:text-hot group-hover:block" onClick={() => void api.delDoc('preset', p.id).then(() => api.docs<Preset>('preset').then(setPresets))}>×</button>
            </div>
          ))}
          {!presets.length && <div className="text-[10px] text-ink-500">Save a transition you like to reuse it on other songs.</div>}
        </div>
      </div>
      <div className="grid min-w-0 flex-1 grid-cols-3 gap-2 overflow-y-auto">
        {opts.map((p, i) => (
          <PlanCard key={p.id} plan={{ ...p, name: `${'ABC'[i]} — ${p.name}` }}>
            <PreviewButton plan={p} />
            <button className="btn" onClick={() => { useStore.getState().set({ editor: { plan: p }, tab: 'editor' }); }}>Edit</button>
            <button className="btn" onClick={() => void perform(p)}>Perform live</button>
            <button className="btn" onClick={() => void savePreset(p)}>Save preset</button>
          </PlanCard>
        ))}
        {!opts.length && (
          <div className="col-span-3 flex h-full flex-col items-center justify-center gap-2 text-center text-ink-300">
            <div className="text-lg font-bold text-white">Transition Lab</div>
            <div className="max-w-md text-xs">Pick two analysed songs and generate. MIXR finds valid windows, builds three different plans, renders each through the real audio engine offline, and explains its choices. Every preview is processed audio from your tracks.</div>
          </div>
        )}
      </div>
    </div>
  );
}
