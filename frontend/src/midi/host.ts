/** Connects the ControllerEngine to the running app (decks, mixer, library, AI DJ). */
import type { Runtime } from '../app/runtime';
import type { StripParam } from '../audio/engine';
import { trackById, useStore } from '../state/store';
import type { ControllerHost } from './engine';
import type { Action, DeckIdx } from './types';

const STRIP: Partial<Record<Action, StripParam>> = { fader: 'fader', trim: 'trim', eqHigh: 'eqHigh', eqMid: 'eqMid', eqLow: 'eqLow', filter: 'filter', echoSend: 'echoSend', reverbSend: 'reverbSend' };

export function makeHost(rt: Runtime): ControllerHost {
  const deck = (d: DeckIdx) => rt.decks[d];
  const ready = () => !!rt.decks;
  const st = () => useStore.getState();
  return {
    playToggle: (d) => ready() && deck(d).toggle(),
    cueDown: (d) => ready() && deck(d).cueDown(),
    cueUp: (d) => ready() && deck(d).cueUp(),
    sync: (d) => ready() && deck(d).sync(),
    keylockToggle: (d) => ready() && deck(d).setKeyLock(!st().decks[d].keyLock),
    load: (d) => {
      if (!ready()) return;
      const id = st().lib.selected ?? st().lib.order[0];
      const t = trackById(id);
      if (t) void deck(d).load(t);
    },
    backspin: (d) => ready() && deck(d).backspin(),
    brake: (d) => ready() && deck(d).brake(),
    hotcue: (d, n, clear) => ready() && deck(d).hotCue(n, clear),
    beatloop: (d, beats) => {
      if (!ready()) return;
      if (st().decks[d].loopBeats === beats) deck(d).loopOff(); else deck(d).loop(beats);
    },
    rollStart: (d, beats) => ready() && deck(d).rollStart(beats),
    rollEnd: (d) => ready() && deck(d).rollEnd(),
    loopExit: (d) => { if (!ready()) return; if (st().decks[d].loopBeats) deck(d).loopOff(); else deck(d).loop(4); },
    loopResize: (d, f) => ready() && deck(d).loopResize(f),
    pflToggle: (d) => ready() && deck(d).togglePfl(),
    scratchBegin: (d) => ready() && deck(d).scratchBegin(),
    scratchMove: (d, rate) => ready() && deck(d).scratchMove(rate),
    scratchEnd: (d) => ready() && deck(d).scratchEnd(),
    nudge: (d, a) => ready() && deck(d).nudge(a),
    seekBy: (d, s) => ready() && deck(d).seekBy(s),
    isPlaying: (d) => ready() && deck(d).isPlaying(),
    setPitch: (d, f) => ready() && deck(d).setPitch(st().controller.pitchFlip ? -f : f),
    getPitch: (d) => (st().controller.pitchFlip ? -1 : 1) * st().decks[d].pitch,
    pitchRange: (d) => st().decks[d].pitchRange,
    setControl: (d, action, v) => {
      if (!rt.engine) return;
      rt.resume();
      if (action === 'crossfader') { rt.engine.globals.xfade.set(v); return; }
      if (action === 'master') { rt.engine.globals.master.set(v); return; }
      if (action === 'cueMix') { rt.engine.globals.cueMix.set(v); return; }
      if (action === 'cueVolume') { rt.engine.globals.cueVolume.set(v); return; }
      const p = STRIP[action];
      if (p && d !== null) rt.engine.strips[d].controls[p].set(action === 'trim' ? v * 12 : v);
    },
    browse: (delta) => {
      const { order, selected } = st().lib;
      if (!order.length) return;
      const i = selected == null ? -1 : order.indexOf(selected);
      const next = order[Math.max(0, Math.min(order.length - 1, i + delta))];
      st().set({ lib: { order, selected: next } });
    },
    quantizeToggle: (d) => st().setDeck(d, { quantize: !st().decks[d].quantize }),
    loopIn: (d) => ready() && deck(d).loop(4),
    loopOut: (d) => { if (ready() && st().decks[d].loopBeats) deck(d).loopOff(); },
    stutter: (d) => { if (!ready()) return; deck(d).seek(st().decks[d].cuePoint); if (!deck(d).isPlaying()) deck(d).play(); },
    startPlay: (d) => { if (!ready()) return; const a = deck(d).track?.analysis; deck(d).seek(a?.downbeats?.[0] ?? 0); if (!deck(d).isPlaying()) deck(d).play(); },
    beatjump: (d, beats) => {
      if (!ready() || !deck(d).track) return;
      const bpm = deck(d).track!.analysis?.bpm ?? 120;
      deck(d).seekBy((beats * 60) / bpm);
    },
    fxToggle: (d, fx) => {
      if (!rt.engine) return;
      const c = rt.engine.strips[d].controls[fx === 'echo' ? 'echoSend' : fx === 'delay' ? 'delaySend' : 'reverbSend'];
      const on = c.current(rt.ctx.currentTime) > 0.01;
      if (!on && fx !== 'reverb') {
        const bpm = ready() ? deck(d).bpm() ?? 120 : 120;
        if (fx === 'echo') rt.engine.setEchoTime(d, (0.75 * 60) / bpm); else rt.engine.setDelayTime(d, (0.5 * 60) / bpm);
      }
      c.set(on ? 0 : fx === 'reverb' ? 0.45 : 0.55);
    },
    levels: () => {
      if (!rt.engine) return { master: [0, 0], deck: [0, 0] };
      const m = rt.engine.peak(rt.engine.masterMeter);
      return { master: [m, m], deck: [rt.engine.peak(rt.engine.strips[0].meter), rt.engine.peak(rt.engine.strips[1].meter)] };
    },
    beatmatch: () => {
      if (!ready()) return null;
      const [a, b] = rt.decks;
      if (!a.isPlaying() || !b.isPlaying()) return null;
      const ba = a.bpm(); const bb = b.bpm();
      const ga = a.track?.analysis?.beats; const gb = b.track?.analysis?.beats;
      if (!ba || !bb || !ga?.length || !gb?.length) return null;
      const frac = (beats: number[], t: number) => {
        let lo = 0; let hi = beats.length - 1;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (beats[mid] <= t) lo = mid; else hi = mid - 1; }
        const next = beats[lo + 1] ?? beats[lo] + (beats[lo] - (beats[lo - 1] ?? beats[lo] - 0.5));
        return (t - beats[lo]) / Math.max(1e-3, next - beats[lo]);
      };
      let phase = frac(ga, a.position()) - frac(gb, b.position());
      if (phase > 0.5) phase -= 1; if (phase < -0.5) phase += 1;
      return { tempo: ba - bb, phase };
    },
    aiToggle: () => { if (st().ai.running) rt.director.stop(); else void rt.director.start(); },
    aiTakeover: () => rt.director.takeOver(),
    ledState: (action, d, param) => {
      if (!ready()) return false;
      const di = (d ?? 0) as DeckIdx;
      const ui = st().decks[di];
      switch (action) {
        case 'play': return deck(di).isPlaying();
        case 'cue': return !!deck(di).track && !deck(di).isPlaying();
        case 'sync': return Math.abs(ui.pitch) > 1e-4 && !!rt.decks[di === 0 ? 1 : 0].track;
        case 'pfl': return ui.pfl;
        case 'keylock': return ui.keyLock;
        case 'hotcue': return ui.hotCues[(param ?? 1) - 1] != null;
        case 'beatloop': return ui.loopBeats === param;
        case 'loopExit': return ui.loopBeats != null;
        case 'loopIn': return ui.loopBeats != null;
        case 'quantize': return ui.quantize;
        case 'roll': return ui.loopBeats === param;
        case 'fxEcho': return !!rt.engine && rt.engine.strips[di].controls.echoSend.current(rt.ctx.currentTime) > 0.01;
        case 'fxDelay': return !!rt.engine && rt.engine.strips[di].controls.delaySend.current(rt.ctx.currentTime) > 0.01;
        case 'fxReverb': return !!rt.engine && rt.engine.strips[di].controls.reverbSend.current(rt.ctx.currentTime) > 0.01;
        default: return false;
      }
    },
  };
}
