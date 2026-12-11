# MIXR AI

**Your Music. Your Mix. Your Rules.**

MIXR AI is two-deck DJ software with a real audio engine and an AI DJ that analyses your music, plans
transitions (bass swaps, echo outs, drop switches, loop rolls, quick cuts, acapella mashups and creative
combinations), and performs them. While it plays you can watch the decks, EQ knobs, filters and crossfader move.
You can switch the AI off and mix by hand at any time.

Everything you hear comes from one deterministic DSP engine. The "AI" consists of music-analysis models and DSP
(librosa, Demucs) plus a planner that scores candidate transitions. No language model is involved, and nothing is
faked with animations.

**Website and public downloads:** https://lostdraconic.github.io/#download.

---

## Install the desktop app

### macOS 15+ (Apple Silicon or Intel)

1. Download the `.dmg` for your Mac. In **Apple menu → About This Mac**, an Apple chip means **Apple Silicon**
   (`arm64`); an Intel processor means **Intel** (`x64`).
2. Open the DMG, drag **MIXR AI** to **Applications**, eject the disk image, and open the app from Applications.
3. If macOS blocks it, try opening the app once, then go to **System Settings → Privacy & Security → Open Anyway**.
   The app is signed locally for Apple Silicon and is not notarized by Apple.

The installer bundles the analysis engine and interface. Your data is saved in
`~/Library/Application Support/MIXR AI/data`; music imported into your library lives in `~/Music/MIXR AI`.
If guests can't reach song requests on the same Wi-Fi, allow MIXR's local network access when macOS prompts.

### Windows 10/11 (64-bit)

**Install:** run `MIXR-AI-Setup-<version>.exe` (in `desktop\dist\` after building). It installs per-user with no admin
rights, lets you choose the folder, and adds Start-menu and desktop shortcuts. Python and Node are not needed: the
analysis engine and interface are bundled.

- **Unsigned installer.** Windows SmartScreen will say "Windows protected your PC". Click **More info → Run anyway**.
  Removing that warning requires buying a code-signing certificate.
- **Data location.** Your library, analysis cache, playlists and sets are stored in `%APPDATA%\MIXR AI\data`. They
  survive updates and uninstalls.

Both desktop builds use MIXR's built-in DSP stem separation and open a native **Save** dialog for exported mixes.
`F11` toggles fullscreen; `Cmd+Shift+F12` (Mac) or `Ctrl+Shift+F12` (Windows) opens the developer tools.

## Import from Spotify

In the desktop **Library**, choose **Import Spotify playlist** and paste any public Spotify playlist link.
Public links need no Spotify sign-in or client ID. MIXR checks up to 100 items, depending on how many Spotify's public page returns.
To import a playlist you own or collaborate on through Spotify sign-in, turn on that option in the dialog,
enter a Spotify Web API client ID and register the loopback redirect URI shown. Spotify requires Premium to own
a development-mode app.

MIXR matches tracks against your local library, then uses Jamendo to download matching recordings that are
available for download and remix. No Jamendo setup is needed. Downloads are added as local files, and the
results list their source and license alongside any skips. Spotify audio and previews are never downloaded.

For a single song, open **Downloads**, paste its Spotify track link and click **Download song**. The same tab
lists tracks saved by both song and playlist imports and lets you load them directly onto either deck.

## Song requests from the crowd

Click **🙋 REQUESTS** in the header, then **Start taking requests**. You get a link and a **QR code** for your
guests (show it on a second screen, print it, or post it). Guests on the **same Wi-Fi** open it on their phone,
search your crate or type any song, add their name and a message, and send it. No app or account is needed.

- **What you see:** new requests pop up as a notification, and the button shows a red badge with the count.
- **What you can do with each request:** load it onto Deck A or B, add it to the AI DJ queue, or mark it Played or
  Declined.
- **Matching:** a typed request ("blinding lights weeknd") is matched to a track in your library when one fits.
  Otherwise it's marked *not in your library*.
- **Guest view:** guests see their own requests update live: *sent → seen → up next → played ✓* or *not tonight*.
  A request whose song plays on air is marked played automatically.
- **Safety:**
  - The guest page runs on its own port (8780 by default) and can only search titles, send requests and check
    the sender's own requests. Your files, library and settings are never reachable from it.
  - Each phone is limited to 6 requests per 10 minutes, and repeated requests for the same song are merged.
- **First time on Windows:** Windows Firewall asks whether *MIXR AI* may communicate on networks. Allow
  **Private networks**, or phones can't reach the page. Public Wi-Fi often blocks phones from talking to each
  other, so use a home/venue network or your laptop's mobile hotspot.
- **Same network only:** guests outside the network (on mobile data) can't reach the page. That would need an
  internet tunnel, which MIXR doesn't include.

## DJ controllers & sound cards

Plug in a USB DJ controller and MIXR detects it, with no restart needed. It picks a mapping by the device name,
lights the controller's LEDs, and switches audio to the controller's built-in sound card when one with a matching
name exists. The **Controllers** tab and the 🎛 chip in the header show the status.

**Built-in mappings** (11):

| Brand | Models |
|---|---|
| Pioneer DJ | DDJ-FLX4, DDJ-400, DDJ-200, DDJ-SB2, DDJ-SB3 |
| Hercules | DJControl Inpulse 200, Inpulse 300, Inpulse 500, Starlight |
| Numark | Mixtrack Platinum FX, Mixtrack Pro FX |

A mapping covers play/cue/sync, jog wheels (touch the platter to scratch, turn the rim to bend), the 14-bit tempo
fader with soft takeover (the tempo never jumps when you first touch it), channel faders, EQ, filter, crossfader,
headphone cue, browse and load, hot cues and loops, as far as each controller has them.

**Any other MIDI controller** (Reloop, Denon, Traktor MIDI-mode, Behringer, Akai…) has two routes:

- **MIDI Learn.** In Controllers, click *Learn* next to an action and move the control. MIXR detects whether it is
  a button, a fader, a 14-bit fader pair or an endless encoder.
- **Import a Mixxx mapping.** Mixxx's community has mappings for hundreds of controllers. Download the
  controller's `.midi.xml` from the Mixxx repository (`res/controllers`) and click *Import Mixxx mapping*.
  Standard controls translate exactly; jog wheels, pads and similar are recognised by name. Use Learn for
  anything missing.

Custom mappings are saved in your library and can be exported or imported as JSON.

### Hercules DJControl Inpulse 300 / 300 MK2

1. **Close Serato DJ Lite, DJUCED or VirtualDJ first.** Windows lets only one program use a MIDI controller at a
   time. If another program has it open, MIXR shows a red notice with a **Retry** button.
2. Plug the Inpulse in. MIXR recognises it, sends its start-up messages, and asks it to report every knob and fader
   position, so the screen matches the hardware.
3. Open **Controllers → Run 2-minute setup wizard**. It asks you to press and move each control once and records
   exactly what your unit sends. This matters for the **MK2**: Hercules does not publish its MIDI layout, and the
   built-in mapping follows the original Inpulse 300's documented layout (it was used by Mixxx). The wizard also
   detects which way your tempo fader runs. The result is saved and picked automatically next time.
4. **Sound:** for the Inpulse sound card, choose it as *Master output* (Controllers → Sound card). Set
   *Headphones* to *Controller outputs 3-4*, or to *Separate output device* if Windows shows the Inpulse as two
   stereo devices.

**Supported on the Inpulse:**

- **Decks:** Play, Cue (CDJ-style), Sync, headphone Cue, Load.
- **Jog wheels and scratching:**
  - Vinyl (scratch) mode with its LED.
  - The top of the platter scratches when Vinyl is on.
  - The rim bends the pitch.
  - Shift + platter does a fast search.
- **Tempo:** the 14-bit tempo fader with soft takeover.
- **Mixer:** channel faders, 3-band EQ, filter, gain, crossfader, browse knob.
- **Loops:** Loop In (4-beat loop), Loop Out, Shift = halve/double.
- **Shift functions:** Shift + Play = stutter, Shift + Cue = play from the start.
- **Pads:** Hot Cue (Shift = delete), Roll (⅛–16 beats), Beat Jump (±1/2/4/8) and FX (echo/delay/reverb). Pad
  LEDs light.
- **Lights:** VU meters on the controller, plus the **beatmatch guide**: the tempo and phase arrows show which deck
  to speed up or slow down and which to nudge forward or back.

**Not supported yet:** the Sampler, Slicer and Toneplay pad modes, and the MK2's Stems/ScratchBank pad modes.

All of this was tested with a simulated Inpulse 300 MK2 (including an MK2 that sends different notes from the MK1)
and with automated tests, but not on physical hardware.

**Headphone cueing.** Each channel has a 🎧 CUE button, and the mixer has *Cue mix* and *Phones* knobs. Choose
where the headphones play in Controllers → Sound card:

- **Controller outputs 3-4** is the standard for controllers with a 4-channel sound card. The master plays on 1-2.
- **Separate output device** suits controllers that appear as two stereo devices, or a second USB interface.
- **Split** puts the cue in the left ear and the master in the right, for a laptop with a splitter cable.

**Limits:**

- The built-in mappings come from the controllers' published MIDI layouts, cross-checked against the
  community-maintained Mixxx mappings (MIDI addresses only). They were tested with a simulated controller, not
  physical hardware.
- If a control moves the wrong way, use *Flip tempo fader direction*, the jog sensitivity slider, or re-learn it.
- Controllers that use HID instead of MIDI (for example Traktor Kontrol S2/S4 MK3 in native mode) are not
  supported. Most have a MIDI mode.
- Standalone rekordbox/Serato *hardware locks* don't matter here: MIXR talks to the controller directly.

## Build and publish installers

**Windows** (after `scripts\setup.ps1`):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build-exe.ps1
```

The build produces `desktop\dist\MIXR-AI-Setup-<version>.exe`. Add `-Portable` to get a single no-install `.exe` instead.

**macOS** (native Python 3.12 and Node.js 22 on the target Mac architecture):

```sh
bash scripts/build-dmg.sh
bash scripts/smoke-dmg.sh arm64  # use x64 on an Intel Mac
```

The build outputs `desktop/dist/MIXR-AI-<version>-mac-<arch>.dmg`. The smoke check mounts the image, copies the
app out, verifies its signature and architecture, and checks that it opens, analyses an M4A and plays it on a deck.

Both builds use the same components:

1. Vite builds the interface.
2. PyInstaller freezes the FastAPI/librosa backend into `mixr-backend` (`mixr-backend.exe` on Windows).
3. electron-builder wraps both in an Electron shell (`desktop\main.js`). The shell starts the engine on a free local
    port, waits until it is healthy, opens the window, and stops the engine when you quit.

The **Desktop installers** workflow builds both DMGs and the Windows installer. After all three builds pass on
`main`, it publishes the installers to `LostDraconic/LostDraconic.github.io`, checks that each download works
without signing in, and updates the public landing page and browser app. Update `desktop/package.json`'s version
when shipping a new desktop build. Existing published installers for the same version are kept; website and
browser-app changes can still go live without a desktop version bump.

One-time setup: add an Actions secret named `WEBSITE_PUBLISH_TOKEN` in `LostDraconic/mixr-ai`. Use a fine-grained
personal access token scoped to `LostDraconic/LostDraconic.github.io` with **Contents: Read and write**, issued by
an account allowed to push to its `main` branch. The public repository must publish Pages from `main` at the
repository root. Without the secret, CI still builds the installers and skips publishing. After adding it, run
**Desktop installers** manually on `main` to publish the current version.

---

## Developer setup (Windows)

Requirements: **Windows 10/11**, **Python 3.10–3.12** (3.13+ is not yet supported by numba/torch) and **Node.js 18+**.

```powershell
winget install Python.Python.3.12
winget install OpenJS.NodeJS.LTS
```

From the `mixr-ai` folder:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```

To also get real AI stem separation (Demucs, ~1 GB of downloads, needed for good acapella mashups), add `-Stems`:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1 -Stems
```

Start the app. It opens http://127.0.0.1:8765 in your browser; Chrome and Edge are recommended.

```powershell
scripts\start.bat
```

Click **Click to start the audio engine**. Browsers only allow audio after a click.

### First 5 minutes
1. **Library → Upload music.** You can also drag MP3/WAV/FLAC/OGG/M4A files onto the library. Each track is analysed
   in the background (progress bar per track) and the result is cached in SQLite, so it's never analysed twice.
   No music to hand? **Add demo tracks** synthesises 8 original test songs (house, EDM, drum & bass, hip-hop, rock,
   chill, a 3/4 waltz).
2. **Transition Lab:** pick Song A and Song B and click **GENERATE AI TRANSITION**. You get three plans, each
   rendered through the engine offline. Press **▶ Preview** to hear real processed audio, read why each was chosen,
   then **Perform live**, **Edit** it in the timeline, or **Save preset**.
3. **AI DJ:** queue tracks (the **AI** button in the library, or **Setlist → Send to AI DJ queue**), pick a DJ
   personality and press **START AI DJ**. **TAKE OVER** (or `Esc`) freezes every control where it is and hands you the decks.
4. **Manual DJ:** drag tracks onto the decks and use play/cue/sync, the jog wheels (centre = scratch, rim = pitch
   bend), hot cues, loops, EQ, filter, FX and the crossfader.

### Keyboard
| Key | Action |
|---|---|
| `Q` / `W` / `E` | Deck A play · cue · sync |
| `P` / `O` / `I` | Deck B play · cue · sync |
| `1`–`4` / `7`–`0` | Hot cues A / B (Shift = delete) |
| `Z` / `M` | 4-beat loop A / B |
| `←` `→` | Crossfader |
| `R` | Record · `F` fullscreen · `Esc` AI take-over |

Alt-click a loop button to roll it momentarily (slip mode).

### Development
```powershell
powershell -ExecutionPolicy Bypass -File scripts\dev.ps1     # backend with reload + Vite on http://localhost:5173
powershell -ExecutionPolicy Bypass -File scripts\test.ps1    # all automated tests (add -SkipE2E to skip the browser)
```

---

## Architecture

```
frontend (React + TypeScript + Zustand + Tailwind)          backend (Python, FastAPI)
┌──────────────────────────────────────────────┐           ┌──────────────────────────────────┐
│ UI: waveforms (canvas), decks, mixer, panels │  REST     │ analysis.py  librosa + own DSP    │
│ app/director.ts   AI DJ (auto/co/manual)     │◄────────► │ stems.py     Demucs | DSP fallback│
│ brain/            analysis-driven planner    │           │ db.py        SQLite cache, lists  │
│ audio/executor.ts plan → sample-timed events │           │ main.py      upload, jobs, API    │
│ audio/engine.ts   Web Audio graph (live AND  │           └──────────────────────────────────┘
│                   OfflineAudioContext)       │
│ AudioWorklets: deck (DeckCore), limiter, rec │
└──────────────────────────────────────────────┘
```

**One engine for everything.** `MixEngine` builds the same graph on a live `AudioContext` and on an
`OfflineAudioContext`. Transition previews, the timeline editor and full-set exports therefore render through
exactly the code you hear live.

**Signal chain per deck:** deck worklet → gain/trim (auto loudness normalisation to −14 LUFS) → 3-band isolator
EQ (Linkwitz–Riley 4th order, so the bands sum flat and a kill really is −∞) → low-pass/high-pass filter →
channel fader → crossfader → master → look-ahead brick-wall limiter (−0.5 dBFS) → recorder → output. The echo,
delay and reverb sends tap pre-fader and return post-fader, so tails ring on after a fader cut.

**Deck worklet (`DeckCore`)** does the following:
- sample-accurate event queue (play/stop/seek/loop/tempo ramps/spins/stem gains at exact frames)
- pitch-preserving time stretching (WSOLA, grain-centred, transparent at ratio 1)
- vinyl-mode cubic resampling for key-lock off, scratching, backspins and brakes
- click-free jumps and loops
- stem playback with per-stem gain ramps

**Timing.** Plans are expressed in beats of a master tempo map. The outgoing deck runs at master/outBPM and the
incoming deck at master/inBPM, so both advance one beat per master beat. They stay phase-locked even while the
tempo glides from one song's BPM to the other's. Every event is scheduled in audio-clock frames, never with UI timers.

**The AI DJ brain (`brain/planner.ts`)**:
1. It finds transition windows: 8-bar phrase starts for blends, and phrase or section ends for cuts. Windows are
   scored on outro-ness and on whether a vocal line is still running across the cut.
2. It finds entry points in the incoming song: the intro phrase, the first drop, the first chorus, or the phrase
   after the intro.
3. It instantiates every allowed technique on every window and validates each plan (timing, track bounds,
   earliest start).
4. It scores each plan on nine criteria: tempo, harmony (Camelot), energy, phrase alignment, vocal overlap,
   genre, window quality, desired energy direction and style preference. A drop-priority bonus is added on top.
5. It picks one plan. The creativity setting flattens the choice distribution; Transition Lab returns three
   distinct techniques.

---

## Feature status

Legend: ✅ working and covered by automated tests · 🟡 working, with known limitations · ⏳ planned

### Manual DJ
| Feature | Status | Notes |
|---|---|---|
| Two decks: play, pause, CDJ-style cue, seek | ✅ | |
| Pitch fader ±8/16/50 %, key lock | ✅ | WSOLA stretching is clean to about ±8 %; artefacts grow beyond that |
| Beat + bar-phase sync | ✅ | Aligns downbeats, not just beats; half and double time handled |
| Jog wheel scratch / pitch bend, backspin, brake | ✅ | Mouse-driven |
| 8 hot cues per deck (saved), loops ½–8 beats, ÷2 ×2, rolls with slip | ✅ | Quantised to the beat grid |
| 3-band kill EQ, gain, HP/LP filter, faders, crossfader with 3 curves | ✅ | |
| Echo (tempo-synced), delay, reverb sends; master; limiter; VU meters | ✅ | |
| Live stem mutes (vocals/drums/bass/other) | ✅ | Needs separated stems |
| Headphone cueing on a second output | ⏳ | Browsers expose one output; needs a native/Electron build |
| MIDI controllers | ⏳ | |

### Analysis (backend)
| Feature | Status | Measured on the synthetic test songs |
|---|---|---|
| BPM, beat grid, variable-tempo detection | ✅ | BPM exact to <0.05 on all 8; 95 % of beats within 12 ms; tempo drift detected |
| Downbeats, time signature (4/4, 3/4), 8-bar phrases | ✅ | Downbeats within 15 ms; 3/4 recognised |
| Key + Camelot | 🟡 | 6/8 exact; the other 2 off by one wheel step (still mix-compatible). Real recordings will be less accurate |
| Loudness (BS.1770 LUFS), energy 1–10, energy curve | ✅ | LUFS matches the EBU reference tone exactly |
| Sections (intro/verse/chorus/build/drop/breakdown/outro), repeats, drops, builds | 🟡 | Drops found to the bar on all EDM tests. Labels are heuristic, so expect mistakes on unusual songs |
| Vocal activity per bar | 🟡 | DSP estimate without stems; switches to the real Demucs vocal stem when separated |
| Manual BPM / key / downbeat correction (kept on re-analysis) | ✅ | |
| Stem separation | ✅ Demucs htdemucs (`-Stems`) · 🟡 DSP fallback | The fallback (HPSS + mid/side masks) always sums back to the mix but separates vocals only roughly |
| Essentia / madmom | ⏳ | Essentia has no Windows wheels and madmom doesn't support current Python, so librosa plus MIXR's own DSP is used instead |

### AI DJ
| Feature | Status |
|---|---|
| Phrase-aligned beatmatched blend with tempo glide and gradual EQ handover | ✅ |
| Bass swap on the phrase | ✅ |
| Echo out into drop (tempo-synced echo processing the outgoing audio) | ✅ |
| Build-up → drop switch (HP sweep, noise riser, reverb throw, optional roll) | ✅ |
| Hip-hop quick cut, optional backspin or echo | ✅ |
| Loop roll 4 → 2 → 1 → ½ beats with filter sweep | ✅ |
| Acapella mashup (incoming vocals over the outgoing instrumental, then an instrumental swap) | ✅ needs stems on both songs and compatible keys |
| Creative combinations: echo + bass swap, filter sweep + drop, roll + cut, vocal/instrumental blend, backspin + drop, reverb + tempo jump | ✅ |
| Fallback crossfade when analysis is missing | ✅ |
| 6 DJ personalities plus custom sliders and technique toggles | ✅ |
| Autopilot / Copilot (approve one of three) / Manual (recommendations) | ✅ |
| Take-over at any moment | ✅ |
| Automatic track selection | ✅ |
| Transition Lab: three plans, real offline previews, reasons, regenerate safer/wilder, presets | ✅ |
| Timeline editor: drag automation, re-render and hear on release, shift start/cue, align drop, length, add lanes | ✅ |
| Setlist generator: 5 energy shapes, locked positions, energy-curve chart | ✅ |
| **Timing intelligence**: protected moments (drops, repeated choruses/hooks, build-ups, peak-energy runs, vocal verses); never ends one halfway; knows when it is about to skip a drop or chorus; rewards leaving right as one finishes | ✅ |
| Lyric-aware timing: once a chorus has sung its last line, its instrumental tail can be left; never stops a deck in the middle of a transcribed word | ✅ with lyrics |
| Mix length: Quick, Balanced, Full experience, Adaptive AI (recognisable songs play longer, repetitive or fading ones leave sooner); never leaves a song within 30 s | ✅ |
| Build-to-drop / fake-out only when the incoming drop hits at least as hard as the outgoing one | ✅ |
| **Wordplay transitions** from real word timestamps: phrase hand-off, matching word, repeated word, thematic link, call and response; Natural / Creative / Wild; B enters on its own beat so the landing word sits in its groove; optional echo on the hand-off word | ✅ desktop app |
| Lyrics: local Whisper transcription (no upload), confidence per word, view/correct in the library (♪) | ✅ desktop app |
| Double drop, fake-out drop, tease → echo cut, tempo bridge (looped bar while the tempo glides) | ✅ |
| Variety across a set (recently used techniques rank lower), effect-stacking penalty, two-step look-ahead track selection, no two long quiet intros in a row | ✅ |
| NEXT TRANSITION panel: the plan's real steps, why, regenerate, earlier/later, skip to next, change technique, check audio | ✅ |
| 👍/👎 ratings on transitions, used to bias future technique choice | ✅ |
| Technical checks on rendered previews: clipping, loudness jump, unintended silence, incoming beat alignment, bass stacking | ✅ |

### Recording and export
| Feature | Status |
|---|---|
| Record the master output (post-limiter) → WAV 16-bit / MP3 320 | ✅ |
| Offline render of a whole planned set (faster than real time) → WAV / MP3 | ✅ |
| Clipping protection (look-ahead limiter, tested to never exceed the ceiling) | ✅ |

---

## Tests

`scripts\test.ps1` runs three suites:

- **Backend (pytest, 49 tests).** Analysis accuracy against synthesised songs with exact ground truth: BPM,
  beat grid, downbeats, phrases, meter, drops, key, vocals, LUFS reference and tempo drift. Also covered: a
  failed stage not breaking a track, manual regridding, upload/caching/duplicates, persistence across restarts,
  playlists, and the stem fallback summing back to the mix.
- **Frontend (vitest, 33 tests).** The DSP core: sample-accuracy, transparency at ratio 1, zero drift, phase lock
  through tempo ramps, pitch preservation, no systematic stretch lag, loops without clicks, backspin, stems and
  end of track. The limiter's ceiling. Crossfade/EQ/filter curves, the tempo-map maths, the planner (phrase
  alignment, bass-swap exclusivity, tempo-lock limits, half time, vocal avoidance, styles, creativity, mashup
  rules, fallback, roll scheduling) and the setlist generator (locks and energy shapes).
- **Browser (Playwright on your installed Edge/Chrome).** It loads the real app, renders every technique for 5 song
  pairs through the real worklets and measures the audio: limiter ceiling, kick alignment between decks (within
  15 ms), the incoming kick landing on the downbeat, bass clash, echo tails and stopped decks being silent. It also
  renders a full 3-track set offline (checking for gaps and clipping), runs a live Autopilot transition (decks
  swap, the crossfader travels, the master is recorded), and checks manual sync.
- **Transition acceptance (Playwright, `tests-e2e/transitions.spec.ts`).** Eight cases on real audio: a long
  build-up and drop, continuous hip-hop vocals, matching lyrics, compatible keys at different energy, 174 → 138 BPM,
  overlapping lead vocals, a chorus near the transition point, and broken beat detection. Two of the tracks carry
  Windows text-to-speech vocals on known downbeats (`backend/tools/make_vocal_fixtures.py`), transcribed by the
  real Whisper model. Each case writes the chosen time, reasons, steps, section verdict and audio checks to
  `frontend/test-results/transition-report.md` and saves the rendered preview WAV. For the wordplay case, Whisper
  transcribes the rendered preview to prove both "tonight"s are heard, in order, close together.

## Honest limitations

- The analysis was validated on synthesised songs, where the ground truth is exact. Real recordings with live
  drums, tempo changes, long ambient intros or unusual structures will sometimes be analysed wrongly. Use
  **✎ Fix** in the library to correct BPM, key or downbeat; corrections are kept.
- **Wordplay depends on transcription.** Whisper is a speech model; on sung, effected or dense vocals it mishears
  words and misses some (on the test tracks it heard "Hands up" as "so"/"stop", but with low confidence, which
  wordplay ignores). Wordplay only uses words above its confidence bar, and you can correct lyrics with ♪ in the
  library. Language defaults to English (`MIXR_LYRICS_LANG` to change). Transcription runs on the CPU: about
  15–30 s per song with the default `small` model (`MIXR_WHISPER_MODEL`), which downloads once (~460 MB). The
  browser version has no lyrics or wordplay.
- Thematic and call-and-response links use built-in word lists (money, night, party, love, ...), not a semantic
  language model, so they only catch common themes.
- Section labels come from the audio analysis (energy, repetition, drops, vocal activity). The planner derives
  pre-chorus, bridge and instrumental passages from those, but they are estimates, not ground truth.
- Whether a transition *sounds* great is a matter of taste. The tests prove timing, levels and that the effects
  really happen. Tune the style sliders to your ear.
- Demucs on a CPU takes roughly 0.5–2× the song's length to separate it. The first run also downloads the
  ~80 MB model. **Install MIXR in a short path (for example `C:\mixr-ai`).** PyTorch's DLLs can exceed Windows'
  260-character path limit from deep folders (`WinError 206`). When that happens MIXR logs the error and uses the
  DSP stems instead.
- The Demucs code path installed and was detected in development but could not *run* there, because the
  development folder was too deep (the path-length issue above). The DSP fallback was verified: its stems sum back
  to the mix within 0.015 %, and its vocal stem is 2.2× louder in vocal sections than in instrumental ones.
- Your audio files stay local. On request, song and playlist imports read Spotify track metadata and can look for separately
  downloadable recordings on Jamendo. Track analysis and mixing run on your computer.

## Data locations
- Library, analysis cache, playlists, sets and presets: `backend\data\` (SQLite `mixr.db` plus copies of your audio)
- Stems: `backend\data\stems\<hash>\*.flac`
- Set `MIXR_DATA` to move the data folder.
