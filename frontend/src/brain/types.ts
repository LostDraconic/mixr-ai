import type { StripParam } from '../audio/engine';

export interface Section { start: number; end: number; label: string; energy: number; cluster: number; repeats?: number; }

export interface Analysis {
  version: number; duration: number;
  bpm: number | null; bpm_confidence?: number; tempo_stable?: boolean;
  beats: number[]; downbeats: number[]; phrases: number[]; time_signature: number; phrase_offset?: number;
  key: { name: string; note: string; mode: 'major' | 'minor'; camelot: string; confidence: number } | null;
  energy: number; energy_curve: number[]; low_curve?: number[]; vocal_curve: number[]; vocal_source?: string;
  sections: Section[]; intro_end: number; outro_start: number;
  drops: number[]; builds: { start: number; end: number; drop: number }[];
  loudness_lufs?: number; gain_db?: number; peak_db?: number; genre?: string;
  stages_failed?: string[]; user_corrected?: boolean;
}

export interface Track {
  source_url?: string | null;
  license_url?: string | null;
  id: number; title: string; artist: string | null; album?: string | null; genre: string | null; duration: number | null;
  filename: string; status: 'pending' | 'analyzing' | 'ready' | 'partial' | 'failed'; progress: number; stage: string | null; error: string | null;
  analysis: Analysis | null; stems_status: 'none' | 'running' | 'ready' | 'failed'; stems_kind: 'demucs' | 'dsp' | null; stems_progress: number;
  rating: number; cues: number[]; added?: number;
  /** tracks dropped directly on a deck without a backend live only in memory */
  local?: boolean;
}

export type Role = 'out' | 'in';
export type Technique = 'blend' | 'bassSwap' | 'echoOut' | 'buildDrop' | 'quickCut' | 'mashup' | 'loopRoll' | 'creative'
  | 'doubleDrop' | 'fakeOut' | 'tease' | 'tempoBridge' | 'wordplay' | 'fade';
export type MixLength = 'quick' | 'balanced' | 'full' | 'adaptive';
export type WordplayMode = 'off' | 'natural' | 'creative' | 'wild';

/** One transcribed word with its time in the track (seconds) and recogniser confidence 0..1. */
export interface Word { w: string; start: number; end: number; p: number; }
export interface Lyrics { words: Word[]; model: string; source: 'vocals' | 'mix'; language?: string; edited?: boolean; }
export type LaneParam = StripParam | 'stemVocal' | 'stemInst';
export type LaneKey = `${Role}.${LaneParam}` | 'xfade' | 'riser';
export interface LanePt { beat: number; v: number; curve?: 'lin' | 'step' | 'ease'; }

export type PlanEvent =
  | { beat: number; role: Role; kind: 'play'; pos: number }
  | { beat: number; role: Role; kind: 'stop' }
  | { beat: number; role: Role; kind: 'loop'; start: number; beats: number }
  | { beat: number; role: Role; kind: 'loopOff' }
  | { beat: number; role: Role; kind: 'spin'; spin: 'backspin' | 'brake'; beats: number };

/**
 * Plans are expressed in beats of a master clock. Out plays at master/outBpm and In at master/inBpm,
 * so both advance one beat per master beat: they stay phase-locked through any tempo ramp.
 * When In is not tempo-locked (hard cuts at very different tempi) the master jumps to inBpm at entry.
 */
export interface TempoMap { start: number; end: number; rampFrom: number; rampTo: number; }

export interface ScoreBreakdown {
  tempo: number; harmonic: number; energy: number; phrase: number; vocal: number; genre: number; window: number; direction: number; preference: number;
  /** protected-moment respect: 1 = ruins nothing / lets a moment finish */
  timing?: number;
  /** has the outgoing song had its best parts (mix-length preference) */
  playtime?: number;
  /** lyrical connection quality (wordplay plans only) */
  wordplay?: number;
}

export interface TransitionPlan {
  id: string;
  technique: Technique;
  /** for 'creative', the combination actually used */
  variant?: string;
  name: string;
  summary: string;
  reasons: string[];
  score: number;
  breakdown: ScoreBreakdown;
  outId: number; inId: number;
  outBpm: number; inBpm: number;
  /** Out source position (s) at beat 0 */
  outStart: number;
  /** In source position (s) where it starts playing, at beat `entryBeat` */
  inStart: number;
  entryBeat: number;
  /** the musical moment the transition is built around (the swap, cut or drop), beats */
  pivotBeat: number;
  lengthBeats: number;
  beatsPerBar: number;
  tempo: TempoMap;
  lanes: Partial<Record<LaneKey, LanePt[]>>;
  events: PlanEvent[];
  echoBeats: number;
  needsStems: Role[];
  creativity: number;
  /** ordered human-readable steps derived from the plan's actual events and automation */
  steps?: string[];
  /** wordplay link, when the plan is built on one */
  link?: { kind: string; outWords: Word[]; inWords: Word[]; confidence: number; text: string };
  /** set when the plan ignores a protected moment on purpose */
  exception?: string;
}

export interface StyleProfile {
  id: string; name: string; blurb: string;
  weights: Record<Exclude<Technique, 'fade'>, number>;
  bars: number;            // preferred blend length
  maxStretch: number;      // largest tempo change we will lock (fraction)
  fx: number;              // 0..1 automatic effects amount
  creativity: number;      // 0..1
  energy: number;          // -1 wind down .. +1 push
  harmonic: number;        // 0..1 how strongly harmony matters
  vocalAvoid: number;      // 0..1
  dropPriority: number;    // 0..1
  genreMix: number;        // 0..1 tolerance for genre changes
}

export interface PlannerSettings {
  creativity: number; intensity: number; durationBars: number | null; energyDirection: number; harmonic: number; vocalAvoid: number;
  autoTempo: boolean; autoFx: boolean; autoEq: boolean; dropPriority: number; creativeOverlap: boolean;
  allowed?: Technique[];
  mixLength?: MixLength;
  wordplay?: WordplayMode;
}
