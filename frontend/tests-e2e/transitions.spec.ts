/**
 * Transition-intelligence acceptance suite on REAL audio.
 * Each case plans with the production planner, renders the chosen transition through the production audio
 * engine (OfflineAudioContext + AudioWorklet decks), runs the technical checks on the rendered PCM, saves the
 * preview WAV and writes a report: test-results/transition-report.md (+ .json, previews/*.wav).
 * Tracks: the synthesized MIXR demo songs, plus two of them with Windows text-to-speech vocals placed on known
 * downbeats (backend/tools/make_vocal_fixtures.py). Lyrics come from the real Whisper transcription.
 */
import { expect, Page, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const backend = path.resolve(process.cwd(), '../backend');
const py = path.join(backend, '.venv', 'Scripts', 'python.exe');
const outDir = path.resolve(process.cwd(), 'test-results');
const previews = path.join(outDir, 'previews');
const VOCALS = ['paper_crowns_vocal', 'slow_tide_vocal'];
const VTITLE = (n: string) => n.replace(/_/g, ' ');

interface CaseCfg { id: number; title: string; out: string; inn: string; style: string; earliest?: number; lyrics?: boolean; settings?: Record<string, unknown>; breakGrid?: boolean }
const CASES: CaseCfg[] = [
  { id: 1, title: 'Long build-up and major drop', out: 'glass horizon', inn: 'neon runner', style: 'festival', earliest: 62 },
  { id: 2, title: 'Hip-hop song with continuous vocals', out: 'paper crowns vocal', inn: 'slow tide vocal', style: 'hiphop', earliest: 74, lyrics: true, settings: { wordplay: 'off' } },
  { id: 3, title: 'Two tracks with matching lyrical words', out: 'paper crowns vocal', inn: 'slow tide vocal', style: 'hiphop', earliest: 100, lyrics: true, settings: { wordplay: 'natural' } },
  { id: 4, title: 'Compatible keys, different energy', out: 'glass horizon', inn: 'afterglow drive', style: 'house', earliest: 100 },
  { id: 5, title: 'Significantly different BPMs (174 → 138)', out: 'cold current', inn: 'tin roof', style: 'open', earliest: 60 },
  { id: 6, title: 'Overlapping lead vocals', out: 'paper crowns vocal', inn: 'slow tide vocal', style: 'house', earliest: 40, lyrics: true, settings: { wordplay: 'off' } },
  { id: 7, title: 'Recognisable chorus near the proposed point', out: 'paper crowns vocal', inn: 'slow tide vocal', style: 'club', earliest: 110 },
  { id: 8, title: 'Unreliable beat detection', out: 'tin roof', inn: 'paper crowns', style: 'club', earliest: 60, breakGrid: true },
];

async function waitFor(page: Page, fn: () => Promise<boolean>, timeout: number) {
  await expect.poll(fn, { timeout, intervals: [2000] }).toBe(true);
}

test.describe.configure({ mode: 'serial' });
let page: Page;
const report: any[] = [];

test.beforeAll(async ({ browser }) => {
  test.setTimeout(25 * 60_000);
  fs.mkdirSync(previews, { recursive: true });
  page = await browser.newPage();
  await page.goto('/');
  await page.getByText('Click to start the audio engine').click();
  await page.waitForFunction(() => (window as any).mixr?.ctx?.state === 'running' && (window as any).mixrTest?.quality);
  await page.evaluate(() => fetch('/api/demo', { method: 'POST' }));
  // the two vocal fixtures
  const have = await page.evaluate(async () => (await (await fetch('/api/tracks')).json()).map((t: any) => t.title));
  for (const n of VOCALS) {
    if (have.includes(VTITLE(n))) continue;
    const file = path.join(backend, 'demo_tracks', 'vocal', `${n}.wav`);
    await page.request.post('/api/tracks', { multipart: { files: { name: `${n}.wav`, mimeType: 'audio/wav', buffer: fs.readFileSync(file) } } });
  }
  await waitFor(page, () => page.evaluate(async () => { const t = await (await fetch('/api/tracks')).json(); return t.length >= 10 && t.every((x: any) => x.status === 'ready'); }), 15 * 60_000);
  // real transcription of both vocal tracks (Whisper on this computer)
  await page.evaluate(async (names) => {
    const t = await (await fetch('/api/tracks')).json();
    for (const n of names) { const tr = t.find((x: any) => x.title === n.replace(/_/g, ' ')); await fetch(`/api/tracks/${tr.id}/lyrics`, { method: 'POST' }); }
  }, VOCALS);
  await waitFor(page, () => page.evaluate(async (names) => {
    const t = await (await fetch('/api/tracks')).json();
    for (const n of names) { const tr = t.find((x: any) => x.title === n.replace(/_/g, ' ')); const l = await (await fetch(`/api/tracks/${tr.id}/lyrics`)).json(); if (l.status !== 'ready') return false; }
    return true;
  }, VOCALS), 15 * 60_000);
  await page.evaluate(async () => { const ts = await (await fetch('/api/tracks')).json(); (window as any).mixrTest.store.getState().set({ tracks: ts }); });
});

test.afterAll(() => {
  fs.writeFileSync(path.join(outDir, 'transition-report.json'), JSON.stringify(report, null, 1));
  const md = ['# MIXR AI transition test report', '', `Generated ${new Date().toISOString()} from rendered audio (production engine, offline).`, ''];
  for (const r of report) {
    md.push(`## ${r.id}. ${r.title}`, '', `**${r.out} → ${r.inn}** (${r.style} style)`, '');
    md.push(`- Chosen: **${r.name}** (technique \`${r.technique}\`, score ${r.score})`);
    md.push(`- Transition point: outgoing track at **${r.exitFmt}** (pivot), incoming from ${r.inFmt}`);
    if (r.link) md.push(`- Lyrical link: ${r.link.text} (confidence ${Math.round(r.link.confidence * 100)}%)`);
    if (r.exception) md.push(`- Deliberate exception: ${r.exception}`);
    md.push(`- Why: ${r.reasons.join('; ')}`);
    md.push(`- Sections: ${r.preserved}`);
    md.push(`- Steps: ${r.steps.join(' → ')}`);
    md.push(`- Audio checks: ${r.quality.checks.map((c: any) => `${c.ok ? '✓' : '⚠'} ${c.detail}`).join('; ')}`);
    if (r.renderedWords) md.push(`- Whisper on the rendered preview heard: “${r.renderedWords}”`);
    md.push(`- Alternatives considered: ${r.alternatives.map((a: any) => `${a.name} @ ${a.exitFmt} (${a.score})`).join(' · ')}`);
    md.push(`- Preview: previews/case${r.id}.wav`, '');
  }
  fs.writeFileSync(path.join(outDir, 'transition-report.md'), md.join('\n'));
});

async function runCase(cfg: CaseCfg) {
  const r = await page.evaluate(async (c) => {
    const T = (window as any).mixrTest; const s = T.store.getState();
    const find = (n: string) => s.tracks.find((t: any) => t.title.toLowerCase().includes(n));
    let out = find(c.out); const inn = find(c.inn);
    if (c.breakGrid) out = { ...out, analysis: { ...out.analysis, beats: out.analysis.beats.slice(0, 4), downbeats: out.analysis.downbeats.slice(0, 2), bpm: null } };
    const style = T.styles.styleById(c.style);
    const settings = { ...T.styles.defaultSettings(style), ...(c.settings ?? {}) };
    const ly = async (id: number) => (await (await fetch(`/api/tracks/${id}/lyrics`)).json()).data ?? null;
    const lyrics = c.lyrics ? { out: await ly(out.id), in: await ly(inn.id) } : undefined;
    const plans = T.planner.planCandidates({ out, inn, style, settings, earliest: c.earliest ?? 0, lyrics, seed: 3 });
    const plan = plans[0];
    const rendered = await T.offline.renderTransition(plan, out, inn);
    const quality = T.quality.assessRender(rendered, plan);
    const exitOf = (p: any) => p.outStart + (p.pivotBeat * 60) / p.outBpm;
    const fmt = (x: number) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}.${String(Math.round((x % 1) * 10)).slice(0, 1)}`;
    let preserved = 'beat grid unusable: no structure judgement';
    let insideProtected = false;
    if (out.analysis.bpm) {
      const m = T.moments.protectedMoments(out.analysis);
      const v = T.moments.judgeExit(out.analysis, m, exitOf(plan), { words: lyrics?.out?.words });
      preserved = v.notes.length ? v.notes.join('; ') : 'no protected moment near the transition';
      insideProtected = v.hard;
    }
    const enc = T.exporters.wavEncoder(rendered.sampleRate); enc.push(rendered.left, rendered.right);
    const buf = new Uint8Array(await enc.finish().arrayBuffer());
    let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const start = rendered.markers.find((x: any) => x.label === 'start').t;
    return {
      name: plan.name, technique: plan.technique, score: plan.score, exit: exitOf(plan), exitFmt: fmt(exitOf(plan)), inFmt: fmt(plan.inStart),
      reasons: plan.reasons, steps: plan.steps ?? [], link: plan.link ?? null, exception: plan.exception ?? null, breakdown: plan.breakdown,
      quality, preserved, insideProtected, markers: rendered.markers, renderStartOut: plan.outStart - start,
      alternatives: plans.slice(1, 4).map((p: any) => ({ name: p.name, score: p.score, exitFmt: fmt(exitOf(p)) })),
      wav: btoa(bin),
    };
  }, cfg);
  const wavPath = path.join(previews, `case${cfg.id}.wav`);
  fs.writeFileSync(wavPath, Buffer.from(r.wav, 'base64'));
  const row = { ...cfg, ...r, wav: undefined, wavPath };
  report.push(row);
  return row;
}

for (const c of CASES) {
  test(`case ${c.id}: ${c.title}`, async () => {
    test.setTimeout(10 * 60_000);
    const r = await runCase(c);
    // universal: the rendered audio has no clipping and no unintended silence
    const chk = Object.fromEntries(r.quality.checks.map((x: any) => [x.id, x]));
    expect(chk.clipping.ok, chk.clipping.detail).toBe(true);
    expect(chk.silence.ok, chk.silence.detail).toBe(true);
    // never ends a protected moment early unless the plan says why
    if (!r.exception) expect(r.insideProtected, r.preserved).toBe(false);
    expect(r.reasons.length).toBeGreaterThan(c.breakGrid ? 0 : 2);

    if (c.id === 1) expect(r.technique).not.toBe('fade');
    if (c.id === 2) expect(r.reasons.join(' ')).not.toMatch(/cuts the word/);
    if (c.id === 3) {
      expect(r.technique).toBe('wordplay');
      expect(r.link.text).toMatch(/tonight/);
      // listen to the rendered preview: both "tonight"s must be there, A's then B's, close together
      const words = JSON.parse(execFileSync(py, ['-c', `
import json,sys; from pathlib import Path
sys.path.insert(0, r"${backend}")
from mixr import lyrics as ly
d = ly.transcribe(Path(r"${r.wavPath}"), Path(r"${path.join(backend, 'data', 'models')}"), "small")
print(json.dumps(d["words"]))`], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }).trim().split('\n').pop()!);
      r.renderedWords = words.map((w: any) => w.w).join(' ');
      const t = words.filter((w: any) => /tonight/i.test(w.w));
      expect(t.length, r.renderedWords).toBeGreaterThanOrEqual(2);
      const pivot = r.markers.find((m: any) => m.label === 'pivot').t;
      const nearPivot = t.filter((w: any) => Math.abs(w.start - pivot) < 2.5);
      expect(nearPivot.length, `tonights near the pivot at ${pivot.toFixed(2)}s: ${JSON.stringify(t)}`).toBeGreaterThanOrEqual(2);
      const gap = nearPivot[nearPivot.length - 1].start - nearPivot[0].end;
      expect(gap).toBeGreaterThan(0);
      expect(gap).toBeLessThan(2.5);
    }
    if (c.id === 5) expect(chk.beats.ok, chk.beats.detail).toBe(true);
    if (c.id === 6) expect(r.breakdown.vocal, r.reasons.join('; ')).toBeGreaterThanOrEqual(0.7);
    if (c.id === 7) {
      const inside = r.exit > 115.8 && r.exit < 133.5;
      if (!r.exception) expect(inside, `exit ${r.exitFmt}`).toBe(false);
    }
    if (c.id === 8) expect(r.technique).toBe('fade');
  });
}
