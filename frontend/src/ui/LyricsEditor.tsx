import { useEffect, useState } from 'react';
import { ensureLyrics, lyricsAvailable, lyricsState, onLyricsChange, refresh, saveLyrics } from '../app/lyrics';
import { fmtTime } from '../brain/music';
import type { Track, Word } from '../brain/types';

const toText = (ws: Word[]) => ws.map((w) => `${w.start.toFixed(2)}\t${w.end.toFixed(2)}\t${w.w}\t${w.p.toFixed(2)}`).join('\n');
function parse(text: string): Word[] {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [s, e, w, p] = l.split(/\t|\s{2,}/);
    return { start: Number(s), end: Number(e), w: (w ?? '').trim(), p: p != null && p !== '' ? Number(p) : 1 };
  }).filter((w) => isFinite(w.start) && isFinite(w.end) && w.end > w.start && w.w);
}

/** View and correct a track's transcribed words (time in seconds, word, confidence). Corrected words get confidence 1. */
export function LyricsEditor({ track, onClose }: { track: Track; onClose: () => void }) {
  const [, bump] = useState(0);
  const [can, setCan] = useState<boolean | null>(null);
  const [text, setText] = useState<string | null>(null);
  useEffect(() => { void lyricsAvailable().then(setCan); void refresh(track.id); return onLyricsChange(() => bump((x) => x + 1)); }, [track.id]);
  const st = lyricsState(track.id);
  const words = st?.data?.words ?? [];
  useEffect(() => { if (text == null && st?.status === 'ready') setText(toText(words)); }, [st?.status]); // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => {
    const before = new Map(words.map((w) => [`${w.start.toFixed(2)}|${w.w}`, w.p]));
    const edited = parse(text ?? '').map((w) => (before.has(`${w.start.toFixed(2)}|${w.w}`) ? w : { ...w, p: 1 })); // changed lines are user-verified
    await saveLyrics(track.id, edited); onClose();
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div className="flex max-h-[80vh] w-[560px] flex-col gap-2 rounded-lg border border-ink-600 bg-ink-900 p-3" onClick={(e) => e.stopPropagation()}>
        <div className="text-sm font-bold text-white">Lyrics · {track.title}</div>
        {can === false && <div className="text-xs text-ink-300">Lyrics transcription runs in the desktop app.</div>}
        {can && (!st || st.status === 'none' || st.status === 'failed') && (
          <div className="flex items-center gap-2 text-xs text-ink-300">{st?.status === 'failed' ? `Transcription failed: ${st.error}` : 'Not transcribed yet.'}
            <button className="btn btn-on-b" onClick={() => void ensureLyrics(track.id, st?.status === 'failed')}>Transcribe (on this computer)</button></div>
        )}
        {(st?.status === 'queued' || st?.status === 'running') && <div className="text-xs text-ink-300">Transcribing… {Math.round((st.progress ?? 0) * 100)}% (the first run downloads the speech model once)</div>}
        {st?.status === 'ready' && (
          <>
            <div className="text-[10px] text-ink-400">
              {words.length} words · {st.data?.model} · from the {st.data?.source === 'vocals' ? 'vocal stem' : 'full mix'}{st.data?.edited ? ' · edited' : ''}.
              Each line: start, end (seconds), word, confidence. Fix wrong words or times; lines you change are marked as verified.
              Sung lyrics are hard to transcribe, so wordplay only uses words above its confidence bar.
            </div>
            <textarea className="input h-80 font-mono text-[11px]" value={text ?? ''} onChange={(e) => setText(e.target.value)} spellCheck={false} />
            <div className="flex items-center gap-2">
              <button className="btn btn-on-b" onClick={save}>Save corrections</button>
              <button className="btn" onClick={() => void ensureLyrics(track.id, true)}>Re-transcribe</button>
              <span className="flex-1" />
              <span className="text-[10px] text-ink-400">{words.length ? `${fmtTime(words[0].start)} – ${fmtTime(words[words.length - 1].end)}` : ''}</span>
              <button className="btn" onClick={onClose}>Close</button>
            </div>
          </>
        )}
        {st?.status !== 'ready' && <div className="flex justify-end"><button className="btn" onClick={onClose}>Close</button></div>}
      </div>
    </div>
  );
}
