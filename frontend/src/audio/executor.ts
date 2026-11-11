/**
 * Turns a TransitionPlan into sample-accurate audio: deck events become worklet events at exact
 * context frames, lanes become AudioParam automation. Identical for live playback and offline renders.
 */
import { beatToSec, bpmAtBeat } from '../brain/music';
import type { LaneKey, LanePt, Role, TransitionPlan } from '../brain/types';
import type { DeckEvent } from './core/deckCore';
import type { AutoPt, DeckId, MixEngine, StripParam } from './engine';

export interface ScheduledPlan {
  plan: TransitionPlan;
  t0: number;          // context time of beat 0
  outDeck: DeckId;
  inDeck: DeckId;
  endTime: number;
  pivotTime: number;
  entryTime: number;
  timeOf: (beat: number) => number;
}

const STEM_GAINS = (vocal: number, inst: number) => [0, vocal, inst, inst, inst];

/** Convert stem lanes (vocal / instrumental) into deck-worklet gain ramps. */
function stemEvents(vPts: LanePt[] | undefined, iPts: LanePt[] | undefined, timeOf: (b: number) => number, sr: number): DeckEvent[] {
  if (!vPts && !iPts) return [];
  const v = vPts ?? [{ beat: 0, v: 1 }]; const i = iPts ?? [{ beat: 0, v: 1 }];
  const evalAt = (pts: LanePt[], b: number) => {
    if (b <= pts[0].beat) return pts[0].v;
    for (let k = 1; k < pts.length; k++) if (b < pts[k].beat) {
      const a = pts[k - 1]; const c = pts[k]; const x = (b - a.beat) / (c.beat - a.beat);
      if (c.curve === 'step') return a.v;
      return a.v + (c.v - a.v) * (c.curve === 'ease' ? x * x * (3 - 2 * x) : x);
    }
    return pts[pts.length - 1].v;
  };
  const beats = new Set<number>();
  for (const p of [...v, ...i]) beats.add(p.beat);
  const first = Math.min(...beats); const last = Math.max(...beats);
  for (let b = first; b <= last; b += 0.25) beats.add(Math.round(b * 4) / 4);
  const sorted = [...beats].sort((x, y) => x - y);
  const out: DeckEvent[] = [];
  // switch from the full mix to stems at the start (stems sum to the mix, so this is seamless)
  out.push({ type: 'stems', frame: Math.round(timeOf(first) * sr), gains: STEM_GAINS(evalAt(v, first), evalAt(i, first)), rampFrames: 256 });
  for (let k = 1; k < sorted.length; k++) {
    const b0 = sorted[k - 1]; const b1 = sorted[k];
    const f0 = Math.round(timeOf(b0) * sr); const f1 = Math.round(timeOf(b1) * sr);
    const isStep = [...v, ...i].some((p) => p.beat === b1 && p.curve === 'step');
    const g = STEM_GAINS(evalAt(v, b1), evalAt(i, b1));
    out.push(isStep ? { type: 'stems', frame: f1 - 128, gains: g, rampFrames: 128 } : { type: 'stems', frame: f0, gains: g, rampFrames: Math.max(1, f1 - f0) });
  }
  // when the lane ends fully open, go back to the original mix
  if (evalAt(v, last) >= 0.99 && evalAt(i, last) >= 0.99) out.push({ type: 'stems', frame: Math.round(timeOf(last) * sr) + 1, gains: [1, 0, 0, 0, 0], rampFrames: 512 });
  return out;
}

/**
 * Schedule a plan. `t0` is the context time at which the outgoing deck reaches plan.outStart.
 * The caller guarantees Out is playing at master/outBpm at t0 (or schedules it with startOut).
 */
export function schedulePlan(engine: MixEngine, plan: TransitionPlan, outDeck: DeckId, t0: number, opts: { startOut?: boolean } = {}): ScheduledPlan {
  const sr = engine.sr;
  const inDeck: DeckId = outDeck === 0 ? 1 : 0;
  const deckOf = (r: Role): DeckId => (r === 'out' ? outDeck : inDeck);
  const timeOf = (b: number) => t0 + beatToSec(plan.tempo, b);
  const frameOf = (b: number) => Math.round(timeOf(b) * sr);
  const tm = plan.tempo;
  const outStrip = engine.strips[outDeck]; const inStrip = engine.strips[inDeck];

  if (opts.startOut) outStrip.event({ type: 'play', frame: frameOf(0), pos: plan.outStart * sr, tempo: tm.start / plan.outBpm });

  // tempo: both decks follow the master tempo map, so their beats advance together
  // the LAST play of the incoming deck (a tease plays it twice): its ramp must follow that play
  const inPlay = [...plan.events].reverse().find((e) => e.role === 'in' && e.kind === 'play');
  const entry = inPlay?.beat ?? plan.entryBeat;
  if (tm.rampTo > tm.rampFrom) {
    const rampFrames = frameOf(tm.rampTo) - frameOf(tm.rampFrom);
    outStrip.event({ type: 'tempo', frame: frameOf(tm.rampFrom), ratio: tm.end / plan.outBpm, rampFrames });
    // In's ramp must start after its play event (play carries the starting tempo and would cancel a ramp
    // scheduled on the same frame). Starting one frame late with one frame less keeps the same end point.
    if (entry < tm.rampTo) {
      const from = Math.max(frameOf(tm.rampFrom), frameOf(entry) + 1);
      const ratioAtFrom = from === frameOf(tm.rampFrom) ? tm.start / plan.inBpm : bpmAtBeat(tm, entry) / plan.inBpm;
      void ratioAtFrom;
      inStrip.event({ type: 'tempo', frame: from, ratio: tm.end / plan.inBpm, rampFrames: Math.max(1, frameOf(tm.rampTo) - from) });
    }
  } else {
    outStrip.event({ type: 'tempo', frame: frameOf(tm.rampFrom), ratio: tm.end / plan.outBpm });
  }

  for (const ev of plan.events) {
    const strip = engine.strips[deckOf(ev.role)];
    const frame = frameOf(ev.beat);
    const bpmHere = bpmAtBeat(tm, ev.beat);
    const native = ev.role === 'out' ? plan.outBpm : plan.inBpm;
    switch (ev.kind) {
      case 'play': strip.event({ type: 'play', frame, pos: ev.pos * sr, tempo: bpmHere / native }); break;
      case 'stop': strip.event({ type: 'stop', frame }); break;
      case 'loop': strip.event({ type: 'loopOn', frame, start: ev.start * sr, length: Math.round(((ev.beats * 60) / native) * sr) }); break;
      case 'loopOff': strip.event({ type: 'loopOff', frame }); break;
      case 'spin': strip.event({ type: 'spin', frame, durFrames: Math.round(((ev.beats * 60) / bpmHere) * sr), kind: ev.spin, stopAfter: true }); break;
    }
  }

  // lanes
  const toAuto = (pts: LanePt[]): AutoPt[] => pts.map((p) => ({ t: timeOf(p.beat), v: p.v, curve: p.curve }));
  for (const [key, pts] of Object.entries(plan.lanes) as [LaneKey, LanePt[]][]) {
    if (!pts?.length) continue;
    if (key === 'xfade') {
      engine.globals.xfade.schedule(toAuto(pts.map((p) => ({ ...p, v: outDeck === 0 ? p.v : 1 - p.v }))));
      continue;
    }
    if (key === 'riser') { engine.globals.riser.schedule(toAuto(pts)); continue; }
    const [role, param] = key.split('.') as [Role, string];
    if (param === 'stemVocal' || param === 'stemInst') continue;
    engine.strips[deckOf(role)].controls[param as StripParam].schedule(toAuto(pts));
  }
  for (const role of ['out', 'in'] as Role[]) {
    const evs = stemEvents(plan.lanes[`${role}.stemVocal`], plan.lanes[`${role}.stemInst`], timeOf, sr);
    for (const e of evs) engine.strips[deckOf(role)].event(e);
  }

  // tempo-synced echo time, set at the start of the plan from the master tempo at the pivot
  const echoSec = (plan.echoBeats * 60) / bpmAtBeat(tm, plan.pivotBeat);
  engine.setEchoTimeAt(outDeck, echoSec, Math.max(engine.ctx.currentTime, t0));

  const endTime = timeOf(plan.lengthBeats);
  return { plan, t0, outDeck, inDeck, endTime, pivotTime: timeOf(plan.pivotBeat), entryTime: timeOf(entry), timeOf };
}

/** Restore the outgoing strip to neutral after its tails have decayed and leave In at unity. */
export function finishPlan(engine: MixEngine, sp: ScheduledPlan): void {
  const at = Math.max(engine.ctx.currentTime, sp.endTime);
  engine.neutralize(sp.outDeck, at + 2);
  engine.strips[sp.outDeck].event({ type: 'stems', frame: Math.round(at * engine.sr), gains: [1, 0, 0, 0, 0], rampFrames: 256 });
}

/** Manual override: freeze every control where it is and drop any pending deck events. */
export function cancelAll(engine: MixEngine): void {
  for (const s of engine.strips) {
    s.send({ type: 'cancel' });
    for (const c of Object.values(s.controls)) c.hold();
  }
  engine.globals.xfade.hold();
  engine.globals.riser.set(0);
}
