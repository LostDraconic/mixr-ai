/* Runs the measurement matrix: several track pairs (different tempi, genres, meters) x every technique.
 * Results land in window.__suite = { done, rows }. */
window.runMixrSuite = async function runMixrSuite(pairs) {
  window.__suite = { done: false, rows: [] };
  for (const [a, b, style] of pairs) {
    const plans = await window.mixrMeasure.plansFor(a, b, style);
    const pick = {};
    for (const p of plans) { const k = p.technique + (p.variant || ''); if (!pick[k]) pick[k] = p; }
    for (const p of Object.values(pick)) {
      try { const m = await window.mixrMeasure.measurePlan(p); window.__suite.rows.push({ pair: `${a}->${b}`, style, ...m }); }
      catch (e) { window.__suite.rows.push({ pair: `${a}->${b}`, style, name: p.name, error: String(e) }); }
    }
  }
  window.__suite.done = true;
  return window.__suite.rows;
};
