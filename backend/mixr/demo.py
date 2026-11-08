"""Procedurally synthesize musically structured test songs with known ground truth.

Used by the automated tests and by anyone who wants to try MIXR before loading real music.
Every track is generated here, so there is nothing to license. Ground truth is written to
<name>.truth.json: bpm, downbeats, key, time signature, sections, vocal regions and drop time.

Usage: python tools/make_demo_tracks.py <output_dir>
"""
from __future__ import annotations

import json
import sys
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import soundfile as sf

SR = 44100
NOTE_FREQ = {"C": 261.63, "C#": 277.18, "D": 293.66, "D#": 311.13, "E": 329.63, "F": 349.23, "F#": 369.99, "G": 392.0, "G#": 415.3, "A": 440.0, "A#": 466.16, "B": 493.88}
NAMES = list(NOTE_FREQ)
MINOR = [0, 2, 3, 5, 7, 8, 10]
MAJOR = [0, 2, 4, 5, 7, 9, 11]


@dataclass
class Section:
    label: str
    bars: int
    kick: float = 1.0
    bass: float = 1.0
    hats: float = 1.0
    pad: float = 1.0
    vocal: float = 0.0
    riser: float = 0.0


@dataclass
class Song:
    name: str
    artist: str
    genre: str
    bpm: float
    root: str
    mode: str
    sections: list[Section]
    meter: int = 4
    groove: str = "four"  # four | hiphop | dnb | waltz | rock
    jitter: float = 0.0  # stddev of beat timing in seconds, for a human drummer
    seed: int = 1
    chords: list[int] = field(default_factory=lambda: [0, 5, 3, 4])


def kick(n=9000, f0=150.0, f1=46.0):
    t = np.arange(n) / SR
    f = f1 + (f0 - f1) * np.exp(-t * 30)
    return np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t * 7)


def snare(rng, n=7000):
    t = np.arange(n) / SR
    return (rng.standard_normal(n) * 0.7 * np.exp(-t * 24) + np.sin(2 * np.pi * 190 * t) * 0.5 * np.exp(-t * 30))


def hat(rng, n=1800):
    x = rng.standard_normal(n)
    x = np.diff(np.r_[0, x])  # crude high-pass
    return x * np.exp(-np.arange(n) / SR * 90) * 0.5


def add(buf, sig, at):
    i = int(at * SR)
    if i >= len(buf) or i < 0:
        return
    m = min(len(sig), len(buf) - i)
    buf[i:i + m] += sig[:m]


def saw(freq, n, harmonics=10):
    t = np.arange(n) / SR
    out = np.zeros(n)
    for h in range(1, harmonics + 1):
        if freq * h > SR / 2.2:
            break
        out += np.sin(2 * np.pi * freq * h * t) / h
    return out


def scale_freq(root, mode, degree, octave=0):
    steps = MINOR if mode == "minor" else MAJOR
    semis = steps[degree % 7] + 12 * (degree // 7)
    return NOTE_FREQ[root] * 2 ** (semis / 12 + octave)


def vocal_note(rng, freq, dur):
    """A formant-shaped voice-like tone with vibrato and syllabic amplitude."""
    n = int(dur * SR)
    t = np.arange(n) / SR
    vib = 1 + 0.012 * np.sin(2 * np.pi * 5.5 * t)
    phase = 2 * np.pi * np.cumsum(freq * vib) / SR
    out = np.zeros(n)
    formants = [(650, 1.0), (1100, 0.5), (2500, 0.25)]
    for h in range(1, 30):
        fh = freq * h
        if fh > 6000:
            break
        amp = sum(a * np.exp(-((fh - f) / 220.0) ** 2) for f, a in formants) + 0.03 / h
        out += amp * np.sin(phase * h)
    env = np.minimum(1, t / 0.02) * np.minimum(1, (dur - t) / 0.04)
    return out * np.maximum(env, 0)


def render(song: Song) -> tuple[np.ndarray, dict]:
    rng = np.random.default_rng(song.seed)
    beat = 60.0 / song.bpm
    total_bars = sum(s.bars for s in song.sections)
    length = int((total_bars * song.meter * beat + 2.5) * SR)
    L = np.zeros(length)
    R = np.zeros(length)
    k = kick()
    sn = snare(rng)
    h = hat(rng)
    t_bar = 0.0
    truth_secs = []
    vocal_regions = []
    drop_times = []
    bar_idx = 0

    def jit():
        return float(rng.normal(0, song.jitter)) if song.jitter else 0.0

    for sec in song.sections:
        sec_start = t_bar
        for b in range(sec.bars):
            chord_deg = song.chords[bar_idx // 2 % len(song.chords)] if song.meter == 4 else song.chords[bar_idx % len(song.chords)]
            bar_len = song.meter * beat
            mono = np.zeros(int((bar_len + 2) * SR))

            # drums
            if sec.kick > 0:
                if song.groove == "four":
                    for i in range(song.meter):
                        add(mono, k * sec.kick * (1.1 if i == 0 else 0.95), i * beat + jit())
                elif song.groove == "hiphop":
                    for pos, amp in ((0, 1.1), (1.75, 0.75), (2.5, 0.85)):
                        add(mono, k * sec.kick * amp, pos * beat)
                    for pos in (1, 3):
                        add(mono, sn * sec.kick * 0.55, pos * beat)
                elif song.groove == "dnb":
                    for pos, amp in ((0, 1.1), (2.5, 0.85)):
                        add(mono, k * sec.kick * amp, pos * beat)
                    for pos in (1, 3):
                        add(mono, sn * sec.kick * 0.65, pos * beat)
                elif song.groove == "waltz":
                    add(mono, k * sec.kick * 1.15, 0)
                    for pos in (1, 2):
                        add(mono, sn * sec.kick * 0.2, pos * beat)
                elif song.groove == "rock":
                    for pos, amp in ((0, 1.1), (2, 0.95)):
                        add(mono, k * sec.kick * amp, pos * beat + jit())
                    for pos in (1, 3):
                        add(mono, sn * sec.kick * 0.6, pos * beat + jit())
            if sec.hats > 0:
                subdiv = 2
                for i in range(song.meter * subdiv):
                    amp = 0.2 if i % 2 else 0.11
                    add(mono, h * sec.hats * amp, i * beat / subdiv + jit())

            # bass, locked to the chord root
            if sec.bass > 0:
                f = scale_freq(song.root, song.mode, chord_deg, -2)
                for i in range(song.meter * 2):
                    if i % 2 == 0 or song.groove in ("four",):
                        n = int(beat * 0.45 * SR)
                        tone = saw(f, n, 4) * np.exp(-np.arange(n) / SR * 3) * sec.bass * 0.42
                        add(mono, tone, (i + (1 if song.groove == "four" else 0) * 0.5) * beat / 2 if song.groove == "four" else i * beat / 2)

            # sustained chord pad
            stereo_pad = np.zeros((2, int((bar_len + 0.5) * SR)))
            if sec.pad > 0:
                n = int(bar_len * SR)
                env = np.minimum(1, np.arange(n) / (0.03 * SR)) * np.minimum(1, (n - np.arange(n)) / (0.05 * SR))
                for j, interval in enumerate((0, 2, 4)):
                    f = scale_freq(song.root, song.mode, chord_deg + interval, 0)
                    tone = saw(f, n, 8) * env * 0.075 * sec.pad
                    pan = [0.3, 0.7, 0.5][j]
                    stereo_pad[0, :n] += tone * np.sqrt(1 - pan)
                    stereo_pad[1, :n] += tone * np.sqrt(pan)

            # lead vocal: centered, moves in syllables
            if sec.vocal > 0:
                for i in range(song.meter):
                    for sub in range(2):
                        if rng.random() < 0.8:
                            deg = chord_deg + int(rng.choice([0, 2, 4, 7]))
                            f = scale_freq(song.root, song.mode, deg, -1)
                            v = vocal_note(rng, f, beat * 0.42) * 0.17 * sec.vocal
                            add(mono, v, (i + sub * 0.5) * beat)

            if sec.riser > 0:
                n = int(bar_len * SR)
                prog = (b + np.arange(n) / n) / sec.bars
                noise = np.diff(np.r_[0, rng.standard_normal(n)])
                add(mono, noise * (prog ** 2) * 0.12 * sec.riser, 0)

            start = t_bar
            add(L, mono, start)
            add(R, mono, start)
            add(L, stereo_pad[0], start)
            add(R, stereo_pad[1], start)
            t_bar += bar_len
            bar_idx += 1
        truth_secs.append({"label": sec.label, "start": round(sec_start, 3), "end": round(t_bar, 3)})
        if sec.vocal > 0:
            vocal_regions.append([round(sec_start, 3), round(t_bar, 3)])
        if sec.label == "drop":
            drop_times.append(round(sec_start, 3))

    x = np.stack([L, R], axis=1)
    x *= 0.89 / (np.abs(x).max() + 1e-9)
    nbars = bar_idx
    truth = {
        "name": song.name, "bpm": song.bpm, "key": f"{song.root} {song.mode}", "time_signature": song.meter,
        "downbeats": [round(i * song.meter * beat, 4) for i in range(nbars)],
        "first_downbeat": 0.0, "sections": truth_secs, "vocal_regions": vocal_regions, "drops": drop_times,
        "duration": round(len(x) / SR, 3), "jitter": song.jitter,
    }
    return x.astype(np.float32), truth


def club_structure(vocal=True):
    v = 1.0 if vocal else 0.0
    return [
        Section("intro", 16, kick=1, bass=0, hats=0.7, pad=0),
        Section("verse", 16, kick=1, bass=0.8, hats=0.7, pad=0.6, vocal=v),
        Section("build", 8, kick=0, bass=0, hats=1, pad=0.8, riser=1),
        Section("drop", 16, kick=1.1, bass=1.1, hats=1, pad=1),
        Section("breakdown", 8, kick=0, bass=0, hats=0.3, pad=1, vocal=v),
        Section("build", 8, kick=0, bass=0, hats=1, pad=0.8, riser=1),
        Section("drop", 16, kick=1.1, bass=1.1, hats=1, pad=1),
        Section("outro", 16, kick=1, bass=0.3, hats=0.7, pad=0),
    ]


def demo_songs() -> list[Song]:
    return [
        Song("Glass Horizon", "MIXR Demo", "house", 124.0, "A", "minor", club_structure(True), seed=11, chords=[0, 5, 3, 4]),
        Song("Neon Runner", "MIXR Demo", "house", 126.0, "E", "minor", club_structure(False), seed=12, chords=[0, 3, 5, 4]),
        Song("Afterglow Drive", "MIXR Demo", "edm", 128.0, "C", "major", club_structure(True), seed=13, chords=[0, 4, 5, 3]),
        Song("Cold Current", "MIXR Demo", "dnb", 174.0, "F", "minor", [
            Section("intro", 16, kick=0.6, bass=0, hats=1, pad=0.7),
            Section("build", 8, kick=0, bass=0, hats=1, pad=0.9, riser=1),
            Section("drop", 32, kick=1.1, bass=1.2, hats=1, pad=0.8),
            Section("breakdown", 16, kick=0, bass=0, hats=0.3, pad=1),
            Section("build", 8, kick=0, bass=0, hats=1, pad=0.9, riser=1),
            Section("drop", 32, kick=1.1, bass=1.2, hats=1, pad=0.8),
            Section("outro", 16, kick=0.7, bass=0.2, hats=0.6, pad=0.4),
        ], groove="dnb", seed=14, chords=[0, 5, 3, 4]),
        Song("Paper Crowns", "MIXR Demo", "hiphop", 92.0, "D", "minor", [
            Section("intro", 4, kick=0, bass=0.6, hats=0.4, pad=1),
            Section("verse", 16, kick=1, bass=1, hats=0.8, pad=0.5, vocal=1),
            Section("chorus", 8, kick=1.1, bass=1.1, hats=1, pad=1, vocal=1),
            Section("verse", 16, kick=1, bass=1, hats=0.8, pad=0.5, vocal=1),
            Section("chorus", 8, kick=1.1, bass=1.1, hats=1, pad=1, vocal=1),
            Section("outro", 8, kick=1, bass=0.8, hats=0.6, pad=0.7),
        ], groove="hiphop", seed=15, chords=[0, 3, 5, 6]),
        Song("Tin Roof Stomp", "MIXR Demo", "rock", 138.0, "G", "major", [
            Section("intro", 8, kick=1, bass=0.8, hats=0.7, pad=0.3),
            Section("verse", 16, kick=1, bass=1, hats=0.8, pad=0.6, vocal=1),
            Section("chorus", 16, kick=1.1, bass=1.1, hats=1, pad=1, vocal=1),
            Section("verse", 16, kick=1, bass=1, hats=0.8, pad=0.6, vocal=1),
            Section("chorus", 16, kick=1.1, bass=1.1, hats=1, pad=1, vocal=1),
            Section("outro", 8, kick=0.8, bass=0.5, hats=0.5, pad=0.5),
        ], groove="rock", jitter=0.006, seed=16, chords=[0, 3, 4, 3]),
        Song("Slow Tide", "MIXR Demo", "chill", 88.0, "F", "major", [
            Section("intro", 8, kick=0, bass=0.3, hats=0.2, pad=1),
            Section("verse", 16, kick=0.5, bass=0.5, hats=0.3, pad=0.8),
            Section("chorus", 16, kick=0.6, bass=0.6, hats=0.4, pad=1, vocal=0.7),
            Section("verse", 16, kick=0.5, bass=0.5, hats=0.3, pad=0.8),
            Section("outro", 8, kick=0, bass=0.3, hats=0.2, pad=0.8),
        ], groove="hiphop", seed=17, chords=[0, 4, 5, 3]),
        Song("Carousel 3-4", "MIXR Demo", "waltz", 150.0, "C", "major", [
            Section("intro", 8, kick=1, bass=0.5, hats=0.3, pad=0.5),
            Section("verse", 32, kick=1, bass=0.9, hats=0.5, pad=0.8),
            Section("chorus", 32, kick=1, bass=1, hats=0.6, pad=1),
            Section("outro", 8, kick=1, bass=0.5, hats=0.3, pad=0.5),
        ], meter=3, groove="waltz", seed=18, chords=[0, 3, 4, 0]),
    ]


def write_all(out: Path, names=None) -> list[Path]:
    out.mkdir(parents=True, exist_ok=True)
    made = []
    for s in demo_songs():
        if names and s.name not in names:
            continue
        safe = s.name.lower().replace(" ", "_").replace("-", "_")
        p = out / f"{safe}.wav"
        tp = out / f"{safe}.truth.json"
        if not p.exists() or not tp.exists():
            x, truth = render(s)
            truth["genre"] = s.genre
            sf.write(p, x, SR, subtype="PCM_16")
            tp.write_text(json.dumps(truth, indent=1))
        made.append(p)
    return made


if __name__ == "__main__":
    target = Path(sys.argv[1] if len(sys.argv) > 1 else "demo_tracks")
    for f in write_all(target):
        print(f)
