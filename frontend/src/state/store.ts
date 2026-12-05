import { create } from 'zustand';
import { defaultSettings, styleById } from '../brain/styles';
import type { PlannerSettings, Track, TransitionPlan } from '../brain/types';

export type AiMode = 'autopilot' | 'copilot' | 'manual';
export type BottomTab = 'library' | 'downloads' | 'ai' | 'lab' | 'editor' | 'setlist' | 'record' | 'hardware';

export interface DeckUI {
  trackId: number | null; loading: boolean; error: string | null;
  keyLock: boolean; quantize: boolean; pitch: number; pitchRange: number; // pitch = fractional tempo change
  cuePoint: number; hotCues: (number | null)[]; loopBeats: number | null; slip: boolean;
  stems: 'none' | 'loading' | 'ready'; stemMutes: { vocals: boolean; drums: boolean; bass: boolean; other: boolean };
  pfl: boolean;
}

export interface MidiPort { id: string; name: string; manufacturer: string }
export interface MidiLogLine { t: number; text: string; action: string | null }

export interface ControllerState {
  supported: boolean | null; error: string | null;
  inputs: MidiPort[]; outputs: MidiPort[];
  /** input ids that are actively listened to (all connected devices by default) */
  activeName: string | null; profileId: string | null; profileName: string | null;
  ledFeedback: boolean; jogSensitivity: number; vinylMode: boolean; pitchFlip: boolean;
  learning: { action: string; deck: number | null; param?: number } | null;
  log: MidiLogLine[];
  /** controllers another program has open (Windows MIDI is exclusive) */
  busy?: string[];
}

export interface AudioOutState {
  devices: { id: string; label: string }[];
  masterId: string; cueMode: 'off' | 'quad' | 'split' | 'device'; cueDeviceId: string;
  maxChannels: number; sinkSupported: boolean; error: string | null;
}

export interface UpcomingTransition { plan: TransitionPlan; t0: number; pivotTime: number; endTime: number; outDeck: 0 | 1; }

export interface Health { ok: boolean; demucs: boolean; ffmpeg: boolean; }

const deck = (): DeckUI => ({
  trackId: null, loading: false, error: null, keyLock: true, quantize: true, pitch: 0, pitchRange: 0.08, cuePoint: 0,
  hotCues: Array(8).fill(null), loopBeats: null, slip: false, stems: 'none', stemMutes: { vocals: false, drums: false, bass: false, other: false }, pfl: false,
});

const saved = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem(k); return v ? { ...d, ...JSON.parse(v) } : d; } catch { return d; } };

interface Store {
  audioReady: boolean; backend: Health | null; backendError: string | null;
  tracks: Track[]; playlists: { id: number; name: string; track_ids: number[]; folder?: string | null }[];
  decks: [DeckUI, DeckUI];
  tab: BottomTab; fullscreen: boolean;
  ai: {
    running: boolean; mode: AiMode; styleId: string; settings: PlannerSettings; queue: number[]; played: number[]; autoSelect: boolean;
    status: string; upcoming: UpcomingTransition | null; lastDone?: TransitionPlan | null; suggestions: TransitionPlan[]; suggestionDeadline: number | null;
    recommendation: TransitionPlan | null; log: { t: number; msg: string }[];
  };
  rec: { active: boolean; startedAt: number; frames: number; hasTake: boolean };
  editor: { plan: TransitionPlan | null };
  lib: { order: number[]; selected: number | null };
  controller: ControllerState;
  audioOut: AudioOutState;
  setController: (p: Partial<ControllerState>) => void;
  setAudioOut: (p: Partial<AudioOutState>) => void;
  toast: { msg: string; kind: 'info' | 'error' } | null;
  set: (p: Partial<Store>) => void;
  setDeck: (i: 0 | 1, p: Partial<DeckUI>) => void;
  setAi: (p: Partial<Store['ai']>) => void;
  log: (msg: string) => void;
  notify: (msg: string, kind?: 'info' | 'error') => void;
}

export const useStore = create<Store>((set, get) => ({
  audioReady: false, backend: null, backendError: null, tracks: [], playlists: [],
  decks: [deck(), deck()], tab: 'library', fullscreen: false,
  ai: {
    running: false, mode: 'autopilot', styleId: 'club', settings: defaultSettings(styleById('club')), queue: [], played: [], autoSelect: true,
    status: 'AI DJ is off', upcoming: null, suggestions: [], suggestionDeadline: null, recommendation: null, log: [],
  },
  rec: { active: false, startedAt: 0, frames: 0, hasTake: false },
  editor: { plan: null },
  lib: { order: [], selected: null },
  controller: saved('mixr.controller', {
    supported: null, error: null, inputs: [], outputs: [], activeName: null, profileId: null, profileName: null,
    ledFeedback: true, jogSensitivity: 1, vinylMode: true, pitchFlip: false, learning: null, log: [],
  } as ControllerState),
  audioOut: saved('mixr.audioOut', { devices: [], masterId: 'default', cueMode: 'off', cueDeviceId: '', maxChannels: 2, sinkSupported: false, error: null } as AudioOutState),
  setController: (p) => set((s) => {
    const c = { ...s.controller, ...p };
    try { const { ledFeedback, jogSensitivity, vinylMode, pitchFlip, profileId } = c; localStorage.setItem('mixr.controller', JSON.stringify({ ledFeedback, jogSensitivity, vinylMode, pitchFlip, profileId })); } catch { /* storage unavailable */ }
    return { controller: c };
  }),
  setAudioOut: (p) => set((s) => {
    const a = { ...s.audioOut, ...p };
    try { const { masterId, cueMode, cueDeviceId } = a; localStorage.setItem('mixr.audioOut', JSON.stringify({ masterId, cueMode, cueDeviceId })); } catch { /* storage unavailable */ }
    return { audioOut: a };
  }),
  toast: null,
  set: (p) => set(p),
  setDeck: (i, p) => set((s) => { const d = [...s.decks] as [DeckUI, DeckUI]; d[i] = { ...d[i], ...p }; return { decks: d }; }),
  setAi: (p) => set((s) => ({ ai: { ...s.ai, ...p } })),
  log: (msg) => set((s) => ({ ai: { ...s.ai, log: [{ t: Date.now(), msg }, ...s.ai.log].slice(0, 60) } })),
  notify: (msg, kind = 'info') => { set({ toast: { msg, kind } }); setTimeout(() => { if (get().toast?.msg === msg) set({ toast: null }); }, 4200); },
}));

export const trackById = (id: number | null | undefined): Track | undefined => (id == null ? undefined : useStore.getState().tracks.find((t) => t.id === id));
