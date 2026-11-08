/**
 * Imports a Mixxx controller mapping (*.midi.xml) into a MIXR profile. Mixxx's community maintains
 * mappings for hundreds of controllers; standard controls translate exactly, script-driven ones
 * (jog wheels, tempo sliders, pads) are recognised by name.
 */
import type { Action, Binding, DeckIdx, Encoding, Led, Mode, Profile } from './types';

interface XControl { group: string; key: string; status: number; midino: number; options: string[] }
interface XOutput { group: string; key: string; status: number; midino: number; on: number; off: number }

const tag = (s: string, t: string) => { const m = new RegExp(`<${t}>\\s*([\\s\\S]*?)\\s*</${t}>`, 'i').exec(s); return m ? m[1].trim() : ''; };
const num = (s: string) => (s ? (s.toLowerCase().startsWith('0x') ? parseInt(s, 16) : parseInt(s, 10)) : NaN);

export function parseMixxxXml(xml: string): { name: string; author: string; devices: string[]; controls: XControl[]; outputs: XOutput[] } {
  const info = tag(xml, 'info');
  const controls: XControl[] = [];
  for (const m of xml.matchAll(/<control>([\s\S]*?)<\/control>/gi)) {
    const c = m[1];
    const options = [...(tag(c, 'options').matchAll(/<([a-z0-9-]+)\s*\/?>/gi))].map((x) => x[1].toLowerCase());
    controls.push({ group: tag(c, 'group'), key: tag(c, 'key'), status: num(tag(c, 'status')), midino: num(tag(c, 'midino')), options });
  }
  const outputs: XOutput[] = [];
  for (const m of xml.matchAll(/<output>([\s\S]*?)<\/output>/gi)) {
    const c = m[1];
    const on = num(tag(c, 'on')); const off = num(tag(c, 'off'));
    outputs.push({ group: tag(c, 'group'), key: tag(c, 'key'), status: num(tag(c, 'status')), midino: num(tag(c, 'midino')), on: isNaN(on) ? 127 : on, off: isNaN(off) ? 0 : off });
  }
  const devices = [...xml.matchAll(/<(?:devices|controller)[^>]*?id="([^"]+)"/gi)].map((m) => m[1]);
  return { name: tag(info, 'name') || 'Imported controller', author: tag(info, 'author'), devices, controls, outputs };
}

/** [Channel1]/[Channel3] -> deck A, [Channel2]/[Channel4] -> deck B; also [EqualizerRack1_[Channel2]_Effect1] etc. */
function deckOf(group: string, key: string): DeckIdx | null {
  const m = /\[Channel(\d)\]/i.exec(group);
  if (m) return ((Number(m[1]) - 1) % 2) as DeckIdx;
  // script-driven controls often encode the deck in the function name
  const k = /deck\[?(\d)\]?|deck([AB])|Deck(\d)/i.exec(key);
  if (k) {
    if (k[2]) return k[2].toUpperCase() === 'A' ? 0 : 1;
    const n = Number(k[1] ?? k[3]);
    // 0-based (deck[0]) and 1-based (deck[1]) both occur; odd/even split works for both 2- and 4-deck layouts
    return (/deck\[0\]|deck\[2\]/i.test(key) ? (n % 2) : ((n - 1) % 2)) as DeckIdx;
  }
  return null;
}

/** Map a Mixxx (group, key) to a MIXR action. */
export function translate(group: string, key: string): { action: Action; param?: number } | null {
  const k = key.trim();
  const g = group.toLowerCase();
  // ---------- standard Mixxx controls
  if (/^play$/.test(k)) return { action: 'play' };
  if (/^cue_default$|^cue_gotoandplay$|^cue_gotoandstop$|^cue_play$/.test(k)) return { action: 'cue' };
  if (/^sync_enabled$|^beatsync$|^sync_leader$/.test(k)) return k === 'sync_leader' ? null : { action: 'sync' };
  if (/^pfl$/.test(k)) return { action: 'pfl' };
  if (/^keylock$/.test(k)) return { action: 'keylock' };
  if (/^LoadSelectedTrack$/i.test(k)) return { action: 'load' };
  if (/^volume$/.test(k) && /channel/.test(g)) return { action: 'fader' };
  if (/^pregain$/.test(k)) return { action: 'trim' };
  if (/^rate$/.test(k)) return { action: 'pitch' };
  if (/^crossfader$/.test(k)) return { action: 'crossfader' };
  if (/^(gain|volume)$/.test(k) && /master|mixer/.test(g)) return { action: 'master' };
  if (/^headMix$/i.test(k)) return { action: 'cueMix' };
  if (/^headGain$/i.test(k)) return { action: 'cueVolume' };
  if (/^parameter1$/.test(k) && /equalizer/.test(g)) return { action: 'eqLow' };
  if (/^parameter2$/.test(k) && /equalizer/.test(g)) return { action: 'eqMid' };
  if (/^parameter3$/.test(k) && /equalizer/.test(g)) return { action: 'eqHigh' };
  if (/^super1$/.test(k) && /quickeffect/.test(g)) return { action: 'filter' };
  let m = /^hotcue_(\d+)_(activate|clear)$/.exec(k);
  if (m) return Number(m[1]) <= 8 ? { action: m[2] === 'clear' ? 'hotcueClear' : 'hotcue', param: Number(m[1]) } : null;
  m = /^beatloop_([\d.]+)_(toggle|activate)$/.exec(k);
  if (m) return { action: 'beatloop', param: Number(m[1]) };
  m = /^beatlooproll_([\d.]+)_activate$/.exec(k);
  if (m) return { action: 'roll', param: Number(m[1]) };
  if (/^loop_halve$/.test(k)) return { action: 'loopHalve' };
  if (/^loop_double$/.test(k)) return { action: 'loopDouble' };
  if (/^reloop_toggle$|^reloop_exit$/.test(k)) return { action: 'loopExit' };
  if (/^(MoveVertical|SelectTrackKnob|ScrollVertical|SelectNextTrack)$/i.test(k)) return k === 'ScrollVertical' ? null : { action: 'browse' };
  if (/^play_stutter$/.test(k)) return { action: 'stutter' };
  if (/^start_play$/.test(k)) return { action: 'startPlay' };
  if (/^quantize$/.test(k)) return { action: 'quantize' };
  if (/^loop_in$/.test(k)) return { action: 'loopIn' };
  if (/^loop_out$/.test(k)) return { action: 'loopOut' };
  m = /^beatjump_([\d.]+)_(forward|backward)$/.exec(k);
  if (m) return { action: 'beatjump', param: Number(m[1]) * (m[2] === 'backward' ? -1 : 1) };

  // ---------- script-driven controls, recognised by their function names
  const s = k.toLowerCase();
  if (/hotcue.*\[(\d)\]|hotcuebuttons\[(\d)\]/.test(s)) { const n = /\[(\d)\]/.exec(s.slice(s.indexOf('hotcue')))!; return { action: 'hotcue', param: Number(n[1]) }; }
  if (/(jog|wheel).*touch.*shift|shift.*(jog|wheel)touch/.test(s)) return { action: 'jogTouchShift' };
  if (/vinylbutton|vinylmode|scratchbutton/.test(s)) return { action: 'vinyl' };
  if (/loopinbutton/.test(s)) return { action: 'loopIn' };
  if (/loopoutbutton/.test(s)) return { action: 'loopOut' };
  if (/shift/.test(s) && !/wheel|jog|touch|cue|pfl|keylock|sampler|loop|pad/.test(s)) return { action: 'shift' };
  if (/jog.*touch|wheeltouch|\.touch$/.test(s)) return { action: 'jogTouch' };
  if (/jogsearch|bendwheel|jogring|jog\.input(?!touch)$|pitchbend|\.jog$/.test(s)) return { action: 'jogBend' };
  if (/jogturn|scratchwheel|jogwheel|wheelturn|jogplatter|\.scratch$/.test(s)) return { action: 'jogScratch' };
  if (/(tempo(slider|fader)|rate|pitch)(\.input)?msb/.test(s)) return { action: 'pitch' };
  if (/(tempo(slider|fader)|rate|pitch)(\.input)?lsb/.test(s)) return { action: 'pitch' };
  if (/(volume|deckfader)(\.input)?msb|volume(\.input)?$/.test(s)) return { action: 'fader' };
  if (/(volume|deckfader)(\.input)?lsb/.test(s)) return { action: 'fader' };
  if (/pflbutton|headphonecue|\.pfl$/.test(s)) return /shift/.test(s) ? null : { action: 'pfl' };
  if (/hotcue|clearhotcue/.test(s)) return null; // pad scripts without an index: learn them instead
  if (/playbutton|\.play$|\.playpause/.test(s)) return { action: 'play' };
  if (/cuebutton|cuedefault|\.cue$/.test(s)) return { action: 'cue' };
  if (/syncbutton|syncpressed|syncenabled|\.sync$/.test(s)) return { action: 'sync' };
  if (/loadbutton|\.load$/.test(s)) return { action: 'load' };
  if (/keylock/.test(s) && !/shift/.test(s)) return { action: 'keylock' };
  if (/filter(\.input)?$/.test(s)) return { action: 'filter' };
  if (/treble|eqhigh|high(\.input)?$/.test(s)) return { action: 'eqHigh' };
  if (/\.mid(\.input)?$|eqmid/.test(s)) return { action: 'eqMid' };
  if (/bass|eqlow|\.low(\.input)?$/.test(s)) return { action: 'eqLow' };
  if (/\.gain(\.input)?$/.test(s) && !/main|cue/.test(s)) return { action: 'trim' };
  if (/maingain|mastergain/.test(s)) return { action: 'master' };
  if (/cuemix|headmix/.test(s)) return { action: 'cueMix' };
  if (/cuegain|headgain/.test(s)) return { action: 'cueVolume' };
  if (/loophalf|loophalve/.test(s)) return { action: 'loopHalve' };
  if (/loopdouble/.test(s)) return { action: 'loopDouble' };
  if (/browse\.knob(\.input)?$|browseknob/.test(s)) return { action: 'browse' };
  return null;
}

const PITCHISH: Action[] = ['pitch', 'fader'];

export function importMixxx(xml: string, overrides: Partial<Profile> = {}): Profile {
  const p = parseMixxxXml(xml);
  const bindings: Binding[] = [];
  const seen = new Set<string>();
  // first pass: find 14-bit pairs (LSB numbers = MSB + 0x20 with the same translated action & deck)
  for (const c of p.controls) {
    if (isNaN(c.status) || isNaN(c.midino)) continue;
    const t = translate(c.group, c.key);
    if (!t) continue;
    const st = c.status & 0xf0; const ch = c.status & 0x0f;
    if (st !== 0x90 && st !== 0x80 && st !== 0xb0) continue;
    const type = st === 0xb0 ? 'cc' : 'note';
    const isGlobal = ['crossfader', 'master', 'cueMix', 'cueVolume', 'browse', 'shift'].includes(t.action);
    const deck = isGlobal ? null : deckOf(c.group, c.key);
    if (!isGlobal && deck === null) continue;
    const kl = c.key.toLowerCase();
    let mode: Mode = type === 'note' ? 'button' : 'absolute';
    let encoding: Encoding | undefined;
    if (c.options.includes('fourteen-bit-msb') || /msb$/.test(kl)) mode = 'msb';
    if (c.options.includes('fourteen-bit-lsb') || /lsb$/.test(kl)) mode = 'lsb';
    if (type === 'cc' && (['jogScratch', 'jogBend', 'browse'].includes(t.action) || c.options.some((o) => ['diff', 'selectknob', 'spread64', 'relative'].includes(o)))) { mode = 'relative'; encoding = 'auto'; }
    const BUTTONS = ['play', 'cue', 'sync', 'pfl', 'load', 'shift', 'hotcue', 'hotcueClear', 'beatloop', 'roll', 'keylock', 'loopExit', 'loopHalve', 'loopDouble', 'loopIn', 'loopOut', 'vinyl', 'quantize', 'stutter', 'startPlay', 'beatjump', 'fxEcho', 'fxDelay', 'fxReverb'];
    if (type === 'cc' && BUTTONS.includes(t.action)) mode = 'button';
    if (type === 'note' && ![...BUTTONS, 'jogTouch', 'jogTouchShift', 'backspin', 'brake'].includes(t.action)) continue;
    const key = `${type}:${ch}:${c.midino}`;
    if (seen.has(key)) continue; // 0x80 duplicates of 0x90 entries, shifted copies with identical address
    seen.add(key);
    const b: Binding = { type, channel: ch, number: c.midino, action: t.action, deck, mode };
    if (t.param !== undefined) b.param = t.param;
    if (encoding) b.encoding = encoding;
    if (c.options.includes('invert')) b.invert = true;
    bindings.push(b);
  }
  // link 14-bit halves; a lone "msb" is treated as a 7-bit absolute control
  for (const b of bindings) {
    if (b.mode === 'msb') {
      const lsb = bindings.find((o) => o.mode === 'lsb' && o.channel === b.channel && o.action === b.action && o.deck === b.deck && o.number === b.number + 0x20);
      if (lsb) { b.pair = lsb.number; lsb.pair = b.number; } else b.mode = 'absolute';
    }
  }
  const final = bindings.filter((b) => b.mode !== 'lsb' || b.pair !== undefined);
  // plain 7-bit faders that come as msb+lsb in "rate"/"volume" standard keys
  for (const b of final) if (b.mode === 'absolute' && PITCHISH.includes(b.action) && final.some((o) => o !== b && o.action === b.action && o.deck === b.deck && o.number === b.number + 0x20)) b.mode = 'msb';

  const leds: Led[] = [];
  const ledKeys: Record<string, Action> = { play_indicator: 'play', play: 'play', cue_indicator: 'cue', cue_default: 'cue', sync_enabled: 'sync', pfl: 'pfl', keylock: 'keylock', loop_enabled: 'loopExit', beatloop_4_enabled: 'loopIn', quantize: 'quantize' };
  for (const o of p.outputs) {
    if (isNaN(o.status) || isNaN(o.midino)) continue;
    let action: Action | undefined = ledKeys[o.key];
    let param: number | undefined;
    const hm = /^hotcue_(\d+)_(enabled|status)$/.exec(o.key);
    if (hm) { action = 'hotcue'; param = Number(hm[1]); if (param > 8) continue; }
    if (!action) continue;
    const deck = deckOf(o.group, o.key);
    if (deck === null) continue;
    const st = o.status & 0xf0;
    if (st !== 0x90 && st !== 0xb0 && st !== 0x80) continue;
    leds.push({ action, deck, param, type: st === 0xb0 ? 'cc' : 'note', channel: o.status & 0x0f, number: o.midino, on: o.on, off: o.off });
  }
  const tokens = p.name.replace(/[^\w\s-]/g, ' ').split(/\s+/).filter((w) => /\d/.test(w) || w.length > 4);
  const model = tokens.filter((w) => !/^(pioneer|hercules|numark|djcontrol|controller|reloop|denon)$/i.test(w));
  return {
    id: `mixxx-${p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    name: p.name, vendor: p.name.split(/\s+/)[0],
    match: model.length ? [model.join(' ')] : [p.name],
    bindings: final, leds, ledEcho: leds.length === 0,
    jogTicksPerRev: 720, jogEncoding: 'auto', pitchDir: -1,
    source: 'mixxx',
    notes: p.author ? `Imported from a Mixxx mapping by ${p.author}` : 'Imported from a Mixxx mapping',
    ...overrides,
  };
}
