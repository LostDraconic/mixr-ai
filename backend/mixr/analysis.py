"""MIXR music analysis pipeline: real DSP on real audio, no canned metadata.

Each stage degrades independently: if structure analysis fails the track still has a beat
grid, and if beat tracking fails the track is still playable with `analysis_status=partial`.
"""
from __future__ import annotations

import logging
import time
from typing import Callable, Optional

import numpy as np
import scipy.ndimage as ndi
import scipy.signal as sps

log = logging.getLogger("mixr.analysis")

ANALYSIS_VERSION = 3
SR = 22050
HOP = 512

NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
# Krumhansl-Kessler probe-tone profiles
KK_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
KK_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
CAMELOT_MAJOR = {"C": "8B", "C#": "3B", "D": "10B", "D#": "5B", "E": "12B", "F": "7B", "F#": "2B", "G": "9B", "G#": "4B", "A": "11B", "A#": "6B", "B": "1B"}
CAMELOT_MINOR = {"C": "5A", "C#": "12A", "D": "7A", "D#": "2A", "E": "9A", "F": "4A", "F#": "11A", "G": "6A", "G#": "1A", "A": "8A", "A#": "3A", "B": "10A"}


def camelot(note: str, mode: str) -> str:
    return (CAMELOT_MAJOR if mode == "major" else CAMELOT_MINOR)[note]


# ---------------------------------------------------------------- tempo and beat grid

def onset_envelope(y: np.ndarray, sr: int = SR) -> np.ndarray:
    import librosa
    # a low-band-weighted multi-band flux follows kicks and snares better than broadband flux
    S = np.abs(librosa.stft(y, n_fft=1024, hop_length=HOP))
    mel = librosa.feature.melspectrogram(S=S**2, sr=sr, n_mels=64, fmax=8000)
    db = librosa.power_to_db(mel, ref=np.max)
    flux = np.maximum(0, np.diff(db, axis=1, prepend=db[:, :1]))
    weights = np.linspace(1.6, 0.8, flux.shape[0])[:, None]
    env = (flux * weights).mean(axis=0)
    env -= ndi.uniform_filter1d(env, size=43)
    env = np.maximum(env, 0)
    return env / (env.max() + 1e-9)


def fold_tempo(bpm: float, lo: float = 70.0, hi: float = 180.0) -> float:
    while bpm < lo:
        bpm *= 2
    while bpm > hi:
        bpm /= 2
    return bpm


def _comb_score(env: np.ndarray, bpm: float, sr: int = SR) -> float:
    """Autocorrelation strength at a beat period and its multiples."""
    fps = sr / HOP
    ac = librosa_autocorr(env)
    s = 0.0
    for mult, w in ((1, 1.0), (2, 0.7), (4, 0.5)):
        lag = 60.0 / bpm * fps * mult
        i = int(round(lag))
        if i + 1 < len(ac):
            s += w * max(ac[max(i - 1, 0)], ac[i], ac[i + 1])
    return s


def librosa_autocorr(env: np.ndarray) -> np.ndarray:
    n = len(env)
    f = np.fft.rfft(env - env.mean(), 2 * n)
    ac = np.fft.irfft(f * np.conj(f))[:n]
    return ac / (ac[0] + 1e-9)


def estimate_tempo(env: np.ndarray, sr: int = SR) -> tuple[float, float]:
    """Global tempo from the autocorrelation peak, with octave-error correction."""
    fps = sr / HOP
    ac = librosa_autocorr(env)
    bpms = np.arange(60.0, 200.01, 0.25)
    # log-normal prior centred at 120 keeps the octave sensible; final fold happens below
    prior = np.exp(-0.5 * (np.log2(bpms / 120.0) / 0.9) ** 2)
    scores = np.zeros_like(bpms)
    for i, b in enumerate(bpms):
        lag = 60.0 / b * fps
        v = 0.0
        for mult, w in ((1, 1.0), (2, 0.6), (4, 0.4), (8, 0.3)):
            x = lag * mult
            j = int(x)
            if j + 1 >= len(ac):
                continue
            frac = x - j
            v += w * (ac[j] * (1 - frac) + ac[j + 1] * frac)
        scores[i] = v
    scored = scores * prior
    best = int(np.argmax(scored))
    bpm = float(bpms[best])
    conf = float(np.clip(scores[best] / 2.3, 0.0, 1.0))
    return fold_tempo(bpm), conf


def _fold_score(env: np.ndarray, times: np.ndarray, bpm: float, bins: int = 64) -> tuple[float, float]:
    """Fold the onset envelope at a beat period. A correct period stacks onsets into a sharp peak."""
    period = 60.0 / bpm
    ph = ((times / period) % 1.0 * bins).astype(int) % bins
    hist = np.bincount(ph, weights=env, minlength=bins)
    smooth = hist + 0.5 * (np.roll(hist, 1) + np.roll(hist, -1))
    i = int(np.argmax(smooth))
    return float((smooth**2).sum()), (i + 0.5) / bins * period


def refine_tempo(env: np.ndarray, bpm: float, fps: float) -> float:
    """Sub-frame tempo: over a whole song a 0.05 BPM error smears the fold, so the optimum is sharp."""
    times = np.arange(len(env)) / fps
    weights = env**2
    span = max(1.5, bpm * 0.02)
    best = bpm
    for step, width in ((0.05, span), (0.01, 0.12), (0.002, 0.02)):
        cands = np.arange(best - width, best + width + step / 2, step)
        scores = [_fold_score(weights, times, b)[0] for b in cands]
        best = float(cands[int(np.argmax(scores))])
    return best


def fine_onset_env(y: np.ndarray, hop: int = 64, frame: int = 256) -> np.ndarray:
    """Time-domain energy-rise envelope at ~3 ms resolution, for placing the grid phase precisely."""
    power = np.convolve(y.astype(np.float64) ** 2, np.ones(frame), mode="same")[::hop]
    lg = np.log(power + 1e-7)
    rise = np.maximum(0, np.diff(lg, prepend=lg[0]))
    return rise


def grid_phase(y: np.ndarray, bpm: float, sr: int = SR, hop: int = 64) -> float:
    fine = fine_onset_env(y, hop)
    fps = sr / hop
    times = np.arange(len(fine)) / fps
    period = 60.0 / bpm
    bins = max(32, int(period * fps))
    ph = ((times / period) % 1.0 * bins).astype(int) % bins
    hist = np.bincount(ph, weights=fine**2, minlength=bins)
    kernel = np.array([0.25, 0.5, 1.0, 0.5, 0.25])
    smooth = np.real(np.fft.ifft(np.fft.fft(hist) * np.fft.fft(kernel, bins)))
    return (int(np.argmax(np.roll(smooth, -2))) + 0.5) / bins * period


def grid_drift(env: np.ndarray, bpm: float, fps: float, window_beats: int = 32) -> float:
    """How far the music wanders from a constant grid, in seconds (robust range of local phase)."""
    period = 60.0 / bpm
    w = int(window_beats * period * fps)
    if len(env) < w * 2:
        return 0.0
    phases, weights = [], []
    times = np.arange(len(env)) / fps
    for s in range(0, len(env) - w, w // 2):
        e = env[s:s + w] ** 2
        # measured at the half-beat so off-beat hats in a kick-free section don't read as a jump
        z = np.sum(e * np.exp(2j * np.pi * times[s:s + w] / (period / 2)))
        phases.append(np.angle(z))
        weights.append(abs(z) / (e.sum() + 1e-9))
    phases = np.unwrap(np.array(phases))
    conf = np.array(weights)
    use = phases[conf > 0.25]
    if len(use) < 3:
        return 0.0
    return float((np.percentile(use, 90) - np.percentile(use, 10)) / (2 * np.pi) * (period / 2))


def track_beats(env: np.ndarray, bpm: float, y: np.ndarray, sr: int = SR) -> tuple[np.ndarray, float, bool]:
    """Prefer a precise constant grid; fall back to DP-tracked beats when the tempo truly moves."""
    import librosa
    fps = sr / HOP
    duration = len(y) / sr
    precise = refine_tempo(env, bpm, fps)
    drift = grid_drift(env, precise, fps)
    # Also compare tempo window by window: a gradual live-drummer speed-up is invisible to one global fold.
    win = int(24 * fps)
    local = []
    for s0 in range(0, len(env) - win, win // 2):
        seg = env[s0:s0 + win]
        if seg.mean() < 0.3 * env.mean():
            continue
        local.append(refine_tempo(seg, precise, fps))
    spread = (max(local) - min(local)) / precise if len(local) >= 3 else 0.0
    if drift < 0.06 and spread < 0.012:
        snapped = round(precise * 2) / 2
        final = snapped if abs(snapped - precise) < 0.06 else precise
        phase = grid_phase(y, final, sr)
        period = 60.0 / final
        n = int((duration - phase) / period) + 1
        return phase + np.arange(n) * period, final, True
    _, frames = librosa.beat.beat_track(onset_envelope=env, sr=sr, hop_length=HOP, start_bpm=precise, tightness=200, units="frames")
    times = librosa.frames_to_time(frames, sr=sr, hop_length=HOP)
    if len(times) < 8:
        phase = grid_phase(y, precise, sr)
        n = int((duration - phase) / (60.0 / precise)) + 1
        return phase + np.arange(n) * (60.0 / precise), precise, True
    return times, 60.0 / float(np.median(np.diff(times))), False


def _fit_phase(env: np.ndarray, bpm: float, duration: float, fps: float) -> np.ndarray:
    """Constant grid: choose the phase which maximises onset energy on the beats."""
    period = 60.0 / bpm
    offsets = np.arange(0.0, period, 0.005)
    best, best_off = -1.0, 0.0
    nbeats = int(duration / period)
    ks = np.arange(nbeats)
    for off in offsets:
        idx = np.round((off + ks * period) * fps).astype(int)
        idx = idx[idx < len(env)]
        s = env[idx].sum()
        if s > best:
            best, best_off = s, off
    return best_off + ks[best_off + ks * period < duration] * period


def beat_features(y: np.ndarray, beats: np.ndarray, sr: int = SR) -> dict:
    """Beat-synchronous band energies. These feed downbeat, section and drop detection."""
    import librosa
    S = np.abs(librosa.stft(y, n_fft=2048, hop_length=HOP)) ** 2
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    bands = {
        "low": S[freqs < 150].sum(axis=0),
        "mid": S[(freqs >= 150) & (freqs < 2500)].sum(axis=0),
        "high": S[freqs >= 2500].sum(axis=0),
    }
    frames = librosa.time_to_frames(beats, sr=sr, hop_length=HOP)
    frames = np.clip(frames, 0, S.shape[1] - 1)
    out = {}
    for name, b in bands.items():
        vals = np.add.reduceat(b, frames) / np.maximum(1, np.diff(np.r_[frames, S.shape[1]]))
        out[name] = vals
    return out


def detect_meter_and_downbeats(y: np.ndarray, beats: np.ndarray, chroma: np.ndarray, sr: int = SR) -> tuple[int, int]:
    """Returns (beats_per_bar, index of the first downbeat in `beats`).

    Evidence per candidate phase: kick energy at the beat, harmonic change arriving at the
    beat, and the accent contrast between a candidate downbeat and the other beats in the bar.
    """
    import librosa
    if len(beats) < 16:
        return 4, 0
    frames = np.clip(librosa.time_to_frames(beats, sr=sr, hop_length=HOP), 0, chroma.shape[1] - 1)
    bc = librosa.util.sync(chroma, frames, aggregate=np.median, pad=False)
    change = np.r_[0, np.sum(np.abs(np.diff(bc, axis=1)), axis=0)]
    n = min(len(change), len(beats) - 1)
    change = change[:n]
    feats = beat_features(y, beats, sr)
    low = np.log1p(feats["low"][:n] / (np.median(feats["low"]) + 1e-9))
    rms = np.log1p((feats["low"][:n] + feats["mid"][:n]) / (np.median(feats["mid"]) + 1e-9))

    def z(a: np.ndarray) -> np.ndarray:
        return (a - a.mean()) / (a.std() + 1e-9)

    ev = z(change) * 1.2 + z(low) * 1.0 + z(rms) * 0.4
    best = (-1e9, 4, 0)
    scores = {}
    for meter in (3, 4):
        phase_scores = [ev[p::meter].mean() - ev[np.arange(n) % meter != p].mean() for p in range(meter)]
        p = int(np.argmax(phase_scores))
        s = phase_scores[p]
        scores[meter] = s
        # 4/4 is far more common in dance music; demand clear evidence before calling waltz time.
        adj = s - (0.15 if meter == 3 else 0)
        if adj > best[0]:
            best = (adj, meter, p)
    return best[1], best[2]


# ---------------------------------------------------------------- key

def detect_key(y_harm: np.ndarray, sr: int = SR) -> dict:
    import librosa
    chroma = librosa.feature.chroma_cqt(y=y_harm, sr=sr, hop_length=HOP * 2, n_chroma=12, bins_per_octave=36)
    # Emphasise sustained tones: raising to a power reduces the influence of transient smear.
    energy = (chroma**2).sum(axis=1)
    energy = energy / (energy.sum() + 1e-9)
    scores = []
    for i in range(12):
        scores.append(("major", i, float(np.corrcoef(np.roll(KK_MAJOR, i), energy)[0, 1])))
        scores.append(("minor", i, float(np.corrcoef(np.roll(KK_MINOR, i), energy)[0, 1])))
    scores.sort(key=lambda s: -s[2])
    mode, idx, r = scores[0]
    conf = float(np.clip((r - scores[1][2]) * 4 + r * 0.5, 0, 1))
    note = NOTES[idx]
    return {"name": f"{note} {mode}", "note": note, "mode": mode, "camelot": camelot(note, mode), "confidence": round(conf, 3)}


# ---------------------------------------------------------------- loudness (ITU-R BS.1770-4)

def _k_weight(x: np.ndarray, sr: int) -> np.ndarray:
    # Coefficients derived by bilinear transform for arbitrary sample rate.
    import math
    f0, G, Q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    K = math.tan(math.pi * f0 / sr)
    Vh = 10 ** (G / 20)
    Vb = Vh**0.4996667741545416
    a0 = 1 + K / Q + K * K
    b = [(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0]
    a = [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0]
    x = sps.lfilter(b, a, x, axis=-1)
    f0, Q = 38.13547087602444, 0.5003270373238773
    K = math.tan(math.pi * f0 / sr)
    a0 = 1 + K / Q + K * K
    b = [1, -2, 1]
    a = [1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0]
    return sps.lfilter(b, a, x, axis=-1)


def integrated_loudness(stereo: np.ndarray, sr: int) -> float:
    """stereo: shape (channels, samples). Gated integrated loudness in LUFS."""
    w = _k_weight(stereo, sr)
    size = int(0.4 * sr)
    step = int(0.1 * sr)
    if w.shape[1] < size:
        return -70.0
    power = (w**2).sum(axis=0)
    cs = np.concatenate([[0.0], np.cumsum(power)])
    blocks = (cs[size::step] - cs[: len(cs) - size:step][: len(cs[size::step])]) / size
    lk = -0.691 + 10 * np.log10(blocks + 1e-12)
    abs_g = blocks[lk > -70]
    if len(abs_g) == 0:
        return -70.0
    rel = -0.691 + 10 * np.log10(abs_g.mean()) - 10
    final = blocks[(lk > -70) & (lk > rel)]
    return float(-0.691 + 10 * np.log10(final.mean() + 1e-12)) if len(final) else -70.0


# ---------------------------------------------------------------- vocals

def vocal_activity(stereo: np.ndarray, y_harm: np.ndarray, bar_times: np.ndarray, duration: float, sr: int = SR, vocal_stem: Optional[np.ndarray] = None) -> list[float]:
    """Per-bar vocal likelihood (0..1). Uses the true vocal stem when one exists; otherwise an
    estimate: centre-panned harmonic energy in the voice band, modulated at syllabic rates."""
    import librosa
    n_bars = len(bar_times)
    if n_bars == 0:
        return []
    edges = np.r_[bar_times, duration]
    if vocal_stem is not None:
        rms = librosa.feature.rms(y=vocal_stem, frame_length=2048, hop_length=HOP)[0]
        t = librosa.frames_to_time(np.arange(len(rms)), sr=sr, hop_length=HOP)
        ref = np.percentile(rms, 95) + 1e-9
        out = []
        for i in range(n_bars):
            m = (t >= edges[i]) & (t < edges[i + 1])
            out.append(float(np.clip(np.mean(rms[m] > 0.15 * ref) * 1.3, 0, 1)) if m.any() else 0.0)
        return out

    mid = 0.5 * (stereo[0] + stereo[1]) if stereo.shape[0] > 1 else stereo[0]
    side = 0.5 * (stereo[0] - stereo[1]) if stereo.shape[0] > 1 else np.zeros_like(mid)
    n = min(len(mid), len(y_harm))
    S_h = np.abs(librosa.stft(y_harm[:n], n_fft=2048, hop_length=HOP))
    S_m = np.abs(librosa.stft(mid[:n], n_fft=2048, hop_length=HOP))
    S_s = np.abs(librosa.stft(side[:n], n_fft=2048, hop_length=HOP))
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    band = (freqs > 500) & (freqs < 3500)
    fps = sr / HOP
    # A voice moves melodically: at a fixed frequency it is on and off within a phrase, whereas pads and
    # chords sit still for a bar or more. Keep only tonal energy above each bin's slow-moving floor.
    win = max(3, int(1.6 * fps))
    H = S_h[band]
    floor = ndi.percentile_filter(H, 30, size=(1, win))
    residual = np.maximum(H - floor * 1.4, 0).sum(axis=0)
    total = S_m[band].sum(axis=0) + S_s[band].sum(axis=0) + 1e-9
    centre = S_m[band].sum(axis=0) / total
    score = (residual / total) * np.clip((centre - 0.5) * 2.5, 0, 1)
    score = ndi.uniform_filter1d(score, int(fps * 0.5))
    t = librosa.frames_to_time(np.arange(len(score)), sr=sr, hop_length=HOP)
    raw = []
    for i in range(n_bars):
        m = (t >= edges[i]) & (t < edges[i + 1])
        raw.append(float(np.mean(score[m])) if m.any() else 0.0)
    a = np.clip((np.array(raw) - 0.16) / 0.26, 0, 1)
    return [round(float(v), 3) for v in a]


# ---------------------------------------------------------------- structure

def analyze_structure(y: np.ndarray, beats: np.ndarray, downbeats: np.ndarray, chroma: np.ndarray, duration: float, sr: int = SR) -> dict:
    """Bar-resolution segmentation: Foote novelty on a self-similarity matrix for boundaries,
    energy and repetition for labels, bass-return analysis for drops and builds."""
    import librosa
    bars = downbeats
    n = len(bars)
    if n < 8:
        return {"sections": [{"start": 0.0, "end": duration, "label": "verse", "energy": 0.5, "cluster": 0}],
                "intro_end": 0.0, "outro_start": duration, "drops": [], "builds": [], "phrase_offset": 0,
                "energy_curve": [0.5] * n, "low_curve": [0.5] * n}

    edges = np.r_[bars, duration]
    frames = np.clip(librosa.time_to_frames(edges, sr=sr, hop_length=HOP), 0, None)
    mfcc = librosa.feature.mfcc(y=y, sr=sr, n_mfcc=13, hop_length=HOP)
    S = np.abs(librosa.stft(y, n_fft=2048, hop_length=HOP)) ** 2
    freqs = librosa.fft_frequencies(sr=sr, n_fft=2048)
    low_e = S[freqs < 150].sum(axis=0)
    mid_e = S[(freqs >= 150) & (freqs < 2500)].sum(axis=0)
    high_e = S[freqs >= 2500].sum(axis=0)
    flux = np.maximum(0, np.diff(np.log1p(S), axis=1)).mean(axis=0)
    flux = np.r_[flux, 0]

    def agg(a):
        out = np.zeros(n)
        for i in range(n):
            f0, f1 = frames[i], max(frames[i] + 1, frames[i + 1])
            out[i] = a[f0:f1].mean() if f0 < len(a) else 0.0
        return out

    low, mid, high, density = agg(low_e), agg(mid_e), agg(high_e), agg(flux)
    feat_mfcc = np.stack([agg(c) for c in mfcc])
    feat_chroma = np.stack([agg(c) for c in chroma])

    total = low + mid + high
    norm = lambda a: np.clip(np.log1p(a / (np.median(a) + 1e-9)) / (np.log1p(np.percentile(a, 95) / (np.median(a) + 1e-9)) + 1e-9), 0, 1.2) / 1.2
    energy = 0.55 * norm(total) + 0.25 * norm(density) + 0.2 * norm(high)
    low_n = norm(low)

    # Self-similarity + checkerboard novelty
    F = np.vstack([feat_mfcc[1:] / (np.std(feat_mfcc[1:], axis=1, keepdims=True) + 1e-9),
                   feat_chroma / (np.std(feat_chroma, axis=1, keepdims=True) + 1e-9),
                   np.log1p(np.vstack([low, mid, high])) * 2]).T
    F = F - F.mean(axis=0)
    Fn = F / (np.linalg.norm(F, axis=1, keepdims=True) + 1e-9)
    ssm = Fn @ Fn.T
    L = min(8, n // 4 or 1)
    novelty = np.zeros(n)
    g = np.outer(sps.windows.gaussian(2 * L, L * 0.5), sps.windows.gaussian(2 * L, L * 0.5))
    kernel = g * np.block([[np.ones((L, L)), -np.ones((L, L))], [-np.ones((L, L)), np.ones((L, L))]])
    for i in range(L, n - L):
        novelty[i] = np.sum(ssm[i - L:i + L, i - L:i + L] * kernel)
    novelty = np.maximum(novelty, 0)
    novelty = novelty / (novelty.max() + 1e-9)
    # Abrupt energy steps are always structural, even when timbre is similar
    step = np.abs(np.r_[0, np.diff(ndi.uniform_filter1d(energy, 2))])
    novelty = np.maximum(novelty, step / (step.max() + 1e-9) * 0.8)

    # Drops: bars where bass returns strongly after a low-bass stretch, with high energy after.
    drop_bars: list[int] = []
    jump = np.zeros(n)
    for i in range(4, n - 2):
        before = low_n[max(0, i - 4):i].mean()
        after = low_n[i:min(n, i + 4)].mean()
        e_after = energy[i:min(n, i + 4)].mean()
        e_before = energy[max(0, i - 4):i].mean()
        if after - before > 0.28 and e_after > max(0.5, np.percentile(energy, 55)) and e_after - e_before > 0.06:
            jump[i] = (after - before) + (e_after - e_before)
    i = 0
    while i < n:
        if jump[i] > 0:
            j = i
            while j + 1 < n and j + 1 - i < 8 and jump[j + 1] > 0:
                j += 1
            # the true downbeat of the drop is where the bass arrives: first bar at most of its later level
            target = low_n[i:min(n, j + 4)].max()
            k = next((b for b in range(max(0, i - 2), j + 1) if low_n[b] > 0.7 * target), i)
            if not drop_bars or k - drop_bars[-1] >= 8:
                drop_bars.append(k)
            i = j + 8
        else:
            i += 1
    drops: list[float] = [float(bars[k]) for k in drop_bars]

    # Which bar begins the 8-bar hypermeter? The phase with most novelty on its boundaries wins.
    phrase_scores = [novelty[p::8].sum() for p in range(8)]
    phrase_offset = int(np.argmax(phrase_scores))

    peaks = []
    thresh = max(0.18, float(np.percentile(novelty, 75)))
    for i in range(2, n - 2):
        if novelty[i] >= thresh and novelty[i] == novelty[max(0, i - 3):i + 4].max():
            peaks.append(i)
    # snap to 4-bar boundary relative to the phrase phase unless the boundary is very sharp
    snapped = set()
    for p in peaks:
        q = phrase_offset + round((p - phrase_offset) / 4) * 4
        if abs(q - p) <= 1 and 0 < q < n:
            snapped.add(q)
        else:
            snapped.add(p)
    bounds = sorted({0, *snapped, *drop_bars, n})
    merged = [bounds[0]]
    for b in bounds[1:]:
        if b in drop_bars and b - merged[-1] < 4 and len(merged) > 1:
            merged[-1] = b  # a drop always outranks a nearby softer boundary
            continue
        if b - merged[-1] < 4 and b != n:
            continue
        merged.append(b)
    if merged[-1] != n:
        merged.append(n)
    if len(merged) >= 3 and merged[-1] - merged[-2] < 4:
        merged.pop(-2)

    # Cluster sections by SSM similarity to find repeats.
    segs = list(zip(merged[:-1], merged[1:]))
    feats = np.stack([Fn[a:b].mean(axis=0) for a, b in segs])
    feats /= np.linalg.norm(feats, axis=1, keepdims=True) + 1e-9
    clusters = -np.ones(len(segs), dtype=int)
    c = 0
    for i in range(len(segs)):
        if clusters[i] >= 0:
            continue
        clusters[i] = c
        for j in range(i + 1, len(segs)):
            if clusters[j] < 0 and feats[i] @ feats[j] > 0.82:
                clusters[j] = c
        c += 1

    seg_energy = np.array([energy[a:b].mean() for a, b in segs])
    seg_low = np.array([low_n[a:b].mean() for a, b in segs])
    counts = np.bincount(clusters)
    hi_e = float(np.percentile(seg_energy, 70)) if len(seg_energy) else 0.5
    med_e = float(np.median(seg_energy))

    builds: list[dict] = []
    for d in drops:
        i = int(np.searchsorted(bars, d))
        j = i
        # walk back while the energy climbs or high-frequency density stays ahead of the bass
        while j > max(0, i - 16) and low_n[j - 1] < 0.5 * max(low_n[i], 0.01) + 0.25:
            j -= 1
        if i - j >= 2:
            builds.append({"start": float(bars[j]), "end": float(d), "drop": float(d)})

    labels = []
    drop_set = set(drops)
    for k, (a, b) in enumerate(segs):
        e = seg_energy[k]
        s = float(bars[a])
        label = "verse"
        if k == 0 and e < med_e * 1.05:
            label = "intro"
        elif k == len(segs) - 1 and (e < med_e * 1.05 or seg_low[k] < np.median(seg_low)):
            label = "outro"
        elif any(abs(d - s) < 0.01 for d in drop_set):
            label = "drop"
        elif any(abs(bd["start"] - s) < 1e-6 or (bd["start"] <= s < bd["end"]) for bd in builds):
            label = "build"
        elif e >= hi_e and counts[clusters[k]] >= 2:
            label = "chorus"
        elif e >= hi_e:
            label = "chorus"
        elif e < med_e * 0.75 and 0 < k < len(segs) - 1:
            label = "breakdown"
        labels.append(label)

    sections = [
        {"start": round(float(bars[a]), 3), "end": round(float(edges[b]), 3), "label": labels[k], "energy": round(float(seg_energy[k]), 3), "cluster": int(clusters[k]), "repeats": int(counts[clusters[k]])}
        for k, (a, b) in enumerate(segs)
    ]
    intro_end = float(edges[segs[0][1]]) if labels[0] == "intro" else float(bars[0])
    outro_start = float(bars[segs[-1][0]]) if labels[-1] == "outro" else float(duration)
    return {
        "sections": sections, "intro_end": round(intro_end, 3), "outro_start": round(outro_start, 3),
        "drops": [round(d, 3) for d in drops], "builds": [{k: round(v, 3) for k, v in b.items()} for b in builds],
        "phrase_offset": phrase_offset,
        "energy_curve": [round(float(v), 3) for v in energy], "low_curve": [round(float(v), 3) for v in low_n],
        "novelty": [round(float(v), 3) for v in novelty],
    }


def estimate_genre(tag_genre: Optional[str], bpm: float, energy: float, y: np.ndarray, sr: int = SR) -> str:
    """Trust the file's tag when present. Otherwise a coarse family guess from tempo and spectrum."""
    import librosa
    if tag_genre:
        g = tag_genre.lower()
        for fam, words in {
            "house": ["house", "garage"], "techno": ["techno", "trance"], "edm": ["edm", "electro", "dance", "dubstep", "bass"],
            "dnb": ["drum and bass", "drum & bass", "dnb", "jungle"], "hiphop": ["hip", "rap", "trap", "r&b", "rnb"],
            "pop": ["pop"], "rock": ["rock", "metal", "punk", "indie"], "latin": ["latin", "reggaeton", "salsa"],
            "chill": ["ambient", "chill", "lounge", "downtempo", "acoustic"],
        }.items():
            if any(w in g for w in words):
                return fam
        return g.split("/")[0].strip()[:24]
    sub = librosa.feature.spectral_centroid(y=y[: sr * 90], sr=sr).mean()
    if bpm >= 160:
        return "dnb"
    if bpm < 105 and energy < 4.5:
        return "chill"
    if bpm < 105:
        return "hiphop"
    if 118 <= bpm <= 132:
        return "house" if sub < 3200 else "edm"
    return "pop"


def build_grid(beats: np.ndarray, first_db: int, meter: int) -> np.ndarray:
    downbeats = beats[first_db::meter]
    return downbeats


def analyze_file(path: str, tag_genre: Optional[str] = None, progress: Optional[Callable[[float, str], None]] = None, vocal_stem_path: Optional[str] = None) -> dict:
    """Run the entire pipeline on one audio file. Returns a JSON-able analysis dict."""
    import librosa
    from .audio_io import load_audio

    t0 = time.time()
    p = progress or (lambda f, s: None)
    p(0.03, "Decoding audio")
    stereo_raw, native_sr = load_audio(path)
    if stereo_raw.ndim == 1:
        stereo_raw = stereo_raw[None, :]
    peak_db = float(20 * np.log10(np.abs(stereo_raw).max() + 1e-9))
    p(0.1, "Measuring loudness")
    lufs = integrated_loudness(stereo_raw[:2], native_sr)
    stereo = librosa.resample(stereo_raw[:2], orig_sr=native_sr, target_sr=SR, res_type="soxr_hq") if native_sr != SR else stereo_raw[:2]
    del stereo_raw
    y = stereo.mean(axis=0)
    duration = len(y) / SR
    result: dict = {
        "version": ANALYSIS_VERSION, "duration": round(duration, 3), "sample_rate": native_sr,
        "loudness_lufs": round(lufs, 2), "peak_db": round(peak_db, 2), "gain_db": round(float(np.clip(-11.0 - lufs, -12, 8)), 2),
        "stages_failed": [],
    }

    p(0.18, "Tracking beats")
    try:
        env = onset_envelope(y)
        bpm, conf = estimate_tempo(env)
        beats, bpm, stable = track_beats(env, bpm, y)
    except Exception as e:  # keep the track usable with no grid
        log.exception("beat tracking failed")
        result["stages_failed"].append(f"beats: {e}")
        return {**result, "bpm": None, "beats": [], "downbeats": [], "time_signature": 4, "key": None, "energy": 5.0, "energy_curve": [], "vocal_curve": [], "sections": [], "drops": [], "builds": [], "phrases": [], "genre": tag_genre or "unknown", "intro_end": 0.0, "outro_start": duration}

    result.update({"bpm": round(float(bpm), 3), "bpm_confidence": round(conf, 3), "tempo_stable": bool(stable), "beats": [round(float(b), 4) for b in beats]})

    p(0.38, "Separating harmonic content")
    try:
        y_harm = librosa.effects.harmonic(y, margin=2.0)
    except Exception as e:
        result["stages_failed"].append(f"hpss: {e}")
        y_harm = y

    p(0.5, "Detecting key")
    try:
        result["key"] = detect_key(y_harm)
    except Exception as e:
        log.exception("key detection failed")
        result["stages_failed"].append(f"key: {e}")
        result["key"] = None

    p(0.6, "Finding downbeats")
    chroma = librosa.feature.chroma_stft(y=y_harm, sr=SR, hop_length=HOP, n_fft=2048)
    try:
        meter, first = detect_meter_and_downbeats(y, beats, chroma)
    except Exception as e:
        log.exception("downbeat detection failed")
        result["stages_failed"].append(f"downbeats: {e}")
        meter, first = 4, 0
    downbeats = build_grid(beats, first, meter)
    result["time_signature"] = int(meter)
    result["downbeats"] = [round(float(b), 4) for b in downbeats]

    p(0.7, "Analyzing structure")
    try:
        result.update(analyze_structure(y, beats, downbeats, chroma, duration))
    except Exception as e:
        log.exception("structure analysis failed")
        result["stages_failed"].append(f"structure: {e}")
        result.update({"sections": [], "intro_end": 0.0, "outro_start": duration, "drops": [], "builds": [], "phrase_offset": 0, "energy_curve": [], "low_curve": []})

    off = result.get("phrase_offset", 0)
    result["phrases"] = [round(float(b), 4) for b in downbeats[off::8]]

    # Energy rating 1-10 uses absolute loudness + spectral brightness + onset density, so it compares across tracks.
    try:
        import librosa as lb
        rms = lb.feature.rms(y=y, hop_length=HOP)[0]
        dens = float(np.mean(env > 0.25))
        centroid = float(lb.feature.spectral_centroid(y=y, sr=SR, hop_length=HOP).mean())
        lf = np.clip((lufs + 24) / 18, 0, 1)
        br = np.clip((centroid - 800) / 3200, 0, 1)
        dn = np.clip(dens / 0.35, 0, 1)
        tempo = np.clip((bpm - 70) / 80, 0, 1)
        result["energy"] = round(float(1 + 9 * (0.35 * lf + 0.2 * br + 0.3 * dn + 0.15 * tempo)), 1)
        del rms
    except Exception as e:
        result["stages_failed"].append(f"energy: {e}")
        result["energy"] = 5.0

    p(0.85, "Detecting vocals")
    try:
        vs = None
        if vocal_stem_path:
            vs, _ = librosa.load(vocal_stem_path, sr=SR, mono=True)
        result["vocal_curve"] = vocal_activity(stereo, y_harm, downbeats, duration, vocal_stem=vs)
        result["vocal_source"] = "stem" if vs is not None else "estimate"
    except Exception as e:
        log.exception("vocal analysis failed")
        result["stages_failed"].append(f"vocals: {e}")
        result["vocal_curve"] = [0.0] * len(downbeats)

    result["genre"] = estimate_genre(tag_genre, float(bpm), result["energy"], y)
    result["analysis_seconds"] = round(time.time() - t0, 2)
    p(1.0, "Done")
    return result


def regrid(analysis: dict, bpm: Optional[float] = None, offset: Optional[float] = None, downbeat_shift: Optional[int] = None, time_signature: Optional[int] = None) -> dict:
    """Apply a manual beat-grid correction: rebuild beats and downbeats on a constant grid."""
    a = dict(analysis)
    old_beats = a.get("beats") or []
    use_bpm = float(bpm if bpm else a.get("bpm") or 120.0)
    meter = int(time_signature or a.get("time_signature") or 4)
    first_db = (a.get("downbeats") or old_beats or [0.0])[0]
    start = float(offset) if offset is not None else float(first_db)
    period = 60.0 / use_bpm
    duration = float(a.get("duration") or 0)
    if downbeat_shift:
        start += int(downbeat_shift) * period
    while start - period * meter >= 0:
        start -= period * meter
    n = int(max(0.0, duration - start) / period) + 1
    beats = start + np.arange(n) * period
    # Include pickup beats before the first downbeat
    a["bpm"] = round(use_bpm, 3)
    a["beats"] = [round(float(b), 4) for b in beats]
    a["downbeats"] = [round(float(b), 4) for b in beats[::meter]]
    a["time_signature"] = meter
    off = int(a.get("phrase_offset") or 0)
    a["phrases"] = a["downbeats"][off::8]
    a["tempo_stable"] = True
    a["user_corrected"] = True
    return a
