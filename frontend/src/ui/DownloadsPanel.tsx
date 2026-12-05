import { useState } from 'react';
import { api } from '../api';
import { rt } from '../app/runtime';
import { useSpotifyImportStatus } from '../app/spotifyImport';
import { fmtTime } from '../brain/music';
import type { Track } from '../brain/types';
import { useStore } from '../state/store';

function DeckButtons({ track }: { track: Track }) {
  const load = (deck: 0 | 1) => {
    void rt.start().then(() => rt.decks[deck].load(track)).catch((error) => {
      useStore.getState().notify(`Could not load ${track.title}: ${error}`, 'error');
    });
  };
  return (
    <div className="flex shrink-0 gap-1">
      <button className="btn btn-a" aria-label={`Load ${track.title} on Deck A`} onClick={() => load(0)}>Deck A</button>
      <button className="btn btn-b" aria-label={`Load ${track.title} on Deck B`} onClick={() => load(1)}>Deck B</button>
    </div>
  );
}

export function DownloadsPanel() {
  const tracks = useStore((s) => s.tracks);
  const downloads = tracks.filter((track) => track.source_url && track.license_url);
  const { state, setState, pollError, active } = useSpotifyImportStatus(api.spotifyDownload);
  // Follow playlist downloads when the import dialog was closed before the job finished.
  useSpotifyImportStatus(api.spotifyImport);
  const [url, setUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const job = state?.job;
  const result = !active && job?.status === 'complete' ? job.items[0] : undefined;
  const local = result?.status === 'library' ? tracks.find((track) => track.id === result.track_id) : undefined;
  const message = error || pollError || (!submitting ? job?.error : '');

  const download = async () => {
    setSubmitting(true);
    setError('');
    try {
      setState(await api.startSpotifyDownload(url.trim()));
      setUrl('');
    } catch (requestError) {
      setError((requestError as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="h-full min-w-0 overflow-y-auto px-2 pb-2" aria-label="Downloads">
      <div className="mx-auto max-w-4xl">
        <form className="border-l-2 border-deckA bg-ink-900 px-3 py-2.5" onSubmit={(event) => { event.preventDefault(); void download(); }}>
          <label className="text-sm font-semibold text-ink-100" htmlFor="spotify-song-url">Download a song</label>
          <div className="mt-1.5 flex flex-wrap gap-2">
            <input id="spotify-song-url" className="input min-w-0 flex-1"
              type="url" required maxLength={2048} placeholder="https://open.spotify.com/track/…"
              value={url} onChange={(event) => setUrl(event.target.value)} disabled={active || submitting} />
            <button type="submit" className="btn btn-on-a" disabled={!state || active || submitting || !url.trim()}>
              {active || submitting ? 'Checking…' : 'Download song'}
            </button>
          </div>
          <p className="mt-1.5 text-xs text-ink-300">Paste a Spotify song link. MIXR checks your library and Jamendo for a playable match.</p>
          {message && <p role="alert" className="mt-2 text-xs text-hot">{message}</p>}
          {active && <p role="status" className="mt-2 text-xs text-ink-200">
            {job?.name ? `Looking for a playable copy of ${job.name}…` : 'Reading the Spotify song…'}
          </p>}
          {!message && !submitting && result && <div className="mt-2 flex flex-wrap items-center gap-2">
            <p role="status" className={`text-xs ${result.status === 'skipped' ? 'text-amber' : 'text-ink-200'}`}>
              {result.status === 'downloaded' ? `Downloaded ${result.title} to your library.`
                : result.status === 'library' ? `${result.title} is already in your library.`
                  : `${result.title}: ${result.reason ?? 'No playable match found.'}`}
            </p>
            {local && <DeckButtons track={local} />}
          </div>}
        </form>

        <div className="mt-3 flex items-baseline justify-between border-b border-ink-700 pb-1.5">
          <h2 className="text-sm font-semibold text-ink-100">Downloaded tracks</h2>
          <span className="text-xs text-ink-300">{downloads.length} {downloads.length === 1 ? 'song' : 'songs'}</span>
        </div>
        {downloads.length === 0 ? (
          <p className="py-3 text-xs text-ink-300">Songs downloaded from individual links or playlists will appear here.</p>
        ) : (
          <ul className="divide-y divide-ink-700">
            {downloads.map((track) => (
              <li key={track.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-ink-100" title={track.title}>{track.title}</div>
                  <div className="truncate text-xs text-ink-300">{track.artist || 'Unknown artist'}</div>
                </div>
                <div className="flex shrink-0 items-center gap-2 text-xs text-ink-200">
                  {track.duration != null && <span className="num text-ink-300">{fmtTime(track.duration)}</span>}
                  <a className="underline underline-offset-2 hover:text-white" href={track.source_url!} target="_blank" rel="noreferrer">Jamendo</a>
                  <a className="underline underline-offset-2 hover:text-white" href={track.license_url!} target="_blank" rel="noreferrer">License</a>
                </div>
                <DeckButtons track={track} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
