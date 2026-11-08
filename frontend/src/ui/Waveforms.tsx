/** Stacked, synchronised scrolling waveforms (canvas) with beat grids, phrases, sections, cues,
 * loops and the AI's upcoming transition, plus clickable whole-track overviews. */
import { useRef, useState } from 'react';
import { rt } from '../app/runtime';
import { floorIndex, fmtTime } from '../brain/music';
import { TECHNIQUE_LABEL } from '../brain/styles';
import { useStore } from '../state/store';
import { useRaf } from './controls';

const COLORS = [
  { low: '#1673c9', mid: '#2fb4ff', high: '#d7f3ff', accent: '#2fb4ff' },
  { low: '#5a2fc0', mid: '#a66bff', high: '#f1e6ff', accent: '#a66bff' },
];
const SECTION_COLOR: Record<string, string> = { intro: '#3dffb0', verse: '#55607a', chorus: '#ffb648', build: '#ff8a3d', drop: '#ff3d63', breakdown: '#2fb4ff', outro: '#3dffb0' };

function drawDeck(g: CanvasRenderingContext2D, deck: 0 | 1, x0: number, y0: number, w: number, h: number, secondsVisible: number, now: number) {
  const d = rt.decks?.[deck];
  const col = COLORS[deck];
  g.fillStyle = '#0a0c11'; g.fillRect(x0, y0, w, h);
  if (!d?.audio || !d.track) {
    g.fillStyle = '#323a4c'; g.font = '600 12px Inter'; g.textAlign = 'center';
    g.fillText(`DECK ${'AB'[deck]} — drop a track here`, x0 + w / 2, y0 + h / 2 + 4); g.textAlign = 'left';
    return;
  }
  const st = d.strip.status;
  const pos = d.position();
  const rate = Math.max(0.05, Math.abs(st.tempo || 1));
  const pxPerSec = w / secondsVisible;
  // x-axis is mix time, so two synced decks show their beats on the same vertical lines
  const toX = (t: number) => x0 + w / 2 + ((t - pos) / rate) * pxPerSec;
  const wave = d.audio.wave; const binSec = wave.binFrames / d.audio.sampleRate;
  const mid = y0 + h / 2;
  const a = d.track.analysis;

  // sections band
  if (a) for (const s of a.sections) {
    const xa = toX(s.start); const xb = toX(s.end);
    if (xb < x0 || xa > x0 + w) continue;
    g.fillStyle = (SECTION_COLOR[s.label] ?? '#55607a') + '22'; g.fillRect(Math.max(x0, xa), y0, Math.min(x0 + w, xb) - Math.max(x0, xa), h);
    g.fillStyle = SECTION_COLOR[s.label] ?? '#55607a'; g.fillRect(Math.max(x0, xa), y0, Math.min(x0 + w, xb) - Math.max(x0, xa), 3);
    if (xa > x0 && xa < x0 + w - 40) { g.font = '700 9px Inter'; g.fillText(s.label.toUpperCase(), xa + 4, y0 + 13); }
  }
  // loop
  if (st.loopLen > 0) {
    const ls = st.loopStart / 44100; const le = ls + st.loopLen / 44100;
    g.fillStyle = 'rgba(61,255,176,.12)'; g.fillRect(toX(ls), y0, toX(le) - toX(ls), h);
    g.strokeStyle = '#3dffb0'; g.lineWidth = 1; g.strokeRect(toX(ls), y0 + 1, toX(le) - toX(ls), h - 2);
  }
  // waveform: three bands, peak per pixel column
  const scale = (h / 2) * 0.92;
  for (let px = 0; px < w; px++) {
    const t0 = pos + ((px - w / 2) / pxPerSec) * rate; const t1 = t0 + rate / pxPerSec;
    if (t1 < 0 || t0 > d.audio.duration) continue;
    const b0 = Math.max(0, Math.floor(t0 / binSec)); const b1 = Math.min(wave.low.length - 1, Math.max(b0, Math.floor(t1 / binSec)));
    let lo = 0; let md = 0; let hi = 0;
    for (let b = b0; b <= b1; b++) { if (wave.low[b] > lo) lo = wave.low[b]; if (wave.mid[b] > md) md = wave.mid[b]; if (wave.high[b] > hi) hi = wave.high[b]; }
    const played = t0 < pos;
    const X = x0 + px;
    g.globalAlpha = played ? 0.45 : 1;
    g.fillStyle = col.low; const yl = Math.min(1, lo * 1.25) * scale; g.fillRect(X, mid - yl, 1, yl * 2);
    g.fillStyle = col.mid; const ym = Math.min(1, md * 1.6) * scale * 0.8; g.fillRect(X, mid - ym, 1, ym * 2);
    g.fillStyle = col.high; const yh = Math.min(1, hi * 2.2) * scale * 0.55; g.fillRect(X, mid - yh, 1, yh * 2);
  }
  g.globalAlpha = 1;
  // beat grid
  if (a?.beats?.length) {
    const tA = pos - (secondsVisible / 2) * rate; const tB = pos + (secondsVisible / 2) * rate;
    const i0 = Math.max(0, floorIndex(a.beats, tA));
    const dbSet = new Set(a.downbeats.map((x) => Math.round(x * 1000)));
    const phSet = new Set(a.phrases.map((x) => Math.round(x * 1000)));
    for (let i = i0; i < a.beats.length && a.beats[i] <= tB; i++) {
      const t = a.beats[i]; const X = toX(t); const key = Math.round(t * 1000);
      const isPhrase = phSet.has(key); const isBar = dbSet.has(key);
      g.fillStyle = isPhrase ? '#ff3d63' : isBar ? 'rgba(255,255,255,.55)' : 'rgba(255,255,255,.16)';
      g.fillRect(X, y0, isPhrase ? 2 : 1, isBar || isPhrase ? h : 10);
      if (!isBar && !isPhrase) g.fillRect(X, y0 + h - 10, 1, 10);
      if (isPhrase) { g.font = '700 9px JetBrains Mono'; g.fillStyle = '#ff3d63'; g.fillText('▼ 8', X + 3, y0 + h - 4); }
    }
    for (const dr of a.drops) { const X = toX(dr); if (X > x0 && X < x0 + w) { g.fillStyle = '#ff3d63'; g.font = '800 10px Inter'; g.fillText('DROP', X + 4, y0 + 26); } }
  }
  // cues
  const ui = useStore.getState().decks[deck];
  const cx = toX(ui.cuePoint); g.fillStyle = '#ffb648'; g.beginPath(); g.moveTo(cx - 5, y0); g.lineTo(cx + 5, y0); g.lineTo(cx, y0 + 7); g.fill();
  ui.hotCues.forEach((c, i) => {
    if (c == null) return; const X = toX(c);
    if (X < x0 || X > x0 + w) return;
    g.fillStyle = `hsl(${i * 45} 90% 60%)`; g.fillRect(X, y0, 2, h); g.fillRect(X, y0 + h - 14, 14, 14);
    g.fillStyle = '#07080b'; g.font = '800 10px Inter'; g.fillText(String(i + 1), X + 4, y0 + h - 3);
  });
  // AI transition overlay
  const up = useStore.getState().ai.upcoming;
  if (up) {
    const isOut = up.outDeck === deck;
    const role = isOut ? 'OUT' : 'IN';
    const timeToX = (ctxT: number) => x0 + w / 2 + (ctxT - now) * pxPerSec;
    const xs = timeToX(up.t0); const xe = timeToX(up.endTime); const xp = timeToX(up.pivotTime);
    g.fillStyle = 'rgba(166,107,255,.14)'; g.fillRect(xs, y0, xe - xs, h);
    g.fillStyle = '#a66bff'; g.fillRect(xs, y0, 2, h); g.fillRect(xe, y0, 2, h);
    g.fillStyle = '#ff3d63'; g.fillRect(xp - 1, y0, 3, h);
    g.font = '800 10px Inter'; g.fillStyle = '#e6eaf3'; g.fillText(`AI ${role}`, xs + 5, y0 + h - 16);
  }
  // playhead
  g.fillStyle = col.accent; g.shadowColor = col.accent; g.shadowBlur = 8; g.fillRect(x0 + w / 2 - 1, y0, 2, h); g.shadowBlur = 0;
}

export function Waveforms() {
  const cv = useRef<HTMLCanvasElement>(null);
  const [zoom, setZoom] = useState(10);
  const zoomRef = useRef(zoom); zoomRef.current = zoom;
  const countdown = useRef<HTMLDivElement>(null);
  useRaf(() => {
    const c = cv.current; if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth; const H = c.clientHeight;
    if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    const g = c.getContext('2d')!; g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const now = rt.ctx?.currentTime ?? 0;
    const half = (H - 4) / 2;
    drawDeck(g, 0, 0, 0, W, half, zoomRef.current, now);
    g.fillStyle = '#1a1f2b'; g.fillRect(0, half, W, 4);
    drawDeck(g, 1, 0, half + 4, W, half, zoomRef.current, now);
    const up = useStore.getState().ai.upcoming;
    if (countdown.current) {
      if (up) {
        const toPivot = up.pivotTime - now; const toStart = up.t0 - now;
        const label = TECHNIQUE_LABEL[up.plan.technique] + (up.plan.variant ? ` · ${up.plan.variant}` : '');
        countdown.current.innerHTML = toStart > 0
          ? `<span class="text-deckB">AI TRANSITION IN</span> <b class="num text-white text-sm">${fmtTime(toStart)}</b> · ${label}`
          : toPivot > 0 ? `<span class="text-hot">${up.plan.technique === 'bassSwap' ? 'BASS SWAP' : 'PIVOT'} IN</span> <b class="num text-white text-sm">${toPivot.toFixed(1)}s</b> · ${label}`
            : `<span class="text-mint">COMPLETING</span> · ${label}`;
        countdown.current.style.opacity = '1';
      } else countdown.current.style.opacity = '0';
    }
  });
  const onDrop = (e: React.DragEvent) => {
    const id = Number(e.dataTransfer.getData('text/mixr-track'));
    if (!id) return;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const deck = e.clientY - r.top < r.height / 2 ? 0 : 1;
    const t = useStore.getState().tracks.find((x) => x.id === id);
    if (t) void rt.start().then(() => rt.decks[deck].load(t));
  };
  return (
    <div className="panel relative h-full overflow-hidden" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      <canvas ref={cv} className="h-full w-full" />
      <div ref={countdown} className="pointer-events-none absolute left-1/2 top-1 -translate-x-1/2 rounded-full border border-deckB/50 bg-ink-950/85 px-3 py-0.5 text-[10px] font-bold tracking-wider text-ink-200 transition-opacity" style={{ opacity: 0 }} />
      <div className="absolute right-2 top-1 flex gap-1">
        <button className="btn !px-1.5 !py-0" onClick={() => setZoom((z) => Math.min(40, z * 1.4))}>−</button>
        <button className="btn !px-1.5 !py-0" onClick={() => setZoom((z) => Math.max(2.5, z / 1.4))}>＋</button>
      </div>
    </div>
  );
}

/** Whole-track overview strip: sections, progress, cues. Click to seek. */
export function Overview({ deck }: { deck: 0 | 1 }) {
  const cv = useRef<HTMLCanvasElement>(null);
  useRaf(() => {
    const c = cv.current; if (!c) return;
    const dpr = window.devicePixelRatio || 1; const W = c.clientWidth; const H = c.clientHeight;
    if (c.width !== Math.round(W * dpr)) { c.width = Math.round(W * dpr); c.height = Math.round(H * dpr); }
    const g = c.getContext('2d')!; g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#0a0c11'; g.fillRect(0, 0, W, H);
    const d = rt.decks?.[deck]; if (!d?.audio) return;
    const dur = d.audio.duration; const wave = d.audio.wave;
    const col = COLORS[deck];
    const a = d.track?.analysis;
    if (a) for (const s of a.sections) { g.fillStyle = (SECTION_COLOR[s.label] ?? '#55607a') + '55'; g.fillRect((s.start / dur) * W, H - 3, ((s.end - s.start) / dur) * W, 3); }
    const per = wave.low.length / W;
    for (let x = 0; x < W; x++) {
      let p = 0; const b0 = Math.floor(x * per); const b1 = Math.floor((x + 1) * per);
      for (let b = b0; b < b1; b++) p = Math.max(p, wave.low[b], wave.mid[b] * 1.2);
      const y = Math.min(1, p * 1.2) * (H - 5) / 2;
      g.fillStyle = col.mid; g.globalAlpha = 0.85; g.fillRect(x, (H - 3) / 2 - y, 1, y * 2);
    }
    g.globalAlpha = 1;
    const pos = d.position();
    g.fillStyle = 'rgba(7,8,11,.55)'; g.fillRect(0, 0, (pos / dur) * W, H);
    g.fillStyle = '#fff'; g.fillRect((pos / dur) * W, 0, 2, H);
    useStore.getState().decks[deck].hotCues.forEach((cue, i) => { if (cue != null) { g.fillStyle = `hsl(${i * 45} 90% 60%)`; g.fillRect((cue / dur) * W, 0, 2, H); } });
  });
  return (
    <canvas ref={cv} className="h-7 w-full cursor-pointer rounded" onClick={(e) => {
      const d = rt.decks?.[deck]; if (!d?.audio) return;
      const r = e.currentTarget.getBoundingClientRect();
      d.seek(d.snap(((e.clientX - r.left) / r.width) * d.audio.duration));
    }} />
  );
}
