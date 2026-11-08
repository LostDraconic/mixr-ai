import { useRef, useState } from 'react';
import { rt } from '../app/runtime';
import { download } from '../audio/exporters';
import { ACTION_LABEL, actionKey, LEARNABLE, Profile } from '../midi/types';
import { useStore } from '../state/store';
import { Slider, Toggle } from './controls';
import { SetupWizard } from './SetupWizard';

function bindingLabel(p: Profile, action: string, deck: number | null, param?: number): string | null {
  const b = p.bindings.find((x) => actionKey(x) === actionKey({ action: action as never, deck: deck as never, param }) && x.mode !== 'lsb');
  if (!b) return null;
  return `${b.type === 'note' ? 'Note' : 'CC'} ${b.number} · ch ${b.channel + 1}${b.mode === 'msb' ? ' (14-bit)' : b.mode === 'relative' ? ' (encoder)' : ''}`;
}

export function ControllersPanel() {
  const c = useStore((s) => s.controller);
  const a = useStore((s) => s.audioOut);
  const ready = useStore((s) => s.audioReady);
  const [, force] = useState(0);
  const [section, setSection] = useState(0);
  const [wizard, setWizard] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const m = rt.midi;
  const profile = m?.engine.profile;
  const profiles = m?.profiles ?? [];

  const learnRow = (deck: number | null, action: string, param?: number) => {
    const isLearning = c.learning && c.learning.action === action && c.learning.deck === deck && c.learning.param === param;
    const label = profile ? bindingLabel(profile, action, deck, param) : null;
    return (
      <div key={`${action}-${param ?? ''}`} className={`flex items-center gap-2 border-b border-ink-800 px-2 py-0.5 text-[11px] ${isLearning ? 'bg-deckB/15' : ''}`}>
        <span className="w-32 truncate text-ink-200">{ACTION_LABEL[action as keyof typeof ACTION_LABEL]}{param ? ` ${param}` : ''}</span>
        <span className={`num flex-1 truncate ${label ? 'text-mint' : 'text-ink-500'}`}>{isLearning ? 'Move or press the control now…' : label ?? 'not mapped'}</span>
        <button className={`btn !py-0 ${isLearning ? 'btn-on-b' : ''}`} disabled={!c.supported} onClick={() => m?.learn(isLearning ? null : { action: action as never, deck: deck as never, param })}>{isLearning ? 'Cancel' : 'Learn'}</button>
        {label && <button className="btn !px-1.5 !py-0" title="Remove mapping" onClick={() => { m?.removeBinding({ action: action as never, deck: deck as never, param }); force((x) => x + 1); }}>×</button>}
      </div>
    );
  };

  return (
    <div className="grid h-full grid-cols-[300px_1fr_280px] gap-3 overflow-hidden">
      {/* ---------------- device + profile */}
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto pr-1">
        <div className="label">Controller</div>
        {c.supported === false && <div className="rounded-md border border-hot/60 p-2 text-[11px] text-hot">{c.error}</div>}
        {c.supported && !c.inputs.length && <div className="rounded-md border border-ink-600 p-2 text-[11px] text-ink-300">No MIDI controller found. Plug in your controller (USB) — it is detected automatically, no restart needed.</div>}
        {c.activeName && (
          <div className="rounded-lg border border-mint/50 bg-mint/5 p-2">
            <div className="flex items-center gap-2"><span className="h-2 w-2 rounded-full bg-mint shadow-[0_0_8px_#3dffb0]" /><span className="text-sm font-bold text-white">{c.activeName}</span></div>
            <div className="mt-0.5 text-[10px] text-ink-300">Mapping: {c.profileName}</div>
            <button className="btn btn-on-b mt-2 w-full" onClick={() => setWizard(true)}>Run 2-minute setup wizard</button>
          </div>
        )}
        {!!c.busy?.length && (
          <div className="rounded-md border border-hot/60 bg-hot/10 p-2 text-[11px] text-hot">
            <b>{c.busy.join(', ')}</b> is open in another program (Serato DJ Lite, DJUCED, VirtualDJ, rekordbox…). Windows lets only one app use a controller at a time — close that app, then
            <button className="btn btn-hot ml-1 !py-0" onClick={() => m?.retry()}>Retry</button>
          </div>
        )}
        {wizard && <SetupWizard onClose={() => { setWizard(false); force((x) => x + 1); }} />}
        <label className="flex flex-col gap-1"><span className="label">Mapping profile</span>
          <select className="input" value={profile?.id ?? ''} onChange={(e) => { const p = profiles.find((x) => x.id === e.target.value); if (p) { m?.useProfile(p); force((x) => x + 1); } }}>
            {profiles.map((p) => <option key={p.id} value={p.id}>{p.source === 'custom' ? '★ ' : ''}{p.name}</option>)}
          </select></label>
        {profile && <div className="text-[10px] text-ink-400">{profile.bindings.length} controls mapped · {profile.leds.length || (profile.ledEcho ? 'echo' : 0)} LEDs · jog {profile.jogTicksPerRev} ticks/rev{profile.notes ? ` · ${profile.notes}` : ''}</div>}
        <div className="flex flex-wrap gap-1">
          <button className="btn" disabled={!c.supported} onClick={() => fileRef.current?.click()} title="Mixxx mappings exist for hundreds of controllers (mixxx.org → controller mappings)">Import Mixxx mapping</button>
          <button className="btn" disabled={!profile} onClick={() => profile && download(m!.exportProfile(), `${profile.name.replace(/[^\w]+/g, '_')}.mixr-mapping.json`)}>Export</button>
          {profile?.source === 'custom' && <button className="btn btn-hot" onClick={() => { if (profile && confirm(`Delete mapping "${profile.name}"?`)) void m!.deleteCustom(profile).then(() => force((x) => x + 1)); }}>Delete</button>}
          <input ref={fileRef} type="file" accept=".xml,.json" className="hidden" onChange={async (e) => {
            const f = e.target.files?.[0]; e.target.value = ''; if (!f || !m) return;
            try {
              if (f.name.endsWith('.json')) { const p = JSON.parse(await f.text()) as Profile; p.source = 'custom'; m.custom.unshift(p); m.useProfile(p); }
              else { const p = await m.importMixxxFile(f); useStore.getState().notify(`Imported ${p.name}: ${p.bindings.length} controls`); }
              force((x) => x + 1);
            } catch (err) { useStore.getState().notify(`Import failed: ${err}`, 'error'); }
          }} />
        </div>
        <div className="mt-1 flex flex-col gap-1.5">
          <Toggle on={c.ledFeedback} onChange={(v) => useStore.getState().setController({ ledFeedback: v })} label="LED feedback to the controller" />
          <Toggle on={c.vinylMode} onChange={(v) => { useStore.getState().setController({ vinylMode: v }); if (m) m.engine.vinylMode = v; }} label="Vinyl mode (touch platter to scratch)" />
          <Toggle on={c.pitchFlip} onChange={(v) => useStore.getState().setController({ pitchFlip: v })} label="Flip tempo fader direction" />
          <Slider label="Jog sensitivity" value={c.jogSensitivity} min={0.25} max={3} step={0.05} onChange={(v) => { useStore.getState().setController({ jogSensitivity: v }); if (m) m.engine.jogSensitivity = v; }} fmt={(v) => `${v.toFixed(2)}×`} />
        </div>
        <div className="label mt-2">MIDI ports</div>
        <div className="text-[10px] text-ink-400">{c.inputs.map((i) => <div key={i.id}>⇢ {i.name}</div>)}{c.outputs.map((o) => <div key={o.id}>⇠ {o.name}</div>)}{!c.inputs.length && !c.outputs.length && '—'}</div>
      </div>

      {/* ---------------- MIDI learn */}
      <div className="flex min-h-0 flex-col">
        <div className="mb-1 flex items-center gap-1">
          <span className="label mr-2">MIDI Learn</span>
          {LEARNABLE.map((s, i) => <button key={s.section} className={`btn !py-0 ${section === i ? 'btn-on-b' : ''}`} onClick={() => setSection(i)}>{s.section}</button>)}
          <span className="ml-auto text-[10px] text-ink-500">Click Learn, then move the knob/fader or press the button on your controller.</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-ink-700">
          {LEARNABLE[section].items.map((it) => learnRow(LEARNABLE[section].deck, it.action, it.param))}
        </div>
      </div>

      {/* ---------------- audio + monitor */}
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto pr-1">
        <div className="label">Sound card</div>
        {!ready && <div className="text-[10px] text-ink-400">Start the audio engine to choose outputs.</div>}
        {!a.sinkSupported && ready && <div className="text-[10px] text-amber">This browser cannot pick output devices — use the MIXR desktop app.</div>}
        <label className="flex flex-col gap-1"><span className="label">Master output</span>
          <select className="input" disabled={!ready || !a.sinkSupported} value={a.masterId} onChange={(e) => void rt.audio?.setMaster(e.target.value).catch((err) => useStore.getState().setAudioOut({ error: String(err) }))}>
            {a.devices.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select></label>
        <div className="text-[10px] text-ink-400">{a.maxChannels} output channels on this device</div>
        <label className="flex flex-col gap-1"><span className="label">Headphones (cue)</span>
          <select className="input" disabled={!ready} value={a.cueMode} onChange={(e) => void rt.audio?.setCue(e.target.value as never, a.cueDeviceId || a.devices[0]?.id)}>
            <option value="off">Off</option>
            <option value="quad" disabled={a.maxChannels < 4}>Controller outputs 3-4 {a.maxChannels < 4 ? '(needs a 4-channel output)' : ''}</option>
            <option value="device">Separate output device</option>
            <option value="split">Split: cue left / master right</option>
          </select></label>
        {a.cueMode === 'device' && (
          <select className="input" value={a.cueDeviceId} onChange={(e) => void rt.audio?.setCue('device', e.target.value)}>
            {a.devices.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select>
        )}
        <button className="btn" disabled={!ready} onClick={() => void rt.audio?.refreshDevices()}>Rescan audio devices</button>
        {a.error && <div className="text-[10px] text-hot">{a.error}</div>}
        <div className="label mt-2">MIDI monitor</div>
        <div className="min-h-[80px] flex-1 overflow-y-auto rounded-md border border-ink-700 p-1 font-mono text-[10px]">
          {c.log.map((l) => <div key={l.t + l.text} className={l.action ? 'text-ink-200' : 'text-ink-500'}>{l.text}{l.action ? <span className="text-mint"> → {l.action}</span> : ' (unmapped)'}</div>)}
          {!c.log.length && <div className="text-ink-500">Touch a control on your controller to see its messages here.</div>}
        </div>
      </div>
    </div>
  );
}
