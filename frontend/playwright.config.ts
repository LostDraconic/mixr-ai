import { defineConfig } from '@playwright/test';
import path from 'node:path';

const backend = path.resolve(process.cwd(), '../backend');
const py = path.join(backend, '.venv', 'Scripts', 'python.exe');

export default defineConfig({
  testDir: './tests-e2e',
  timeout: 15 * 60 * 1000,
  expect: { timeout: 30_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:8799',
    // Uses the Edge (or Chrome) already installed on Windows; no browser download needed.
    channel: process.env.MIXR_BROWSER ?? 'msedge',
    launchOptions: { args: ['--autoplay-policy=no-user-gesture-required'] },
    viewport: { width: 1600, height: 950 },
  },
  webServer: {
    // separate data folder so tests never touch your library
    command: `"${py}" -m uvicorn mixr.main:app --app-dir "${backend}" --host 127.0.0.1 --port 8799`,
    url: 'http://127.0.0.1:8799/api/health',
    reuseExistingServer: true,
    timeout: 120_000,
    env: { MIXR_DATA: path.join(backend, 'data-e2e'), MIXR_MODELS: path.join(backend, 'data', 'models') },
  },
});
