// Builds website/app/demo: the 8 MIXR demo tracks as 160 kbps MP3 plus their desktop analysis (index.json).
// Source: the desktop app's library (%APPDATA%\MIXR AI\data) after "Add demo tracks" has been analysed.
// usage: node scripts/make-web-demo.mjs   (run from the repository root, after npm install in frontend/)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const lame = await import(pathToFileURL(path.resolve('frontend/node_modules/@breezystack/lamejs/dist/lamejs.js')).href);
const Mp3Encoder = lame.Mp3Encoder ?? lame.default?.Mp3Encoder;
const data = path.join(process.env.APPDATA, 'MIXR AI', 'data');
const out = path.resolve('website/app/demo');
fs.mkdirSync(out, { recursive: true });
const db = new DatabaseSync(path.join(data, 'mixr.db'), { readOnly: true });
const index = [];
for (const r of db.prepare("select * from tracks where artist = 'MIXR Demo' and analysis is not null order by id").all()) {
  const b = fs.readFileSync(path.join(data, 'demo_tracks', r.filename));
  let p = 12, ch = 2, sr = 44100, bits = 16, pcm = null;
  while (p < b.length) { const id = b.toString('ascii', p, p + 4); const sz = b.readUInt32LE(p + 4); if (id === 'fmt ') { ch = b.readUInt16LE(p + 10); sr = b.readUInt32LE(p + 12); bits = b.readUInt16LE(p + 22); } if (id === 'data') { pcm = b.subarray(p + 8, p + 8 + sz); break; } p += 8 + sz + (sz & 1); }
  if (bits !== 16) throw new Error(`${r.filename}: expected 16-bit PCM`);
  const frames = pcm.length / (2 * ch);
  const L = new Int16Array(frames), R = new Int16Array(frames);
  for (let i = 0; i < frames; i++) { L[i] = pcm.readInt16LE(i * 2 * ch); R[i] = pcm.readInt16LE(i * 2 * ch + (ch > 1 ? 2 : 0)); }
  const enc = new Mp3Encoder(2, sr, 160); const chunks = [];
  for (let i = 0; i < frames; i += 1152) { const c = enc.encodeBuffer(L.subarray(i, i + 1152), R.subarray(i, i + 1152)); if (c.length) chunks.push(Buffer.from(c)); }
  chunks.push(Buffer.from(enc.flush()));
  const file = r.filename.replace(/\.wav$/, '.mp3');
  fs.writeFileSync(path.join(out, file), Buffer.concat(chunks));
  index.push({ file, title: r.title, artist: r.artist, genre: r.genre, duration: r.duration, analysis: JSON.parse(r.analysis) });
  console.log(file, (fs.statSync(path.join(out, file)).size / 1e6).toFixed(1), 'MB');
}
fs.writeFileSync(path.join(out, 'index.json'), JSON.stringify(index));
