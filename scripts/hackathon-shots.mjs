// Captures submission screenshots of the live site: node scripts/hackathon-shots.mjs
import { chromium } from '../frontend/node_modules/@playwright/test/index.mjs';
import { mkdirSync } from 'node:fs';
const out = new URL('../hackathon/', import.meta.url).pathname.replace(/^\/(\w:)/, '$1');
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1.5 });
const sleep = (ms) => page.waitForTimeout(ms);

await page.goto('https://lostdraconic.github.io/', { waitUntil: 'networkidle' });
await sleep(1000);
await page.screenshot({ path: out + '1-website.png' });

await page.setViewportSize({ width: 1600, height: 1250 });
await page.goto('https://lostdraconic.github.io/app/', { waitUntil: 'networkidle' });
await sleep(1500);
await page.getByText('Click to start the audio engine').click();
await sleep(1500);
await page.getByRole('button', { name: 'Add demo tracks' }).click();
await page.waitForFunction(() => document.querySelectorAll('button').length > 40, null, { timeout: 120000 });
await sleep(4000);
const a = page.getByRole('button', { name: 'A', exact: true });
const b = page.getByRole('button', { name: 'B', exact: true });
console.log('A buttons', await a.count());
await a.nth(1).click(); await sleep(3000);
await b.nth(2).click(); await sleep(3000);
await page.getByText('AI DJ', { exact: true }).first().click();
await sleep(800);
await page.getByRole('button', { name: /START AI DJ/ }).click();
await sleep(25000);
await page.evaluate(() => document.querySelectorAll('*').forEach((e) => { e.scrollTop = 0; })); await page.screenshot({ path: out + '2-ai-dj.png' });

await page.getByText('Transition Lab', { exact: true }).first().click();
await sleep(800);
await page.getByRole('button', { name: /GENERATE AI TRANSITION/ }).click();
await sleep(8000);
await page.evaluate(() => document.querySelectorAll('*').forEach((e) => { e.scrollTop = 0; })); await page.screenshot({ path: out + '3-transition-lab.png' });
await browser.close();
console.log('saved to', out);


