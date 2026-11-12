/**
 * Playlists = folders, both ways, through the real UI and the real disk.
 * The test backend's music folder is backend/data-e2e/music.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const music = path.resolve(process.cwd(), '../backend/data-e2e/music');
const api = (page: import('@playwright/test').Page, url: string, init?: RequestInit) => page.evaluate(async ([u, i]) => (await fetch(u as string, i as RequestInit)).json(), [url, init] as const);

test('playlists are folders: build them in the app and in Explorer', async ({ page }) => {
  test.setTimeout(5 * 60_000);
  for (const d of ['E2E Set', 'E2E Explorer']) fs.rmSync(path.join(music, d), { recursive: true, force: true });
  await page.setViewportSize({ width: 1600, height: 1000 });
  page.on('dialog', (d) => void d.accept(d.type() === 'prompt' ? 'E2E Set' : undefined));
  await page.goto('/');
  await page.getByText('Click to start the audio engine').click();
  await page.waitForFunction(() => (window as any).mixrTest);
  await page.getByText('Library', { exact: true }).first().click();
  await page.getByRole('button', { name: /Expand/ }).click();
  const tracks: any[] = await api(page, '/api/tracks');
  const managed = tracks.filter((t) => t.status === 'ready').slice(0, 4);
  // a song whose file sits at the top of the music folder, to copy around in 'Explorer'
  const loose = tracks.find((t) => fs.existsSync(path.join(music, t.filename)));
  expect(loose).toBeTruthy();
  expect(managed.length).toBe(4);
  const row = (id: number) => page.locator(`#trk-${id}`);

  // 1) the ＋ menu on a song -> New playlist -> folder with the song (a hard link)
  await row(managed[0].id).getByTitle('Add to a playlist').click();
  await page.getByRole('button', { name: '＋ New playlist' }).click();
  await expect.poll(() => fs.existsSync(path.join(music, 'E2E Set'))).toBe(true);
  await expect.poll(() => fs.readdirSync(path.join(music, 'E2E Set')).length).toBe(1);
  // the folder holds a link to the same audio, not a re-encoded copy
  const linked = path.join(music, 'E2E Set', fs.readdirSync(path.join(music, 'E2E Set'))[0]);
  expect(fs.statSync(linked).nlink).toBeGreaterThanOrEqual(2);

  // the app opens the new playlist when it is ready
  await expect(page.locator('div.text-sm.font-bold', { hasText: /^E2E Set$/ })).toBeVisible({ timeout: 30_000 });
  // 2) Ctrl-select two songs in All songs and drag them onto the playlist
  await page.getByRole('button', { name: /^All songs/ }).click();
  await expect(page.locator('div.text-sm.font-bold', { hasText: /^All songs$/ })).toBeVisible();
  await row(managed[1].id).click({ modifiers: ['Control'] });
  await row(managed[2].id).click({ modifiers: ['Control'] });
  await expect(page.getByText('2 selected')).toBeVisible();
  await row(managed[1].id).dragTo(page.getByRole('button', { name: /E2E Set/ }));
  await expect.poll(() => fs.readdirSync(path.join(music, 'E2E Set')).length).toBe(3);
  await expect.poll(async () => (await api(page, '/api/playlists')).find((p: any) => p.name === 'E2E Set')?.track_ids).toEqual([managed[0].id, managed[1].id, managed[2].id]);
  let pl: any;

  // 3) reorder inside the playlist by dragging
  await page.getByRole('button', { name: /E2E Set/ }).click();
  await row(managed[2].id).dragTo(row(managed[0].id));
  await expect.poll(async () => (await api(page, '/api/playlists')).find((p: any) => p.name === 'E2E Set').track_ids).toEqual([managed[2].id, managed[0].id, managed[1].id]);

  // 4) remove one in the app: its file leaves the folder, the song stays in the library
  await row(managed[1].id).getByTitle(/Remove from this playlist/).click();
  await expect.poll(() => fs.readdirSync(path.join(music, 'E2E Set')).length).toBe(2);
  await expect.poll(async () => (await api(page, '/api/playlists')).find((p: any) => p.name === 'E2E Set')?.track_ids).toEqual([managed[2].id, managed[0].id]);
  expect((await api(page, '/api/tracks')).some((t: any) => t.id === managed[1].id)).toBe(true);

  // 5) Explorer: make a folder and copy a song into it -> a playlist appears in the app by itself
  fs.mkdirSync(path.join(music, 'E2E Explorer'));
  const src = path.join(music, loose.filename);
  const dst = path.join(music, 'E2E Explorer', path.basename(src));
  fs.copyFileSync(src, dst); const old = new Date(Date.now() - 10_000); fs.utimesSync(dst, old, old);
  await expect(page.getByRole('button', { name: /E2E Explorer/ })).toBeVisible({ timeout: 30_000 });
  await expect.poll(async () => (await api(page, '/api/playlists')).find((p: any) => p.name === 'E2E Explorer')?.track_ids, { timeout: 30_000 }).toEqual([loose.id]);
  expect((await api(page, '/api/tracks')).length).toBe(tracks.length); // the copy is the same song, not a new one

  // 6) Explorer: delete the folder -> the playlist disappears, the song stays
  fs.rmSync(path.join(music, 'E2E Explorer'), { recursive: true });
  await expect(page.getByRole('button', { name: /E2E Explorer/ })).toHaveCount(0, { timeout: 30_000 });
  expect((await api(page, '/api/tracks')).length).toBe(tracks.length);

  // 7) delete the playlist in the app: folder gone, songs stay
  pl = (await api(page, '/api/playlists')).find((p: any) => p.name === 'E2E Set');
  await api(page, `/api/playlists/${pl.id}`, { method: 'DELETE' });
  expect(fs.existsSync(path.join(music, 'E2E Set'))).toBe(false);
  expect((await api(page, '/api/tracks')).length).toBe(tracks.length);
  await page.screenshot({ path: 'test-results/playlists.png' });
});
