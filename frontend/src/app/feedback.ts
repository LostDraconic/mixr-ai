/**
 * Transition ratings. Each 👍/👎 is stored with the plan's technique (and creative variant). The planner gets a
 * per-technique bias in -1..1, shrunk towards 0 until there are enough ratings to trust it.
 * Simple DSP checks cannot tell whether a transition sounds good; listener ratings are what steer taste here.
 */
import { api } from '../api';
import type { TransitionPlan } from '../brain/types';

interface Rating { technique: string; variant?: string; value: 1 | -1; score: number; name: string; t: number }
let ratings: Rating[] = [];
let loaded = false;
let bias: Record<string, number> = {};

function recompute() {
  const sums: Record<string, { s: number; n: number }> = {};
  for (const r of ratings) for (const k of [r.technique, r.variant ? `creative:${r.variant}` : null]) {
    if (!k) continue; sums[k] = sums[k] ?? { s: 0, n: 0 }; sums[k].s += r.value; sums[k].n++;
  }
  bias = Object.fromEntries(Object.entries(sums).map(([k, v]) => [k, v.s / (v.n + 3)]));
}

export async function loadFeedback(): Promise<void> {
  if (loaded) return; loaded = true;
  ratings = (await api.docs<Rating>('rating').catch(() => [])).map((d) => d.data);
  recompute();
}

export function feedbackBias(): Record<string, number> { void loadFeedback(); return bias; }

export async function rate(plan: TransitionPlan, value: 1 | -1): Promise<void> {
  const r: Rating = { technique: plan.technique, variant: plan.variant, value, score: plan.score, name: plan.name, t: Date.now() };
  ratings.push(r); recompute();
  await api.saveDoc('rating', plan.name, r).catch(() => undefined);
}

export function ratingCount(): number { return ratings.length; }
