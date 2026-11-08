/// <reference path="./worklet-env.d.ts" />
import { DeckCore, DeckEvent } from '../core/deckCore';

class DeckProcessor extends AudioWorkletProcessor {
  private core = new DeckCore();
  private count = 0;
  private endedSent = false;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent) => {
      const m = e.data;
      switch (m.type) {
        case 'load': this.core.load(m.left, m.right); this.endedSent = false; this.port.postMessage({ type: 'loaded', token: m.token }); break;
        case 'stem': this.core.loadStem(m.index, m.left, m.right); this.port.postMessage({ type: 'stemLoaded', index: m.index, token: m.token }); break;
        case 'unload': this.core.unload(); break;
        case 'event': this.core.schedule(m.event as DeckEvent); this.endedSent = false; break;
        case 'events': for (const ev of m.events as DeckEvent[]) this.core.schedule(ev); this.endedSent = false; break;
        case 'clear': this.core.clearEvents(); break;
        case 'cancel': this.core.cancelAutomation(); break;
        case 'keyLock': this.core.setKeyLock(m.on); break;
        case 'tempo': this.core.setTempoLive(m.ratio); break;
        case 'nudge': this.core.setNudge(m.amount); break;
        case 'scratchBegin': this.core.scratchBegin(); break;
        case 'scratchMove': this.core.scratchMove(m.rate); break;
        case 'scratchEnd': this.core.scratchEnd(); break;
        // ports are ordered: answering a ping proves every earlier message has been applied
        case 'ping': this.port.postMessage({ type: 'pong', token: m.token }); break;
      }
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    const l = out[0]; const r = out[1] ?? out[0];
    this.core.render(l, r, currentFrame);
    if (++this.count % 4 === 0) {
      this.port.postMessage({ type: 'status', status: this.core.status(currentFrame + l.length) });
    }
    if (this.core.ended && !this.endedSent) { this.endedSent = true; this.port.postMessage({ type: 'ended' }); }
    return true;
  }
}
registerProcessor('mixr-deck', DeckProcessor);
