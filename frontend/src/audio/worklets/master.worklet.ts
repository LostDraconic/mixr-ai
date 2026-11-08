/// <reference path="./worklet-env.d.ts" />
import { LimiterCore } from '../core/limiterCore';

class LimiterProcessor extends AudioWorkletProcessor {
  private core = new LimiterCore(sampleRate);
  private count = 0;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const i = inputs[0]; const o = outputs[0];
    if (!i || i.length === 0) { for (const c of o) c.fill(0); this.core.process(new Float32Array(128), new Float32Array(128), o[0], o[1] ?? o[0]); return true; }
    this.core.process(i[0], i[1] ?? i[0], o[0], o[1] ?? o[0]);
    if (++this.count % 16 === 0) this.port.postMessage({ gr: this.core.grDb });
    return true;
  }
}
registerProcessor('mixr-limiter', LimiterProcessor);

/** Streams the master bus to the main thread while armed. Passes audio through untouched. */
class RecorderProcessor extends AudioWorkletProcessor {
  private armed = false;
  private bl = new Float32Array(16384);
  private br = new Float32Array(16384);
  private w = 0;
  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent) => {
      if (e.data.type === 'start') { this.armed = true; this.w = 0; }
      if (e.data.type === 'stop') { this.flush(); this.armed = false; this.port.postMessage({ type: 'stopped' }); }
    };
  }
  private flush(): void {
    if (this.w === 0) return;
    const l = this.bl.slice(0, this.w); const r = this.br.slice(0, this.w);
    this.port.postMessage({ type: 'chunk', left: l, right: r }, [l.buffer, r.buffer]);
    this.w = 0;
  }
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const i = inputs[0]; const o = outputs[0];
    const n = o[0].length;
    for (let c = 0; c < o.length; c++) { if (i[c]) o[c].set(i[c]); else o[c].fill(0); }
    if (this.armed) {
      if (i && i[0]) {
        this.bl.set(i[0], this.w); this.br.set(i[1] ?? i[0], this.w);
      }
      this.w += n;
      if (this.w + n > this.bl.length) this.flush();
    }
    return true;
  }
}
registerProcessor('mixr-recorder', RecorderProcessor);
