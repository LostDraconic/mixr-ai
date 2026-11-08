/** Knobs, faders and meters. They read live values every animation frame from the engine (so AI
 * automation visibly moves them) and write through setters. No React re-render per frame. */
import { useEffect, useRef } from 'react';

export function useRaf(cb: (t: number) => void): void {
  const ref = useRef(cb); ref.current = cb;
  useEffect(() => {
    let id = 0;
    // keep the loop alive even if one frame throws (e.g. while the audio engine is still initialising)
    const f = (t: number) => { id = requestAnimationFrame(f); try { ref.current(t); } catch { /* next frame */ } };
    id = requestAnimationFrame(f);
    return () => cancelAnimationFrame(id);
  }, []);
}

interface KnobProps {
  label: string; get: () => number; set: (v: number) => void; min?: number; max?: number; center?: number;
  color?: string; size?: number; fmt?: (v: number) => string; bipolar?: boolean;
}

export function Knob({ label, get, set, min = -1, max = 1, center = 0, color = '#2fb4ff', size = 38, fmt, bipolar = true }: KnobProps) {
  const arc = useRef<SVGPathElement>(null); const dot = useRef<SVGLineElement>(null); const txt = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; v: number } | null>(null);
  const r = size / 2 - 4; const c = size / 2;
  const A0 = -135; const A1 = 135;
  const pt = (deg: number) => { const a = ((deg - 90) * Math.PI) / 180; return [c + r * Math.cos(a), c + r * Math.sin(a)]; };
  const toDeg = (v: number) => A0 + ((v - min) / (max - min)) * (A1 - A0);
  useRaf(() => {
    const v = get(); const d = toDeg(v); const from = bipolar ? toDeg(center) : A0;
    const [x0, y0] = pt(Math.min(from, d)); const [x1, y1] = pt(Math.max(from, d));
    const large = Math.abs(d - from) > 180 ? 1 : 0;
    arc.current?.setAttribute('d', Math.abs(d - from) < 0.5 ? '' : `M ${x0} ${y0} A ${r} ${r} 0 ${large} 1 ${x1} ${y1}`);
    const [px, py] = pt(d); const a = ((d - 90) * Math.PI) / 180;
    dot.current?.setAttribute('x1', String(c + (r - 9) * Math.cos(a))); dot.current?.setAttribute('y1', String(c + (r - 9) * Math.sin(a)));
    dot.current?.setAttribute('x2', String(px - 2 * Math.cos(a))); dot.current?.setAttribute('y2', String(py - 2 * Math.sin(a)));
    if (txt.current && fmt) txt.current.textContent = fmt(v);
  });
  const [bx0, by0] = pt(A0); const [bx1, by1] = pt(A1);
  return (
    <div className="flex flex-col items-center gap-0.5" title={`${label} — drag, double-click to reset`}>
      <svg width={size} height={size} className="cursor-ns-resize touch-none"
        onPointerDown={(e) => { (e.target as Element).setPointerCapture(e.pointerId); drag.current = { y: e.clientY, v: get() }; }}
        onPointerMove={(e) => { if (!drag.current) return; const dv = ((drag.current.y - e.clientY) / (e.shiftKey ? 600 : 150)) * (max - min); set(Math.min(max, Math.max(min, drag.current.v + dv))); }}
        onPointerUp={() => { drag.current = null; }}
        onDoubleClick={() => set(center)}
        onWheel={(e) => set(Math.min(max, Math.max(min, get() - Math.sign(e.deltaY) * (max - min) / 50)))}>
        <circle cx={c} cy={c} r={r - 5} fill="#151a24" stroke="#2a3142" strokeWidth={1.5} />
        <path d={`M ${bx0} ${by0} A ${r} ${r} 0 1 1 ${bx1} ${by1}`} fill="none" stroke="#232a39" strokeWidth={3} strokeLinecap="round" />
        <path ref={arc} fill="none" stroke={color} strokeWidth={3} strokeLinecap="round" style={{ filter: `drop-shadow(0 0 3px ${color})` }} />
        <line ref={dot} stroke="#e6eaf3" strokeWidth={2} strokeLinecap="round" />
      </svg>
      <div className="label leading-none">{label}</div>
      {fmt && <div ref={txt} className="num text-[9px] text-ink-300 leading-none" />}
    </div>
  );
}

interface FaderProps { get: () => number; set: (v: number) => void; vertical?: boolean; length?: number; color?: string; label?: string; center?: number; }

export function Fader({ get, set, vertical = true, length = 120, color = '#2fb4ff', label, center }: FaderProps) {
  const thumb = useRef<HTMLDivElement>(null); const fill = useRef<HTMLDivElement>(null); const track = useRef<HTMLDivElement>(null);
  useRaf(() => {
    const v = Math.min(1, Math.max(0, get()));
    if (thumb.current) thumb.current.style[vertical ? 'bottom' : 'left'] = `calc(${v * 100}% - 9px)`;
    if (fill.current) { if (vertical) fill.current.style.height = `${v * 100}%`; else { const c0 = center ?? 0; fill.current.style.left = `${Math.min(v, c0) * 100}%`; fill.current.style.width = `${Math.abs(v - c0) * 100}%`; } }
  });
  const fromEvent = (e: React.PointerEvent) => {
    const r = track.current!.getBoundingClientRect();
    const v = vertical ? 1 - (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width;
    set(Math.min(1, Math.max(0, v)));
  };
  return (
    <div className={`flex ${vertical ? 'flex-col' : 'flex-row'} items-center gap-1`}>
      <div ref={track} className="relative touch-none cursor-pointer rounded-full bg-ink-950 border border-ink-700"
        style={vertical ? { width: 10, height: length } : { height: 10, width: length }}
        onPointerDown={(e) => { (e.target as Element).setPointerCapture(e.pointerId); fromEvent(e); }}
        onPointerMove={(e) => { if (e.buttons) fromEvent(e); }}
        onDoubleClick={() => center !== undefined && set(center)}>
        <div ref={fill} className="absolute rounded-full" style={vertical ? { left: 2, right: 2, bottom: 0, background: color, opacity: 0.55 } : { top: 2, bottom: 2, background: color, opacity: 0.55 }} />
        <div ref={thumb} className="absolute rounded-[3px] border border-ink-300 bg-gradient-to-b from-ink-200 to-ink-400 shadow-lg"
          style={vertical ? { left: -9, width: 26, height: 18 } : { top: -9, width: 18, height: 26 }}>
          <div className={vertical ? 'mx-auto mt-[8px] h-[2px] w-4 bg-ink-900' : 'my-auto ml-[8px] h-full w-[2px] bg-ink-900'} />
        </div>
      </div>
      {label && <div className="label">{label}</div>}
    </div>
  );
}

/** Peak meter with hold, dBFS scale; `get` returns linear peak. */
export function Meter({ get, height = 120, width = 8 }: { get: () => number; height?: number; width?: number }) {
  const cv = useRef<HTMLCanvasElement>(null);
  const st = useRef({ level: 0, hold: 0, holdT: 0 });
  useRaf((t) => {
    const c = cv.current; if (!c) return;
    const g = c.getContext('2d')!;
    const p = get();
    const db = 20 * Math.log10(p + 1e-9);
    const v = Math.max(0, Math.min(1, (db + 48) / 48));
    const s = st.current;
    s.level = v > s.level ? v : s.level * 0.92 + v * 0.08;
    if (v >= s.hold) { s.hold = v; s.holdT = t; } else if (t - s.holdT > 900) s.hold = Math.max(v, s.hold - 0.01);
    g.clearRect(0, 0, c.width, c.height);
    const segs = 24;
    for (let i = 0; i < segs; i++) {
      const y = c.height - ((i + 1) / segs) * c.height;
      const on = (i + 1) / segs <= s.level;
      const col = i >= segs - 2 ? '#ff3d63' : i >= segs - 6 ? '#ffb648' : '#3dffb0';
      g.fillStyle = on ? col : '#1a1f2b';
      g.fillRect(0, y + 1, c.width, c.height / segs - 2);
    }
    g.fillStyle = s.hold > 0.95 ? '#ff3d63' : '#e6eaf3';
    g.fillRect(0, c.height - s.hold * c.height, c.width, 2);
  });
  return <canvas ref={cv} width={width} height={height} style={{ width, height }} className="rounded-sm" />;
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button className="flex items-center gap-2 text-[11px] text-ink-200" onClick={() => onChange(!on)}>
      <span className={`relative h-4 w-7 rounded-full transition-colors ${on ? 'bg-deckB' : 'bg-ink-600'}`}>
        <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${on ? 'left-3.5' : 'left-0.5'}`} />
      </span>
      {label}
    </button>
  );
}

export function Slider({ label, value, onChange, min = 0, max = 1, step = 0.01, fmt }: { label: string; value: number; onChange: (v: number) => void; min?: number; max?: number; step?: number; fmt?: (v: number) => string }) {
  return (
    <label className="flex flex-col gap-1">
      <div className="flex justify-between"><span className="label">{label}</span><span className="num text-[10px] text-ink-300">{fmt ? fmt(value) : value.toFixed(2)}</span></div>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

export const camelotColor = (c?: string | null): string => {
  if (!c) return '#55607a';
  const n = parseInt(c, 10);
  return `hsl(${((n - 1) * 30 + 200) % 360} 85% ${c.endsWith('A') ? 62 : 72}%)`;
};
