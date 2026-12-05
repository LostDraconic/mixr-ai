import { useEffect, useRef, useState } from 'react';
import { api, type SpotifyImportState } from '../api';
import { refreshLibrary } from '../app/sync';

const itemLabels = { library: 'From your library', downloaded: 'Downloaded', skipped: 'Skipped', repeated: 'Repeated' };

export function SpotifyImport({ onClose, onView }: { onClose: () => void; onView: (id: number) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, setState] = useState<SpotifyImportState>();
  const [url, setUrl] = useState('');
  const [spotifySignIn, setSpotifySignIn] = useState(false);
  const [spotifyClient, setSpotifyClient] = useState('');
  const [jamendoClient, setJamendoClient] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const job = state?.job;
  const active = job?.status === 'authorizing' || job?.status === 'running';

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (state && !active) return;
    let disposed = false;
    let timer: number | undefined;
    const check = async () => {
      try {
        const next = await api.spotifyImport();
        if (disposed) return;
        setState(next);
        setError('');
        if (next.job?.status === 'complete') void refreshLibrary();
        if (next.job?.status !== 'authorizing' && next.job?.status !== 'running') return;
      } catch (e) {
        if (disposed) return;
        setError((e as Error).message);
      }
      timer = window.setTimeout(check, 1500);
    };
    void check();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [active, !!state]);

  const change = async (request: () => Promise<SpotifyImportState>) => {
    setSaving(true);
    setError('');
    try { setState(await request()); }
    catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  };
  const downloaded = job?.items.filter((item) => item.status === 'downloaded').length ?? 0;
  const reused = job?.items.filter((item) => item.status === 'library').length ?? 0;
  const skipped = job?.items.filter((item) => item.status === 'skipped').length ?? 0;
  const repeated = job?.items.filter((item) => item.status === 'repeated').length ?? 0;
  const setupLink = 'text-deckA underline underline-offset-2 hover:text-white';

  return (
    <dialog ref={dialog} aria-labelledby="spotify-import-title" onClose={onClose}
      onKeyDown={(e) => { e.stopPropagation(); }}
      className="panel m-auto max-h-[calc(100dvh-2rem)] w-[min(36rem,calc(100%-2rem))] overflow-y-auto bg-ink-900 p-0 text-ink-100 backdrop:bg-black/70">
      <div className="flex items-start justify-between gap-4 border-b border-ink-700 px-4 py-3">
        <div>
          <h2 id="spotify-import-title" className="text-base font-bold">Import Spotify playlist</h2>
          <p className="mt-0.5 text-xs text-ink-300">Build a local playlist from music you can play in MIXR.</p>
        </div>
        <button type="button" className="btn" onClick={() => dialog.current?.close()}>Close</button>
      </div>
      <div className="space-y-3 px-4 py-3 text-xs">
        {error && <p role="alert" className="text-hot">{error}</p>}
        {!state && !error && <p role="status" className="text-ink-300">Loading importer…</p>}
        {state && !job && <form className="space-y-3" onSubmit={(e) => {
          e.preventDefault();
          void change(() => api.startSpotifyImport({
            url, spotify_sign_in: spotifySignIn, spotify_client_id: spotifySignIn ? spotifyClient.trim() : undefined,
            jamendo_client_id: jamendoClient.trim(),
          }));
        }}>
          <p className="text-ink-300">Paste any public Spotify playlist link. No Spotify sign-in or client ID is needed. MIXR uses matching files in your library and can check Jamendo for downloadable recordings. Spotify audio is never downloaded.</p>
          <label className="flex flex-col gap-1">
            <span className="font-semibold">Spotify playlist URL</span>
            <input className="input w-full" type="url" required maxLength={2048} placeholder="https://open.spotify.com/playlist/…" value={url} onChange={(e) => setUrl(e.target.value)} />
          </label>
          <div className="space-y-3 rounded-md border border-ink-700 p-3">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={spotifySignIn} onChange={(e) => setSpotifySignIn(e.target.checked)} />
              Sign in for a playlist I own or collaborate on
            </label>
            {spotifySignIn && !state.spotify_configured && <label className="flex flex-col gap-1">
              <span className="font-semibold">Spotify client ID</span>
              <span className="text-ink-300">Create a Web API app in the <a className={setupLink} href="https://developer.spotify.com/dashboard" target="_blank" rel="noreferrer">Spotify Developer Dashboard</a> and register this redirect URI:</span>
              <code className="select-all break-all text-deckB">http://127.0.0.1/api/playlists/spotify/callback</code>
              <span className="text-ink-300">Spotify requires Premium for the owner of a development-mode app.</span>
              <input className="input" required maxLength={32} spellCheck={false} value={spotifyClient} onChange={(e) => setSpotifyClient(e.target.value)} />
            </label>}
            {!state.jamendo_configured && <label className="flex flex-col gap-1">
              <span className="font-semibold">Jamendo client ID <span className="font-normal text-ink-400">(optional)</span></span>
              <span className="text-ink-300">Get a client ID from the <a className={setupLink} href="https://devportal.jamendo.com" target="_blank" rel="noreferrer">Jamendo Developer Portal</a> to check for free downloads. Leave it blank to match local files only.</span>
              <input className="input" maxLength={128} spellCheck={false} value={jamendoClient} onChange={(e) => setJamendoClient(e.target.value)} />
            </label>}
          </div>
          <div className="flex justify-end">
            <button type="submit" disabled={saving} className="btn btn-on-b">{saving ? 'Preparing…' : spotifySignIn ? 'Continue to Spotify' : 'Import playlist'}</button>
          </div>
        </form>}
        {job?.status === 'authorizing' && <div className="space-y-3">
          <p className="text-ink-300">Sign in with the Spotify account that owns or collaborates on the playlist. Return to MIXR after you approve access; the import starts automatically.</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button className="btn" disabled={saving} onClick={() => void change(api.clearSpotifyImport)}>Cancel sign-in</button>
            {job.authorize_url && <a className="btn btn-on-b" href={job.authorize_url} target="_blank" rel="noreferrer">Open Spotify sign-in</a>}
          </div>
        </div>}
        {job && job.status !== 'authorizing' && <>
          {job.name && <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
            <h3 className="min-w-0 break-words text-sm font-bold">{job.name}</h3>
            <a href={job.spotify_url} className={`inline-flex shrink-0 items-center gap-2 text-[11px] ${setupLink}`} target="_blank" rel="noreferrer">
              <img className="w-6" src={`${import.meta.env.BASE_URL}spotify-mark.svg`} alt="" />
              View on Spotify
            </a>
          </div>}
          {job.status === 'running' && <div className="space-y-1">
            <p role="status" className="text-ink-300">{job.total ? `Checked ${job.items.length} of ${job.total} tracks…` : 'Reading playlist from Spotify…'}</p>
            <progress aria-label="Playlist import progress" className="h-2 w-full accent-deckB" max={job.total || 1} value={job.total ? job.items.length : undefined} />
          </div>}
          {job.status === 'failed' && <p role="alert" className="text-hot">{job.error}</p>}
          {job.warning && <p role="status" className="text-amber">{job.warning}</p>}
          {job.truncated && <p className="text-amber">{job.public
            ? `Checked ${job.total} items. Spotify's public view shows at most ${job.total}, so longer playlists may have more.`
            : `Only the first ${job.total} items of this playlist were checked.`}</p>}
          {job.status === 'complete' && <div role="status" className="space-y-1">
            <p className="font-semibold">{downloaded} downloaded · {reused} from your library · {skipped} skipped{repeated > 0 && ` · ${repeated} repeated`}</p>
            {!job.playlist_id && <p className="text-ink-300">{job.total ? 'No playable tracks were found, so no playlist was created. Add audio files to your library and try again.' : 'This Spotify playlist is empty.'}</p>}
          </div>}
          {job.items.length > 0 && <ol className="max-h-56 divide-y divide-ink-700 overflow-y-auto rounded-md border border-ink-700">
            {job.items.map((item, i) => <li className="flex items-start gap-2 px-2 py-1.5" key={i}>
              <span className="num w-6 shrink-0 text-right text-ink-400">{i + 1}</span>
              <div className="min-w-0 flex-1">
                <p className="break-words font-semibold">{item.title}{item.artist && <span className="font-normal text-ink-300"> — {item.artist}</span>}</p>
                {item.reason && <p className="mt-0.5 text-[11px] text-ink-300">{item.reason}</p>}
                {item.source_url && item.license_url && <p className="mt-0.5 space-x-2 text-[11px]">
                  <a className={setupLink} href={item.source_url} target="_blank" rel="noreferrer">Jamendo source</a>
                  <a className={setupLink} href={item.license_url} target="_blank" rel="noreferrer">License</a>
                </p>}
              </div>
              <span className={item.status === 'skipped' ? 'text-amber' : 'text-ink-300'}>{itemLabels[item.status]}</span>
            </li>)}
          </ol>}
          {job.status !== 'running' && <div className="flex flex-wrap justify-end gap-2">
            <button className="btn" disabled={saving} onClick={() => void change(api.clearSpotifyImport)}>{job.status === 'failed' ? 'Start again' : 'Import another playlist'}</button>
            {job.playlist_id != null && <button className="btn btn-on-b" onClick={() => {
              const id = job.playlist_id;
              if (id != null) void refreshLibrary().then(() => onView(id));
            }}>Open playlist</button>}
          </div>}
        </>}
      </div>
    </dialog>
  );
}
