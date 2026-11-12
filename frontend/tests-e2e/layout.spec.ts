/**
 * The window must only ever scroll up and down. For several window sizes, every tab, the expanded panel and
 * loaded decks, nothing may be wider than the window, and the page must refuse to scroll sideways.
 */
import { expect, test } from '@playwright/test';

const SIZES = [[1920, 1080], [1600, 900], [1366, 768], [1280, 720], [1100, 700]] as const;
const TABS = ['Library', 'AI DJ', 'Transition Lab', 'Timeline Editor', 'Setlist', 'Record', 'Controllers'];

async function sideways(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out: string[] = [];
    const doc = document.scrollingElement!;
    if (doc.scrollWidth > vw + 1) out.push(`document ${doc.scrollWidth} > ${vw}`);
    const root = document.getElementById('root')!.firstElementChild as HTMLElement;
    if (root.scrollWidth > root.clientWidth + 1) out.push(`app ${root.scrollWidth} > ${root.clientWidth}`);
    // try to push everything sideways the way a stray scrollIntoView would
    for (const el of [doc, document.body, document.getElementById('root')!, root]) { el.scrollLeft = 5000; if (el.scrollLeft > 0) out.push(`${el.tagName}#${el.id} scrolled ${el.scrollLeft}px sideways`); el.scrollLeft = 0; }
    // anything sticking out past the right edge of the window
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > vw + 2 && getComputedStyle(el).position !== 'fixed' && el.offsetParent) {
        // inside an element that clips or scrolls its own overflow is fine
        let p = el.parentElement; let contained = false;
        while (p && p !== root) { const o = getComputedStyle(p).overflowX; if (o !== 'visible') { const pr = p.getBoundingClientRect(); if (pr.right <= vw + 2) { contained = true; break; } } p = p.parentElement; }
        if (!contained) { out.push(`${el.tagName}.${String(el.className).slice(0, 40)} right=${Math.round(r.right)}`); if (out.length > 5) break; }
      }
    }
    return out;
  });
}

test('the app never scrolls sideways', async ({ page }) => {
  test.setTimeout(5 * 60_000);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/');
  await page.getByText('Click to start the audio engine').click();
  await page.waitForFunction(() => (window as any).mixr?.ctx?.state === 'running' && (window as any).mixrTest);
  await page.evaluate(async () => {
    const w = window as any; const ts = await (await fetch('/api/tracks')).json();
    // real libraries have very long names (remixes, features, edits): the layout must not grow with them
    const long = 'Who You Foolin (Alternative Intro + OG Tong Li Sample) (TRANSITIONED TO PERFECTION) (Extended Club Mix) feat. Somebody, Somebody Else & Another Artist';
    for (const t of ts.slice(0, 3)) { t.title = long; t.artist = 'An Artist With A Really Long Name, Another One & A Third'; t.genre = 'experimental-progressive-something'; }
    w.mixrTest.store.getState().set({ tracks: ts });
    if (ts.length >= 2) { await w.mixr.decks[0].load(ts[0]); await w.mixr.decks[1].load(ts[1]); }
  });
  const problems: string[] = [];
  for (const [w, h] of SIZES) {
    await page.setViewportSize({ width: w, height: h });
    for (const tab of TABS) {
      await page.getByText(tab, { exact: true }).first().click();
      await page.waitForTimeout(250);
      for (const p of await sideways(page)) problems.push(`${w}x${h} ${tab}: ${p}`);
    }
    await page.getByText('Library', { exact: true }).first().click();
    await page.getByRole('button', { name: /Expand/ }).click();
    await page.waitForTimeout(250);
    for (const p of await sideways(page)) problems.push(`${w}x${h} expanded: ${p}`);
    await page.getByRole('button', { name: /Shrink/ }).click();
    // performance mode
    await page.getByRole('button', { name: 'PERFORM' }).click();
    await page.waitForTimeout(250);
    for (const p of await sideways(page)) problems.push(`${w}x${h} perform: ${p}`);
    await page.getByRole('button', { name: 'PERFORM' }).click();
  }
  expect(problems, problems.join('\n')).toEqual([]);
});
