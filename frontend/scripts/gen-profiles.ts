/**
 * Regenerates src/midi/profiles.json from Mixxx mapping files (MIDI addresses only).
 *   npx vite-node scripts/gen-profiles.ts <folder with *.midi.xml>
 * Per-model jog resolution / encoding come from the controllers' own scripts and MIDI specs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { importMixxx } from '../src/midi/mixxx';
import type { Profile } from '../src/midi/types';

const dir = process.argv[2];
const MODELS: { file: string; id: string; name: string; vendor: string; match: string[]; o: Partial<Profile> }[] = [
  { file: 'Pioneer-DDJ-FLX4.midi.xml', id: 'pioneer-ddj-flx4', name: 'Pioneer DDJ-FLX4', vendor: 'Pioneer DJ', match: ['DDJ-FLX4'], o: { jogTicksPerRev: 720, jogEncoding: 'offset64', pitchDir: -1 } },
  { file: 'Pioneer-DDJ-400.midi.xml', id: 'pioneer-ddj-400', name: 'Pioneer DDJ-400', vendor: 'Pioneer DJ', match: ['DDJ-400'], o: { jogTicksPerRev: 720, jogEncoding: 'offset64', pitchDir: -1 } },
  { file: 'Pioneer DDJ-200.midi.xml', id: 'pioneer-ddj-200', name: 'Pioneer DDJ-200', vendor: 'Pioneer DJ', match: ['DDJ-200'], o: { jogTicksPerRev: 128, jogEncoding: 'offset64', pitchDir: -1 } },
  { file: 'Pioneer-DDJ-SB2.midi.xml', id: 'pioneer-ddj-sb2', name: 'Pioneer DDJ-SB2', vendor: 'Pioneer DJ', match: ['DDJ-SB2'], o: { jogTicksPerRev: 720, jogEncoding: 'offset64', pitchDir: -1 } },
  { file: 'Pioneer-DDJ-SB3.midi.xml', id: 'pioneer-ddj-sb3', name: 'Pioneer DDJ-SB3', vendor: 'Pioneer DJ', match: ['DDJ-SB3'], o: { jogTicksPerRev: 720, jogEncoding: 'offset64', pitchDir: -1 } },
  { file: 'Hercules_DJControl_Inpulse_200.midi.xml', id: 'hercules-inpulse-200', name: 'Hercules DJControl Inpulse 200', vendor: 'Hercules', match: ['Inpulse 200'], o: { jogTicksPerRev: 248, jogEncoding: 'twos', pitchDir: 1 } },
  { file: 'Hercules_DJControl_Inpulse_300.midi.xml', id: 'hercules-inpulse-300', name: 'Hercules DJControl Inpulse 300 / 300 MK2', vendor: 'Hercules', match: ['Inpulse 300'], o: { jogTicksPerRev: 248, jogEncoding: 'twos', pitchDir: 1 } },
  { file: 'Hercules_DJControl_Inpulse_500.midi.xml', id: 'hercules-inpulse-500', name: 'Hercules DJControl Inpulse 500', vendor: 'Hercules', match: ['Inpulse 500'], o: { jogTicksPerRev: 248, jogEncoding: 'twos', pitchDir: 1 } },
  { file: 'Hercules DJControl Starlight.midi.xml', id: 'hercules-starlight', name: 'Hercules DJControl Starlight', vendor: 'Hercules', match: ['Starlight'], o: { jogTicksPerRev: 248, jogEncoding: 'twos', pitchDir: 1 } },
  { file: 'Numark Mixtrack Platinum FX.midi.xml', id: 'numark-mixtrack-platinum-fx', name: 'Numark Mixtrack Platinum FX', vendor: 'Numark', match: ['Platinum FX'], o: { jogTicksPerRev: 1024, jogEncoding: 'twos', pitchDir: 1 } },
  { file: 'Numark Mixtrack Pro FX.midi.xml', id: 'numark-mixtrack-pro-fx', name: 'Numark Mixtrack Pro FX', vendor: 'Numark', match: ['Pro FX'], o: { jogTicksPerRev: 1024, jogEncoding: 'twos', pitchDir: 1 } },
];

/** Hercules Inpulse 300 (MK1 layout; the MK2 uses the same name prefix): behaviour from its controller script. */
function inpulse300(p: Profile): void {
  p.ledEcho = true; // pad LEDs light on the pad's own note
  p.initMessages = [
    [0x91, 0x03, 0x7f], [0x92, 0x03, 0x7f], // vinyl LEDs on (vinyl mode is the default)
    [0x90, 0x04, 0x05], // browser LED
    [0xb0, 0x7f, 0x7f], // ask the controller to report every knob/fader position
  ];
  p.shutdownMessages = [[0xb0, 0x7f, 0x00]];
  p.vu = { master: [[0xb0, 0x40], [0xb0, 0x41]], deck: [[0xb1, 0x40], [0xb2, 0x40]], max: 125 };
  p.beatmatch = { deck: [
    { status: 0x91, slower: 0x1e, faster: 0x1f, back: 0x1d, ahead: 0x1c },
    { status: 0x92, slower: 0x1e, faster: 0x1f, back: 0x1d, ahead: 0x1c },
  ] };
  // FX pad mode: pads 1-3 switch MIXR's echo / delay / reverb on the deck
  for (const [deck, st] of [[0, 6], [1, 7]] as const) {
    p.bindings.push(
      { type: 'note', channel: st, number: 0x50, action: 'fxEcho', deck, mode: 'button' },
      { type: 'note', channel: st, number: 0x51, action: 'fxDelay', deck, mode: 'button' },
      { type: 'note', channel: st, number: 0x52, action: 'fxReverb', deck, mode: 'button' },
    );
  }
  p.notes = 'Pads: Hot Cue, Roll, FX and Beat Jump modes. Sampler, Slicer and Toneplay pad modes are not used by MIXR.';
}
const EXTRA: Record<string, (p: Profile) => void> = { 'hercules-inpulse-300': inpulse300 };

const out: Profile[] = [];
for (const m of MODELS) {
  const f = path.join(dir, m.file);
  if (!fs.existsSync(f)) { console.warn('missing', f); continue; }
  const p = importMixxx(fs.readFileSync(f, 'utf8'), { ...m.o, id: m.id, name: m.name, vendor: m.vendor, match: m.match, source: 'builtin', notes: undefined });
  EXTRA[m.id]?.(p);
  const count = (a: string) => p.bindings.filter((b) => b.action === a).length;
  console.log(`${m.name}: ${p.bindings.length} bindings, ${p.leds.length} LEDs | play ${count('play')} cue ${count('cue')} sync ${count('sync')} jogTouch ${count('jogTouch')} jogScratch ${count('jogScratch')} jogBend ${count('jogBend')} pitch ${count('pitch')} fader ${count('fader')} eq ${count('eqLow') + count('eqMid') + count('eqHigh')} filter ${count('filter')} xf ${count('crossfader')} hotcue ${count('hotcue')} loop ${count('beatloop') + count('roll')}`);
  out.push(p);
}
fs.writeFileSync(path.resolve(__dirname, '../src/midi/profiles.json'), JSON.stringify(out));
console.log('wrote', out.length, 'profiles');
