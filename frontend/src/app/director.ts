/**
 * The AI DJ director: keeps the set going. Every tick it makes sure the next track is loaded on the
 * idle deck, plans the transition with the brain and schedules it on the audio clock.
 * Autopilot executes plans; Copilot proposes three and waits for approval; Manual only recommends.
 */
import { choosePlan, planCandidates, threeOptions } from '../brain/planner';
import { pairCost } from '../brain/setlist';
import { styleById } from '../brain/styles';
import type { Technique, Track, TransitionPlan } from '../brain/types';
import { feedbackBias } from './feedback';
import { ensureLyrics, lyricsFor, lyricsVersion } from './lyrics';
import { cancelAll, finishPlan, schedulePlan, ScheduledPlan } from '../audio/executor';
import type { DeckId } from '../audio/engine';
import { trackById, useStore } from '../state/store';
import type { Runtime } from './runtime';

const LEAD_AUTOPILOT = 5;  // seconds of notice the planner needs
const LEAD_COPILOT = 20;

export class Director {
  private timer: number | null = null;
  private busy = false;
  active: DeckId = 0;
  scheduled: ScheduledPlan | null = null;
  private nextLoaded: number | null = null;
  private seed = 1;
  private lastPlanFor = '';
  /** techniques of the transitions already performed in this set, oldest first */
  private recent: Technique[] = [];
  /** source position where the on-air track started playing */
  private playedFrom = 0;
  private planLyricsVersion = 0;
  lastCands: TransitionPlan[] = [];
  private override: { allowed?: Technique[]; avoid?: string } | null = null;

  constructor(private rt: Runtime) {
    window.setInterval(() => this.recommend(), 1500);
  }

  private get s() { return useStore.getState(); }
  private log(m: string) { this.s.log(m); this.s.setAi({ status: m }); }

  /** Start the AI DJ from the current queue (or keep playing whatever is on air). */
  async start(): Promise<void> {
    const st = this.s;
    if (st.ai.queue.length === 0 && !st.ai.autoSelect) { st.notify('Add tracks to the AI queue first (Setlist tab or library ＋AI)', 'error'); return; }
    await this.rt.start();
    st.setAi({ running: true, played: [], suggestions: [], upcoming: null });
    this.recent = [];
    const decks = this.rt.decks;
    const playing = decks.findIndex((d) => d.isPlaying());
    if (playing >= 0) {
      this.active = playing as DeckId;
      this.log(`Taking over from deck ${'AB'[playing]}`);
      this.playedFrom = Math.max(0, decks[playing].position() - 30);
    } else {
      const first = this.takeNext(null);
      if (!first) { this.stop('Queue is empty'); return; }
      this.active = 0;
      await decks[0].load(first);
      this.rt.engine.neutralize(0); this.rt.engine.globals.xfade.set(0);
      const a = first.analysis;
      const start = a?.downbeats?.[0] ?? 0;
      decks[0].strip.event({ type: 'play', frame: Math.round((this.rt.ctx.currentTime + 0.15) * 44100), pos: start * 44100, tempo: 1 });
      this.playedFrom = start;
      this.log(`Opening with ${first.title}`);
    }
    this.markPlayed(decks[this.active].track?.id);
    this.timer = window.setInterval(() => void this.tick(), 200);
  }

  stop(msg = 'AI DJ stopped'): void {
    if (this.timer) window.clearInterval(this.timer);
    this.timer = null; this.nextLoaded = null;
    this.s.setAi({ running: false, upcoming: null, suggestions: [], suggestionDeadline: null, status: msg });
    this.s.log(msg);
  }

  /** Manual override: freeze all automation where it is; the human has the decks now. */
  takeOver(): void {
    cancelAll(this.rt.engine);
    this.scheduled = null;
    this.stop('Manual override — you have the decks');
  }

  private markPlayed(id?: number) { if (id != null) this.s.setAi({ played: [...this.s.ai.played, id] }); }

  /** Next track: the queue first, then (if enabled) the most compatible unplayed track in the library. */
  private takeNext(current: Track | null, consume = true): Track | null {
    const st = this.s;
    const q = [...st.ai.queue];
    while (q.length) {
      const t = trackById(q[0]);
      if (t && t.status !== 'failed') { if (consume) { q.shift(); st.setAi({ queue: q }); } return t; }
      q.shift();
    }
    if (consume) st.setAi({ queue: q });
    if (!st.ai.autoSelect) return null;
    const played = new Set(st.ai.played);
    const pool = st.tracks.filter((t) => !played.has(t.id) && t.analysis?.bpm && t.id !== current?.id);
    if (!pool.length) return null;
    const dir = st.ai.settings.energyDirection;
    const h = st.ai.settings.harmonic;
    const step = (from: Track, t: Track) => pairCost(from, t, h) - dir * ((t.analysis!.energy - (from.analysis?.energy ?? 5)) / 4);
    const slowIntro = (x?: Track | null) => !!x?.analysis && x.analysis.intro_end > 30 && x.analysis.energy < 5;
    // two-step look-ahead: a track is better if it also leads somewhere good next
    const shortlist = current ? [...pool].sort((x, y) => step(current, x) - step(current, y)).slice(0, 12) : pool;
    let best: Track | null = null; let bc = Infinity;
    for (const t of shortlist) {
      let c = current ? step(current, t) : -(t.analysis!.energy);
      const onward = pool.filter((u) => u.id !== t.id).map((u) => step(t, u)).sort((x, y) => x - y)[0];
      if (onward != null) c += 0.5 * onward;
      if (slowIntro(current) && slowIntro(t)) c += 0.3; // avoid two long, quiet intros in a row
      if (c < bc) { bc = c; best = t; }
    }
    return best;
  }

  onDeckEnded(deck: DeckId): void {
    if (!this.s.ai.running || deck !== this.active) return;
    if (this.scheduled) return;
    // nothing was scheduled in time (e.g. a very short track): drop straight into the next one
    const next = this.rt.decks[deck === 0 ? 1 : 0];
    if (next.track) {
      this.log('Track ended before a transition was ready — emergency cut');
      next.strip.event({ type: 'play', frame: Math.round((this.rt.ctx.currentTime + 0.05) * 44100) });
      this.rt.engine.globals.xfade.set(deck === 0 ? 1 : 0);
      this.active = next.id; this.nextLoaded = null; this.markPlayed(next.track.id);
    } else this.stop('Set finished');
  }

  approve(plan: TransitionPlan): void { void this.schedule(plan); }

  /** Cancel a plan that has not started yet; the on-air deck keeps playing untouched. */
  abortScheduled(msg: string): void {
    const sp = this.scheduled; if (!sp) return;
    const eng = this.rt.engine;
    for (const d of [sp.outDeck, sp.inDeck]) {
      eng.strips[d].send({ type: 'clear' });
      for (const c of Object.values(eng.strips[d].controls)) c.hold();
    }
    eng.neutralize(sp.outDeck); eng.neutralize(sp.inDeck);
    eng.globals.xfade.set(sp.outDeck === 0 ? 0 : 1);
    eng.globals.riser.set(0);
    this.rt.decks[sp.inDeck].pause();
    this.scheduled = null;
    this.s.setAi({ upcoming: null, suggestions: [] });
    this.log(msg);
  }

  private async schedule(plan: TransitionPlan): Promise<void> {
    const out = this.rt.decks[this.active]; const inn = this.rt.decks[this.active === 0 ? 1 : 0];
    if (plan.needsStems.length) {
      const ok = (await out.loadStems().catch(() => false)) && (await inn.loadStems().catch(() => false));
      if (!ok) { this.log('Stems not ready — skipping the mashup plan'); return; }
    }
    const now = this.rt.ctx.currentTime;
    const pos = out.position(); const rate = out.strip.status.tempo || 1;
    const t0 = now + (plan.outStart - pos) / rate;
    if (t0 < now + 0.25) { this.log('Missed that window — re-planning'); this.s.setAi({ suggestions: [] }); return; }
    // the incoming deck starts from a neutral strip, its gain held at zero by the crossfader lane
    this.rt.engine.neutralize(inn.id, Math.max(now, t0 - 1));
    this.scheduled = schedulePlan(this.rt.engine, plan, this.active, t0);
    this.s.setAi({ upcoming: { plan, t0, pivotTime: this.scheduled.pivotTime, endTime: this.scheduled.endTime, outDeck: this.active }, suggestions: [], suggestionDeadline: null });
    this.log(`Planned: ${plan.name} → ${inn.track?.title} (${plan.reasons.slice(0, 2).join('; ')})`);
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const st = this.s;
      const out = this.rt.decks[this.active]; const inn = this.rt.decks[this.active === 0 ? 1 : 0];
      const now = this.rt.ctx.currentTime;

      if (this.scheduled) {
        const sp = this.scheduled;
        if (now < sp.t0 - 0.1) {
          // The plan assumes Out reaches plan.outStart exactly at t0. If someone seeks, pauses or nudges far,
          // drop the plan cleanly and re-plan from where the deck really is.
          const o = this.rt.decks[sp.outDeck];
          const expected = sp.plan.outStart - (sp.t0 - now) * (o.strip.status.tempo || 1);
          if (!o.isPlaying() || Math.abs(o.position() - expected) > 0.3) { this.abortScheduled('Deck moved — re-planning the transition'); return; }
        }
        // lyrics for these songs arrived after we planned: plan again (wordplay may now be possible)
        if (now < sp.t0 - 12 && lyricsVersion() !== this.planLyricsVersion && st.ai.settings.wordplay !== 'off' && lyricsFor(sp.plan.outId) && lyricsFor(sp.plan.inId) && sp.plan.technique !== 'wordplay') {
          this.abortScheduled('Lyrics ready — re-planning with wordplay'); return;
        }
        if (now > this.scheduled.endTime + 0.1) {
          this.recent.push(this.scheduled.plan.technique);
          st.setAi({ lastDone: this.scheduled.plan });
          this.playedFrom = this.scheduled.plan.inStart;
          finishPlan(this.rt.engine, this.scheduled);
          this.active = this.scheduled.inDeck; this.scheduled = null; this.nextLoaded = null;
          this.markPlayed(this.rt.decks[this.active].track?.id);
          st.setAi({ upcoming: null });
          this.log(`Now playing ${this.rt.decks[this.active].track?.title}`);
        }
        return;
      }
      if (!out.track) return;

      if (this.nextLoaded == null) {
        const next = this.takeNext(out.track);
        if (!next) { if (!out.isPlaying()) this.stop('Set finished'); else st.setAi({ status: 'Last track playing — queue is empty' }); return; }
        this.log(`Loading ${next.title} on deck ${'AB'[inn.id]}`);
        await inn.load(next, { silent: true });
        this.nextLoaded = next.id;
        if (st.ai.settings.wordplay !== 'off') { void ensureLyrics(out.track.id); void ensureLyrics(next.id); }
        return;
      }
      if (!inn.track) return;

      const mode = st.ai.mode;
      const lead = mode === 'copilot' ? LEAD_COPILOT : LEAD_AUTOPILOT;
      const input = {
        out: out.track, inn: inn.track, outRatio: out.strip.status.tempo || 1, earliest: out.position() + lead,
        style: styleById(st.ai.styleId), settings: this.override?.allowed ? { ...st.ai.settings, allowed: this.override.allowed } : st.ai.settings, seed: this.seed,
        stemsReady: { out: st.decks[out.id].stems === 'ready', in: st.decks[inn.id].stems === 'ready' },
        lyrics: { out: lyricsFor(out.track.id), in: lyricsFor(inn.track.id) }, recent: this.recent.slice(-4), feedback: feedbackBias(), playedFrom: this.playedFrom,
      };
      this.planLyricsVersion = lyricsVersion();
      if (mode === 'autopilot') {
        const avoid = this.override?.avoid;
        const cands = planCandidates(input).filter((c) => !avoid || `${c.name}@${c.outStart.toFixed(1)}` !== avoid);
        this.lastCands = cands;
        // regenerate: pick among the next-best alternatives instead of the same favourite
        const plan = avoid && cands.length > 1 ? cands[1 + Math.floor(Math.random() * Math.min(3, cands.length - 1))] : choosePlan(cands, st.ai.settings.creativity, this.seed++);
        this.override = null;
        await this.schedule(plan);
      } else if (mode === 'copilot') {
        const dl = st.ai.suggestionDeadline;
        if (!st.ai.suggestions.length || (dl != null && now > dl)) {
          const opts = threeOptions(input);
          const t0 = now + (opts[0].outStart - out.position()) / (out.strip.status.tempo || 1);
          st.setAi({ suggestions: opts, suggestionDeadline: t0 - 1, status: 'Copilot: approve a transition' });
          this.seed++;
        }
      }
    } catch (e) {
      this.log(`AI error: ${e}`);
    } finally {
      this.busy = false;
    }
  }

  /* ---- live controls on the NEXT TRANSITION panel ---- */

  /** Throw away the planned transition and plan a different one. */
  regenerate(): void {
    const sp = this.scheduled; if (!sp || this.rt.ctx.currentTime > sp.t0 - 0.5) return;
    this.override = { avoid: `${sp.plan.name}@${sp.plan.outStart.toFixed(1)}` };
    this.seed++;
    this.abortScheduled('Regenerating the transition');
  }

  /** Re-plan using one technique only. */
  useTechnique(t: Technique): void {
    const sp = this.scheduled; if (sp && this.rt.ctx.currentTime > sp.t0 - 0.5) return;
    this.override = { allowed: [t] };
    if (sp) this.abortScheduled(`Re-planning as ${t}`);
  }

  /** Move the transition to the next earlier/later good point (best plan at that point). */
  async movePoint(dir: -1 | 1): Promise<void> {
    const sp = this.scheduled; if (!sp || this.rt.ctx.currentTime > sp.t0 - 0.5) return;
    const exit = (p: TransitionPlan) => p.outStart + (p.pivotBeat * 60) / p.outBpm;
    const cur = exit(sp.plan);
    const others = this.lastCands.filter((p) => (dir > 0 ? exit(p) > cur + 2 : exit(p) < cur - 2) && p.outStart > this.rt.decks[sp.outDeck].position() + 2);
    if (!others.length) { this.s.notify(`No good ${dir > 0 ? 'later' : 'earlier'} point for this pair`, 'error'); return; }
    const nearest = others.sort((x, y) => Math.abs(exit(x) - cur) - Math.abs(exit(y) - cur))[0];
    const best = others.filter((p) => Math.abs(exit(p) - exit(nearest)) < 1).sort((x, y) => y.score - x.score)[0];
    this.abortScheduled(`Moving the transition ${dir > 0 ? 'later' : 'earlier'}`);
    await this.schedule(best);
  }

  /** Go to the next track at the soonest good point. */
  async skipSoon(): Promise<void> {
    const out = this.rt.decks[this.active];
    if (this.scheduled && this.rt.ctx.currentTime > this.scheduled.t0 - 0.5) return;
    const soon = this.lastCands.filter((p) => p.outStart > out.position() + 3).sort((x, y) => x.outStart - y.outStart);
    const first = soon[0]; if (!first) { this.s.notify('No transition point left — use TAKE OVER', 'error'); return; }
    const pick = soon.filter((p) => p.outStart < first.outStart + 1).sort((x, y) => y.score - x.score)[0];
    if (this.scheduled) this.abortScheduled('Skipping to the next track');
    await this.schedule(pick);
  }

  /** Manual mode: keep a recommendation for whatever is on the decks. */
  private recommend(): void {
    const st = this.s;
    if (st.ai.running || !this.rt.decks) return;
    const d = this.rt.decks;
    const live = d.find((x) => x.isPlaying()) ?? d[0];
    const other = d[live.id === 0 ? 1 : 0];
    if (!live.track || !other.track) { if (st.ai.recommendation) st.setAi({ recommendation: null }); return; }
    const key = `${live.track.id}-${other.track.id}-${st.ai.styleId}-${Math.floor(live.position() / 20)}`;
    if (key === this.lastPlanFor) return;
    this.lastPlanFor = key;
    const plan = planCandidates({ out: live.track, inn: other.track, outRatio: live.strip.status.tempo || 1, earliest: live.position() + 8, style: styleById(st.ai.styleId), settings: st.ai.settings })[0];
    st.setAi({ recommendation: plan });
  }

  /** Execute a specific plan right now (Transition Lab / timeline editor "Perform live"). */
  async perform(plan: TransitionPlan, outDeck: DeckId): Promise<void> {
    this.active = outDeck;
    const out = this.rt.decks[outDeck];
    if (!out.isPlaying()) {
      // start Out a couple of bars before the plan so it is in context
      const pre = Math.max(0, plan.outStart - (2 * plan.beatsPerBar * 60) / plan.outBpm);
      out.strip.event({ type: 'play', frame: Math.round((this.rt.ctx.currentTime + 0.1) * 44100), pos: pre * 44100, tempo: plan.tempo.start / plan.outBpm });
      this.rt.engine.globals.xfade.set(outDeck === 0 ? 0 : 1);
      await new Promise((r) => setTimeout(r, 250));
    }
    await this.schedule(plan);
    if (!this.timer) this.timer = window.setInterval(() => void this.tickPerformOnly(), 200);
  }
  private tickPerformOnly(): void {
    if (this.s.ai.running) return;
    if (this.scheduled && this.rt.ctx.currentTime > this.scheduled.endTime + 0.1) {
      finishPlan(this.rt.engine, this.scheduled);
      this.active = this.scheduled.inDeck; this.scheduled = null; this.s.setAi({ upcoming: null });
      if (this.timer) window.clearInterval(this.timer); this.timer = null;
    }
  }
}
