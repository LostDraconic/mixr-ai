/// <reference lib="webworker" />
import { analyze } from './analyze';

self.onmessage = (e: MessageEvent<{ id: number; L: Float32Array; R: Float32Array; peakDb: number }>) => {
  const { id, L, R, peakDb } = e.data;
  try {
    const a = analyze(L, R, (f, stage) => self.postMessage({ id, progress: f, stage }), peakDb);
    self.postMessage({ id, done: a });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
