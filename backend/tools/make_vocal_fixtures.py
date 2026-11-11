"""Legal test tracks with real vocals at known positions, for the lyrics / wordplay tests.

Speech comes from the Windows built-in voice (System.Speech), mixed onto two synthesized MIXR demo
tracks on bar downbeats. Every line's position is written to a .truth.json so tests can check that
the transcription finds the words where they really are.

    python tools/make_vocal_fixtures.py        (Windows only; needs demo_tracks/ from make_demo_tracks.py)
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import librosa
import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parent.parent
DEMO = ROOT / "demo_tracks"
OUT = DEMO / "vocal"
SR = 44100

TRACKS = {
    "paper_crowns": [  # 92 BPM, chorus 52.2-73.0, verse 73.0-114.8, chorus 114.8-135.7, outro
        (52.174, "Hands up, we are going out tonight."),
        (57.391, "Hands up, we are going out tonight."),
        (73.043, "Counting all the money in the morning light."),
        (83.478, "Never looking back, we keep it moving."),
        (114.783, "Hands up, we are going out tonight."),
        (120.0, "Say it again. Tonight. Tonight."),
        (125.217, "We are going out tonight."),
    ],
    "slow_tide": [  # 88 BPM, verse 21.8-65.5, chorus 65.5-109.1
        (21.818, "Tonight, the city belongs to us."),
        (32.727, "Cash in my pocket, and the money talks."),
        (65.455, "Slow tide rolling over me."),
    ],
}


def tts(text: str, path: Path, rate: int = 0) -> None:
    ps = (
        "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        f"$s.Rate = {rate}; $s.SetOutputToWaveFile('{path}'); $s.Speak(\"{text}\"); $s.Dispose()"
    )
    subprocess.run(["powershell", "-NoProfile", "-Command", ps], check=True)


def main() -> None:
    if sys.platform != "win32":
        sys.exit("needs the Windows speech synthesizer")
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as td:
        for name, lines in TRACKS.items():
            mix, sr = sf.read(DEMO / f"{name}.wav", always_2d=True)
            assert sr == SR
            truth = []
            for k, (t, text) in enumerate(lines):
                wav = Path(td) / f"{name}_{k}.wav"
                tts(text, wav)
                v, vsr = sf.read(wav)
                if v.ndim > 1:
                    v = v.mean(axis=1)
                v = librosa.resample(v.astype(np.float32), orig_sr=vsr, target_sr=SR)
                # trim the synthesizer's leading silence so the first word starts on the downbeat
                nz = np.flatnonzero(np.abs(v) > 0.02)
                v = v[nz[0]:nz[-1] + 1] if len(nz) else v
                v = v / (np.abs(v).max() + 1e-9) * 0.55
                i0 = int(round(t * SR)); i1 = min(len(mix), i0 + len(v))
                mix[i0:i1, 0] += v[: i1 - i0]; mix[i0:i1, 1] += v[: i1 - i0]
                truth.append({"start": t, "end": round(t + len(v) / SR, 3), "text": text})
            peak = np.abs(mix).max()
            if peak > 0.98:
                mix *= 0.98 / peak
            sf.write(OUT / f"{name}_vocal.wav", mix.astype(np.float32), SR, subtype="PCM_16")
            (OUT / f"{name}_vocal.truth.json").write_text(json.dumps({"lines": truth}, indent=1))
            print("wrote", OUT / f"{name}_vocal.wav")


if __name__ == "__main__":
    main()
