/**
 * Real-browser audio tests. Every check renders actual audio through the production engine
 * (AudioWorklet decks + Web Audio graph in an OfflineAudioContext, or the live AudioContext)
 * from analysed demo songs, then measures the PCM.
 */
import { expect, Page, test } from '@playwright/test';
import path from 'node:path';

const CEILING = Math.pow(10, -0.5 / 20) + 1e-3;

async function boot(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByText('Click to start the audio engine').click();
  await page.waitForFunction(() => (window as any).mixr?.ctx?.state === 'running' && (window as any).mixrTest);
  await page.evaluate(() => fetch('/api/demo', { method: 'POST' }));
  await expect.poll(async () => page.evaluate(async () => {
    const t = await (await fetch('/api/tracks')).json();
    return t.length >= 8 && t.every((x: any) => x.status === 'ready');
  }), { timeout: 10 * 60_000, intervals: [2000] }).toBe(true);
  await page.evaluate(async () => {
    const ts = await (await fetch('/api/tracks')).json();
    (window as any).mixrTest.store.getState().set({ tracks: ts });
  });
  await page.addScriptTag({ path: path.resolve(process.cwd(), 'tests-e2e/measure.js') });
  await page.addScriptTag({ path: path.resolve(process.cwd(), 'tests-e2e/runAll.js') });
}

test.describe.configure({ mode: 'serial' });
let page: Page;
test.beforeAll(async ({ browser }) => { page = await browser.newPage(); await boot(page); });

const PAIRS: [string, string, string][] = [
  ['glass', 'neon', 'house'],          // 124 -> 126 house, harmonic
  ['neon', 'afterglow', 'club'],        // 126 -> 128
  ['slow tide', 'paper', 'chill'],      // 88 -> 92 downtempo / hip-hop
  ['afterglow', 'cold current', 'open'],// 128 -> 174 (tempo jump, no lock possible)
  ['paper', 'tin roof', 'hiphop'],      // 92 -> 138 with a live-feel drummer
];

for (const [a, b, style] of PAIRS) {
  test(`every technique renders musically: ${a} -> ${b} (${style})`, async () => {
    const rows: any[] = await page.evaluate(([x, y, s]) => (window as any).runMixrSuite([[x, y, s]]), [a, b, style]);
    expect(rows.length).toBeGreaterThan(2);
    for (const r of rows) {
      const label = `${r.name}`;
      expect(r.error, label).toBeUndefined();
      // clipping protection: the limiter ceiling is never exceeded
      expect(r.peak, label).toBeLessThanOrEqual(CEILING);
      expect(r.peakR, label).toBeLessThanOrEqual(CEILING);
      // phase lock: In's kicks coincide with Out's during an overlap, or continue Out's groove after a cut.
      // (Build-up techniques overlap Out's kick-free build, so they are judged against the beat grid instead.)
      const buildBased = r.technique === 'buildDrop' || r.variant === 'Filter Sweep + Drop';
      if (r.overlapLagMs !== undefined && !buildBased) expect(Math.abs(r.overlapLagMs), `${label} overlap lag`).toBeLessThanOrEqual(12);
      if (r.locked && r.cutLagMs !== undefined && !buildBased) expect(Math.abs(r.cutLagMs), `${label} cut lag`).toBeLessThanOrEqual(12);
      // In's kicks on the plan's master beat grid, relative to Out's (same detector latency on both)
      // (tempo-jump cuts deliberately leave Out's grid; for those only the entry downbeat matters)
      // (a double drop's pre-roll is Out's kick-free build, so both decks are timed together after the drop instead)
      if (r.technique === 'doubleDrop') expect(Math.abs(r.inGridLagMs - r.outGridLagOverlapMs), `${label} grid (both drops)`).toBeLessThanOrEqual(12);
      else if (r.locked && r.inGridLagMs !== undefined && r.outGridLagMs !== undefined) expect(Math.abs(r.inGridLagMs - r.outGridLagMs), `${label} grid`).toBeLessThanOrEqual(12);
      // In enters on the downbeat (detector latency is ~10 ms)
      // (Filter Sweep + Drop starts In early, inside its kick-free build, so its first onset is not a kick)
      if (r.entryKickMs !== undefined && !buildBased && r.technique !== 'blend' && r.technique !== 'bassSwap' && r.technique !== 'mashup') expect(Math.abs(r.entryKickMs), `${label} entry`).toBeLessThan(30);
      // EQ work: basslines are never both at full level
      if (['blend', 'bassSwap'].includes(r.technique)) expect(r.bassClashPct, `${label} bass clash`).toBeLessThan(8);
      // effects really process audio: echo out leaves an audible tail after the dry cut
      if (r.technique === 'echoOut') expect(r.outTailRms, `${label} echo tail`).toBeGreaterThan(0.01);
      // a stopped deck is silent
      if (['quickCut', 'loopRoll'].includes(r.technique)) expect(r.outAfterStopRms, `${label} after stop`).toBeLessThan(0.002);
    }
  });
}

test('offline full-set render produces a continuous, clip-free mix', async () => {
  const res = await page.evaluate(async () => {
    const T = (window as any).mixrTest; const s = T.store.getState();
    const pick = (n: string) => s.tracks.find((t: any) => t.title.toLowerCase().includes(n));
    const tracks = [pick('glass'), pick('neon'), pick('afterglow')];
    const style = T.styles.styleById('club');
    const steps = T.setPlan.planSet(tracks, style, T.styles.defaultSettings(style));
    let frames = 0; let peak = 0; let run = 0; const silentAt: number[] = [];
    await T.offline.renderSet(steps, (l: Float32Array) => {
      for (let i = 0; i < l.length; i++) { const a = Math.abs(l[i]); if (a > peak) peak = a; if (a < 1e-4) { run++; if (run === 44100) silentAt.push((frames + i - 44100) / 44100); } else run = 0; }
      frames += l.length;
    }, () => undefined);
    // the last song's own ending (demo songs finish with silence) is not a gap
    const silentRuns = silentAt.filter((t) => t < frames / 44100 - 6).length;
    const expected = steps.reduce((acc: number, st: any) => acc, 0);
    return { seconds: frames / 44100, peak, silentRuns, techniques: steps.filter((x: any) => x.plan).map((x: any) => x.plan.name), expected };
  });
  expect(res.seconds).toBeGreaterThan(200);
  expect(res.peak).toBeLessThanOrEqual(CEILING);
  expect(res.silentRuns).toBe(0); // no gaps (>1 s of silence) anywhere in the mix
  expect(res.techniques.length).toBe(2);
});

test('live AI DJ autopilot performs a scheduled transition and moves the mixer', async () => {
  test.setTimeout(6 * 60_000);
  const result = await page.evaluate(async () => {
    const w = window as any; const rt = w.mixr; const st = w.mixrTest.store;
    const s = st.getState();
    const pick = (n: string) => s.tracks.find((t: any) => t.title.toLowerCase().includes(n)).id;
    st.getState().setAi({ queue: [pick('glass'), pick('neon')], autoSelect: false, mode: 'autopilot', styleId: 'club' });
    rt.recorder.start();
    await rt.director.start();
    // skip ahead so we don't wait three minutes for the outro
    await new Promise((r) => setTimeout(r, 1500));
    const d0 = rt.decks[0];
    d0.seek(d0.audio.duration * 0.62);
    const sawXfade: number[] = [];
    const t0 = performance.now();
    while (performance.now() - t0 < 240_000) {
      await new Promise((r) => setTimeout(r, 250));
      sawXfade.push(rt.engine.globals.xfade.current(rt.ctx.currentTime));
      const ai = st.getState().ai;
      if (ai.played.length >= 2 && !ai.upcoming) break;
    }
    rt.recorder.stop();
    const ai = st.getState().ai;
    return { played: ai.played.length, active: rt.director.active, deckBPlaying: rt.decks[1].isPlaying(), deckAPlaying: rt.decks[0].isPlaying(), xfMin: Math.min(...sawXfade), xfMax: Math.max(...sawXfade), frames: rt.recorder.frames, log: ai.log.slice(0, 6).map((l: any) => l.msg) };
  });
  expect(result.played, JSON.stringify(result.log)).toBeGreaterThanOrEqual(2);
  expect(result.active).toBe(1);
  expect(result.deckBPlaying).toBe(true);
  expect(result.deckAPlaying).toBe(false);
  expect(result.xfMax - result.xfMin).toBeGreaterThan(0.9); // the crossfader actually travelled A -> B
  expect(result.frames).toBeGreaterThan(44100 * 10); // the master output was recorded
});

test('manual mode: sync locks tempo and bar phase between decks', async () => {
  const r = await page.evaluate(async () => {
    const w = window as any; const rt = w.mixr; const s = w.mixrTest.store.getState();
    rt.director.stop();
    const pick = (n: string) => s.tracks.find((t: any) => t.title.toLowerCase().includes(n));
    await rt.decks[0].load(pick('glass')); await rt.decks[1].load(pick('neon'));
    rt.decks[0].seek(40); rt.decks[0].play();
    await new Promise((x) => setTimeout(x, 800));
    rt.decks[1].seek(30); rt.decks[1].sync();
    await new Promise((x) => setTimeout(x, 1500));
    const now = rt.ctx.currentTime;
    const phase = (d: any) => { const a = d.track.analysis; const p = d.strip.position(now, 44100); let i = 0; while (i + 1 < a.downbeats.length && a.downbeats[i + 1] <= p) i++; return (p - a.downbeats[i]) / (a.downbeats[i + 1] - a.downbeats[i]); };
    const res = { bpmA: rt.decks[0].bpm(), bpmB: rt.decks[1].bpm(), phaseA: phase(rt.decks[0]), phaseB: phase(rt.decks[1]) };
    rt.decks[0].pause(); rt.decks[1].pause();
    return res;
  });
  expect(Math.abs(r.bpmA - r.bpmB)).toBeLessThan(0.05);
  let d = Math.abs(r.phaseA - r.phaseB); d = Math.min(d, 1 - d);
  expect(d).toBeLessThan(0.02); // within 2% of a bar (~40 ms)
});
