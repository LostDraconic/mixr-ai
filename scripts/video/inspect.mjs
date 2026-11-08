// Inspects an MP4: dimensions, duration, frames at a few times, loudness over time.
import { chromium } from '../../frontend/node_modules/@playwright/test/index.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
const file = process.argv[2]; const outDir = process.argv[3];
const b64 = readFileSync(file).toString('base64');
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage();
await page.setContent('<video id=v muted></video>');
const r = await page.evaluate(async (b64) => {
  const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bin], { type: 'video/mp4' }));
  const v = document.getElementById('v'); v.src = url;
  await new Promise((res) => (v.onloadedmetadata = res));
  if (!isFinite(v.duration)) { v.currentTime = 1e6; await new Promise((res) => (v.ondurationchange = res)); }
  const dur = v.duration;
  const frames = [];
  const c = document.createElement('canvas'); c.width = v.videoWidth / 2; c.height = v.videoHeight / 2; const g = c.getContext('2d');
  for (const t of [0.5, 5, 8, 9.5, 11, 14]) { v.currentTime = Math.min(t, dur - 0.05); await new Promise((res) => (v.onseeked = res)); g.drawImage(v, 0, 0, c.width, c.height); frames.push(c.toDataURL('image/jpeg', 0.8)); }
  let audio = null;
  try {
    const ac = new OfflineAudioContext(2, 44100, 44100); const buf = await ac.decodeAudioData(bin.buffer.slice(0));
    const d = buf.getChannelData(0); const step = Math.round(buf.sampleRate / 4); const rms = [];
    for (let i = 0; i + step <= d.length; i += step) { let s = 0; for (let j = i; j < i + step; j++) s += d[j] * d[j]; rms.push((20 * Math.log10(Math.sqrt(s / step) + 1e-9)).toFixed(0)); }
    audio = { sr: buf.sampleRate, dur: buf.duration, rmsDbPerQuarterSec: rms.join(' ') };
  } catch (e) { audio = String(e); }
  return { w: v.videoWidth, h: v.videoHeight, dur, frames, audio };
}, b64);
r.frames.forEach((f, i) => writeFileSync(`${outDir}/frame${i}.jpg`, Buffer.from(f.split(',')[1], 'base64')));
delete r.frames; console.log(JSON.stringify(r, null, 1));
await browser.close();
