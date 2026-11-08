// Loads the two songs into the web app and prints analysis + AI transition options.
import { chromium } from '../../frontend/node_modules/@playwright/test/index.mjs';
const SONGS = ["C:\\Users\\niket\\Downloads\\Travis Scott - CAN'T SAY (Audio).mp3", 'C:\\Users\\niket\\Downloads\\Don Toliver - No Pole [Official Visualizer].mp3'];
const prof = process.env.PROF;
const ctx = await chromium.launchPersistentContext(prof, { channel: 'msedge', headless: false, viewport: { width: 1600, height: 1000 }, args: ['--autoplay-policy=no-user-gesture-required'] });
const page = ctx.pages()[0] ?? await ctx.newPage();
await page.goto(process.env.URL ?? 'https://lostdraconic.github.io/app/', { waitUntil: 'networkidle' });
await page.getByText('Click to start the audio engine').click();
await page.waitForFunction(() => window.mixrTest);
const n = await page.evaluate(() => window.mixrTest.store.getState().tracks.length);
if (n < 2) await page.locator('input[type=file]').first().setInputFiles(SONGS);
await page.waitForFunction(() => { const t = window.mixrTest.store.getState().tracks; return t.length >= 2 && t.every((x) => x.analysis); }, null, { timeout: 300000 });
const out = await page.evaluate(() => {
  const { store, planner, styles } = window.mixrTest; const s = store.getState();
  const tr = s.tracks;
  const sum = tr.map((t) => ({ id: t.id, title: t.title, dur: t.analysis.duration, bpm: t.analysis.bpm, key: t.analysis.key?.camelot, energy: t.analysis.energy, drops: t.analysis.drops, sections: (t.analysis.sections ?? []).map((x) => `${x.label}@${x.start?.toFixed?.(1)}`).join(' '), intro: t.analysis.intro_end, outro: t.analysis.outro_start }));
  const res = {};
  for (const [a, b] of [[0, 1], [1, 0]]) {
    for (const styleId of ['club', 'hiphop', 'festival']) {
      const style = styles.styleById(styleId);
      const opts = planner.planCandidates({ out: tr[a], inn: tr[b], style, settings: s.ai.settings, seed: 1, stemsReady: { out: false, in: false } }).slice(0, 6);
      res[`${tr[a].title} -> ${tr[b].title} [${styleId}]`] = opts.map((p) => ({ name: p.name, score: p.score, outStart: p.outStart.toFixed(1), inStart: p.inStart.toFixed(1), bars: (p.lengthBeats / p.beatsPerBar).toFixed(0), outBpm: p.outBpm, inBpm: p.inBpm, reasons: p.reasons }));
    }
  }
  return { sum, res, styleIds: Object.keys(styles) };
});
console.log(JSON.stringify(out, null, 1));
await ctx.close();
