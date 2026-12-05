import { useEffect, useState } from 'react';
import type { SpotifyImportState } from '../api';
import { refreshLibrary } from './sync';

export function useSpotifyImportStatus(read: () => Promise<SpotifyImportState>) {
  const [state, setState] = useState<SpotifyImportState>();
  const [pollError, setPollError] = useState('');
  const loaded = state !== undefined;
  const active = state?.job?.status === 'authorizing' || state?.job?.status === 'running';

  useEffect(() => {
    if (loaded && !active) return;
    let disposed = false;
    let timer: number | undefined;

    const check = async () => {
      try {
        const next = await read();
        if (disposed) return;
        setState(next);
        setPollError('');
        if (next.job?.status === 'complete' || next.job?.status === 'failed') void refreshLibrary();
        if (next.job?.status !== 'authorizing' && next.job?.status !== 'running') return;
      } catch (error) {
        if (disposed) return;
        setPollError((error as Error).message);
      }
      timer = window.setTimeout(check, 1500);
    };

    void check();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [active, loaded, read]);

  return { state, setState, pollError, active };
}
