/** Hardware controller model: profiles map MIDI messages to MIXR actions and actions back to LEDs. */

export type DeckIdx = 0 | 1;

/** Things a control can do. `deck` on the binding says which deck (null = mixer/global). */
export type Action =
  // transport
  | 'play' | 'cue' | 'sync' | 'keylock' | 'load' | 'backspin' | 'brake' | 'shift'
  | 'vinyl' | 'quantize' | 'stutter' | 'startPlay' | 'loopIn' | 'loopOut' | 'beatjump' | 'fxEcho' | 'fxDelay' | 'fxReverb' | 'jogTouchShift'
  // pads / loops (param = cue index 1-8 or loop length in beats)
  | 'hotcue' | 'hotcueClear' | 'beatloop' | 'roll' | 'loopHalve' | 'loopDouble' | 'loopExit'
  // jog
  | 'jogTouch' | 'jogScratch' | 'jogBend'
  // continuous deck / channel controls
  | 'pitch' | 'fader' | 'trim' | 'eqHigh' | 'eqMid' | 'eqLow' | 'filter' | 'echoSend' | 'reverbSend' | 'pfl'
  // mixer / global
  | 'crossfader' | 'master' | 'cueMix' | 'cueVolume' | 'browse' | 'aiToggle' | 'aiTakeover';

export type MsgType = 'note' | 'cc';
/** button: on/off · absolute: 0..127 · msb/lsb: halves of a 14-bit value · relative: endless encoder */
export type Mode = 'button' | 'absolute' | 'msb' | 'lsb' | 'relative';
export type Encoding = 'auto' | 'offset64' | 'twos' | 'signbit';

export interface Binding {
  type: MsgType;
  channel: number; // 0-15
  number: number; // note or CC number
  action: Action;
  deck: DeckIdx | null;
  mode: Mode;
  param?: number;
  invert?: boolean;
  encoding?: Encoding;
  /** for 14-bit pairs: CC number of the other half */
  pair?: number;
  /** learned on this controller: light its LED at its own address */
  learned?: boolean;
}

export interface Led {
  action: Action;
  deck: DeckIdx | null;
  param?: number;
  type: MsgType;
  channel: number;
  number: number;
  on: number;
  off: number;
}

export interface Profile {
  id: string;
  name: string;
  vendor: string;
  /** substrings matched (case-insensitive) against the MIDI port name for auto-detection */
  match: string[];
  bindings: Binding[];
  leds: Led[];
  /** echo LED state to the input address of buttons that have no explicit LED */
  ledEcho: boolean;
  jogTicksPerRev: number;
  jogEncoding: Encoding;
  /** +1: higher MIDI value = faster; -1: higher value = slower (most DJ hardware: top of fader = minus) */
  pitchDir: 1 | -1;
  source: 'builtin' | 'mixxx' | 'custom';
  notes?: string;
  /** sent when the controller connects (e.g. "send me all knob positions", LEDs on) and on quit */
  initMessages?: number[][];
  shutdownMessages?: number[][];
  /** VU meter LEDs driven over MIDI: [status, cc] for master L/R and each deck; values 0..max */
  vu?: { master?: [number, number][]; deck?: [[number, number], [number, number]]; max: number };
  /** beat-matching guide LEDs per deck: tell the DJ which way to move tempo and phase */
  beatmatch?: { deck: [BeatmatchLeds, BeatmatchLeds] };
}

export interface BeatmatchLeds { status: number; slower: number; faster: number; back: number; ahead: number }

export const ACTION_LABEL: Record<Action, string> = {
  play: 'Play / Pause', cue: 'Cue', sync: 'Sync', keylock: 'Key lock', load: 'Load selected track', backspin: 'Backspin', brake: 'Brake', shift: 'Shift',
  vinyl: 'Vinyl (scratch) mode', quantize: 'Quantize', stutter: 'Stutter (play from cue)', startPlay: 'Play from start', loopIn: 'Loop in (4 beats)', loopOut: 'Loop out',
  beatjump: 'Beat jump', fxEcho: 'Echo on/off', fxDelay: 'Delay on/off', fxReverb: 'Reverb on/off', jogTouchShift: 'Jog touch + shift (fast search)',
  hotcue: 'Hot cue', hotcueClear: 'Clear hot cue', beatloop: 'Beat loop', roll: 'Loop roll', loopHalve: 'Loop ÷2', loopDouble: 'Loop ×2', loopExit: 'Loop on/off',
  jogTouch: 'Jog touch', jogScratch: 'Jog (scratch)', jogBend: 'Jog (pitch bend)',
  pitch: 'Tempo fader', fader: 'Channel fader', trim: 'Gain', eqHigh: 'EQ high', eqMid: 'EQ mid', eqLow: 'EQ low', filter: 'Filter', echoSend: 'Echo', reverbSend: 'Reverb', pfl: 'Headphone cue',
  crossfader: 'Crossfader', master: 'Master level', cueMix: 'Cue / master mix', cueVolume: 'Headphone level', browse: 'Browse library', aiToggle: 'Start/stop AI DJ', aiTakeover: 'AI take-over',
};

/** Actions offered in the MIDI Learn list, per section. */
export const LEARNABLE: { section: string; deck: DeckIdx | null; items: { action: Action; param?: number }[] }[] = (() => {
  const deckItems: { action: Action; param?: number }[] = [
    { action: 'play' }, { action: 'cue' }, { action: 'sync' }, { action: 'pfl' }, { action: 'load' }, { action: 'keylock' },
    { action: 'jogTouch' }, { action: 'jogScratch' }, { action: 'jogBend' }, { action: 'pitch' },
    { action: 'fader' }, { action: 'trim' }, { action: 'eqHigh' }, { action: 'eqMid' }, { action: 'eqLow' }, { action: 'filter' }, { action: 'echoSend' },
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ action: 'hotcue' as Action, param: n })),
    ...[1, 2, 4, 8].map((n) => ({ action: 'beatloop' as Action, param: n })),
    { action: 'loopIn' }, { action: 'loopOut' }, { action: 'loopExit' }, { action: 'loopHalve' }, { action: 'loopDouble' },
    { action: 'vinyl' }, { action: 'quantize' }, { action: 'stutter' }, { action: 'fxEcho' }, { action: 'fxReverb' }, { action: 'backspin' },
  ];
  return [
    { section: 'Deck A', deck: 0, items: deckItems },
    { section: 'Deck B', deck: 1, items: deckItems },
    { section: 'Mixer', deck: null, items: [{ action: 'crossfader' }, { action: 'master' }, { action: 'cueMix' }, { action: 'cueVolume' }, { action: 'browse' }, { action: 'shift' }, { action: 'aiToggle' }, { action: 'aiTakeover' }] },
  ];
})();

export const bindingKey = (b: { type: MsgType; channel: number; number: number }) => `${b.type}:${b.channel}:${b.number}`;
export const actionKey = (a: { action: Action; deck: DeckIdx | null; param?: number }) => `${a.action}:${a.deck ?? 'x'}:${a.param ?? ''}`;
