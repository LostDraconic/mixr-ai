const assert = require('node:assert/strict');
const fs = require('node:fs');
const { _electron: electron, expect } = require('../frontend/node_modules/@playwright/test');

async function smoke(executablePath, audioPath) {
  const app = await electron.launch({ executablePath });
  try {
    const page = await app.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/, { timeout: 75_000 });
    const url = page.url();
    const health = await page.request.get(new URL('/api/health', url).href);
    assert.equal((await health.json()).ok, true);
    const lyrics = await page.request.get(new URL('/api/lyrics/status', url).href);
    assert.equal((await lyrics.json()).available, true, 'bundled lyrics engine should load');

    const upload = await page.request.post(new URL('/api/tracks', url).href, {
      multipart: { files: { name: 'Smoke.m4a', mimeType: 'audio/mp4', buffer: fs.readFileSync(audioPath) } },
    });
    assert.equal(upload.ok(), true, await upload.text());
    const [track] = await upload.json();
    assert.ok(track.id);
    const trackURL = new URL(`/api/tracks/${track.id}`, url).href;
    await expect.poll(async () => {
      const result = await page.request.get(trackURL);
      const current = await result.json();
      assert.notEqual(current.status, 'failed', current.error);
      return current.status;
    }, { timeout: 180_000 }).toBe('ready');

    await page.getByText('Click to start the audio engine').click();
    await page.waitForFunction(() => window.mixr?.ctx?.state === 'running');
    await page.evaluate(async (id) => {
      const trackResponse = await fetch(`/api/tracks/${id}`);
      await window.mixr.decks[0].load(await trackResponse.json());
      window.mixr.decks[0].play();
    }, track.id);
    await page.waitForFunction(() => window.mixr.decks[0].isPlaying() && window.mixr.decks[0].position() > 0);
  } finally {
    await app.close();
  }
}

smoke(...process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
