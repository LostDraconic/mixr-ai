/** WAV (16/24-bit) and MP3 encoders that accept audio chunk by chunk, so long mixes never need one huge buffer. */
import { Mp3Encoder } from '@breezystack/lamejs';

export interface ChunkEncoder { push(l: Float32Array, r: Float32Array): void; finish(): Blob; frames: number; peak: number; }

export function wavEncoder(sampleRate: number, bits: 16 | 24 = 16): ChunkEncoder {
  const parts: BlobPart[] = [];
  let frames = 0; let peak = 0;
  return {
    get frames() { return frames; },
    get peak() { return peak; },
    push(l, r) {
      const bps = bits / 8;
      const out = new Uint8Array(l.length * 2 * bps);
      const dv = new DataView(out.buffer);
      let o = 0;
      const max = bits === 16 ? 32767 : 8388607;
      for (let i = 0; i < l.length; i++) {
        for (const x of [l[i], r[i]]) {
          const a = Math.abs(x); if (a > peak) peak = a;
          // TPDF dither for 16-bit output
          const d = bits === 16 ? (Math.random() - Math.random()) / max : 0;
          const s = Math.max(-1, Math.min(1, x + d));
          const v = Math.round(s * max);
          if (bits === 16) { dv.setInt16(o, v, true); o += 2; }
          else { dv.setUint8(o, v & 0xff); dv.setUint8(o + 1, (v >> 8) & 0xff); dv.setUint8(o + 2, (v >> 16) & 0xff); o += 3; }
        }
      }
      parts.push(out); frames += l.length;
    },
    finish() {
      const bps = bits / 8; const dataLen = frames * 2 * bps;
      const h = new DataView(new ArrayBuffer(44));
      const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
      w(0, 'RIFF'); h.setUint32(4, 36 + dataLen, true); w(8, 'WAVE'); w(12, 'fmt ');
      h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 2, true); h.setUint32(24, sampleRate, true);
      h.setUint32(28, sampleRate * 2 * bps, true); h.setUint16(32, 2 * bps, true); h.setUint16(34, bits, true);
      w(36, 'data'); h.setUint32(40, dataLen, true);
      return new Blob([h.buffer, ...parts], { type: 'audio/wav' });
    },
  };
}

export function mp3Encoder(sampleRate: number, kbps = 320): ChunkEncoder {
  const enc = new Mp3Encoder(2, sampleRate, kbps);
  const parts: BlobPart[] = [];
  let frames = 0; let peak = 0;
  const toI16 = (x: Float32Array) => {
    const o = new Int16Array(x.length);
    for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; o[i] = Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767))); }
    return o;
  };
  return {
    get frames() { return frames; },
    get peak() { return peak; },
    push(l, r) {
      const L = toI16(l); const R = toI16(r);
      for (let i = 0; i < L.length; i += 1152) {
        const b = enc.encodeBuffer(L.subarray(i, i + 1152), R.subarray(i, i + 1152));
        if (b.length) parts.push(new Uint8Array(b));
      }
      frames += l.length;
    },
    finish() { const b = enc.flush(); if (b.length) parts.push(new Uint8Array(b)); return new Blob(parts, { type: 'audio/mpeg' }); },
  };
}

export function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
