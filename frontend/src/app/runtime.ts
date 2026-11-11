/**
 * Runtime singletons: the live AudioContext + MixEngine, the two deck controllers, the AI director
 * and the session recorder. React reads from here; it never owns audio state.
 */
import { api } from '../api';
import { floorIndex, localBpm, nearestIndex, tempoMatch } from '../brain/music';
import type { Track } from '../brain/types';
import { DeckId, MixEngine, SAMPLE_RATE } from '../audio/engine';
import { Decoded, loadStem, loadTrackAudio, setDecodeContext, STEM_NAMES } from '../audio/loader';
import { mp3Encoder, wavEncoder, download } from '../audio/exporters';
import { trackById, useStore } from '../state/store';
import { Director } from './director';
import { AudioRouting } from './audioRouting';
import { MidiManager } from '../midi/manager';

/** Loudness normalisation to -14 LUFS (headroom for blends; the limiter only catches peaks). */
export function autoGainDb(t: Track): number {
  const l = t.analysis?.loudness_lufs;
  return l == null || l < -60 ? 0 : Math.max(-12, Math.min(6, -14 - l));
}

export class DeckController {
  track: Track | null = null;
  audio: Decoded | null = null;
  private loadToken = 0;
  private rollFrom: { pos: number; time: number } | null = null;
  constructor(public id: DeckId, private rt: Runtime) {}

  get strip() { return this.rt.engine.strips[this.id]; }
  get ui() { return useStore.getState().decks[this.id]; }
  private nowFrame(lead = 0.02) { return Math.round((this.rt.ctx.currentTime + lead) * SAMPLE_RATE); }
  position(): number { return this.strip.position(this.rt.ctx.currentTime, SAMPLE_RATE); }
  isPlaying(): boolean { return this.strip.status.playing; }
  /** Effective BPM right now (native local tempo x current tempo ratio). */
  bpm(): number | null {
    const a = this.track?.analysis; if (!a?.bpm) return null;
    return localBpm(a, this.position()) * this.strip.status.tempo;
  }

  async load(track: Track, opts: { stems?: boolean; silent?: boolean } = {}): Promise<void> {
    const token = ++this.loadToken;
    const st = useStore.getState();
    st.setDeck(this.id, { loading: true, error: null, trackId: track.id, loopBeats: null, stems: 'none' });
    try {
      this.strip.event({ type: 'stop', frame: this.nowFrame(0) });
      const audio = await loadTrackAudio(track);
      if (token !== this.loadToken) return;
      await this.strip.load(audio.left, audio.right);
      this.track = track; this.audio = audio;
      this.strip.controls.trim.set(autoGainDb(track));
      this.strip.send({ type: 'keyLock', on: this.ui.keyLock });
      const cue = track.analysis?.downbeats?.[0] ?? 0;
      const hot = Array(8).fill(null).map((_, i) => track.cues?.[i] ?? null);
      this.strip.event({ type: 'seek', frame: this.nowFrame(0), pos: cue * SAMPLE_RATE });
      st.setDeck(this.id, { loading: false, cuePoint: cue, hotCues: hot, pitch: 0 });
      if (opts.stems || track.stems_status === 'ready') await this.loadStems().catch(() => undefined);
    } catch (e) {
      st.setDeck(this.id, { loading: false, error: String(e) });
      if (!opts.silent) st.notify(`Could not load ${track.title}: ${e}`, 'error');
      throw e;
    }
  }

  async loadStems(): Promise<boolean> {
    const t = this.track; if (!t) return false;
    const fresh = trackById(t.id) ?? t;
    if (fresh.stems_status !== 'ready') return false;
    useStore.getState().setDeck(this.id, { stems: 'loading' });
    const stems = await Promise.all(STEM_NAMES.map((n) => loadStem(fresh, n)));
    await Promise.all(stems.map((s, i) => this.strip.loadStem(i + 1, s.left, s.right)));
    useStore.getState().setDeck(this.id, { stems: 'ready' });
    return true;
  }

  /** Manual stem mutes (live mashups). All unmuted -> back to the original mix. */
  applyStemMutes(m: DeckUIStemMutes): void {
    const any = m.vocals || m.drums || m.bass || m.other;
    const gains = any ? [0, m.vocals ? 0 : 1, m.drums ? 0 : 1, m.bass ? 0 : 1, m.other ? 0 : 1] : [1, 0, 0, 0, 0];
    this.strip.event({ type: 'stems', frame: this.nowFrame(0.005), gains, rampFrames: 512 });
    useStore.getState().setDeck(this.id, { stemMutes: m });
  }

  play(): void {
    if (!this.track) return;
    this.rt.resume();
    this.strip.event({ type: 'play', frame: this.nowFrame() });
  }
  pause(): void { this.strip.event({ type: 'stop', frame: this.nowFrame(0.005) }); }
  toggle(): void { this.isPlaying() ? this.pause() : this.play(); }

  /** CDJ-style cue: playing -> return to cue and stop; stopped -> set cue here (snapped to beat when quantize is on). */
  cue(): void {
    if (!this.track) return;
    if (this.isPlaying()) {
      this.strip.event({ type: 'stop', frame: this.nowFrame(0.002) });
      this.strip.event({ type: 'seek', frame: this.nowFrame(0.004), pos: this.ui.cuePoint * SAMPLE_RATE });
    } else {
      const p = this.snap(this.position());
      useStore.getState().setDeck(this.id, { cuePoint: p });
      this.seek(p);
    }
  }

  seek(sec: number): void { this.strip.event({ type: 'seek', frame: this.nowFrame(0.005), pos: Math.max(0, sec) * SAMPLE_RATE }); }
  seekBy(sec: number): void { if (this.audio) this.seek(Math.min(this.audio.duration - 0.05, this.position() + sec)); }

  /** Hardware CUE button (CDJ behaviour): playing -> back to cue and stop; stopped on the cue point ->
   *  play while held (preview); stopped elsewhere -> set a new cue point here. */
  private previewing = false;
  cueDown(): void {
    if (!this.track) return;
    if (this.isPlaying()) { this.cue(); return; }
    const here = this.position();
    if (Math.abs(here - this.ui.cuePoint) < 0.05) { this.previewing = true; this.play(); return; }
    this.cue();
  }
  cueUp(): void {
    if (!this.previewing) return;
    this.previewing = false;
    this.strip.event({ type: 'stop', frame: this.nowFrame(0.002) });
    this.strip.event({ type: 'seek', frame: this.nowFrame(0.004), pos: this.ui.cuePoint * SAMPLE_RATE });
  }

  togglePfl(on?: boolean): void {
    const next = on ?? !this.ui.pfl;
    this.rt.engine.setPfl(this.id, next);
    useStore.getState().setDeck(this.id, { pfl: next });
  }

  snap(t: number): number {
    const a = this.track?.analysis;
    if (!this.ui.quantize || !a?.beats?.length) return t;
    return a.beats[nearestIndex(a.beats, t)];
  }

  setPitch(frac: number): void {
    useStore.getState().setDeck(this.id, { pitch: frac });
    this.strip.send({ type: 'tempo', ratio: 1 + frac });
  }
  setKeyLock(on: boolean): void { this.strip.send({ type: 'keyLock', on }); useStore.getState().setDeck(this.id, { keyLock: on }); }

  /** Tempo + bar-phase sync to the other deck. Aligns downbeats, not just beats. */
  sync(): void {
    const other = this.rt.decks[this.id === 0 ? 1 : 0];
    const a = this.track?.analysis; const b = other.track?.analysis;
    if (!a?.bpm || !b?.bpm || !other.track) { useStore.getState().notify('Sync needs both decks loaded with a beat grid', 'error'); return; }
    const otherBpm = other.bpm()!;
    const myNative = localBpm(a, this.position());
    const { mult } = tempoMatch(otherBpm, myNative);
    const ratio = otherBpm / (myNative * mult);
    this.setPitch(ratio - 1);
    if (!other.isPlaying()) return;
    // phase: where will each deck be, in bars, at a time slightly in the future?
    const lead = 0.12;
    const fut = this.rt.ctx.currentTime + lead;
    const oPos = other.strip.position(fut, SAMPLE_RATE);
    const barPhase = (an: typeof a, t: number) => {
      const d = an.downbeats; const i = Math.max(0, floorIndex(d, t));
      const len = (d[i + 1] ?? d[i] + (an.time_signature * 60) / an.bpm!) - d[i];
      return { i, frac: (t - d[i]) / len, len };
    };
    const op = barPhase(b, oPos);
    const myPos = this.isPlaying() ? this.strip.position(fut, SAMPLE_RATE) : this.position();
    const mp = barPhase(a, myPos);
    let target = a.downbeats[mp.i] + op.frac * mp.len;
    if (target - myPos > mp.len / 2) target -= mp.len;
    if (myPos - target > mp.len / 2) target += mp.len;
    const frame = Math.round(fut * SAMPLE_RATE);
    if (this.isPlaying()) this.strip.event({ type: 'seek', frame, pos: target * SAMPLE_RATE });
    else this.strip.event({ type: 'play', frame, pos: target * SAMPLE_RATE, tempo: ratio });
  }

  /** Beat-quantised loop from the current position. */
  loop(beats: number): void {
    const a = this.track?.analysis;
    const bpm = a?.bpm ? localBpm(a, this.position()) : 120;
    const len = (beats * 60) / bpm;
    let start = this.position();
    if (a?.beats?.length) { start = a.beats[Math.max(0, floorIndex(a.beats, start))]; }
    const pos = this.position();
    if (pos - start >= len) start += Math.floor((pos - start) / len) * len;
    this.strip.event({ type: 'loopOn', frame: this.nowFrame(0.003), start: start * SAMPLE_RATE, length: Math.round(len * SAMPLE_RATE) });
    useStore.getState().setDeck(this.id, { loopBeats: beats });
  }
  loopOff(): void { this.strip.event({ type: 'loopOff', frame: this.nowFrame(0.003) }); useStore.getState().setDeck(this.id, { loopBeats: null }); }
  loopResize(f: number): void { const b = this.ui.loopBeats; if (b) this.loop(Math.min(32, Math.max(0.125, b * f))); }

  /** Momentary loop roll; on release the track resumes where it would have been (slip). */
  rollStart(beats: number): void { this.rollFrom = { pos: this.position(), time: this.rt.ctx.currentTime }; this.loop(beats); }
  rollEnd(): void {
    if (!this.rollFrom) return;
    const elapsed = this.rt.ctx.currentTime - this.rollFrom.time;
    const resume = this.rollFrom.pos + elapsed * this.strip.status.tempo + 0.003;
    this.strip.event({ type: 'loopOff', frame: this.nowFrame(0.003) });
    this.strip.event({ type: 'seek', frame: this.nowFrame(0.003), pos: resume * SAMPLE_RATE });
    useStore.getState().setDeck(this.id, { loopBeats: null });
    this.rollFrom = null;
  }

  hotCue(i: number, del = false): void {
    if (!this.track) return;
    const cues = [...this.ui.hotCues];
    if (del) cues[i] = null;
    else if (cues[i] == null) cues[i] = this.snap(this.position());
    else { const t = cues[i]!; if (this.isPlaying()) this.seek(t); else { this.seek(t); useStore.getState().setDeck(this.id, { cuePoint: t }); } return; }
    useStore.getState().setDeck(this.id, { hotCues: cues });
    if (!this.track.local) api.patch(this.track.id, { cues: cues.map((c) => c ?? -1) as unknown as number[] }).catch(() => undefined);
  }

  scratchBegin(): void { this.strip.send({ type: 'scratchBegin' }); }
  scratchMove(rate: number): void { this.strip.send({ type: 'scratchMove', rate }); }
  scratchEnd(): void { this.strip.send({ type: 'scratchEnd' }); }
  nudge(amount: number): void { this.strip.send({ type: 'nudge', amount }); }
  backspin(): void { this.strip.event({ type: 'spin', frame: this.nowFrame(0.003), durFrames: Math.round(0.9 * SAMPLE_RATE), kind: 'backspin', stopAfter: true }); }
  brake(): void { this.strip.event({ type: 'spin', frame: this.nowFrame(0.003), durFrames: Math.round(1.4 * SAMPLE_RATE), kind: 'brake', stopAfter: true }); }
}
type DeckUIStemMutes = { vocals: boolean; drums: boolean; bass: boolean; other: boolean };

/** Records the master output (post-limiter) as 16-bit PCM chunks; exports WAV or MP3. */
export class SessionRecorder {
  private chunks: Int16Array[] = [];
  frames = 0;
  constructor(private rt: Runtime) {
    rt.engine.recorder.port.onmessage = (e) => {
      if (e.data.type !== 'chunk') return;
      const l: Float32Array = e.data.left; const r: Float32Array = e.data.right;
      const out = new Int16Array(l.length * 2);
      for (let i = 0; i < l.length; i++) { out[2 * i] = Math.max(-32768, Math.min(32767, Math.round(l[i] * 32767))); out[2 * i + 1] = Math.max(-32768, Math.min(32767, Math.round(r[i] * 32767))); }
      this.chunks.push(out); this.frames += l.length;
      useStore.setState((s) => ({ rec: { ...s.rec, frames: this.frames } }));
    };
  }
  start(): void {
    this.chunks = []; this.frames = 0;
    this.rt.resume();
    this.rt.engine.recorder.port.postMessage({ type: 'start' });
    useStore.setState({ rec: { active: true, startedAt: Date.now(), frames: 0, hasTake: false } });
  }
  stop(): void {
    this.rt.engine.recorder.port.postMessage({ type: 'stop' });
    useStore.setState((s) => ({ rec: { ...s.rec, active: false, hasTake: true } }));
  }
  export(kind: 'wav' | 'mp3'): void {
    const enc = kind === 'wav' ? wavEncoder(SAMPLE_RATE, 16) : mp3Encoder(SAMPLE_RATE, 320);
    for (const c of this.chunks) {
      const n = c.length / 2; const l = new Float32Array(n); const r = new Float32Array(n);
      for (let i = 0; i < n; i++) { l[i] = c[2 * i] / 32768; r[i] = c[2 * i + 1] / 32768; }
      enc.push(l, r);
    }
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    download(enc.finish(), `MIXR-session-${stamp}.${kind}`);
  }
}

export class Runtime {
  ctx!: AudioContext;
  engine!: MixEngine;
  decks!: [DeckController, DeckController];
  director!: Director;
  recorder!: SessionRecorder;
  audio: AudioRouting | null = null;
  midi: MidiManager | null = null;
  private started: Promise<void> | null = null;

  /** Controllers are detected at launch (before audio starts); their messages wait for the engine. */
  initMidi(): void {
    if (this.midi) return;
    this.midi = new MidiManager(this);
    void this.midi.init();
  }

  start(): Promise<void> {
    if (!this.started) this.started = (async () => {
      const ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
      const engine = new MixEngine(ctx);
      await engine.init();
      // publish only fully-built objects: the UI polls these every frame
      this.ctx = ctx;
      this.engine = engine;
      setDecodeContext(this.ctx);
      this.decks = [new DeckController(0, this), new DeckController(1, this)];
      this.engine.globals.xfade.set(0.5);
      this.director = new Director(this);
      this.recorder = new SessionRecorder(this);
      for (const d of this.decks) d.strip.onEnded = () => this.director.onDeckEnded(d.id);
      await this.ctx.resume();
      this.audio = new AudioRouting(this);
      await this.audio.init().catch((e) => useStore.getState().setAudioOut({ error: String(e) }));
      const name = useStore.getState().controller.activeName;
      if (name && useStore.getState().audioOut.masterId === 'default') void this.audio.autoSelectFor(name);
      useStore.getState().set({ audioReady: true });
    })();
    return this.started;
  }
  resume(): void { if (this.ctx?.state !== 'running') void this.ctx?.resume(); }
}

export const rt = new Runtime();
(window as unknown as { mixr: Runtime }).mixr = rt;

// Hooks for the automated browser tests (tests-e2e): drive the real planner and offline renderer.
void Promise.all([import('../brain/planner'), import('../brain/styles'), import('../audio/offline'), import('./setPlan'), import('../audio/loader'), import('../midi/engine'), import('../midi/profiles.json'), import('../audio/engine'), import('../audio/quality'), import('../brain/moments'), import('../brain/wordplay'), import('../audio/exporters')]).then(([planner, styles, offline, setPlan, loader, midiEngine, profiles, audioEngine, quality, moments, wordplay, exporters]) => {
  (window as unknown as { mixrTest: unknown }).mixrTest = { planner, styles, offline, setPlan, loader, midiEngine, profiles: profiles.default, audioEngine, store: useStore, quality, moments, wordplay, exporters };
});
