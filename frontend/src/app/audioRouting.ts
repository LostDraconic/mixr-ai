/**
 * Sound-card routing: choose the master output device and where the headphone cue goes.
 * DJ controllers usually expose a 4-channel interface (master 1-2, headphones 3-4); some show up as
 * two stereo devices; on a laptop the "split" mode puts cue in the left ear and master in the right.
 */
import { useStore } from '../state/store';
import type { Runtime } from './runtime';

type SinkCtx = AudioContext & { setSinkId?: (id: string | { type: 'none' }) => Promise<void> };

export class AudioRouting {
  private cueCtx: SinkCtx | null = null;
  private cueEl: HTMLAudioElement | null = null;

  constructor(private rt: Runtime) {}

  async init(): Promise<void> {
    const ctx = this.rt.ctx as SinkCtx;
    useStore.getState().setAudioOut({ sinkSupported: typeof ctx.setSinkId === 'function' });
    await this.refreshDevices();
    navigator.mediaDevices?.addEventListener?.('devicechange', () => void this.refreshDevices());
    const a = useStore.getState().audioOut;
    if (a.masterId && a.masterId !== 'default') await this.setMaster(a.masterId).catch(() => undefined);
    await this.setCue(a.cueMode, a.cueDeviceId).catch(() => undefined);
  }

  async refreshDevices(): Promise<void> {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      const devices = all.filter((d) => d.kind === 'audiooutput').map((d, i) => ({ id: d.deviceId, label: d.label || (d.deviceId === 'default' ? 'System default' : `Output ${i + 1}`) }));
      useStore.getState().setAudioOut({ devices, maxChannels: this.rt.ctx.destination.maxChannelCount });
    } catch (e) {
      useStore.getState().setAudioOut({ error: `Cannot list audio devices: ${e}` });
    }
  }

  async setMaster(deviceId: string): Promise<void> {
    const ctx = this.rt.ctx as SinkCtx;
    if (!ctx.setSinkId) throw new Error('Choosing an output device needs the MIXR desktop app or Chrome/Edge 110+');
    await ctx.setSinkId(deviceId === 'default' ? '' : deviceId);
    const max = ctx.destination.maxChannelCount;
    useStore.getState().setAudioOut({ masterId: deviceId, maxChannels: max, error: null });
    // keep the headphone mode valid for the new device
    const mode = useStore.getState().audioOut.cueMode;
    await this.setCue(mode === 'quad' && max < 4 ? 'split' : mode, useStore.getState().audioOut.cueDeviceId);
  }

  async setCue(mode: 'off' | 'quad' | 'split' | 'device', deviceId = ''): Promise<void> {
    const eng = this.rt.engine;
    this.stopCueDevice();
    if (mode === 'quad' && this.rt.ctx.destination.maxChannelCount < 4) {
      useStore.getState().setAudioOut({ error: 'This output has only 2 channels — pick the controller as the master output, or use split / separate device.' });
      mode = 'off';
    }
    eng.setOutputMode(mode === 'quad' ? 'quad' : mode === 'split' ? 'split' : mode === 'device' ? 'external' : 'stereo');
    if (mode === 'device' && eng.cueStream) {
      // a second context plays the headphone stream on its own device
      const ctx = new AudioContext({ latencyHint: 'interactive' }) as SinkCtx;
      if (ctx.setSinkId && deviceId) await ctx.setSinkId(deviceId === 'default' ? '' : deviceId);
      const src = ctx.createMediaStreamSource(eng.cueStream.stream);
      src.connect(ctx.destination);
      await ctx.resume();
      this.cueCtx = ctx;
    }
    useStore.getState().setAudioOut({ cueMode: mode, cueDeviceId: deviceId });
  }

  private stopCueDevice(): void {
    if (this.cueCtx) { void this.cueCtx.close(); this.cueCtx = null; }
    if (this.cueEl) { this.cueEl.pause(); this.cueEl = null; }
  }

  /** When a controller is plugged in, use its built-in sound card if one with a matching name exists. */
  async autoSelectFor(controllerName: string): Promise<void> {
    await this.refreshDevices();
    const devs = useStore.getState().audioOut.devices;
    const tokens = controllerName.toLowerCase().split(/[\s_]+/).filter((t) => /\d/.test(t) || t.length > 5);
    const hits = devs.filter((d) => d.id !== 'default' && d.id !== 'communications' && tokens.some((t) => d.label.toLowerCase().includes(t)));
    if (!hits.length) return;
    // two stereo devices named like "...(1/2)" and "...(3/4)" -> master + headphones
    const master = hits.find((d) => /1\s*[/-]\s*2|master|main/i.test(d.label)) ?? hits[0];
    const phones = hits.find((d) => d !== master && /3\s*[/-]\s*4|head|phone|cue/i.test(d.label));
    try {
      await this.setMaster(master.id);
      if (this.rt.ctx.destination.maxChannelCount >= 4) await this.setCue('quad');
      else if (phones) await this.setCue('device', phones.id);
      useStore.getState().notify(`Audio now plays through ${master.label}${useStore.getState().audioOut.cueMode !== 'off' ? ' with headphone cue' : ''}`);
    } catch (e) {
      useStore.getState().setAudioOut({ error: String(e) });
    }
  }
}
