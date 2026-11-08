"""Stem separation: Demucs (htdemucs) when installed, otherwise a DSP fallback.

The fallback splits the STFT with soft masks that sum to one in every time-frequency bin, so
the four stems always add back up to the original mix exactly. Its vocal/other split relies on
centre-panning and melodic movement, so it's an approximation and the UI says so.
"""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Callable, Optional

import numpy as np
import soundfile as sf

log = logging.getLogger("mixr.stems")
STEMS = ["vocals", "drums", "bass", "other"]
OUT_SR = 44100


def demucs_available() -> bool:
    try:
        import demucs  # noqa: F401
        import torch  # noqa: F401
        return True
    except Exception:
        return False


def _load(path: str) -> np.ndarray:
    import librosa
    y, sr = librosa.load(path, sr=OUT_SR, mono=False)
    if y.ndim == 1:
        y = np.stack([y, y])
    return y[:2]


def separate_demucs(path: str, out_dir: Path, progress: Callable[[float], None]) -> None:
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    progress(0.05)
    model = get_model("htdemucs")
    model.eval()
    y = _load(path)
    if model.samplerate != OUT_SR:
        import librosa
        y = librosa.resample(y, orig_sr=OUT_SR, target_sr=model.samplerate)
    wav = torch.from_numpy(y).float()
    ref = wav.mean(0)
    wav = (wav - ref.mean()) / (ref.std() + 1e-8)
    progress(0.15)
    torch.set_num_threads(max(1, (torch.get_num_threads() or 2)))
    with torch.no_grad():
        sources = apply_model(model, wav[None], device="cpu", shifts=1, split=True, overlap=0.25, progress=False, num_workers=0)[0]
    sources = sources * ref.std() + ref.mean()
    progress(0.9)
    for name, src in zip(model.sources, sources):
        if name in STEMS:
            sf.write(out_dir / f"{name}.flac", src.numpy().T.astype(np.float32), model.samplerate, subtype="PCM_16")


def separate_dsp(path: str, out_dir: Path, progress: Callable[[float], None]) -> None:
    import librosa
    import scipy.ndimage as ndi

    y = _load(path)
    progress(0.1)
    n_fft, hop = 4096, 1024
    X = np.stack([librosa.stft(c, n_fft=n_fft, hop_length=hop) for c in y])  # (2, F, T)
    mag = np.abs(X).mean(axis=0)
    progress(0.3)
    H, P = librosa.decompose.hpss(mag, margin=1.0, power=2.0)
    total = H + P + 1e-9
    m_h, m_p = H / total, P / total
    freqs = librosa.fft_frequencies(sr=OUT_SR, n_fft=n_fft)
    low = (1 / (1 + (freqs / 140.0) ** 6))[:, None]  # smooth low-pass mask
    progress(0.5)
    # centre-ness: how similar left and right are in each bin
    L, R = np.abs(X[0]), np.abs(X[1])
    centre = np.clip(1 - np.abs(L - R) / (L + R + 1e-9), 0, 1) ** 2
    # melodic movement: tonal energy above its slow floor in the voice band
    fps = OUT_SR / hop
    floor = ndi.percentile_filter(H, 30, size=(1, max(3, int(1.6 * fps))))
    moving = np.clip((H - floor) / (H + 1e-9), 0, 1)
    voice_band = ((freqs > 180) & (freqs < 8000)).astype(float)[:, None]
    m_bass = m_h * low + m_p * low * 0.3
    m_drums = m_p * (1 - low * 0.3)
    m_vocal = m_h * (1 - low) * centre * moving * voice_band
    m_other = np.clip(1 - m_bass - m_drums - m_vocal, 0, 1)
    s = m_bass + m_drums + m_vocal + m_other
    masks = {"bass": m_bass / s, "drums": m_drums / s, "vocals": m_vocal / s, "other": m_other / s}
    progress(0.7)
    for name, m in masks.items():
        out = np.stack([librosa.istft(X[c] * m, hop_length=hop, length=y.shape[1]) for c in range(2)])
        sf.write(out_dir / f"{name}.flac", out.T.astype(np.float32), OUT_SR, subtype="PCM_16")
    progress(0.95)


def separate(path: str, out_dir: Path, progress: Optional[Callable[[float], None]] = None, prefer: str = "auto") -> str:
    out_dir.mkdir(parents=True, exist_ok=True)
    p = progress or (lambda f: None)
    if prefer != "dsp" and demucs_available():
        try:
            separate_demucs(path, out_dir, p)
            return "demucs"
        except Exception:
            log.exception("Demucs failed; falling back to DSP separation")
    separate_dsp(path, out_dir, p)
    return "dsp"
