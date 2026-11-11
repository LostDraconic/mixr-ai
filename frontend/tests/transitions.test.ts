/**
 * Transition intelligence on REAL data: the analyses and Whisper transcriptions below were produced by the
 * MIXR backend from two legal test tracks (synthesized demo beats + Windows text-to-speech vocals placed on
 * known downbeats, see backend/tools/make_vocal_fixtures.py). Nothing in the lyrics is hand-written.
 */
import { describe, expect, it } from 'vitest';
import { judgeExit, playtime, protectedMoments } from '../src/brain/moments';
import { planCandidates } from '../src/brain/planner';
import { defaultSettings, styleById } from '../src/brain/styles';
import type { Analysis, Lyrics, PlannerSettings, Track } from '../src/brain/types';
import { findLinks, lines } from '../src/brain/wordplay';
import fx from './fixtures/vocal_pair.json';
import { fakeTrack } from './fixtures';

const track = (id: number, k: 'a' | 'b'): Track => ({
  id, title: fx[k].title, artist: 'MIXR test', genre: null, duration: (fx[k].analysis as unknown as Analysis).duration, filename: `${fx[k].title}.wav`,
  status: 'ready', progress: 1, stage: null, error: null, analysis: fx[k].analysis as unknown as Analysis,
  stems_status: 'none', stems_kind: null, stems_progress: 0, rating: 0, cues: [],
});
const A = track(1, 'a'); const B = track(2, 'b');
const LA = fx.a.lyrics as Lyrics; const LB = fx.b.lyrics as Lyrics;
const aA = A.analysis!;
const chorus2 = aA.sections.find((s) => s.label === 'chorus' && s.start > 100)!;
const settings = (p: Partial<PlannerSettings> = {}, style = 'hiphop') => ({ ...defaultSettings(styleById(style)), ...p });
const exitOf = (p: ReturnType<typeof planCandidates>[number]) => p.outStart + (p.pivotBeat * 60) / p.outBpm;

describe('timing intelligence (real analysis)', () => {
  it('finds the repeated chorus as a protected moment', () => {
    const m = protectedMoments(aA);
    const ch = m.filter((x) => x.kind === 'chorus');
    expect(ch.length).toBe(2);
    expect(ch[1].start).toBeCloseTo(114.78, 0);
    expect(ch[1].label).toMatch(/hook/);
  });

  it('refuses to cut the chorus halfway, rewards letting it finish', () => {
    const m = protectedMoments(aA);
    const mid = judgeExit(aA, m, chorus2.start + 4);
    const end = judgeExit(aA, m, chorus2.end);
    expect(mid.hard).toBe(true);
    expect(mid.notes.join(' ')).toMatch(/would cut the chorus/);
    expect(end.hard).toBe(false);
    expect(end.completion).toBeGreaterThan(0.6);
    expect(end.notes.join(' ')).toMatch(/lets the chorus/);
  });

  it('flags leaving right before a chorus starts', () => {
    const v = judgeExit(aA, protectedMoments(aA), chorus2.start - 3);
    expect(v.notes.join(' ')).toMatch(/before the chorus/);
    expect(v.cost).toBeGreaterThan(0.3);
  });

  it('no plan (without lyrics) ends the outgoing song inside its second chorus', () => {
    const plans = planCandidates({ out: A, inn: B, earliest: 100, style: styleById('club'), settings: settings({}, 'club') });
    expect(plans[0].technique).not.toBe('fade');
    for (const p of plans.filter((x) => !x.exception)) {
      const t = exitOf(p);
      const inside = t > chorus2.start + 1 && t < chorus2.end - 2;
      expect(inside, `${p.name} exits at ${t.toFixed(1)}`).toBe(false);
    }
  });

  it('mix length changes how long a song plays (quick leaves earlier than full)', () => {
    const m = protectedMoments(aA);
    expect(playtime(aA, m, 76, 'quick').score).toBeGreaterThan(playtime(aA, m, 76, 'full').score);
    expect(playtime(aA, m, 136, 'full').score).toBeGreaterThan(playtime(aA, m, 76, 'full').score);
    expect(playtime(aA, m, 15, 'quick').score).toBe(0); // never leave after a few seconds
    const q = planCandidates({ out: A, inn: B, earliest: 40, style: styleById('club'), settings: settings({ mixLength: 'quick' }, 'club') })[0];
    const f = planCandidates({ out: A, inn: B, earliest: 40, style: styleById('club'), settings: settings({ mixLength: 'full' }, 'club') })[0];
    expect(exitOf(q)).toBeLessThan(exitOf(f));
  });

  it('build-to-drop is only used when the incoming drop is at least as strong', () => {
    // fakeTrack has a big real build+drop at bar 56; the incoming track has a weak "drop"
    const out = fakeTrack(10, 126, '8A'); const weak = fakeTrack(11, 126, '8A', { energy: 4 });
    weak.analysis!.energy_curve = weak.analysis!.energy_curve.map(() => 0.5);
    const plans = planCandidates({ out, inn: weak, earliest: 0, style: styleById('festival'), settings: settings({}, 'festival') });
    const viaBuild = plans.filter((p) => p.technique === 'buildDrop' && Math.abs(exitOf(p) - out.analysis!.drops[0]) < 1);
    for (const p of viaBuild) expect(p.reasons.join(' ')).toMatch(/stronger than what replaces it/);
  });

  it('varies technique across a set', () => {
    const base = planCandidates({ out: A, inn: B, earliest: 100, style: styleById('hiphop'), settings: settings() });
    const first = base[0];
    const again = planCandidates({ out: A, inn: B, earliest: 100, style: styleById('hiphop'), settings: settings(), recent: [first.technique, first.technique] });
    const same = again.find((p) => p.name === first.name && Math.abs(p.outStart - first.outStart) < 0.01)!;
    expect(same.score).toBeLessThan(first.score);
  });
});

describe('wordplay (real Whisper transcription)', () => {
  it('transcription placed the words where the vocals really are', () => {
    // every transcribed word with decent confidence lies inside a line that was actually sung
    for (const [L, truth] of [[LA, fx.a.truth], [LB, fx.b.truth]] as const) {
      for (const w of L.words.filter((x) => x.p > 0.6)) {
        const ok = truth.lines.some((l) => w.start >= l.start - 0.6 && w.end <= l.end + 0.6);
        expect(ok, `${w.w} at ${w.start}`).toBe(true);
      }
    }
    expect(lines(LA.words).length).toBeGreaterThanOrEqual(6);
  });

  it('finds the "tonight" hand-off from real word timestamps', () => {
    const links = findLinks(LA, LB, 'natural', { earliestA: 100, durA: aA.duration, durB: B.analysis!.duration });
    expect(links.length).toBeGreaterThan(0);
    const l = links[0];
    expect(l.kind === 'exact' || l.kind === 'repeat').toBe(true);
    expect(l.landing.w.toLowerCase()).toMatch(/tonight/);
    expect(l.out[l.out.length - 1].w.toLowerCase()).toMatch(/tonight/);
    // the words are real: they are in the transcription at those exact times
    expect(LA.words).toContainEqual(l.out[l.out.length - 1]);
    expect(LB.words).toContainEqual(l.landing);
  });

  it('natural mode needs high confidence; theme links only in creative/wild', () => {
    const n = findLinks(LA, LB, 'natural', { earliestA: 60, durA: aA.duration, durB: B.analysis!.duration });
    const c = findLinks(LA, LB, 'creative', { earliestA: 60, durA: aA.duration, durB: B.analysis!.duration });
    expect(n.every((l) => l.confidence >= 0.7)).toBe(true);
    expect(n.some((l) => l.kind === 'theme')).toBe(false);
    expect(c.some((l) => l.kind === 'theme')).toBe(true); // "money" -> "money" via the money theme / exact
    expect(findLinks(LA, LB, 'off', { earliestA: 60, durA: aA.duration, durB: B.analysis!.duration })).toEqual([]);
  });

  it('does not link on a lone common word', () => {
    const links = findLinks(LA, LB, 'wild', { earliestA: 60, durA: aA.duration, durB: B.analysis!.duration });
    for (const l of links) expect(['the', 'and', 'we', 'are', 'in', 'my', 'it'].includes(l.landing.w.toLowerCase().replace(/[^a-z]/g, ''))).toBe(false);
  });

  it('the wordplay plan lines B up on its own beat grid and never clips a word', () => {
    const plans = planCandidates({ out: A, inn: B, earliest: 100, style: styleById('hiphop'), settings: settings({ wordplay: 'creative' }), lyrics: { out: LA, in: LB } });
    const wp = plans.filter((p) => p.technique === 'wordplay');
    expect(wp.length).toBeGreaterThan(0);
    const p = wp[0];
    const hand = p.link!.outWords[p.link!.outWords.length - 1];
    const tCut = p.outStart + (p.entryBeat * 60) / p.outBpm;          // when B starts (Out time)
    const lineIn = p.link!.inWords[0].start;
    const bEntry = p.inStart;                                         // B source position at entry
    // B enters on one of its own beats
    expect(B.analysis!.beats.some((t) => Math.abs(t - bEntry) < 0.002)).toBe(true);
    // B's line starts after A's hand-off word has ended, within ~2 beats
    const lineAtOutTime = tCut + (lineIn - bEntry) * (p.inBpm / p.outBpm);
    expect(lineAtOutTime).toBeGreaterThan(hand.end);
    expect(((lineAtOutTime - hand.end) * p.outBpm) / 60).toBeLessThan(2.3);
    // Out stops after its last word, and before its next word
    const stop = p.events.find((e) => e.role === 'out' && e.kind === 'stop')!;
    const stopT = p.outStart + (stop.beat * 60) / p.outBpm;
    expect(stopT).toBeGreaterThanOrEqual(hand.end);
    const nextA = LA.words.find((w) => w.start > hand.start + 0.01);
    if (nextA) expect(stopT).toBeLessThan(nextA.start);
    expect(p.steps!.length).toBeGreaterThan(2);
    expect(p.reasons.join(' ')).toMatch(/confidence/);
  });

  it('wordplay is chosen over plain cuts when the link is strong', () => {
    const plans = planCandidates({ out: A, inn: B, earliest: 100, style: styleById('hiphop'), settings: settings({ wordplay: 'natural' }), lyrics: { out: LA, in: LB } });
    expect(plans[0].technique).toBe('wordplay');
    const none = planCandidates({ out: A, inn: B, earliest: 100, style: styleById('hiphop'), settings: settings({ wordplay: 'off' }), lyrics: { out: LA, in: LB } });
    expect(none.some((p) => p.technique === 'wordplay')).toBe(false);
  });
});

describe('wordplay respects the chorus', () => {
  it('does not hand off after the first line of a hook chorus when a later line works', () => {
    const plans = planCandidates({ out: A, inn: B, earliest: 96, style: styleById('hiphop'), settings: settings({ wordplay: 'natural' }), lyrics: { out: LA, in: LB } });
    const wp = plans.filter((p) => p.technique === 'wordplay');
    expect(wp.length).toBeGreaterThan(0);
    // the line ending ~1:56 is the first of the final chorus: never offered
    for (const p of wp) expect(exitOf(p), p.name).toBeGreaterThan(chorus2.start + 6);
  });
});
