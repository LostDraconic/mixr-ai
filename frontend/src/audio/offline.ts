/**
 * Offline rendering through the exact same engine (OfflineAudioContext): transition previews and
 * full-set exports. A set is rendered segment by segment so memory stays bounded for long mixes.
 */
import { beatToSec } from '../brain/music';
import type { Track, TransitionPlan } from '../brain/types';
import { MixEngine, SAMPLE_RATE, DeckId } from './engine';
import { schedulePlan } from './executor';
import { Decoded, loadStem, loadTrackAudio, STEM_NAMES } from './loader';

export interface Rendered { left: Float32Array; right: Float32Array; sampleRate: number; markers: { t: number; label: string }[]; }

async function newEngine(seconds: number): Promise<{ ctx: OfflineAudioContext; engine: MixEngine }> {
  const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: Math.ceil(seconds * SAMPLE_RATE), sampleRate: SAMPLE_RATE });
  const engine = new MixEngine(ctx);
  await engine.init();
  engine.globals.master.set(0.8);
  return { ctx, engine };
}

/** Load a deck with only the source window [from, to) seconds; positions are then relative to `from`. */
async function loadDeck(engine: MixEngine, deck: DeckId, track: Track, audio: Decoded, withStems: boolean, from = 0, to = Infinity): Promise<void> {
  const st = engine.strips[deck];
  const a = Math.max(0, Math.floor(from * SAMPLE_RATE)); const b = Math.min(audio.left.length, Math.ceil(to * SAMPLE_RATE));
  await st.load(audio.left.subarray(a, b), audio.right.subarray(a, b));
  const l = track.analysis?.loudness_lufs;
  st.controls.trim.set(l == null || l < -60 ? 0 : Math.max(-12, Math.min(6, -14 - l)));
  if (withStems) {
    const stems = await Promise.all(STEM_NAMES.map((n) => loadStem(track, n)));
    await Promise.all(stems.map((s, i) => st.loadStem(i + 1, s.left.subarray(a, b), s.right.subarray(a, b))));
  }
}

/** Shift a plan's source positions so they refer to sliced deck buffers. */
function rebase(plan: TransitionPlan, outOff: number, inOff: number): TransitionPlan {
  return {
    ...plan, outStart: plan.outStart - outOff, inStart: plan.inStart - inOff,
    events: plan.events.map((e) => (e.kind === 'play' ? { ...e, pos: e.pos - (e.role === 'out' ? outOff : inOff) } : e.kind === 'loop' ? { ...e, start: e.start - (e.role === 'out' ? outOff : inOff) } : e)),
  };
}

async function release(engine: MixEngine): Promise<void> {
  for (const s of engine.strips) s.send({ type: 'unload' });
}

/** Render pre-roll + transition + post-roll so the preview is heard in musical context. */
export async function renderTransition(plan: TransitionPlan, out: Track, inn: Track, preBars = 4, postBars = 4): Promise<Rendered> {
  const [ao, ai] = await Promise.all([loadTrackAudio(out), loadTrackAudio(inn)]);
  const pre = (preBars * plan.beatsPerBar * 60) / plan.tempo.start;
  const outPreStart = Math.max(0, plan.outStart - pre);
  const preSec = plan.outStart - outPreStart;
  const transSec = beatToSec(plan.tempo, plan.lengthBeats);
  const post = (postBars * plan.beatsPerBar * 60) / plan.tempo.end;
  const total = preSec + transSec + post + 0.1;
  const { ctx, engine } = await newEngine(total);
  // Only the audio this render can reach is sent to the worklets (decks never run faster than 1.6x here).
  const outFrom = Math.max(0, outPreStart - 1); const outTo = outPreStart + total * 1.6 + 1;
  const inFrom = Math.max(0, plan.inStart - 1); const inTo = plan.inStart + total * 1.6 + 1;
  await loadDeck(engine, 0, out, ao, plan.needsStems.includes('out'), outFrom, outTo);
  await loadDeck(engine, 1, inn, ai, plan.needsStems.includes('in'), inFrom, inTo);
  const local = rebase(plan, outFrom, inFrom);
  engine.globals.xfade.set(0);
  const st0 = engine.strips[0];
  st0.event({ type: 'play', frame: 0, pos: (outPreStart - outFrom) * SAMPLE_RATE, tempo: plan.tempo.start / plan.outBpm });
  const sp = schedulePlan(engine, local, 0, preSec);
  // offline rendering outruns message delivery: make sure both decks hold every event first
  await Promise.all(engine.strips.map((s) => s.sync()));
  const buf = await ctx.startRendering();
  await release(engine);
  return {
    left: buf.getChannelData(0), right: buf.getChannelData(1), sampleRate: SAMPLE_RATE,
    markers: [{ t: preSec, label: 'start' }, { t: sp.pivotTime, label: 'pivot' }, { t: sp.entryTime, label: 'entry' }, { t: sp.endTime, label: 'end' }],
  };
}

export interface SetStep { track: Track; plan: TransitionPlan | null; /** plan into the NEXT track */ }

/**
 * Render a whole planned set. Segment k starts at the beginning of plan k-1 (or the top of the first
 * track) and ends at the start of plan k; overlapping 30 ms at each seam is crossfaded. At every seam
 * only one deck is playing with a neutral strip, so restarting the engine there is inaudible.
 */
export async function renderSet(steps: SetStep[], onChunk: (l: Float32Array, r: Float32Array) => void, onProgress: (f: number, label: string) => void, signal?: AbortSignal): Promise<void> {
  const XF = Math.round(0.03 * SAMPLE_RATE);
  let tail: { l: Float32Array; r: Float32Array } | null = null;
  // state carried across seams: where the current track is and at what tempo it is playing
  let curPos = steps[0].track.analysis?.downbeats?.[0] ?? 0;
  let curRatio = 1;
  for (let k = 0; k < steps.length; k++) {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const step = steps[k];
    const prevPlan = k > 0 ? steps[k - 1].plan : null;
    const plan = step.plan;
    onProgress(k / steps.length, `Rendering ${step.track.title}`);
    const audio = await loadTrackAudio(step.track);
    const segStart = curPos; // source position of this track at segment start
    let segLen: number;
    let nextAudio: Decoded | null = null;
    if (plan) {
      const nextTrack = steps[k + 1].track;
      nextAudio = await loadTrackAudio(nextTrack);
      // play solo until plan.outStart at curRatio, then the full transition
      segLen = (plan.outStart - segStart) / curRatio + beatToSec(plan.tempo, plan.lengthBeats);
    } else {
      segLen = (audio.duration - segStart) / curRatio + 1;
    }
    const { ctx, engine } = await newEngine(segLen + XF / SAMPLE_RATE + 0.05);
    await loadDeck(engine, 0, step.track, audio, !!plan?.needsStems.includes('out'));
    engine.globals.xfade.set(0);
    engine.strips[0].event({ type: 'play', frame: 0, pos: segStart * SAMPLE_RATE, tempo: curRatio });
    if (plan && nextAudio) {
      await loadDeck(engine, 1, steps[k + 1].track, nextAudio, plan.needsStems.includes('in'));
      // Out must be at master/outBpm when the plan starts; the planner used curRatio for this.
      schedulePlan(engine, plan, 0, (plan.outStart - segStart) / curRatio);
    }
    void prevPlan;
    await Promise.all(engine.strips.map((s) => s.sync()));
    const buf = await ctx.startRendering();
    await release(engine);
    let l = buf.getChannelData(0); let r = buf.getChannelData(1);
    const useLen = Math.round(segLen * SAMPLE_RATE);
    if (tail) {
      for (let i = 0; i < XF && i < l.length; i++) { const g = i / XF; l[i] = l[i] * g + tail.l[i] * (1 - g); r[i] = r[i] * g + tail.r[i] * (1 - g); }
    }
    const isLast = k === steps.length - 1;
    const emitEnd = isLast ? l.length : useLen;
    onChunk(l.slice(0, emitEnd), r.slice(0, emitEnd));
    tail = isLast ? null : { l: l.slice(useLen, useLen + XF), r: r.slice(useLen, useLen + XF) };
    if (plan) {
      // next segment begins with the incoming track where the transition left it
      curPos = plan.inStart + ((plan.lengthBeats - plan.entryBeat) * 60) / plan.inBpm;
      curRatio = plan.tempo.end / plan.inBpm;
    }
  }
  onProgress(1, 'Done');
}

export function toAudioBuffer(ctx: BaseAudioContext, r: Rendered): AudioBuffer {
  const b = ctx.createBuffer(2, r.left.length, r.sampleRate);
  b.copyToChannel(r.left as Float32Array<ArrayBuffer>, 0); b.copyToChannel(r.right as Float32Array<ArrayBuffer>, 1);
  return b;
}
