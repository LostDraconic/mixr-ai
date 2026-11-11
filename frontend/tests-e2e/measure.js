/* In-page audio measurements used by the Playwright suite (and runnable from the devtools console).
 * Everything here renders real transitions through the real engine (OfflineAudioContext + worklets)
 * and measures the resulting PCM. Exposes window.mixrMeasure. */
(() => {
  const SR = 44100;
  const T = () => window.mixrTest;

  /** One-pole low-pass energy envelope at 5 ms resolution. */
  function lowEnv(x, cutoff = 150, hop = 220) {
    const a = Math.exp((-2 * Math.PI * cutoff) / SR); let lp = 0; let lp2 = 0;
    const out = new Float32Array(Math.floor(x.length / hop));
    for (let i = 0, k = 0; k < out.length; k++) {
      let e = 0;
      for (let j = 0; j < hop; j++, i++) { lp = (1 - a) * x[i] + a * lp; lp2 = (1 - a) * lp + a * lp2; e += lp2 * lp2; }
      out[k] = Math.sqrt(e / hop);
    }
    return { env: out, hop };
  }
  function rms(x, a, b) { let s = 0; const i0 = Math.max(0, Math.floor(a * SR)); const i1 = Math.min(x.length, Math.floor(b * SR)); for (let i = i0; i < i1; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, i1 - i0)); }
  function peak(x) { let p = 0; for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > p) p = v; } return p; }
  /** Onset times (s) from a rising low-band envelope. */
  function onsets(x, t0, t1) {
    const { env, hop } = lowEnv(x);
    const res = []; const dt = hop / SR;
    const k0 = Math.floor(t0 / dt); const k1 = Math.min(env.length - 2, Math.floor(t1 / dt));
    let mx = 0; for (let k = k0; k < k1; k++) mx = Math.max(mx, env[k]);
    for (let k = k0 + 2; k < k1; k++) {
      const rise = env[k] - env[k - 2];
      if (rise > 0.18 * mx && env[k] >= env[k - 1] && (res.length === 0 || k * dt - res[res.length - 1] > 0.15)) res.push(k * dt);
    }
    return res;
  }

  function soloPlan(plan, keep, noEq = false) {
    const p = JSON.parse(JSON.stringify(plan));
    const mute = keep === 'out' ? 'in' : 'out';
    p.lanes[`${mute}.fader`] = [{ beat: -64, v: 0 }, { beat: p.lengthBeats + 64, v: 0 }];
    // the effect sends tap the signal before the fader (so tails ring on after a cut): silence them too, and the riser
    for (const k of [`${mute}.echoSend`, `${mute}.reverbSend`, `${mute}.delaySend`, 'riser']) delete p.lanes[k];
    if (noEq) {
      for (const k of Object.keys(p.lanes)) if (/eq|filter/.test(k)) delete p.lanes[k];
      // keep the deck audible through the whole window so its kicks can be timed
      p.lanes.xfade = [{ beat: -64, v: 0.5 }, { beat: p.lengthBeats + 64, v: 0.5 }];
      p.lanes[`${keep}.fader`] = [{ beat: -64, v: 1 }, { beat: p.lengthBeats + 64, v: 1 }];
    }
    p.id = `${plan.id}-${keep}${noEq ? '-raw' : ''}`;
    return p;
  }

  /** Signed deviation (ms) of kick onsets from the plan's master beat grid; only on-beat onsets count. */
  function gridDeviation(plan, startMarker, ons) {
    const beatTimes = [];
    for (let b = -64; b <= plan.lengthBeats + 32; b++) {
      const sec = b < 0 ? (b * 60) / plan.tempo.start : T().planner && window.mixrTest.music ? 0 : 0;
      beatTimes.push(startMarker + (b < 0 ? sec : beatToSecLocal(plan.tempo, b)));
    }
    const period = 60 / plan.tempo.start;
    const devs = [];
    for (const t of ons) {
      let best = 1e9; for (const bt of beatTimes) if (Math.abs(t - bt) < Math.abs(best)) best = t - bt;
      if (Math.abs(best) < period / 4) devs.push(best * 1000);
    }
    devs.sort((a, b) => a - b);
    return { medianMs: devs.length ? +devs[Math.floor(devs.length / 2)].toFixed(1) : null, worstMs: devs.length ? +Math.max(...devs.map(Math.abs)).toFixed(1) : null, n: devs.length, of: ons.length };
  }
  /** Lag (ms) of b relative to a that maximises the correlation of their low-band envelopes (+-150 ms). */
  function alignLagMs(a, aStart, b, bStart, dur) {
    const hop = 44; // 1 ms resolution
    const ea = lowEnv(a.subarray(Math.max(0, Math.floor((aStart - 0.2) * SR)), Math.floor((aStart + dur + 0.2) * SR)), 150, hop).env;
    const eb = lowEnv(b.subarray(Math.max(0, Math.floor((bStart - 0.2) * SR)), Math.floor((bStart + dur + 0.2) * SR)), 150, hop).env;
    const d = (x) => { const o = new Float32Array(x.length); for (let i = 1; i < x.length; i++) o[i] = Math.max(0, x[i] - x[i - 1]); return o; };
    const da = d(ea); const db = d(eb);
    let best = -Infinity; let lag = 0;
    const n = Math.min(da.length, db.length) - 300;
    for (let L = -150; L <= 150; L++) {
      let s = 0;
      for (let i = 160; i < n; i++) { const j = i + L; if (j >= 0 && j < db.length) s += da[i] * db[j]; }
      if (s > best) { best = s; lag = L; }
    }
    return lag; // ms, positive = b is late
  }
  /** Lag (ms) that best aligns the onset envelope of x in [t0,t1] with a comb at the plan's beats. */
  function combLagMs(x, t0, t1, timeOfBeat, plan) {
    if (t1 - t0 < 1) return undefined;
    const hop = 44; const e = lowEnv(x, 150, hop).env; const dt = hop / SR;
    const on = new Float32Array(e.length); for (let i = 1; i < e.length; i++) on[i] = Math.max(0, e[i] - e[i - 1]);
    const beats = [];
    for (let b = -64; b < plan.lengthBeats + 32; b++) { const t = timeOfBeat(b); if (t >= t0 && t <= t1) beats.push(t); }
    if (beats.length < 2) return undefined;
    let best = -Infinity; let lag = 0;
    for (let L = -150; L <= 150; L++) {
      let s = 0; for (const t of beats) { const k = Math.round((t + L / 1000) / dt); for (let j = -2; j <= 2; j++) s += on[k + j] || 0; }
      if (s > best) { best = s; lag = L; }
    }
    return lag;
  }
  function beatToSecLocal(tm, b) {
    const s = (bpm, beats) => (beats * 60) / bpm;
    if (b <= tm.rampFrom) return s(tm.start, b);
    const pre = s(tm.start, tm.rampFrom); const rb = tm.rampTo - tm.rampFrom;
    if (rb <= 0) return pre + s(tm.end, b - tm.rampFrom);
    const rs = (rb * 120) / (tm.start + tm.end);
    if (b >= tm.rampTo) return pre + rs + s(tm.end, b - tm.rampTo);
    const db = b - tm.rampFrom; const A = (tm.end - tm.start) / (2 * rs); const B = tm.start; const C = -60 * db;
    return pre + (Math.abs(A) < 1e-9 ? -C / B : (-B + Math.sqrt(B * B - 4 * A * C)) / (2 * A));
  }

  async function render(plan) {
    const s = T().store.getState();
    const out = s.tracks.find((t) => t.id === plan.outId); const inn = s.tracks.find((t) => t.id === plan.inId);
    return T().offline.renderTransition(plan, out, inn);
  }

  async function plansFor(outTitle, inTitle, styleId = 'club', extra = {}) {
    const s = T().store.getState();
    const find = (n) => s.tracks.find((t) => t.title.toLowerCase().includes(n));
    const out = find(outTitle); const inn = find(inTitle);
    const style = T().styles.styleById(styleId);
    const settings = { ...T().styles.defaultSettings(style), ...extra };
    return T().planner.planCandidates({ out, inn, style, settings, seed: 3 });
  }

  /** Measure one plan: clipping, beat alignment in the overlap, bass clash, echo tail. */
  async function measurePlan(plan) {
    const full = await render(plan);
    const pre = full.markers.find((m) => m.label === 'start').t;
    const entry = full.markers.find((m) => m.label === 'entry').t;
    const end = full.markers.find((m) => m.label === 'end').t;
    const res = { technique: plan.technique, variant: plan.variant ?? null, name: plan.name, seconds: +(full.left.length / SR).toFixed(1), peak: +peak(full.left).toFixed(4), peakR: +peak(full.right).toFixed(4) };
    const outOnly = await render(soloPlan(plan, 'out'));
    const inOnly = await render(soloPlan(plan, 'in'));
    // Beat alignment against the plan's master beat grid, measured on EQ-free solo renders so that
    // bass kills don't hide the kicks. Out must sit on the grid before the pivot, In after its entry.
    const outRaw = await render(soloPlan(plan, 'out', true));
    const inRaw = await render(soloPlan(plan, 'in', true));
    const outStop = (plan.events.find((e) => e.role === 'out' && (e.kind === 'stop' || e.kind === 'loop' || e.kind === 'spin'))?.beat ?? plan.lengthBeats);
    const outUntil = pre + beatToSecLocal(plan.tempo, outStop) - 0.05;
    // Cross-correlate low-band envelopes. Blends: In vs Out at the same moments inside the overlap.
    // Cuts: In just after entry vs Out a whole number of bars earlier (Out's groove continued).
    const locked = plan.tempo.rampTo > plan.tempo.rampFrom || plan.tempo.start === plan.tempo.end;
    res.locked = locked;
    const barSec = (plan.beatsPerBar * 60) / plan.tempo.start;
    if (outUntil - entry > 3) {
      const a = Math.max(entry + 0.5, pre); const dur = Math.min(6, outUntil - a);
      res.overlapLagMs = alignLagMs(outRaw.left, a, inRaw.left, a, dur);
    } else if (locked || plan.tempo.start === plan.tempo.end) {
      const bars = Math.ceil(4 / barSec);
      res.cutLagMs = alignLagMs(outRaw.left, entry - bars * barSec, inRaw.left, entry, Math.min(4, bars * barSec));
    }
    // In against the plan's own master beat grid (a pulse comb), independent of Out's arrangement
    res.inGridLagMs = combLagMs(inRaw.left, entry, Math.min(end, entry + 8), (t) => pre + beatToSecLocal(plan.tempo, t), plan);
    res.outGridLagMs = combLagMs(outRaw.left, Math.max(0.3, pre - 6), Math.min(pre, outUntil), (t) => pre + (t < 0 ? (t * 60) / plan.tempo.start : beatToSecLocal(plan.tempo, t)), plan);
    // both decks keep playing after the entry (double drop): time Out on the same grid, in the same window as In
    if (outUntil > entry + 2) res.outGridLagOverlapMs = combLagMs(outRaw.left, entry, Math.min(end, entry + 8, outUntil), (t) => pre + beatToSecLocal(plan.tempo, t), plan);
    const ki = onsets(inRaw.left, entry - 0.02, entry + 3);
    if (ki.length) res.entryKickMs = +(1000 * (ki[0] - entry)).toFixed(1);
    const peakIdx = (() => { let p = 0; let at = 0; for (let i = 0; i < full.left.length; i++) { const v = Math.abs(full.left[i]); if (v > p) { p = v; at = i; } } return at / SR; })();
    res.peakAtSec = +peakIdx.toFixed(2);
    res.outAfterStopRms = +rms(outOnly.left, end + 0.2, end + 1.5).toFixed(4);
    // bass clash: share of 50 ms windows in the transition where both decks carry strong low end
    const lo = lowEnv(outOnly.left).env; const li = lowEnv(inOnly.left).env;
    const dt = 220 / SR; let both = 0; let n = 0; const refO = Math.max(...lo.slice(Math.floor(pre / dt) - 400 > 0 ? Math.floor(pre / dt) - 400 : 0, Math.floor(pre / dt)));
    const refI = Math.max(...li.slice(Math.floor(end / dt), Math.floor(end / dt) + 400));
    for (let k = Math.floor(pre / dt); k < Math.floor(end / dt); k += 10) { n++; if (lo[k] > 0.5 * refO && li[k] > 0.5 * refI) both++; }
    res.bassClashPct = n ? +((100 * both) / n).toFixed(1) : 0;
    // effects actually process audio: energy of Out after its dry cut (echo / reverb tails)
    res.outTailRms = +rms(outOnly.left, entry + 0.05, entry + 1.5).toFixed(4);
    res.outBeforeRms = +rms(outOnly.left, entry - 2, entry).toFixed(4);
    return res;
  }

  window.mixrMeasure = { measurePlan, plansFor, render, onsets, peak, rms, lowEnv, soloPlan };
})();
