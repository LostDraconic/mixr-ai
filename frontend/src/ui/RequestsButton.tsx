/** DJ booth side of crowd requests: header button with a live badge, pop-up panel, QR share. */
import QRCode from 'qrcode';
import { useEffect, useRef, useState } from 'react';
import { api, RequestsState, SongRequest } from '../api';
import { rt } from '../app/runtime';
import { trackById, useStore } from '../state/store';

const ago = (t: number) => { const s = Math.max(0, Date.now() / 1000 - t); return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`; };
const ORDER: Record<SongRequest['status'], number> = { new: 0, seen: 1, queued: 2, played: 3, declined: 4 };

export function RequestsButton() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<RequestsState | null>(null);
  const [qr, setQr] = useState('');
  const [event, setEvent] = useState('');
  const [busy, setBusy] = useState(false);
  const lastMax = useRef<number | null>(null);
  const openRef = useRef(open); openRef.current = open;

  const refresh = async () => {
    try {
      const d = await api.requests();
      setData(d);
      const max = d.requests.reduce((m, r) => Math.max(m, r.id), 0);
      if (lastMax.current !== null && max > lastMax.current) {
        const fresh = d.requests.filter((r) => r.id > lastMax.current! && r.status === 'new');
        if (fresh.length && !openRef.current) useStore.getState().notify(`🎶 Request${fresh.length > 1 ? `s (${fresh.length})` : ''}: ${fresh[0].text}${fresh[0].guest ? ` — from ${fresh[0].guest}` : ''}`);
      }
      lastMax.current = max;
      if (openRef.current && d.requests.some((r) => r.status === 'new')) void api.requestsSeen();
      // a requested song that is playing on air counts as played
      for (const r of d.requests) {
        const id = r.track?.id;
        if (!id || r.status === 'played' || r.status === 'declined') continue;
        if (rt.decks?.some((dk) => dk.track?.id === id && dk.isPlaying())) void api.requestStatus(r.id, 'played');
      }
    } catch { /* backend restarting */ }
  };

  useEffect(() => { void refresh(); const t = window.setInterval(refresh, 3000); return () => window.clearInterval(t); }, []);
  useEffect(() => { if (data && !event) setEvent(data.event); }, [data]);
  const url = data?.share.urls[0] ?? '';
  useEffect(() => { if (url) QRCode.toDataURL(url, { margin: 1, width: 240, color: { dark: '#07080b', light: '#ffffff' } }).then(setQr).catch(() => setQr('')); else setQr(''); }, [url]);
  useEffect(() => { if (open && data?.requests.some((r) => r.status === 'new')) void api.requestsSeen().then(refresh); }, [open]);

  const newCount = data?.requests.filter((r) => r.status === 'new').length ?? 0;
  const pending = data?.requests.filter((r) => r.status !== 'played' && r.status !== 'declined').length ?? 0;
  const setStatus = async (r: SongRequest, s: SongRequest['status']) => { await api.requestStatus(r.id, s); await refresh(); };
  const toggle = async () => {
    setBusy(true);
    try { await api.requestSettings({ accepting: !data?.accepting, event }); await refresh(); }
    catch (e) { useStore.getState().notify(`Could not start the request page: ${e}`, 'error'); }
    setBusy(false);
  };
  const load = async (r: SongRequest, deck: 0 | 1) => {
    const t = trackById(r.track!.id);
    if (!t) return;
    await rt.start(); await rt.decks[deck].load(t);
    if (r.status !== 'played') await setStatus(r, 'queued');
  };
  const queue = async (r: SongRequest) => {
    const st = useStore.getState();
    if (r.track && !st.ai.queue.includes(r.track.id)) st.setAi({ queue: [...st.ai.queue, r.track.id] });
    st.notify(`Added “${r.track?.title}” to the AI DJ queue`);
    await setStatus(r, 'queued');
  };
  const list = [...(data?.requests ?? [])].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.created - a.created);

  return (
    <div className="relative">
      <button className={`btn relative ${data?.accepting ? 'border-mint/60 text-mint' : ''}`} onClick={() => setOpen(!open)} title="Song requests from the crowd">
        🙋 REQUESTS{pending ? <span className="num ml-0.5 text-ink-300">{pending}</span> : null}
        {newCount > 0 && <span className="pulse-hot absolute -right-2 -top-2 flex h-5 min-w-5 items-center justify-center rounded-full bg-hot px-1 text-[10px] font-black text-white">{newCount}</span>}
      </button>
      {open && (
        <div className="panel fade-in absolute right-0 top-9 z-50 flex max-h-[80vh] w-[440px] flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-ink-700 p-3">
            <div>
              <div className="text-sm font-black text-white">Song requests</div>
              <div className="text-[10px] text-ink-400">Guests on the same Wi-Fi scan the code to send requests</div>
            </div>
            <button className={`btn ${data?.accepting ? 'btn-on-b' : ''}`} disabled={busy} onClick={toggle}>{data?.accepting ? '● Taking requests' : 'Start taking requests'}</button>
          </div>
          {data?.accepting && data.share.running && (
            <div className="flex gap-3 border-b border-ink-700 p-3">
              {qr ? <img src={qr} alt="QR code for the request page" className="h-28 w-28 rounded-md bg-white p-1" /> : <div className="h-28 w-28 rounded-md bg-ink-800" />}
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <input className="input" value={event} maxLength={60} placeholder="Event name shown to guests" onChange={(e) => setEvent(e.target.value)} onBlur={() => void api.requestSettings({ event })} />
                <div className="num truncate rounded bg-ink-850 px-2 py-1 text-[11px] text-deckA" title={url}>{url}</div>
                <div className="flex gap-1">
                  <button className="btn flex-1" onClick={() => { void navigator.clipboard.writeText(url).then(() => useStore.getState().notify('Request link copied')); }}>Copy link</button>
                  <button className="btn flex-1" onClick={() => window.open(url, '_blank')}>Open page</button>
                </div>
                {data.share.urls.length > 1 && <div className="truncate text-[9px] text-ink-500" title={data.share.urls.join('\n')}>Other networks: {data.share.urls.slice(1).join(', ')}</div>}
              </div>
            </div>
          )}
          <div className="min-h-[80px] flex-1 overflow-y-auto">
            {!list.length && <div className="p-6 text-center text-xs text-ink-400">{data?.accepting ? 'No requests yet — show guests the QR code.' : 'Turn requests on to get a link and QR code for your guests.'}</div>}
            {list.map((r) => {
              const done = r.status === 'played' || r.status === 'declined';
              return (
                <div key={r.id} className={`border-b border-ink-800 px-3 py-2 ${done ? 'opacity-45' : ''} ${r.status === 'new' ? 'bg-deckB/10' : ''}`}>
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-bold text-white">{r.text}</div>
                      <div className="text-[10px] text-ink-400">
                        {r.guest ? <b className="text-ink-200">{r.guest}</b> : 'Someone'} · {ago(r.created)}
                        {r.track ? <span className="ml-1 text-mint">· in your library{r.match_id ? ' (matched)' : ''}</span> : <span className="ml-1 text-amber">· not in your library</span>}
                      </div>
                      {r.note && <div className="mt-0.5 text-[11px] italic text-ink-300">“{r.note}”</div>}
                    </div>
                    <span className={`chip shrink-0 ${r.status === 'queued' ? 'border-deckA text-deckA' : r.status === 'played' ? 'border-mint text-mint' : r.status === 'declined' ? 'border-hot text-hot' : ''}`}>{r.status === 'queued' ? 'up next' : r.status}</span>
                  </div>
                  {!done && (
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {r.track && <><button className="btn btn-a !py-0" onClick={() => void load(r, 0)}>Load A</button><button className="btn btn-b !py-0" onClick={() => void load(r, 1)}>Load B</button><button className="btn !py-0" onClick={() => void queue(r)}>＋ AI queue</button></>}
                      <button className="btn !py-0 text-mint" onClick={() => void setStatus(r, 'played')}>✓ Played</button>
                      <button className="btn !py-0 text-hot" onClick={() => void setStatus(r, 'declined')}>✕ Decline</button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {!!list.length && (
            <div className="flex justify-end gap-1 border-t border-ink-700 p-2">
              <button className="btn" onClick={() => void api.requestsClear(true).then(refresh)}>Clear played & declined</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
