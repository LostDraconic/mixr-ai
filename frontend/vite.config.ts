import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { build as esbuild } from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';

// Resolve symlinks/virtualised folders so Rollup sees one consistent path for index.html
const ROOT = fs.realpathSync.native(__dirname);

/** AudioWorklet modules must be single classic-loadable files; bundle them to /public/worklets. */
function worklets(): Plugin {
  const src = ['deck', 'master'];
  const buildAll = async () => {
    await esbuild({
      entryPoints: src.map((s) => path.resolve(__dirname, `src/audio/worklets/${s}.worklet.ts`)),
      bundle: true, format: 'iife', target: 'es2020',
      outdir: path.resolve(__dirname, 'public/worklets'),
      entryNames: '[name]', logLevel: 'warning',
    });
  };
  return {
    name: 'mixr-worklets',
    async buildStart() { await buildAll(); },
    async handleHotUpdate(ctx) {
      if (ctx.file.includes('/audio/core/') || ctx.file.includes('/audio/worklets/')) await buildAll();
    },
  };
}

export default defineConfig(({ command }) => ({
  // Rollup needs the resolved path when the folder is virtualised; the dev server keeps the path it was started with
  root: command === 'build' ? ROOT : undefined,
  plugins: [react(), worklets()],
  server: { port: 5173, proxy: { '/api': { target: 'http://127.0.0.1:8765', changeOrigin: true } } },
  preview: { port: 5173, proxy: { '/api': { target: 'http://127.0.0.1:8765', changeOrigin: true } } },
  build: { target: 'es2020', chunkSizeWarningLimit: 1500 },
  worker: { format: 'es' },
}));
