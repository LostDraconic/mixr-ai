import { useState } from 'react';
import { rt } from '../app/runtime';
import type { StripParam, XfadeCurve } from '../audio/engine';
import { useStore } from '../state/store';
import { Fader, Knob, Meter, useRaf } from './controls';
import { useRef } from 'react';

const ctl = (deck: 0 | 1, p: StripParam) => ({
  get: () => (rt.engine ? rt.engine.strips[deck].controls[p].current(rt.ctx.currentTime) : p === 'fader' ? 1 : 0),
  set: (v: number) => { if (!rt.engine) return; rt.resume(); rt.engine.strips[deck].controls[p].set(v); },
});

function PflButton({ deck }: { deck: 0 | 1 }) {
  const on = useStore((s) => s.decks[deck].pfl);
  return (
    <button className={`btn h-6 w-12 !px-0 text-[10px] ${on ? 'bg-amber text-ink-950 border-amber shadow-[0_0_12px_rgba(255,182,72,.6)]' : ''}`}
      title="Headphone cue (PFL)" onClick={() => void rt.start().then(() => rt.decks[deck].togglePfl())}>🎧 CUE</button>
  );
}

function Channel({ deck }: { deck: 0 | 1 }) {
  const color = deck === 0 ? '#2fb4ff' : '#a66bff';
  const pct = (v: number) => (v <= -0.999 ? 'KILL' : `${v >= 0 ? '+' : ''}${Math.round(v * 100)}`);
  return (
    <div className="flex flex-col items-center gap-1.5">
      <div className={`text-xs font-black ${deck === 0 ? 'text-deckA' : 'text-deckB'}`}>{'AB'[deck]}</div>
      <Knob label="Gain" {...ctl(deck, 'trim')} min={-12} max={12} center={0} color="#b8c0d3" size={32} fmt={(v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}dB`} />
      <Knob label="High" {...ctl(deck, 'eqHigh')} color={color} fmt={pct} />
      <Knob label="Mid" {...ctl(deck, 'eqMid')} color={color} fmt={pct} />
      <Knob label="Low" {...ctl(deck, 'eqLow')} color={color} fmt={pct} />
      <Knob label="Filter" {...ctl(deck, 'filter')} color="#ffb648" fmt={(v) => (Math.abs(v) < 0.02 ? 'OFF' : v < 0 ? `LP ${Math.round(-v * 100)}` : `HP ${Math.round(v * 100)}`)} />
      <PflButton deck={deck} />
      <div className="mt-1 flex items-end gap-1.5">
        <Meter get={() => (rt.engine ? rt.engine.peak(rt.engine.strips[deck].meter) : 0)} height={110} width={7} />
        <Fader vertical length={110} color={color} {...ctl(deck, 'fader')} />
      </div>
    </div>
  );
}

function FxRow({ deck }: { deck: 0 | 1 }) {
  const color = deck === 0 ? '#2fb4ff' : '#a66bff';
  return (
    <div className="grid grid-cols-2 gap-x-2 gap-y-1">
      <Knob label="Echo" {...ctl(deck, 'echoSend')} min={0} max={1} bipolar={false} color={color} size={30} />
      <Knob label="Fdbk" {...ctl(deck, 'echoFb')} min={0} max={0.92} center={0.45} bipolar={false} color={color} size={30} />
      <Knob label="Delay" {...ctl(deck, 'delaySend')} min={0} max={1} bipolar={false} color={color} size={30} />
      <Knob label="Verb" {...ctl(deck, 'reverbSend')} min={0} max={1} bipolar={false} color={color} size={30} />
    </div>
  );
}

const DIVS = [0.25, 0.5, 0.75, 1, 2];

export function Mixer() {
  const [curve, setCurve] = useState<XfadeCurve>('power');
  const [div, setDiv] = useState(0.75);
  const gr = useRef<HTMLDivElement>(null);
  useRaf(() => { if (gr.current && rt.engine) { const g = rt.engine.limiterGr; gr.current.style.width = `${Math.min(100, -g * 8)}%`; } });
  const applyDiv = (b: number) => {
    setDiv(b);
    for (const d of [0, 1] as const) {
      const bpm = rt.decks?.[d].bpm() ?? 120;
      rt.engine?.setEchoTime(d, (b * 60) / bpm); rt.engine?.setDelayTime(d, ((b * 2 > 2 ? 1 : b * 2) * 60) / bpm);
    }
  };
  const ai = useStore((s) => s.ai.running);
  return (
    <div className="panel flex h-full flex-col items-center gap-2 p-2.5">
      <div className="flex w-full items-center justify-between">
        <span className="label">Mixer</span>
        {ai && <span className="chip border-deckB/60 text-deckB">AI IN CONTROL</span>}
      </div>
      <div className="flex gap-4">
        <Channel deck={0} />
        <div className="flex flex-col items-center gap-2 pt-5">
          <Knob label="Master" get={() => rt.engine?.globals.master.current(rt.ctx.currentTime) ?? 0.8} set={(v) => rt.engine?.globals.master.set(v)} min={0} max={1} center={0.8} bipolar={false} color="#3dffb0" size={42} fmt={(v) => `${(20 * Math.log10(v * v + 1e-9)).toFixed(1)}dB`} />
          <div className="flex gap-1">
            <Meter get={() => (rt.engine ? rt.engine.peak(rt.engine.masterMeter) : 0)} height={150} width={9} />
            <Meter get={() => (rt.engine ? rt.engine.peak(rt.engine.masterMeter) * 0.98 : 0)} height={150} width={9} />
          </div>
          <div className="w-14"><div className="label mb-0.5 text-center">Limit</div><div className="h-1.5 rounded bg-ink-700"><div ref={gr} className="h-full rounded bg-hot" style={{ width: 0 }} /></div></div>
          <div className="flex gap-1">
            <Knob label="Cue mix" get={() => rt.engine?.globals.cueMix.current(rt.ctx.currentTime) ?? 0} set={(v) => rt.engine?.globals.cueMix.set(v)} min={0} max={1} center={0} bipolar={false} color="#ffb648" size={28} />
            <Knob label="Phones" get={() => rt.engine?.globals.cueVolume.current(rt.ctx.currentTime) ?? 0.85} set={(v) => rt.engine?.globals.cueVolume.set(v)} min={0} max={1} center={0.85} bipolar={false} color="#ffb648" size={28} />
          </div>
          <div className="label mt-1">Echo sync</div>
          <div className="grid grid-cols-3 gap-0.5">
            {DIVS.map((b) => <button key={b} className={`btn !px-1 !py-0 text-[9px] ${div === b ? 'btn-on-b' : ''}`} onClick={() => applyDiv(b)}>{b === 0.25 ? '¼' : b === 0.5 ? '½' : b === 0.75 ? '¾' : b}</button>)}
          </div>
        </div>
        <Channel deck={1} />
      </div>
      <div className="flex w-full justify-between"><FxRow deck={0} /><FxRow deck={1} /></div>
      <div className="mt-auto flex w-full flex-col items-center gap-1">
        <Fader vertical={false} length={230} color="#e6eaf3" center={0.5}
          get={() => rt.engine?.globals.xfade.current(rt.ctx.currentTime) ?? 0.5} set={(v) => { rt.resume(); rt.engine?.globals.xfade.set(v); }} />
        <div className="flex w-full items-center justify-between">
          <span className="text-[10px] font-black text-deckA">A</span>
          <div className="flex gap-0.5">
            {(['power', 'linear', 'cut'] as XfadeCurve[]).map((c) => <button key={c} className={`btn !px-1.5 !py-0 text-[9px] ${curve === c ? 'btn-on-b' : ''}`} onClick={() => { setCurve(c); rt.engine?.applyCurve(c); }}>{c === 'power' ? 'smooth' : c}</button>)}
          </div>
          <span className="text-[10px] font-black text-deckB">B</span>
        </div>
      </div>
    </div>
  );
}
