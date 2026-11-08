import type { Analysis, Track } from '../src/brain/types';

/** Builds a realistic analysis with a constant grid and a club structure. */
export function fakeTrack(id: number, bpm: number, camelot: string, opts: Partial<Analysis> & { bars?: number; vocalBars?: [number, number][]; genre?: string } = {}): Track {
  const bars = opts.bars ?? 104; const period = 60 / bpm; const B = opts.time_signature ?? 4;
  const beats = Array.from({ length: bars * B }, (_, i) => +(0.05 + i * period).toFixed(4));
  const downbeats = beats.filter((_, i) => i % B === 0);
  const phrases = downbeats.filter((_, i) => i % 8 === 0);
  const t = (bar: number) => downbeats[Math.min(bar, downbeats.length - 1)];
  const duration = beats[beats.length - 1] + period + 2;
  const vocal = downbeats.map((_, i) => ((opts.vocalBars ?? [[16, 32]]).some(([a, b]) => i >= a && i < b) ? 0.85 : 0.05));
  const energyCurve = downbeats.map((_, i) => (i < 16 ? 0.4 : i >= 56 && i < 72 ? 0.95 : i >= bars - 16 ? 0.45 : 0.7));
  const a: Analysis = {
    version: 3, duration, bpm, beats, downbeats, phrases, time_signature: B, phrase_offset: 0, tempo_stable: true,
    key: { name: 'x', note: 'A', mode: camelot.endsWith('A') ? 'minor' : 'major', camelot, confidence: 0.8 },
    energy: opts.energy ?? 7, energy_curve: energyCurve, vocal_curve: vocal,
    sections: [
      { start: 0, end: t(16), label: 'intro', energy: 0.4, cluster: 0 },
      { start: t(16), end: t(48), label: 'verse', energy: 0.6, cluster: 1 },
      { start: t(48), end: t(56), label: 'build', energy: 0.6, cluster: 2 },
      { start: t(56), end: t(bars - 16), label: 'drop', energy: 0.95, cluster: 3 },
      { start: t(bars - 16), end: duration, label: 'outro', energy: 0.45, cluster: 4 },
    ],
    intro_end: t(16), outro_start: t(bars - 16), drops: [t(56)], builds: [{ start: t(48), end: t(56), drop: t(56) }],
    loudness_lufs: -9, gain_db: -2, genre: opts.genre ?? 'house', ...opts,
  };
  return { id, title: `T${id}`, artist: 'x', genre: a.genre ?? null, duration, filename: `${id}.wav`, status: 'ready', progress: 1, stage: null, error: null, analysis: a, stems_status: 'none', stems_kind: null, stems_progress: 0, rating: 0, cues: [] };
}
