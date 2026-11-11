import type { PlannerSettings, StyleProfile } from './types';

const W = (o: Partial<StyleProfile['weights']>): StyleProfile['weights'] => ({
  blend: 0.5, bassSwap: 0.5, echoOut: 0.5, buildDrop: 0.5, quickCut: 0.5, mashup: 0.3, loopRoll: 0.4, creative: 0.4,
  doubleDrop: 0.45, fakeOut: 0.35, tease: 0.4, tempoBridge: 0.45, wordplay: 0.75, ...o,
});

export const STYLES: StyleProfile[] = [
  { id: 'club', name: 'Club DJ', blurb: 'High energy, frequent bass swaps, fast mixing, strong drops.',
    weights: W({ doubleDrop: 0.6, fakeOut: 0.45, wordplay: 0.7, bassSwap: 0.95, buildDrop: 0.75, echoOut: 0.6, blend: 0.55, loopRoll: 0.55, creative: 0.6, quickCut: 0.35 }),
    bars: 16, maxStretch: 0.07, fx: 0.7, creativity: 0.55, energy: 0.3, harmonic: 0.7, vocalAvoid: 0.8, dropPriority: 0.75, genreMix: 0.4 },
  { id: 'festival', name: 'Festival DJ', blurb: 'Dramatic builds, big drops, loop rolls, maximum impact.',
    weights: W({ doubleDrop: 0.8, fakeOut: 0.7, buildDrop: 1, loopRoll: 0.85, echoOut: 0.7, creative: 0.75, bassSwap: 0.55, blend: 0.3, quickCut: 0.4 }),
    bars: 8, maxStretch: 0.08, fx: 0.95, creativity: 0.7, energy: 0.6, harmonic: 0.55, vocalAvoid: 0.7, dropPriority: 1, genreMix: 0.5 },
  { id: 'hiphop', name: 'Hip-Hop DJ', blurb: 'Quick cuts, backspins, echo outs, vocal-aware, few long blends.',
    weights: W({ wordplay: 1, tease: 0.6, fakeOut: 0.3, doubleDrop: 0.2, quickCut: 1, echoOut: 0.85, creative: 0.6, loopRoll: 0.4, blend: 0.25, bassSwap: 0.3, buildDrop: 0.3, mashup: 0.5 }),
    bars: 4, maxStretch: 0.1, fx: 0.7, creativity: 0.55, energy: 0.1, harmonic: 0.4, vocalAvoid: 1, dropPriority: 0.4, genreMix: 0.6 },
  { id: 'house', name: 'House DJ', blurb: 'Long, smooth beatmatched blends with harmonic mixing and gradual EQ.',
    weights: W({ wordplay: 0.45, tease: 0.5, fakeOut: 0.15, doubleDrop: 0.35, tempoBridge: 0.3, blend: 1, bassSwap: 0.85, echoOut: 0.3, buildDrop: 0.35, quickCut: 0.1, loopRoll: 0.2, creative: 0.3, mashup: 0.35 }),
    bars: 32, maxStretch: 0.06, fx: 0.35, creativity: 0.3, energy: 0.15, harmonic: 1, vocalAvoid: 0.85, dropPriority: 0.4, genreMix: 0.2 },
  { id: 'chill', name: 'Chill DJ', blurb: 'Relaxed blends, gentle filters, minimal tempo jumps, natural flow.',
    weights: W({ wordplay: 0.4, tease: 0.3, fakeOut: 0.05, doubleDrop: 0.1, tempoBridge: 0.35, blend: 1, bassSwap: 0.5, echoOut: 0.35, buildDrop: 0.1, quickCut: 0.05, loopRoll: 0.05, creative: 0.2, mashup: 0.2 }),
    bars: 32, maxStretch: 0.05, fx: 0.25, creativity: 0.2, energy: -0.2, harmonic: 0.9, vocalAvoid: 0.9, dropPriority: 0.1, genreMix: 0.3 },
  { id: 'open', name: 'Open Format DJ', blurb: 'Genre-hopping, big BPM jumps, creative cuts, crowd-first.',
    weights: W({ wordplay: 0.95, tease: 0.65, fakeOut: 0.5, tempoBridge: 0.7, quickCut: 0.8, echoOut: 0.85, creative: 0.85, buildDrop: 0.6, bassSwap: 0.55, blend: 0.45, loopRoll: 0.6, mashup: 0.45 }),
    bars: 8, maxStretch: 0.1, fx: 0.75, creativity: 0.7, energy: 0.2, harmonic: 0.45, vocalAvoid: 0.85, dropPriority: 0.6, genreMix: 1 },
];

export const styleById = (id: string): StyleProfile => STYLES.find((s) => s.id === id) ?? STYLES[0];

export function defaultSettings(style: StyleProfile): PlannerSettings {
  return {
    creativity: style.creativity, intensity: style.fx, durationBars: null, energyDirection: style.energy,
    harmonic: style.harmonic, vocalAvoid: style.vocalAvoid, autoTempo: true, autoFx: true, autoEq: true,
    dropPriority: style.dropPriority, creativeOverlap: false,
    mixLength: 'adaptive', wordplay: style.id === 'house' || style.id === 'chill' ? 'natural' : 'creative',
  };
}

export const TECHNIQUE_LABEL: Record<string, string> = {
  blend: 'Beatmatched Blend', bassSwap: 'Bass Swap', echoOut: 'Echo Out', buildDrop: 'Build-Up → Drop', quickCut: 'Quick Cut',
  mashup: 'Acapella Mashup', loopRoll: 'Loop Roll', creative: 'Creative AI', fade: 'Fallback Fade',
  doubleDrop: 'Double Drop', fakeOut: 'Fake-Out Drop', tease: 'Tease', tempoBridge: 'Tempo Bridge', wordplay: 'Wordplay',
};
