import { useRef, useState } from 'react';
import { rate } from '../app/feedback';
import { rt } from '../app/runtime';
import { ALL_TECHNIQUES } from '../brain/planner';
import { fmtTime } from '../brain/music';
import { STYLES, TECHNIQUE_LABEL, defaultSettings, styleById } from '../brain/styles';
import type { MixLength, PlannerSettings, Technique, TransitionPlan, WordplayMode } from '../brain/types';
import { AiMode, trackById, useStore } from '../state/store';
import { Slider, Toggle, useRaf } from './controls';

const TECHS: Technique[] = ALL_TECHNIQUES;

/** 👍 / 👎 for a transition; ratings steer future technique choice. */
export function RateButtons({ plan }: { plan: TransitionPlan }) {
  const [done, setDone] = useState<0 | 1 | -1>(0);
  if (done) return <span className="text-[10px] text-ink-400">{done > 0 ? '👍 saved' : '👎 saved'} — used for future picks</span>;
  return (
    <span className="flex items-center gap-1">
      <button className="btn !px-1.5 !py-0" title="This transition worked" onClick={() => { void rate(plan, 1); setDone(1); }}>👍</button>
      <button className="btn !px-1.5 !py-0" title="This transition did not work" onClick={() => { void rate(plan, -1); setDone(-1); }}>👎</button>
    </span>
  );
}

export function ScoreBars({ plan }: { plan: TransitionPlan }) {
  const b = plan.breakdown;
  const rows: [string, number][] = [['Tempo', b.tempo], ['Harmony', b.harmonic], ['Energy', b.energy], ['Phrase', b.phrase], ['Vocals', b.vocal], ['Genre', b.genre], ['Timing', b.timing ?? b.window], ['Play time', b.playtime ?? b.window], ['Direction', b.direction], ['Style fit', b.preference], ...(b.wordplay != null ? [['Wordplay', b.wordplay] as [string, number]] : [])];
  return (
    <div className="grid grid-cols-3 gap-x-3 gap-y-1">
      {rows.map(([k, v]) => (
        <div key={k} className="flex items-center gap-1.5">
          <span className="w-12 text-[9px] text-ink-400">{k}</span>
          <div className="h-1 flex-1 rounded bg-ink-700"><div className="h-full rounded" style={{ width: `${v * 100}%`, background: v > 0.75 ? '#3dffb0' : v > 0.5 ? '#ffb648' : '#ff3d63' }} /></div>
        </div>
      ))}
    </div>
  );
}

export function PlanCard({ plan, children, compact }: { plan: TransitionPlan; children?: React.ReactNode; compact?: boolean }) {
  const outT = trackById(plan.outId); const inT = trackById(plan.inId);
  return (
    <div className="fade-in rounded-lg border border-ink-600 bg-ink-850 p-2.5">
      <div className="flex items-baseline justify-between gap-2">
        <div className="text-sm font-bold text-white">{plan.name}</div>
        <div className="num text-xs font-bold text-deckB">{plan.score.toFixed(0)}</div>
      </div>
      <div className="mb-1 text-[10px] text-ink-400">{outT?.title} → {inT?.title} · {(plan.lengthBeats / plan.beatsPerBar).toFixed(0)} bars · {TECHNIQUE_LABEL[plan.technique]}</div>
      {plan.link && <div className="mb-1 rounded bg-deckB/10 px-1.5 py-1 text-[11px] text-white">♪ {plan.link.text} <span className="text-ink-400">· {Math.round(plan.link.confidence * 100)}% transcription confidence</span></div>}
      {plan.exception && <div className="mb-1 text-[10px] text-amber">Exception: {plan.exception}</div>}
      {!compact && <ul className="mb-2 list-disc space-y-0.5 pl-4 text-[11px] text-ink-200">{plan.reasons.slice(0, 8).map((r, i) => <li key={i}>{r}</li>)}</ul>}
      {!compact && <ScoreBars plan={plan} />}
      {children && <div className="mt-2 flex flex-wrap gap-1.5">{children}</div>}
    </div>
  );
}

function Countdown() {
  const ref = useRef<HTMLDivElement>(null);
  useRaf(() => {
    const up = useStore.getState().ai.upcoming; if (!ref.current) return;
    if (!up || !rt.ctx) { ref.current.textContent = ''; return; }
    const now = rt.ctx.currentTime;
    ref.current.textContent = now < up.t0 ? `starts in ${fmtTime(up.t0 - now)}` : now < up.pivotTime ? `pivot in ${(up.pivotTime - now).toFixed(1)}s` : now < up.endTime ? `finishing ${(up.endTime - now).toFixed(1)}s` : '';
  });
  return <div ref={ref} className="num text-xs text-amber" />;
}

const MIX_HELP: Record<MixLength, string> = {
  quick: 'Faster song changes: one hook or drop is enough',
  balanced: 'Moderate: the main hook, usually twice',
  full: 'Longer portions of each song',
  adaptive: 'AI decides per song: recognisable songs play longer, repetitive or fading ones leave sooner',
};
const WP_HELP: Record<WordplayMode, string> = {
  off: 'Never use lyrics for transitions',
  natural: 'Only obvious, high-confidence lyrical links (same word or phrase)',
  creative: 'Also thematic links and call-and-response',
  wild: 'Surprising lyrical combinations, lower confidence allowed',
};

/** The plan that is about to happen: what, why, the actual steps, and controls to change it. */
function NextTransition() {
  const ai = useStore((s) => s.ai); const up = ai.upcoming!; const p = up.plan;
  const outT = trackById(p.outId); const inT = trackById(p.inId);
  const [tech, setTech] = useState('');
  const locked = !!rt.ctx && rt.ctx.currentTime > up.t0 - 0.5;
  return (
    <div className="flex min-h-0 flex-col gap-1 overflow-y-auto rounded-lg border border-deckB/50 bg-ink-850 p-2">
      <div className="label text-deckB">Next transition</div>
      <div className="text-[11px] text-ink-300">{outT?.title} → <b className="text-white">{inT?.title}</b></div>
      <div className="text-sm font-bold text-white">{p.name} <span className="num text-xs text-deckB">{p.score.toFixed(0)}</span></div>
      {p.link && <div className="rounded bg-deckB/10 px-1.5 py-1 text-[11px] text-white">♪ {p.link.text}</div>}
      <div className="text-[11px] text-ink-200"><b>Why:</b> {p.reasons.slice(0, 4).join('; ')}</div>
      {p.steps && <ol className="list-decimal space-y-0.5 pl-4 text-[10px] text-ink-300">{p.steps.slice(0, 8).map((x, i) => <li key={i}>{x}</li>)}</ol>}
      <div className="mt-1 flex flex-wrap gap-1">
        <button className="btn !py-0" disabled={locked} onClick={() => rt.director.regenerate()}>Regenerate</button>
        <button className="btn !py-0" disabled={locked} onClick={() => void rt.director.movePoint(-1)}>◀ Earlier</button>
        <button className="btn !py-0" disabled={locked} onClick={() => void rt.director.movePoint(1)}>Later ▶</button>
        <button className="btn !py-0" disabled={locked} onClick={() => void rt.director.skipSoon()}>Skip to next</button>
        <select className="input !py-0 text-[10px]" disabled={locked} value={tech} onChange={(e) => { setTech(e.target.value); if (e.target.value) rt.director.useTechnique(e.target.value as Technique); }}>
          <option value="">Change style…</option>{TECHS.map((t) => <option key={t} value={t}>{TECHNIQUE_LABEL[t]}</option>)}
        </select>
        <PreviewLive plan={p} />
      </div>
    </div>
  );
}

function PreviewLive({ plan }: { plan: TransitionPlan }) {
  const [state, setState] = useState('');
  const go = async () => {
    const { renderPlan } = await import('../app/preview'); const { assessRender } = await import('../audio/quality');
    const o = trackById(plan.outId); const i = trackById(plan.inId); if (!o || !i) return;
    setState('rendering…');
    try { const r = await renderPlan(plan, o, i); const q = assessRender(r, plan); setState(q.ok ? 'checks passed' : q.checks.filter((c) => !c.ok).map((c) => c.detail).join('; ')); }
    catch (e) { setState(String(e)); }
  };
  return <><button className="btn !py-0" onClick={go} title="Render the real audio offline and run the technical checks">Check audio</button>{state && <span className="text-[10px] text-ink-400">{state}</span>}</>;
}

export function AIPanel() {
  const ai = useStore((s) => s.ai);
  const tracks = useStore((s) => s.tracks);
  const setAi = useStore((s) => s.setAi);
  const s = ai.settings;
  const setS = (p: Partial<PlannerSettings>) => setAi({ settings: { ...s, ...p } });
  const style = styleById(ai.styleId);
  const allowed = new Set(s.allowed ?? TECHS);
  const start = async () => { await rt.start(); await rt.director.start(); };
  return (
    <div className="grid h-full grid-cols-[1.1fr_1fr_1fr] gap-3 overflow-hidden">
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto pr-1">
        <div className="flex items-center gap-2">
          {!ai.running
            ? <button className="btn btn-on-b h-10 flex-1 text-sm" onClick={start}>▶ START AI DJ</button>
            : <button className="btn btn-on-hot h-10 flex-1 text-sm" onClick={() => rt.director.stop()}>■ STOP AI DJ</button>}
          <button className="btn btn-hot h-10" disabled={!ai.running && !ai.upcoming} onClick={() => rt.director.takeOver()} title="Esc">TAKE OVER</button>
        </div>
        <div className="flex gap-1">
          {(['autopilot', 'copilot', 'manual'] as AiMode[]).map((m) => (
            <button key={m} className={`btn flex-1 ${ai.mode === m ? 'btn-on-b' : ''}`} onClick={() => setAi({ mode: m })}>{m}</button>
          ))}
        </div>
        <p className="text-[10px] text-ink-400">{ai.mode === 'autopilot' ? 'AI selects, plans and performs every transition.' : ai.mode === 'copilot' ? 'AI prepares three transitions; you approve one before the window.' : 'AI only analyses and recommends; you mix.'}</p>
        <div className="label mt-1">DJ personality</div>
        <div className="grid grid-cols-3 gap-1">
          {STYLES.map((st) => (
            <button key={st.id} title={st.blurb} className={`rounded-md border p-1.5 text-left transition-all ${ai.styleId === st.id ? 'border-deckB bg-deckB/10 shadow-glowB' : 'border-ink-600 hover:border-ink-400'}`}
              onClick={() => setAi({ styleId: st.id, settings: { ...defaultSettings(st), allowed: s.allowed } })}>
              <div className="text-[11px] font-bold text-white">{st.name}</div>
              <div className="line-clamp-2 text-[9px] leading-tight text-ink-400">{st.blurb}</div>
            </button>
          ))}
        </div>
        <div className="label mt-1">Techniques ({style.name} weighting, toggle to allow)</div>
        <div className="flex flex-wrap gap-1">
          {TECHS.map((t) => (
            <button key={t} className={`chip ${allowed.has(t) ? 'border-deckB/70 text-white' : 'opacity-40'}`}
              onClick={() => { const n = new Set(allowed); if (n.has(t)) n.delete(t); else n.add(t); setS({ allowed: [...n] }); }}>
              {TECHNIQUE_LABEL[t]} <span className="text-ink-400">{Math.round(style.weights[t as keyof typeof style.weights] * 100)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="flex min-h-0 flex-col gap-2.5 overflow-y-auto pr-1">
        <Slider label="Transition creativity" value={s.creativity} onChange={(v) => setS({ creativity: v })} />
        <Slider label="Transition intensity / FX" value={s.intensity} onChange={(v) => setS({ intensity: v })} />
        <Slider label="Mix energy direction" value={s.energyDirection} min={-1} max={1} onChange={(v) => setS({ energyDirection: v })} fmt={(v) => (v > 0.15 ? 'push ↑' : v < -0.15 ? 'ease ↓' : 'hold')} />
        <Slider label="Harmonic mixing" value={s.harmonic} onChange={(v) => setS({ harmonic: v })} />
        <Slider label="Vocal overlap avoidance" value={s.vocalAvoid} onChange={(v) => setS({ vocalAvoid: v })} />
        <Slider label="Drop prioritisation" value={s.dropPriority} onChange={(v) => setS({ dropPriority: v })} />
        <div className="flex items-center gap-2"><span className="label">Duration</span>
          {[null, 4, 8, 16, 32].map((b) => <button key={String(b)} className={`btn !px-1.5 !py-0 ${s.durationBars === b ? 'btn-on-b' : ''}`} onClick={() => setS({ durationBars: b })}>{b ?? 'style'}</button>)}
        </div>
        <div className="flex flex-wrap items-center gap-1"><span className="label w-20">Mix length</span>
          {(['quick', 'balanced', 'full', 'adaptive'] as MixLength[]).map((m) => <button key={m} title={MIX_HELP[m]} className={`btn !px-1.5 !py-0 ${(s.mixLength ?? 'adaptive') === m ? 'btn-on-b' : ''}`} onClick={() => setS({ mixLength: m })}>{m === 'adaptive' ? 'Adaptive AI' : m === 'full' ? 'Full experience' : m}</button>)}
        </div>
        <div className="flex flex-wrap items-center gap-1"><span className="label w-20">Wordplay</span>
          {(['off', 'natural', 'creative', 'wild'] as WordplayMode[]).map((m) => <button key={m} title={WP_HELP[m]} className={`btn !px-1.5 !py-0 ${(s.wordplay ?? 'creative') === m ? 'btn-on-b' : ''}`} onClick={() => setS({ wordplay: m })}>{m}</button>)}
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <Toggle on={s.autoTempo} onChange={(v) => setS({ autoTempo: v })} label="Auto tempo match" />
          <Toggle on={s.autoEq} onChange={(v) => setS({ autoEq: v })} label="Auto EQ" />
          <Toggle on={s.autoFx} onChange={(v) => setS({ autoFx: v })} label="Auto effects" />
          <Toggle on={ai.autoSelect} onChange={(v) => setAi({ autoSelect: v })} label="Auto track selection" />
          <Toggle on={s.creativeOverlap} onChange={(v) => setS({ creativeOverlap: v })} label="Creative vocal overlap" />
        </div>
      </div>
      <div className="flex min-h-0 flex-col gap-2 overflow-hidden">
        <div className="flex items-center justify-between"><span className="label">{ai.running ? 'Live' : 'Status'}</span><Countdown /></div>
        <div className="rounded-md border border-ink-700 bg-ink-850 px-2 py-1.5 text-[11px] text-ink-200">{ai.status}</div>
        {ai.upcoming && <NextTransition />}
        {!ai.upcoming && ai.lastDone && <div className="flex items-center gap-2 text-[10px] text-ink-400">Last: {ai.lastDone.name} <RateButtons key={ai.lastDone.id} plan={ai.lastDone} /></div>}
        {ai.suggestions.length > 0 && (
          <div className="flex flex-col gap-1.5 overflow-y-auto">
            <div className="label text-amber">Copilot — approve one</div>
            {ai.suggestions.map((p) => <PlanCard key={p.id} plan={p} compact><button className="btn btn-on-b" onClick={() => rt.director.approve(p)}>Approve</button></PlanCard>)}
          </div>
        )}
        {!ai.running && ai.recommendation && <div><div className="label mb-1">Recommendation for the loaded decks</div><PlanCard plan={ai.recommendation} compact /></div>}
        <div className="label">Queue ({ai.queue.length}){ai.autoSelect ? ' · auto-select fills the rest' : ''}</div>
        <div className="min-h-[40px] flex-1 overflow-y-auto rounded-md border border-ink-700">
          {ai.queue.map((id, i) => { const t = tracks.find((x) => x.id === id); return (
            <div key={`${id}-${i}`} className="flex items-center gap-1 border-b border-ink-800 px-2 py-0.5 text-[11px]">
              <span className="num w-4 text-ink-400">{i + 1}</span><span className="flex-1 truncate">{t?.title}</span>
              <span className="num text-ink-400">{t?.analysis?.bpm?.toFixed(0)} {t?.analysis?.key?.camelot}</span>
              <button className="px-1 text-ink-400 hover:text-white" onClick={() => { const q = [...ai.queue]; if (i > 0) { [q[i - 1], q[i]] = [q[i], q[i - 1]]; setAi({ queue: q }); } }}>↑</button>
              <button className="px-1 text-ink-400 hover:text-hot" onClick={() => setAi({ queue: ai.queue.filter((_, j) => j !== i) })}>×</button>
            </div>); })}
          {!ai.queue.length && <div className="p-2 text-[10px] text-ink-400">Add tracks with the <b>AI</b> button in the library, or generate a setlist.</div>}
        </div>
        <div className="max-h-24 overflow-y-auto text-[10px] text-ink-400">{ai.log.slice(0, 12).map((l) => <div key={l.t + l.msg}>{new Date(l.t).toLocaleTimeString()} · {l.msg}</div>)}</div>
      </div>
    </div>
  );
}
