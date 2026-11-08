/**
 * Look-ahead brickwall limiter. Guarantees output never exceeds `ceiling` (sample peak):
 * required gain -> release follower -> sliding minimum over the look-ahead window ->
 * box smoothing over the same window. Because every sample in the smoothing window is
 * at or below the required gain for the peak, the averaged gain cannot overshoot.
 */
export class LimiterCore {
  private len: number;
  private dl: Float32Array;
  private dr: Float32Array;
  private write = 0;
  private env = 1;
  private release: number;
  private dqVal: Float32Array;
  private dqIdx: Int32Array;
  private dqHead = 0;
  private dqTail = 0;
  private n = 0;
  private box: Float64Array;
  private boxSum: number;
  private boxPos = 0;
  ceiling: number;
  grDb = 0;

  constructor(sampleRate: number, ceilingDb = -0.5, lookaheadMs = 3, releaseMs = 120) {
    this.len = Math.max(8, Math.round((sampleRate * lookaheadMs) / 1000));
    this.dl = new Float32Array(this.len);
    this.dr = new Float32Array(this.len);
    this.dqVal = new Float32Array(this.len + 1);
    this.dqIdx = new Int32Array(this.len + 1);
    this.box = new Float64Array(this.len).fill(1);
    this.boxSum = this.len;
    this.ceiling = Math.pow(10, ceilingDb / 20);
    this.release = 1 - Math.exp(-1 / ((sampleRate * releaseMs) / 1000));
  }

  get latencyFrames(): number { return this.len; }

  process(inL: Float32Array, inR: Float32Array, outL: Float32Array, outR: Float32Array): void {
    let minGain = 1;
    const cap = this.len + 1;
    for (let i = 0; i < inL.length; i++) {
      const a = inL[i]; const b = inR[i];
      const peak = Math.max(Math.abs(a), Math.abs(b));
      const req = peak > this.ceiling ? this.ceiling / peak : 1;
      this.env = req < this.env ? req : this.env + (1 - this.env) * this.release;

      // sliding minimum (monotonic deque, ring-buffered)
      const idx = this.n++;
      while (this.dqHead !== this.dqTail) {
        const last = (this.dqTail - 1 + cap) % cap;
        if (this.dqVal[last] >= this.env) this.dqTail = last; else break;
      }
      this.dqVal[this.dqTail] = this.env;
      this.dqIdx[this.dqTail] = idx;
      this.dqTail = (this.dqTail + 1) % cap;
      while (this.dqIdx[this.dqHead] <= idx - this.len) this.dqHead = (this.dqHead + 1) % cap;
      const m = this.dqVal[this.dqHead];

      // box smoothing
      this.boxSum += m - this.box[this.boxPos];
      this.box[this.boxPos] = m;
      this.boxPos = (this.boxPos + 1) % this.len;
      const g = Math.min(1, this.boxSum / this.len);

      // delayed audio
      const dL = this.dl[this.write]; const dR = this.dr[this.write];
      this.dl[this.write] = a; this.dr[this.write] = b;
      this.write = (this.write + 1) % this.len;

      // the clamp only ever absorbs floating-point rounding (order of 1e-6)
      const c = this.ceiling;
      const oL = dL * g; const oR = dR * g;
      outL[i] = oL > c ? c : oL < -c ? -c : oL;
      outR[i] = oR > c ? c : oR < -c ? -c : oR;
      if (g < minGain) minGain = g;
    }
    if (this.n > 1e9) { // keep indices small during very long sessions
      const shift = this.n - this.len * 2;
      for (let i = 0; i < cap; i++) this.dqIdx[i] -= shift;
      this.n -= shift;
    }
    this.grDb = 20 * Math.log10(minGain);
  }
}
