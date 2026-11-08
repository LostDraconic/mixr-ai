import { describe, expect, it } from 'vitest';
import { ControllerEngine, ControllerHost, guessEncoding, relDelta } from '../src/midi/engine';
import { importMixxx } from '../src/midi/mixxx';
import PROFILES from '../src/midi/profiles.json';
import type { Profile } from '../src/midi/types';
import { bindingKey } from '../src/midi/types';

const profiles = PROFILES as unknown as Profile[];
const byId = (id: string) => profiles.find((p) => p.id === id)!;

function fakeHost() {
  const calls: [string, ...unknown[]][] = [];
  const state = { pitch: [0, 0], playing: [false, false], leds: new Set<string>(), bm: null as { tempo: number; phase: number } | null, levels: { master: [0, 0] as [number, number], deck: [0, 0] as [number, number] } };
  const rec = (name: string) => (...a: unknown[]) => { calls.push([name, ...a]); };
  const host: ControllerHost = {
    playToggle: rec('play'), cueDown: rec('cueDown'), cueUp: rec('cueUp'), sync: rec('sync'), keylockToggle: rec('keylock'), load: rec('load'),
    backspin: rec('backspin'), brake: rec('brake'), hotcue: rec('hotcue'), beatloop: rec('beatloop'), rollStart: rec('rollStart'), rollEnd: rec('rollEnd'),
    loopExit: rec('loopExit'), loopResize: rec('loopResize'), pflToggle: rec('pfl'), scratchBegin: rec('scratchBegin'), scratchMove: rec('scratchMove'),
    scratchEnd: rec('scratchEnd'), nudge: rec('nudge'), seekBy: rec('seekBy'), isPlaying: (d) => state.playing[d],
    setPitch: (d, f) => { state.pitch[d] = f; calls.push(['setPitch', d, f]); }, getPitch: (d) => state.pitch[d], pitchRange: () => 0.08,
    setControl: rec('setControl'), browse: rec('browse'), aiToggle: rec('aiToggle'), aiTakeover: rec('aiTakeover'),
    ledState: (a, d, p) => state.leds.has(`${a}:${d}:${p ?? ''}`),
    quantizeToggle: rec('quantize'), loopIn: rec('loopIn'), loopOut: rec('loopOut'), stutter: rec('stutter'), startPlay: rec('startPlay'),
    beatjump: rec('beatjump'), fxToggle: rec('fx'), levels: () => state.levels, beatmatch: () => state.bm,
  };
  return { host, calls, state, last: (n: string) => [...calls].reverse().find((c) => c[0] === n) };
}

describe('relative encoders', () => {
  it('decodes the three encodings and detects them', () => {
    expect(relDelta(65, 'offset64')).toBe(1); expect(relDelta(62, 'offset64')).toBe(-2);
    expect(relDelta(1, 'twos')).toBe(1); expect(relDelta(127, 'twos')).toBe(-1);
    expect(relDelta(66, 'signbit')).toBe(-2);
    expect(guessEncoding([65, 66, 65, 63])).toBe('offset64');
    expect(guessEncoding([1, 2, 127, 1])).toBe('twos');
  });
});

describe('Pioneer DDJ-FLX4 profile', () => {
  const flx = byId('pioneer-ddj-flx4');

  it('maps transport buttons to the right deck by MIDI channel', () => {
    const { host, calls } = fakeHost();
    const e = new ControllerEngine(host, flx);
    e.handle([0x90, 0x0b, 0x7f], 0); // deck 1 play
    e.handle([0x91, 0x0b, 0x7f], 1); // deck 2 play
    e.handle([0x90, 0x0b, 0x00], 2); // release: no second toggle
    e.handle([0x90, 0x58, 0x7f], 3); // sync
    expect(calls.filter((c) => c[0] === 'play')).toEqual([['play', 0], ['play', 1]]);
    expect(calls.some((c) => c[0] === 'sync' && c[1] === 0)).toBe(true);
  });

  it('cue works like a CDJ: press and release are both reported', () => {
    const { host, calls } = fakeHost();
    const e = new ControllerEngine(host, flx);
    e.handle([0x90, 0x0c, 0x7f], 0); e.handle([0x90, 0x0c, 0x00], 50);
    expect(calls.map((c) => c[0])).toEqual(['cueDown', 'cueUp']);
  });

  it('14-bit tempo fader with soft takeover (no tempo jump on the first touch)', () => {
    const { host, calls, state } = fakeHost();
    const e = new ControllerEngine(host, flx);
    const send14 = (v: number) => { e.handle([0xb0, 0x00, v >> 7], 0); e.handle([0xb0, 0x20, v & 0x7f], 0); };
    send14(0); // fader at the far end while the deck is at 0%: ignored
    expect(calls.filter((c) => c[0] === 'setPitch')).toHaveLength(0);
    send14(8192); // passes through the current value: armed
    send14(8192 + 4096); // three-quarters
    const last = calls.filter((c) => c[0] === 'setPitch').at(-1)!;
    expect(Math.abs(last[2] as number)).toBeCloseTo(0.04, 3);
    expect(Math.sign(last[2] as number)).toBe(-1); // Pioneer: higher value = slower
    expect(state.pitch[0]).toBeCloseTo(-0.04, 3);
  });

  it('channel fader, EQ (centre detent) and crossfader', () => {
    const { host, calls } = fakeHost();
    const e = new ControllerEngine(host, flx);
    e.handle([0xb0, 0x13, 127], 0); e.handle([0xb0, 0x33, 127], 0);
    expect(calls.at(-1)).toEqual(['setControl', 0, 'fader', 1]);
    e.handle([0xb1, 0x0f, 64], 0); e.handle([0xb1, 0x2f, 0], 0);
    expect(calls.at(-1)).toEqual(['setControl', 1, 'eqLow', 0]);
    e.handle([0xb6, 0x1f, 0], 0); e.handle([0xb6, 0x3f, 0], 0);
    expect(calls.at(-1)).toEqual(['setControl', null, 'crossfader', 0]);
  });

  it('jog: touching the platter scratches at record speed; releasing ends the scratch', () => {
    const { host, calls } = fakeHost();
    const e = new ControllerEngine(host, flx);
    e.handle([0x90, 0x36, 0x7f], 0);
    expect(calls.at(-1)).toEqual(['scratchBegin', 0]);
    // 33 1/3 rpm at 720 ticks/rev = 400 ticks/s = one tick every 2.5 ms
    for (let i = 1; i <= 40; i++) e.handle([0xb0, 0x22, 65], i * 2.5);
    const rate = calls.filter((c) => c[0] === 'scratchMove').at(-1)![2] as number;
    expect(rate).toBeGreaterThan(0.85); expect(rate).toBeLessThan(1.15);
    // backwards
    for (let i = 41; i <= 80; i++) e.handle([0xb0, 0x22, 63], i * 2.5);
    expect(calls.filter((c) => c[0] === 'scratchMove').at(-1)![2] as number).toBeLessThan(-0.85);
    // hand held still: rate decays to zero
    e.tick(80 * 2.5 + 100);
    expect(calls.filter((c) => c[0] === 'scratchMove').at(-1)![2]).toBe(0);
    e.handle([0x90, 0x36, 0x00], 400);
    expect(calls.at(-1)).toEqual(['scratchEnd', 0]);
  });

  it('jog without touch bends the pitch while playing and searches while stopped', () => {
    const { host, calls, state } = fakeHost();
    const e = new ControllerEngine(host, flx);
    state.playing[0] = true;
    e.handle([0xb0, 0x21, 66], 0);
    expect((calls.at(-1)![2] as number)).toBeGreaterThan(0);
    e.tick(200);
    expect(calls.at(-1)).toEqual(['nudge', 0, 0]);
    state.playing[0] = false;
    e.handle([0xb0, 0x21, 70], 300);
    expect(calls.at(-1)![0]).toBe('seekBy');
  });

  it('hot cue pads; shift + pad clears', () => {
    const { host, calls } = fakeHost();
    const e = new ControllerEngine(host, flx);
    e.handle([0x97, 0x02, 0x7f], 0);
    expect(calls.at(-1)).toEqual(['hotcue', 0, 2, false]);
    e.handle([0x98, 0x02, 0x7f], 0); // the FLX4 sends shifted pads on another channel
    expect(calls.at(-1)).toEqual(['hotcue', 0, 2, true]);
  });

  it('LED feedback sends only changes', () => {
    const { host, state } = fakeHost();
    const e = new ControllerEngine(host, flx);
    e.ledMessages();
    state.leds.add('play:0:');
    const msgs = e.ledMessages();
    expect(msgs.some((m) => m[0] === 0x90 && m[1] === 0x0b && m[2] > 0)).toBe(true);
    expect(e.ledMessages()).toHaveLength(0);
  });
});

describe('Hercules (two\'s-complement jog)', () => {
  it('turns forward with value 1 and backward with 127', () => {
    const herc = byId('hercules-inpulse-300');
    const { host, calls } = fakeHost();
    const e = new ControllerEngine(host, herc);
    const touch = herc.bindings.find((b) => b.action === 'jogTouch' && b.deck === 0)!;
    const jog = herc.bindings.find((b) => b.action === 'jogScratch' && b.deck === 0)!;
    e.handle([0x90 | touch.channel, touch.number, 127], 0);
    for (let i = 1; i < 20; i++) e.handle([0xb0 | jog.channel, jog.number, 1], i * 5);
    expect(calls.filter((c) => c[0] === 'scratchMove').at(-1)![2] as number).toBeGreaterThan(0);
    for (let i = 20; i < 40; i++) e.handle([0xb0 | jog.channel, jog.number, 127], i * 5);
    expect(calls.filter((c) => c[0] === 'scratchMove').at(-1)![2] as number).toBeLessThan(0);
  });
});

describe('Hercules DJControl Inpulse 300 (full layout)', () => {
  const p = byId('hercules-inpulse-300');
  it('matches the MK1 and MK2 port names and sends its start-up messages', () => {
    for (const name of ['DJControl Inpulse 300', 'DJControl Inpulse 300 MK2']) expect(p.match.some((m) => name.toLowerCase().includes(m.toLowerCase()))).toBe(true);
    expect(p.initMessages).toContainEqual([0xb0, 0x7f, 0x7f]); // "report all knob positions"
    expect(p.initMessages).toContainEqual([0x91, 0x03, 0x7f]); // vinyl LED
  });
  it('transport, shift functions, loops, beat jump and FX pads', () => {
    const { host, calls } = fakeHost();
    const e = new ControllerEngine(host, p);
    const press = (st: number, n: number) => { e.handle([st, n, 127], 0); e.handle([st, n, 0], 1); };
    press(0x91, 0x07); press(0x92, 0x06); press(0x91, 0x05); press(0x92, 0x0c);
    press(0x91, 0x09); press(0x91, 0x0a); press(0x94, 0x07); press(0x94, 0x06); press(0x94, 0x09); press(0x95, 0x0a);
    press(0x96, 0x75); press(0x97, 0x70); press(0x96, 0x50); press(0x97, 0x52); press(0x96, 0x13); press(0x91, 0x02);
    const names = calls.map((c) => `${c[0]}:${c.slice(1).join(',')}`);
    for (const want of ['play:0', 'cueDown:1', 'sync:0', 'pfl:1', 'loopIn:0', 'loopOut:0', 'stutter:0', 'startPlay:0', 'loopResize:0,0.5', 'loopResize:1,2', 'beatjump:0,4', 'beatjump:1,-1', 'fx:0,echo', 'fx:1,reverb', 'rollStart:0,1', 'rollEnd:0', 'quantize:0']) expect(names, want).toContain(want);
  });
  it('mixer: 14-bit tempo, EQ, filter, gain, crossfader and browse', () => {
    const { host, calls } = fakeHost();
    const e = new ControllerEngine(host, p);
    e.handle([0xb1, 0x08, 64], 0); e.handle([0xb1, 0x28, 0], 0); // tempo centre arms soft takeover
    e.handle([0xb1, 0x08, 127], 0); e.handle([0xb1, 0x28, 127], 0);
    expect(calls.filter((c) => c[0] === 'setPitch').at(-1)![2]).toBeCloseTo(0.08, 3);
    e.handle([0xb2, 0x04, 0], 0); expect(calls.at(-1)).toEqual(['setControl', 1, 'eqHigh', -1]);
    e.handle([0xb1, 0x01, 127], 0); expect(calls.at(-1)).toEqual(['setControl', 0, 'filter', 1]);
    e.handle([0xb1, 0x00, 127], 0); expect(calls.at(-1)).toEqual(['setControl', 0, 'fader', 1]);
    e.handle([0xb0, 0x00, 127], 0); expect(calls.at(-1)).toEqual(['setControl', null, 'crossfader', 1]);
    e.handle([0xb0, 0x01, 0x7f], 0); expect(calls.at(-1)).toEqual(['browse', -1]);
  });
  it('vinyl button: off = touching the platter of a playing deck bends instead of scratching', () => {
    const { host, calls, state } = fakeHost();
    const e = new ControllerEngine(host, p);
    state.playing[0] = true;
    e.handle([0x91, 0x03, 127], 0); // vinyl off
    e.handle([0x91, 0x08, 127], 1); // touch
    expect(calls.some((c) => c[0] === 'scratchBegin')).toBe(false);
    e.handle([0xb1, 0x0a, 1], 2);
    expect(calls.at(-1)![0]).toBe('nudge');
    e.handle([0x91, 0x08, 0], 3); e.handle([0x91, 0x03, 127], 4); // vinyl back on
    e.handle([0x91, 0x08, 127], 5);
    expect(calls.at(-1)).toEqual(['scratchBegin', 0]);
    // shift + touch = fast search scratch
    e.handle([0x91, 0x08, 0], 6); e.handle([0x94, 0x08, 127], 7);
    for (let i = 0; i < 10; i++) e.handle([0xb4, 0x0a, 1], 8 + i * 4);
    expect(calls.filter((c) => c[0] === 'scratchMove').at(-1)![2] as number).toBeGreaterThan(2);
  });
  it('beatmatch guide LEDs and VU meters', () => {
    const { host, state } = fakeHost();
    const e = new ControllerEngine(host, p);
    e.ledMessages();
    state.bm = { tempo: 1.5, phase: -0.1 }; // A faster, A behind
    const msgs = e.ledMessages();
    const on = (st: number, n: number) => msgs.some((m) => m[0] === st && m[1] === n && m[2] === 127);
    expect(on(0x91, 0x1e)).toBe(true); // A: slow down
    expect(on(0x92, 0x1f)).toBe(true); // B: speed up
    expect(on(0x91, 0x1c)).toBe(true); // A: push ahead
    expect(on(0x92, 0x1d)).toBe(true); // B: push back
    state.bm = { tempo: 0.05, phase: 0.01 }; // matched: all off
    expect(e.ledMessages().every((m) => m[2] === 0)).toBe(true);
    state.levels = { master: [1, 1], deck: [0.5, 0] };
    expect(e.vuMessages()).toEqual(expect.arrayContaining([[0xb0, 0x40, 125], [0xb0, 0x41, 125], [0xb1, 0x40, 63]]));
    expect(e.vuMessages()).toHaveLength(0);
  });
});

describe('MIDI learn', () => {
  it('a learned button lights the LED at its own address', () => {
    const { host, state } = fakeHost();
    const base = byId('hercules-inpulse-300');
    const p = { ...base, bindings: [...base.bindings, { type: 'note' as const, channel: 1, number: 0x20, action: 'play' as const, deck: 0 as const, mode: 'button' as const, learned: true }] };
    const e = new ControllerEngine(host, p);
    e.ledMessages();
    state.leds.add('play:0:');
    const msgs = e.ledMessages();
    expect(msgs).toContainEqual([0x91, 0x20, 127]);
    expect(msgs).toContainEqual([0x91, 0x07, 127]); // the documented LED stays too
  });
  it('ignores the jog-touch note while learning the jog spin', () => {
    const { host } = fakeHost();
    const e = new ControllerEngine(host, byId('hercules-inpulse-300'));
    let got: Record<string, unknown> | null = null;
    e.onLearn = (r) => { got = r.binding as never; };
    e.startLearn({ action: 'jogScratch', deck: 0 });
    e.handle([0x91, 0x08, 127], 0);
    expect(got).toBeNull();
    for (let i = 0; i < 5; i++) e.handle([0xb1, 0x0a, 1], i);
    expect(got).toMatchObject({ type: 'cc', number: 0x0a, mode: 'relative' });
  });
  it('learns a button', () => {
    const { host } = fakeHost();
    const e = new ControllerEngine(host, byId('pioneer-ddj-flx4'));
    let got: unknown = null;
    e.onLearn = (r) => { got = r.binding; };
    e.startLearn({ action: 'play', deck: 1 });
    e.handle([0x94, 0x10, 0x7f], 0);
    expect(got).toMatchObject({ type: 'note', channel: 4, number: 0x10, action: 'play', deck: 1, mode: 'button' });
  });
  it('learns a 14-bit fader and an endless encoder', () => {
    const { host } = fakeHost();
    const e = new ControllerEngine(host, byId('pioneer-ddj-flx4'));
    let got: Record<string, unknown> | null = null;
    e.onLearn = (r) => { got = r.binding as never; };
    e.startLearn({ action: 'fader', deck: 0 });
    for (const v of [10, 20, 30, 40]) { e.handle([0xb3, 0x05, v], 0); e.handle([0xb3, 0x25, 3], 0); }
    expect(got).toMatchObject({ mode: 'msb', number: 5, pair: 0x25 });
    e.startLearn({ action: 'browse', deck: null });
    for (const v of [1, 1, 127, 1]) e.handle([0xb6, 0x40, v], 0);
    expect(got).toMatchObject({ mode: 'relative', action: 'browse' });
  });
});

describe('Mixxx mapping importer', () => {
  const xml = `<?xml version="1.0"?><MixxxControllerPreset><info><name>Acme DJ-42</name><author>someone</author></info><controller id="DJ-42"><controls>
    <control><group>[Channel1]</group><key>play</key><status>0x90</status><midino>0x0B</midino><options><normal/></options></control>
    <control><group>[Channel1]</group><key>play</key><status>0x80</status><midino>0x0B</midino><options><normal/></options></control>
    <control><group>[Channel2]</group><key>cue_default</key><status>0x91</status><midino>0x0C</midino></control>
    <control><group>[EqualizerRack1_[Channel2]_Effect1]</group><key>parameter1</key><status>0xB1</status><midino>0x0F</midino></control>
    <control><group>[Channel1]</group><key>AcmeDJ.tempoSliderMSB</key><status>0xB0</status><midino>0x00</midino><options><script-binding/></options></control>
    <control><group>[Channel1]</group><key>AcmeDJ.tempoSliderLSB</key><status>0xB0</status><midino>0x20</midino><options><script-binding/></options></control>
    <control><group>[Channel1]</group><key>AcmeDJ.jogTouch</key><status>0x90</status><midino>0x36</midino><options><script-binding/></options></control>
    <control><group>[Channel1]</group><key>AcmeDJ.jogTurn</key><status>0xB0</status><midino>0x21</midino><options><script-binding/></options></control>
    <control><group>[Master]</group><key>crossfader</key><status>0xB6</status><midino>0x1F</midino><options><invert/></options></control>
    <control><group>[Channel3]</group><key>hotcue_3_activate</key><status>0x99</status><midino>0x02</midino></control>
    <control><group>[Channel1]</group><key>some_unknown_thing</key><status>0x90</status><midino>0x70</midino></control>
  </controls><outputs>
    <output><group>[Channel1]</group><key>play_indicator</key><status>0x90</status><midino>0x0B</midino><on>0x7F</on><minimum>0.5</minimum></output>
    <output><group>[Channel2]</group><key>hotcue_1_enabled</key><status>0x99</status><midino>0x00</midino><on>0x7F</on></output>
  </outputs></controller></MixxxControllerPreset>`;
  const p = importMixxx(xml);
  const find = (a: string, d: number | null) => p.bindings.find((b) => b.action === a && b.deck === d);
  it('translates standard and script controls', () => {
    expect(p.name).toBe('Acme DJ-42');
    expect(find('play', 0)).toMatchObject({ type: 'note', channel: 0, number: 0x0b, mode: 'button' });
    expect(p.bindings.filter((b) => b.action === 'play')).toHaveLength(1); // 0x80 duplicate dropped
    expect(find('cue', 1)).toMatchObject({ channel: 1, number: 0x0c });
    expect(find('eqLow', 1)).toMatchObject({ type: 'cc', number: 0x0f });
    expect(find('pitch', 0)).toMatchObject({ mode: 'msb', number: 0, pair: 0x20 });
    expect(find('jogTouch', 0)).toBeTruthy();
    expect(find('jogScratch', 0)).toMatchObject({ mode: 'relative' });
    expect(find('crossfader', null)).toMatchObject({ invert: true });
    expect(find('hotcue', 0)).toMatchObject({ param: 3, channel: 9 }); // [Channel3] -> deck A
    expect(p.bindings.some((b) => b.number === 0x70)).toBe(false);
    expect(p.leds).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'play', deck: 0, number: 0x0b }), expect.objectContaining({ action: 'hotcue', param: 1, deck: 1 })]));
  });
});

describe('built-in profiles', () => {
  it('cover the essentials for every controller and never map one address twice', () => {
    expect(profiles.length).toBeGreaterThanOrEqual(10);
    for (const p of profiles) {
      for (const d of [0, 1]) for (const a of ['play', 'cue', 'jogScratch']) expect(p.bindings.some((b) => b.action === a && b.deck === d), `${p.name} ${a} deck ${d}`).toBe(true);
      const keys = p.bindings.map(bindingKey);
      expect(new Set(keys).size, p.name).toBe(keys.length);
      expect(p.match.length).toBeGreaterThan(0);
    }
  });
});
