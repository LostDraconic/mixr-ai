/** Plans every transition of a whole set ahead of time (for offline export), chaining tempo state. */
import { choosePlan, planCandidates } from '../brain/planner';
import type { PlannerSettings, StyleProfile, Track } from '../brain/types';
import type { SetStep } from '../audio/offline';

export function planSet(tracks: Track[], style: StyleProfile, settings: PlannerSettings, seed = 7): SetStep[] {
  const steps: SetStep[] = [];
  let pos = tracks[0]?.analysis?.downbeats?.[0] ?? 0;
  let ratio = 1;
  for (let i = 0; i < tracks.length; i++) {
    if (i === tracks.length - 1) { steps.push({ track: tracks[i], plan: null }); break; }
    const cands = planCandidates({ out: tracks[i], inn: tracks[i + 1], outRatio: ratio, earliest: pos + 30, style, settings, seed: seed + i });
    const plan = choosePlan(cands, settings.creativity, seed * 31 + i);
    steps.push({ track: tracks[i], plan });
    pos = plan.inStart + ((plan.lengthBeats - plan.entryBeat) * 60) / plan.inBpm;
    ratio = plan.tempo.end / plan.inBpm;
  }
  return steps;
}
