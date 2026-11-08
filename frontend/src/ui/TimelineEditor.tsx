/** Transition timeline editor: both songs on a shared beat axis, draggable automation for every lane.
 * Releasing a point re-renders the transition through the real engine and plays it from just before
 * the edit, so changes are heard immediately. */
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { playingPreview, playRendered, renderPlan, stopPreview } from '../app/preview';
import { rt } from '../app/runtime';
import { loadTrackAudio, Decoded } from '../audio/loader';
import { beatToSec } from '../brain/music';
import type { LaneKey, LanePt, TransitionPlan } from '../brain/types';
import { trackById, useStore } from '../state/store';
import { useRaf } from './controls';

const LANE_INFO: Record<string, { label: string; min: number; max: number; color: string }> = {
  xfade: { label: 'Crossfader', min: 0, max: 1, color: '#e6eaf3' },
  riser: { label: 'Riser FX', min: 0, max: 1, color: '#ffb648' },
  eqLow: { label: 'EQ Low', min: -1, max: 1, color: '#ff3d63' }, eqMid: { label: 'EQ Mid', min: -1, max: 1, color: '#ffb648' }, eqHigh: { label: 'EQ High', min: -1, max: 1, color: '#3dffb0' },
  filter: { label: 'Filter', min: -1, max: 1, color: '#ffb648' }, fader: { label: 'Fader', min: 0, max: 1, color: '#e6eaf3' },
  echoSend: { label: 'Echo', min: 0, max: 1, color: '#a66bff' }, echoFb: { label: 'Echo fdbk', min: 0, max: 0.92, color: '#a66bff' },
  delaySend: { label: 'Delay', min: 0, max: 1, color: '#a66bff' }, reverbSend: { label: 'Reverb', min: 0, max: 1, color: '#2fb4ff' },
  stemVocal: { label: 'Stem vocal', min: 0, max: 1, color: '#3dffb0' }, stemInst: { label: 'Stem inst', min: 0, max: 1, color: '#3dffb0' },
};
const info = (k: string) => LANE_INFO[k.includes('.') ? k.split('.')[1] : k];
const ADDABLE: LaneKey[] = ['out.eqLow', 'out.eqMid', 'out.eqHigh', 'out.filter', 'out.fader', 'out.echoSend', 'out.reverbSend', 'in.eqLow', 'in.eqMid', 'in.eqHigh', 'in.filter', 'in.fader', 'in.echoSend', 'riser'];
const LABEL_W = 92; const WAVE_H = 46; const LANE_H = 34;

const clone = (p: TransitionPlan): TransitionPlan => JSON.parse(JSON.stringify(p));

export function TimelineEditor() {
  const source = useStore((s) => s.editor.plan);
  const [plan, setPlan] = useState<TransitionPlan | null>(source ? clone(source) : null);
  const [snap, setSnap] = useState(true);
  const [autoPlay, setAutoPlay] = useState(true);
  const [status, setStatus] = useState('');
  const [audio, setAudio] = useState<[Decoded | null, Decoded | null]>([null, null]);
  const cv = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ lane: LaneKey; idx: number } | null>(null);
  const planRef = useRef(plan); planRef.current = plan;
  const version = useRef(0);

  useEffect(() => { if (source) setPlan(clone(source)); }, [source]);
  useEffect(() => {
    if (!plan) return;
    const o = trackById(plan.outId); const i = trackById(plan.inId);
    if (o && i) void rt.start().then(() => Promise.all([loadTrackAudio(o), loadTrackAudio(i)])).then((x) => setAudio([x[0], x[1]]));
  }, [plan?.outId, plan?.inId]);

  const lanes = plan ? (Object.keys(plan.lanes) as LaneKey[]).filter((k) => plan.lanes[k]?.length) : [];
  const beatsShown = plan ? plan.lengthBeats + 2 * plan.beatsPerBar : 64;
  const startBeat = plan ? -plan.beatsPerBar : 0;

  const geom = () => { const c = cv.current!; const W = c.clientWidth; return { W, xOf: (b: number) => LABEL_W + ((b - startBeat) / beatsShown) * (W - LABEL_W - 8), bOf: (x: number) => startBeat + ((x - LABEL_W) / (W - LABEL_W - 8)) * beatsShown }; };
  const rowTop = (i: number) => 2 * WAVE_H + 8 + i * LANE_H;

  useRaf(() => {
    const c = cv.current; const p = planRef.current; if (!c || !p) return;
    const dpr = window.devicePixelRatio || 1; const W = c.clientWidth; const H = c.clientHeight;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    const g = c.getContext('2d')!; g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#0a0c11'; g.fillRect(0, 0, W, H);
    const { xOf } = geom();
    // bars
    for (let b = Math.ceil(startBeat); b <= startBeat + beatsShown; b++) {
      const X = xOf(b); const bar = b % p.beatsPerBar === 0; const phrase = b % (8 * p.beatsPerBar) === 0;
      g.fillStyle = phrase ? 'rgba(255,61,99,.5)' : bar ? 'rgba(255,255,255,.14)' : 'rgba(255,255,255,.04)';
      g.fillRect(X, 0, 1, H);
      if (bar) { g.fillStyle = '#55607a'; g.font = '9px JetBrains Mono'; g.fillText(String(b / p.beatsPerBar + 1), X + 2, 9); }
    }
    // waveforms on the beat axis
    const drawWave = (d: Decoded | null, y: number, srcOfBeat: (b: number) => number | null, color: string, label: string) => {
      g.fillStyle = '#55607a'; g.font = '700 10px Inter'; g.fillText(label, 6, y + WAVE_H / 2 + 3);
      if (!d) return;
      const bin = d.wave.binFrames / d.sampleRate;
      for (let x = LABEL_W; x < W - 8; x++) {
        const t0 = srcOfBeat(geom().bOf(x)); const t1 = srcOfBeat(geom().bOf(x + 1));
        if (t0 == null || t1 == null || t0 < 0) continue;
        const b0 = Math.floor(t0 / bin); const b1 = Math.max(b0, Math.floor(t1 / bin));
        let pk = 0; for (let k = b0; k <= b1 && k < d.wave.low.length; k++) pk = Math.max(pk, d.wave.low[k], d.wave.mid[k] * 1.3);
        const hgt = Math.min(1, pk * 1.2) * (WAVE_H / 2 - 2);
        g.fillStyle = color; g.fillRect(x, y + WAVE_H / 2 - hgt, 1, hgt * 2);
      }
    };
    drawWave(audio[0], 4, (b) => p.outStart + (b * 60) / p.outBpm, '#2fb4ff', 'OUT');
    drawWave(audio[1], WAVE_H + 6, (b) => (b < p.entryBeat ? null : p.inStart + ((b - p.entryBeat) * 60) / p.inBpm), '#a66bff', 'IN');
    // events
    for (const ev of p.events) {
      const X = xOf(ev.beat); g.fillStyle = ev.role === 'out' ? '#2fb4ff' : '#a66bff';
      g.fillRect(X - 1, ev.role === 'out' ? 4 : WAVE_H + 6, 2, WAVE_H);
      g.font = '700 9px Inter'; g.fillText(ev.kind === 'loop' ? `loop ${ev.beats}` : ev.kind, X + 3, (ev.role === 'out' ? 14 : WAVE_H + 16));
    }
    g.fillStyle = '#ff3d63'; g.fillRect(xOf(p.pivotBeat) - 1, 0, 2, 2 * WAVE_H + 8);
    // lanes
    const ls = (Object.keys(p.lanes) as LaneKey[]).filter((k) => p.lanes[k]?.length);
    ls.forEach((k, i) => {
      const top = rowTop(i); const inf = info(k);
      g.fillStyle = i % 2 ? '#0d1016' : '#0b0d12'; g.fillRect(0, top, W, LANE_H);
      g.fillStyle = k.startsWith('out') ? '#2fb4ff' : k.startsWith('in') ? '#a66bff' : '#b8c0d3';
      g.font = '700 10px Inter'; g.fillText(`${k.startsWith('out') ? 'A ' : k.startsWith('in') ? 'B ' : ''}${inf.label}`, 6, top + LANE_H / 2 + 3);
      const yOf = (v: number) => top + LANE_H - 4 - ((v - inf.min) / (inf.max - inf.min)) * (LANE_H - 8);
      if (inf.min < 0) { g.fillStyle = 'rgba(255,255,255,.08)'; g.fillRect(LABEL_W, yOf(0), W, 1); }
      const pts = p.lanes[k]!;
      g.strokeStyle = inf.color; g.lineWidth = 1.5; g.beginPath();
      g.moveTo(LABEL_W, yOf(pts[0].v));
      pts.forEach((pt, j) => {
        const X = xOf(pt.beat);
        if (j > 0 && pt.curve === 'step') { g.lineTo(X, yOf(pts[j - 1].v)); g.lineTo(X, yOf(pt.v)); }
        else if (j > 0 && pt.curve === 'ease') { const px = xOf(pts[j - 1].beat); for (let s = 1; s <= 12; s++) { const x = s / 12; const y = x * x * (3 - 2 * x); g.lineTo(px + (X - px) * x, yOf(pts[j - 1].v + (pt.v - pts[j - 1].v) * y)); } }
        else g.lineTo(X, yOf(pt.v));
      });
      g.lineTo(W, yOf(pts[pts.length - 1].v)); g.stroke();
      pts.forEach((pt) => { g.fillStyle = inf.color; g.beginPath(); g.arc(xOf(pt.beat), yOf(pt.v), 4, 0, Math.PI * 2); g.fill(); });
    });
    // preview playhead
    const pv = playingPreview();
    if (pv && pv.id.startsWith(p.id)) {
      const pre = (4 * p.beatsPerBar * 60) / p.tempo.start; const t = pv.elapsed - Math.min(pre, p.outStart);
      // invert beatToSec numerically
      let lo = startBeat; let hi = startBeat + beatsShown;
      for (let k = 0; k < 30; k++) { const m = (lo + hi) / 2; if ((m < 0 ? (m * 60) / p.tempo.start : beatToSec(p.tempo, m)) < t) lo = m; else hi = m; }
      g.fillStyle = '#3dffb0'; g.fillRect(xOf(lo), 0, 2, H);
    }
  });

  if (!plan) return <div className="flex h-full items-center justify-center text-sm text-ink-300">Open a transition from the Transition Lab (Edit) to edit its automation.</div>;

  const hit = (x: number, y: number): { lane: LaneKey; idx: number } | null => {
    const { xOf } = geom();
    for (let i = 0; i < lanes.length; i++) {
      const top = rowTop(i); if (y < top || y > top + LANE_H) continue;
      const k = lanes[i]; const inf = info(k);
      const pts = plan.lanes[k]!;
      for (let j = 0; j < pts.length; j++) {
        const yy = top + LANE_H - 4 - ((pts[j].v - inf.min) / (inf.max - inf.min)) * (LANE_H - 8);
        if (Math.abs(xOf(pts[j].beat) - x) < 7 && Math.abs(yy - y) < 8) return { lane: k, idx: j };
      }
    }
    return null;
  };
  const laneAt = (y: number) => { const i = Math.floor((y - rowTop(0)) / LANE_H); return i >= 0 && i < lanes.length ? i : -1; };
  const valueAt = (i: number, y: number) => { const inf = info(lanes[i]); const top = rowTop(i); return Math.min(inf.max, Math.max(inf.min, inf.min + ((top + LANE_H - 4 - y) / (LANE_H - 8)) * (inf.max - inf.min))); };
  const q = (b: number) => (snap ? Math.round(b * 4) / 4 : b);

  const commit = async (p: TransitionPlan, focusBeat?: number) => {
    const next = { ...p, id: `${p.id.split('~')[0]}~${++version.current}` };
    setPlan(next);
    if (!autoPlay) return;
    const o = trackById(p.outId); const i = trackById(p.inId); if (!o || !i) return;
    setStatus('Rendering…');
    try {
      const r = await renderPlan(next, o, i);
      setStatus('');
      const pre = Math.min((4 * p.beatsPerBar * 60) / p.tempo.start, p.outStart);
      const at = focusBeat !== undefined ? Math.max(0, pre + beatToSec(p.tempo, Math.max(0, focusBeat - 2 * p.beatsPerBar))) : 0;
      await playRendered(next.id, r, at);
    } catch (e) { setStatus(`Render failed: ${e}`); }
  };
  const mutate = (f: (p: TransitionPlan) => void, focus?: number) => { const p = clone(plan); f(p); void commit(p, focus); };
  const bar = plan.beatsPerBar;

  return (
    <div className="flex h-full flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-sm font-bold text-white">{plan.name}</span>
        <span className="text-[10px] text-ink-400">{trackById(plan.outId)?.title} → {trackById(plan.inId)?.title}</span>
        <div className="ml-3 flex items-center gap-1"><span className="label">Start</span>
          <button className="btn !py-0" onClick={() => mutate((p) => { p.outStart -= (bar * 60) / p.outBpm; })}>−bar</button>
          <button className="btn !py-0" onClick={() => mutate((p) => { p.outStart += (bar * 60) / p.outBpm; })}>+bar</button></div>
        <div className="flex items-center gap-1"><span className="label">In cue</span>
          <button className="btn !py-0" onClick={() => mutate((p) => { p.inStart = Math.max(0, p.inStart - (bar * 60) / p.inBpm); p.events = p.events.map((e) => (e.kind === 'play' && e.role === 'in' ? { ...e, pos: p.inStart } : e)); })}>−bar</button>
          <button className="btn !py-0" onClick={() => mutate((p) => { p.inStart += (bar * 60) / p.inBpm; p.events = p.events.map((e) => (e.kind === 'play' && e.role === 'in' ? { ...e, pos: p.inStart } : e)); })}>+bar</button>
          <button className="btn !py-0" title="Beat alignment nudge" onClick={() => mutate((p) => { p.inStart += 0.005; p.events = p.events.map((e) => (e.kind === 'play' && e.role === 'in' ? { ...e, pos: p.inStart } : e)); })}>+5ms</button>
          <button className="btn !py-0" onClick={() => mutate((p) => { p.inStart = Math.max(0, p.inStart - 0.005); p.events = p.events.map((e) => (e.kind === 'play' && e.role === 'in' ? { ...e, pos: p.inStart } : e)); })}>−5ms</button>
          <button className="btn !py-0" title="Land In's first drop on the pivot" onClick={() => mutate((p) => {
            const d = trackById(p.inId)?.analysis?.drops?.[0]; if (d == null) return;
            p.inStart = Math.max(0, d - ((p.pivotBeat - p.entryBeat) * 60) / p.inBpm);
            p.events = p.events.map((e) => (e.kind === 'play' && e.role === 'in' ? { ...e, pos: p.inStart } : e));
          }, plan.pivotBeat)}>Align drop</button></div>
        <div className="flex items-center gap-1"><span className="label">Length</span>
          {[-1, 1].map((dir) => <button key={dir} className="btn !py-0" onClick={() => mutate((p) => {
            const L = p.lengthBeats; const L2 = Math.max(bar * 2, L + dir * bar * 2); const f = L2 / L;
            for (const pts of Object.values(p.lanes)) pts?.forEach((pt) => { pt.beat = Math.round(pt.beat * f * 4) / 4; });
            p.events = p.events.map((e) => ({ ...e, beat: Math.round(e.beat * f * 4) / 4 }));
            p.pivotBeat = Math.round((p.pivotBeat * f) / bar) * bar; p.entryBeat = Math.round(p.entryBeat * f * 4) / 4; p.lengthBeats = L2;
            p.tempo = { ...p.tempo, rampFrom: p.tempo.rampFrom * f, rampTo: p.tempo.rampTo * f };
          })}>{dir < 0 ? '−2 bars' : '+2 bars'}</button>)}</div>
        <select className="input !py-0" value="" onChange={(e) => { const k = e.target.value as LaneKey; if (!k) return; mutate((p) => { const inf = info(k); const def = k.endsWith('fader') ? 1 : inf.min < 0 ? 0 : 0; p.lanes[k] = [{ beat: 0, v: def }, { beat: p.lengthBeats, v: def }]; }); }}>
          <option value="">＋ lane</option>{ADDABLE.filter((k) => !lanes.includes(k)).map((k) => <option key={k} value={k}>{k.startsWith('out') ? 'A ' : k.startsWith('in') ? 'B ' : ''}{info(k).label}</option>)}
        </select>
        <label className="flex items-center gap-1 text-[10px]"><input type="checkbox" checked={snap} onChange={(e) => setSnap(e.target.checked)} />snap ¼</label>
        <label className="flex items-center gap-1 text-[10px]"><input type="checkbox" checked={autoPlay} onChange={(e) => setAutoPlay(e.target.checked)} />hear edits</label>
        <span className="text-[10px] text-amber">{status}</span>
        <div className="ml-auto flex gap-1">
          <button className="btn btn-on-b" onClick={() => void commit(plan)}>▶ Preview</button>
          <button className="btn" onClick={stopPreview}>■</button>
          <button className="btn" onClick={async () => { await rt.start(); const o = trackById(plan.outId)!; const i = trackById(plan.inId)!; if (rt.decks[0].track?.id !== o.id) await rt.decks[0].load(o); if (rt.decks[1].track?.id !== i.id) await rt.decks[1].load(i); await rt.director.perform(plan, 0); }}>Perform live</button>
          <button className="btn" onClick={async () => { const n = prompt('Save edited transition as', plan.name); if (n) { await api.saveDoc('transition', n, plan); useStore.getState().notify('Saved'); } }}>Save</button>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
      <canvas ref={cv} className="block w-full cursor-crosshair rounded-lg border border-ink-700" style={{ height: 2 * WAVE_H + 12 + lanes.length * LANE_H }}
        onContextMenu={(e) => { e.preventDefault(); const r = e.currentTarget.getBoundingClientRect(); const h = hit(e.clientX - r.left, e.clientY - r.top); if (h && plan.lanes[h.lane]!.length > 2) mutate((p) => { p.lanes[h.lane]!.splice(h.idx, 1); }); }}
        onDoubleClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect(); const x = e.clientX - r.left; const y = e.clientY - r.top;
          const i = laneAt(y); if (i < 0) return; const b = q(geom().bOf(x)); const v = valueAt(i, y);
          mutate((p) => { const pts = p.lanes[lanes[i]]!; pts.push({ beat: b, v, curve: 'lin' }); pts.sort((a, c) => a.beat - c.beat); }, b);
        }}
        onPointerDown={(e) => { const r = e.currentTarget.getBoundingClientRect(); const h = hit(e.clientX - r.left, e.clientY - r.top); if (h) { drag.current = h; e.currentTarget.setPointerCapture(e.pointerId); } }}
        onPointerMove={(e) => {
          const d = drag.current; if (!d) return;
          const r = e.currentTarget.getBoundingClientRect(); const i = lanes.indexOf(d.lane);
          const pts = [...plan.lanes[d.lane]!]; const pt: LanePt = { ...pts[d.idx] };
          const lo = d.idx > 0 ? pts[d.idx - 1].beat : startBeat; const hi = d.idx < pts.length - 1 ? pts[d.idx + 1].beat : startBeat + beatsShown;
          pt.beat = Math.min(hi, Math.max(lo, q(geom().bOf(e.clientX - r.left))));
          pt.v = valueAt(i, e.clientY - r.top);
          pts[d.idx] = pt;
          setPlan({ ...plan, lanes: { ...plan.lanes, [d.lane]: pts } });
        }}
        onPointerUp={() => { const d = drag.current; drag.current = null; if (d) void commit(plan, plan.lanes[d.lane]![d.idx].beat); }} />
      </div>
      <div className="text-[10px] text-ink-500">Drag points · double-click a lane to add · right-click to delete · red line = pivot (swap / drop) · edits re-render through the audio engine and play from two bars before the change.</div>
    </div>
  );
}
