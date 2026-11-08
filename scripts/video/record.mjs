// Records MIXR AI performing a transition live (tab capture: picture + sound) to an MP4.
import { chromium } from '../../frontend/node_modules/@playwright/test/index.mjs';
const SONGS = ["C:\\Users\\niket\\Downloads\\Travis Scott - CAN'T SAY (Audio).mp3", 'C:\\Users\\niket\\Downloads\\Don Toliver - No Pole [Official Visualizer].mp3'];
const OUT = process.env.OUT; const PRE = Number(process.env.PRE ?? 9); const LEN = Number(process.env.LEN ?? 15);
const TECH = process.env.TECH ?? 'loopRoll'; const STYLE = process.env.STYLE ?? 'festival';
const ctx = await chromium.launchPersistentContext(process.env.PROF, {
  channel: 'msedge', headless: false, viewport: null, acceptDownloads: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--auto-accept-this-tab-capture', '--kiosk', '--force-device-scale-factor=' + (process.env.DSF ?? '1.3333')],
});
const page = ctx.pages()[0] ?? await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('console:', m.text()); });
await page.goto(process.env.URL ?? 'https://lostdraconic.github.io/app/', { waitUntil: 'networkidle' });
await page.getByText('Click to start the audio engine').click();
await page.waitForFunction(() => window.mixrTest && window.mixr?.ctx);
if (await page.evaluate(() => window.mixrTest.store.getState().tracks.length) < 2) await page.locator('input[type=file]').first().setInputFiles(SONGS);
await page.waitForFunction(() => { const t = window.mixrTest.store.getState().tracks; return t.length >= 2 && t.every((x) => x.analysis); }, null, { timeout: 300000 });

// pick the plan, load the decks, show it in Transition Lab
await page.evaluate((n) => { window.__NAME = n; }, process.env.NAME ?? '');
page.on('console', (m) => { if (m.text().startsWith('names')) console.log(m.text()); });
const info = await page.evaluate(async ({ TECH, STYLE }) => {
  const { store, planner, styles } = window.mixrTest; const s = store.getState(); const rt = window.mixr;
  const A = s.tracks.find((t) => t.title.startsWith("CAN'T SAY")); const B = s.tracks.find((t) => t.title.startsWith('No Pole'));
  store.getState().setAi?.({ styleId: STYLE });
  const plans = planner.planCandidates({ out: A, inn: B, style: styles.styleById(STYLE), settings: s.ai.settings, seed: 1, stemsReady: { out: false, in: false } });
  const NAME = window.__NAME; const plan = (NAME && plans.find((p) => p.name.includes(NAME))) ?? plans.find((p) => p.technique === TECH) ?? plans[0]; console.log('names', [...new Set(plans.map((p) => p.name))].join(' | '));
  window.__plan = plan;
  await rt.decks[0].load(A); await rt.decks[1].load(B);
  const pivot = plan.outStart + (plan.pivotBeat * 60) / plan.outBpm;
  return { name: plan.name, outStart: plan.outStart, pivot, pre: Math.max(0, plan.outStart - (2 * plan.beatsPerBar * 60) / plan.outBpm), tempo: plan.tempo.start / plan.outBpm };
}, { TECH, STYLE });
console.log(info);
await page.getByText('Transition Lab', { exact: true }).first().click();
await page.waitForTimeout(500);
await page.getByRole('button', { name: /GENERATE AI TRANSITION/ }).click();
await page.waitForTimeout(1500);
await page.evaluate(() => document.querySelectorAll('*').forEach((e) => { e.scrollTop = 0; }));

// tab capture needs a user gesture
await page.evaluate(() => { window.__cap = new Promise((res, rej) => document.addEventListener('click', () => navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 60 }, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, preferCurrentTab: true, selfBrowserSurface: 'include', systemAudio: 'include' }).then(res, rej), { once: true, capture: true })); });
await page.mouse.click(1900, 5);
const dl = page.waitForEvent('download', { timeout: 120000 });
const res = await page.evaluate(async ({ PRE, LEN, info }) => {
  const stream = await window.__cap; const rt = window.mixr;
  const mime = ['video/mp4;codecs=avc1.640032,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4'].find((m) => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 16e6, audioBitsPerSecond: 320000 });
  const chunks = []; rec.ondataavailable = (e) => chunks.push(e.data);
  const t0 = rt.ctx.currentTime + 0.1; // director.perform starts deck A at ctx+0.1 from info.pre
  void rt.director.perform(window.__plan, 0);
  const recAt = t0 + (info.pivot - PRE - info.pre) / info.tempo;
  const lead = 0.15; // MediaRecorder start latency
  while (rt.ctx.currentTime < recAt - lead) await new Promise((r) => setTimeout(r, 5));
  rec.start(); const started = rt.ctx.currentTime;
  await new Promise((r) => setTimeout(r, LEN * 1000));
  const st = window.mixr.engine.strips.map((s) => s.status.tempo);
  await new Promise((r) => { rec.onstop = r; rec.stop(); });
  stream.getTracks().forEach((t) => t.stop());
  const blob = new Blob(chunks, { type: mime });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'clip.mp4'; a.click();
  return { tempos: st, mime, size: blob.size, startedLate: started - recAt };
}, { PRE, LEN, info });
console.log(res);
await (await dl).saveAs(OUT);
await ctx.close();
console.log('saved', OUT);




