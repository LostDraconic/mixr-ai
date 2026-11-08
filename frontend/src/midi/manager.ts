/**
 * Web MIDI manager: discovers controllers (and hot-plugging), picks a profile automatically, feeds
 * messages to the ControllerEngine, sends LED feedback, and stores user mappings.
 */
import { api } from '../api';
import { useStore } from '../state/store';
import { ControllerEngine } from './engine';
import BUILTIN from './profiles.json';
import { importMixxx } from './mixxx';
import { ACTION_LABEL, actionKey, Binding, bindingKey, Profile } from './types';
import type { Runtime } from '../app/runtime';
import { makeHost } from './host';

const builtins = BUILTIN as unknown as Profile[];

export const GENERIC: Profile = {
  id: 'generic', name: 'Generic MIDI (learn your controls)', vendor: 'Any', match: [], bindings: [], leds: [], ledEcho: true,
  jogTicksPerRev: 720, jogEncoding: 'auto', pitchDir: -1, source: 'builtin',
};

export class MidiManager {
  access: MIDIAccess | null = null;
  engine: ControllerEngine;
  custom: Profile[] = [];
  private customDocIds = new Map<string, number>();
  private outputs: MIDIOutput[] = [];
  private loop: number | null = null;
  private vuTick = 0;
  learnListeners = new Set<(b: Binding) => void>();
  eventListeners = new Set<(ev: import('./engine').MidiEvent, b: Binding | null) => void>();

  /** Wizard: store the tempo fader direction found by asking the user to push it to "+". */
  setPitchDir(dir: 1 | -1): void {
    const p = this.editable();
    p.pitchDir = dir;
    this.useProfile(p);
    void this.saveCustom(p);
  }

  private sendAll(msgs: number[][]): void {
    for (const m of msgs) for (const o of this.outputs) { try { o.send(m); } catch { /* port gone */ } }
  }

  /** LEDs + VU meters, ~60 Hz (VU at ~20 Hz). Only changed values are sent. */
  private pump(): void {
    this.engine.tick(performance.now());
    if (!this.outputs.length) return;
    if (useStore.getState().controller.ledFeedback) this.sendAll(this.engine.ledMessages());
    if (++this.vuTick % 3 === 0) this.sendAll(this.engine.vuMessages());
  }

  constructor(private rt: Runtime) {
    this.engine = new ControllerEngine(makeHost(rt), GENERIC);
    this.engine.onEvent = (ev, b) => {
      const name = b ? `${b.deck === null ? '' : 'AB'[b.deck] + ' '}${ACTION_LABEL[b.action]}${b.param ? ' ' + b.param : ''}` : null;
      const line = { t: Date.now(), text: `${ev.type === 'note' ? 'Note' : 'CC'} ${ev.number} ch${ev.channel + 1} = ${ev.value}`, action: name };
      const log = useStore.getState().controller.log;
      useStore.getState().setController({ log: [line, ...log].slice(0, 40) });
      for (const f of this.eventListeners) f(ev, b);
    };
    window.addEventListener('beforeunload', () => this.sendAll(this.engine.profile.shutdownMessages ?? []));
    this.engine.onLearn = ({ binding, label }) => {
      this.addBinding(binding);
      for (const f of this.learnListeners) f(binding);
      useStore.getState().setController({ learning: null });
      useStore.getState().notify(`Mapped ${label} → ${binding.deck === null ? '' : 'Deck ' + 'AB'[binding.deck] + ' '}${ACTION_LABEL[binding.action]}${binding.param ? ' ' + binding.param : ''}`);
    };
  }

  get profiles(): Profile[] { return [...this.custom, ...builtins, GENERIC]; }

  async init(): Promise<void> {
    const set = useStore.getState().setController;
    // saved mappings are needed even before (or without) MIDI permission, e.g. for the profile list
    await this.loadCustom();
    if (!('requestMIDIAccess' in navigator)) { set({ supported: false, error: 'This browser has no Web MIDI. Use the MIXR desktop app, Chrome or Edge.' }); return; }
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
    } catch (e) {
      set({ supported: false, error: `MIDI access was refused: ${e}` });
      return;
    }
    set({ supported: true, error: null });
    this.access.onstatechange = () => this.refresh(true);
    this.refresh(false);
    const c = useStore.getState().controller;
    this.engine.jogSensitivity = c.jogSensitivity; this.engine.vinylMode = c.vinylMode;
    this.loop = window.setInterval(() => this.pump(), 16);
  }

  private refresh(announce: boolean): void {
    if (!this.access) return;
    const set = useStore.getState().setController;
    const inputs = [...this.access.inputs.values()].filter((i) => i.state === 'connected');
    const outs = [...this.access.outputs.values()].filter((o) => o.state === 'connected');
    for (const i of inputs) {
      i.onmidimessage = (e) => { if (e.data) this.engine.handle(e.data, e.timeStamp || performance.now()); };
      // Windows lets one program use a MIDI device at a time: a failed open means another DJ app has it
      i.open().then(() => this.markBusy(i.name ?? '', false)).catch(() => this.markBusy(i.name ?? '', true));
    }
    const prevName = useStore.getState().controller.activeName;
    // controllers first, virtual/OS ports last
    const pick = inputs.find((i) => this.matchProfile(i.name ?? '')) ?? inputs.find((i) => !/microsoft|wavetable|midi through|loopmidi/i.test(i.name ?? '')) ?? null;
    const name = pick?.name ?? null;
    set({
      inputs: inputs.map((i) => ({ id: i.id, name: i.name ?? '?', manufacturer: i.manufacturer ?? '' })),
      outputs: outs.map((o) => ({ id: o.id, name: o.name ?? '?', manufacturer: o.manufacturer ?? '' })),
      activeName: name,
    });
    // LED feedback goes to the output port(s) belonging to the same device
    const base = (n: string) => n.replace(/\s*(midi\s*)?(in|out|input|output)?\s*\d*$/i, '').trim().toLowerCase();
    this.outputs = name ? outs.filter((o) => base(o.name ?? '') === base(name) || (o.name ?? '').toLowerCase().includes(base(name))) : [];
    if (name !== prevName || !this.engine.profile || this.engine.profile.id === 'generic') {
      const saved = useStore.getState().controller.profileId;
      const p = (saved && this.profiles.find((x) => x.id === saved && this.matchesName(x, name))) || this.matchProfile(name ?? '') || GENERIC;
      this.useProfile(p, false);
      if (announce && name && name !== prevName) {
        useStore.getState().notify(p.id === 'generic' ? `${name} connected — no built-in mapping yet, use MIDI Learn in Controllers` : `${name} connected — using ${p.name} mapping`);
        void this.rt.audio?.autoSelectFor(name);
      }
    }
    if (!name && prevName && announce) useStore.getState().notify(`${prevName} disconnected`);
  }

  private markBusy(name: string, busy: boolean): void {
    const cur = useStore.getState().controller.busy ?? [];
    const next = busy ? [...new Set([...cur, name])] : cur.filter((n) => n !== name);
    if (next.join('|') !== cur.join('|')) useStore.getState().setController({ busy: next });
    if (busy) useStore.getState().notify(`${name} is being used by another program (Serato, DJUCED, VirtualDJ…). Close it so MIXR can use the controller.`, 'error');
  }

  /** Re-open ports after the user closed the other DJ app. */
  retry(): void { this.refresh(true); }

  private matchesName(p: Profile, name: string | null): boolean {
    if (!name) return true;
    return p.source === 'custom' || p.id === 'generic' || p.match.some((m) => name.toLowerCase().includes(m.toLowerCase()));
  }

  matchProfile(portName: string): Profile | null {
    const n = portName.toLowerCase();
    if (!n) return null;
    return [...this.custom, ...builtins].find((p) => p.match.some((m) => n.includes(m.toLowerCase()))) ?? null;
  }

  useProfile(p: Profile, persist = true): void {
    const flip = useStore.getState().controller.pitchFlip;
    this.engine.setProfile(p);
    // controller start-up messages (LED states, "report all knob positions") — the reported knob
    // positions then flow in as normal messages, so the on-screen mixer matches the hardware
    this.sendAll(p.initMessages ?? []);
    useStore.getState().setController({ profileId: persist ? p.id : useStore.getState().controller.profileId, profileName: p.name, pitchFlip: flip });
    if (persist) useStore.getState().setController({ profileId: p.id });
  }

  learn(target: { action: Binding['action']; deck: Binding['deck']; param?: number } | null): void {
    if (!target) { this.engine.cancelLearn(); useStore.getState().setController({ learning: null }); return; }
    this.engine.startLearn(target);
    useStore.getState().setController({ learning: { action: target.action, deck: target.deck, param: target.param } });
  }

  /** Learned bindings go into an editable custom copy of the active profile. */
  private editable(): Profile {
    const cur = this.engine.profile;
    if (cur.source === 'custom') return cur;
    const name = useStore.getState().controller.activeName;
    const copy: Profile = { ...structuredClone(cur), id: `custom-${Date.now().toString(36)}`, name: `${cur.id === 'generic' ? name ?? 'My controller' : cur.name} (custom)`, source: 'custom', match: name ? [name] : cur.match };
    this.custom.unshift(copy);
    return copy;
  }

  addBinding(b: Binding): void {
    const p = this.editable();
    // A control does one thing. Faders/knobs have one source each (two would fight); buttons and jog
    // sensors may legitimately have several (shifted layers, two jog sensors), so those are kept.
    const exclusive = ['absolute', 'msb', 'lsb'].includes(b.mode);
    const pairNo = b.pair;
    p.bindings = p.bindings.filter((x) => bindingKey(x) !== bindingKey(b)
      && !(pairNo !== undefined && x.type === b.type && x.channel === b.channel && x.number === pairNo)
      && !(exclusive && actionKey(x) === actionKey(b)));
    p.bindings.push(b);
    if (b.mode === 'msb' && b.pair !== undefined) p.bindings.push({ ...b, number: b.pair, pair: b.number, mode: 'lsb' });
    this.useProfile(p);
    void this.saveCustom(p);
  }

  removeBinding(target: { action: Binding['action']; deck: Binding['deck']; param?: number }): void {
    const p = this.editable();
    p.bindings = p.bindings.filter((x) => actionKey(x) !== actionKey(target));
    this.useProfile(p);
    void this.saveCustom(p);
  }

  async importMixxxFile(file: File): Promise<Profile> {
    const p = importMixxx(await file.text());
    p.id = `custom-${Date.now().toString(36)}`; p.source = 'custom';
    const name = useStore.getState().controller.activeName;
    if (name && !p.match.some((m) => name.toLowerCase().includes(m.toLowerCase()))) p.match = [...p.match, name];
    this.custom.unshift(p);
    this.useProfile(p);
    await this.saveCustom(p);
    return p;
  }

  async deleteCustom(p: Profile): Promise<void> {
    this.custom = this.custom.filter((x) => x.id !== p.id);
    const id = this.customDocIds.get(p.id);
    if (id) await api.delDoc('controller', id).catch(() => undefined);
    if (this.engine.profile.id === p.id) this.useProfile(this.matchProfile(useStore.getState().controller.activeName ?? '') ?? GENERIC);
  }

  private loaded: Promise<void> | null = null;
  private loadCustom(): Promise<void> {
    if (!this.loaded) this.loaded = (async () => {
      try {
        // newest first; keep one document per profile id (cleans up any duplicates)
        const docs = await api.docs<Profile>('controller');
        const seen = new Set<string>();
        this.custom = [];
        for (const d of docs) {
          if (seen.has(d.data.id)) { void api.delDoc('controller', d.id).catch(() => undefined); continue; }
          seen.add(d.data.id); this.customDocIds.set(d.data.id, d.id); this.custom.push(d.data);
        }
      } catch { this.custom = []; }
    })();
    return this.loaded;
  }

  /** Saves are debounced and serialised, so a burst of learned controls writes one document. */
  private saveTimers = new Map<string, number>();
  private saveChain: Promise<void> = Promise.resolve();
  private saveCustom(p: Profile): Promise<void> {
    const prev = this.saveTimers.get(p.id);
    if (prev) window.clearTimeout(prev);
    return new Promise((resolve) => {
      this.saveTimers.set(p.id, window.setTimeout(() => {
        this.saveTimers.delete(p.id);
        this.saveChain = this.saveChain.then(async () => {
          try {
            const r = await api.saveDoc('controller', p.name, p);
            const old = this.customDocIds.get(p.id);
            this.customDocIds.set(p.id, r.id);
            if (old) await api.delDoc('controller', old);
          } catch { /* offline: kept for this session */ }
        }).then(resolve);
      }, 400));
    });
  }

  /** A virtual controller for automated tests and demos: behaves exactly like a plugged-in device. */
  simulate(name: string): { send: (bytes: number[]) => void; sent: number[][]; ready: Promise<void> } {
    const sent: number[][] = [];
    const fakeOut = { send: (m: number[]) => { sent.push([...m]); } } as unknown as MIDIOutput;
    this.outputs = [fakeOut];
    const p = this.matchProfile(name) ?? GENERIC;
    useStore.getState().setController({ supported: true, activeName: name, inputs: [{ id: 'virtual', name, manufacturer: 'virtual' }], outputs: [{ id: 'virtual-out', name, manufacturer: 'virtual' }] });
    this.useProfile(p, false);
    if (this.loop === null) this.loop = window.setInterval(() => this.pump(), 16);
    // once saved mappings are loaded, prefer the user's own mapping for this device
    const ready = this.loadCustom().then(() => { const best = this.matchProfile(name); if (best && best.id !== this.engine.profile.id) this.useProfile(best, false); });
    return { send: (bytes) => this.engine.handle(bytes, performance.now()), sent, ready };
  }

  exportProfile(): Blob { return new Blob([JSON.stringify(this.engine.profile, null, 1)], { type: 'application/json' }); }
}
