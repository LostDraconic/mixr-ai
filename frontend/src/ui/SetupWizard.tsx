/**
 * Controller Setup Wizard: asks for each control once and records exactly what this controller sends.
 * Guarantees a correct mapping on hardware whose MIDI layout is unpublished (e.g. Hercules Inpulse 300 MK2).
 */
import { useEffect, useRef, useState } from 'react';
import { rt } from '../app/runtime';
import type { Action, DeckIdx } from '../midi/types';
import { useStore } from '../state/store';

interface Step { action: Action | 'pitchDir'; deck: DeckIdx | null; param?: number; prompt: string; optional?: boolean }

function deckSteps(d: DeckIdx): Step[] {
  const side = d === 0 ? 'LEFT' : 'RIGHT';
  return [
    { action: 'play', deck: d, prompt: `Press PLAY on the ${side} deck` },
    { action: 'cue', deck: d, prompt: `Press CUE on the ${side} deck` },
    { action: 'sync', deck: d, prompt: `Press SYNC on the ${side} deck` },
    { action: 'jogTouch', deck: d, prompt: `Touch (press) the top of the ${side} jog wheel, then let go` },
    { action: 'jogScratch', deck: d, prompt: `Spin the ${side} jog wheel while touching its top` },
    { action: 'jogBend', deck: d, prompt: `Spin the ${side} jog wheel by its outer edge (without touching the top)`, optional: true },
    { action: 'pitch', deck: d, prompt: `Move the ${side} TEMPO fader up and down` },
    { action: 'pitchDir', deck: d, prompt: `Now push the ${side} TEMPO fader fully to the end marked “+” (faster), and leave it there` },
    { action: 'fader', deck: d, prompt: `Move the ${side} channel VOLUME fader up and down` },
    { action: 'eqHigh', deck: d, prompt: `Turn the ${side} HIGH (treble) EQ knob` },
    { action: 'eqMid', deck: d, prompt: `Turn the ${side} MID EQ knob`, optional: true },
    { action: 'eqLow', deck: d, prompt: `Turn the ${side} LOW (bass) EQ knob` },
    { action: 'filter', deck: d, prompt: `Turn the ${side} FILTER knob`, optional: true },
    { action: 'trim', deck: d, prompt: `Turn the ${side} GAIN knob`, optional: true },
    { action: 'pfl', deck: d, prompt: `Press the ${side} headphone CUE (🎧) button` },
    { action: 'load', deck: d, prompt: `Press the ${side} LOAD button`, optional: true },
    { action: 'vinyl', deck: d, prompt: `Press the ${side} VINYL button`, optional: true },
    { action: 'loopIn', deck: d, prompt: `Press the ${side} LOOP IN (or 4-beat loop) button`, optional: true },
    { action: 'loopOut', deck: d, prompt: `Press the ${side} LOOP OUT (or loop exit) button`, optional: true },
    ...[1, 2, 3, 4].map((n): Step => ({ action: 'hotcue', deck: d, param: n, prompt: `Select HOT CUE pad mode on the ${side} deck, then press pad ${n}`, optional: n > 1 })),
  ];
}

const STEPS: Step[] = [
  ...deckSteps(0), ...deckSteps(1),
  { action: 'crossfader', deck: null, prompt: 'Move the CROSSFADER from side to side' },
  { action: 'browse', deck: null, prompt: 'Turn the BROWSE (track select) knob', optional: true },
];

export function SetupWizard({ onClose }: { onClose: () => void }) {
  const [i, setI] = useState(0);
  const [done, setDone] = useState<string[]>([]);
  const [hint, setHint] = useState('');
  const stepRef = useRef(i); stepRef.current = i;
  const name = useStore((s) => s.controller.activeName);
  const m = rt.midi;
  const step = STEPS[i];

  useEffect(() => {
    if (!m) return;
    const next = (label: string) => { setDone((d) => [...d, label]); setHint(''); setI((x) => Math.min(STEPS.length, x + 1)); };
    const onLearned = () => next(STEPS[stepRef.current].prompt);
    m.learnListeners.add(onLearned);
    // tempo direction: watch the learned tempo fader settle at one end
    let settle: number | null = null; let last = -1;
    const onEvent = (ev: { value: number }, b: { action: Action; deck: DeckIdx | null; mode: string } | null) => {
      const s = STEPS[stepRef.current];
      if (s?.action !== 'pitchDir' || !b || b.action !== 'pitch' || b.deck !== s.deck || b.mode === 'lsb') return;
      last = ev.value;
      if (settle) window.clearTimeout(settle);
      settle = window.setTimeout(() => {
        if (last > 100) { m.setPitchDir(1); next('Tempo direction: higher value = faster'); }
        else if (last < 27) { m.setPitchDir(-1); next('Tempo direction: lower value = faster'); }
        else setHint('Push the fader all the way to the end.');
      }, 700);
    };
    m.eventListeners.add(onEvent as never);
    return () => { m.learnListeners.delete(onLearned); m.eventListeners.delete(onEvent as never); if (settle) window.clearTimeout(settle); m.learn(null); };
  }, [m]);

  useEffect(() => {
    if (!m || !step) { m?.learn(null); return; }
    if (step.action === 'pitchDir') { m.learn(null); return; }
    m.learn({ action: step.action as Action, deck: step.deck, param: step.param });
  }, [i, m, step]);

  const finished = i >= STEPS.length;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70">
      <div className="panel fade-in w-[560px] p-5">
        <div className="mb-1 flex items-center justify-between">
          <div className="text-lg font-black text-white">Controller setup</div>
          <div className="num text-xs text-ink-400">{Math.min(i + 1, STEPS.length)} / {STEPS.length}</div>
        </div>
        <div className="mb-3 text-[11px] text-ink-400">{name ?? 'Controller'} · each control is recorded exactly as your hardware sends it. Skip anything your controller doesn’t have.</div>
        <div className="mb-3 h-1.5 rounded bg-ink-700"><div className="h-full rounded bg-deckB transition-all" style={{ width: `${(i / STEPS.length) * 100}%` }} /></div>
        {!finished ? (
          <>
            <div className="flex min-h-[90px] items-center justify-center rounded-lg border border-deckB/50 bg-deckB/10 p-4 text-center text-base font-bold text-white">{step.prompt}</div>
            <div className="mt-2 h-4 text-center text-[11px] text-amber">{hint || 'Waiting for your controller…'}</div>
            <div className="mt-3 flex justify-between gap-2">
              <button className="btn" disabled={i === 0} onClick={() => setI(i - 1)}>Back</button>
              <div className="flex gap-2">
                <button className="btn" onClick={() => setI(i + 1)}>{step.optional ? 'My controller doesn’t have this' : 'Skip'}</button>
                <button className="btn btn-hot" onClick={onClose}>Stop</button>
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-col items-center gap-3 py-4 text-center">
            <div className="text-4xl">✅</div>
            <div className="text-sm font-bold text-white">Your controller is set up</div>
            <div className="text-[11px] text-ink-300">{done.length} controls recorded and saved as “{rt.midi?.engine.profile.name}”. Everything else from the built-in mapping (pads, shift functions, LEDs) is kept.</div>
            <button className="btn btn-on-b" onClick={onClose}>Done</button>
          </div>
        )}
      </div>
    </div>
  );
}
